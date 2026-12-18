package pixel

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"net/http/httptest"
	"testing"

	engkg "github.com/engenox/kg"
)

func TestClassifyReferralAndSanitize(t *testing.T) {
	cases := []struct {
		name     string
		referrer string
		utm      string
		wantSurf string
		wantConf string
	}{
		{"chatgpt direct", "https://chatgpt.com/c/1234", "", "CHATGPT", "HIGH"},
		{"openai legacy", "https://chat.openai.com/", "", "CHATGPT", "HIGH"},
		{"perplexity", "https://www.perplexity.ai/search?q=giva", "", "PERPLEXITY", "HIGH"},
		{"gemini", "https://gemini.google.com/app", "", "GEMINI", "HIGH"},
		{"claude", "https://claude.ai/chat/abc", "", "CLAUDE", "HIGH"},
		{"grok", "https://grok.com/", "", "GROK", "HIGH"},
		{"utm perplexity fallback", "https://google.com/", "perplexity", "PERPLEXITY", "MEDIUM"},
		{"utm chatgpt fallback", "", "chatgpt_search", "CHATGPT", "MEDIUM"},
		{"stripped referrer", "", "", "UNATTRIBUTED", "UNATTRIBUTED"},
		{"organic non-ai referrer", "https://news.ycombinator.com/", "", "UNATTRIBUTED", "UNATTRIBUTED"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			surf, conf, _ := ClassifyReferral(tc.referrer, tc.utm, "")
			if surf != tc.wantSurf || conf != tc.wantConf {
				t.Fatalf("ClassifyReferral(%q, %q) = (%s, %s), want (%s, %s)", tc.referrer, tc.utm, surf, conf, tc.wantSurf, tc.wantConf)
			}
		})
	}

	// Query parameters and fragments must be stripped so zero PII/tokens leak
	clean := SanitizeLandingPath("https://web.giva.co/collections/rings?email=user@example.com&token=secret#top", "")
	if clean != "/collections/rings" {
		t.Fatalf("expected stripped path /collections/rings, got %q", clean)
	}
}

func TestStoreIngestRateLimitRotationAndKGIsolation(t *testing.T) {
	ctx := context.Background()
	kg := engkg.NewInMemoryAssertionStore()
	store := NewStore(Config{KG: kg, MaxEventsPerMinute: 2})

	cfgA := store.GetOrCreateConfig("tenant-a")
	cfgB := store.GetOrCreateConfig("tenant-b")
	if cfgA.SiteKey == "" || cfgA.SiteKey == cfgB.SiteKey {
		t.Fatalf("expected distinct opaque site keys, got A=%q B=%q", cfgA.SiteKey, cfgB.SiteKey)
	}

	// Reject unknown key
	if _, err := store.Ingest(ctx, IngestRequest{Key: "pxk_unknown", Referrer: "https://chatgpt.com/"}); !errors.Is(err, ErrInvalidKey) {
		t.Fatalf("expected ErrInvalidKey, got %v", err)
	}

	// Accept 2 events within window (1 ChatGPT HIGH + 1 stripped UNATTRIBUTED)
	ev1, err := store.Ingest(ctx, IngestRequest{
		Key:         cfgA.SiteKey,
		Referrer:    "https://chatgpt.com/",
		LandingURL:  "https://web.giva.co/rings?user=pii",
		SessionHash: "raw-session-123",
	})
	if err != nil {
		t.Fatalf("ingest 1 failed: %v", err)
	}
	if ev1.LandingPath != "/rings" || ev1.SessionHash == "raw-session-123" || len(ev1.SessionHash) != 16 {
		t.Fatalf("expected sanitized path and 16-char hashed session, got %+v", ev1)
	}

	if _, err := store.Ingest(ctx, IngestRequest{Key: cfgA.SiteKey, LandingPath: "/about"}); err != nil {
		t.Fatalf("ingest 2 failed: %v", err)
	}

	// 3rd event in same minute hits rate limit
	if _, err := store.Ingest(ctx, IngestRequest{Key: cfgA.SiteKey, Referrer: "https://perplexity.ai/"}); !errors.Is(err, ErrRateLimited) {
		t.Fatalf("expected ErrRateLimited on 3rd burst event, got %v", err)
	}

	sumA := store.Summary("tenant-a")
	sumB := store.Summary("tenant-b")
	if sumA.TotalEvents != 2 || sumA.TotalAIReferrals != 1 || sumA.UnattributedCount != 1 || !sumA.Verified {
		t.Fatalf("unexpected summary A: %+v", sumA)
	}
	if sumB.TotalEvents != 0 || sumB.Verified {
		t.Fatalf("tenant B leaked tenant A events: %+v", sumB)
	}

	// KG should hold 1 AssertedNode for tenant-a's attributed ChatGPT event
	nodesA, err := kg.ReadAssertions(ctx, "tenant-a", "", 0, math.MaxInt64)
	if err != nil || len(nodesA) != 1 {
		t.Fatalf("expected 1 KG assertion for tenant-a, got len=%d err=%v", len(nodesA), err)
	}

	// Rotate key invalidates old key immediately
	rotated := store.RotateKey("tenant-a")
	if rotated.SiteKey == cfgA.SiteKey {
		t.Fatalf("expected new rotated site key")
	}
	if _, err := store.Ingest(ctx, IngestRequest{Key: cfgA.SiteKey, Referrer: "https://gemini.google.com/"}); !errors.Is(err, ErrInvalidKey) {
		t.Fatalf("expected old key invalidated after rotation, got %v", err)
	}
}

func TestHTTPHandlers(t *testing.T) {
	store := NewStore(Config{MaxEventsPerMinute: 1})
	mux := http.NewServeMux()
	mux.Handle("/v1/pixel/events", store.EventsHandler())
	mux.Handle("/v1/pixel/config", store.ConfigHandler())
	mux.Handle("/v1/pixel/summary", store.SummaryHandler())

	// Unauthenticated config fails 401
	reqUnauth := httptest.NewRequest(http.MethodGet, "/v1/pixel/config", nil)
	recUnauth := httptest.NewRecorder()
	mux.ServeHTTP(recUnauth, reqUnauth)
	if recUnauth.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 on missing X-Tenant-Id, got %d", recUnauth.Code)
	}

	// Fetch site key as tenant-1
	reqCfg := httptest.NewRequest(http.MethodGet, "/v1/pixel/config", nil)
	reqCfg.Header.Set("X-Tenant-Id", "tenant-1")
	recCfg := httptest.NewRecorder()
	mux.ServeHTTP(recCfg, reqCfg)
	if recCfg.Code != http.StatusOK {
		t.Fatalf("expected 200 config, got %d", recCfg.Code)
	}
	var cfg SiteConfig
	if err := json.Unmarshal(recCfg.Body.Bytes(), &cfg); err != nil {
		t.Fatalf("decode cfg: %v", err)
	}

	// POST beacon with valid key -> 202 Accepted + CORS header
	payload, _ := json.Marshal(IngestRequest{Key: cfg.SiteKey, Referrer: "https://www.perplexity.ai/"})
	reqEv := httptest.NewRequest(http.MethodPost, "/v1/pixel/events", bytes.NewReader(payload))
	recEv := httptest.NewRecorder()
	mux.ServeHTTP(recEv, reqEv)
	if recEv.Code != http.StatusAccepted || recEv.Header().Get("Access-Control-Allow-Origin") != "*" {
		t.Fatalf("expected 202 + CORS, got %d body=%s", recEv.Code, recEv.Body.String())
	}

	// Second POST within 1 minute hits 429
	reqEv2 := httptest.NewRequest(http.MethodPost, "/v1/pixel/events", bytes.NewReader(payload))
	recEv2 := httptest.NewRecorder()
	mux.ServeHTTP(recEv2, reqEv2)
	if recEv2.Code != http.StatusTooManyRequests {
		t.Fatalf("expected 429 rate limit, got %d", recEv2.Code)
	}
}
