// internal/crawler/crawler_test.go — Unit & integration tests for SSRF, robots, sitemaps, llms.txt, extractor, and BFS engine.

package crawler

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestValidateTargetURL_SSRFProtection(t *testing.T) {
	blocked := []string{
		"",
		"ftp://example.com",
		"file:///etc/passwd",
		"http://localhost:8080",
		"http://127.0.0.1:9090",
		"http://169.254.169.254/latest/meta-data",
		"http://10.0.0.5/internal",
		"http://192.168.1.10",
		"http://[::1]:3000",
	}
	for _, raw := range blocked {
		if _, err := ValidateTargetURL(raw, false); err == nil {
			t.Errorf("expected SSRF error for %q, got nil", raw)
		}
	}

	if _, err := ValidateTargetURL("https://engenox.com/pricing", false); err != nil {
		t.Errorf("expected public https URL to pass, got %v", err)
	}
	if _, err := ValidateTargetURL("http://127.0.0.1:8080", true); err != nil {
		t.Errorf("expected loopback to pass when allowPrivate=true, got %v", err)
	}
}

func TestNormalizeURL_Deduplication(t *testing.T) {
	base, _ := url.Parse("https://Engenox.com:443/docs/")
	norm, _, err := NormalizeURL("../Pricing/?b=2&utm_source=x&a=1#hero", base)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	want := "https://engenox.com/Pricing?a=1&b=2"
	if norm != want {
		t.Fatalf("got %q, want %q", norm, want)
	}
}

func TestParseRobots_RFC9309LongestMatch(t *testing.T) {
	raw := `
User-agent: *
Disallow: /private/
Allow: /private/public-faq
Crawl-delay: 0.5

User-agent: GPTBot
Disallow: /

User-agent: OAI-SearchBot
Allow: /

Sitemap: https://example.com/sitemap.xml
`
	rules := ParseRobots(raw)
	if len(rules.Sitemaps()) != 1 {
		t.Fatalf("expected 1 sitemap, got %d", len(rules.Sitemaps()))
	}

	if got := rules.Evaluate("EngenoxBot/1.0", "/private/secret"); got.Allowed {
		t.Errorf("expected /private/secret to be blocked for EngenoxBot")
	}
	if got := rules.Evaluate("EngenoxBot/1.0", "/private/public-faq"); !got.Allowed {
		t.Errorf("expected longer Allow rule to allow /private/public-faq, got %+v", got)
	}
	if got := rules.Evaluate("GPTBot", "/"); got.Allowed {
		t.Errorf("expected GPTBot to be blocked")
	}
	if got := rules.Evaluate("OAI-SearchBot", "/"); !got.Allowed {
		t.Errorf("expected OAI-SearchBot to be allowed")
	}
}

func TestParseLlmsTxt_Soft404Guard(t *testing.T) {
	valid := ParseLlmsTxt("https://example.com/llms.txt", "# Engenox\n> AI Visibility OS.\n- [Docs](https://example.com/docs)", "text/markdown; charset=utf-8")
	if !valid.Found || valid.Soft404 || valid.Title != "Engenox" || valid.LinkCount != 1 {
		t.Fatalf("unexpected valid llms.txt parse: %+v", valid)
	}

	spa := ParseLlmsTxt("https://example.com/llms.txt", "<!DOCTYPE html><html><body>SPA</body></html>", "text/html")
	if spa.Found || !spa.Soft404 {
		t.Fatalf("expected HTML fallback to be flagged Soft404, got %+v", spa)
	}
}

func TestExtractPage_HTML5MetadataJSONLDAndLinks(t *testing.T) {
	htmlDoc := `<!doctype html>
<html>
<head>
  <title>Pixenox AI Cloud</title>
  <meta name="description" content="Enterprise AI infrastructure platform.">
  <meta property="og:title" content="Pixenox OG">
  <link rel="canonical" href="/home">
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "Organization",
        "name": "Pixenox",
        "url": "https://pixenox.com",
        "sameAs": ["https://github.com/pixenox"]
      },
      {
        "@type": "WebSite",
        "name": "Pixenox Web"
      }
    ]
  }
  </script>
  <script type="application/ld+json">{ invalid json </script>
</head>
<body>
  <script>console.log("ignore script text word count")</script>
  <h1>Pixenox Overview</h1>
  <h2>Architecture</h2>
  <p>Pixenox delivers verified developer tools and APIs.</p>
  <a href="/pricing">Pricing</a>
  <a href="/logo.png">Logo</a>
  <a href="https://external-other.org/out">External</a>
</body>
</html>`

	extracted := ExtractPage("https://pixenox.com/home", []byte(htmlDoc), "")
	p := extracted.Page
	if p.Title != "Pixenox AI Cloud" {
		t.Errorf("unexpected title %q", p.Title)
	}
	if p.CanonicalStatus != "self" {
		t.Errorf("expected canonical self, got %q (%q)", p.CanonicalStatus, p.CanonicalURL)
	}
	if len(p.JSONLDTypes) != 2 || len(p.JSONLDErrors) != 1 {
		t.Errorf("expected 2 JSON-LD types & 1 syntax error, got types=%v errs=%v", p.JSONLDTypes, p.JSONLDErrors)
	}
	if p.WordCount != 13 {
		t.Errorf("expected 13 visible body words (excluding <head> and <script>), got %d", p.WordCount)
	}
	if len(extracted.DiscoveredURLs) != 1 || extracted.DiscoveredURLs[0] != "https://pixenox.com/pricing" {
		t.Errorf("expected only same-origin HTML internal link /pricing, got %v", extracted.DiscoveredURLs)
	}
}

func TestEngineCrawlAndHTTPHandler(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/robots.txt", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		_, _ = w.Write([]byte("User-agent: *\nDisallow: /admin\n\nUser-agent: GPTBot\nDisallow: /\n"))
	})
	mux.HandleFunc("/llms.txt", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		_, _ = w.Write([]byte("# Acme Brand\n> Official Acme brand reference.\n- [Pricing](/pricing)\n"))
	})
	mux.HandleFunc("/sitemap.xml", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/xml")
		_, _ = w.Write([]byte(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>/docs</loc></url></urlset>`))
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		filler := strings.Repeat("reliable enterprise observability telemetry ", 15)
		_, _ = w.Write([]byte(`<!doctype html><html><head><title>Acme</title><meta name="description" content="Acme platform"><link rel="canonical" href="/"><script type="application/ld+json">{"@type":"Organization","name":"Acme","sameAs":["https://github.com/acme"]}</script></head><body><h1>Acme Home</h1><p>` + filler + `</p><a href="/pricing">Pricing</a><a href="/admin">Admin</a><a href="/app.js">JS</a></body></html>`))
	})
	mux.HandleFunc("/pricing", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write([]byte(`<html><head><title>Pricing</title><meta name="description" content="Acme pricing"></head><body><h1>Pricing</h1><p>Transparent plans for teams.</p></body></html>`))
	})
	mux.HandleFunc("/docs", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write([]byte(`<html><head><title>Docs</title><meta name="description" content="Acme docs"></head><body><h1>Docs</h1><p>Documentation for Acme APIs.</p></body></html>`))
	})
	mux.HandleFunc("/admin", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusForbidden)
	})

	srv := httptest.NewServer(mux)
	defer srv.Close()

	cfg := DefaultConfig()
	cfg.AllowPrivateIPs = true
	engine := NewEngine(cfg)
	handler := NewHTTPHandler(engine)

	// 1. Reject missing X-Tenant-Id
	unauthReq := httptest.NewRequest(http.MethodPost, "/v1/crawl", bytes.NewBufferString(`{"url":"`+srv.URL+`"}`))
	unauthRec := httptest.NewRecorder()
	handler.ServeHTTP(unauthRec, unauthReq)
	if unauthRec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 without X-Tenant-Id, got %d", unauthRec.Code)
	}

	// 2. Execute authenticated crawl
	authReq := httptest.NewRequest(http.MethodPost, "/v1/crawl", bytes.NewBufferString(`{"url":"`+srv.URL+`","maxPages":10,"maxDepth":2}`))
	authReq.Header.Set("X-Tenant-Id", "tenant-test-1")
	authRec := httptest.NewRecorder()
	handler.ServeHTTP(authRec, authReq)
	if authRec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", authRec.Code, authRec.Body.String())
	}

	var report CrawlReport
	if err := json.Unmarshal(authRec.Body.Bytes(), &report); err != nil {
		t.Fatalf("decode report: %v", err)
	}

	if report.PagesCrawled != 3 {
		t.Errorf("expected 3 crawled HTML pages (/, /docs, /pricing) excluding disallowed /admin & /app.js, got %d", report.PagesCrawled)
	}
	if !report.Robots.Found || !report.LlmsTxt.Found || !report.Sitemap.Found {
		t.Errorf("expected robots, llms.txt, sitemap all discovered: robots=%v llms=%v sitemap=%v", report.Robots.Found, report.LlmsTxt.Found, report.Sitemap.Found)
	}
	foundBlockedBot := false
	for _, f := range report.Findings {
		if f.Code == "AI_BOT_BLOCKED" {
			foundBlockedBot = true
		}
	}
	if !foundBlockedBot {
		t.Errorf("expected AI_BOT_BLOCKED finding for GPTBot, got %+v", report.Findings)
	}

	// Direct context check passes cleanly
	if _, err := engine.Crawl(context.Background(), "tenant-test-1", CrawlRequest{URL: srv.URL}); err != nil {
		t.Fatalf("direct Crawl failed: %v", err)
	}
}

func TestExtractPage_RichJSONLDFields(t *testing.T) {
	htmlDoc := `<!doctype html>
<html>
<head>
  <title>Aurora Labs</title>
  <meta property="og:site_name" content="Aurora Labs">
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@type": "Organization",
    "name": "Aurora Labs",
    "legalName": "Aurora Labs Pvt Ltd",
    "foundingDate": "2020-05-01",
    "founder": [{"@type": "Person", "name": "Asha Mehta"}, {"@type": "Person", "name": "Rohan Kapoor"}],
    "address": {"@type": "PostalAddress", "addressLocality": "Bengaluru", "addressRegion": "KA", "addressCountry": "India"},
    "numberOfEmployees": {"@type": "QuantitativeValue", "minValue": 51, "maxValue": 200},
    "industry": "Developer Tools"
  }
  </script>
</head>
<body><p>Aurora builds automated reliability tooling.</p></body>
</html>`

	extracted := ExtractPage("https://auroralabs.dev/", []byte(htmlDoc), "")
	if len(extracted.Page.JSONLDEntities) != 1 {
		t.Fatalf("expected 1 entity, got %d", len(extracted.Page.JSONLDEntities))
	}
	ent := extracted.Page.JSONLDEntities[0]
	if ent.FoundingDate != "2020-05-01" {
		t.Errorf("expected foundingDate 2020-05-01, got %q", ent.FoundingDate)
	}
	if len(ent.Founders) != 2 || ent.Founders[0] != "Asha Mehta" || ent.Founders[1] != "Rohan Kapoor" {
		t.Errorf("unexpected founders: %+v", ent.Founders)
	}
	if ent.Address != "Bengaluru, KA, India" {
		t.Errorf("unexpected address: %q", ent.Address)
	}
	if ent.NumberOfEmployees != "51-200" {
		t.Errorf("unexpected employees: %q", ent.NumberOfEmployees)
	}
	if ent.Industry != "Developer Tools" {
		t.Errorf("unexpected industry: %q", ent.Industry)
	}
	if extracted.Page.TextSnippet == "" {
		t.Errorf("expected non-empty textSnippet")
	}
}

func TestExtractBrandProfile_GivaStyleProseAndZeroHallucination(t *testing.T) {
	pages := []PageResult{
		{
			URL:             "https://web.giva.co/",
			FinalURL:        "https://web.giva.co/",
			StatusCode:      200,
			Depth:           0,
			Title:           "Buy Gold & Lab Grown Diamond Jewellery | Silver Jewellery Online | GIVA",
			MetaDescription: "Shop certified 925 sterling silver necklaces, earrings, rings, and lab-grown diamond jewellery.",
			OpenGraph:       map[string]string{"og:site_name": "GIVA Jewellery"},
			JSONLDEntities: []JSONLDEntity{
				{
					Types:       []string{"Organization"},
					Name:        "GIVA Jewellery",
					Description: "GIVA, founded in 2019 by Ishendra Agarwal, Sachin Shetty, Aditya Labroo, and Nikita Prasad, is a leading D2C jewellery brand in India. Offering 925 sterling silver, gold, and lab-grown diamond jewellery for men, women, and kids.",
				},
			},
		},
	}

	profile := ExtractBrandProfile("https://web.giva.co/", LlmsTxtReport{}, pages)
	if profile.Name.Value != "GIVA Jewellery" {
		t.Errorf("expected GIVA Jewellery, got %q", profile.Name.Value)
	}
	if profile.Founded.Value != "2019" {
		t.Errorf("expected founded 2019, got %q", profile.Founded.Value)
	}
	wantFounders := []string{"Ishendra Agarwal", "Sachin Shetty", "Aditya Labroo", "Nikita Prasad"}
	if strings.Join(profile.Founders, ", ") != strings.Join(wantFounders, ", ") {
		t.Errorf("expected founders %v, got %v", wantFounders, profile.Founders)
	}
	if profile.Industry.Value != "Fine Jewellery & D2C E-Commerce" {
		t.Errorf("expected Fine Jewellery & D2C E-Commerce, got %q", profile.Industry.Value)
	}
	if profile.Employees.Value != "" || profile.Employees.Confidence != 0 {
		t.Errorf("expected empty employees when omitted, got %+v", profile.Employees)
	}
	if profile.Headquarters.Value != "" || profile.Headquarters.Confidence != 0 {
		t.Errorf("expected empty headquarters when omitted, got %+v", profile.Headquarters)
	}
	if len(profile.BuyerQueries) != 3 || !strings.Contains(profile.BuyerQueries[0], "Fine Jewellery") {
		t.Errorf("expected 3 jewellery-tailored buyer queries, got %+v", profile.BuyerQueries)
	}
}

func TestEngine_PrioritizeIdentityCrawlsAboutPage(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/robots.txt", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotFound)
	})
	mux.HandleFunc("/llms.txt", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotFound)
	})
	mux.HandleFunc("/sitemap.xml", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/xml")
		_, _ = w.Write([]byte(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
			<url><loc>/product/ring-1</loc></url>
			<url><loc>/product/ring-2</loc></url>
			<url><loc>/product/ring-3</loc></url>
			<url><loc>/product/ring-4</loc></url>
		</urlset>`))
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write([]byte(`<html><head><title>Solstice Silver</title></head><body><h1>Solstice Silver Jewellery</h1><a href="/product/ring-1">Ring 1</a><a href="/pages/about-us">About Us</a></body></html>`))
	})
	mux.HandleFunc("/pages/about-us", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write([]byte(`<html><head><title>About Solstice</title></head><body><h1>Our Story</h1><p>Solstice Silver is headquartered in Bengaluru, India with a team of 500+ employees crafting sterling silver necklaces and earrings.</p></body></html>`))
	})
	mux.HandleFunc("/product/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write([]byte(`<html><head><title>Ring</title></head><body><p>Product page</p></body></html>`))
	})

	srv := httptest.NewServer(mux)
	defer srv.Close()

	cfg := DefaultConfig()
	cfg.AllowPrivateIPs = true
	engine := NewEngine(cfg)

	report, err := engine.Crawl(context.Background(), "tenant-identity-1", CrawlRequest{
		URL:                srv.URL,
		MaxPages:           3,
		MaxDepth:           2,
		PrioritizeIdentity: true,
	})
	if err != nil {
		t.Fatalf("crawl failed: %v", err)
	}
	if report.BrandProfile == nil {
		t.Fatalf("expected non-nil BrandProfile")
	}
	if report.BrandProfile.Headquarters.Value != "Bengaluru, India" {
		t.Errorf("expected HQ Bengaluru, India from /pages/about-us, got %+v", report.BrandProfile.Headquarters)
	}
	if report.BrandProfile.Employees.Value != "500+" {
		t.Errorf("expected Employees 500+ from /pages/about-us, got %+v", report.BrandProfile.Employees)
	}
	if report.BrandProfile.Industry.Value != "Fine Jewellery & D2C E-Commerce" {
		t.Errorf("expected Fine Jewellery & D2C E-Commerce, got %+v", report.BrandProfile.Industry)
	}
}

func TestParseLlmsTxt_StrictValidationAndRedirectGuard(t *testing.T) {
	cases := []struct {
		name        string
		body        string
		contentType string
	}{
		{
			name:        "json error payload",
			body:        `{"status":404,"error":"Not Found"}`,
			contentType: "application/json",
		},
		{
			name:        "html fragment without doctype",
			body:        `<div class="not-found"><h1>Page Not Found</h1><p>Sorry</p></div>`,
			contentType: "text/plain; charset=utf-8",
		},
		{
			name:        "plain text 404 phrase",
			body:        "404 Not Found - The requested URL /llms.txt was not found on this server.",
			contentType: "text/plain",
		},
		{
			name:        "unstructured plain text without markdown heading or links",
			body:        "Welcome to our storefront. Browse rings, necklaces, and earrings online today.",
			contentType: "text/plain",
		},
	}

	for _, tc := range cases {
		res := ParseLlmsTxt("https://web.giva.co/llms.txt", tc.body, tc.contentType)
		if res.Found || !res.Soft404 {
			t.Errorf("%s: expected Found=false and Soft404=true, got %+v", tc.name, res)
		}
	}

	// Redirect soft-404 guard: /llms.txt redirects to /
	mux := http.NewServeMux()
	mux.HandleFunc("/llms.txt", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/", http.StatusFound)
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		_, _ = w.Write([]byte("# Fake Redirected Home\n- [Shop](https://example.com/shop)\n"))
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()

	baseURL, _ := url.Parse(srv.URL)
	cfg := DefaultConfig()
	cfg.AllowPrivateIPs = true
	redirRes := FetchLlmsTxt(context.Background(), srv.Client(), cfg, baseURL)
	if redirRes.Found || !redirRes.Soft404 {
		t.Fatalf("expected redirected /llms.txt to be rejected as Soft404, got %+v", redirRes)
	}
}

func TestEngine_Adaptive429RetryAndHonestAuditorClassification(t *testing.T) {
	var transientHits int32
	var persistentHits int32
	filler := strings.Repeat("verified silver jewellery craftsmanship hallmark ", 14)

	mux := http.NewServeMux()
	mux.HandleFunc("/robots.txt", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		_, _ = w.Write([]byte("User-agent: *\nAllow: /\n"))
	})
	mux.HandleFunc("/llms.txt", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotFound)
	})
	mux.HandleFunc("/sitemap.xml", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotFound)
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write([]byte(`<!doctype html><html><head><title>Home</title><meta name="description" content="Home desc"><link rel="canonical" href="/"></head><body><h1>Home</h1><p>` + filler + `</p><a href="/transient-429">Transient</a><a href="/persistent-429">Persistent</a></body></html>`))
	})
	mux.HandleFunc("/transient-429", func(w http.ResponseWriter, r *http.Request) {
		if atomic.AddInt32(&transientHits, 1) == 1 {
			w.Header().Set("Retry-After", "1")
			w.WriteHeader(http.StatusTooManyRequests)
			return
		}
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write([]byte(`<!doctype html><html><head><title>Recovered Page</title><meta name="description" content="Recovered desc"><link rel="canonical" href="/transient-429"></head><body><h1>Recovered</h1><p>` + filler + `</p></body></html>`))
	})
	mux.HandleFunc("/persistent-429", func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&persistentHits, 1)
		w.Header().Set("Retry-After", "1")
		w.WriteHeader(http.StatusTooManyRequests)
	})

	srv := httptest.NewServer(mux)
	defer srv.Close()

	cfg := DefaultConfig()
	cfg.AllowPrivateIPs = true
	engine := NewEngine(cfg)

	report, err := engine.Crawl(context.Background(), "tenant-429-test", CrawlRequest{
		URL:      srv.URL,
		MaxPages: 5,
		MaxDepth: 2,
	})
	if err != nil {
		t.Fatalf("crawl failed: %v", err)
	}

	var recoveredPage *PageResult
	var throttledPage *PageResult
	for i := range report.Pages {
		pg := &report.Pages[i]
		if strings.HasSuffix(pg.URL, "/transient-429") {
			recoveredPage = pg
		}
		if strings.HasSuffix(pg.URL, "/persistent-429") {
			throttledPage = pg
		}
	}

	if recoveredPage == nil || recoveredPage.StatusCode != 200 || recoveredPage.RetryCount < 1 {
		t.Fatalf("expected /transient-429 to recover to 200 after retry, got %+v", recoveredPage)
	}
	if throttledPage == nil || throttledPage.StatusCode != 429 || !throttledPage.RateLimited || throttledPage.RetryCount < 2 {
		t.Fatalf("expected /persistent-429 to be marked RateLimited after retries, got %+v", throttledPage)
	}

	hasRateLimitFinding := false
	for _, f := range report.Findings {
		if f.Code == "BROKEN_PAGE" {
			t.Errorf("HTTP 429 must NOT be misclassified as BROKEN_PAGE, got finding: %+v", f)
		}
		if f.Code == "ORIGIN_RATE_LIMITED" {
			hasRateLimitFinding = true
			if f.Category != "crawlability" || f.ConflictType != "AMBIGUOUS" {
				t.Errorf("expected ORIGIN_RATE_LIMITED under crawlability/AMBIGUOUS, got %+v", f)
			}
		}
	}
	if !hasRateLimitFinding {
		t.Errorf("expected ORIGIN_RATE_LIMITED finding for persistent 429, got %+v", report.Findings)
	}
	if report.Score.TechnicalHealth < 90 {
		t.Errorf("expected TechnicalHealth not to collapse to 0 on HTTP 429 (got %d)", report.Score.TechnicalHealth)
	}
}

func TestEngine_RootFirstHTMLPriorityBeforeSitemapBackfill(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/robots.txt", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotFound)
	})
	mux.HandleFunc("/llms.txt", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotFound)
	})
	mux.HandleFunc("/sitemap.xml", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/xml")
		var sb strings.Builder
		sb.WriteString(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">`)
		for i := 1; i <= 15; i++ {
			sb.WriteString(fmt.Sprintf("<url><loc>/archive/item-%d</loc></url>", i))
		}
		sb.WriteString(`</urlset>`)
		_, _ = w.Write([]byte(sb.String()))
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write([]byte(`<html><head><title>Root</title></head><body><h1>Root</h1><a href="/pricing">Pricing</a><a href="/features">Features</a></body></html>`))
	})
	mux.HandleFunc("/pricing", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write([]byte(`<html><head><title>Pricing</title></head><body><h1>Pricing</h1></body></html>`))
	})
	mux.HandleFunc("/features", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write([]byte(`<html><head><title>Features</title></head><body><h1>Features</h1></body></html>`))
	})
	mux.HandleFunc("/archive/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write([]byte(`<html><head><title>Archive</title></head><body><h1>Archive</h1></body></html>`))
	})

	srv := httptest.NewServer(mux)
	defer srv.Close()

	cfg := DefaultConfig()
	cfg.AllowPrivateIPs = true
	engine := NewEngine(cfg)

	report, err := engine.Crawl(context.Background(), "tenant-bfs-1", CrawlRequest{
		URL:      srv.URL,
		MaxPages: 3,
		MaxDepth: 2,
	})
	if err != nil {
		t.Fatalf("crawl failed: %v", err)
	}
	if report.PagesCrawled != 3 {
		t.Fatalf("expected 3 pages crawled, got %d", report.PagesCrawled)
	}

	crawledPaths := make(map[string]bool)
	for _, pg := range report.Pages {
		u, err := url.Parse(pg.URL)
		if err == nil {
			crawledPaths[u.Path] = true
		}
	}
	if !crawledPaths["/"] || !crawledPaths["/pricing"] || !crawledPaths["/features"] {
		t.Errorf("expected root HTML links (/, /pricing, /features) to be crawled ahead of sitemap archive URLs, got %v", crawledPaths)
	}
}

func TestHTTPHandler_StreamingNDJSON(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/robots.txt", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		_, _ = w.Write([]byte("User-agent: *\nAllow: /\n"))
	})
	mux.HandleFunc("/llms.txt", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotFound)
	})
	mux.HandleFunc("/sitemap.xml", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotFound)
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write([]byte(`<html><head><title>Stream Root</title></head><body><h1>Stream Root</h1><a href="/about">About</a></body></html>`))
	})
	mux.HandleFunc("/about", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write([]byte(`<html><head><title>About</title></head><body><h1>About</h1></body></html>`))
	})

	srv := httptest.NewServer(mux)
	defer srv.Close()

	cfg := DefaultConfig()
	cfg.AllowPrivateIPs = true
	handler := NewHTTPHandler(NewEngine(cfg))

	req := httptest.NewRequest(http.MethodPost, "/v1/crawl", bytes.NewBufferString(`{"url":"`+srv.URL+`","maxPages":3,"maxDepth":2,"stream":true}`))
	req.Header.Set("X-Tenant-Id", "tenant-stream-1")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 OK, got %d: %s", rec.Code, rec.Body.String())
	}
	if ct := rec.Header().Get("Content-Type"); !strings.Contains(ct, "application/x-ndjson") {
		t.Fatalf("expected application/x-ndjson Content-Type, got %q", ct)
	}

	phases := make(map[string]int)
	var finalReport *CrawlReport
	for _, line := range strings.Split(strings.TrimSpace(rec.Body.String()), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		var ev CrawlProgressEvent
		if err := json.Unmarshal([]byte(line), &ev); err != nil {
			t.Fatalf("invalid NDJSON line %q: %v", line, err)
		}
		phases[ev.Phase]++
		if ev.Phase == "complete" {
			finalReport = ev.Report
		}
	}

	for _, required := range []string{"started", "robots_done", "llms_done", "sitemap_done", "page_crawled", "complete"} {
		if phases[required] == 0 {
			t.Errorf("missing expected streaming phase %q in %v", required, phases)
		}
	}
	if finalReport == nil || finalReport.PagesCrawled != 2 {
		t.Fatalf("expected complete event with 2 crawled pages, got %+v", finalReport)
	}
}

func TestEngine_LargeScale550PagesAndCrawlAllMultiSitemap(t *testing.T) {
	const (
		childSitemapCount = 8
		urlsPerChild      = 68 // 8 * 68 = 544 sitemap URLs (> old 500 cap & > old 5 child sitemaps cap)
	)
	filler := strings.Repeat("hallmarked 925 sterling silver craftsmanship verified ", 12)

	mux := http.NewServeMux()
	mux.HandleFunc("/robots.txt", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		_, _ = w.Write([]byte("User-agent: *\nAllow: /\nSitemap: /sitemap_index.xml\n"))
	})
	mux.HandleFunc("/llms.txt", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/markdown")
		_, _ = w.Write([]byte("# ScaleBrand\n> Verified jewellery brand.\n- [Catalog](/catalog/1)\n"))
	})
	mux.HandleFunc("/sitemap_index.xml", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/xml")
		var sb strings.Builder
		sb.WriteString(`<?xml version="1.0" encoding="UTF-8"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">`)
		for i := 1; i <= childSitemapCount; i++ {
			sb.WriteString(fmt.Sprintf("<sitemap><loc>/sitemaps/part-%d.xml</loc></sitemap>", i))
		}
		sb.WriteString(`</sitemapindex>`)
		_, _ = w.Write([]byte(sb.String()))
	})
	mux.HandleFunc("/sitemaps/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/xml")
		var part int
		_, _ = fmt.Sscanf(strings.TrimPrefix(r.URL.Path, "/sitemaps/part-"), "%d.xml", &part)
		if part < 1 || part > childSitemapCount {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		var sb strings.Builder
		sb.WriteString(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">`)
		startIdx := (part-1)*urlsPerChild + 1
		for id := startIdx; id < startIdx+urlsPerChild; id++ {
			sb.WriteString(fmt.Sprintf("<url><loc>/catalog/%d</loc></url>", id))
		}
		sb.WriteString(`</urlset>`)
		_, _ = w.Write([]byte(sb.String()))
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write([]byte(`<!doctype html><html><head><title>ScaleBrand Home</title><meta name="description" content="ScaleBrand store"><meta property="og:site_name" content="ScaleBrand"><link rel="canonical" href="/"><script type="application/ld+json">{"@type":"Organization","name":"ScaleBrand","description":"Fine jewellery brand","sameAs":["https://www.linkedin.com/company/scalebrand"]}</script></head><body><h1>ScaleBrand</h1><p>` + filler + `</p><a href="/d1">Deep1</a><a href="/catalog/1?srsltid=dup1&_pos=2&_sid=abc">DupTracking</a><a href="/broken-once">Broken</a></body></html>`))
	})
	// Deep chain beyond Depth 3 (/ -> /d1 -> /d2 -> /d3 -> /d4) to verify CrawlAll traverses full site depth
	for d := 1; d <= 4; d++ {
		depthNum := d
		pathStr := fmt.Sprintf("/d%d", depthNum)
		nextLink := ""
		if depthNum < 4 {
			nextLink = fmt.Sprintf(`<a href="/d%d">Next</a>`, depthNum+1)
		}
		mux.HandleFunc(pathStr, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/html")
			_, _ = w.Write([]byte(fmt.Sprintf(`<!doctype html><html><head><title>Deep %d</title><meta name="description" content="Deep %d desc"><link rel="canonical" href="%s"><script type="application/ld+json">{"@type":"WebPage","name":"Deep %d"}</script></head><body><h1>Deep %d</h1><p>%s</p>%s</body></html>`, depthNum, depthNum, pathStr, depthNum, depthNum, filler, nextLink)))
		})
	}
	mux.HandleFunc("/broken-once", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotFound)
	})
	mux.HandleFunc("/catalog/", func(w http.ResponseWriter, r *http.Request) {
		var id int
		_, _ = fmt.Sscanf(strings.TrimPrefix(r.URL.Path, "/catalog/"), "%d", &id)
		w.Header().Set("Content-Type", "text/html")
		// Omit canonical on first 18 catalog items to verify >10 finding roll-up cap
		canonTag := fmt.Sprintf(`<link rel="canonical" href="/catalog/%d">`, id)
		if id <= 18 {
			canonTag = ""
		}
		_, _ = w.Write([]byte(fmt.Sprintf(`<!doctype html><html><head><title>Item %d | ScaleBrand</title><meta name="description" content="Verified item %d">%s<script type="application/ld+json">{"@type":"Product","name":"Item %d"}</script></head><body><h1>Item %d</h1><p>%s</p></body></html>`, id, id, canonTag, id, id, filler)))
	})

	srv := httptest.NewServer(mux)
	defer srv.Close()

	cfg := DefaultConfig()
	cfg.AllowPrivateIPs = true
	engine := NewEngine(cfg)

	// 1. Verify bounded 100-page crawl
	rep100, err := engine.Crawl(context.Background(), "tenant-scale", CrawlRequest{
		URL:      srv.URL,
		MaxPages: 100,
		MaxDepth: 3,
	})
	if err != nil {
		t.Fatalf("100-page crawl failed: %v", err)
	}
	if rep100.PagesCrawled != 100 {
		t.Fatalf("expected exact 100 pages crawled, got %d", rep100.PagesCrawled)
	}

	// 2. Verify bounded 500-page crawl
	rep500, err := engine.Crawl(context.Background(), "tenant-scale", CrawlRequest{
		URL:      srv.URL,
		MaxPages: 500,
		MaxDepth: 5,
	})
	if err != nil {
		t.Fatalf("500-page crawl failed: %v", err)
	}
	if rep500.PagesCrawled != 500 {
		t.Fatalf("expected exact 500 pages crawled, got %d", rep500.PagesCrawled)
	}

	// 3. Verify CrawlAll ("All pages") crawls all 550 unique pages:
	//    1 root (/) + 4 deep (/d1../d4) + 1 (/broken-once) + 544 (/catalog/1..544), deduplicating ?srsltid=...&_pos=...
	repAll, err := engine.Crawl(context.Background(), "tenant-scale", CrawlRequest{
		URL:      srv.URL,
		CrawlAll: true,
	})
	if err != nil {
		t.Fatalf("CrawlAll failed: %v", err)
	}
	wantAll := 1 + 4 + 1 + (childSitemapCount * urlsPerChild) // 550
	if repAll.PagesCrawled != wantAll {
		t.Fatalf("expected CrawlAll to crawl all %d unique pages, got %d (sitemap discovered=%d)", wantAll, repAll.PagesCrawled, repAll.Sitemap.DiscoveredPages)
	}
	if !repAll.CrawlAll {
		t.Errorf("expected CrawlReport.CrawlAll=true")
	}
	// 1 broken page out of 550 (0.18%) must deduct only 1 point from TechHealth, not 22+
	if repAll.Score.TechnicalHealth < 98 {
		t.Errorf("expected proportional TechnicalHealth >= 98 for 549/550 healthy pages, got %d", repAll.Score.TechnicalHealth)
	}
	missingCanonFindings := 0
	for _, f := range repAll.Findings {
		if f.Code == "MISSING_CANONICAL" {
			missingCanonFindings++
		}
	}
	// 18 pages missing canonical -> 10 detailed + 1 roll-up summary = 11 findings
	if missingCanonFindings != 11 {
		t.Errorf("expected 11 MISSING_CANONICAL findings (10 detailed + 1 summary roll-up), got %d", missingCanonFindings)
	}
}

func TestRealTimeLiveScores_ExactWeightedFormulaAndUtilityNoIndex(t *testing.T) {
	filler := strings.Repeat("verified cloud security architecture observability telemetry ", 12)

	mux := http.NewServeMux()
	mux.HandleFunc("/robots.txt", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		_, _ = w.Write([]byte("User-agent: *\nAllow: /\nSitemap: /sitemap.xml\n"))
	})
	mux.HandleFunc("/llms.txt", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/markdown")
		_, _ = w.Write([]byte("# Pixenox\n> AI infrastructure cloud.\n- [Platform](/platform)\n- [Docs](/docs)\n"))
	})
	mux.HandleFunc("/sitemap.xml", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/xml")
		_, _ = w.Write([]byte(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
			<url><loc>/</loc></url>
			<url><loc>/platform</loc></url>
			<url><loc>/docs</loc></url>
			<url><loc>/pricing</loc></url>
			<url><loc>/security</loc></url>
		</urlset>`))
	})

	renderPerfectPage := func(pathStr, title string, links string) []byte {
		return []byte(fmt.Sprintf(`<!doctype html><html><head><title>%s</title><meta name="description" content="%s verified capabilities"><meta property="og:title" content="%s"><link rel="canonical" href="%s"><script type="application/ld+json">{"@type":"Organization","name":"Pixenox","description":"AI infrastructure platform","sameAs":["https://github.com/pixenox"]}</script></head><body><h1>%s</h1><p>%s</p>%s</body></html>`, title, title, title, pathStr, title, filler, links))
	}

	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write(renderPerfectPage("/", "Pixenox Cloud", `<a href="/platform">Platform</a><a href="/docs">Docs</a><a href="/pricing">Pricing</a><a href="/legacy-security">Legacy Security</a><a href="/login">Login</a>`))
	})
	for _, route := range []string{"/platform", "/docs", "/pricing", "/security"} {
		rt := route
		mux.HandleFunc(rt, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/html")
			_, _ = w.Write(renderPerfectPage(rt, "Pixenox "+strings.TrimPrefix(rt, "/"), ""))
		})
	}
	// Redirect alias /legacy-security -> /security (which is also in sitemap.xml)
	mux.HandleFunc("/legacy-security", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/security", http.StatusMovedPermanently)
	})
	// Intentional utility page excluded from sitemap.xml with noindex and minimal body
	mux.HandleFunc("/login", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write([]byte(`<!doctype html><html><head><title>Sign In</title><meta name="robots" content="noindex, nofollow"></head><body><p>Sign in</p></body></html>`))
	})

	srv := httptest.NewServer(mux)
	defer srv.Close()

	cfg := DefaultConfig()
	cfg.AllowPrivateIPs = true
	engine := NewEngine(cfg)

	var (
		streamScores []*ScoreBreakdown
		finalEvent   *CrawlProgressEvent
	)
	report, err := engine.CrawlWithProgress(context.Background(), "tenant-live-score", CrawlRequest{
		URL:      srv.URL,
		CrawlAll: true,
		Stream:   true,
	}, func(ev CrawlProgressEvent) {
		if ev.Phase == "page_crawled" {
			if ev.Score == nil || ev.Score.Metrics == nil {
				t.Errorf("expected non-nil live Score and Metrics on page_crawled event")
			} else {
				cp := *ev.Score
				streamScores = append(streamScores, &cp)
			}
		}
		if ev.Phase == "complete" {
			cp := ev
			finalEvent = &cp
		}
	})
	if err != nil {
		t.Fatalf("CrawlWithProgress failed: %v", err)
	}

	// 1. Redirect alias (/legacy-security -> /security) must collapse so PagesCrawled == DiscoveredCount (6 unique pages)
	if report.PagesCrawled != 6 || report.DiscoveredCount != 6 {
		t.Errorf("expected 6 crawled == 6 discovered unique pages (redirect collapsed), got crawled=%d discovered=%d", report.PagesCrawled, report.DiscoveredCount)
	}

	// 2. Intentional utility /login (noindex, omitted from sitemap) must NOT penalize any of the 5 scores
	if report.Score.Overall != 100 || report.Score.Crawlability != 100 || report.Score.StructuredData != 100 || report.Score.Metadata != 100 || report.Score.TechnicalHealth != 100 {
		t.Errorf("expected 100/100 across all 5 dimensions when indexable pages are perfect and /login is properly excluded from sitemap, got %+v (findings=%+v)", report.Score, report.Findings)
	}

	// 3. Final streamed page_crawled live score must match final report score identically
	if len(streamScores) != report.PagesCrawled {
		t.Fatalf("expected %d live page_crawled score events, got %d", report.PagesCrawled, len(streamScores))
	}
	lastLive := streamScores[len(streamScores)-1]
	if lastLive.Overall != report.Score.Overall ||
		lastLive.Crawlability != report.Score.Crawlability ||
		lastLive.StructuredData != report.Score.StructuredData ||
		lastLive.Metadata != report.Score.Metadata ||
		lastLive.TechnicalHealth != report.Score.TechnicalHealth {
		t.Errorf("final live streamed score %+v drifted from final report score %+v", lastLive, report.Score)
	}
	if finalEvent == nil || finalEvent.Report == nil {
		t.Fatalf("expected complete event with report")
	}

	// 4. Sitemap-listed URL marked noindex MUST trigger SITEMAP_NOINDEX_CONFLICT and lower Crawlability
	sitemapConflictSet := map[string]bool{srv.URL + "/login": true}
	conflictScore, conflictFindings := AuditWithSitemap(srv.URL+"/", report.Robots, report.LlmsTxt, report.Sitemap, sitemapConflictSet, report.Pages)
	if conflictScore.Crawlability >= 100 {
		t.Errorf("expected Crawlability < 100 when a sitemap URL carries noindex, got %d", conflictScore.Crawlability)
	}
	foundConflict := false
	for _, f := range conflictFindings {
		if f.Code == "SITEMAP_NOINDEX_CONFLICT" {
			foundConflict = true
		}
	}
	if !foundConflict {
		t.Errorf("expected SITEMAP_NOINDEX_CONFLICT finding, got %+v", conflictFindings)
	}
}

func TestEngine_ShopifySlidingWindow429SingleFlightRecoveryAndLazySitemaps(t *testing.T) {
	filler := strings.Repeat("hallmarked 925 silver jewellery necklace earrings ", 12)

	var (
		childSitemapFetches int32
		inFlight            int32
		wafMu               sync.Mutex
		wafTriggeredOnce    bool
		wafPenaltyUntil     time.Time
	)

	mux := http.NewServeMux()
	mux.HandleFunc("/robots.txt", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		_, _ = w.Write([]byte("User-agent: *\nAllow: /\nSitemap: /sitemap.xml\n"))
	})
	mux.HandleFunc("/llms.txt", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/markdown")
		_, _ = w.Write([]byte("# GivaTest\n> Certified silver jewellery.\n- [About](/pages/about)\n"))
	})
	mux.HandleFunc("/sitemap.xml", func(w http.ResponseWriter, r *http.Request) {
		// List large product shards FIRST in XML to verify priority sorting puts sitemap_pages_1.xml & sitemap_collections_1.xml ahead!
		w.Header().Set("Content-Type", "application/xml")
		_, _ = w.Write([]byte(`<?xml version="1.0" encoding="UTF-8"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
			<sitemap><loc>/sitemap_products_1.xml</loc></sitemap>
			<sitemap><loc>/sitemap_products_2.xml</loc></sitemap>
			<sitemap><loc>/sitemap_collections_1.xml</loc></sitemap>
			<sitemap><loc>/sitemap_pages_1.xml</loc></sitemap>
		</sitemapindex>`))
	})
	mux.HandleFunc("/sitemap_pages_1.xml", func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&childSitemapFetches, 1)
		w.Header().Set("Content-Type", "application/xml")
		var sb strings.Builder
		sb.WriteString(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">`)
		for i := 1; i <= 10; i++ {
			sb.WriteString(fmt.Sprintf("<url><loc>/pages/story-%d</loc></url>", i))
		}
		sb.WriteString(`</urlset>`)
		_, _ = w.Write([]byte(sb.String()))
	})
	mux.HandleFunc("/sitemap_collections_1.xml", func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&childSitemapFetches, 1)
		w.Header().Set("Content-Type", "application/xml")
		var sb strings.Builder
		sb.WriteString(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">`)
		for i := 1; i <= 200; i++ {
			sb.WriteString(fmt.Sprintf("<url><loc>/collections/col-%d</loc></url>", i))
		}
		sb.WriteString(`</urlset>`)
		_, _ = w.Write([]byte(sb.String()))
	})
	mux.HandleFunc("/sitemap_products_1.xml", func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&childSitemapFetches, 1)
		w.Header().Set("Content-Type", "application/xml")
		var sb strings.Builder
		sb.WriteString(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">`)
		for i := 1; i <= 1000; i++ {
			sb.WriteString(fmt.Sprintf("<url><loc>/products/sku-%d</loc></url>", i))
		}
		sb.WriteString(`</urlset>`)
		_, _ = w.Write([]byte(sb.String()))
	})
	mux.HandleFunc("/sitemap_products_2.xml", func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&childSitemapFetches, 1)
		w.Header().Set("Content-Type", "application/xml")
		var sb strings.Builder
		sb.WriteString(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">`)
		for i := 1001; i <= 1030; i++ {
			sb.WriteString(fmt.Sprintf("<url><loc>/products/sku-%d</loc></url>", i))
		}
		sb.WriteString(`</urlset>`)
		_, _ = w.Write([]byte(sb.String()))
	})

	// Simulate Shopify sliding-window WAF on HTML endpoints:
	// - Triggers a 600ms Retry-After penalty once on the 4th page.
	// - If any request arrives BEFORE wafPenaltyUntil OR with concurrent inFlight > 1 after WAF triggered,
	//   re-extends the 429 penalty window (which previously caused an endless 429 cascade!).
	serveHTML := func(w http.ResponseWriter, r *http.Request) {
		curInFlight := atomic.AddInt32(&inFlight, 1)
		defer atomic.AddInt32(&inFlight, -1)

		wafMu.Lock()
		now := time.Now()
		if !wafTriggeredOnce && strings.HasPrefix(r.URL.Path, "/pages/story-3") {
			wafTriggeredOnce = true
			wafPenaltyUntil = now.Add(550 * time.Millisecond)
			wafMu.Unlock()
			w.Header().Set("Retry-After", "0.6")
			w.WriteHeader(http.StatusTooManyRequests)
			return
		}
		if wafTriggeredOnce && (now.Before(wafPenaltyUntil) || curInFlight > 1) {
			// Sliding window re-extends if crawler fails to pause quietly or fails to downshift to single-flight
			wafPenaltyUntil = now.Add(550 * time.Millisecond)
			wafMu.Unlock()
			w.Header().Set("Retry-After", "0.6")
			w.WriteHeader(http.StatusTooManyRequests)
			return
		}
		wafMu.Unlock()

		w.Header().Set("Content-Type", "text/html")
		p := r.URL.Path
		_, _ = w.Write([]byte(fmt.Sprintf(`<!doctype html><html><head><title>GIVA %s</title><meta name="description" content="Verified %s"><meta property="og:title" content="GIVA %s"><link rel="canonical" href="%s"><script type="application/ld+json">{"@type":"Organization","name":"GIVA","description":"Silver jewellery","sameAs":["https://www.instagram.com/giva.co"]}</script></head><body><h1>GIVA %s</h1><p>%s</p></body></html>`, p, p, p, p, p, filler)))
	}
	mux.HandleFunc("/", serveHTML)
	mux.HandleFunc("/pages/", serveHTML)
	mux.HandleFunc("/collections/", serveHTML)
	mux.HandleFunc("/products/", serveHTML)

	srv := httptest.NewServer(mux)
	defer srv.Close()

	cfg := DefaultConfig()
	cfg.AllowPrivateIPs = true
	engine := NewEngine(cfg)

	rep, err := engine.Crawl(context.Background(), "tenant-shopify-waf", CrawlRequest{
		URL:         srv.URL,
		MaxPages:    15,
		MaxDepth:    3,
		Concurrency: 4,
	})
	if err != nil {
		t.Fatalf("crawl failed: %v", err)
	}
	if rep.PagesCrawled != 15 {
		t.Fatalf("expected all 15 pages crawled, got %d", rep.PagesCrawled)
	}

	// 1. Preflight must have fetched ONLY sitemap_pages_1.xml + sitemap_collections_1.xml (210 URLs >= 150 preflight budget),
	//    skipping all 3 heavy product shards (sitemap_products_1..3.xml)!
	if gotFetches := atomic.LoadInt32(&childSitemapFetches); gotFetches != 2 {
		t.Errorf("expected preflight to fetch only 2 priority child sitemaps (pages + collections) instead of all 5, got %d", gotFetches)
	}

	// 2. Every single page must have recovered cleanly to 200 OK (0 unrecovered 429s) via single-flight serialization,
	//    and PageResult.LatencyMs must reflect true server response latency (<300ms), NOT the 600ms Retry-After sleep!
	for _, pg := range rep.Pages {
		if pg.StatusCode != http.StatusOK {
			t.Errorf("expected page %s to recover to 200 OK, got status=%d err=%s", pg.URL, pg.StatusCode, pg.Error)
		}
		if pg.LatencyMs >= 450 {
			t.Errorf("expected true server LatencyMs (<450ms excluding 600ms Retry-After sleep) on %s, got %dms", pg.URL, pg.LatencyMs)
		}
	}
	if rep.Score.Overall != 100 || rep.Score.TechnicalHealth != 100 {
		t.Errorf("expected 100/100 Overall and TechnicalHealth after clean Retry-After recovery, got %+v", rep.Score)
	}

	// 3. Verify mid-crawl lazy child-sitemap expansion on a 1,241-page CrawlAll run:
	//    Preflight budget (1200) loads pages (10) + collections (200) + products_1 (1000) = 1210 URLs,
	//    deferring products_2 (30 URLs) until BFS drains the first 1,211 pages, then lazily expands and crawls all 1,241 pages!
	atomic.StoreInt32(&childSitemapFetches, 0)
	// Keep WAF clean (concurrency=1 -> curInFlight == 1) for fast 1,241-page lazy expansion verification
	wafMu.Lock()
	wafTriggeredOnce = true
	wafPenaltyUntil = time.Time{}
	wafMu.Unlock()

	cleanEngine := NewEngine(cfg)
	repAll, err := cleanEngine.Crawl(context.Background(), "tenant-shopify-lazy-all", CrawlRequest{
		URL:         srv.URL,
		CrawlAll:    true,
		Concurrency: 1,
	})
	if err != nil {
		t.Fatalf("1241-page CrawlAll lazy sitemap crawl failed: %v", err)
	}
	wantTotal := 1 + 10 + 200 + 1000 + 30 // 1,241 pages
	if repAll.PagesCrawled != wantTotal {
		t.Fatalf("expected all %d pages crawled via lazy child-sitemap expansion, got %d", wantTotal, repAll.PagesCrawled)
	}
	if repAll.Sitemap.DiscoveredPages != 1240 {
		t.Errorf("expected Sitemap.DiscoveredPages updated to 1240 after lazy expansion, got %d", repAll.Sitemap.DiscoveredPages)
	}
	if gotLazyFetches := atomic.LoadInt32(&childSitemapFetches); gotLazyFetches != 4 {
		t.Errorf("expected all 4 child sitemaps eventually fetched on CrawlAll, got %d", gotLazyFetches)
	}
}

func TestEngine_StatelessCookieLessCrawlingAndCompatibleUserAgent(t *testing.T) {
	filler := strings.Repeat("sterling silver jewellery craftsmanship hallmark ", 12)
	var sawBrowserCompatibleUA int32
	var sawCookieHeader int32

	mux := http.NewServeMux()
	mux.HandleFunc("/robots.txt", func(w http.ResponseWriter, r *http.Request) {
		http.SetCookie(w, &http.Cookie{Name: "_shopify_essential", Value: "session-abc", Path: "/"})
		w.Header().Set("Content-Type", "text/plain")
		_, _ = w.Write([]byte("User-agent: *\nAllow: /\n"))
	})
	mux.HandleFunc("/llms.txt", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNotFound) })
	mux.HandleFunc("/sitemap.xml", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNotFound) })
	// Storefront CDN/WAF simulation: sets session cookies, and throttles non-browser crawlers that echo them back.
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.UserAgent(), "Mozilla/5.0 (compatible; EngenoxBot/") {
			atomic.StoreInt32(&sawBrowserCompatibleUA, 1)
		}
		if r.Header.Get("Cookie") != "" {
			atomic.StoreInt32(&sawCookieHeader, 1)
			w.Header().Set("Retry-After", "60")
			w.WriteHeader(http.StatusTooManyRequests)
			return
		}
		http.SetCookie(w, &http.Cookie{Name: "_shopify_essential", Value: "session-abc", Path: "/"})
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write([]byte(`<!doctype html><html><head><title>Page</title><meta name="description" content="d"><link rel="canonical" href="` + r.URL.Path + `"></head><body><h1>Page</h1><p>` + filler + `</p><a href="/a">A</a><a href="/b">B</a></body></html>`))
	})

	srv := httptest.NewServer(mux)
	defer srv.Close()

	cfg := DefaultConfig()
	cfg.AllowPrivateIPs = true
	if tr, ok := NewHTTPClient(cfg).Transport.(*http.Transport); !ok || !tr.ForceAttemptHTTP2 {
		t.Fatalf("expected HTTP/2 ForceAttemptHTTP2 enabled on crawler transport")
	}

	rep, err := NewEngine(cfg).Crawl(context.Background(), "tenant-stateless", CrawlRequest{URL: srv.URL, MaxPages: 3, MaxDepth: 1})
	if err != nil {
		t.Fatalf("crawl failed: %v", err)
	}
	if rep.PagesCrawled != 3 {
		t.Fatalf("expected 3 pages, got %d", rep.PagesCrawled)
	}
	for _, pg := range rep.Pages {
		if pg.StatusCode != http.StatusOK || pg.RetryCount != 0 {
			t.Errorf("expected clean first-try 200 without echoing cookies on %s, got status=%d retries=%d", pg.URL, pg.StatusCode, pg.RetryCount)
		}
	}
	if atomic.LoadInt32(&sawCookieHeader) != 0 {
		t.Errorf("expected stateless cookie-less requests, but server received a Cookie header")
	}
	if atomic.LoadInt32(&sawBrowserCompatibleUA) != 1 {
		t.Errorf("expected Mozilla/5.0 (compatible; EngenoxBot/...) User-Agent")
	}
}

func TestIsJunkCrawlURL_SkipsFacetedFilterSortAndCartPaths(t *testing.T) {
	junkCases := []string{
		"https://web.giva.co/cart",
		"https://web.giva.co/cart.js",
		"https://web.giva.co/checkout",
		"https://web.giva.co/recommendations/products?product_id=123",
		"https://web.giva.co/collections/rings?sort_by=price-ascending",
		"https://web.giva.co/collections/necklaces?filter.v.price.gte=500",
		"https://web.giva.co/products/silver-ring?pr_prod_strat=use_description",
		"https://web.giva.co/search?q=silver",
		"https://web.giva.co/?search=ring",
	}
	for _, raw := range junkCases {
		u, err := url.Parse(raw)
		if err != nil {
			t.Fatalf("parse %q: %v", raw, err)
		}
		if !IsJunkCrawlURL(u) {
			t.Errorf("expected IsJunkCrawlURL(%q) = true, got false", raw)
		}
	}

	validCases := []string{
		"https://web.giva.co/products/silver-ring",
		"https://web.giva.co/collections/rings",
		"https://web.giva.co/pages/about",
		"https://web.giva.co/login",
		"https://engenox.com/Pricing?a=1&b=2",
	}
	for _, raw := range validCases {
		u, err := url.Parse(raw)
		if err != nil {
			t.Fatalf("parse %q: %v", raw, err)
		}
		if IsJunkCrawlURL(u) {
			t.Errorf("expected IsJunkCrawlURL(%q) = false, got true", raw)
		}
	}
}

func TestEngine_ConditionalETagAndIfModifiedSinceCache304(t *testing.T) {
	filler := strings.Repeat("verified silver jewellery hallmark craftsmanship ", 12)
	const etagVal = `"giva-home-v1"`
	const lastModVal = "Wed, 18 Dec 2026 10:00:00 GMT"

	var secondCrawlSawValidators int32

	mux := http.NewServeMux()
	mux.HandleFunc("/robots.txt", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("If-None-Match") == etagVal && r.Header.Get("If-Modified-Since") == lastModVal {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("Content-Type", "text/plain")
		w.Header().Set("ETag", etagVal)
		w.Header().Set("Last-Modified", lastModVal)
		_, _ = w.Write([]byte("User-agent: *\nAllow: /\n"))
	})
	mux.HandleFunc("/llms.txt", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotFound)
	})
	mux.HandleFunc("/sitemap.xml", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotFound)
	})
	renderCachedHTML := func(pathStr, title string, links string) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != pathStr {
				http.NotFound(w, r)
				return
			}
			if r.Header.Get("If-None-Match") == etagVal && r.Header.Get("If-Modified-Since") == lastModVal {
				atomic.AddInt32(&secondCrawlSawValidators, 1)
				w.WriteHeader(http.StatusNotModified)
				return
			}
			w.Header().Set("Content-Type", "text/html")
			w.Header().Set("ETag", etagVal)
			w.Header().Set("Last-Modified", lastModVal)
			_, _ = w.Write([]byte(fmt.Sprintf(`<!doctype html><html><head><title>%s</title><meta name="description" content="%s description"><link rel="canonical" href="%s"><script type="application/ld+json">{"@type":"Organization","name":"CacheBrand","description":"Desc","sameAs":["https://github.com/cachebrand"]}</script></head><body><h1>%s</h1><p>%s</p>%s</body></html>`, title, title, pathStr, title, filler, links)))
		}
	}
	mux.HandleFunc("/", renderCachedHTML("/", "CacheBrand Home", `<a href="/pricing">Pricing</a>`))
	mux.HandleFunc("/pricing", renderCachedHTML("/pricing", "CacheBrand Pricing", ""))

	srv := httptest.NewServer(mux)
	defer srv.Close()

	cfg := DefaultConfig()
	cfg.AllowPrivateIPs = true
	engine := NewEngine(cfg)

	rep1, err := engine.Crawl(context.Background(), "tenant-cache", CrawlRequest{
		URL:      srv.URL,
		MaxPages: 5,
		MaxDepth: 2,
	})
	if err != nil {
		t.Fatalf("first crawl failed: %v", err)
	}
	if rep1.PagesCrawled != 2 || rep1.CachedPages != 0 {
		t.Fatalf("expected 2 crawled and 0 cached pages on cold crawl, got crawled=%d cached=%d", rep1.PagesCrawled, rep1.CachedPages)
	}

	rep2, err := engine.Crawl(context.Background(), "tenant-cache", CrawlRequest{
		URL:      srv.URL,
		MaxPages: 5,
		MaxDepth: 2,
	})
	if err != nil {
		t.Fatalf("second crawl failed: %v", err)
	}
	if rep2.PagesCrawled != 2 || rep2.CachedPages != 2 {
		t.Fatalf("expected 2 crawled and 2 cached (304) pages on repeat crawl, got crawled=%d cached=%d", rep2.PagesCrawled, rep2.CachedPages)
	}
	if atomic.LoadInt32(&secondCrawlSawValidators) != 2 {
		t.Errorf("expected both HTML requests to send If-None-Match & If-Modified-Since validators, saw %d", atomic.LoadInt32(&secondCrawlSawValidators))
	}
	for _, pg := range rep2.Pages {
		if !pg.FromCache || pg.StatusCode != http.StatusOK || pg.Title == "" || len(pg.JSONLDTypes) == 0 {
			t.Errorf("expected cached page %s to retain extracted title & JSON-LD with FromCache=true, got %+v", pg.URL, pg)
		}
	}
}

func TestAuditor_RateLimitedRobotsAndLlmsNotMarkedMissing(t *testing.T) {
	robots := RobotsReport{
		URL:        "https://web.giva.co/robots.txt",
		Found:      false,
		StatusCode: http.StatusTooManyRequests,
		BotAccess:  (&RobotsRules{}).EvaluateAll("/"),
	}
	llms := LlmsTxtReport{
		URL:        "https://web.giva.co/llms.txt",
		Found:      false,
		StatusCode: http.StatusTooManyRequests,
	}
	pages := []PageResult{
		{
			URL:             "https://web.giva.co/",
			FinalURL:        "https://web.giva.co/",
			StatusCode:      200,
			ContentType:     "text/html",
			Title:           "GIVA",
			MetaDescription: "Silver jewellery",
			CanonicalStatus: "self",
			H1s:             []string{"GIVA"},
			WordCount:       120,
			OpenGraph:       map[string]string{"og:title": "GIVA"},
			JSONLDEntities: []JSONLDEntity{
				{Types: []string{"Organization"}, Name: "GIVA", Description: "Jewellery", SameAs: []string{"https://github.com/giva"}},
			},
			JSONLDTypes: []string{"Organization"},
		},
	}

	_, findings := Audit("https://web.giva.co/", robots, llms, SitemapReport{Found: true}, pages)
	codes := make(map[string]string)
	for _, f := range findings {
		codes[f.Code] = f.ConflictType
	}
	if codes["ROBOTS_RATE_LIMITED"] != "AMBIGUOUS" {
		t.Errorf("expected ROBOTS_RATE_LIMITED (AMBIGUOUS), got findings=%+v", findings)
	}
	if codes["LLMS_RATE_LIMITED"] != "AMBIGUOUS" {
		t.Errorf("expected LLMS_RATE_LIMITED (AMBIGUOUS), got findings=%+v", findings)
	}
	if _, hasMissingRobots := codes["MISSING_ROBOTS_TXT"]; hasMissingRobots {
		t.Errorf("must not emit MISSING_ROBOTS_TXT when robots.txt returned 429")
	}
	if _, hasMissingLlms := codes["MISSING_LLMS_TXT"]; hasMissingLlms {
		t.Errorf("must not emit MISSING_LLMS_TXT when llms.txt returned 429")
	}
}
