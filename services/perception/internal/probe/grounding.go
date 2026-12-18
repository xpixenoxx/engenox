// internal/probe/grounding.go — Live web-grounded surface probe simulator when paid LLM
// API keys are not configured. Inspects real website HTML, JSON-LD, /llms.txt, meta robots,
// visible page text, and RFC 9309 robots.txt rules for each AI surface's exact crawler bot.

package probe

import (
	"context"
	"fmt"
	"net/url"
	"sort"
	"strings"
	"sync"
	"time"

	entityv1 "github.com/engenox/contracts/generated/go/engenox/entity/v1"
	"github.com/engenox/perception/internal/crawler"
)

type cachedCrawl struct {
	report    *crawler.CrawlReport
	expiresAt time.Time
}

type inflightCrawl struct {
	done   chan struct{}
	report *crawler.CrawlReport
	err    error
}

// GroundResult contains the web-grounded AnswerEvent, calibrated readiness confidence,
// honest evidence-derived stance, and matched/missing query topic tokens.
type GroundResult struct {
	Answer        *entityv1.AnswerEvent
	Confidence    float64
	Stance        string // "POSITIVE" | "NEUTRAL" | "NEGATIVE" | "MISREPRESENTED" | "OMITTED"
	StanceReason  string
	MatchedTopics []string
	MissingTopics []string
}

// WebGroundingEngine evaluates what an AI surface can retrieve and cite from a brand's
// live web presence using surface-specific crawler bots and a 60s TTL singleflight crawl cache.
type WebGroundingEngine struct {
	engine       *crawler.Engine
	cacheTTL     time.Duration
	totalTimeout time.Duration

	mu       sync.Mutex
	cache    map[string]cachedCrawl
	inFlight map[string]*inflightCrawl
}

// NewWebGroundingEngine wraps a crawler.Engine with a short-lived singleflight cache so parallel
// multi-surface probes ("ALL") crawl the target website only once.
func NewWebGroundingEngine(cfg crawler.Config) *WebGroundingEngine {
	if cfg.MaxPages <= 0 || cfg.MaxPages > 5 {
		cfg.MaxPages = 5
	}
	if cfg.MaxDepth <= 0 || cfg.MaxDepth > 1 {
		cfg.MaxDepth = 1
	}
	if cfg.Concurrency <= 0 || cfg.Concurrency > 2 {
		cfg.Concurrency = 2
	}
	if !cfg.AllowPrivateIPs && cfg.RequestTimeout < 15*time.Second {
		cfg.RequestTimeout = 15 * time.Second
	} else if cfg.RequestTimeout <= 0 {
		cfg.RequestTimeout = 10 * time.Second
	}
	if !cfg.AllowPrivateIPs && cfg.TotalTimeout < 35*time.Second {
		cfg.TotalTimeout = 35 * time.Second
	} else if cfg.TotalTimeout <= 0 {
		cfg.TotalTimeout = 20 * time.Second
	}
	return &WebGroundingEngine{
		engine:       crawler.NewEngine(cfg),
		cacheTTL:     60 * time.Second,
		totalTimeout: cfg.TotalTimeout,
		cache:        make(map[string]cachedCrawl),
		inFlight:     make(map[string]*inflightCrawl),
	}
}

type surfaceBotSpec struct {
	displaySurface string
	primaryBot     string
	fallbackBot    string
}

func botsForSurface(surface entityv1.Surface) surfaceBotSpec {
	switch surface {
	case entityv1.Surface_SURFACE_CHATGPT:
		return surfaceBotSpec{displaySurface: "ChatGPT Search", primaryBot: "OAI-SearchBot", fallbackBot: "GPTBot"}
	case entityv1.Surface_SURFACE_PERPLEXITY:
		return surfaceBotSpec{displaySurface: "Perplexity Sonar", primaryBot: "PerplexityBot", fallbackBot: "PerplexityBot"}
	case entityv1.Surface_SURFACE_GEMINI:
		return surfaceBotSpec{displaySurface: "Google Gemini", primaryBot: "Google-Extended", fallbackBot: "Googlebot"}
	case entityv1.Surface_SURFACE_CLAUDE:
		return surfaceBotSpec{displaySurface: "Anthropic Claude", primaryBot: "ClaudeBot", fallbackBot: "ClaudeBot"}
	case entityv1.Surface_SURFACE_GROK:
		return surfaceBotSpec{displaySurface: "xAI Grok", primaryBot: "CCBot", fallbackBot: "CCBot"}
	default:
		return surfaceBotSpec{displaySurface: "ChatGPT Search", primaryBot: "OAI-SearchBot", fallbackBot: "GPTBot"}
	}
}

// FetchBrandIdentity derives a BrandIdentityContext from the live website's homepage
// JSON-LD, meta description, title, and H1 (reusing the 60s singleflight crawl cache).
// Bounded to 5 seconds so live API probes never stall if a site is slow.
func (g *WebGroundingEngine) FetchBrandIdentity(
	ctx context.Context,
	tenantID string,
	brandWebsite string,
) BrandIdentityContext {
	var out BrandIdentityContext
	out.Website = strings.TrimSpace(brandWebsite)
	if out.Website == "" {
		return out
	}

	subCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	report, err := g.getOrCrawl(subCtx, tenantID, out.Website)
	if err != nil || report == nil || len(report.Pages) == 0 {
		return out
	}

	var descParts []string
	var industryParts []string
	for i, p := range report.Pages {
		if p.StatusCode < 200 || p.StatusCode >= 300 || p.NoIndex {
			continue
		}
		for _, ent := range p.JSONLDEntities {
			if out.Name == "" && strings.TrimSpace(ent.Name) != "" {
				out.Name = strings.TrimSpace(ent.Name)
			}
			if d := strings.TrimSpace(ent.Description); d != "" {
				descParts = append(descParts, d)
			}
		}
		for _, t := range p.JSONLDTypes {
			if cleanT := strings.TrimSpace(t); cleanT != "" {
				industryParts = append(industryParts, cleanT)
			}
		}
		if i == 0 {
			if t := strings.TrimSpace(p.Title); t != "" {
				descParts = append(descParts, t)
			}
			if m := strings.TrimSpace(p.MetaDescription); m != "" {
				descParts = append(descParts, m)
			}
			for _, h1 := range p.H1s {
				if cleanH := strings.TrimSpace(h1); cleanH != "" {
					descParts = append(descParts, cleanH)
				}
			}
			if b := strings.TrimSpace(p.BodyExcerpt); b != "" {
				descParts = append(descParts, truncateRunes(b, 350))
			}
		}
	}

	out.Description = strings.Join(descParts, " · ")
	out.Industry = strings.Join(industryParts, " ")
	return out
}

// GroundProbe evaluates whether the target AI surface can crawl, ground, and cite the
// brand's live website for req.QueryTemplate, returning an evidence-backed GroundResult.
func (g *WebGroundingEngine) GroundProbe(
	ctx context.Context,
	tenantID string,
	req ProbeRequest,
) (*GroundResult, error) {
	report, err := g.getOrCrawl(ctx, tenantID, req.BrandWebsite)
	if err != nil {
		return nil, err
	}

	spec := botsForSurface(req.Surface)
	modelID := "web-grounded:" + spec.primaryBot
	brandLabel := strings.TrimSpace(req.BrandName)
	if brandLabel == "" {
		brandLabel = report.RootOrigin
	}

	// 1. Check RFC 9309 robots.txt rules for this specific AI surface's crawler bot(s).
	blockedBot, matchedRule := checkSurfaceBotBlocked(report.Robots, spec)
	if blockedBot != "" {
		snippet := fmt.Sprintf(
			"[Web-Grounded Audit · %s] %s (%s) is BLOCKED by %s (%s). Because %s cannot crawl %s, this surface omits direct citations for query %q.",
			spec.displaySurface,
			blockedBot,
			spec.displaySurface,
			displayWithoutScheme(report.Robots.URL),
			matchedRule,
			blockedBot,
			displayWithoutScheme(report.RootOrigin),
			req.QueryTemplate,
		)
		return &GroundResult{
			Answer:       buildGroundedAnswerEvent(req, req.Surface, modelID, snippet, nil),
			Confidence:   0.12,
			Stance:       "OMITTED",
			StanceReason: fmt.Sprintf("%s is blocked by robots.txt (%s)", blockedBot, matchedRule),
		}, nil
	}

	// 2. Partition query into brand tokens, broad overview words, and specific topic tokens.
	brandTokens := tokenizeQuery(brandLabel)
	brandSet := make(map[string]bool, len(brandTokens))
	for _, bt := range brandTokens {
		brandSet[stemWord(bt)] = true
	}

	queryTokens := tokenizeQuery(req.QueryTemplate)
	var specificTopicTokens []string
	var overviewMatchedQueryTokens []string
	for _, qt := range queryTokens {
		stemmed := stemWord(qt)
		if brandSet[stemmed] {
			continue
		}
		if overviewTokens[qt] || overviewTokens[stemmed] {
			overviewMatchedQueryTokens = append(overviewMatchedQueryTokens, qt)
			continue
		}
		specificTopicTokens = append(specificTopicTokens, qt)
	}
	isOverviewQuery := len(specificTopicTokens) == 0

	// 3. Collect crawled 2xx non-noindex pages and evaluate topic match against page + JSON-LD + visible body.
	type scoredPage struct {
		page            crawler.PageResult
		matchedTopics   []string
		missingTopics   []string
		totalScore      int
	}

	var indexableCount int
	var matchedPages []scoredPage
	var hadNoIndex bool
	var firstFetchErr string

	for _, p := range report.Pages {
		if p.Error != "" && firstFetchErr == "" {
			firstFetchErr = p.Error
		}
		if p.NoIndex {
			hadNoIndex = true
			continue
		}
		if p.StatusCode >= 200 && p.StatusCode < 300 && (p.WordCount >= 8 || p.Title != "" || len(p.JSONLDEntities) > 0) {
			indexableCount++
			corpus := pageSearchCorpus(p, report.LlmsTxt)

			if isOverviewQuery {
				matchedOverview, _ := matchTokensInCorpus(overviewMatchedQueryTokens, corpus)
				score := scorePageRelevance(p, append(append([]string(nil), brandTokens...), overviewMatchedQueryTokens...))
				matchedPages = append(matchedPages, scoredPage{
					page:          p,
					matchedTopics: matchedOverview,
					totalScore:    score,
				})
				continue
			}

			matched, missing := matchTokensInCorpus(specificTopicTokens, corpus)
			if len(matched) == 0 {
				continue
			}
			score := len(matched)*4 + scorePageRelevance(p, specificTopicTokens)
			matchedPages = append(matchedPages, scoredPage{
				page:          p,
				matchedTopics: matched,
				missingTopics: missing,
				totalScore:    score,
			})
		}
	}

	if indexableCount == 0 {
		reason := "returned no indexable HTML content (possible client-side SPA shell or HTTP error)"
		if hadNoIndex {
			reason = "declares noindex/noai directives blocking AI answer grounding"
		} else if firstFetchErr != "" {
			reason = fmt.Sprintf("could not be fetched (%s)", sanitizeFetchError(firstFetchErr))
		}
		snippet := fmt.Sprintf(
			"[Web-Grounded Audit · %s] %s is allowed by robots.txt, but %s %s. No direct citation could be grounded for %q.",
			spec.displaySurface,
			spec.primaryBot,
			displayWithoutScheme(report.TargetURL),
			reason,
			req.QueryTemplate,
		)
		return &GroundResult{
			Answer:        buildGroundedAnswerEvent(req, req.Surface, modelID, snippet, nil),
			Confidence:    0.18,
			Stance:        "OMITTED",
			StanceReason:  "Web-grounded crawl found no indexable HTML content (" + reason + ")",
			MissingTopics: specificTopicTokens,
		}, nil
	}

	// Enforce topic-relevance gate for specific queries: never cite unrelated pages as answering missing topics.
	if !isOverviewQuery && len(matchedPages) == 0 {
		snippet := fmt.Sprintf(
			"[Web-Grounded Audit · %s] %s can crawl %s (%d pages checked), but no crawled page contains evidence answering %q (missing topic terms: %s).",
			spec.displaySurface,
			spec.primaryBot,
			displayWithoutScheme(report.RootOrigin),
			indexableCount,
			req.QueryTemplate,
			strings.Join(specificTopicTokens, ", "),
		)
		return &GroundResult{
			Answer:        buildGroundedAnswerEvent(req, req.Surface, modelID, snippet, nil),
			Confidence:    0.20,
			Stance:        "OMITTED",
			StanceReason:  "Crawled pages lack evidence for query terms: " + strings.Join(specificTopicTokens, ", "),
			MissingTopics: specificTopicTokens,
		}, nil
	}

	sort.SliceStable(matchedPages, func(i, j int) bool {
		if len(matchedPages[i].matchedTopics) != len(matchedPages[j].matchedTopics) {
			return len(matchedPages[i].matchedTopics) > len(matchedPages[j].matchedTopics)
		}
		if matchedPages[i].totalScore != matchedPages[j].totalScore {
			return matchedPages[i].totalScore > matchedPages[j].totalScore
		}
		return matchedPages[i].page.Depth < matchedPages[j].page.Depth
	})

	// 4. Collect top 1–3 matching citation URLs and real on-page evidence.
	maxCitations := 3
	if len(matchedPages) < maxCitations {
		maxCitations = len(matchedPages)
	}
	citedURLs := make([]string, 0, maxCitations)
	for i := 0; i < maxCitations; i++ {
		u := matchedPages[i].page.FinalURL
		if u == "" {
			u = matchedPages[i].page.URL
		}
		citedURLs = append(citedURLs, u)
	}

	best := matchedPages[0]
	evidenceFact := selectEvidenceFact(best.page, best.matchedTopics, isOverviewQuery)
	if evidenceFact == "" {
		evidenceFact = fmt.Sprintf("%d words of indexable HTML content on %s.", best.page.WordCount, best.page.FinalURL)
	}

	// Candor Floor: web-grounded crawl inspects the brand's own pages, never third-party AI
	// endorsement, so grounded & citable pages classify honestly as NEUTRAL (never self-inflated POSITIVE).
	stanceLabel := "NEUTRAL"
	stanceReason := "Web-grounded crawl confirmed site is crawlable and answers query (configure provider API key to measure live AI opinion/stance)"

	var evidenceSignals []string
	if len(best.page.JSONLDTypes) > 0 {
		evidenceSignals = append(evidenceSignals, "JSON-LD: "+strings.Join(best.page.JSONLDTypes, ", "))
	}
	if report.LlmsTxt.Found {
		evidenceSignals = append(evidenceSignals, "/llms.txt present")
	}
	if best.page.Title != "" {
		evidenceSignals = append(evidenceSignals, fmt.Sprintf("title=%q", truncateRunes(best.page.Title, 70)))
	}
	signalSuffix := ""
	if len(evidenceSignals) > 0 {
		signalSuffix = " (" + strings.Join(evidenceSignals, " · ") + ")"
	}

	// Neutral wrapper without sentiment-loaded adjectives.
	snippet := fmt.Sprintf(
		"%s (%s · %s allowed): %s%s. Cited source: %s",
		brandLabel,
		spec.displaySurface,
		spec.primaryBot,
		truncateRunes(evidenceFact, 260),
		signalSuffix,
		citedURLs[0],
	)

	// 5. Calibrate readiness confidence from site readiness + topic coverage ratio.
	readinessFactor := float64(report.Score.Overall) / 100.0
	topicCoverage := 1.0
	if !isOverviewQuery && len(specificTopicTokens) > 0 {
		topicCoverage = float64(len(best.matchedTopics)) / float64(len(specificTopicTokens))
	}
	confidence := 0.35 + 0.35*readinessFactor + 0.24*topicCoverage
	if confidence > 0.94 {
		confidence = 0.94
	}
	if confidence < 0.35 {
		confidence = 0.35
	}

	return &GroundResult{
		Answer:        buildGroundedAnswerEvent(req, req.Surface, modelID, snippet, citedURLs),
		Confidence:    roundProb(confidence),
		Stance:        stanceLabel,
		StanceReason:  stanceReason,
		MatchedTopics: best.matchedTopics,
		MissingTopics: best.missingTopics,
	}, nil
}

func canonicalCrawlCacheKey(rawURL string) string {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return ""
	}
	if !strings.Contains(trimmed, "://") {
		trimmed = "https://" + trimmed
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Host == "" {
		return strings.ToLower(strings.TrimRight(trimmed, "/"))
	}
	parsed.Scheme = strings.ToLower(parsed.Scheme)
	parsed.Host = strings.ToLower(parsed.Host)
	parsed.Fragment = ""
	if parsed.Path == "/" {
		parsed.Path = ""
	}
	return parsed.String()
}

func countIndexablePages(report *crawler.CrawlReport) int {
	if report == nil {
		return 0
	}
	n := 0
	for _, p := range report.Pages {
		if !p.NoIndex && p.StatusCode >= 200 && p.StatusCode < 300 && (p.WordCount >= 8 || p.Title != "" || len(p.JSONLDEntities) > 0) {
			n++
		}
	}
	return n
}

func (g *WebGroundingEngine) getOrCrawl(ctx context.Context, tenantID, rawURL string) (*crawler.CrawlReport, error) {
	crawlURL := strings.TrimSpace(rawURL)
	if crawlURL != "" && !strings.Contains(crawlURL, "://") {
		crawlURL = "https://" + crawlURL
	}
	cacheKey := canonicalCrawlCacheKey(crawlURL)
	now := time.Now()

	g.mu.Lock()
	if entry, ok := g.cache[cacheKey]; ok && now.Before(entry.expiresAt) {
		g.mu.Unlock()
		return entry.report, nil
	}
	if call, ok := g.inFlight[cacheKey]; ok {
		g.mu.Unlock()
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-call.done:
			return call.report, call.err
		}
	}
	call := &inflightCrawl{done: make(chan struct{})}
	g.inFlight[cacheKey] = call
	g.mu.Unlock()

	crawlCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), g.totalTimeout)
	defer cancel()

	respectRobots := false // fetch pages even if EngenoxBot differs so we can evaluate per-surface AI bots accurately
	report, err := g.engine.Crawl(crawlCtx, tenantID, crawler.CrawlRequest{
		URL:           crawlURL,
		MaxPages:      5,
		MaxDepth:      1,
		Concurrency:   2,
		RespectRobots: &respectRobots,
	})

	call.report = report
	call.err = err

	g.mu.Lock()
	delete(g.inFlight, cacheKey)
	// Never cache a failed or 0-indexable-page crawl so transient timeouts never poison subsequent probes.
	if err == nil && report != nil && countIndexablePages(report) > 0 {
		if len(g.cache) >= 64 {
			doneAt := time.Now()
			for k, v := range g.cache {
				if doneAt.After(v.expiresAt) {
					delete(g.cache, k)
				}
			}
		}
		g.cache[cacheKey] = cachedCrawl{
			report:    report,
			expiresAt: time.Now().Add(g.cacheTTL),
		}
	}
	g.mu.Unlock()
	close(call.done)

	return report, err
}

func sanitizeFetchError(errStr string) string {
	low := strings.ToLower(errStr)
	switch {
	case strings.Contains(low, "context deadline exceeded") || strings.Contains(low, "client.timeout"):
		return "timed out waiting for HTTP response headers"
	case strings.Contains(low, "connection refused"):
		return "connection refused"
	case strings.Contains(low, "no such host"):
		return "DNS lookup failed"
	default:
		cleaned := rawURLPattern.ReplaceAllString(errStr, "[target]")
		cleaned = strings.TrimSpace(cleaned)
		if idx := strings.Index(cleaned, `"[target]": `); idx >= 0 {
			cleaned = strings.TrimSpace(cleaned[idx+len(`"[target]": `):])
		}
		return cleaned
	}
}

func checkSurfaceBotBlocked(robots crawler.RobotsReport, spec surfaceBotSpec) (blockedBot, rule string) {
	var primaryAllowed = true
	var primaryRule string
	var primaryFound bool

	var fallbackAllowed = true
	var fallbackRule string
	var fallbackFound bool

	for _, b := range robots.BotAccess {
		if strings.EqualFold(b.Bot, spec.primaryBot) {
			primaryFound = true
			primaryAllowed = b.Allowed
			primaryRule = b.MatchedRule
		}
		if strings.EqualFold(b.Bot, spec.fallbackBot) {
			fallbackFound = true
			fallbackAllowed = b.Allowed
			fallbackRule = b.MatchedRule
		}
	}

	if primaryFound && !primaryAllowed {
		if primaryRule == "" {
			primaryRule = "Disallow: /"
		}
		return spec.primaryBot, primaryRule
	}
	if fallbackFound && !fallbackAllowed {
		if fallbackRule == "" {
			fallbackRule = "Disallow: /"
		}
		return spec.fallbackBot, fallbackRule
	}
	return "", ""
}

var queryStopwords = map[string]bool{
	"what": true, "does": true, "did": true, "the": true, "and": true, "for": true,
	"are": true, "its": true, "how": true, "who": true, "why": true, "which": true,
	"where": true, "when": true, "with": true, "from": true, "that": true, "this": true,
	"about": true, "tell": true, "can": true, "you": true, "best": true, "have": true,
	"has": true, "had": true, "offer": true, "offers": true, "provide": true, "provides": true,
	"support": true, "supports": true, "include": true, "includes": true,
	"http": true, "https": true, "www": true,
}

var overviewTokens = map[string]bool{
	"overview": true, "company": true, "organization": true, "business": true,
	"core": true, "products": true, "product": true, "services": true, "service": true,
	"capabilities": true, "capability": true, "solutions": true, "solution": true,
	"platform": true, "summary": true, "profile": true, "offerings": true, "offering": true,
	"features": true, "feature": true,
}

func tokenizeQuery(q string) []string {
	withoutURLs := rawURLPattern.ReplaceAllString(q, " ")
	fields := strings.FieldsFunc(strings.ToLower(withoutURLs), func(r rune) bool {
		return !((r >= 'a' && r <= 'z') || (r >= '0' && r <= '9'))
	})
	seen := make(map[string]bool)
	var out []string
	for _, f := range fields {
		if len(f) < 3 || queryStopwords[f] || seen[f] {
			continue
		}
		seen[f] = true
		out = append(out, f)
	}
	return out
}

func stemWord(w string) string {
	s := strings.ToLower(strings.TrimSpace(w))
	if len(s) >= 6 && strings.HasSuffix(s, "ies") {
		s = s[:len(s)-3] + "y"
	} else if len(s) >= 6 && strings.HasSuffix(s, "ing") {
		s = s[:len(s)-3]
	} else if len(s) >= 5 && strings.HasSuffix(s, "ed") {
		s = s[:len(s)-2]
	} else if len(s) >= 5 && strings.HasSuffix(s, "es") {
		s = s[:len(s)-2]
	} else if len(s) >= 4 && strings.HasSuffix(s, "s") && !strings.HasSuffix(s, "ss") {
		s = s[:len(s)-1]
	}
	if len(s) >= 5 && strings.HasSuffix(s, "e") {
		s = s[:len(s)-1]
	}
	return s
}

func matchTokensInCorpus(tokens []string, corpus string) (matched []string, missing []string) {
	if len(tokens) == 0 {
		return nil, nil
	}
	words := strings.FieldsFunc(strings.ToLower(corpus), func(r rune) bool {
		return !((r >= 'a' && r <= 'z') || (r >= '0' && r <= '9'))
	})
	corpusSet := make(map[string]bool, len(words)*2)
	for _, w := range words {
		if len(w) < 2 {
			continue
		}
		corpusSet[w] = true
		corpusSet[stemWord(w)] = true
	}

	for _, tok := range tokens {
		low := strings.ToLower(tok)
		if corpusSet[low] || corpusSet[stemWord(low)] {
			matched = append(matched, tok)
		} else {
			missing = append(missing, tok)
		}
	}
	return matched, missing
}

func pageSearchCorpus(p crawler.PageResult, llms crawler.LlmsTxtReport) string {
	parts := []string{
		p.Title,
		p.MetaDescription,
		strings.Join(p.H1s, " "),
		p.FinalURL,
		strings.Join(p.JSONLDTypes, " "),
		extractJSONLDDescription(p.JSONLDEntities),
		p.BodyExcerpt,
	}
	if p.Depth == 0 && llms.Found {
		parts = append(parts, llms.Title, llms.Summary)
	}
	return strings.Join(parts, " ")
}

func selectEvidenceFact(p crawler.PageResult, matchedTopics []string, isOverviewQuery bool) string {
	candidates := make([]string, 0, 8)
	if p.MetaDescription != "" {
		candidates = append(candidates, p.MetaDescription)
	}
	if ldDesc := extractJSONLDDescription(p.JSONLDEntities); ldDesc != "" {
		candidates = append(candidates, ldDesc)
	}
	candidates = append(candidates, p.H1s...)
	if p.BodyExcerpt != "" {
		for _, sent := range splitSentences(p.BodyExcerpt) {
			candidates = append(candidates, sent)
		}
	}
	if p.Title != "" {
		candidates = append(candidates, p.Title)
	}

	if !isOverviewQuery && len(matchedTopics) > 0 {
		bestIdx := -1
		bestHits := 0
		for idx, c := range candidates {
			matched, _ := matchTokensInCorpus(matchedTopics, c)
			if len(matched) > bestHits {
				bestHits = len(matched)
				bestIdx = idx
			}
		}
		if bestIdx >= 0 {
			return strings.TrimSpace(candidates[bestIdx])
		}
	}

	return firstNonEmpty(
		extractJSONLDDescription(p.JSONLDEntities),
		p.MetaDescription,
		firstH1(p.H1s),
		p.Title,
	)
}

func splitSentences(text string) []string {
	var out []string
	var cur strings.Builder
	for _, r := range text {
		cur.WriteRune(r)
		if r == '.' || r == '!' || r == '?' {
			s := strings.TrimSpace(cur.String())
			if len(s) >= 20 {
				out = append(out, s)
			}
			cur.Reset()
		}
	}
	if rem := strings.TrimSpace(cur.String()); len(rem) >= 20 {
		out = append(out, rem)
	}
	return out
}

func scorePageRelevance(p crawler.PageResult, tokens []string) int {
	corpus := pageSearchCorpus(p, crawler.LlmsTxtReport{})
	matched, _ := matchTokensInCorpus(tokens, corpus)
	score := len(matched) * 2
	if len(p.JSONLDTypes) > 0 {
		score += 2
	}
	if p.Depth == 0 {
		score += 1
	}
	return score
}

func extractJSONLDDescription(entities []crawler.JSONLDEntity) string {
	for _, e := range entities {
		if strings.TrimSpace(e.Description) != "" {
			if strings.TrimSpace(e.Name) != "" {
				return strings.TrimSpace(e.Name) + " — " + strings.TrimSpace(e.Description)
			}
			return strings.TrimSpace(e.Description)
		}
	}
	return ""
}

func firstH1(h1s []string) string {
	for _, h := range h1s {
		if strings.TrimSpace(h) != "" {
			return strings.TrimSpace(h)
		}
	}
	return ""
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

// displayWithoutScheme strips http(s):// so diagnostic text is never mistaken for a citation.
func displayWithoutScheme(u string) string {
	u = strings.TrimPrefix(u, "https://")
	return strings.TrimPrefix(u, "http://")
}

func truncateRunes(s string, maxRunes int) string {
	trimmed := strings.TrimSpace(s)
	runes := []rune(trimmed)
	if len(runes) <= maxRunes {
		return trimmed
	}
	return string(runes[:maxRunes-1]) + "…"
}
