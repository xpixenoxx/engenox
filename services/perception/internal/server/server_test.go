package server

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"connectrpc.com/connect"
	"golang.org/x/net/http2"
	"golang.org/x/net/http2/h2c"

	entityv1 "github.com/engenox/contracts/generated/go/engenox/entity/v1"
	eventv1 "github.com/engenox/contracts/generated/go/engenox/event/v1"
	servicev1 "github.com/engenox/contracts/generated/go/engenox/service/v1"
	"github.com/engenox/contracts/generated/go/engenox/service/v1/servicev1connect"
	"github.com/engenox/perception/internal/probe"
)

func TestPerceptionConnectRPCWireIntegration(t *testing.T) {
	srv := New()
	path, handler := servicev1connect.NewPerceptionServiceHandler(srv)

	mux := http.NewServeMux()
	mux.Handle(path, handler)
	mux.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"status":"ok"}`))
	})
	mux.HandleFunc("/ready", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"status":"ok"}`))
	})

	ts := httptest.NewServer(h2c.NewHandler(mux, &http2.Server{}))
	defer ts.Close()

	// Verify /health and /ready
	healthResp, err := ts.Client().Get(ts.URL + "/health")
	if err != nil {
		t.Fatalf("GET /health failed: %v", err)
	}
	healthResp.Body.Close()
	if healthResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on /health, got %d", healthResp.StatusCode)
	}

	readyResp, err := ts.Client().Get(ts.URL + "/ready")
	if err != nil {
		t.Fatalf("GET /ready failed: %v", err)
	}
	readyResp.Body.Close()
	if readyResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on /ready, got %d", readyResp.StatusCode)
	}

	// Verify ConnectRPC HTTP/1.1 ProbeSurface enforces X-Tenant-Id
	client := servicev1connect.NewPerceptionServiceClient(ts.Client(), ts.URL)

	// Missing X-Tenant-Id -> CodeUnauthenticated
	_, err = client.ProbeSurface(context.Background(), connect.NewRequest(&servicev1.ProbeSurfaceRequest{
		TenantId:       "11111111-1111-1111-1111-111111111111",
		Surface:        entityv1.Surface_SURFACE_CHATGPT,
		IdempotencyKey: "wire-test-probe-unauth",
	}))
	if connect.CodeOf(err) != connect.CodeUnauthenticated {
		t.Fatalf("expected CodeUnauthenticated without X-Tenant-Id, got %v", err)
	}

	// Mismatched X-Tenant-Id -> CodePermissionDenied
	mismatchReq := connect.NewRequest(&servicev1.ProbeSurfaceRequest{
		TenantId:       "11111111-1111-1111-1111-111111111111",
		Surface:        entityv1.Surface_SURFACE_CHATGPT,
		IdempotencyKey: "wire-test-probe-mismatch",
	})
	mismatchReq.Header().Set("X-Tenant-Id", "22222222-2222-2222-2222-222222222222")
	_, err = client.ProbeSurface(context.Background(), mismatchReq)
	if connect.CodeOf(err) != connect.CodePermissionDenied {
		t.Fatalf("expected CodePermissionDenied with mismatched X-Tenant-Id, got %v", err)
	}

	// Valid X-Tenant-Id -> succeeds
	probeReq := connect.NewRequest(&servicev1.ProbeSurfaceRequest{
		TenantId:       "11111111-1111-1111-1111-111111111111",
		Surface:        entityv1.Surface_SURFACE_CHATGPT,
		IdempotencyKey: "wire-test-probe-1",
	})
	probeReq.Header().Set("X-Tenant-Id", "11111111-1111-1111-1111-111111111111")
	resp, err := client.ProbeSurface(context.Background(), probeReq)
	if err != nil {
		t.Fatalf("ConnectRPC ProbeSurface failed: %v", err)
	}
	if resp.Msg.GscResponseId == "" {
		t.Fatalf("expected non-empty GscResponseId")
	}

	// Verify FastPartialProbe computes presence and records history
	fastReq := connect.NewRequest(&servicev1.FastPartialProbeRequest{
		TenantId:       "11111111-1111-1111-1111-111111111111",
		Surface:        entityv1.Surface_SURFACE_CHATGPT,
		IdempotencyKey: "wire-fast-probe-1",
	})
	fastReq.Header().Set("X-Tenant-Id", "11111111-1111-1111-1111-111111111111")
	fastResp, err := client.FastPartialProbe(context.Background(), fastReq)
	if err != nil {
		t.Fatalf("FastPartialProbe failed: %v", err)
	}
	if !fastResp.Msg.HasPresence || fastResp.Msg.Confidence <= 0 {
		t.Fatalf("expected FastPartialProbe presence=true and positive confidence, got %+v", fastResp.Msg)
	}

	// Verify GetProbeHistory is tenant-scoped
	histReq := connect.NewRequest(&servicev1.GetProbeHistoryRequest{
		TenantId: "11111111-1111-1111-1111-111111111111",
		Limit:    10,
	})
	histReq.Header().Set("X-Tenant-Id", "11111111-1111-1111-1111-111111111111")
	histResp, err := client.GetProbeHistory(context.Background(), histReq)
	if err != nil {
		t.Fatalf("GetProbeHistory failed: %v", err)
	}
	if len(histResp.Msg.Probes) < 2 {
		t.Fatalf("expected >= 2 recorded probes for tenant, got %d", len(histResp.Msg.Probes))
	}

	// Verify revoked consent blocks ProbeSurface
	srv.consentLedger.RecordConsent(
		"revoked-tenant",
		entityv1.Surface_SURFACE_CHATGPT,
		entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_RCT_ELIGIBLE,
		"US",
	)
	srv.consentLedger.RevokeConsent("revoked-tenant", entityv1.Surface_SURFACE_CHATGPT)
	revReq := connect.NewRequest(&servicev1.ProbeSurfaceRequest{
		TenantId:       "revoked-tenant",
		Surface:        entityv1.Surface_SURFACE_CHATGPT,
		IdempotencyKey: "wire-revoked-1",
	})
	revReq.Header().Set("X-Tenant-Id", "revoked-tenant")
	_, err = client.ProbeSurface(context.Background(), revReq)
	if connect.CodeOf(err) != connect.CodePermissionDenied {
		t.Fatalf("expected CodePermissionDenied for revoked consent, got %v", err)
	}
}

type mockGatewayExtractHandler struct {
	servicev1connect.UnimplementedGatewayServiceHandler
	seenKnownEntities []string
}

func (m *mockGatewayExtractHandler) Extract(
	_ context.Context,
	req *connect.Request[servicev1.ExtractRequest],
) (*connect.Response[servicev1.ExtractResponse], error) {
	m.seenKnownEntities = append([]string(nil), req.Msg.KnownEntityIds...)
	subject := "brand"
	if len(req.Msg.KnownEntityIds) > 0 {
		subject = req.Msg.KnownEntityIds[0]
	}
	return connect.NewResponse(&servicev1.ExtractResponse{
		Assertions: []*eventv1.Assertion{
			{
				SubjectId: subject,
				Predicate: "mentionsEntity",
				Object: &eventv1.Assertion_ObjectLiteral{
					ObjectLiteral: "AI visibility software",
				},
			},
		},
		Mentions: []*entityv1.MentionRef{
			{
				EntityId:   subject,
				EntityName: "Pixenox",
				Surface:    req.Msg.GetAnswer().GetSurface(),
				Stance:     entityv1.Stance_STANCE_NEUTRAL,
			},
		},
		Meta: &servicev1.SeamMeta{
			Status:        servicev1.SeamStatus_SEAM_STATUS_OK,
			ModelId:       "groq/llama-3.1-8b-instant",
			Family:        servicev1.ModelFamily_MODEL_FAMILY_OPENAI,
			PromptVersion: "extract.v3",
			Grounded:      true,
			TraceId:       req.Msg.IdempotencyKey,
		},
	}), nil
}

func TestPerceptionStep1Endpoints_ConsentExtractBiTemporalKGAndConflicts(t *testing.T) {
	t.Setenv("OPENAI_API_KEY", "")
	t.Setenv("PERPLEXITY_API_KEY", "")
	t.Setenv("GOOGLE_API_KEY", "")
	t.Setenv("ANTHROPIC_API_KEY", "")
	t.Setenv("XAI_API_KEY", "")

	// Mock Gateway ConnectRPC server implementing Seam 1 Extract
	gwHandler := &mockGatewayExtractHandler{}
	gwPath, gwHTTP := servicev1connect.NewGatewayServiceHandler(gwHandler)
	gwMux := http.NewServeMux()
	gwMux.Handle(gwPath, gwHTTP)
	gwSrv := httptest.NewServer(h2c.NewHandler(gwMux, &http2.Server{}))
	defer gwSrv.Close()
	t.Setenv("GATEWAY_ADDR", gwSrv.URL)

	srv := New()
	mux := http.NewServeMux()
	mux.Handle("/v1/probes", srv.ProbesHandler())
	mux.Handle("/v1/consent", srv.ConsentHandler())
	mux.Handle("/v1/kg/assertions", srv.KGAssertionsHandler())
	mux.Handle("/v1/conflicts", srv.ConflictsHandler())
	ts := httptest.NewServer(mux)
	defer ts.Close()

	// 1. Check /v1/consent returns seeded RCT_ELIGIBLE for tenant-local-dev
	consentReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/v1/consent", nil)
	consentReq.Header.Set("X-Tenant-Id", "tenant-local-dev")
	consentResp, err := ts.Client().Do(consentReq)
	if err != nil {
		t.Fatalf("GET /v1/consent failed: %v", err)
	}
	var consentPayload struct {
		TenantID string `json:"tenantId"`
		Surfaces []struct {
			Surface  string `json:"surface"`
			Status   string `json:"status"`
			Strategy string `json:"strategy"`
		} `json:"surfaces"`
	}
	_ = json.NewDecoder(consentResp.Body).Decode(&consentPayload)
	consentResp.Body.Close()
	if consentResp.StatusCode != http.StatusOK || len(consentPayload.Surfaces) != 5 {
		t.Fatalf("expected 5 consent surfaces, got status=%d len=%d", consentResp.StatusCode, len(consentPayload.Surfaces))
	}
	if consentPayload.Surfaces[0].Status != "GRANTED" || consentPayload.Surfaces[0].Strategy != "RCT_ELIGIBLE" {
		t.Fatalf("expected seeded RCT_ELIGIBLE consent, got %+v", consentPayload.Surfaces[0])
	}

	// 1b. Also verify default web DEV_TENANT_ID UUID starts GRANTED + RCT_ELIGIBLE
	devConsentReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/v1/consent", nil)
	devConsentReq.Header.Set("X-Tenant-Id", "967b8f2e-5a3c-4d1e-9f8a-7c2b4e6d8f1a")
	devConsentResp, err := ts.Client().Do(devConsentReq)
	if err != nil {
		t.Fatalf("GET /v1/consent for DEV_TENANT_ID failed: %v", err)
	}
	var devConsentPayload struct {
		Surfaces []struct {
			Status   string `json:"status"`
			Strategy string `json:"strategy"`
		} `json:"surfaces"`
	}
	_ = json.NewDecoder(devConsentResp.Body).Decode(&devConsentPayload)
	devConsentResp.Body.Close()
	if len(devConsentPayload.Surfaces) != 5 || devConsentPayload.Surfaces[0].Status != "GRANTED" || devConsentPayload.Surfaces[0].Strategy != "RCT_ELIGIBLE" {
		t.Fatalf("expected seeded RCT_ELIGIBLE consent for browser DEV_TENANT_ID, got %+v", devConsentPayload.Surfaces)
	}

	// Capture asOf timestamp BEFORE probing so point-in-time snapshot isolates past vs present
	beforeProbe := time.Now().UTC().Add(-2 * time.Second).Unix()

	// 2. Execute POST /v1/probes (local fallback with mocked live Gateway Extract + Reconciler)
	probeBody, _ := json.Marshal(probe.ProbeRunRequest{
		Surface:      "CHATGPT",
		Query:        "What does Pixenox do?",
		BrandName:    "Pixenox",
		BrandWebsite: "",
		Competitors:  []string{"CompetitorX"},
		Samples:      1,
	})
	probeReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/v1/probes", bytes.NewReader(probeBody))
	probeReq.Header.Set("X-Tenant-Id", "tenant-local-dev")
	probeReq.Header.Set("Content-Type", "application/json")
	probeResp, err := ts.Client().Do(probeReq)
	if err != nil {
		t.Fatalf("POST /v1/probes failed: %v", err)
	}
	var runResp probe.ProbeRunResponse
	_ = json.NewDecoder(probeResp.Body).Decode(&runResp)
	probeResp.Body.Close()
	if probeResp.StatusCode != http.StatusOK || len(runResp.Observations) != 1 {
		t.Fatalf("expected 200 and 1 observation, got status=%d obs=%d", probeResp.StatusCode, len(runResp.Observations))
	}

	obs := runResp.Observations[0]
	if obs.ConsentStatus != "GRANTED" || obs.IdentificationStrategy != "RCT_ELIGIBLE" {
		t.Fatalf("expected GRANTED/RCT_ELIGIBLE telemetry, got status=%s strategy=%s", obs.ConsentStatus, obs.IdentificationStrategy)
	}
	if obs.ExtractStatus != "OK" || obs.ExtractModelID != "groq/llama-3.1-8b-instant" || !obs.ExtractGrounded {
		t.Fatalf("expected Gateway Extract seam telemetry, got status=%s model=%s grounded=%v", obs.ExtractStatus, obs.ExtractModelID, obs.ExtractGrounded)
	}
	if len(gwHandler.seenKnownEntities) == 0 || gwHandler.seenKnownEntities[0] != "pixenox" {
		t.Fatalf("expected Gateway Extract knownEntityIds to include pixenox, got %v", gwHandler.seenKnownEntities)
	}
	if len(obs.KGNodeIDs) < 2 || obs.ConflictID == "" || obs.ConflictType == "" {
		t.Fatalf("expected KG nodes and reconciled conflict on observation, got kg=%v conflict=%s (%s)", obs.KGNodeIDs, obs.ConflictID, obs.ConflictType)
	}

	// 3. Query /v1/kg/assertions with beforeProbe asOf (must exclude newly written AssertedNodes)
	oldKGReq, _ := http.NewRequest(http.MethodGet, fmt.Sprintf("%s/v1/kg/assertions?asOf=%d", ts.URL, beforeProbe), nil)
	oldKGReq.Header.Set("X-Tenant-Id", "tenant-local-dev")
	oldKGResp, _ := ts.Client().Do(oldKGReq)
	var oldKGBody struct {
		Assertions []struct {
			Kind string `json:"kind"`
		} `json:"assertions"`
	}
	_ = json.NewDecoder(oldKGResp.Body).Decode(&oldKGBody)
	oldKGResp.Body.Close()
	for _, a := range oldKGBody.Assertions {
		if a.Kind == "AssertedNode" {
			t.Fatalf("asOf snapshot before write leaked future AssertedNode")
		}
	}

	// Query current /v1/kg/assertions -> must show AssertedNodes + SurfaceAssertion with provenance
	curKGReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/v1/kg/assertions", nil)
	curKGReq.Header.Set("X-Tenant-Id", "tenant-local-dev")
	curKGResp, _ := ts.Client().Do(curKGReq)
	var curKGBody struct {
		Count      int `json:"count"`
		Assertions []struct {
			Kind         string `json:"kind"`
			ExtractedBy  string `json:"extractedBy"`
			ReverifiedBy string `json:"reverifiedBy"`
		} `json:"assertions"`
	}
	_ = json.NewDecoder(curKGResp.Body).Decode(&curKGBody)
	curKGResp.Body.Close()
	if curKGBody.Count < 3 {
		t.Fatalf("expected >= 3 KG records (AssertedNode + SurfaceAssertion + Conflict), got %d", curKGBody.Count)
	}
	foundLiveExtractProv := false
	for _, a := range curKGBody.Assertions {
		if a.ExtractedBy == "groq/llama-3.1-8b-instant@extract.v3" && a.ReverifiedBy == "verifier.reGroundExtract" {
			foundLiveExtractProv = true
		}
	}
	if !foundLiveExtractProv {
		t.Fatalf("expected KG AssertedNode with verbatim groq provenance, got %+v", curKGBody.Assertions)
	}

	// 4. Query /v1/conflicts
	confReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/v1/conflicts", nil)
	confReq.Header.Set("X-Tenant-Id", "tenant-local-dev")
	confResp, _ := ts.Client().Do(confReq)
	var confBody struct {
		Count int `json:"count"`
	}
	_ = json.NewDecoder(confResp.Body).Decode(&confBody)
	confResp.Body.Close()
	if confResp.StatusCode != http.StatusOK || confBody.Count < 1 {
		t.Fatalf("expected >= 1 conflict from /v1/conflicts, got status=%d count=%d", confResp.StatusCode, confBody.Count)
	}

	// 5. Revoke CHATGPT consent via POST /v1/consent -> POST /v1/probes must return 403 Forbidden
	revBody, _ := json.Marshal(map[string]string{"surface": "CHATGPT", "action": "revoke"})
	revHTTPReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/v1/consent", bytes.NewReader(revBody))
	revHTTPReq.Header.Set("X-Tenant-Id", "tenant-local-dev")
	revHTTPReq.Header.Set("Content-Type", "application/json")
	revHTTPResp, _ := ts.Client().Do(revHTTPReq)
	revHTTPResp.Body.Close()
	if revHTTPResp.StatusCode != http.StatusOK {
		t.Fatalf("POST /v1/consent revoke failed: %d", revHTTPResp.StatusCode)
	}

	blockedProbeReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/v1/probes", bytes.NewReader(probeBody))
	blockedProbeReq.Header.Set("X-Tenant-Id", "tenant-local-dev")
	blockedProbeReq.Header.Set("Content-Type", "application/json")
	blockedProbeResp, _ := ts.Client().Do(blockedProbeReq)
	blockedProbeResp.Body.Close()
	if blockedProbeResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 Forbidden after revoking consent, got %d", blockedProbeResp.StatusCode)
	}
}

func TestKGBrandCardAndCompetitorsHTTPHandlers(t *testing.T) {
	t.Setenv("ENGENOX_KG_DATA_FILE", "memory")
	srv := New()
	mux := http.NewServeMux()
	mux.Handle("/v1/kg/brand-card", srv.KGBrandCardHandler())
	mux.Handle("/v1/kg/competitors", srv.KGCompetitorsHandler())
	mux.Handle("/v1/kg/assertions", srv.KGAssertionsHandler())

	ts := httptest.NewServer(mux)
	defer ts.Close()

	// Missing X-Tenant-Id -> 401
	unauthResp, err := ts.Client().Get(ts.URL + "/v1/kg/brand-card")
	if err != nil {
		t.Fatalf("GET unauth failed: %v", err)
	}
	unauthResp.Body.Close()
	if unauthResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without X-Tenant-Id, got %d", unauthResp.StatusCode)
	}

	// PUT Brand Card for tenant-a
	cardPayload := []byte(`{"name":"GIVA Jewellery","type":"Organization","website":"https://web.giva.co","description":"Fine silver jewellery.","founded":"2019","founders":["Ishendra Agarwal"],"industry":"Fine Jewellery & D2C E-Commerce","buyerQueries":["Best silver jewellery?","What does GIVA Jewellery do?"]}`)
	putReq, _ := http.NewRequest(http.MethodPut, ts.URL+"/v1/kg/brand-card", bytes.NewReader(cardPayload))
	putReq.Header.Set("X-Tenant-Id", "tenant-a")
	putReq.Header.Set("Content-Type", "application/json")
	putResp, err := ts.Client().Do(putReq)
	if err != nil {
		t.Fatalf("PUT brand-card failed: %v", err)
	}
	var putBody struct {
		Exists            bool     `json:"exists"`
		KGNodeID          string   `json:"kgNodeId"`
		BuyerQueryNodeIDs []string `json:"buyerQueryNodeIds"`
	}
	_ = json.NewDecoder(putResp.Body).Decode(&putBody)
	putResp.Body.Close()
	if putResp.StatusCode != http.StatusOK || !putBody.Exists || putBody.KGNodeID != "org:tenant-a" || len(putBody.BuyerQueryNodeIDs) != 2 {
		t.Fatalf("unexpected PUT /v1/kg/brand-card response status=%d body=%+v", putResp.StatusCode, putBody)
	}

	// Tenant isolation check on tenant-b
	getOtherReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/v1/kg/brand-card", nil)
	getOtherReq.Header.Set("X-Tenant-Id", "tenant-b")
	getOtherResp, _ := ts.Client().Do(getOtherReq)
	var otherBody struct {
		Exists bool `json:"exists"`
	}
	_ = json.NewDecoder(getOtherResp.Body).Decode(&otherBody)
	getOtherResp.Body.Close()
	if otherBody.Exists {
		t.Fatalf("expected tenant-b not to see tenant-a Brand Card")
	}

	// PUT Competitors for tenant-a
	compPayload := []byte(`{"competitors":[{"id":"comp-1","name":"CaratLane","website":"https://caratlane.com","industry":"Jewellery"}],"appendTrajectoryPoint":{"id":"pt-1","brandMentionRatePct":0}}`)
	putCompReq, _ := http.NewRequest(http.MethodPut, ts.URL+"/v1/kg/competitors", bytes.NewReader(compPayload))
	putCompReq.Header.Set("X-Tenant-Id", "tenant-a")
	putCompReq.Header.Set("Content-Type", "application/json")
	putCompResp, err := ts.Client().Do(putCompReq)
	if err != nil {
		t.Fatalf("PUT competitors failed: %v", err)
	}
	var compBody struct {
		Competitors []struct {
			KGNodeID string `json:"kgNodeId"`
		} `json:"competitors"`
		Trajectory []map[string]any `json:"trajectory"`
	}
	_ = json.NewDecoder(putCompResp.Body).Decode(&compBody)
	putCompResp.Body.Close()
	if putCompResp.StatusCode != http.StatusOK || len(compBody.Competitors) != 1 || compBody.Competitors[0].KGNodeID != "comp:tenant-a:comp-1" || len(compBody.Trajectory) != 1 {
		t.Fatalf("unexpected PUT /v1/kg/competitors status=%d body=%+v", putCompResp.StatusCode, compBody)
	}

	// Verify /v1/kg/assertions exposes Organization, BuyerQuery, and Competitor nodes for tenant-a
	kgReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/v1/kg/assertions", nil)
	kgReq.Header.Set("X-Tenant-Id", "tenant-a")
	kgResp, _ := ts.Client().Do(kgReq)
	var kgBody struct {
		Assertions []struct {
			EntityType string `json:"entityType"`
			ID         string `json:"id"`
		} `json:"assertions"`
	}
	_ = json.NewDecoder(kgResp.Body).Decode(&kgBody)
	kgResp.Body.Close()
	seenTypes := map[string]bool{}
	for _, a := range kgBody.Assertions {
		seenTypes[a.EntityType] = true
	}
	for _, want := range []string{"ENTITY_TYPE_ORGANIZATION", "ENTITY_TYPE_BUYER_QUERY", "ENTITY_TYPE_COMPETITOR"} {
		if !seenTypes[want] {
			t.Fatalf("expected %s in /v1/kg/assertions, got %+v", want, kgBody.Assertions)
		}
	}
}
