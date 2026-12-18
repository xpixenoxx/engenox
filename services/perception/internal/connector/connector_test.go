// internal/connector/connector_test.go — M5-thin connector property tests.
package connector

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

// TestRateLimiterEnforcesQPS verifies TokenBucket rate limits calls per second.
func TestRateLimiterEnforcesQPS(t *testing.T) {
	ctx := context.Background()

	// Test TokenBucket from adapter.go
	tb := NewTokenBucket(10, 5) // 10 QPS, burst 5

	// Initial burst should be allowed immediately
	for i := 0; i < 5; i++ {
		if err := tb.Acquire(ctx, 1); err != nil {
			t.Errorf("burst acquire %d failed: %v", i, err)
		}
	}

	// Next acquire should wait (bucket depleted)
	start := time.Now()
	err := tb.Acquire(ctx, 1)
	elapsed := time.Since(start)

	if err != nil {
		t.Errorf("acquire after burst failed: %v", err)
	}
	// Should have waited ~100ms (1 token at 10 QPS = 100ms)
	if elapsed < 80*time.Millisecond || elapsed > 200*time.Millisecond {
		t.Errorf("rate limit wait incorrect: elapsed=%v, expected ~100ms", elapsed)
	}
}

// TestRateLimiterTryAllowNonBlocking verifies TryAllow returns false when limited.
func TestRateLimiterTryAllowNonBlocking(t *testing.T) {
	rl := NewRateLimiter(1, 1) // 1 QPS, burst 1

	// First call should succeed
	if !rl.TryAllow() {
		t.Error("first TryAllow should succeed")
	}

	// Second call should fail (no tokens)
	if rl.TryAllow() {
		t.Error("second TryAllow should fail when rate limited")
	}

	// After time passes, should succeed again
	time.Sleep(1100 * time.Millisecond)
	if !rl.TryAllow() {
		t.Error("TryAllow should succeed after token replenished")
	}
}

// TestRateLimiterTokensAvailable verifies observability method.
func TestRateLimiterTokensAvailable(t *testing.T) {
	rl := NewRateLimiter(5, 10)

	// Initially full
	if rl.TokensAvailable() != 10 {
		t.Errorf("initial tokens should be burst (10), got %v", rl.TokensAvailable())
	}

	// Consume some
	rl.TryAllow()
	rl.TryAllow()
	if rl.TokensAvailable() != 8 {
		t.Errorf("after 2 consumes, should be 8, got %v", rl.TokensAvailable())
	}
}

// TestConnectorRegistryAcquireEnforcesRateLimit verifies registry-level rate limiting.
func TestConnectorRegistryAcquireEnforcesRateLimit(t *testing.T) {
	ctx := context.Background()
	reg := NewConnectorRegistry()

	// Register a mock connector with known rate limit
	mock := &MockConnector{
		type_: TypeAhrefs,
		rate: RateLimitConfig{QPS: 5, Burst: 3},
	}
	reg.Register(mock)

	// Acquire within burst should succeed immediately
	for i := 0; i < 3; i++ {
		if err := reg.Acquire(ctx, TypeAhrefs); err != nil {
			t.Errorf("acquire %d (within burst) failed: %v", i, err)
		}
	}

	// Next acquire should wait
	start := time.Now()
	_ = reg.Acquire(ctx, TypeAhrefs)
	elapsed := time.Since(start)

	// 1 token at 5 QPS = 200ms
	if elapsed < 150*time.Millisecond || elapsed > 400*time.Millisecond {
		t.Errorf("registry acquire rate limit wait incorrect: elapsed=%v, expected ~200ms", elapsed)
	}
}

// TestConnectorRegistryAllReturnsRegistered verifies All() returns all registered.
func TestConnectorRegistryAllReturnsRegistered(t *testing.T) {
	reg := NewConnectorRegistry()

	reg.Register(&MockConnector{type_: TypeAhrefs, rate: DefaultRateLimitConfig()})
	reg.Register(&MockConnector{type_: TypeSemrush, rate: DefaultRateLimitConfig()})
	reg.Register(&MockConnector{type_: TypeGSC, rate: DefaultRateLimitConfig()})

	all := reg.All()
	if len(all) != 3 {
		t.Errorf("expected 3 connectors, got %d", len(all))
	}

	seen := make(map[ConnectorType]bool)
	for _, c := range all {
		seen[c.Type()] = true
	}

	expected := []ConnectorType{TypeAhrefs, TypeSemrush, TypeGSC}
	for _, e := range expected {
		if !seen[e] {
			t.Errorf("missing connector %s in All()", e)
		}
	}
}

// TestConnectorRegistryGetReturnsCorrect verifies Get returns registered connector.
func TestConnectorRegistryGetReturnsCorrect(t *testing.T) {
	reg := NewConnectorRegistry()
	expected := &MockConnector{type_: TypeGA4, rate: DefaultRateLimitConfig()}
	reg.Register(expected)

	got, ok := reg.Get(TypeGA4)
	if !ok {
		t.Error("Get(TypeGA4) should return true")
	}
	if got != expected {
		t.Error("Get returned different connector instance")
	}

	_, ok = reg.Get(TypeCDN)
	if ok {
		t.Error("Get(TypeCDN) should return false for unregistered")
	}
}

// TestAllSevenConnectorsExist verifies all 7 connector types have implementations.
func TestAllSevenConnectorsExist(t *testing.T) {
	// This test ensures the 7 stub connectors compile and satisfy the interface
	testConfig := Config{RateLimit: DefaultRateLimitConfig()}
	connectors := []Connector{
		NewAhrefsConnector(testConfig),
		NewSemrushConnector(testConfig),
		NewGSCConnector(testConfig),
		NewGA4Connector(testConfig),
		NewCDNConnector(testConfig),
		NewGitConnector(testConfig),
		NewCMSConnector(testConfig),
	}

	expectedTypes := []ConnectorType{
		TypeAhrefs, TypeSemrush, TypeGSC, TypeGA4, TypeCDN, TypeGit, TypeCMS,
	}

	if len(connectors) != len(expectedTypes) {
		t.Fatalf("expected 7 connectors, got %d", len(connectors))
	}

	seen := make(map[ConnectorType]bool)
	for i, c := range connectors {
		typ := c.Type()
		if typ != expectedTypes[i] {
			t.Errorf("connector %d: expected type %s, got %s", i, expectedTypes[i], typ)
		}
		if seen[typ] {
			t.Errorf("duplicate connector type %s", typ)
		}
		seen[typ] = true

		// Verify rate limit config is valid
		rl := c.RateLimit()
		if rl.QPS <= 0 {
			t.Errorf("connector %s has invalid QPS %v", typ, rl.QPS)
		}
		if rl.Burst <= 0 {
			t.Errorf("connector %s has invalid Burst %v", typ, rl.Burst)
		}

		// HealthCheck should not panic
		if err := c.HealthCheck(context.Background()); err != nil {
			t.Errorf("connector %s HealthCheck error: %v", typ, err)
		}

		// Fetch should not panic and return Response
		resp, err := c.Fetch(context.Background(), Request{TenantID: "test"})
		if err != nil {
			t.Errorf("connector %s Fetch error: %v", typ, err)
		}
		if resp.Connector != typ {
			t.Errorf("connector %s response type mismatch: %s", typ, resp.Connector)
		}
	}
}

// MockConnector implements Connector for testing.
type MockConnector struct {
	type_ ConnectorType
	rate  RateLimitConfig
}

func (m *MockConnector) Type() ConnectorType         { return m.type_ }
func (m *MockConnector) RateLimit() RateLimitConfig { return m.rate }
func (m *MockConnector) HealthCheck(ctx context.Context) error {
	return nil
}
func (m *MockConnector) Fetch(ctx context.Context, req Request) (Response, error) {
	return Response{Connector: m.type_, Data: map[string]any{"mock": "data"}}, nil
}

// TestConcurrentRateLimiterAccess verifies thread safety.
func TestConcurrentRateLimiterAccess(t *testing.T) {
	rl := NewRateLimiter(100, 100) // High rate to avoid blocking
	var wg sync.WaitGroup
	const goroutines = 20
	const callsPerGoroutine = 5

	for i := 0; i < goroutines; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < callsPerGoroutine; j++ {
				_ = rl.TryAllow()
			}
		}()
	}
	wg.Wait()

	// Should have consumed 100 tokens max
	available := rl.TokensAvailable()
	if available < 0 || available > 100 {
		t.Errorf("invalid tokens available after concurrent access: %v", available)
	}
}

func TestGSCConnectorRealFetchAndUnconfiguredHonesty(t *testing.T) {
	// Unconfigured returns configured=false and zero fake clicks
	unconfigured := NewGSCConnector(Config{})
	respUnconf, err := unconfigured.Fetch(context.Background(), Request{TenantID: "tenant-1"})
	if err != nil {
		t.Fatalf("unexpected error on unconfigured fetch: %v", err)
	}
	if respUnconf.Data["configured"] != false || respUnconf.ItemsCount != 0 {
		t.Fatalf("expected unconfigured honest zero response, got data=%v items=%d", respUnconf.Data, respUnconf.ItemsCount)
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer test-gsc-token" {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":"unauthorized"}`))
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"rows": []map[string]any{
				{"keys": []string{"silver jewellery"}, "clicks": 120, "impressions": 2000, "ctr": 0.06, "position": 3.5},
				{"keys": []string{"gold pendant"}, "clicks": 80, "impressions": 1000, "ctr": 0.08, "position": 2.0},
			},
		})
	}))
	defer srv.Close()

	gsc := NewGSCConnector(Config{
		SiteURL:     "https://web.giva.co",
		AccessToken: "test-gsc-token",
		BaseURL:     srv.URL,
		HTTPClient:  srv.Client(),
	})
	resp, err := gsc.Fetch(context.Background(), Request{TenantID: "tenant-1"})
	if err != nil {
		t.Fatalf("GSC live fetch failed: %v", err)
	}
	if resp.Data["configured"] != true {
		t.Fatalf("expected configured=true, got %v", resp.Data["configured"])
	}
	if resp.Data["clicks"] != int64(200) || resp.Data["impressions"] != int64(3000) || resp.ItemsCount != 2 {
		t.Fatalf("unexpected GSC aggregation: %+v items=%d", resp.Data, resp.ItemsCount)
	}

	// Non-2xx returns explicit error
	badGsc := NewGSCConnector(Config{
		SiteURL:     "https://web.giva.co",
		AccessToken: "wrong-token",
		BaseURL:     srv.URL,
		HTTPClient:  srv.Client(),
	})
	if _, err := badGsc.Fetch(context.Background(), Request{TenantID: "tenant-1"}); err == nil {
		t.Fatal("expected HTTP 401 error from GSC server")
	}
}

func TestGA4ConnectorRealFetchAndAIReferralBucketing(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.Contains(r.URL.Path, "/v1beta/properties/987654:runReport") {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"rows": []map[string]any{
				{
					"dimensionValues": []map[string]string{{"value": "chatgpt.com"}},
					"metricValues":    []map[string]string{{"value": "140"}, {"value": "110"}, {"value": "12"}, {"value": "480.5"}},
				},
				{
					"dimensionValues": []map[string]string{{"value": "google"}},
					"metricValues":    []map[string]string{{"value": "500"}, {"value": "420"}, {"value": "30"}, {"value": "1200.0"}},
				},
			},
		})
	}))
	defer srv.Close()

	ga4 := NewGA4Connector(Config{
		PropertyID:  "properties/987654",
		AccessToken: "test-ga4-token",
		BaseURL:     srv.URL,
		HTTPClient:  srv.Client(),
	})
	resp, err := ga4.Fetch(context.Background(), Request{TenantID: "tenant-1"})
	if err != nil {
		t.Fatalf("GA4 live fetch failed: %v", err)
	}
	if resp.Data["sessions"] != int64(640) || resp.Data["ai_referral_sessions"] != int64(140) || resp.ItemsCount != 2 {
		t.Fatalf("unexpected GA4 metrics: %+v items=%d", resp.Data, resp.ItemsCount)
	}
}

func TestCMSConnectorWordPressAndContentful(t *testing.T) {
	wpSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode([]map[string]any{
			{"id": 10, "slug": "silver-guide", "link": "https://example.com/silver-guide", "modified_gmt": "2026-12-01T00:00:00", "title": map[string]string{"rendered": "Silver Guide"}},
			{"id": 11, "slug": "gift-ideas", "link": "https://example.com/gift-ideas", "modified_gmt": "2026-12-02T00:00:00", "title": map[string]string{"rendered": "Gift Ideas"}},
		})
	}))
	defer wpSrv.Close()

	wp := NewCMSConnector(Config{Provider: "wordpress", BaseURL: wpSrv.URL, HTTPClient: wpSrv.Client()})
	wpResp, err := wp.Fetch(context.Background(), Request{TenantID: "tenant-1"})
	if err != nil {
		t.Fatalf("WordPress fetch failed: %v", err)
	}
	if wpResp.Data["pages_published"] != 2 || wpResp.ItemsCount != 2 {
		t.Fatalf("unexpected WP count: %+v", wpResp.Data)
	}

	cfSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.Contains(r.URL.Path, "/spaces/sp1/environments/master/entries") {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"items": []map[string]any{
				{"sys": map[string]string{"id": "entry-1", "updatedAt": "2026-12-03T00:00:00Z"}, "fields": map[string]any{"title": "Brand Overview", "slug": "/brand"}},
			},
		})
	}))
	defer cfSrv.Close()

	cf := NewCMSConnector(Config{Provider: "contentful", SpaceID: "sp1", BaseURL: cfSrv.URL, AccessToken: "cf-tok", HTTPClient: cfSrv.Client()})
	cfResp, err := cf.Fetch(context.Background(), Request{TenantID: "tenant-1"})
	if err != nil {
		t.Fatalf("Contentful fetch failed: %v", err)
	}
	if cfResp.Data["pages_published"] != 1 || cfResp.ItemsCount != 1 {
		t.Fatalf("unexpected Contentful count: %+v", cfResp.Data)
	}
}

func TestGitConnectorRealFetch(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/pulls") {
			_ = json.NewEncoder(w).Encode([]map[string]any{
				{"id": 1, "number": 42, "title": "Add Organization JSON-LD"},
			})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"full_name":        "acme/marketing",
			"default_branch":   "main",
			"stargazers_count": 12,
			"pushed_at":        "2026-12-10T10:00:00Z",
			"html_url":         "https://github.com/acme/marketing",
		})
	}))
	defer srv.Close()

	gitConn := NewGitConnector(Config{Repo: "acme/marketing", BaseURL: srv.URL, AccessToken: "gh-tok", HTTPClient: srv.Client()})
	resp, err := gitConn.Fetch(context.Background(), Request{TenantID: "tenant-1"})
	if err != nil {
		t.Fatalf("Git fetch failed: %v", err)
	}
	if resp.Data["open_prs"] != 1 || resp.Data["default_branch"] != "main" || resp.ItemsCount != 2 {
		t.Fatalf("unexpected Git response: %+v", resp.Data)
	}
}

func TestWebhookSignatureAndPayloadBoundaryAndStoreIsolation(t *testing.T) {
	secret := "whsec_test_123"
	validBody := []byte(`{"event":"entry.publish","id":"post-99"}`)
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(validBody)
	sig := "sha256=" + hex.EncodeToString(mac.Sum(nil))

	if !VerifyWebhookSignature(secret, sig, validBody) {
		t.Fatal("expected valid HMAC signature to verify")
	}
	if VerifyWebhookSignature(secret, "sha256=deadbeef", validBody) {
		t.Fatal("expected tampered signature to fail")
	}
	if _, err := ValidateWebhookPayload(TypeCMS, validBody); err != nil {
		t.Fatalf("expected valid CMS webhook payload, got %v", err)
	}
	if _, err := ValidateWebhookPayload(TypeGSC, []byte(`{"unrelated":true}`)); err == nil {
		t.Fatal("expected GSC payload without event/siteUrl/rows to be rejected")
	}

	store := NewConnectorConfigStore("")
	_, err := store.Save(context.Background(), "tenant-alpha", TypeGSC, TenantConnectorSaveInput{
		SiteURL:     "https://alpha.example.com",
		AccessToken: "secret-alpha-token-1234",
		SkipVerify:  true,
	}, nil, nil)
	if err != nil {
		t.Fatalf("store.Save failed: %v", err)
	}
	recAlpha := store.Get(context.Background(), "tenant-alpha", TypeGSC)
	if !recAlpha.Configured || !recAlpha.HasToken || recAlpha.TokenMasked != "secr...1234" {
		t.Fatalf("unexpected saved record: %+v", recAlpha)
	}
	recBeta := store.Get(context.Background(), "tenant-beta", TypeGSC)
	if recBeta.Configured || recBeta.HasToken {
		t.Fatalf("expected tenant isolation, got beta record=%+v", recBeta)
	}
}