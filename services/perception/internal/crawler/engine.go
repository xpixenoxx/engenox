// internal/crawler/engine.go — Bounded concurrent BFS website crawler with sliding-window-safe 429 single-flight recovery,
// priority/lazy child-sitemap streaming, sliding progress watchdog, and real-time progress event hooks.

package crawler

import (
	"context"
	"fmt"
	"io"
	"math/rand/v2"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	defaultTotalTimeoutFloor = 45 * time.Second
	slidingStallTimeout      = 3 * time.Minute
	maxSafetyWallClock       = 6 * time.Hour
	sustainedWAF429Limit     = 20
)

type queueItem struct {
	url   string
	depth int
}

// hostPacer coordinates adaptive per-host request spacing, AIMD ramp-up on unthrottled origins,
// and automatic single-flight serialization + full Retry-After compliance when an origin WAF/CDN
// (such as Shopify or Cloudflare) returns HTTP 429.
type hostPacer struct {
	mu              sync.Mutex
	serialGate      chan struct{}
	isLoopback      bool
	everRateLimited bool
	hasRobotsDelay  bool
	politeness      time.Duration
	minPoliteness   time.Duration
	maxDelay        time.Duration
	nextSlot        time.Time
	lastRateLimitAt time.Time
	cleanStreak     int
	consecutive429  int
	onBackoff       func(statusCode int, wait time.Duration, targetURL string, serialMode bool)
	onProgress      func()
}

func newHostPacer(
	initial, minFast, maxDelay time.Duration,
	isLoopback bool,
	onBackoff func(statusCode int, wait time.Duration, targetURL string, serialMode bool),
	onProgress func(),
) *hostPacer {
	if initial <= 0 {
		initial = 250 * time.Millisecond
	}
	if minFast <= 0 || minFast > initial {
		minFast = initial
	}
	if maxDelay < initial {
		maxDelay = 3500 * time.Millisecond
	}
	gate := make(chan struct{}, 1)
	gate <- struct{}{}
	return &hostPacer{
		serialGate:    gate,
		isLoopback:    isLoopback,
		politeness:    initial,
		minPoliteness: minFast,
		maxDelay:      maxDelay,
		nextSlot:      time.Now(),
		onBackoff:     onBackoff,
		onProgress:    onProgress,
	}
}

func (p *hostPacer) setMinPoliteness(d time.Duration) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.hasRobotsDelay = true
	if d > p.maxDelay {
		d = p.maxDelay
	}
	if d > p.minPoliteness {
		p.minPoliteness = d
	}
	if d > p.politeness {
		p.politeness = d
	}
}

func (p *hostPacer) isSerial() bool {
	p.mu.Lock()
	s := p.everRateLimited
	p.mu.Unlock()
	return s
}

func (p *hostPacer) jittered(d time.Duration) time.Duration {
	if p.isLoopback || d <= 0 {
		return d
	}
	// Random jitter between -15% and +25% to avoid robotic uniform request cadence on CDN WAFs
	factor := 0.85 + rand.Float64()*0.40
	return time.Duration(float64(d) * factor)
}

func (p *hostPacer) waitTurnMultiWorker(ctx context.Context) error {
	p.mu.Lock()
	now := time.Now()
	gap := p.jittered(p.politeness)
	var waitDur time.Duration
	if p.nextSlot.After(now) {
		waitDur = p.nextSlot.Sub(now)
		p.nextSlot = p.nextSlot.Add(gap)
	} else {
		p.nextSlot = now.Add(gap)
	}
	p.mu.Unlock()

	if waitDur <= 0 {
		return nil
	}
	return sleepContext(ctx, waitDur)
}

func (p *hostPacer) sleepUntilNextSlotSerial(ctx context.Context, targetURL string) error {
	var lastNotice time.Time
	for {
		p.mu.Lock()
		rem := time.Until(p.nextSlot)
		cb := p.onBackoff
		p.mu.Unlock()

		if rem <= 0 {
			return nil
		}
		if p.onProgress != nil {
			p.onProgress()
		}
		if cb != nil && rem >= 8*time.Second && (!lastNotice.IsZero() && time.Since(lastNotice) >= 10*time.Second) {
			lastNotice = time.Now()
			cb(http.StatusTooManyRequests, rem, targetURL, true)
		} else if lastNotice.IsZero() {
			lastNotice = time.Now()
		}

		step := rem
		if step > 2500*time.Millisecond {
			step = 2500 * time.Millisecond
		}
		if err := sleepContext(ctx, step); err != nil {
			return err
		}
	}
}

func (p *hostPacer) recordSuccess(serialHeld bool) {
	p.mu.Lock()
	defer p.mu.Unlock()

	p.consecutive429 = 0
	p.cleanStreak++

	if !p.isLoopback {
		if !p.everRateLimited && !p.hasRobotsDelay {
			// Smooth AIMD acceleration on healthy unthrottled sites (e.g. 300ms -> 150ms)
			if p.cleanStreak%12 == 0 && p.politeness > p.minPoliteness {
				next := p.politeness - 30*time.Millisecond
				if next < p.minPoliteness {
					next = p.minPoliteness
				}
				p.politeness = next
			}
		} else if p.everRateLimited {
			// Gentle recovery toward sustainable ~950ms serial cruise speed after 20 clean fetches
			if p.cleanStreak%20 == 0 && p.politeness > p.minPoliteness {
				next := p.politeness - 150*time.Millisecond
				if next < p.minPoliteness {
					next = p.minPoliteness
				}
				p.politeness = next
			}
		}
	}

	if serialHeld {
		// Measure post-response quiet spacing so in-flight latency never causes request bunching
		afterResp := time.Now().Add(p.jittered(p.politeness))
		if afterResp.After(p.nextSlot) {
			p.nextSlot = afterResp
		}
	}
}

func (p *hostPacer) extendNextSlot(d time.Duration) {
	p.mu.Lock()
	target := time.Now().Add(d)
	if target.After(p.nextSlot) {
		p.nextSlot = target
	}
	p.mu.Unlock()
}

func (p *hostPacer) enterRateLimitCooldown(statusCode int, rawRetryAfter string, attempt int, targetURL string) time.Duration {
	p.mu.Lock()
	p.everRateLimited = true
	p.lastRateLimitAt = time.Now()
	p.cleanStreak = 0
	p.consecutive429++
	c429 := p.consecutive429

	// Raise steady-state floor so we don't oscillate back into sliding-window WAF penalties
	var targetFloor time.Duration
	if p.isLoopback {
		targetFloor = 50 * time.Millisecond
	} else {
		switch {
		case c429 >= 3:
			targetFloor = 2000 * time.Millisecond
		case c429 == 2:
			targetFloor = 1350 * time.Millisecond
		default:
			targetFloor = 950 * time.Millisecond
		}
	}
	if targetFloor > p.minPoliteness {
		p.minPoliteness = targetFloor
	}

	nextPoliteness := p.politeness * 2
	if nextPoliteness < p.minPoliteness {
		nextPoliteness = p.minPoliteness
	}
	if nextPoliteness > p.maxDelay {
		nextPoliteness = p.maxDelay
	}
	p.politeness = nextPoliteness

	cooldown := parseRetryAfterWindow(rawRetryAfter, attempt, c429, p.isLoopback)
	if cooldown < nextPoliteness {
		cooldown = nextPoliteness
	}

	resumeAt := time.Now().Add(cooldown)
	if resumeAt.After(p.nextSlot) {
		p.nextSlot = resumeAt
	}
	cb := p.onBackoff
	p.mu.Unlock()

	if p.onProgress != nil {
		p.onProgress()
	}
	if cb != nil {
		cb(statusCode, cooldown, targetURL, true)
	}
	return cooldown
}

func parseRetryAfterWindow(raw string, attempt int, consecutive429 int, isLoopback bool) time.Duration {
	maxWait := 60 * time.Second
	if isLoopback {
		maxWait = 2 * time.Second
	}

	trimmed := strings.TrimSpace(raw)
	if trimmed != "" {
		if secs, err := strconv.ParseFloat(trimmed, 64); err == nil && secs > 0 {
			d := time.Duration(secs * float64(time.Second))
			if !isLoopback {
				// Add 400ms buffer so sliding-window edge counters cleanly roll over
				d += 400 * time.Millisecond
			}
			if d < 400*time.Millisecond {
				d = 400 * time.Millisecond
			}
			if d > maxWait {
				d = maxWait
			}
			return d
		}
		if ts, err := http.ParseTime(trimmed); err == nil {
			if delta := time.Until(ts); delta > 0 {
				if !isLoopback {
					delta += 400 * time.Millisecond
				}
				if delta > maxWait {
					delta = maxWait
				}
				return delta
			}
		}
	}

	if isLoopback {
		base := time.Duration(attempt+1) * 700 * time.Millisecond
		if base > maxWait {
			base = maxWait
		}
		return base
	}

	// Sliding-window cooldown when CDN/Shopify omits Retry-After header: 8s -> 16s -> 28s
	step := max(attempt+1, consecutive429)
	switch {
	case step <= 1:
		return 8 * time.Second
	case step == 2:
		return 16 * time.Second
	default:
		return 28 * time.Second
	}
}

func (p *hostPacer) doWithRetry(
	ctx context.Context,
	client *http.Client,
	buildReq func() (*http.Request, error),
) (*http.Response, time.Duration, int, bool, error) {
	maxAttempts := 4
	if p.isLoopback {
		maxAttempts = 3
	}

	var (
		lastErr      error
		lastNetDur   time.Duration
		sawRateLimit bool
		retries      int
	)

	for attempt := 0; attempt < maxAttempts; attempt++ {
		serial := p.isSerial()

		var (
			resp      *http.Response
			netDur    time.Duration
			err       error
			shouldRet bool
		)

		runAttempt := func() {
			if serial {
				select {
				case <-p.serialGate:
					defer func() { p.serialGate <- struct{}{} }()
				case <-ctx.Done():
					err = ctx.Err()
					return
				}
			} else {
				if wErr := p.waitTurnMultiWorker(ctx); wErr != nil {
					err = wErr
					return
				}
			}

			var req *http.Request
			req, err = buildReq()
			if err != nil {
				return
			}
			reqURL := req.URL.String()

			if serial {
				if sErr := p.sleepUntilNextSlotSerial(ctx, reqURL); sErr != nil {
					err = sErr
					return
				}
			}

			attemptStart := time.Now()
			resp, err = client.Do(req)
			netDur = time.Since(attemptStart)
			lastNetDur = netDur
			if p.onProgress != nil {
				p.onProgress()
			}

			if err == nil {
				is429 := resp.StatusCode == http.StatusTooManyRequests
				isTransient5xx := resp.StatusCode == http.StatusBadGateway ||
					resp.StatusCode == http.StatusServiceUnavailable ||
					resp.StatusCode == http.StatusGatewayTimeout

				if is429 {
					sawRateLimit = true
				}

				if attempt < maxAttempts-1 && (is429 || isTransient5xx) {
					retries++
					shouldRet = true
					rawRA := resp.Header.Get("Retry-After")
					_ = resp.Body.Close()
					resp = nil
					if is429 || rawRA != "" {
						p.enterRateLimitCooldown(http.StatusTooManyRequests, rawRA, attempt, reqURL)
					} else {
						wait5xx := 600 * time.Millisecond * time.Duration(attempt+1)
						if serial {
							p.extendNextSlot(wait5xx)
						} else if sErr := sleepContext(ctx, wait5xx); sErr != nil {
							err = sErr
							shouldRet = false
						}
					}
					return
				}

				if !is429 && !isTransient5xx {
					p.recordSuccess(serial)
				} else if serial {
					p.extendNextSlot(1 * time.Second)
				}
				return
			}

			// Network/transport error on this attempt
			lastErr = err
			if attempt < maxAttempts-1 && ctx.Err() == nil {
				retries++
				shouldRet = true
				retryGap := 500 * time.Millisecond * time.Duration(attempt+1)
				if serial {
					p.extendNextSlot(retryGap)
				} else if sErr := sleepContext(ctx, retryGap); sErr != nil {
					err = sErr
					shouldRet = false
				}
			}
		}

		runAttempt()
		if shouldRet {
			continue
		}
		if err != nil {
			if lastErr == nil {
				lastErr = err
			}
			return nil, lastNetDur, retries, sawRateLimit, lastErr
		}
		if resp != nil {
			return resp, netDur, retries, sawRateLimit, nil
		}
		break
	}

	return nil, lastNetDur, retries, sawRateLimit, lastErr
}

// Engine executes bounded concurrent website crawls and AI-readiness audits.
type Engine struct {
	cfg        Config
	client     *http.Client
	cache      *crawlCache
	pacerMu    sync.Mutex
	hostPacers map[string]*hostPacer
}

// NewEngine constructs a crawler Engine with SSRF-guarded HTTP transport, conditional HTTP cache,
// and a per-domain pacer registry.
func NewEngine(cfg Config) *Engine {
	if cfg.UserAgent == "" {
		cfg.UserAgent = DefaultUserAgent
	}
	if cfg.RequestTimeout <= 0 {
		cfg.RequestTimeout = 20 * time.Second
	}
	if cfg.TotalTimeout <= 0 {
		cfg.TotalTimeout = defaultTotalTimeoutFloor
	}
	if cfg.MaxBodyBytes <= 0 {
		cfg.MaxBodyBytes = MaxBodyBytes
	}
	if cfg.MaxPages <= 0 {
		cfg.MaxPages = DefaultMaxPages
	}
	if cfg.MaxDepth <= 0 {
		cfg.MaxDepth = DefaultMaxDepth
	}
	if cfg.Concurrency <= 0 {
		cfg.Concurrency = DefaultConcurrency
	}
	return &Engine{
		cfg:        cfg,
		client:     NewHTTPClient(cfg),
		cache:      newCrawlCache(),
		hostPacers: make(map[string]*hostPacer),
	}
}

func (e *Engine) getOrCreateHostPacer(
	hostKey string,
	initial, minFast, maxDelay time.Duration,
	onBackoff func(statusCode int, wait time.Duration, targetURL string, serialMode bool),
	onProgress func(),
) *hostPacer {
	key := strings.ToLower(strings.TrimPrefix(hostKey, "www."))

	e.pacerMu.Lock()
	if e.hostPacers == nil {
		e.hostPacers = make(map[string]*hostPacer)
	}
	existing := e.hostPacers[key]
	if existing == nil {
		existing = newHostPacer(initial, minFast, maxDelay, e.cfg.AllowPrivateIPs, onBackoff, onProgress)
		e.hostPacers[key] = existing
		e.pacerMu.Unlock()
		return existing
	}
	e.pacerMu.Unlock()

	existing.mu.Lock()
	existing.onBackoff = onBackoff
	existing.onProgress = onProgress
	existing.maxDelay = maxDelay
	// Gently reset stale rate-limit state after 2 minutes of quiet so a host is not stuck slow forever
	if !existing.everRateLimited || time.Since(existing.lastRateLimitAt) > 2*time.Minute {
		existing.everRateLimited = false
		existing.hasRobotsDelay = false
		existing.consecutive429 = 0
		existing.politeness = initial
		existing.minPoliteness = minFast
	}
	existing.mu.Unlock()
	return existing
}

// Crawl performs robots.txt, llms.txt, XML sitemap discovery, bounded BFS HTML crawl, and audit scoring.
func (e *Engine) Crawl(ctx context.Context, tenantID string, req CrawlRequest) (*CrawlReport, error) {
	return e.CrawlWithProgress(ctx, tenantID, req, nil)
}

// CrawlWithProgress executes a full AI-readiness crawl while invoking onEvent (when non-nil)
// in real time as robots.txt, llms.txt, sitemaps, and individual HTML pages complete.
func (e *Engine) CrawlWithProgress(
	ctx context.Context,
	tenantID string,
	req CrawlRequest,
	onEvent func(CrawlProgressEvent),
) (*CrawlReport, error) {
	started := time.Now()

	// Keep requests stateless and cookie-less (matching Screaming Frog's default, Googlebot, and AI crawlers):
	// echoing Shopify/Cloudflare session cookies without a full browser triggers immediate HTTP 429 Retry-After: 60.
	runClient := e.client

	var eventMu sync.Mutex
	emit := func(ev CrawlProgressEvent) {
		if onEvent == nil {
			return
		}
		ev.ElapsedMs = time.Since(started).Milliseconds()
		eventMu.Lock()
		onEvent(ev)
		eventMu.Unlock()
	}

	validated, err := ValidateTargetURL(req.URL, e.cfg.AllowPrivateIPs)
	if err != nil {
		return nil, err
	}
	normStart, rootURL, err := NormalizeURL(validated.String(), nil)
	if err != nil {
		return nil, fmt.Errorf("invalid target url: %w", err)
	}

	crawlAll := req.CrawlAll || req.MaxPages < 0
	maxPages := clampRange(req.MaxPages, e.cfg.MaxPages, 1, HardMaxPages)
	maxDepth := clampRange(req.MaxDepth, e.cfg.MaxDepth, 0, HardMaxDepth)
	if crawlAll {
		maxPages = HardMaxPages
		if req.MaxDepth <= 0 {
			maxDepth = HardMaxDepth
		}
	}

	defaultConc := e.cfg.Concurrency
	if req.Concurrency <= 0 {
		if crawlAll || maxPages >= 100 {
			defaultConc = 3
		} else {
			defaultConc = 2
		}
	}
	concurrency := clampRange(req.Concurrency, defaultConc, 1, 3)
	if req.Concurrency > 3 {
		concurrency = clampRange(req.Concurrency, defaultConc, 1, HardMaxConcurrency)
	}
	respectRobots := true
	if req.RespectRobots != nil {
		respectRobots = *req.RespectRobots
	}

	// Honour custom short test timeouts (<45s), otherwise use a sliding activity watchdog
	// so actively progressing 500–25,000 page polite crawls are never artificially killed at 13m.
	useCustomShortTimeout := e.cfg.TotalTimeout > 0 && e.cfg.TotalTimeout < defaultTotalTimeoutFloor
	wallLimit := maxSafetyWallClock
	if useCustomShortTimeout {
		wallLimit = e.cfg.TotalTimeout
	}

	crawlCtx, cancel := context.WithTimeout(ctx, wallLimit)
	defer cancel()

	var (
		lastProgressNano atomic.Int64
		stopReasonMu     sync.Mutex
		customStopReason string
	)
	touchProgress := func() {
		lastProgressNano.Store(time.Now().UnixNano())
	}
	setStopReason := func(reason string) {
		stopReasonMu.Lock()
		if customStopReason == "" {
			customStopReason = reason
		}
		stopReasonMu.Unlock()
	}
	touchProgress()

	emit(CrawlProgressEvent{
		Phase:     "started",
		TargetURL: normStart,
		MaxPages:  maxPages,
		CrawlAll:  crawlAll,
		MaxDepth:  maxDepth,
	})

	initialPoliteness := 300 * time.Millisecond
	minFastPoliteness := 150 * time.Millisecond
	maxPoliteness := 3500 * time.Millisecond
	if e.cfg.AllowPrivateIPs {
		maxPoliteness = 800 * time.Millisecond
		if crawlAll || maxPages >= 50 {
			initialPoliteness = 2 * time.Millisecond
			minFastPoliteness = 2 * time.Millisecond
		} else {
			initialPoliteness = 15 * time.Millisecond
			minFastPoliteness = 10 * time.Millisecond
		}
	}

	pacer := e.getOrCreateHostPacer(
		rootURL.Host,
		initialPoliteness,
		minFastPoliteness,
		maxPoliteness,
		func(statusCode int, wait time.Duration, target string, serialMode bool) {
			modeNote := ""
			if serialMode {
				modeNote = " (single-worker polite mode)"
			}
			waitStr := fmt.Sprintf("%dms", wait.Milliseconds())
			if wait >= 2*time.Second {
				waitStr = fmt.Sprintf("%.1fs", wait.Seconds())
			}
			emit(CrawlProgressEvent{
				Phase:   "backoff",
				Message: fmt.Sprintf("Origin returned HTTP %d on %s — cooling down %s%s", statusCode, target, waitStr, modeNote),
			})
		},
		touchProgress,
	)

	// Step 1: Fetch robots.txt FIRST (sequentially) so session cookies, Crawl-delay, and Disallow rules
	// settle cleanly before issuing any /llms.txt or sitemap fetches.
	robotsReport, robotsRules := e.fetchRobots(crawlCtx, runClient, rootURL, pacer)
	touchProgress()
	rc := robotsReport
	emit(CrawlProgressEvent{
		Phase:  "robots_done",
		Robots: &rc,
	})

	if robotsReport.CrawlDelayS > 0 {
		delay := time.Duration(robotsReport.CrawlDelayS * float64(time.Second))
		if delay > 3500*time.Millisecond {
			delay = 3500 * time.Millisecond
		}
		pacer.setMinPoliteness(delay)
	}

	llmsReport := fetchLlmsTxtPaced(crawlCtx, runClient, e.cfg, rootURL, pacer, e.cache)
	touchProgress()
	lc := llmsReport
	emit(CrawlProgressEvent{
		Phase:   "llms_done",
		LlmsTxt: &lc,
	})

	// Step 2: Fetch priority XML sitemaps up to an initial preflight budget; remaining child sitemaps
	// in massive <sitemapindex> trees are streamed lazily on demand so startup never triggers WAF 429 bursts.
	preflightSitemapBudget := maxPages * 2
	if preflightSitemapBudget < 150 {
		preflightSitemapBudget = 150
	}
	if preflightSitemapBudget > 1200 {
		preflightSitemapBudget = 1200
	}
	if crawlAll {
		preflightSitemapBudget = 1200
	}
	sitemapReport, sitemapURLs, deferredSitemaps := fetchSitemapsPaced(
		crawlCtx,
		runClient,
		e.cfg,
		rootURL,
		robotsReport.Sitemaps,
		pacer,
		e.cache,
		preflightSitemapBudget,
	)
	touchProgress()

	isAllowedCrawlURL := func(raw string) (string, bool) {
		norm, parsed, uErr := NormalizeURL(raw, rootURL)
		if uErr != nil || parsed == nil {
			return "", false
		}
		if !IsSameOrigin(parsed, rootURL) || IsSkippableAsset(parsed) {
			return "", false
		}
		if norm != normStart && IsJunkCrawlURL(parsed) {
			return "", false
		}
		if respectRobots && robotsRules != nil {
			if eval := robotsRules.Evaluate(RobotsProductToken, parsed.RequestURI()); !eval.Allowed {
				return "", false
			}
		}
		return norm, true
	}

	// Pre-filter & sort sitemap URLs by identity/navigation relevance so backfill prefers high-value pages
	sortedSitemapURLs := make([]string, 0, len(sitemapURLs))
	sitemapSet := make(map[string]bool, len(sitemapURLs))
	discoveredAllowed := make(map[string]bool, len(sitemapURLs)+16)
	if normRoot, ok := isAllowedCrawlURL(normStart); ok {
		discoveredAllowed[normRoot] = true
	}
	for _, smRaw := range sitemapURLs {
		if normSM, ok := isAllowedCrawlURL(smRaw); ok {
			sitemapSet[normSM] = true
			if !discoveredAllowed[normSM] {
				discoveredAllowed[normSM] = true
				sortedSitemapURLs = append(sortedSitemapURLs, normSM)
			}
		}
	}
	sort.SliceStable(sortedSitemapURLs, func(i, j int) bool {
		return identityPathScore(sortedSitemapURLs[i]) > identityPathScore(sortedSitemapURLs[j])
	})

	sc := sitemapReport
	var preflightScore *ScoreBreakdown
	if onEvent != nil {
		ps := ComputeLiveScore(normStart, robotsReport, llmsReport, sitemapReport, sitemapSet, nil)
		preflightScore = &ps
	}
	emit(CrawlProgressEvent{
		Phase:           "sitemap_done",
		Sitemap:         &sc,
		CrawlAll:        crawlAll,
		DiscoveredCount: len(discoveredAllowed),
		Score:           preflightScore,
	})

	// Step 3: Seed BFS frontier with target root URL FIRST so real HTML links are crawled before sitemap filler
	initCap := maxPages
	if initCap > 128 {
		initCap = 128
	}
	var (
		mu                        sync.Mutex
		cond                      = sync.NewCond(&mu)
		queue                     = make([]queueItem, 0, initCap*2)
		visited                   = make(map[string]bool, initCap*2)
		redirectAliases           = make(map[string]bool)
		recordedFinalURL          = make(map[string]int, initCap)
		results                   = make([]PageResult, 0, initCap)
		pending                   int
		reserved                  int
		rootFetched               bool
		expandingSitemap          bool
		hasHighIdentity           bool
		sitemapCursor             int
		consecutiveUnrecovered429 int
		anyPageSucceeded          bool
		lastLiveScoreAt           time.Time
		lastLiveScore             ScoreBreakdown
	)

	enqueueLocked := func(raw string, depth int) bool {
		if depth > maxDepth || reserved >= maxPages {
			return false
		}
		norm, ok := isAllowedCrawlURL(raw)
		if !ok {
			return false
		}
		if !redirectAliases[norm] {
			discoveredAllowed[norm] = true
		}
		if visited[norm] {
			return false
		}
		visited[norm] = true
		reserved++
		if identityPathScore(norm) >= 75 {
			hasHighIdentity = true
		}
		queue = append(queue, queueItem{url: norm, depth: depth})
		return true
	}

	backfillFromSitemapLocked := func(batchLimit int) {
		if maxDepth < 1 || batchLimit <= 0 {
			return
		}
		added := 0
		for reserved < maxPages && sitemapCursor < len(sortedSitemapURLs) && added < batchLimit {
			cand := sortedSitemapURLs[sitemapCursor]
			sitemapCursor++
			if enqueueLocked(cand, 1) {
				added++
			}
		}
	}

	sitemapBatchSize := concurrency * 4
	if sitemapBatchSize < 12 {
		sitemapBatchSize = 12
	}

	rootOrigin := rootURL.Scheme + "://" + rootURL.Host
	enqueueLocked(normStart, 0)
	// If root URL itself was disallowed by robots.txt, backfill immediately from allowed sitemap URLs
	if len(queue) == 0 {
		rootFetched = true
		backfillFromSitemapLocked(sitemapBatchSize)
	}

	// Sliding stall watchdog + context wakeup notifier
	doneWatch := make(chan struct{})
	go func() {
		ticker := time.NewTicker(5 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-crawlCtx.Done():
				mu.Lock()
				cond.Broadcast()
				mu.Unlock()
				return
			case <-doneWatch:
				return
			case <-ticker.C:
				if !useCustomShortTimeout {
					idleDur := time.Since(time.Unix(0, lastProgressNano.Load()))
					if idleDur > slidingStallTimeout {
						setStopReason(fmt.Sprintf("Crawl stalled with no network response for %s", slidingStallTimeout.Round(time.Second)))
						cancel()
						return
					}
				}
			}
		}
	}()

	// Step 4: Bounded worker pool coordinated via sync.Cond
	var workersWG sync.WaitGroup
	if concurrency > maxPages {
		concurrency = maxPages
	}
	workersWG.Add(concurrency)
	for w := 0; w < concurrency; w++ {
		go func() {
			defer workersWG.Done()
			for {
				mu.Lock()
				for {
					for len(queue) == 0 && (pending > 0 || expandingSitemap) && crawlCtx.Err() == nil {
						cond.Wait()
					}
					if len(queue) == 0 && crawlCtx.Err() == nil && rootFetched && reserved < maxPages {
						if sitemapCursor < len(sortedSitemapURLs) {
							backfillFromSitemapLocked(sitemapBatchSize)
						}
						if len(queue) == 0 && !expandingSitemap && maxDepth >= 1 && deferredSitemaps.hasMore() {
							expandingSitemap = true
							mu.Unlock()

							smURL, morePages, ok := deferredSitemaps.fetchNext(crawlCtx)
							touchProgress()

							var updatedSitemapEvt *CrawlProgressEvent
							mu.Lock()
							expandingSitemap = false
							if ok {
								sitemapReport.URLs = append(sitemapReport.URLs, smURL)
								sitemapReport.DiscoveredPages = deferredSitemaps.totalDiscovered

								// Copy-on-write sitemapSet so concurrent ComputeLiveScore readers stay race-free
								nextSitemapSet := make(map[string]bool, len(sitemapSet)+len(morePages))
								for k, v := range sitemapSet {
									nextSitemapSet[k] = v
								}
								newSorted := make([]string, 0, len(morePages))
								for _, smRaw := range morePages {
									if normSM, allowed := isAllowedCrawlURL(smRaw); allowed {
										if !nextSitemapSet[normSM] {
											nextSitemapSet[normSM] = true
											if !visited[normSM] {
												newSorted = append(newSorted, normSM)
											}
										}
										if !redirectAliases[normSM] {
											discoveredAllowed[normSM] = true
										}
									}
								}
								sitemapSet = nextSitemapSet
								sort.SliceStable(newSorted, func(i, j int) bool {
									return identityPathScore(newSorted[i]) > identityPathScore(newSorted[j])
								})
								sortedSitemapURLs = append(sortedSitemapURLs, newSorted...)
								backfillFromSitemapLocked(sitemapBatchSize)
								if onEvent != nil {
									scCopy := sitemapReport
									updatedSitemapEvt = &CrawlProgressEvent{
										Phase:           "sitemap_done",
										Sitemap:         &scCopy,
										CrawlAll:        crawlAll,
										DiscoveredCount: len(discoveredAllowed),
									}
								}
							}
							cond.Broadcast()
							if updatedSitemapEvt != nil {
								mu.Unlock()
								emit(*updatedSitemapEvt)
								mu.Lock()
							}
							continue
						}
					}
					break
				}
				if len(queue) == 0 || crawlCtx.Err() != nil {
					mu.Unlock()
					return
				}
				item := queue[0]
				queue[0] = queueItem{}
				queue = queue[1:]
				if len(queue) == 0 {
					queue = queue[:0]
				} else if cap(queue) > 1024 && len(queue)*4 < cap(queue) {
					compact := make([]queueItem, len(queue), len(queue)*2+64)
					copy(compact, queue)
					queue = compact
				}
				pending++
				mu.Unlock()

				extracted := e.fetchAndExtract(crawlCtx, runClient, item.url, item.depth, pacer)
				touchProgress()

				mu.Lock()
				if item.depth == 0 {
					rootFetched = true
				}
				storedPage := extracted.Page
				if storedPage.StatusCode == http.StatusTooManyRequests {
					consecutiveUnrecovered429++
					// If the origin has NEVER returned a 2xx/3xx, it is hard-blocking us from request #1 — fail fast in
					// ~3 pages instead of burning 10+ minutes cycling Retry-After cooldowns on a blocked IP/fingerprint.
					blockLimit := sustainedWAF429Limit
					if !anyPageSucceeded {
						blockLimit = 3
					}
					if !e.cfg.AllowPrivateIPs && consecutiveUnrecovered429 >= blockLimit {
						setStopReason(fmt.Sprintf(
							"Origin WAF/CDN is rate-limiting this crawler (%d consecutive HTTP 429 responses after full Retry-After cooldowns, %d pages succeeded) — allowlist the Engenox crawler IP/User-Agent in the site's WAF or retry later",
							consecutiveUnrecovered429, len(results),
						))
						cancel()
					}
				} else if storedPage.StatusCode > 0 {
					consecutiveUnrecovered429 = 0
					if storedPage.StatusCode < 400 {
						anyPageSucceeded = true
					}
				}

				// Keep memory & final JSON payload compact on 500–25,000 page crawls while retaining
				// full text excerpts on top/identity pages and concise inspector snippets everywhere.
				if len(results) >= 80 && item.depth > 1 && identityPathScore(storedPage.FinalURL) < 70 {
					storedPage.BodyExcerpt = ""
					if len(storedPage.TextSnippet) > 400 {
						storedPage.TextSnippet = truncateRunesWordBoundary(storedPage.TextSnippet, 360)
					}
				}

				if storedPage.FinalURL != "" && storedPage.FinalURL != item.url {
					visited[storedPage.FinalURL] = true
					if normFinal, ok := isAllowedCrawlURL(storedPage.FinalURL); ok {
						if storedPage.RedirectCount < 3 && storedPage.StatusCode >= 200 && storedPage.StatusCode < 400 {
							redirectAliases[item.url] = true
							delete(discoveredAllowed, item.url)
						}
						if !redirectAliases[normFinal] {
							discoveredAllowed[normFinal] = true
						}
					}
				}

				isDuplicateFinal := false
				if storedPage.Error == "" && storedPage.StatusCode >= 200 && storedPage.StatusCode < 400 && storedPage.FinalURL != "" && storedPage.RedirectCount < 3 {
					if existingIdx, exists := recordedFinalURL[storedPage.FinalURL]; exists {
						isDuplicateFinal = true
						if storedPage.RedirectCount == 0 && results[existingIdx].RedirectCount > 0 {
							aliasURL := results[existingIdx].URL
							redirectAliases[aliasURL] = true
							delete(discoveredAllowed, aliasURL)
							results[existingIdx].URL = storedPage.URL
							results[existingIdx].RedirectCount = 0
						}
						if item.url != storedPage.FinalURL {
							redirectAliases[item.url] = true
							delete(discoveredAllowed, item.url)
						}
						if reserved > len(results) {
							reserved--
						}
					} else {
						recordedFinalURL[storedPage.FinalURL] = len(results)
					}
				}

				if !isDuplicateFinal {
					results = append(results, storedPage)
				}
				crawledNow := len(results)

				for _, dURL := range extracted.DiscoveredURLs {
					if normD, ok := isAllowedCrawlURL(dURL); ok && !redirectAliases[normD] {
						discoveredAllowed[normD] = true
					}
				}

				if item.depth < maxDepth && reserved < maxPages {
					discovered := extracted.DiscoveredURLs
					if len(discovered) > 1 {
						discovered = append([]string(nil), discovered...)
						sort.SliceStable(discovered, func(i, j int) bool {
							return identityPathScore(discovered[i]) > identityPathScore(discovered[j])
						})
					}
					if item.depth == 0 {
						if req.PrioritizeIdentity {
							for _, smCand := range sortedSitemapURLs {
								if hasHighIdentity || reserved >= maxPages {
									break
								}
								if identityPathScore(smCand) >= 75 {
									enqueueLocked(smCand, 1)
								}
							}
						}
						// Enqueue high-identity root HTML links (>= 50: /about, /pricing, /features, /docs, /products) first
						for _, nextURL := range discovered {
							if reserved >= maxPages {
								break
							}
							if identityPathScore(nextURL) >= 50 {
								enqueueLocked(nextURL, item.depth+1)
							}
						}
						if req.PrioritizeIdentity && !hasHighIdentity && reserved < maxPages {
							for _, fallbackPath := range []string{"/about", "/about-us", "/pages/about-us", "/contact-us"} {
								if reserved >= maxPages {
									break
								}
								enqueueLocked(rootOrigin+fallbackPath, 1)
							}
						}
						// Seed clean canonical sitemap URLs ahead of low-priority deep link-following
						if len(sortedSitemapURLs) > 0 && reserved < maxPages && sitemapCursor < len(sortedSitemapURLs) {
							backfillFromSitemapLocked(maxPages - reserved)
						}
					}
					for _, nextURL := range discovered {
						if reserved >= maxPages {
							break
						}
						enqueueLocked(nextURL, item.depth+1)
					}
				}

				if rootFetched && reserved < maxPages && sitemapCursor < len(sortedSitemapURLs) {
					if crawlAll && len(queue) < concurrency*2 {
						backfillFromSitemapLocked(sitemapBatchSize)
					} else if len(queue) == 0 && pending == 1 {
						backfillFromSitemapLocked(sitemapBatchSize)
					}
				}

				queuedNow := len(queue)
				discoveredNow := len(discoveredAllowed)
				pending--

				var (
					pagesForLiveScore []PageResult
					sitemapSetSnap    map[string]bool
					sitemapRepSnap    SitemapReport
				)
				nowTick := time.Now()
				if onEvent != nil && !isDuplicateFinal {
					if crawledNow <= 100 || (queuedNow == 0 && pending == 0) || nowTick.Sub(lastLiveScoreAt) >= 180*time.Millisecond {
						pagesForLiveScore = append([]PageResult(nil), results...)
						sitemapSetSnap = sitemapSet
						sitemapRepSnap = sitemapReport
						lastLiveScoreAt = nowTick
					}
				}
				if onEvent != nil && isDuplicateFinal && queuedNow == 0 && pending == 0 && len(results) > 0 {
					pagesForLiveScore = append([]PageResult(nil), results...)
					sitemapSetSnap = sitemapSet
					sitemapRepSnap = sitemapReport
				}
				cachedScore := lastLiveScore
				cond.Broadcast()
				mu.Unlock()

				if onEvent != nil && !isDuplicateFinal {
					var scoreToEmit ScoreBreakdown
					if len(pagesForLiveScore) > 0 {
						scoreToEmit = ComputeLiveScore(normStart, robotsReport, llmsReport, sitemapRepSnap, sitemapSetSnap, pagesForLiveScore)
						mu.Lock()
						if crawledNow >= lastLiveScore.MetricsCount() {
							lastLiveScore = scoreToEmit
						}
						mu.Unlock()
					} else {
						scoreToEmit = cachedScore
					}
					pageCopy := storedPage
					emit(CrawlProgressEvent{
						Phase:           "page_crawled",
						MaxPages:        maxPages,
						CrawlAll:        crawlAll,
						CrawledCount:    crawledNow,
						QueuedCount:     queuedNow,
						DiscoveredCount: discoveredNow,
						Score:           &scoreToEmit,
						Page:            &pageCopy,
					})
				}
			}
		}()
	}

	workersWG.Wait()
	close(doneWatch)

	stopReasonMu.Lock()
	truncatedReason := customStopReason
	stopReasonMu.Unlock()

	if truncatedReason == "" {
		if crawlAll && len(results) >= HardMaxPages && (len(discoveredAllowed) > len(results) || deferredSitemaps.hasMore()) {
			truncatedReason = fmt.Sprintf("Reached %d-page safety cap (%d unique URLs discovered)", HardMaxPages, len(discoveredAllowed))
		} else if crawlCtx.Err() == context.DeadlineExceeded && ctx.Err() == nil && (len(queue) > 0 || (len(results) < maxPages && (sitemapCursor < len(sortedSitemapURLs) || deferredSitemaps.hasMore()))) {
			truncatedReason = fmt.Sprintf("Reached %s crawl safety deadline after %d pages", wallLimit.Round(time.Second), len(results))
		}
	}

	// Sort deterministically by (Depth ASC, FinalURL ASC) so worker completion timing never alters audit scores.
	sort.SliceStable(results, func(i, j int) bool {
		if results[i].Depth != results[j].Depth {
			return results[i].Depth < results[j].Depth
		}
		if results[i].FinalURL != results[j].FinalURL {
			return results[i].FinalURL < results[j].FinalURL
		}
		return results[i].URL < results[j].URL
	})

	score, findings := AuditWithSitemap(normStart, robotsReport, llmsReport, sitemapReport, sitemapSet, results)
	brandProfile := ExtractBrandProfile(normStart, llmsReport, results)

	cachedPages := 0
	for i := range results {
		if results[i].FromCache {
			cachedPages++
		}
	}

	report := &CrawlReport{
		TargetURL:       normStart,
		RootOrigin:      rootOrigin,
		TenantID:        tenantID,
		CrawledAt:       time.Now().UTC().Format(time.RFC3339),
		DurationMs:      time.Since(started).Milliseconds(),
		PagesCrawled:    len(results),
		CachedPages:     cachedPages,
		DiscoveredCount: len(discoveredAllowed),
		CrawlAll:        crawlAll,
		TruncatedReason: truncatedReason,
		Score:           score,
		Robots:          robotsReport,
		LlmsTxt:         llmsReport,
		Sitemap:         sitemapReport,
		Pages:           results,
		Findings:        findings,
		BrandProfile:    brandProfile,
	}

	emit(CrawlProgressEvent{
		Phase:           "complete",
		TargetURL:       normStart,
		MaxPages:        maxPages,
		CrawlAll:        crawlAll,
		MaxDepth:        maxDepth,
		CrawledCount:    len(results),
		DiscoveredCount: len(discoveredAllowed),
		Report:          report,
	})

	return report, nil
}

// identityPathScore ranks URLs likely to contain authoritative Brand Card & product architecture attributes.
func identityPathScore(rawURL string) int {
	parsed, err := url.Parse(rawURL)
	if err != nil {
		return 0
	}
	p := strings.ToLower(strings.TrimSuffix(parsed.Path, "/"))
	switch p {
	case "/about", "/about-us", "/pages/about", "/pages/about-us", "/our-story", "/pages/our-story", "/company", "/who-we-are":
		return 100
	case "/contact", "/contact-us", "/pages/contact", "/pages/contact-us", "/team", "/leadership", "/careers", "/press", "/investors":
		return 80
	case "/products", "/services", "/solutions", "/pricing", "/docs", "/documentation", "/features", "/platform", "/faq", "/pages/faq":
		return 65
	case "/collections", "/blog", "/customers", "/case-studies", "/security":
		return 45
	}
	if strings.Contains(p, "about") || strings.Contains(p, "our-story") || strings.Contains(p, "who-we-are") {
		return 90
	}
	if strings.Contains(p, "contact") || strings.Contains(p, "company") || strings.Contains(p, "leadership") || strings.Contains(p, "team") {
		return 75
	}
	if strings.Contains(p, "pricing") || strings.Contains(p, "docs") || strings.Contains(p, "product") || strings.Contains(p, "faq") {
		return 55
	}
	if strings.Contains(p, "/cart") || strings.Contains(p, "/checkout") || strings.Contains(p, "/login") || strings.Contains(p, "/signin") || strings.Contains(p, "/account") || strings.Contains(p, "/search") || strings.Contains(p, "/privacy") || strings.Contains(p, "/terms") || strings.Contains(p, "/refund") || strings.Contains(p, "/shipping") {
		return 0
	}
	return 15
}

func (e *Engine) fetchRobots(ctx context.Context, baseClient *http.Client, rootURL *url.URL, pacer *hostPacer) (RobotsReport, *RobotsRules) {
	robotsURL := rootURL.Scheme + "://" + rootURL.Host + "/robots.txt"
	report := RobotsReport{URL: robotsURL}
	cached, hasCached := e.cache.getMeta(robotsURL)

	resp, _, _, _, err := pacer.doWithRetry(ctx, baseClient, func() (*http.Request, error) {
		req, rErr := http.NewRequestWithContext(ctx, http.MethodGet, robotsURL, nil)
		if rErr != nil {
			return nil, rErr
		}
		req.Header.Set("User-Agent", e.cfg.UserAgent)
		req.Header.Set("Accept", "text/plain, */*;q=0.1")
		req.Header.Set("Accept-Language", "en-US,en;q=0.9")
		if hasCached {
			applyConditionalHeaders(req, cached.etag, cached.lastModified)
		}
		return req, nil
	})
	if err != nil {
		report.Error = err.Error()
		report.BotAccess = (&RobotsRules{}).EvaluateAll("/")
		return report, nil
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode == http.StatusNotModified && hasCached {
		rules := ParseRobots(string(cached.body))
		report.StatusCode = http.StatusOK
		report.Found = true
		report.Sitemaps = rules.Sitemaps()
		report.BotAccess = rules.EvaluateAll("/")
		if selfEval := rules.Evaluate(RobotsProductToken, "/"); selfEval.CrawlDelaySeconds > 0 {
			report.CrawlDelayS = selfEval.CrawlDelaySeconds
		}
		return report, rules
	}

	report.StatusCode = resp.StatusCode
	if resp.StatusCode != http.StatusOK {
		report.BotAccess = (&RobotsRules{}).EvaluateAll("/")
		return report, nil
	}

	raw, err := io.ReadAll(io.LimitReader(resp.Body, e.cfg.MaxBodyBytes))
	if err != nil {
		report.Error = err.Error()
		report.BotAccess = (&RobotsRules{}).EvaluateAll("/")
		return report, nil
	}

	// Reject SPA HTML catch-all served at /robots.txt
	lowerCT := strings.ToLower(resp.Header.Get("Content-Type"))
	trimmedRobots := strings.TrimSpace(string(raw))
	lowerRobotsPrefix := strings.ToLower(trimmedRobots)
	if len(lowerRobotsPrefix) > 256 {
		lowerRobotsPrefix = lowerRobotsPrefix[:256]
	}
	if strings.Contains(lowerCT, "text/html") || strings.HasPrefix(lowerRobotsPrefix, "<!doctype") || strings.HasPrefix(lowerRobotsPrefix, "<html") {
		report.BotAccess = (&RobotsRules{}).EvaluateAll("/")
		return report, nil
	}

	e.cache.putMeta(robotsURL, cachedMetaEntry{
		etag:         resp.Header.Get("ETag"),
		lastModified: resp.Header.Get("Last-Modified"),
		body:         raw,
		contentType:  resp.Header.Get("Content-Type"),
		finalURL:     robotsURL,
	})

	rules := ParseRobots(string(raw))
	report.Found = true
	report.Sitemaps = rules.Sitemaps()
	report.BotAccess = rules.EvaluateAll("/")
	if selfEval := rules.Evaluate(RobotsProductToken, "/"); selfEval.CrawlDelaySeconds > 0 {
		report.CrawlDelayS = selfEval.CrawlDelaySeconds
	}
	return report, rules
}

func (e *Engine) fetchAndExtract(ctx context.Context, baseClient *http.Client, targetURL string, depth int, pacer *hostPacer) ExtractResult {
	redirects := 0
	cached, hasCached := e.cache.getPage(targetURL)

	client := *baseClient
	origRedirect := client.CheckRedirect
	client.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		redirects = len(via)
		if origRedirect != nil {
			return origRedirect(req, via)
		}
		return nil
	}

	resp, netDur, retries, sawRateLimit, err := pacer.doWithRetry(ctx, &client, func() (*http.Request, error) {
		redirects = 0
		req, rErr := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
		if rErr != nil {
			return nil, rErr
		}
		req.Header.Set("User-Agent", e.cfg.UserAgent)
		req.Header.Set("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
		req.Header.Set("Accept-Language", "en-US,en;q=0.9")
		if hasCached {
			applyConditionalHeaders(req, cached.etag, cached.lastModified)
		}
		return req, nil
	})
	if err != nil {
		return ExtractResult{
			Page: PageResult{
				URL:             targetURL,
				FinalURL:        targetURL,
				Depth:           depth,
				LatencyMs:       max(0, netDur.Milliseconds()),
				CanonicalStatus: "missing",
				RateLimited:     sawRateLimit,
				RetryCount:      retries,
				Error:           err.Error(),
			},
		}
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode == http.StatusNotModified && hasCached {
		res := cached.extracted
		res.Page.URL = targetURL
		if res.Page.FinalURL == "" {
			res.Page.FinalURL = cached.finalURL
		}
		res.Page.StatusCode = http.StatusOK
		res.Page.RedirectCount = cached.redirects
		res.Page.LatencyMs = max(0, netDur.Milliseconds())
		res.Page.ContentType = cached.contentType
		res.Page.Depth = depth
		res.Page.FromCache = true
		res.Page.RateLimited = sawRateLimit
		res.Page.RetryCount = retries
		return res
	}

	finalURL := targetURL
	if resp.Request != nil && resp.Request.URL != nil {
		if normFinal, _, nErr := NormalizeURL(resp.Request.URL.String(), nil); nErr == nil {
			finalURL = normFinal
		} else {
			finalURL = resp.Request.URL.String()
		}
	}

	contentType := resp.Header.Get("Content-Type")
	xRobots := resp.Header.Get("X-Robots-Tag")
	is429 := resp.StatusCode == http.StatusTooManyRequests

	if !isHTMLContentType(contentType) || resp.StatusCode >= 400 {
		return ExtractResult{
			Page: PageResult{
				URL:             targetURL,
				FinalURL:        finalURL,
				StatusCode:      resp.StatusCode,
				RedirectCount:   redirects,
				LatencyMs:       max(0, netDur.Milliseconds()),
				ContentType:     contentType,
				XRobotsTag:      xRobots,
				NoIndex:         hasNoIndexOrNoAI(xRobots),
				CanonicalStatus: "missing",
				Depth:           depth,
				RateLimited:     is429 || sawRateLimit,
				RetryCount:      retries,
			},
		}
	}

	readStart := time.Now()
	body, err := io.ReadAll(io.LimitReader(resp.Body, e.cfg.MaxBodyBytes))
	trueServerLatencyMs := max(0, (netDur + time.Since(readStart)).Milliseconds())
	if err != nil {
		return ExtractResult{
			Page: PageResult{
				URL:             targetURL,
				FinalURL:        finalURL,
				StatusCode:      resp.StatusCode,
				RedirectCount:   redirects,
				LatencyMs:       trueServerLatencyMs,
				ContentType:     contentType,
				CanonicalStatus: "missing",
				Depth:           depth,
				RateLimited:     sawRateLimit,
				RetryCount:      retries,
				Error:           err.Error(),
			},
		}
	}

	extracted := ExtractPage(finalURL, body, xRobots)
	extracted.Page.URL = targetURL
	extracted.Page.StatusCode = resp.StatusCode
	extracted.Page.RedirectCount = redirects
	extracted.Page.LatencyMs = trueServerLatencyMs
	extracted.Page.ContentType = contentType
	extracted.Page.Depth = depth
	extracted.Page.RateLimited = sawRateLimit
	extracted.Page.RetryCount = retries

	if resp.StatusCode == http.StatusOK {
		e.cache.putPage(targetURL, cachedPageEntry{
			etag:         resp.Header.Get("ETag"),
			lastModified: resp.Header.Get("Last-Modified"),
			statusCode:   resp.StatusCode,
			contentType:  contentType,
			xRobotsTag:   xRobots,
			finalURL:     finalURL,
			redirects:    redirects,
			extracted:    extracted,
		})
	}
	return extracted
}

func sleepContext(ctx context.Context, d time.Duration) error {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

func clampRange(val, fallback, minVal, maxVal int) int {
	if val <= 0 {
		val = fallback
	}
	if val < minVal {
		return minVal
	}
	if val > maxVal {
		return maxVal
	}
	return val
}
