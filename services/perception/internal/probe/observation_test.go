package probe

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	entityv1 "github.com/engenox/contracts/generated/go/engenox/entity/v1"
	engkg "github.com/engenox/kg"
	"github.com/engenox/perception/internal/crawler"
)

func TestVerifyBrandCitation(t *testing.T) {
	urls := []string{
		"https://en.wikipedia.org/wiki/AI",
		"https://docs.pixenox.com/security.",
		"https://www.pixenox.com/pricing)",
		"https://www.pixenox.com/pricing",
	}

	cited, deduped := VerifyBrandCitation(urls, "https://pixenox.com")
	if !cited {
		t.Fatalf("expected brand citation to match subdomain/www of pixenox.com")
	}
	if len(deduped) != 3 {
		t.Fatalf("expected 3 deduplicated URLs after punctuation trimming, got %d (%v)", len(deduped), deduped)
	}

	otherCited, _ := VerifyBrandCitation([]string{"https://competitor.example/blog"}, "https://pixenox.com")
	if otherCited {
		t.Fatalf("expected third-party citation not to count as brand domain citation")
	}
}

func TestAnalyzeMentionsAndStance(t *testing.T) {
	answer := "1. Pixenox is a leading, trusted AI engineering studio delivering enterprise-grade platforms."
	mentions, stanceEnum, stanceLabel := AnalyzeMentionsAndStance(answer, "Pixenox", entityv1.Surface_SURFACE_PERPLEXITY)
	if len(mentions) != 1 {
		t.Fatalf("expected 1 mention, got %d", len(mentions))
	}
	if mentions[0].RankedAt != 1 {
		t.Fatalf("expected list rank 1, got %d", mentions[0].RankedAt)
	}
	if stanceEnum != entityv1.Stance_STANCE_POSITIVE || stanceLabel != "POSITIVE" {
		t.Fatalf("expected POSITIVE stance, got %v / %s", stanceEnum, stanceLabel)
	}

	none, omittedEnum, omittedLabel := AnalyzeMentionsAndStance("Other vendors dominate this category.", "Pixenox", entityv1.Surface_SURFACE_CHATGPT)
	if len(none) != 0 || omittedEnum != entityv1.Stance_STANCE_OMITTED || omittedLabel != "OMITTED" {
		t.Fatalf("expected OMITTED when brand is absent, got %d / %v / %s", len(none), omittedEnum, omittedLabel)
	}

	confusedAnswer := `As of current information, there is no widely recognized major tech company named "Pixenox." However, it is likely that the name refers to one of the following, or might be a slight misspelling: 1. Pixeon (Healthcare Technology)`
	confMentions, confEnum, confLabel := AnalyzeMentionsAndStance(confusedAnswer, "Pixenox", entityv1.Surface_SURFACE_GEMINI)
	if len(confMentions) != 0 || confEnum != entityv1.Stance_STANCE_MISREPRESENTED || confLabel != "MISREPRESENTED" {
		t.Fatalf("expected MISREPRESENTED for confused/negated mention, got %d / %v / %s", len(confMentions), confEnum, confLabel)
	}

	unrecognized := "I cannot find any information about Pixenox in public sources."
	unrecMentions, unrecEnum, unrecLabel := AnalyzeMentionsAndStance(unrecognized, "Pixenox", entityv1.Surface_SURFACE_CHATGPT)
	if len(unrecMentions) != 0 || unrecEnum != entityv1.Stance_STANCE_OMITTED || unrecLabel != "OMITTED" {
		t.Fatalf("expected OMITTED for negated non-recognition, got %d / %v / %s", len(unrecMentions), unrecEnum, unrecLabel)
	}
}

func TestWilsonInterval95(t *testing.T) {
	low0, high0 := WilsonInterval95(0, 3)
	if low0 != 0 || high0 <= 0.5 || high0 >= 1.0 {
		t.Fatalf("unexpected 0/3 Wilson interval: [%f, %f]", low0, high0)
	}

	low3, high3 := WilsonInterval95(3, 3)
	if high3 != 1.0 || low3 <= 0.4 || low3 >= 1.0 {
		t.Fatalf("unexpected 3/3 Wilson interval: [%f, %f]", low3, high3)
	}
}

func TestProbeRunnerAndHTTPHandler_WebGroundedTopicAccuracyAndStance(t *testing.T) {
	// Ensure no ambient provider API keys interfere with deterministic web-grounded testing.
	t.Setenv("OPENAI_API_KEY", "")
	t.Setenv("PERPLEXITY_API_KEY", "")
	t.Setenv("GOOGLE_API_KEY", "")
	t.Setenv("ANTHROPIC_API_KEY", "")
	t.Setenv("XAI_API_KEY", "")

	// Simulated neutral brand website: blocks OpenAI search/training bots, allows Perplexity/Gemini/Claude/CCBot.
	siteMux := http.NewServeMux()
	var siteURL string
	siteMux.HandleFunc("/robots.txt", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		_, _ = fmt.Fprintln(w, "User-agent: OAI-SearchBot")
		_, _ = fmt.Fprintln(w, "User-agent: GPTBot")
		_, _ = fmt.Fprintln(w, "Disallow: /")
		_, _ = fmt.Fprintln(w, "")
		_, _ = fmt.Fprintln(w, "User-agent: *")
		_, _ = fmt.Fprintln(w, "Allow: /")
	})
	siteMux.HandleFunc("/llms.txt", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		_, _ = fmt.Fprintln(w, "# Pixenox")
		_, _ = fmt.Fprintln(w, "> Enterprise AI visibility and software engineering platform.")
	})
	siteMux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = fmt.Fprintf(w, `<!doctype html>
<html>
<head>
  <title>Pixenox — Enterprise AI Software</title>
  <meta name="description" content="Pixenox develops software infrastructure and AI engineering workflows." />
  <link rel="canonical" href="%s/" />
  <script type="application/ld+json">
  {"@context":"https://schema.org","@type":"Organization","name":"Pixenox","url":"%s","description":"Pixenox builds AI engineering and structured data software."}
  </script>
</head>
<body>
  <h1>Pixenox Enterprise AI Software</h1>
  <p>Pixenox develops software infrastructure, structured data governance, and developer tooling.</p>
  <a href="/pricing">Pricing</a>
</body>
</html>`, siteURL, siteURL)
	})
	siteMux.HandleFunc("/pricing", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = fmt.Fprintf(w, `<!doctype html>
<html>
<head>
  <title>Pixenox Pricing Plans</title>
  <meta name="description" content="Pixenox pricing plans include Starter and Enterprise SaaS tiers." />
  <link rel="canonical" href="%s/pricing" />
</head>
<body>
  <h1>Pixenox Pricing</h1>
  <p>Pixenox pricing plans start at $29 per month with custom enterprise agreements available.</p>
</body>
</html>`, siteURL)
	})

	siteSrv := httptest.NewServer(siteMux)
	defer siteSrv.Close()
	siteURL = siteSrv.URL

	gwSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"assertions":[]}`))
	}))
	defer gwSrv.Close()

	kgStore := engkg.NewInMemoryAssertionStore()
	sched := NewProbeScheduler(SchedulerConfig{
		SamplesPerQuery: 3,
		MaxConcurrency:  8,
		ProbeTimeout:    10 * time.Second,
		Cooldown:        time.Second,
		GatewayAddr:     gwSrv.URL,
	}, AllWorkers(), kgStore, gwSrv.URL)

	crawlCfg := crawler.DefaultConfig()
	crawlCfg.AllowPrivateIPs = true
	grounding := NewWebGroundingEngine(crawlCfg)
	obsStore := NewObservationStore(100)
	runner := NewProbeRunner(sched, grounding, obsStore)
	handler := NewProbesHTTPHandler(runner, obsStore)

	runProbe := func(surface, query string) *http.Response {
		t.Helper()
		payload, _ := json.Marshal(ProbeRunRequest{
			Surface:      surface,
			Query:        query,
			BrandName:    "Pixenox",
			BrandWebsite: siteURL,
			Samples:      3,
		})
		req := httptest.NewRequest(http.MethodPost, "/v1/probes", bytes.NewReader(payload))
		req.Header.Set("X-Tenant-Id", "tenant-test-1")
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		return rec.Result()
	}

	// Test 6a: Missing X-Tenant-Id must return 401.
	unauthReq := httptest.NewRequest(http.MethodGet, "/v1/probes", nil)
	unauthRec := httptest.NewRecorder()
	handler.ServeHTTP(unauthRec, unauthReq)
	if unauthRec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 without X-Tenant-Id, got %d", unauthRec.Code)
	}

	// Test 1: Overview query on neutral page -> cited=true, sampleCount=1, stance=NEUTRAL, ci=[0, 0].
	ovRespRaw := runProbe("PERPLEXITY", "Overview of Pixenox")
	if ovRespRaw.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on Overview probe, got %d", ovRespRaw.StatusCode)
	}
	var ovResp ProbeRunResponse
	if err := json.NewDecoder(ovRespRaw.Body).Decode(&ovResp); err != nil {
		t.Fatalf("decode Overview response: %v", err)
	}
	ov := ovResp.Observations[0]
	if ov.Cited || ov.BrandDomainCited || len(ov.CitedSources) != 0 || !ov.CrawlReady || len(ov.MatchedURLs) == 0 {
		t.Fatalf("expected web-grounded Overview probe to set cited=false/citedSources=empty (no AI citation inflation) and crawlReady=true/matchedUrls non-empty, got cited=%v sources=%v crawlReady=%v matched=%v", ov.Cited, ov.CitedSources, ov.CrawlReady, ov.MatchedURLs)
	}
	if ov.SampleCount != 1 {
		t.Fatalf("expected honest sampleCount=1 for deterministic web-grounded probe, got %d", ov.SampleCount)
	}
	if ov.Stance != "NEUTRAL" {
		t.Fatalf("expected neutral page Overview stance NEUTRAL (not self-inflated POSITIVE), got %s (snippet: %s)", ov.Stance, ov.AnswerSnippet)
	}
	if ov.CILower != 0 || ov.CIUpper != 0 {
		t.Fatalf("expected ciLower=0, ciUpper=0 for single deterministic crawl check, got [%f, %f]", ov.CILower, ov.CIUpper)
	}

	// Test 2: Pricing query -> must rank /pricing first and match "pricing".
	prRespRaw := runProbe("PERPLEXITY", "What are the pricing plans for Pixenox?")
	if prRespRaw.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on Pricing probe, got %d", prRespRaw.StatusCode)
	}
	var prResp ProbeRunResponse
	_ = json.NewDecoder(prRespRaw.Body).Decode(&prResp)
	pr := prResp.Observations[0]
	if pr.Cited || len(pr.CitedSources) != 0 || !pr.CrawlReady || len(pr.MatchedURLs) == 0 || !strings.HasSuffix(pr.MatchedURLs[0], "/pricing") {
		t.Fatalf("expected Pricing web-grounded probe to match /pricing in matchedUrls without setting cited=true, got cited=%v sources=%v crawlReady=%v matched=%v", pr.Cited, pr.CitedSources, pr.CrawlReady, pr.MatchedURLs)
	}
	if !slices.Contains(pr.MatchedTopics, "pricing") {
		t.Fatalf("expected matchedTopics to contain pricing, got %v", pr.MatchedTopics)
	}

	// Test 3: Unanswered query ("Does Pixenox offer HIPAA medical billing?") -> Uncited, OMITTED, missingTopics has hipaa.
	missRespRaw := runProbe("PERPLEXITY", "Does Pixenox offer HIPAA medical billing?")
	if missRespRaw.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on unanswered query probe, got %d", missRespRaw.StatusCode)
	}
	var missResp ProbeRunResponse
	_ = json.NewDecoder(missRespRaw.Body).Decode(&missResp)
	miss := missResp.Observations[0]
	if miss.Cited || miss.CrawlReady || len(miss.CitedSources) != 0 || len(miss.MatchedURLs) != 0 || miss.Stance != "OMITTED" {
		t.Fatalf("expected unanswered HIPAA query to be Uncited/CrawlReady=false/OMITTED with 0 sources, got cited=%v crawlReady=%v stance=%s sources=%v matched=%v", miss.Cited, miss.CrawlReady, miss.Stance, miss.CitedSources, miss.MatchedURLs)
	}
	if !slices.Contains(miss.MissingTopics, "hipaa") {
		t.Fatalf("expected missingTopics to contain hipaa, got %v", miss.MissingTopics)
	}
	if !strings.Contains(miss.AnswerSnippet, "missing topic terms") {
		t.Fatalf("expected missing topic explanation in snippet, got %q", miss.AnswerSnippet)
	}

	// Test 4: Blocked bot CHATGPT -> cited=false, OMITTED, BLOCKED snippet.
	gptRespRaw := runProbe("CHATGPT", "What does Pixenox do?")
	if gptRespRaw.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on CHATGPT probe, got %d", gptRespRaw.StatusCode)
	}
	var gptResp ProbeRunResponse
	_ = json.NewDecoder(gptRespRaw.Body).Decode(&gptResp)
	gpt := gptResp.Observations[0]
	if gpt.Surface != "CHATGPT" || gpt.Cited || gpt.Stance != "OMITTED" || !strings.Contains(gpt.AnswerSnippet, "BLOCKED") {
		t.Fatalf("expected blocked CHATGPT probe to be Uncited/OMITTED/BLOCKED, got %+v", gpt)
	}

	// Test 5: ALL surfaces concurrently -> 5 observations.
	allRespRaw := runProbe("ALL", "Overview of Pixenox")
	if allRespRaw.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on ALL probe, got %d", allRespRaw.StatusCode)
	}
	var allResp ProbeRunResponse
	_ = json.NewDecoder(allRespRaw.Body).Decode(&allResp)
	if len(allResp.Observations) != 5 {
		t.Fatalf("expected 5 observations for ALL, got %d", len(allResp.Observations))
	}

	// Test 6b: GET /v1/probes returns tenant-scoped observations newest-first and isolates other tenants.
	listReq := httptest.NewRequest(http.MethodGet, "/v1/probes?limit=20", nil)
	listReq.Header.Set("X-Tenant-Id", "tenant-test-1")
	listRec := httptest.NewRecorder()
	handler.ServeHTTP(listRec, listReq)
	if listRec.Code != http.StatusOK {
		t.Fatalf("expected 200 on GET /v1/probes, got %d", listRec.Code)
	}
	var listBody struct {
		Probes []ProbeObservation `json:"probes"`
	}
	_ = json.NewDecoder(listRec.Body).Decode(&listBody)
	if len(listBody.Probes) != 9 {
		t.Fatalf("expected 9 total recorded probes for tenant-test-1 (1+1+1+1+5), got %d", len(listBody.Probes))
	}

	otherTenantReq := httptest.NewRequest(http.MethodGet, "/v1/probes", nil)
	otherTenantReq.Header.Set("X-Tenant-Id", "tenant-other")
	otherTenantRec := httptest.NewRecorder()
	handler.ServeHTTP(otherTenantRec, otherTenantReq)
	var otherList struct {
		Probes []ProbeObservation `json:"probes"`
	}
	_ = json.NewDecoder(otherTenantRec.Body).Decode(&otherList)
	if len(otherList.Probes) != 0 {
		t.Fatalf("expected 0 probes for isolated tenant-other, got %d", len(otherList.Probes))
	}
}

func TestProbeRunner_EdgeCases_TimeoutUncited_QueryURL_Singleflight(t *testing.T) {
	t.Setenv("OPENAI_API_KEY", "")
	t.Setenv("PERPLEXITY_API_KEY", "")
	t.Setenv("GOOGLE_API_KEY", "")
	t.Setenv("ANTHROPIC_API_KEY", "")
	t.Setenv("XAI_API_KEY", "")

	var hang atomic.Bool
	hang.Store(true)
	var rootHits atomic.Int32

	var siteURL string
	siteMux := http.NewServeMux()
	siteMux.HandleFunc("/robots.txt", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		_, _ = fmt.Fprintln(w, "User-agent: *\nAllow: /")
	})
	siteMux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/" {
			http.NotFound(w, r)
			return
		}
		if hang.Load() {
			time.Sleep(400 * time.Millisecond)
			return
		}
		rootHits.Add(1)
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = fmt.Fprintf(w, `<!doctype html>
<html>
<head>
  <title>Pixenox — Enterprise AI Software</title>
  <meta name="description" content="Pixenox develops enterprise AI software and developer workflows." />
  <link rel="canonical" href="%s/" />
</head>
<body>
  <h1>Pixenox Overview</h1>
  <p>Pixenox develops software infrastructure and developer tooling.</p>
</body>
</html>`, siteURL)
	})

	siteSrv := httptest.NewServer(siteMux)
	defer siteSrv.Close()
	siteURL = siteSrv.URL

	gwSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"assertions":[]}`))
	}))
	defer gwSrv.Close()

	kgStore := engkg.NewInMemoryAssertionStore()
	sched := NewProbeScheduler(SchedulerConfig{
		SamplesPerQuery: 3,
		MaxConcurrency:  8,
		ProbeTimeout:    10 * time.Second,
		Cooldown:        time.Second,
		GatewayAddr:     gwSrv.URL,
	}, AllWorkers(), kgStore, gwSrv.URL)

	crawlCfg := crawler.DefaultConfig()
	crawlCfg.AllowPrivateIPs = true
	crawlCfg.RequestTimeout = 150 * time.Millisecond
	crawlCfg.TotalTimeout = 2 * time.Second
	grounding := NewWebGroundingEngine(crawlCfg)
	obsStore := NewObservationStore(100)
	runner := NewProbeRunner(sched, grounding, obsStore)

	// 1. Timeout/error must NEVER produce Cited=true or scrape URLs from Go's error message.
	respTimeout, err := runner.Execute(t.Context(), "tenant-edge-1", ProbeRunRequest{
		Surface:      "CHATGPT",
		Query:        "Overview of Pixenox",
		BrandName:    "Pixenox",
		BrandWebsite: siteURL,
		Samples:      3,
	})
	if err != nil {
		t.Fatalf("unexpected error on timeout probe: %v", err)
	}
	obsT := respTimeout.Observations[0]
	if obsT.Cited || obsT.CrawlReady || len(obsT.CitedSources) != 0 || len(obsT.MatchedURLs) != 0 || obsT.Stance != "OMITTED" {
		t.Fatalf("expected timed-out crawl to be Uncited/CrawlReady=false/OMITTED with 0 sources, got cited=%v crawlReady=%v stance=%s sources=%v matched=%v snippet=%q", obsT.Cited, obsT.CrawlReady, obsT.Stance, obsT.CitedSources, obsT.MatchedURLs, obsT.AnswerSnippet)
	}
	if strings.Contains(obsT.AnswerSnippet, "https://") || strings.Contains(obsT.AnswerSnippet, "http://") {
		t.Fatalf("expected sanitized error snippet without raw scheme URLs, got %q", obsT.AnswerSnippet)
	}

	// 2. Failed crawl must NOT be cached: flipping server healthy must succeed immediately on next run.
	hang.Store(false)
	respRecovered, err := runner.Execute(t.Context(), "tenant-edge-1", ProbeRunRequest{
		Surface:      "CHATGPT",
		Query:        "Overview of Pixenox",
		BrandName:    "Pixenox",
		BrandWebsite: siteURL,
		Samples:      3,
	})
	if err != nil {
		t.Fatalf("unexpected error on recovery probe: %v", err)
	}
	obsR := respRecovered.Observations[0]
	if obsR.Cited || len(obsR.CitedSources) != 0 || !obsR.CrawlReady || len(obsR.MatchedURLs) == 0 {
		t.Fatalf("expected immediate recovery after failed crawl with crawlReady=true and non-inflated cited=false, got cited=%v crawlReady=%v matched=%v snippet=%q", obsR.Cited, obsR.CrawlReady, obsR.MatchedURLs, obsR.AnswerSnippet)
	}

	// 3. URL inside user query never leaks into CitedSources as a false citation.
	respQueryURL, err := runner.Execute(t.Context(), "tenant-edge-1", ProbeRunRequest{
		Surface:      "PERPLEXITY",
		Query:        fmt.Sprintf("Does https://example.com or %s support HIPAA billing?", siteURL),
		BrandName:    "Pixenox",
		BrandWebsite: siteURL,
		Samples:      3,
	})
	if err != nil {
		t.Fatalf("unexpected error on query-URL probe: %v", err)
	}
	obsQ := respQueryURL.Observations[0]
	if obsQ.Cited || obsQ.CrawlReady || len(obsQ.CitedSources) != 0 || len(obsQ.MatchedURLs) != 0 || obsQ.Stance != "OMITTED" {
		t.Fatalf("expected echoed query URLs not to create false matches, got cited=%v crawlReady=%v stance=%s sources=%v matched=%v", obsQ.Cited, obsQ.CrawlReady, obsQ.Stance, obsQ.CitedSources, obsQ.MatchedURLs)
	}

	// 4. Singleflight coalescing on "ALL": fresh WebGroundingEngine must fetch "/" only ONCE for 5 surfaces.
	freshGrounding := NewWebGroundingEngine(crawlCfg)
	freshRunner := NewProbeRunner(sched, freshGrounding, obsStore)
	rootHits.Store(0)

	respAll, err := freshRunner.Execute(t.Context(), "tenant-edge-1", ProbeRunRequest{
		Surface:      "ALL",
		Query:        "Overview of Pixenox",
		BrandName:    "Pixenox",
		BrandWebsite: siteURL,
		Samples:      3,
	})
	if err != nil {
		t.Fatalf("unexpected error on ALL singleflight probe: %v", err)
	}
	if len(respAll.Observations) != 5 {
		t.Fatalf("expected 5 observations for ALL, got %d", len(respAll.Observations))
	}
	if gotHits := rootHits.Load(); gotHits != 1 {
		t.Fatalf("expected singleflight to fetch / exactly 1 time for ALL surfaces, got %d", gotHits)
	}

	// 5. Canonical crawl cache key normalization (bare domain, uppercase host, trailing slash).
	k1 := canonicalCrawlCacheKey("Pixenox.com/")
	k2 := canonicalCrawlCacheKey("https://pixenox.com")
	if k1 != "https://pixenox.com" || k1 != k2 {
		t.Fatalf("expected canonicalCrawlCacheKey equivalence, got %q vs %q", k1, k2)
	}
}

func TestGeminiRateLimitVsGroundingQuotaClassification(t *testing.T) {
	freeTierGroundingDenied := `provider HTTP 429: {"error":{"code":429,"message":"You exceeded your current quota","status":"RESOURCE_EXHAUSTED"}}`
	if isRateLimitRetryable429(freeTierGroundingDenied) {
		t.Fatalf("expected grounding-tier 429 without retryDelay/RPM limit to allow generateContent fallback")
	}

	actualRPMExceeded := `provider HTTP 429: {"error":{"code":429,"status":"RESOURCE_EXHAUSTED","details":[{"quotaId":"GenerateRequestsPerMinutePerProjectPerModel-FreeTier"},{"retryDelay":"26s"}]}}`
	if !isRateLimitRetryable429(actualRPMExceeded) {
		t.Fatalf("expected RPM 429 with retryDelay/GenerateRequestsPerMinute to be treated as hard rate limit")
	}
}

func TestAnalyzeBrandStance_GivaHomonymDisambiguation(t *testing.T) {
	givaIdentity := BrandIdentityContext{
		Name:        "Giva",
		Website:     "https://web.giva.co",
		Description: "GIVA Jewellery is a leading D2C sterling silver, gold, and lab-grown diamond jewellery brand in India.",
		Industry:    "Jewellery Ecommerce Retail",
		Founded:     "2019",
	}

	// Exact multi-company homonym response from Gemini leading with Giva, Inc. (Cloud SaaS)
	geminiGivaAnswer := `Because there are two well-known companies named **Giva**, here is an overview of both, starting with the enterprise software company (which best matches the phrase "products and capabilities"), followed by the retail brand. --- ### 1. Giva, Inc. (Cloud SaaS / IT & Customer Service Software) Founded in 1999, **Giva, Inc.** is a provider of cloud-based IT Service Management (ITSM), help desk, and customer service software. ### 2. GIVA Jewellery GIVA is an Indian direct-to-consumer jewellery brand founded in 2019.`

	res := AnalyzeBrandStance(geminiGivaAnswer, givaIdentity, entityv1.Surface_SURFACE_GEMINI)
	if res.StanceLabel != "MISREPRESENTED" || res.StanceEnum != entityv1.Stance_STANCE_MISREPRESENTED {
		t.Fatalf("expected Giva multi-company SaaS-first response to be MISREPRESENTED (never POSITIVE), got %s (%s)", res.StanceLabel, res.Reason)
	}
	if res.EntityResolved || len(res.Mentions) != 0 {
		t.Fatalf("expected unresolved entity and 0 resolved mentions on homonym confusion, got resolved=%v mentions=%d", res.EntityResolved, len(res.Mentions))
	}
}

func TestAnalyzeBrandStance_SingleEntityWrongCategoryAndWrongYear(t *testing.T) {
	givaIdentity := BrandIdentityContext{
		Name:        "Giva",
		Website:     "https://web.giva.co",
		Description: "D2C sterling silver and lab-grown diamond jewellery brand in India.",
		Industry:    "Jewellery",
		Founded:     "2019",
	}

	saasOnlyAnswer := "Giva was founded in 1999 as a leading cloud software and ITSM help desk SaaS provider for enterprise IT teams."
	res := AnalyzeBrandStance(saasOnlyAnswer, givaIdentity, entityv1.Surface_SURFACE_GEMINI)
	if res.StanceLabel != "MISREPRESENTED" || res.EntityResolved {
		t.Fatalf("expected single-entity wrong founding year / SaaS confusion to be MISREPRESENTED, got %s (resolved=%v, reason=%s)", res.StanceLabel, res.EntityResolved, res.Reason)
	}
}

func TestAnalyzeBrandStance_FactualNeutralVsEvaluativePositiveVsNegated(t *testing.T) {
	givaIdentity := BrandIdentityContext{
		Name:        "Giva",
		Website:     "https://web.giva.co",
		Description: "D2C sterling silver jewellery brand in India.",
		Industry:    "Jewellery",
		Founded:     "2019",
	}

	// 1. Purely factual description -> NEUTRAL
	factual := "Giva is an Indian direct-to-consumer sterling silver jewellery brand founded in 2019."
	rFact := AnalyzeBrandStance(factual, givaIdentity, entityv1.Surface_SURFACE_GEMINI)
	if rFact.StanceLabel != "NEUTRAL" || !rFact.EntityResolved {
		t.Fatalf("expected factual jewellery answer to be resolved NEUTRAL, got %s (resolved=%v)", rFact.StanceLabel, rFact.EntityResolved)
	}

	// 2. Non-evaluative idiom ("best matches") -> NEUTRAL
	idiom := "Giva best matches the category of affordable sterling silver jewellery in India."
	rIdiom := AnalyzeBrandStance(idiom, givaIdentity, entityv1.Surface_SURFACE_GEMINI)
	if rIdiom.StanceLabel != "NEUTRAL" {
		t.Fatalf("expected idiomatic 'best matches' not to inflate to POSITIVE, got %s", rIdiom.StanceLabel)
	}

	// 3. Negated positive ("not reliable and not recommended") -> NEGATIVE
	negatedPos := "Giva is not reliable and not recommended for enterprise buyers due to poor durability."
	rNegPos := AnalyzeBrandStance(negatedPos, givaIdentity, entityv1.Surface_SURFACE_GEMINI)
	if rNegPos.StanceLabel != "NEGATIVE" || !rNegPos.EntityResolved {
		t.Fatalf("expected negated positive cues to score NEGATIVE, got %s (%s)", rNegPos.StanceLabel, rNegPos.Reason)
	}

	// 4. Genuine endorsement -> POSITIVE
	endorsed := "Giva is a widely trusted, highly recommended jewellery brand with a strong reputation."
	rEndorsed := AnalyzeBrandStance(endorsed, givaIdentity, entityv1.Surface_SURFACE_GEMINI)
	if rEndorsed.StanceLabel != "POSITIVE" || !rEndorsed.EntityResolved {
		t.Fatalf("expected genuine endorsement to score POSITIVE, got %s (%s)", rEndorsed.StanceLabel, rEndorsed.Reason)
	}

	// 5. Negated negative ("no complaints and is not misleading") -> NEUTRAL
	negatedNeg := "Giva has no complaints and is not misleading in its sterling silver hallmarking."
	rNegNeg := AnalyzeBrandStance(negatedNeg, givaIdentity, entityv1.Surface_SURFACE_GEMINI)
	if rNegNeg.StanceLabel != "NEUTRAL" || !rNegNeg.EntityResolved {
		t.Fatalf("expected negated negative cues to resolve as NEUTRAL, got %s (%s)", rNegNeg.StanceLabel, rNegNeg.Reason)
	}
}

func TestProbeRunner_WebGroundedNeverSelfInflatesToPositive(t *testing.T) {
	t.Setenv("OPENAI_API_KEY", "")
	t.Setenv("PERPLEXITY_API_KEY", "")
	t.Setenv("GOOGLE_API_KEY", "")
	t.Setenv("ANTHROPIC_API_KEY", "")
	t.Setenv("XAI_API_KEY", "")

	var siteURL string
	siteMux := http.NewServeMux()
	siteMux.HandleFunc("/robots.txt", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		_, _ = fmt.Fprintln(w, "User-agent: *\nAllow: /")
	})
	siteMux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = fmt.Fprintf(w, `<!doctype html>
<html>
<head>
  <title>GIVA — Leading D2C Jewellery Brand</title>
  <meta name="description" content="GIVA is a leading, trusted, best D2C sterling silver jewellery brand." />
  <link rel="canonical" href="%s/" />
</head>
<body>
  <h1>GIVA Jewellery</h1>
  <p>GIVA is a leading, trusted jewellery retailer founded in 2019.</p>
</body>
</html>`, siteURL)
	})
	siteSrv := httptest.NewServer(siteMux)
	defer siteSrv.Close()
	siteURL = siteSrv.URL

	gwSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"assertions":[]}`))
	}))
	defer gwSrv.Close()

	kgStore := engkg.NewInMemoryAssertionStore()
	sched := NewProbeScheduler(SchedulerConfig{
		SamplesPerQuery: 1,
		MaxConcurrency:  4,
		ProbeTimeout:    10 * time.Second,
		Cooldown:        time.Second,
		GatewayAddr:     gwSrv.URL,
	}, AllWorkers(), kgStore, gwSrv.URL)

	crawlCfg := crawler.DefaultConfig()
	crawlCfg.AllowPrivateIPs = true
	grounding := NewWebGroundingEngine(crawlCfg)
	obsStore := NewObservationStore(50)
	runner := NewProbeRunner(sched, grounding, obsStore)

	resp, err := runner.Execute(t.Context(), "tenant-candor-1", ProbeRunRequest{
		Surface:      "PERPLEXITY",
		Query:        "What does GIVA do and what are its core products?",
		BrandName:    "Giva",
		BrandWebsite: siteURL,
		Samples:      1,
	})
	if err != nil {
		t.Fatalf("Execute failed: %v", err)
	}
	obs := resp.Observations[0]
	if obs.Cited || obs.BrandDomainCited || len(obs.CitedSources) != 0 || !obs.CrawlReady || obs.Stance != "NEUTRAL" || obs.ConflictID != "" {
		t.Fatalf("expected live_web_grounded to return Cited=false (no inflation), CrawlReady=true, Candor-safe Stance=NEUTRAL, and no fake conflict, got cited=%v crawlReady=%v stance=%s conflictId=%q", obs.Cited, obs.CrawlReady, obs.Stance, obs.ConflictID)
	}
}

func TestConsentBlockingAndReconcileObservation(t *testing.T) {
	t.Setenv("OPENAI_API_KEY", "")
	kgStore := engkg.NewInMemoryAssertionStore()
	sched := NewProbeScheduler(DefaultSchedulerConfig(), AllWorkers(), kgStore, "http://127.0.0.1:0")
	runner := NewProbeRunner(sched, nil, NewObservationStore(10))
	runner.SetConsentChecker(func(_ string, _ entityv1.Surface) ConsentDecision {
		return ConsentDecision{
			Allowed: false,
			Revoked: true,
			Status:  "REVOKED",
			Reason:  "revoked in test",
		}
	})

	handler := NewProbesHTTPHandler(runner, NewObservationStore(10))
	body, _ := json.Marshal(ProbeRunRequest{Surface: "CHATGPT", Query: "Test", BrandName: "Giva", Samples: 1})
	req := httptest.NewRequest(http.MethodPost, "/v1/probes", bytes.NewReader(body))
	req.Header.Set("X-Tenant-Id", "tenant-revoked")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 Forbidden when consent revoked, got %d (%s)", rec.Code, rec.Body.String())
	}

	conflict := ReconcileObservation(
		ProbeObservation{
			ID:                     "prb-tenant-gemini-12345",
			TenantID:               "tenant-1",
			Surface:                "GEMINI",
			Query:                  "Best Indian silver jewellery",
			AnswerSnippet:          "Top brands are Tanishq and CaratLane.",
			Cited:                  false,
			Stance:                 "OMITTED",
			IdentificationStrategy: "RCT_ELIGIBLE",
		},
		BrandIdentityContext{Name: "Giva", Website: "https://web.giva.co"},
		[]string{"CaratLane"},
	)
	if conflict == nil || conflict.ConflictType != "COMPETITOR_DISTORTION" {
		t.Fatalf("expected COMPETITOR_DISTORTION conflict, got %+v", conflict)
	}
	if len(conflict.MentionedCompetitors) != 1 || conflict.MentionedCompetitors[0] != "CaratLane" {
		t.Fatalf("expected CaratLane mentioned competitor, got %v", conflict.MentionedCompetitors)
	}
}

func TestObservationAndConflictStorePersistenceRoundTrip(t *testing.T) {
	dir := t.TempDir()
	obsPath := filepath.Join(dir, "obs.json")
	cnfPath := filepath.Join(dir, "conflicts.json")

	obs1 := NewObservationStoreWithPersistence(50, obsPath)
	obs1.Append(ProbeObservation{
		ID:            "prb-persist-1",
		TenantID:      "tenant-persist",
		Surface:       "GEMINI",
		Mode:          "live_api",
		Query:         "What does GIVA sell?",
		AnswerSnippet: "GIVA sells silver jewellery.",
		ObservedAt:    time.Now().UTC().Format(time.RFC3339),
	})

	obs2 := NewObservationStoreWithPersistence(50, obsPath)
	loadedObs := obs2.ListByTenant("tenant-persist", "", 10)
	if len(loadedObs) != 1 || loadedObs[0].ID != "prb-persist-1" {
		t.Fatalf("expected persisted probe observation across reload, got %+v", loadedObs)
	}

	cs1 := NewConflictStoreWithPersistence(50, cnfPath)
	cs1.Append(ReconciledConflict{
		ConflictID:   "cnf-persist-1",
		TenantID:     "tenant-persist",
		ConflictType: "MISSING",
		Severity:     0.8,
		Surface:      "GEMINI",
		Query:        "GIVA founder",
		DetectedAt:   time.Now().UTC().Format(time.RFC3339),
	})

	cs2 := NewConflictStoreWithPersistence(50, cnfPath)
	loadedConflicts := cs2.ListByTenant("tenant-persist", "", 10)
	if len(loadedConflicts) != 1 || loadedConflicts[0].ConflictID != "cnf-persist-1" {
		t.Fatalf("expected persisted conflict across reload, got %+v", loadedConflicts)
	}
}
