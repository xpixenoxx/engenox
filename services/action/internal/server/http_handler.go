package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"

	"github.com/engenox/services/action/internal/ledger"
)

type richManifestJSON struct {
	InterventionID    string `json:"interventionId"`
	Signature         string `json:"signature"`
	PublicKeyHex      string `json:"publicKeyHex,omitempty"`
	SignatureVerified bool   `json:"signatureVerified"`
	RollbackHash      string `json:"rollbackHash"`
	RollbackPatch     string `json:"rollbackPatch"`
	AllowListGlob     string `json:"allowListGlob,omitempty"`
	CriticVerdict     string `json:"criticVerdict,omitempty"`
	CreatedAt         string `json:"createdAt"`
}

type richDiffReviewJSON struct {
	Blocked     bool     `json:"blocked"`
	Reasons     []string `json:"reasons"`
	MatchedGlob string   `json:"matchedGlob,omitempty"`
}

type richProposalJSON struct {
	ProposalID          string              `json:"proposalId"`
	TenantID            string              `json:"tenantId"`
	ConflictID          string              `json:"conflictId"`
	GithubRepo          string              `json:"githubRepo,omitempty"`
	BaseBranch          string              `json:"baseBranch,omitempty"`
	PrURL               string              `json:"prUrl"`
	State               string              `json:"state"`
	DialDecision        string              `json:"dialDecision"`
	CedarAudit          []string            `json:"cedarAudit"`
	DiffReview          *richDiffReviewJSON `json:"diffReview,omitempty"`
	Patch               string              `json:"patch"`
	FilePaths           []string            `json:"filePaths"`
	AllowListGlob       string              `json:"allowListGlob,omitempty"`
	MergeCommitSha      string              `json:"mergeCommitSha,omitempty"`
	RejectReason        string              `json:"rejectReason,omitempty"`
	RolledBackAt        string              `json:"rolledBackAt,omitempty"`
	RollbackReason      string              `json:"rollbackReason,omitempty"`
	RollbackHashApplied string              `json:"rollbackHashApplied,omitempty"`
	RollbackPrUrl       string              `json:"rollbackPrUrl,omitempty"`
	Manifest            *richManifestJSON   `json:"manifest,omitempty"`
	CreatedAt           string              `json:"createdAt"`
	UpdatedAt           string              `json:"updatedAt"`
	LlmCount            int                 `json:"llmCount"`
}

type dialThreeAxisJSON struct {
	CalibrationCoverage bool   `json:"calibrationCoverage"`
	HumanApprovalRate   bool   `json:"humanApprovalRate"`
	PooledOverlap       bool   `json:"pooledOverlap"`
	AxesCleared         int    `json:"axesCleared"`
	Details             string `json:"details"`
}

type dialDemoteAlertJSON struct {
	Active         bool   `json:"active"`
	AlertCount     int    `json:"alertCount"`
	AlertThreshold int    `json:"alertThreshold"`
	HasRegret      bool   `json:"hasRegret"`
	Reason         string `json:"reason,omitempty"`
}

type dialLedgerEntryJSON struct {
	ID          string   `json:"id"`
	Action      string   `json:"action"`
	AxisCount   int      `json:"axisCount"`
	Decision    string   `json:"decision"`
	Reasons     []string `json:"reasons"`
	TxTime      string   `json:"txTime"`
	BlastRadius string   `json:"blastRadius"`
	DialLevel   string   `json:"dialLevel"`
}

type dialStateJSON struct {
	CurrentDialLevel    string                `json:"currentDialLevel"`
	CurrentDialPosition int                   `json:"currentDialPosition"`
	LlmCount            int                   `json:"llmCount"`
	ThreeAxis           dialThreeAxisJSON     `json:"threeAxis"`
	DemoteOnAlert       dialDemoteAlertJSON   `json:"demoteOnAlert"`
	AllowList           map[string][]string   `json:"allowList"`
	Ledger              []dialLedgerEntryJSON `json:"ledger"`
}

// RegisterHTTPRoutes mounts authenticated JSON HTTP endpoints on mux alongside ConnectRPC.
func (s *ActionService) RegisterHTTPRoutes(mux *http.ServeMux) {
	mux.HandleFunc("/v1/proposals", s.handleProposalsRoot)
	mux.HandleFunc("/v1/proposals/", s.handleProposalItem)
	mux.HandleFunc("/v1/dial", s.handleDialGet)
	mux.HandleFunc("/v1/dial/evaluate", s.handleDialEvaluate)
	mux.HandleFunc("/v1/dial/alert", s.handleDialAlert)
	mux.HandleFunc("/v1/github/config", s.handleGitHubConfig)
	mux.HandleFunc("/v1/github/oauth/start", s.handleGitHubOAuthStart)
	mux.HandleFunc("/v1/github/oauth/complete", s.handleGitHubOAuthComplete)
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func requireTenantHeader(w http.ResponseWriter, r *http.Request) (string, bool) {
	tenantID := strings.TrimSpace(r.Header.Get("X-Tenant-Id"))
	if tenantID == "" {
		writeJSON(w, http.StatusUnauthorized, map[string]string{
			"error": "missing trusted X-Tenant-Id header",
		})
		return "", false
	}
	return tenantID, true
}

func (s *ActionService) modeLabel() string {
	if s.deps.LocalStagedPRMode {
		return "local-staged-pr"
	}
	return "github-app"
}

func (s *ActionService) toRichProposalJSON(r *ProposalRecord) richProposalJSON {
	stateLabel := r.State.String()
	if r.RolledBackAt != nil {
		stateLabel = "PROPOSAL_STATE_ROLLED_BACK"
	}
	out := richProposalJSON{
		ProposalID:          r.ProposalID,
		TenantID:            r.TenantID,
		ConflictID:          r.ConflictID,
		GithubRepo:          r.GithubRepo,
		BaseBranch:          r.BaseBranch,
		PrURL:               r.PRURL,
		State:               stateLabel,
		DialDecision:        r.DialDecision.String(),
		CedarAudit:          append([]string(nil), r.CedarAudit...),
		Patch:               r.Patch,
		FilePaths:           append([]string(nil), r.FilePaths...),
		AllowListGlob:       r.AllowListGlob,
		MergeCommitSha:      r.MergeCommitSHA,
		RejectReason:        r.RejectReason,
		RollbackReason:      r.RollbackReason,
		RollbackHashApplied: r.RollbackHashApplied,
		RollbackPrUrl:       r.RollbackPRURL,
		CreatedAt:           r.CreatedAt.UTC().Format("2006-01-02T15:04:05Z07:00"),
		UpdatedAt:           r.UpdatedAt.UTC().Format("2006-01-02T15:04:05Z07:00"),
		LlmCount:            0,
	}
	if out.CedarAudit == nil {
		out.CedarAudit = []string{}
	}
	if out.FilePaths == nil {
		out.FilePaths = []string{}
	}
	if r.RolledBackAt != nil {
		out.RolledBackAt = r.RolledBackAt.UTC().Format("2006-01-02T15:04:05Z07:00")
	}
	if r.DiffReview != nil {
		reasons := append([]string(nil), r.DiffReview.Reasons...)
		if reasons == nil {
			reasons = []string{}
		}
		out.DiffReview = &richDiffReviewJSON{
			Blocked:     r.DiffReview.Blocked,
			Reasons:     reasons,
			MatchedGlob: r.DiffReview.MatchedGlob,
		}
	}
	if r.Manifest != nil {
		out.Manifest = &richManifestJSON{
			InterventionID:    r.Manifest.InterventionID,
			Signature:         r.Manifest.Signature,
			PublicKeyHex:      s.PublicKeyHex(),
			SignatureVerified: s.VerifyManifest(r.Manifest),
			RollbackHash:      r.Manifest.RollbackHash(),
			RollbackPatch:     r.Manifest.RollbackPatch,
			AllowListGlob:     r.Manifest.AllowListGlob,
			CriticVerdict:     r.Manifest.CriticVerdict,
			CreatedAt:         r.Manifest.CreatedAt.UTC().Format("2006-01-02T15:04:05Z07:00"),
		}
	}
	return out
}

func (s *ActionService) handleProposalsRoot(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		return
	}
	tenantID, ok := requireTenantHeader(w, r)
	if !ok {
		return
	}

	limit := 50
	if rawLimit := strings.TrimSpace(r.URL.Query().Get("limit")); rawLimit != "" {
		if parsed, err := strconv.Atoi(rawLimit); err == nil && parsed > 0 {
			limit = parsed
		}
	}

	records := s.ListProposalRecords(tenantID, limit)
	proposals := make([]richProposalJSON, 0, len(records))
	for _, rec := range records {
		proposals = append(proposals, s.toRichProposalJSON(rec))
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"proposals": proposals,
		"mode":      s.modeLabel(),
		"llmCount":  0,
	})
}

func (s *ActionService) handleProposalItem(w http.ResponseWriter, r *http.Request) {
	tenantID, ok := requireTenantHeader(w, r)
	if !ok {
		return
	}

	rest := strings.Trim(strings.TrimPrefix(r.URL.Path, "/v1/proposals/"), "/")
	if rest == "" {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "proposal id required"})
		return
	}

	parts := strings.Split(rest, "/")
	proposalID := parts[0]

	if len(parts) == 1 {
		if r.Method != http.MethodGet {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
			return
		}
		rec, found := s.GetProposalRecord(tenantID, proposalID)
		if !found {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "proposal not found"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"proposal": s.toRichProposalJSON(rec),
			"mode":     s.modeLabel(),
			"llmCount": 0,
		})
		return
	}

	if len(parts) != 2 || r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "unsupported proposal operation"})
		return
	}

	action := parts[1]
	var body struct {
		Reason string `json:"reason"`
	}
	if r.Body != nil {
		raw, _ := io.ReadAll(io.LimitReader(r.Body, 16*1024))
		if len(strings.TrimSpace(string(raw))) > 0 {
			_ = json.Unmarshal(raw, &body)
		}
	}

	switch action {
	case "merge":
		rec, err := s.MergeProposal(r.Context(), tenantID, proposalID)
		if err != nil {
			s.writeLifecycleErr(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"proposal": s.toRichProposalJSON(rec),
			"mode":     s.modeLabel(),
			"llmCount": 0,
		})
	case "reject":
		rec, err := s.RejectProposal(r.Context(), tenantID, proposalID, body.Reason)
		if err != nil {
			s.writeLifecycleErr(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"proposal": s.toRichProposalJSON(rec),
			"mode":     s.modeLabel(),
			"llmCount": 0,
		})
	case "rollback":
		if existing, found := s.GetProposalRecord(tenantID, proposalID); found && existing.RolledBackAt != nil {
			writeJSON(w, http.StatusOK, map[string]any{
				"proposal":            s.toRichProposalJSON(existing),
				"rollbackHashApplied": existing.RollbackHashApplied,
				"dialDemoted":         true,
				"alreadyRolledBack":   true,
				"mode":                s.modeLabel(),
				"llmCount":            0,
			})
			return
		}
		rec, err := s.RollbackProposal(r.Context(), tenantID, proposalID, body.Reason)
		if err != nil {
			s.writeLifecycleErr(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"proposal":            s.toRichProposalJSON(rec),
			"rollbackHashApplied": rec.RollbackHashApplied,
			"dialDemoted":         true,
			"alreadyRolledBack":   false,
			"mode":                s.modeLabel(),
			"llmCount":            0,
		})
	default:
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "unknown proposal action"})
	}
}

func (s *ActionService) writeLifecycleErr(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, ErrProposalNotFound):
		writeJSON(w, http.StatusNotFound, map[string]string{"error": err.Error()})
	case errors.Is(err, ErrInvalidStateTransition):
		writeJSON(w, http.StatusConflict, map[string]string{"error": err.Error()})
	case errors.Is(err, ErrRollbackUnavailable):
		writeJSON(w, http.StatusUnprocessableEntity, map[string]string{"error": err.Error()})
	default:
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
	}
}

func (s *ActionService) buildDialState(ctx context.Context, tenantID string) dialStateJSON {
	blastRadius := "single_page"
	var axes ledger.ThreeAxisResult
	if s.deps.DialGateEval != nil {
		axes, _ = s.deps.DialGateEval.EvaluateAxes(ctx, tenantID, blastRadius)
	}

	var entries []ledger.DialLedgerEntry
	if s.deps.DialLedger != nil {
		entries, _ = s.deps.DialLedger.ListFor(ctx, tenantID, 50)
	}

	demoteActive := false
	alertCount := 0
	hasRegret := false
	demoteReason := ""
	if s.deps.DialGateEval != nil && s.deps.DialGateEval.DemoteEvaluator != nil {
		shouldDemote, reason, _ := s.deps.DialGateEval.DemoteEvaluator.ShouldDemote(ctx, tenantID)
		demoteActive = shouldDemote
		demoteReason = reason
		if concrete, ok := s.deps.DialGateEval.DemoteEvaluator.(*ledger.InMemoryDemoteOnAlert); ok {
			alertCount, hasRegret = concrete.Status(ctx, tenantID)
		}
	}

	// Default dial position is Propose (Co-Pilot, level 1).
	currentLevel := "propose"
	currentPosition := 1
	if demoteActive {
		currentLevel = "read"
		currentPosition = 0
	} else if len(entries) > 0 {
		latest := entries[0] // newest first
		if latest.Decision == ledger.DialDecisionAllow && latest.Action == ledger.DialActionDemote {
			currentLevel = "read"
			currentPosition = 0
		} else if latest.Decision == ledger.DialDecisionAllow && latest.Action == ledger.DialActionEscalate {
			currentLevel = "execute_with_approval"
			currentPosition = 2
		}
	}

	allowGlobs := []string{}
	if s.deps.AllowListStore != nil {
		allowGlobs = append(allowGlobs, s.deps.AllowListStore.GetConfig(tenantID).AllowGlobs...)
	}
	denyGlobs := []string{}
	if s.deps.AllowListEval != nil {
		denyGlobs = s.deps.AllowListEval.PlatformDenyGlobs()
	}

	ledgerItems := make([]dialLedgerEntryJSON, 0, len(entries))
	for _, entry := range entries {
		reasons := append([]string(nil), entry.Reasons...)
		if reasons == nil {
			reasons = []string{}
		}
		ledgerItems = append(ledgerItems, dialLedgerEntryJSON{
			ID:          entry.ID,
			Action:      string(entry.Action),
			AxisCount:   entry.AxisCount,
			Decision:    string(entry.Decision),
			Reasons:     reasons,
			TxTime:      entry.TxTime.UTC().Format("2006-01-02T15:04:05Z07:00"),
			BlastRadius: entry.BlastRadius,
			DialLevel:   entry.DialLevel,
		})
	}

	return dialStateJSON{
		CurrentDialLevel:    currentLevel,
		CurrentDialPosition: currentPosition,
		LlmCount:            0,
		ThreeAxis: dialThreeAxisJSON{
			CalibrationCoverage: axes.CalibrationCoverage,
			HumanApprovalRate:   axes.HumanApprovalRate,
			PooledOverlap:       axes.PooledOverlap,
			AxesCleared:         axes.AxesCleared,
			Details:             axes.Details,
		},
		DemoteOnAlert: dialDemoteAlertJSON{
			Active:         demoteActive,
			AlertCount:     alertCount,
			AlertThreshold: ledger.AlertThreshold,
			HasRegret:      hasRegret,
			Reason:         demoteReason,
		},
		AllowList: map[string][]string{
			"allowGlobs":        allowGlobs,
			"platformDenyGlobs": denyGlobs,
		},
		Ledger: ledgerItems,
	}
}

func (s *ActionService) handleDialGet(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		return
	}
	tenantID, ok := requireTenantHeader(w, r)
	if !ok {
		return
	}
	writeJSON(w, http.StatusOK, s.buildDialState(r.Context(), tenantID))
}

func (s *ActionService) handleDialEvaluate(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		return
	}
	tenantID, ok := requireTenantHeader(w, r)
	if !ok {
		return
	}
	if s.deps.DialGateEval == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "dial gate evaluator unavailable"})
		return
	}

	var body struct {
		Action      string `json:"action"`
		BlastRadius string `json:"blastRadius"`
		DialLevel   string `json:"dialLevel"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 16*1024)).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON request body"})
		return
	}

	action := ledger.DialAction(strings.TrimSpace(body.Action))
	if action != ledger.DialActionPropose && action != ledger.DialActionEscalate && action != ledger.DialActionDemote {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "action must be propose, escalate, or demote"})
		return
	}
	blastRadius := strings.TrimSpace(body.BlastRadius)
	if blastRadius == "" {
		blastRadius = "single_page"
	}
	dialLevel := strings.TrimSpace(body.DialLevel)
	if dialLevel == "" {
		dialLevel = "propose"
	}

	decision, reasons, entry, err := s.deps.DialGateEval.Evaluate(r.Context(), ledger.DialRequest{
		TenantID:    tenantID,
		Action:      action,
		AxisCount:   0,
		BlastRadius: blastRadius,
		DialLevel:   dialLevel,
	})
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}

	var entryJSON *dialLedgerEntryJSON
	if entry != nil {
		entryReasons := append([]string(nil), entry.Reasons...)
		if entryReasons == nil {
			entryReasons = []string{}
		}
		entryJSON = &dialLedgerEntryJSON{
			ID:          entry.ID,
			Action:      string(entry.Action),
			AxisCount:   entry.AxisCount,
			Decision:    string(entry.Decision),
			Reasons:     entryReasons,
			TxTime:      entry.TxTime.UTC().Format("2006-01-02T15:04:05Z07:00"),
			BlastRadius: entry.BlastRadius,
			DialLevel:   entry.DialLevel,
		}
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"decision": string(decision),
		"reasons":  reasons,
		"entry":    entryJSON,
		"dial":     s.buildDialState(r.Context(), tenantID),
	})
}

func (s *ActionService) handleDialAlert(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		return
	}
	tenantID, ok := requireTenantHeader(w, r)
	if !ok {
		return
	}
	if s.deps.DialGateEval == nil || s.deps.DialGateEval.DemoteEvaluator == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "demote evaluator unavailable"})
		return
	}

	var body struct {
		Kind string `json:"kind"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 16*1024)).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON request body"})
		return
	}

	concrete, ok := s.deps.DialGateEval.DemoteEvaluator.(*ledger.InMemoryDemoteOnAlert)
	if !ok {
		writeJSON(w, http.StatusNotImplemented, map[string]string{"error": "alert recorder unavailable"})
		return
	}

	kind := strings.ToLower(strings.TrimSpace(body.Kind))
	switch kind {
	case "alert":
		concrete.RecordAlert(r.Context(), tenantID)
	case "regret":
		concrete.RecordRegret(r.Context(), tenantID)
	default:
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "kind must be alert or regret"})
		return
	}

	// Evaluate a non-demote action check so auto-demotion is logged immediately if threshold reached.
	if shouldDemote, _, _ := concrete.ShouldDemote(r.Context(), tenantID); shouldDemote {
		_, _, _, _ = s.deps.DialGateEval.Evaluate(r.Context(), ledger.DialRequest{
			TenantID:    tenantID,
			Action:      ledger.DialActionPropose,
			AxisCount:   0,
			BlastRadius: "single_page",
			DialLevel:   "propose",
		})
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"recorded": kind,
		"dial":     s.buildDialState(r.Context(), tenantID),
	})
}

func (s *ActionService) handleGitHubConfig(w http.ResponseWriter, r *http.Request) {
	tenantID, ok := requireTenantHeader(w, r)
	if !ok {
		return
	}

	startInfo := s.GitHubOAuthStartInfo("", "")
	appInstallConfigured, _ := startInfo["appInstallConfigured"].(bool)
	oauthConfigured, _ := startInfo["oauthConfigured"].(bool)
	appSlug, _ := startInfo["appSlug"].(string)

	switch r.Method {
	case http.MethodGet:
		conn := s.GetGitHubConnection(tenantID)
		if conn == nil {
			writeJSON(w, http.StatusOK, map[string]any{
				"connected":            false,
				"mode":                 s.ModeLabel(),
				"appInstallConfigured": appInstallConfigured,
				"oauthConfigured":      oauthConfigured,
				"appSlug":              appSlug,
			})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"connected":            true,
			"mode":                 s.ModeLabel(),
			"githubRepo":           conn.GithubRepo,
			"baseBranch":           conn.BaseBranch,
			"authMode":             conn.AuthMode,
			"installationId":       conn.InstallationID,
			"appSlug":              appSlug,
			"appInstallConfigured": appInstallConfigured,
			"oauthConfigured":      oauthConfigured,
			"tokenMasked":          conn.TokenMasked,
			"repoUrl":              conn.RepoURL,
			"connectedAt":          conn.ConnectedAt,
			"verified":             conn.Verified,
		})

	case http.MethodPost:
		var body struct {
			GithubRepo string `json:"githubRepo"`
			BaseBranch string `json:"baseBranch"`
			Token      string `json:"token"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 32*1024)).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON request body"})
			return
		}
		conn, err := s.ConnectGitHubRepo(r.Context(), tenantID, body.GithubRepo, body.BaseBranch, body.Token)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"connected":            true,
			"mode":                 s.ModeLabel(),
			"githubRepo":           conn.GithubRepo,
			"baseBranch":           conn.BaseBranch,
			"authMode":             conn.AuthMode,
			"installationId":       conn.InstallationID,
			"appSlug":              appSlug,
			"appInstallConfigured": appInstallConfigured,
			"oauthConfigured":      oauthConfigured,
			"tokenMasked":          conn.TokenMasked,
			"repoUrl":              conn.RepoURL,
			"connectedAt":          conn.ConnectedAt,
			"verified":             conn.Verified,
		})

	case http.MethodDelete:
		s.DisconnectGitHubRepo(tenantID)
		writeJSON(w, http.StatusOK, map[string]any{
			"connected":            false,
			"mode":                 s.ModeLabel(),
			"appInstallConfigured": appInstallConfigured,
			"oauthConfigured":      oauthConfigured,
			"appSlug":              appSlug,
		})

	default:
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
	}
}

func (s *ActionService) handleGitHubOAuthStart(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		return
	}
	if _, ok := requireTenantHeader(w, r); !ok {
		return
	}
	state := strings.TrimSpace(r.URL.Query().Get("state"))
	callbackURL := strings.TrimSpace(r.URL.Query().Get("callbackUrl"))
	writeJSON(w, http.StatusOK, s.GitHubOAuthStartInfo(state, callbackURL))
}

func (s *ActionService) handleGitHubOAuthComplete(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		return
	}
	tenantID, ok := requireTenantHeader(w, r)
	if !ok {
		return
	}
	var body struct {
		InstallationID int64  `json:"installationId"`
		Code           string `json:"code"`
		RedirectURI    string `json:"redirectUri"`
		GithubRepo     string `json:"githubRepo"`
		BaseBranch     string `json:"baseBranch"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 32*1024)).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON request body"})
		return
	}

	var conn *TenantGitHubConnection
	var err error
	if body.InstallationID > 0 && strings.TrimSpace(os.Getenv("GITHUB_APP_ID")) != "" && strings.TrimSpace(os.Getenv("GITHUB_APP_PRIVATE_KEY")) != "" {
		conn, err = s.ConnectGitHubInstallation(r.Context(), tenantID, body.InstallationID, body.GithubRepo, body.BaseBranch)
	} else if strings.TrimSpace(body.Code) != "" {
		conn, err = s.CompleteGitHubOAuth(r.Context(), tenantID, body.Code, body.RedirectURI, body.GithubRepo, body.BaseBranch)
	} else if body.InstallationID > 0 {
		err = errors.New("GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY are required on ActionService to connect an installation ID")
	} else {
		err = errors.New("either installationId or OAuth code is required")
	}

	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"connected":      true,
		"mode":           s.ModeLabel(),
		"githubRepo":     conn.GithubRepo,
		"baseBranch":     conn.BaseBranch,
		"authMode":       conn.AuthMode,
		"installationId": conn.InstallationID,
		"tokenMasked":    conn.TokenMasked,
		"repoUrl":        conn.RepoURL,
		"connectedAt":    conn.ConnectedAt,
		"verified":       conn.Verified,
	})
}
