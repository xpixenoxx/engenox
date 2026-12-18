// internal/consent/consent_test.go — M5-thin consent ledger property tests.
package consent

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync"
	"testing"

	entityv1 "github.com/engenox/contracts/generated/go/engenox/entity/v1"
)

// TestConsentLedgerCRUD tests Create, Read, Update, Delete operations.
func TestConsentLedgerCRUD(t *testing.T) {
	ledger := NewConsentLedger()

	tenantID := "tenant-test"
	surface := entityv1.Surface_SURFACE_CHATGPT

	// Create consent
	record := ledger.RecordConsent(tenantID, surface, entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_RCT_ELIGIBLE, "test-jurisdiction")
	if record == nil {
		t.Fatal("RecordConsent returned nil")
	}
	if record.TenantID != tenantID {
		t.Errorf("tenant mismatch: %s != %s", record.TenantID, tenantID)
	}
	if record.Surface != surface {
		t.Errorf("surface mismatch: %s != %s", record.Surface, surface)
	}
	if record.Strategy != entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_RCT_ELIGIBLE {
		t.Errorf("strategy mismatch: %s != RCT_ELIGIBLE", record.Strategy)
	}
	if record.RevokedAt != nil {
		t.Error("RevokedAt should be nil for new consent")
	}

	// Read consent - Check existence
	if !ledger.HasConsent(tenantID, surface) {
		t.Error("HasConsent should return true for granted consent")
	}

	// Get strategy
	strategy, ok := ledger.GetConsentStrategy(tenantID, surface)
	if !ok {
		t.Fatal("GetConsentStrategy should return true for existing consent")
	}
	if strategy != entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_RCT_ELIGIBLE {
		t.Errorf("strategy mismatch: %s", strategy)
	}

	// Revoke consent
	if !ledger.RevokeConsent(tenantID, surface) {
		t.Error("RevokeConsent should return true")
	}

	// Should no longer have consent (all records for this surface are revoked)
	if ledger.HasConsent(tenantID, surface) {
		t.Error("HasConsent should return false after revoke")
	}

	// Non-existent consent
	if ledger.HasConsent("tenant-nonexistent", surface) {
		t.Error("HasConsent should return false for non-existent tenant")
	}
}

// TestConsentLedgerIdempotency tests that multiple records for same tenant+surface are tracked.
func TestConsentLedgerIdempotency(t *testing.T) {
	ledger := NewConsentLedger()

	tenantID := "tenant-idem"
	surface := entityv1.Surface_SURFACE_GEMINI

	// Record multiple consents
	ledger.RecordConsent(tenantID, surface, entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_RCT_ELIGIBLE, "test")
	ledger.RecordConsent(tenantID, surface, entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_QUASI_EXPERIMENTAL, "test")
	ledger.RecordConsent(tenantID, surface, entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_OBSERVATIONAL, "test")

	// All should be tracked in history
	records := ledger.ListConsented(tenantID)
	if len(records) != 3 {
		t.Errorf("expected 3 records in history, got %d", len(records))
	}

	// Latest should be OBSERVATIONAL
	if len(records) > 0 && records[len(records)-1].Strategy != entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_OBSERVATIONAL {
		t.Errorf("latest record strategy mismatch: %s", records[len(records)-1].Strategy)
	}
}

// TestConsentLedgerValidateProbe tests the ValidateProbe logic.
func TestConsentLedgerValidateProbe(t *testing.T) {
	ledger := NewConsentLedger()

	tests := []struct {
		name          string
		setup         func()
		tenantID      string
		surface       entityv1.Surface
		wantAllowed   bool
		wantStrategy  entityv1.IdentificationStrategy
		wantReason    string
	}{
		{
			name:     "no consent - denied",
			setup:    func() {},
			tenantID: "tenant-no-consent",
			surface:  entityv1.Surface_SURFACE_CHATGPT,
			wantAllowed: false,
			wantStrategy: entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_UNSPECIFIED,
			wantReason: "no consent for surface SURFACE_CHATGPT",
		},
		{
			name: "granted RCT_ELIGIBLE - allowed",
			setup: func() {
				ledger.RecordConsent("tenant-rct", entityv1.Surface_SURFACE_PERPLEXITY, entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_RCT_ELIGIBLE, "test")
			},
			tenantID:     "tenant-rct",
			surface:      entityv1.Surface_SURFACE_PERPLEXITY,
			wantAllowed:  true,
			wantStrategy: entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_RCT_ELIGIBLE,
			wantReason:   "",
		},
		{
			name: "granted QUASI_EXPERIMENTAL - allowed",
			setup: func() {
				ledger.RecordConsent("tenant-quasi", entityv1.Surface_SURFACE_GEMINI, entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_QUASI_EXPERIMENTAL, "test")
			},
			tenantID:     "tenant-quasi",
			surface:      entityv1.Surface_SURFACE_GEMINI,
			wantAllowed:  true,
			wantStrategy: entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_QUASI_EXPERIMENTAL,
			wantReason:   "",
		},
		{
			name: "revoked - denied",
			setup: func() {
				ledger.RecordConsent("tenant-revoked", entityv1.Surface_SURFACE_CLAUDE, entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_RCT_ELIGIBLE, "test")
				ledger.RevokeConsent("tenant-revoked", entityv1.Surface_SURFACE_CLAUDE)
			},
			tenantID:     "tenant-revoked",
			surface:      entityv1.Surface_SURFACE_CLAUDE,
			wantAllowed:  false,
			wantStrategy: entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_UNSPECIFIED,
			wantReason:   "consent revoked for surface SURFACE_CLAUDE",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			tt.setup()
			allowed, strategy, reason := ledger.ValidateProbe(tt.tenantID, tt.surface)

			if allowed != tt.wantAllowed {
				t.Errorf("allowed = %v, want %v", allowed, tt.wantAllowed)
			}
			if strategy != tt.wantStrategy {
				t.Errorf("strategy = %v, want %v", strategy, tt.wantStrategy)
			}
			if reason != tt.wantReason {
				t.Errorf("reason = %q, want %q", reason, tt.wantReason)
			}
		})
	}
}

// TestConsentLedgerFixtureCohort tests the founder cohort seeding.
func TestConsentLedgerFixtureCohort(t *testing.T) {
	ledger := NewConsentLedger()

	if err := ledger.SeedFixtureCohort(); err != nil {
		t.Fatalf("SeedFixtureCohort failed: %v", err)
	}

	// Verify founder tenants have consent for all 5 surfaces
	founderTenants := []struct {
		tenantID     string
		jurisdiction string
	}{
		{"tenant-founder-1", "US-CA"},
		{"tenant-founder-2", "US-NY"},
		{"tenant-founder-3", "EU-DE"},
	}

	surfaces := []entityv1.Surface{
		entityv1.Surface_SURFACE_CHATGPT,
		entityv1.Surface_SURFACE_PERPLEXITY,
		entityv1.Surface_SURFACE_GEMINI,
		entityv1.Surface_SURFACE_GROK,
		entityv1.Surface_SURFACE_CLAUDE,
	}

	for _, ft := range founderTenants {
		for _, s := range surfaces {
			if !ledger.HasConsent(ft.tenantID, s) {
				t.Errorf("founder tenant %s missing consent for %s", ft.tenantID, s)
			}
			strategy, ok := ledger.GetConsentStrategy(ft.tenantID, s)
			if !ok {
				t.Errorf("founder tenant %s strategy lookup failed for %s", ft.tenantID, s)
			}
			if strategy != entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_RCT_ELIGIBLE {
				t.Errorf("founder tenant %s wrong strategy for %s: %s", ft.tenantID, s, strategy)
			}
		}
	}
}

// TestConsentLedgerStatus tests GetStatus method.
func TestConsentLedgerStatus(t *testing.T) {
	ledger := NewConsentLedger()

	tenantID := "tenant-status"
	surface := entityv1.Surface_SURFACE_CHATGPT

	// Initially absent
	if ledger.GetStatus(tenantID, surface) != ConsentStatusAbsent {
		t.Error("initial status should be ABSENT")
	}

	// Grant
	ledger.RecordConsent(tenantID, surface, entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_RCT_ELIGIBLE, "test")
	if ledger.GetStatus(tenantID, surface) != ConsentStatusGranted {
		t.Error("status should be GRANTED after RecordConsent")
	}

	// Revoke
	ledger.RevokeConsent(tenantID, surface)
	if ledger.GetStatus(tenantID, surface) != ConsentStatusRevoked {
		t.Error("status should be REVOKED after RevokeConsent")
	}
}

// TestConsentLedgerConcurrentAccess tests thread safety.
func TestConsentLedgerConcurrentAccess(t *testing.T) {
	ledger := NewConsentLedger()

	const numGoroutines = 20
	const opsPerGoroutine = 50

	var wg sync.WaitGroup
	errCh := make(chan error, numGoroutines)

	for i := 0; i < numGoroutines; i++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for j := 0; j < opsPerGoroutine; j++ {
				tenantID := "tenant-concurrent"
				surface := entityv1.Surface(entityv1.Surface_SURFACE_CHATGPT + entityv1.Surface(id%5))

				if j%3 == 0 {
					// Write
					ledger.RecordConsent(tenantID, surface, entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_RCT_ELIGIBLE, "test")
				} else {
					// Read
					_ = ledger.HasConsent(tenantID, surface)
					_, _ = ledger.GetConsentStrategy(tenantID, surface)
					_, _, _ = ledger.ValidateProbe(tenantID, surface)
				}
			}
		}(i)
	}

	wg.Wait()
	close(errCh)

	for err := range errCh {
		if err != nil {
			t.Errorf("concurrent access error: %v", err)
		}
	}
}

// TestSeedTestConsents tests the test fixture seeding function.
func TestSeedTestConsents(t *testing.T) {
	ledger := NewConsentLedger()

	SeedTestConsents(ledger)

	// Verify fixture data from fixture.go
	// tenant-a: CHATGPT (RCT_ELIGIBLE), PERPLEXITY (RCT_ELIGIBLE)
	allowed, strategy, reason := ledger.ValidateProbe("tenant-a", entityv1.Surface_SURFACE_CHATGPT)
	if !allowed {
		t.Errorf("tenant-a/CHATGPT should be allowed: %s", reason)
	}
	if strategy != entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_RCT_ELIGIBLE {
		t.Errorf("tenant-a/CHATGPT wrong strategy: %s", strategy)
	}

	allowed, strategy, reason = ledger.ValidateProbe("tenant-a", entityv1.Surface_SURFACE_PERPLEXITY)
	if !allowed {
		t.Errorf("tenant-a/PERPLEXITY should be allowed: %s", reason)
	}
	if strategy != entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_RCT_ELIGIBLE {
		t.Errorf("tenant-a/PERPLEXITY wrong strategy: %s", strategy)
	}

	// tenant-b: GEMINI (RCT_ELIGIBLE)
	allowed, strategy, reason = ledger.ValidateProbe("tenant-b", entityv1.Surface_SURFACE_GEMINI)
	if !allowed {
		t.Errorf("tenant-b/GEMINI should be allowed: %s", reason)
	}
	if strategy != entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_RCT_ELIGIBLE {
		t.Errorf("tenant-b/GEMINI wrong strategy: %s", strategy)
	}

	// tenant-c: CLAUDE (OBSERVATIONAL)
	allowed, strategy, reason = ledger.ValidateProbe("tenant-c", entityv1.Surface_SURFACE_CLAUDE)
	if !allowed {
		t.Errorf("tenant-c/CLAUDE should be allowed: %s", reason)
	}
	if strategy != entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_OBSERVATIONAL {
		t.Errorf("tenant-c/CLAUDE wrong strategy: %s", strategy)
	}

	// Non-existent tenant/surface should be absent
	allowed, _, reason = ledger.ValidateProbe("tenant-nonexistent", entityv1.Surface_SURFACE_CHATGPT)
	if allowed {
		t.Error("tenant-nonexistent/CHATGPT should be denied")
	}
	if reason == "" {
		t.Error("should have a rejection reason")
	}
}

func TestConsentHTTPHandler_PurposesRecordsAndDSRs(t *testing.T) {
	ledger := NewConsentLedger()
	handler := NewHTTPHandler(ledger)

	// 1. GET /v1/consent returns seeded purposes, Art. 7 records, and empty DSRs (zero mocks)
	getReq := httptest.NewRequest(http.MethodGet, "/v1/consent", nil)
	getReq.Header.Set("X-Tenant-Id", "tenant-gdpr-a")
	getRec := httptest.NewRecorder()
	handler.ServeHTTP(getRec, getReq)
	if getRec.Code != http.StatusOK {
		t.Fatalf("expected 200 GET /v1/consent, got %d (%s)", getRec.Code, getRec.Body.String())
	}
	var initBody struct {
		Purposes []PurposeConsentState `json:"purposes"`
		Records  []ConsentAuditRecord  `json:"records"`
		DSRs     []DSRRecord           `json:"dsrs"`
	}
	if err := json.Unmarshal(getRec.Body.Bytes(), &initBody); err != nil {
		t.Fatalf("decode GET /v1/consent: %v", err)
	}
	if len(initBody.Purposes) != 8 || len(initBody.Records) < 8 || len(initBody.DSRs) != 0 {
		t.Fatalf("expected 8 purposes, >=8 records, 0 DSRs, got purposes=%d records=%d dsrs=%d", len(initBody.Purposes), len(initBody.Records), len(initBody.DSRs))
	}

	// 2. Reject disabling required legal-basis purpose
	reqBlock := httptest.NewRequest(http.MethodPost, "/v1/consent", bytes.NewBufferString(`{"kind":"purpose","purposeId":"corpus_worm_write","granted":false}`))
	reqBlock.Header.Set("X-Tenant-Id", "tenant-gdpr-a")
	recBlock := httptest.NewRecorder()
	handler.ServeHTTP(recBlock, reqBlock)
	if recBlock.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 when disabling required purpose, got %d", recBlock.Code)
	}

	// 3. Disable optional marketing_analytics -> updates purpose and appends Art. 7 revocation record
	reqOptOut := httptest.NewRequest(http.MethodPost, "/v1/consent", bytes.NewBufferString(`{"kind":"purpose","purposeId":"marketing_analytics","granted":false,"jurisdiction":"GDPR_EU"}`))
	reqOptOut.Header.Set("X-Tenant-Id", "tenant-gdpr-a")
	recOptOut := httptest.NewRecorder()
	handler.ServeHTTP(recOptOut, reqOptOut)
	if recOptOut.Code != http.StatusOK {
		t.Fatalf("expected 200 toggling optional purpose, got %d (%s)", recOptOut.Code, recOptOut.Body.String())
	}
	if ledger.ListAuditRecords("tenant-gdpr-a")[0].Granted != false || ledger.ListAuditRecords("tenant-gdpr-a")[0].SubjectID != "marketing_analytics" {
		t.Fatalf("expected newest audit record to be marketing_analytics revocation")
	}

	// 4. Submit & complete DSR, verify tenant isolation
	dsrReq := httptest.NewRequest(http.MethodPost, "/v1/consent", bytes.NewBufferString(`{"kind":"dsr","type":"ERASURE","details":"Erase GIVA historical logs"}`))
	dsrReq.Header.Set("X-Tenant-Id", "tenant-gdpr-a")
	dsrRec := httptest.NewRecorder()
	handler.ServeHTTP(dsrRec, dsrReq)
	if dsrRec.Code != http.StatusOK {
		t.Fatalf("expected 200 creating DSR, got %d (%s)", dsrRec.Code, dsrRec.Body.String())
	}
	var dsrCreated struct {
		DSR DSRRecord `json:"dsr"`
	}
	_ = json.Unmarshal(dsrRec.Body.Bytes(), &dsrCreated)
	if dsrCreated.DSR.Status != "PENDING" || dsrCreated.DSR.ID == "" {
		t.Fatalf("expected PENDING DSR, got %+v", dsrCreated.DSR)
	}

	updReq := httptest.NewRequest(http.MethodPost, "/v1/consent", bytes.NewBufferString(`{"kind":"dsr_status","dsrId":"`+dsrCreated.DSR.ID+`","status":"COMPLETED"}`))
	updReq.Header.Set("X-Tenant-Id", "tenant-gdpr-a")
	updRec := httptest.NewRecorder()
	handler.ServeHTTP(updRec, updReq)
	if updRec.Code != http.StatusOK || len(ledger.ListDSRs("tenant-gdpr-a")) != 1 || ledger.ListDSRs("tenant-gdpr-a")[0].Status != "COMPLETED" {
		t.Fatalf("expected DSR status COMPLETED, got code=%d list=%+v", updRec.Code, ledger.ListDSRs("tenant-gdpr-a"))
	}
	if len(ledger.ListDSRs("tenant-gdpr-b")) != 0 {
		t.Fatalf("expected empty DSRs for tenant-gdpr-b")
	}
}

func TestConsentLedgerPersistenceRoundTrip(t *testing.T) {
	persistPath := filepath.Join(t.TempDir(), "consent-ledger.json")
	tenantID := "tenant-persist-1"

	ledger1 := NewConsentLedgerWithPersistence(persistPath)
	ledger1.RecordConsent(tenantID, entityv1.Surface_SURFACE_GEMINI, entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_RCT_ELIGIBLE, "GDPR_EU")
	if !ledger1.RevokeConsent(tenantID, entityv1.Surface_SURFACE_GEMINI) {
		t.Fatal("expected RevokeConsent to succeed")
	}
	if _, err := ledger1.SetPurposeConsent(tenantID, "marketing_analytics", false, "GDPR_EU"); err != nil {
		t.Fatalf("SetPurposeConsent failed: %v", err)
	}
	dsr, err := ledger1.SubmitDSR(tenantID, "ACCESS", "Export all GIVA consent logs")
	if err != nil {
		t.Fatalf("SubmitDSR failed: %v", err)
	}
	if _, err := ledger1.UpdateDSRStatus(tenantID, dsr.ID, "IN_PROGRESS"); err != nil {
		t.Fatalf("UpdateDSRStatus failed: %v", err)
	}

	ledger2 := NewConsentLedgerWithPersistence(persistPath)
	if !ledger2.HasTenantRecords(tenantID) {
		t.Fatal("expected reloaded ledger to report tenant records present")
	}
	if got := ledger2.GetStatus(tenantID, entityv1.Surface_SURFACE_GEMINI); got != ConsentStatusRevoked {
		t.Fatalf("expected persisted surface status REVOKED, got %s", got)
	}
	var foundOptOut bool
	for _, p := range ledger2.ListPurposes(tenantID) {
		if p.PurposeID == "marketing_analytics" {
			foundOptOut = true
			if p.Enabled {
				t.Fatal("expected persisted marketing_analytics purpose to remain disabled")
			}
		}
	}
	if !foundOptOut {
		t.Fatal("expected marketing_analytics purpose in reloaded ledger")
	}
	records := ledger2.ListAuditRecords(tenantID)
	if len(records) == 0 || records[0].SubjectID != "marketing_analytics" || records[0].Granted {
		t.Fatalf("expected newest persisted audit record to be marketing_analytics revocation, got %+v", records)
	}
	dsrs := ledger2.ListDSRs(tenantID)
	if len(dsrs) != 1 || dsrs[0].ID != dsr.ID || dsrs[0].Status != "IN_PROGRESS" {
		t.Fatalf("expected persisted DSR %s in IN_PROGRESS, got %+v", dsr.ID, dsrs)
	}
}