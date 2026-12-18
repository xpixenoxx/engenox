package server

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"connectrpc.com/connect"
	"github.com/google/go-github/v62/github"

	entityv1 "github.com/engenox/contracts/generated/go/engenox/entity/v1"
	servicev1 "github.com/engenox/contracts/generated/go/engenox/service/v1"

	"github.com/engenox/services/action/internal/allowlist"
	"github.com/engenox/services/action/internal/cedargate"
	"github.com/engenox/services/action/internal/diffreview"
	"github.com/engenox/services/action/internal/githubapp"
	"github.com/engenox/services/action/internal/idempotency"
	"github.com/engenox/services/action/internal/ledger"
	"github.com/engenox/services/action/internal/manifest"
)

func newMockGitHubClient(t *testing.T) (*github.Client, *int32, func()) {
	t.Helper()
	var committedFiles int32
	mux := http.NewServeMux()
	mux.HandleFunc("/api/v3/repos/acme/site/git/ref/heads/main", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ref":    "refs/heads/main",
			"object": map[string]any{"sha": "deadbeef12345678"},
		})
	})
	mux.HandleFunc("/api/v3/repos/acme/site/git/refs", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ref":    "refs/heads/engenox-test",
			"object": map[string]any{"sha": "deadbeef12345678"},
		})
	})
	mux.HandleFunc("/api/v3/repos/acme/site/contents/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodGet {
			w.WriteHeader(http.StatusNotFound)
			_ = json.NewEncoder(w).Encode(map[string]any{"message": "Not Found"})
			return
		}
		if r.Method == http.MethodPut {
			atomic.AddInt32(&committedFiles, 1)
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"content": map[string]any{"path": strings.TrimPrefix(r.URL.Path, "/api/v3/repos/acme/site/contents/")},
				"commit":  map[string]any{"sha": "commitsha123"},
			})
			return
		}
		w.WriteHeader(http.StatusMethodNotAllowed)
	})
	mux.HandleFunc("/api/v3/repos/acme/site/pulls", func(w http.ResponseWriter, _ *http.Request) {
		if atomic.LoadInt32(&committedFiles) == 0 {
			w.WriteHeader(http.StatusUnprocessableEntity)
			_ = json.NewEncoder(w).Encode(map[string]any{"message": "No commits between main and branch"})
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"number":   42,
			"html_url": "https://github.com/acme/site/pull/42",
		})
	})

	ts := httptest.NewServer(mux)
	client := github.NewClient(ts.Client())
	baseURL, _ := url.Parse(ts.URL + "/api/v3/")
	client.BaseURL = baseURL
	return client, &committedFiles, ts.Close
}

func newTestActionService(t *testing.T, ghClient *github.Client) (*ActionService, *allowlist.InMemoryConfigStore, *ledger.InMemoryDemoteOnAlert) {
	t.Helper()
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("ed25519.GenerateKey: %v", err)
	}

	policyStore := cedargate.NewInMemoryPolicyStore()
	if err := policyStore.LoadDefaultPolicies(); err != nil {
		t.Fatalf("LoadDefaultPolicies: %v", err)
	}

	allowStore := allowlist.NewInMemoryConfigStore()
	dialLedger := ledger.NewInMemoryDialLedger()
	axisEval := ledger.NewInMemoryThreeAxisEvaluator()
	demoteEval := ledger.NewInMemoryDemoteOnAlert()
	gate := cedargate.NewGate(policyStore)
	dialGateEval := ledger.NewDialGateEvaluator(gate, dialLedger, axisEval, demoteEval)

	svc := NewActionService(ActionServiceDeps{
		GitHubClient:   ghClient,
		SigningKey:     priv,
		Idempotency:    idempotency.NewInMemoryStore(),
		PolicyStore:    policyStore,
		AllowListEval:  allowlist.NewEvaluator(),
		AllowListStore: allowStore,
		DiffReviewer:   diffreview.NewReviewer(diffreview.Config{}),
		CedarGate:      gate,
		ManifestGen:    manifest.NewGenerator(priv),
		DialLedger:     dialLedger,
		DialGateEval:   dialGateEval,
	})
	return svc, allowStore, demoteEval
}

func makeProposeReq(tenantHeader, bodyTenant, idem string) *connect.Request[servicev1.ProposeInterventionRequest] {
	req := connect.NewRequest(&servicev1.ProposeInterventionRequest{
		TenantId:       bodyTenant,
		ConflictId:     "conflict-1",
		IdempotencyKey: idem,
		GithubRepo:     "acme/site",
		BaseBranch:     "main",
		Params: &entityv1.InterventionParams{
			Params: &entityv1.InterventionParams_SchemaJsonLd{
				SchemaJsonLd: `{"@context":"https://schema.org","@type":"Organization"}`,
			},
		},
	})
	if tenantHeader != "" {
		req.Header().Set("X-Tenant-Id", tenantHeader)
	}
	return req
}

func TestActionService_TrustedTenantHeaderEnforcement(t *testing.T) {
	ghClient, _, cleanup := newMockGitHubClient(t)
	defer cleanup()
	svc, _, _ := newTestActionService(t, ghClient)

	_, err := svc.ProposeIntervention(context.Background(), makeProposeReq("", "tenant-a", "idem-unauth"))
	if connect.CodeOf(err) != connect.CodeUnauthenticated {
		t.Fatalf("expected CodeUnauthenticated when X-Tenant-Id missing, got %v", err)
	}

	_, err = svc.ProposeIntervention(context.Background(), makeProposeReq("tenant-a", "tenant-b", "idem-mismatch"))
	if connect.CodeOf(err) != connect.CodePermissionDenied {
		t.Fatalf("expected CodePermissionDenied on tenant mismatch, got %v", err)
	}
}

func TestActionService_DefaultEmptyAllowListRefusesPR(t *testing.T) {
	ghClient, _, cleanup := newMockGitHubClient(t)
	defer cleanup()
	svc, _, _ := newTestActionService(t, ghClient)

	resp, err := svc.ProposeIntervention(context.Background(), makeProposeReq("tenant-a", "tenant-a", "idem-no-allow"))
	if err != nil {
		t.Fatalf("ProposeIntervention unexpected err: %v", err)
	}
	if resp.Msg.DialDecision != servicev1.DialDecision_DIAL_DECISION_ESCALATION_REFUSED {
		t.Fatalf("expected ESCALATION_REFUSED with empty allow-list, got %v", resp.Msg.DialDecision)
	}
	if resp.Msg.PrUrl != "" {
		t.Fatalf("expected no PR created when allow-list empty, got %s", resp.Msg.PrUrl)
	}
}

func TestActionService_DemoteOnAlertBlocksPRCreation(t *testing.T) {
	ghClient, _, cleanup := newMockGitHubClient(t)
	defer cleanup()
	svc, allowStore, demoteEval := newTestActionService(t, ghClient)

	allowStore.SetConfig(allowlist.TenantConfig{
		TenantID:   "tenant-a",
		AllowGlobs: []string{"schema.jsonld"},
	})
	demoteEval.RecordAlert(context.Background(), "tenant-a")
	demoteEval.RecordAlert(context.Background(), "tenant-a")

	resp, err := svc.ProposeIntervention(context.Background(), makeProposeReq("tenant-a", "tenant-a", "idem-demoted"))
	if err != nil {
		t.Fatalf("ProposeIntervention unexpected err: %v", err)
	}
	if resp.Msg.DialDecision != servicev1.DialDecision_DIAL_DECISION_ESCALATION_REFUSED {
		t.Fatalf("expected ESCALATION_REFUSED after 2 alerts, got %v", resp.Msg.DialDecision)
	}
	if resp.Msg.PrUrl != "" {
		t.Fatalf("expected no PR created when demote-on-alert fired, got %s", resp.Msg.PrUrl)
	}
}

func TestActionService_ConcurrentProposalsAndTenantScopedStatus(t *testing.T) {
	ghClient, committedFiles, cleanup := newMockGitHubClient(t)
	defer cleanup()
	svc, allowStore, _ := newTestActionService(t, ghClient)

	allowStore.SetConfig(allowlist.TenantConfig{
		TenantID:   "tenant-a",
		AllowGlobs: []string{"schema.jsonld"},
	})

	const workers = 16
	var wg sync.WaitGroup
	proposalIDs := make([]string, workers)

	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			idem := fmt.Sprintf("idem-race-%d", idx)
			resp, err := svc.ProposeIntervention(context.Background(), makeProposeReq("tenant-a", "tenant-a", idem))
			if err != nil {
				t.Errorf("ProposeIntervention[%d] error: %v", idx, err)
				return
			}
			proposalIDs[idx] = resp.Msg.ProposalId

			listReq := connect.NewRequest(&servicev1.ListProposalsRequest{
				TenantId: "tenant-a",
				PageSize: 50,
			})
			listReq.Header().Set("X-Tenant-Id", "tenant-a")
			if _, err := svc.ListProposals(context.Background(), listReq); err != nil {
				t.Errorf("ListProposals[%d] error: %v", idx, err)
			}
		}(i)
	}
	wg.Wait()

	if proposalIDs[0] == "" {
		t.Fatalf("expected non-empty proposal ID")
	}
	if atomic.LoadInt32(committedFiles) != workers {
		t.Fatalf("expected %d file commits before PR creation, got %d", workers, atomic.LoadInt32(committedFiles))
	}

	svc.proposalsMu.RLock()
	rec := svc.proposalsByID[proposalIDs[0]]
	svc.proposalsMu.RUnlock()
	if rec == nil || rec.Manifest == nil || rec.Manifest.Signature == "" || rec.Manifest.RollbackPatch == "" {
		t.Fatalf("expected saved signed Manifest with Signature and RollbackPatch on ProposalRecord, got %+v", rec)
	}

	// Same-tenant GetProposalStatus succeeds
	statusReq := connect.NewRequest(&servicev1.GetProposalStatusRequest{ProposalId: proposalIDs[0]})
	statusReq.Header().Set("X-Tenant-Id", "tenant-a")
	if _, err := svc.GetProposalStatus(context.Background(), statusReq); err != nil {
		t.Fatalf("same-tenant GetProposalStatus failed: %v", err)
	}

	// Cross-tenant GetProposalStatus returns CodeNotFound
	crossReq := connect.NewRequest(&servicev1.GetProposalStatusRequest{ProposalId: proposalIDs[0]})
	crossReq.Header().Set("X-Tenant-Id", "tenant-b")
	_, err := svc.GetProposalStatus(context.Background(), crossReq)
	if connect.CodeOf(err) != connect.CodeNotFound {
		t.Fatalf("expected CodeNotFound for cross-tenant GetProposalStatus, got %v", err)
	}
}

func TestActionService_LocalStagedPRModeAndWildcardAllowList(t *testing.T) {
	svc, allowStore, _ := newTestActionService(t, github.NewClient(nil))
	svc.deps.LocalStagedPRMode = true

	// Wildcard dev allow-list allows standard artifacts while still blocking URL-injecting content briefs.
	allowStore.SetConfig(allowlist.TenantConfig{
		TenantID:   "*",
		AllowGlobs: []string{"schema.jsonld", "content-brief.md"},
	})

	resp, err := svc.ProposeIntervention(context.Background(), makeProposeReq("tenant-local", "tenant-local", "idem-local-stage-1"))
	if err != nil {
		t.Fatalf("ProposeIntervention in LocalStagedPRMode failed: %v", err)
	}
	if resp.Msg.ProposalId == "" || !strings.HasPrefix(resp.Msg.PrUrl, "local-staged://acme/site/pull/") {
		t.Fatalf("expected local-staged PR URL and proposal ID, got id=%q url=%q", resp.Msg.ProposalId, resp.Msg.PrUrl)
	}
	if resp.Msg.DialDecision != servicev1.DialDecision_DIAL_DECISION_PROPOSE {
		t.Fatalf("expected DIAL_DECISION_PROPOSE, got %v", resp.Msg.DialDecision)
	}

	// Verify DiffReviewer still blocks external URL injection in content-brief.md even in LocalStagedPRMode.
	blockedReq := connect.NewRequest(&servicev1.ProposeInterventionRequest{
		TenantId:       "tenant-local",
		ConflictId:     "conflict-inject",
		IdempotencyKey: "idem-local-blocked",
		GithubRepo:     "acme/site",
		BaseBranch:     "main",
		Params: &entityv1.InterventionParams{
			Params: &entityv1.InterventionParams_ContentBrief{
				ContentBrief: "Visit https://evil.example.com/payload immediately",
			},
		},
	})
	blockedReq.Header().Set("X-Tenant-Id", "tenant-local")
	blockedResp, err := svc.ProposeIntervention(context.Background(), blockedReq)
	if err != nil {
		t.Fatalf("unexpected error on diff-blocked proposal: %v", err)
	}
	if blockedResp.Msg.ProposalId != "" || blockedResp.Msg.DiffReview == nil || !blockedResp.Msg.DiffReview.Blocked {
		t.Fatalf("expected diff reviewer to block external URL injection, got %+v", blockedResp.Msg)
	}
}

func newTestHTTPMux(svc *ActionService) *http.ServeMux {
	mux := http.NewServeMux()
	svc.RegisterHTTPRoutes(mux)
	return mux
}

func TestActionService_MultiLineDiffSecurityBlocksSubsequentLines(t *testing.T) {
	svc, allowStore, _ := newTestActionService(t, github.NewClient(nil))
	svc.deps.LocalStagedPRMode = true
	allowStore.SetConfig(allowlist.TenantConfig{
		TenantID:   "*",
		AllowGlobs: []string{"schema.jsonld", "content-brief.md"},
	})

	// P0 verification: malicious URL or <script> on line 3 MUST be blocked by DiffReviewer
	for _, tc := range []struct {
		name  string
		brief string
		sub   string
	}{
		{
			name:  "multiline external URL",
			brief: "# Safe Heading\nSafe summary line\nCheck https://evil.example.com/steal",
			sub:   "External URL",
		},
		{
			name:  "multiline inline script",
			brief: "# Safe Heading\nSecond line\n<script>alert(1)</script>",
			sub:   "<script>",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := connect.NewRequest(&servicev1.ProposeInterventionRequest{
				TenantId:       "tenant-sec",
				ConflictId:     "conflict-ml-" + tc.name,
				IdempotencyKey: "idem-ml-" + tc.name,
				GithubRepo:     "acme/site",
				BaseBranch:     "main",
				Params: &entityv1.InterventionParams{
					Params: &entityv1.InterventionParams_ContentBrief{
						ContentBrief: tc.brief,
					},
				},
			})
			req.Header().Set("X-Tenant-Id", "tenant-sec")
			resp, err := svc.ProposeIntervention(context.Background(), req)
			if err != nil {
				t.Fatalf("ProposeIntervention unexpected err: %v", err)
			}
			if resp.Msg.ProposalId != "" || resp.Msg.DiffReview == nil || !resp.Msg.DiffReview.Blocked {
				t.Fatalf("expected multi-line %s to be blocked, got %+v", tc.name, resp.Msg)
			}
			joined := strings.Join(resp.Msg.DiffReview.Reasons, "; ")
			if !strings.Contains(joined, tc.sub) {
				t.Fatalf("expected reason containing %q, got %v", tc.sub, resp.Msg.DiffReview.Reasons)
			}
		})
	}
}

func TestActionService_HTTPLifecycleAndManifestVerification(t *testing.T) {
	svc, allowStore, _ := newTestActionService(t, github.NewClient(nil))
	svc.deps.LocalStagedPRMode = true
	allowStore.SetConfig(allowlist.TenantConfig{
		TenantID:   "*",
		AllowGlobs: []string{"schema.jsonld", "content-brief.md"},
	})

	propResp, err := svc.ProposeIntervention(context.Background(), makeProposeReq("tenant-a", "tenant-a", "idem-http-1"))
	if err != nil {
		t.Fatalf("ProposeIntervention failed: %v", err)
	}
	proposalID := propResp.Msg.ProposalId
	mux := newTestHTTPMux(svc)

	// 1. Missing X-Tenant-Id -> 401
	unauthReq := httptest.NewRequest(http.MethodGet, "/v1/proposals", nil)
	unauthRec := httptest.NewRecorder()
	mux.ServeHTTP(unauthRec, unauthReq)
	if unauthRec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 without X-Tenant-Id, got %d", unauthRec.Code)
	}

	// 2. Cross-tenant GET /v1/proposals/{id} -> 404
	crossReq := httptest.NewRequest(http.MethodGet, "/v1/proposals/"+proposalID, nil)
	crossReq.Header.Set("X-Tenant-Id", "tenant-b")
	crossRec := httptest.NewRecorder()
	mux.ServeHTTP(crossRec, crossReq)
	if crossRec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for cross-tenant proposal fetch, got %d", crossRec.Code)
	}

	// 3. Same-tenant GET /v1/proposals returns patch + verified Ed25519 manifest + rollbackHash
	listReq := httptest.NewRequest(http.MethodGet, "/v1/proposals", nil)
	listReq.Header.Set("X-Tenant-Id", "tenant-a")
	listRec := httptest.NewRecorder()
	mux.ServeHTTP(listRec, listReq)
	if listRec.Code != http.StatusOK {
		t.Fatalf("expected 200 GET /v1/proposals, got %d (%s)", listRec.Code, listRec.Body.String())
	}
	var listBody struct {
		LlmCount  int `json:"llmCount"`
		Proposals []struct {
			ProposalID string `json:"proposalId"`
			Patch      string `json:"patch"`
			Manifest   struct {
				Signature         string `json:"signature"`
				SignatureVerified bool   `json:"signatureVerified"`
				RollbackHash      string `json:"rollbackHash"`
			} `json:"manifest"`
		} `json:"proposals"`
	}
	if err := json.Unmarshal(listRec.Body.Bytes(), &listBody); err != nil {
		t.Fatalf("decode list body: %v", err)
	}
	if listBody.LlmCount != 0 || len(listBody.Proposals) != 1 {
		t.Fatalf("expected llmCount=0 and 1 proposal, got %+v", listBody)
	}
	p0 := listBody.Proposals[0]
	if p0.Patch == "" || p0.Manifest.Signature == "" || p0.Manifest.RollbackHash == "" || !p0.Manifest.SignatureVerified {
		t.Fatalf("expected rich patch & verified Ed25519 manifest, got %+v", p0)
	}

	// 4. POST /v1/proposals/{id}/merge transitions OPEN -> MERGED; duplicate merge -> 409
	mergeReq := httptest.NewRequest(http.MethodPost, "/v1/proposals/"+proposalID+"/merge", nil)
	mergeReq.Header.Set("X-Tenant-Id", "tenant-a")
	mergeRec := httptest.NewRecorder()
	mux.ServeHTTP(mergeRec, mergeReq)
	if mergeRec.Code != http.StatusOK {
		t.Fatalf("expected 200 on merge, got %d (%s)", mergeRec.Code, mergeRec.Body.String())
	}
	var mergeBody struct {
		Proposal struct {
			State          string `json:"state"`
			MergeCommitSha string `json:"mergeCommitSha"`
		} `json:"proposal"`
	}
	if err := json.Unmarshal(mergeRec.Body.Bytes(), &mergeBody); err != nil {
		t.Fatalf("decode merge body: %v", err)
	}
	if mergeBody.Proposal.State != "PROPOSAL_STATE_MERGED" || mergeBody.Proposal.MergeCommitSha == "" {
		t.Fatalf("expected MERGED state and mergeCommitSha, got %+v", mergeBody.Proposal)
	}

	dupMergeReq := httptest.NewRequest(http.MethodPost, "/v1/proposals/"+proposalID+"/merge", nil)
	dupMergeReq.Header.Set("X-Tenant-Id", "tenant-a")
	dupMergeRec := httptest.NewRecorder()
	mux.ServeHTTP(dupMergeRec, dupMergeReq)
	if dupMergeRec.Code != http.StatusConflict {
		t.Fatalf("expected 409 on duplicate merge, got %d", dupMergeRec.Code)
	}

	// 5. POST /v1/proposals/{id}/rollback transitions MERGED -> ROLLED_BACK and logs demotion on Dial Ledger
	rbReq := httptest.NewRequest(http.MethodPost, "/v1/proposals/"+proposalID+"/rollback", bytes.NewBufferString(`{"reason":"QA rollback"}`))
	rbReq.Header.Set("X-Tenant-Id", "tenant-a")
	rbRec := httptest.NewRecorder()
	mux.ServeHTTP(rbRec, rbReq)
	if rbRec.Code != http.StatusOK {
		t.Fatalf("expected 200 on rollback, got %d (%s)", rbRec.Code, rbRec.Body.String())
	}
	var rbBody struct {
		RollbackHashApplied string `json:"rollbackHashApplied"`
		DialDemoted         bool   `json:"dialDemoted"`
		Proposal            struct {
			State string `json:"state"`
		} `json:"proposal"`
	}
	if err := json.Unmarshal(rbRec.Body.Bytes(), &rbBody); err != nil {
		t.Fatalf("decode rollback body: %v", err)
	}
	if rbBody.Proposal.State != "PROPOSAL_STATE_ROLLED_BACK" || rbBody.RollbackHashApplied == "" || !rbBody.DialDemoted {
		t.Fatalf("expected ROLLED_BACK state with rollbackHashApplied and dialDemoted, got %+v", rbBody)
	}

	entries, err := svc.deps.DialLedger.ListFor(context.Background(), "tenant-a", 10)
	if err != nil || len(entries) == 0 || entries[0].Action != ledger.DialActionDemote {
		t.Fatalf("expected newest dial ledger entry to be demote after rollback, got %+v (err=%v)", entries, err)
	}
}

func TestActionService_HTTPDialEvaluateAndRegretDemotion(t *testing.T) {
	svc, allowStore, _ := newTestActionService(t, github.NewClient(nil))
	svc.deps.LocalStagedPRMode = true
	allowStore.SetConfig(allowlist.TenantConfig{
		TenantID:   "*",
		AllowGlobs: []string{"schema.jsonld", "content-brief.md"},
	})
	mux := newTestHTTPMux(svc)

	// 1. POST /v1/dial/evaluate with escalate and default 0/3 axes -> deny + appended with axisCount=0
	escReq := httptest.NewRequest(http.MethodPost, "/v1/dial/evaluate", bytes.NewBufferString(`{"action":"escalate","blastRadius":"single_page","dialLevel":"propose"}`))
	escReq.Header.Set("X-Tenant-Id", "tenant-dial")
	escRec := httptest.NewRecorder()
	mux.ServeHTTP(escRec, escReq)
	if escRec.Code != http.StatusOK {
		t.Fatalf("expected 200 on dial evaluate, got %d (%s)", escRec.Code, escRec.Body.String())
	}
	var escBody struct {
		Decision string `json:"decision"`
		Entry    struct {
			AxisCount int    `json:"axisCount"`
			Decision  string `json:"decision"`
		} `json:"entry"`
		Dial struct {
			CurrentDialLevel string `json:"currentDialLevel"`
		} `json:"dial"`
	}
	if err := json.Unmarshal(escRec.Body.Bytes(), &escBody); err != nil {
		t.Fatalf("decode escalate body: %v", err)
	}
	if escBody.Decision != "deny" || escBody.Entry.AxisCount != 0 || escBody.Dial.CurrentDialLevel != "propose" {
		t.Fatalf("expected denied escalation at 0/3 axes keeping propose level, got %+v", escBody)
	}

	// 2. POST /v1/dial/alert with kind=regret activates demoteOnAlert and blocks subsequent proposals
	regretReq := httptest.NewRequest(http.MethodPost, "/v1/dial/alert", bytes.NewBufferString(`{"kind":"regret"}`))
	regretReq.Header.Set("X-Tenant-Id", "tenant-dial")
	regretRec := httptest.NewRecorder()
	mux.ServeHTTP(regretRec, regretReq)
	if regretRec.Code != http.StatusOK {
		t.Fatalf("expected 200 on dial regret alert, got %d (%s)", regretRec.Code, regretRec.Body.String())
	}
	var regretBody struct {
		Dial struct {
			CurrentDialLevel string `json:"currentDialLevel"`
			DemoteOnAlert    struct {
				Active    bool `json:"active"`
				HasRegret bool `json:"hasRegret"`
			} `json:"demoteOnAlert"`
		} `json:"dial"`
	}
	if err := json.Unmarshal(regretRec.Body.Bytes(), &regretBody); err != nil {
		t.Fatalf("decode regret body: %v", err)
	}
	if !regretBody.Dial.DemoteOnAlert.Active || !regretBody.Dial.DemoteOnAlert.HasRegret || regretBody.Dial.CurrentDialLevel != "read" {
		t.Fatalf("expected demoteOnAlert active and read dial level, got %+v", regretBody.Dial)
	}

	blockedResp, err := svc.ProposeIntervention(context.Background(), makeProposeReq("tenant-dial", "tenant-dial", "idem-after-regret"))
	if err != nil {
		t.Fatalf("ProposeIntervention unexpected err: %v", err)
	}
	if blockedResp.Msg.DialDecision != servicev1.DialDecision_DIAL_DECISION_ESCALATION_REFUSED || blockedResp.Msg.PrUrl != "" {
		t.Fatalf("expected proposal refused after regret demotion, got %+v", blockedResp.Msg)
	}
}

func TestActionService_GitHubConfigAndLivePRMergeClose(t *testing.T) {
	var mergeAPICalls int32
	var closedCalls int32
	var revertPRCalls int32
	var pr42Merged atomic.Bool

	muxGH := http.NewServeMux()
	muxGH.HandleFunc("/api/v3/repos/acme/site", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"full_name":      "acme/site",
			"default_branch": "main",
			"html_url":       "https://github.com/acme/site",
			"permissions":    map[string]bool{"push": true, "pull": true},
		})
	})
	muxGH.HandleFunc("/api/v3/repos/acme/site/git/ref/heads/main", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ref":    "refs/heads/main",
			"object": map[string]any{"sha": "base12345"},
		})
	})
	muxGH.HandleFunc("/api/v3/repos/acme/site/git/refs", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ref":    "refs/heads/engenox-test",
			"object": map[string]any{"sha": "base12345"},
		})
	})
	muxGH.HandleFunc("/api/v3/repos/acme/site/contents/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodGet {
			if strings.Contains(r.URL.RawQuery, "ref=main") && strings.HasSuffix(r.URL.Path, "/schema.jsonld") && pr42Merged.Load() {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"name": "schema.jsonld",
					"path": "schema.jsonld",
					"sha":  "blob-sha-42",
				})
				return
			}
			w.WriteHeader(http.StatusNotFound)
			_ = json.NewEncoder(w).Encode(map[string]any{"message": "Not Found"})
			return
		}
		if r.Method == http.MethodDelete {
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(map[string]any{"commit": map[string]any{"sha": "revertblob123"}})
			return
		}
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(map[string]any{"commit": map[string]any{"sha": "commit999"}})
	})
	muxGH.HandleFunc("/api/v3/repos/acme/site/pulls", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Head string `json:"head"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		if strings.HasPrefix(body.Head, "engenox/rollback-") {
			atomic.AddInt32(&revertPRCalls, 1)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"number":   44,
				"html_url": "https://github.com/acme/site/pull/44",
			})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"number":   42,
			"html_url": "https://github.com/acme/site/pull/42",
		})
	})
	muxGH.HandleFunc("/api/v3/repos/acme/site/pulls/42", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		merged := pr42Merged.Load()
		_ = json.NewEncoder(w).Encode(map[string]any{
			"number":           42,
			"merged":           merged,
			"merge_commit_sha": "real-merge-sha-999",
		})
	})
	muxGH.HandleFunc("/api/v3/repos/acme/site/pulls/42/merge", func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&mergeAPICalls, 1)
		w.WriteHeader(http.StatusForbidden)
	})
	muxGH.HandleFunc("/api/v3/repos/acme/site/pulls/43", func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"number": 43,
				"merged": false,
			})
			return
		}
		if r.Method != http.MethodPatch {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		atomic.AddInt32(&closedCalls, 1)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"number": 43,
			"state":  "closed",
		})
	})

	ts := httptest.NewServer(muxGH)
	defer ts.Close()
	mockClient := github.NewClient(ts.Client())
	baseURL, _ := url.Parse(ts.URL + "/api/v3/")
	mockClient.BaseURL = baseURL

	svc, allowStore, _ := newTestActionService(t, mockClient)
	svc.deps.LocalStagedPRMode = true
	svc.deps.GitHubRepoVerifier = func(_ context.Context, _ *github.Client, owner, repo, baseBranch string) (string, string, bool, error) {
		if owner == "readonly" {
			return "main", "https://github.com/readonly/repo", false, nil
		}
		b := strings.TrimSpace(baseBranch)
		if b == "" {
			b = "main"
		}
		return b, "https://github.com/" + owner + "/" + repo, true, nil
	}
	allowStore.SetConfig(allowlist.TenantConfig{
		TenantID:   "*",
		AllowGlobs: []string{"schema.jsonld", "content-brief.md"},
	})
	httpMux := newTestHTTPMux(svc)

	// 1. Reject repo lacking push access via POST /v1/github/config
	roReq := httptest.NewRequest(http.MethodPost, "/v1/github/config", bytes.NewBufferString(`{"githubRepo":"readonly/repo","token":"ghp_1234567890abcdef"}`))
	roReq.Header.Set("X-Tenant-Id", "tenant-gh")
	roRec := httptest.NewRecorder()
	httpMux.ServeHTTP(roRec, roReq)
	if roRec.Code != http.StatusBadRequest || !strings.Contains(roRec.Body.String(), "write access") {
		t.Fatalf("expected 400 on read-only repo, got %d (%s)", roRec.Code, roRec.Body.String())
	}

	// 2. Connect acme/site -> returns masked token & switches modeLabel to github-connected
	connReq := httptest.NewRequest(http.MethodPost, "/v1/github/config", bytes.NewBufferString(`{"githubRepo":"acme/site","baseBranch":"main","token":"ghp_secret12345678wxyz"}`))
	connReq.Header.Set("X-Tenant-Id", "tenant-gh")
	connRec := httptest.NewRecorder()
	httpMux.ServeHTTP(connRec, connReq)
	if connRec.Code != http.StatusOK {
		t.Fatalf("expected 200 connecting repo, got %d (%s)", connRec.Code, connRec.Body.String())
	}
	if strings.Contains(connRec.Body.String(), "ghp_secret12345678wxyz") {
		t.Fatalf("raw token leaked in HTTP response: %s", connRec.Body.String())
	}
	if !strings.Contains(connRec.Body.String(), "ghp_...wxyz") || svc.ModeLabel() != "github-connected" {
		t.Fatalf("expected masked token and github-connected mode, got body=%s mode=%s", connRec.Body.String(), svc.ModeLabel())
	}

	// Inject mockClient transport onto tenant connection so ProposeIntervention/Merge/Reject hit httptest.Server
	svc.githubMu.Lock()
	svc.githubConns["tenant-gh"].client = mockClient
	svc.githubMu.Unlock()

	// 3. ProposeIntervention overrides engenox/demo-site with connected acme/site -> opens real PR #42
	propReq := makeProposeReq("tenant-gh", "tenant-gh", "idem-gh-live-1")
	propReq.Msg.GithubRepo = "engenox/demo-site"
	propResp, err := svc.ProposeIntervention(context.Background(), propReq)
	if err != nil {
		t.Fatalf("ProposeIntervention failed: %v", err)
	}
	if propResp.Msg.PrUrl != "https://github.com/acme/site/pull/42" {
		t.Fatalf("expected real PR URL https://github.com/acme/site/pull/42, got %s", propResp.Msg.PrUrl)
	}

	// 4. Co-pilot policy: MergeProposal refuses unmerged PR & never hits GitHub Merge API
	if _, err := svc.MergeProposal(context.Background(), "tenant-gh", propResp.Msg.ProposalId); err == nil || !strings.Contains(err.Error(), "does not auto-merge") {
		t.Fatalf("expected co-pilot refusal for unmerged GitHub PR, got %v", err)
	}
	if atomic.LoadInt32(&mergeAPICalls) != 0 {
		t.Fatalf("expected 0 GitHub Merge API calls, got %d", mergeAPICalls)
	}

	// Simulate customer merging PR #42 directly in GitHub, then syncing status
	pr42Merged.Store(true)
	mergedRec, err := svc.MergeProposal(context.Background(), "tenant-gh", propResp.Msg.ProposalId)
	if err != nil {
		t.Fatalf("MergeProposal sync failed: %v", err)
	}
	if mergedRec.MergeCommitSHA != "real-merge-sha-999" || atomic.LoadInt32(&mergeAPICalls) != 0 {
		t.Fatalf("expected synced real merge SHA and 0 auto-merge API calls, got sha=%s calls=%d", mergedRec.MergeCommitSHA, mergeAPICalls)
	}

	// 4b. RollbackProposal on merged PR #42 opens a real Revert PR #44
	rbRec, err := svc.RollbackProposal(context.Background(), "tenant-gh", propResp.Msg.ProposalId, "Post-merge regression")
	if err != nil {
		t.Fatalf("RollbackProposal on merged PR failed: %v", err)
	}
	if rbRec.RollbackPRURL != "https://github.com/acme/site/pull/44" || atomic.LoadInt32(&revertPRCalls) != 1 {
		t.Fatalf("expected real revert PR #44, got url=%s calls=%d", rbRec.RollbackPRURL, revertPRCalls)
	}

	// 5. RejectProposal closes open GitHub PR #43
	svc.proposalsMu.Lock()
	svc.proposalsByID["prop-close-43"] = &ProposalRecord{
		ProposalID: "prop-close-43",
		TenantID:   "tenant-gh",
		PRURL:      "https://github.com/acme/site/pull/43",
		State:      servicev1.ProposalState_PROPOSAL_STATE_OPEN,
	}
	svc.proposalsMu.Unlock()
	closedRec, err := svc.RejectProposal(context.Background(), "tenant-gh", "prop-close-43", "Not needed")
	if err != nil || closedRec.State != servicev1.ProposalState_PROPOSAL_STATE_CLOSED || atomic.LoadInt32(&closedCalls) != 1 {
		t.Fatalf("expected PR #43 closed via GitHub API, got state=%v calls=%d err=%v", closedRec, closedCalls, err)
	}

	// 6. DELETE /v1/github/config disconnects cleanly
	delReq := httptest.NewRequest(http.MethodDelete, "/v1/github/config", nil)
	delReq.Header.Set("X-Tenant-Id", "tenant-gh")
	delRec := httptest.NewRecorder()
	httpMux.ServeHTTP(delRec, delReq)
	if delRec.Code != http.StatusOK || svc.GetGitHubConnection("tenant-gh") != nil || svc.ModeLabel() != "local-staged-pr" {
		t.Fatalf("expected disconnected state, got code=%d mode=%s", delRec.Code, svc.ModeLabel())
	}
}

func TestActionServiceProposalPersistenceRoundTrip(t *testing.T) {
	persistPath := filepath.Join(t.TempDir(), "action-proposals.json")

	newSvcWithDisk := func() *ActionService {
		_, priv, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			t.Fatalf("ed25519.GenerateKey: %v", err)
		}
		ps := cedargate.NewInMemoryPolicyStore()
		if err := ps.LoadDefaultPolicies(); err != nil {
			t.Fatalf("LoadDefaultPolicies: %v", err)
		}
		allowCfg := allowlist.NewInMemoryConfigStore()
		allowCfg.SetConfig(allowlist.TenantConfig{
			TenantID:   "*",
			AllowGlobs: []string{"schema.jsonld", "content-brief.md"},
		})
		dl := ledger.NewInMemoryDialLedger()
		dg := ledger.NewDialGateEvaluator(cedargate.NewGate(ps), dl, ledger.NewInMemoryThreeAxisEvaluator(), ledger.NewInMemoryDemoteOnAlert())
		return NewActionService(ActionServiceDeps{
			SigningKey:        priv,
			Idempotency:       idempotency.NewInMemoryStore(),
			PolicyStore:       ps,
			AllowListEval:     allowlist.NewEvaluator(),
			AllowListStore:    allowCfg,
			DiffReviewer:      diffreview.NewReviewer(diffreview.Config{}),
			CedarGate:         cedargate.NewGate(ps),
			ManifestGen:       manifest.NewGenerator(priv),
			ManifestStore:     manifest.NewInMemoryManifestStore(),
			DialLedger:        dl,
			DialGateEval:      dg,
			ProposalStore:     NewFileProposalPersistence(persistPath),
			LocalStagedPRMode: true,
		})
	}

	svc1 := newSvcWithDisk()
	resp, err := svc1.ProposeIntervention(context.Background(), makeProposeReq("tenant-p", "tenant-p", "idem-persist-1"))
	if err != nil || resp.Msg.ProposalId == "" {
		t.Fatalf("ProposeIntervention failed: err=%v resp=%+v", err, resp)
	}

	svc2 := newSvcWithDisk()
	loaded, ok := svc2.GetProposalRecord("tenant-p", resp.Msg.ProposalId)
	if !ok || loaded.ConflictID == "" || loaded.Manifest == nil {
		t.Fatalf("expected persisted proposal %s across ActionService restart, got ok=%v rec=%+v", resp.Msg.ProposalId, ok, loaded)
	}
}

func TestActionServiceGitHubOAuthStartAndCompleteFlow(t *testing.T) {
	oauthSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]string{
			"access_token": "ghu_oauth_secret_9876",
			"token_type":   "bearer",
		})
	}))
	defer oauthSrv.Close()

	svc, _, _ := newTestActionService(t, github.NewClient(nil))
	svc.deps.LocalStagedPRMode = true
	svc.deps.OAuthTokenEndpoint = oauthSrv.URL
	svc.deps.GitHubRepoLister = func(_ context.Context, _ *github.Client, _ bool) ([]githubapp.RepoSummary, error) {
		return []githubapp.RepoSummary{
			{FullName: "acme/web", DefaultBranch: "main", HTMLURL: "https://github.com/acme/web", CanPush: true},
		}, nil
	}
	svc.deps.GitHubRepoVerifier = func(_ context.Context, _ *github.Client, owner, repo, baseBranch string) (string, string, bool, error) {
		branch := baseBranch
		if branch == "" {
			branch = "main"
		}
		return branch, fmt.Sprintf("https://github.com/%s/%s", owner, repo), true, nil
	}
	mux := newTestHTTPMux(svc)

	// 1. Unconfigured OAuth returns honest unconfigured metadata
	t.Setenv("GITHUB_APP_SLUG", "")
	t.Setenv("GITHUB_APP_ID", "")
	t.Setenv("GITHUB_APP_PRIVATE_KEY", "")
	t.Setenv("GITHUB_APP_CLIENT_ID", "")
	t.Setenv("GITHUB_APP_CLIENT_SECRET", "")
	t.Setenv("GITHUB_OAUTH_CLIENT_ID", "")
	t.Setenv("GITHUB_OAUTH_CLIENT_SECRET", "")

	startReq := httptest.NewRequest(http.MethodGet, "/v1/github/oauth/start?state=st1", nil)
	startReq.Header.Set("X-Tenant-Id", "tenant-oauth")
	startRec := httptest.NewRecorder()
	mux.ServeHTTP(startRec, startReq)
	if startRec.Code != http.StatusOK || !strings.Contains(startRec.Body.String(), `"configured":false`) {
		t.Fatalf("expected configured=false when env unset, got code=%d body=%s", startRec.Code, startRec.Body.String())
	}

	// 2. Configured OAuth client returns GitHub authorize URL
	t.Setenv("GITHUB_OAUTH_CLIENT_ID", "gh-client-id-1")
	t.Setenv("GITHUB_OAUTH_CLIENT_SECRET", "gh-client-sec-1")
	startReq2 := httptest.NewRequest(http.MethodGet, "/v1/github/oauth/start?state=st2&callbackUrl=http://localhost:3000/api/oauth/github/callback", nil)
	startReq2.Header.Set("X-Tenant-Id", "tenant-oauth")
	startRec2 := httptest.NewRecorder()
	mux.ServeHTTP(startRec2, startReq2)
	if startRec2.Code != http.StatusOK || !strings.Contains(startRec2.Body.String(), "https://github.com/login/oauth/authorize") {
		t.Fatalf("expected authorizeUrl, got code=%d body=%s", startRec2.Code, startRec2.Body.String())
	}

	// 3. Configured GitHub App slug returns app installation URL
	t.Setenv("GITHUB_APP_SLUG", "engenox-app")
	t.Setenv("GITHUB_APP_ID", "999")
	t.Setenv("GITHUB_APP_PRIVATE_KEY", "pem-stub")
	startReq3 := httptest.NewRequest(http.MethodGet, "/v1/github/oauth/start?state=st3", nil)
	startReq3.Header.Set("X-Tenant-Id", "tenant-oauth")
	startRec3 := httptest.NewRecorder()
	mux.ServeHTTP(startRec3, startReq3)
	if !strings.Contains(startRec3.Body.String(), "https://github.com/apps/engenox-app/installations/new") {
		t.Fatalf("expected app installation URL, got %s", startRec3.Body.String())
	}

	// 4. POST /v1/github/oauth/complete exchanges code and auto-discovers acme/web
	t.Setenv("GITHUB_APP_ID", "")
	compBody := bytes.NewBufferString(`{"code":"auth-code-123","redirectUri":"http://localhost:3000/api/oauth/github/callback"}`)
	compReq := httptest.NewRequest(http.MethodPost, "/v1/github/oauth/complete", compBody)
	compReq.Header.Set("X-Tenant-Id", "tenant-oauth")
	compRec := httptest.NewRecorder()
	mux.ServeHTTP(compRec, compReq)
	if compRec.Code != http.StatusOK {
		t.Fatalf("expected 200 on oauth/complete, got code=%d body=%s", compRec.Code, compRec.Body.String())
	}
	if !strings.Contains(compRec.Body.String(), `"authMode":"github-oauth"`) || !strings.Contains(compRec.Body.String(), `"githubRepo":"acme/web"`) {
		t.Fatalf("unexpected oauth/complete payload: %s", compRec.Body.String())
	}
}

func TestActionServiceHTTPRollbackIdempotent(t *testing.T) {
	svc, allowStore, _ := newTestActionService(t, github.NewClient(nil))
	svc.deps.LocalStagedPRMode = true
	allowStore.SetConfig(allowlist.TenantConfig{
		TenantID:   "*",
		AllowGlobs: []string{"schema.jsonld", "content-brief.md"},
	})

	propResp, err := svc.ProposeIntervention(context.Background(), makeProposeReq("tenant-rb-idem", "tenant-rb-idem", "idem-rb-prop-1"))
	if err != nil || propResp.Msg.ProposalId == "" {
		t.Fatalf("ProposeIntervention failed: %v", err)
	}
	pid := propResp.Msg.ProposalId
	mux := newTestHTTPMux(svc)

	rbReq1 := httptest.NewRequest(http.MethodPost, "/v1/proposals/"+pid+"/rollback", bytes.NewBufferString(`{"reason":"Confirmed negative lift"}`))
	rbReq1.Header.Set("X-Tenant-Id", "tenant-rb-idem")
	rbReq1.Header.Set("Idempotency-Key", "rb-idem-1")
	rbRec1 := httptest.NewRecorder()
	mux.ServeHTTP(rbRec1, rbReq1)
	if rbRec1.Code != http.StatusOK || !strings.Contains(rbRec1.Body.String(), `"alreadyRolledBack":false`) {
		t.Fatalf("expected 200 on first rollback, got code=%d body=%s", rbRec1.Code, rbRec1.Body.String())
	}

	rbReq2 := httptest.NewRequest(http.MethodPost, "/v1/proposals/"+pid+"/rollback", bytes.NewBufferString(`{"reason":"Confirmed negative lift"}`))
	rbReq2.Header.Set("X-Tenant-Id", "tenant-rb-idem")
	rbReq2.Header.Set("Idempotency-Key", "rb-idem-1")
	rbRec2 := httptest.NewRecorder()
	mux.ServeHTTP(rbRec2, rbReq2)
	if rbRec2.Code != http.StatusOK || !strings.Contains(rbRec2.Body.String(), `"alreadyRolledBack":true`) {
		t.Fatalf("expected idempotent 200 alreadyRolledBack=true on retry, got code=%d body=%s", rbRec2.Code, rbRec2.Body.String())
	}
}
