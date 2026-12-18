// server/server.go — ActionService gRPC implementation (M3).
//
// The Action layer is the ONLY external-side-effect boundary (CLAUDE.md §5).
// It owns: GitHub App credential (Vault), allow-list-glob, diff-review blocker,
// Cedar two-pass gate, signed manifest, pre-staged rollback-hash, idempotency.
// No LLM touches this service; the Cedar gate is the symbolic commitment.
//
// Cites: 25 §3 M3, 15 §5, 12 §3-5, 09 §6, ADR-0007 #4.

package server

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	entityv1 "github.com/engenox/contracts/generated/go/engenox/entity/v1"
	policyv1 "github.com/engenox/contracts/generated/go/engenox/policy/v1"
	servicev1 "github.com/engenox/contracts/generated/go/engenox/service/v1"
	servicev1connect "github.com/engenox/contracts/generated/go/engenox/service/v1/servicev1connect"
	"github.com/google/go-github/v62/github"
	"github.com/google/uuid"
	"google.golang.org/grpc"
	"google.golang.org/protobuf/types/known/timestamppb"

	"github.com/engenox/services/action/internal/allowlist"
	"github.com/engenox/services/action/internal/cedargate"
	"github.com/engenox/services/action/internal/diffreview"
	"github.com/engenox/services/action/internal/githubapp"
	"github.com/engenox/services/action/internal/idempotency"
	"github.com/engenox/services/action/internal/ledger"
	"github.com/engenox/services/action/internal/manifest"
	"connectrpc.com/connect"
)

// ActionServiceDeps holds the dependencies for the ActionService.
type ActionServiceDeps struct {
	GitHubClient   *github.Client
	SigningKey     ed25519.PrivateKey
	Idempotency    idempotency.Store
	PolicyStore    *cedargate.PolicyStore
	AllowListEval  *allowlist.Evaluator
	AllowListStore allowlist.ConfigStore
	DiffReviewer   *diffreview.Reviewer
	CedarGate      *cedargate.Gate
	ManifestGen    *manifest.Generator
	ManifestStore  manifest.ManifestStore
	DialLedger         ledger.LedgerStore
	DialGateEval       *ledger.DialGateEvaluator
	ProposalStore      ProposalPersistence
	GitHubConnStore    GitHubConnectionPersistence
	LocalStagedPRMode  bool
	OAuthTokenEndpoint string
	GitHubRepoVerifier func(ctx context.Context, client *github.Client, owner, repo, baseBranch string) (string, string, bool, error)
	GitHubRepoLister   func(ctx context.Context, client *github.Client, isInstallation bool) ([]githubapp.RepoSummary, error)
}

// TenantGitHubConnection stores a verified per-tenant GitHub repository PR target.
type TenantGitHubConnection struct {
	TenantID       string `json:"tenantId"`
	GithubRepo     string `json:"githubRepo"`
	BaseBranch     string `json:"baseBranch"`
	AuthMode       string `json:"authMode"`
	InstallationID int64  `json:"installationId,omitempty"`
	AppSlug        string `json:"appSlug,omitempty"`
	TokenMasked    string `json:"tokenMasked"`
	RepoURL        string `json:"repoUrl"`
	ConnectedAt    string `json:"connectedAt"`
	Verified       bool   `json:"verified"`
	client         *github.Client
}

// ActionService implements the engenox.service.servicev1.ActionService.
type ActionService struct {
	deps ActionServiceDeps

	// Thread-safe proposal store (M3-thin: thickening -> Postgres + Temporal)
	proposalsMu     sync.RWMutex
	proposalsByID   map[string]*ProposalRecord
	proposalsByIdem map[string]*ProposalRecord

	githubMu    sync.RWMutex
	githubConns map[string]*TenantGitHubConnection
}

type ProposalRecord struct {
	ProposalID          string
	TenantID            string
	IdempotencyKey      string
	ConflictID          string
	GithubRepo          string
	BaseBranch          string
	PRURL               string
	State               servicev1.ProposalState
	DialDecision        servicev1.DialDecision
	CedarAudit          []string
	DiffReview          *servicev1.DiffReviewResult
	Patch               string
	FilePaths           []string
	AllowListGlob       string
	Manifest            *manifest.Manifest
	MergeCommitSHA      string
	RejectReason        string
	RolledBackAt        *time.Time
	RollbackReason      string
	RollbackHashApplied string
	RollbackPRURL       string
	CreatedAt           time.Time
	UpdatedAt           time.Time
}

var (
	// ErrProposalNotFound is returned when a proposal does not exist for the calling tenant.
	ErrProposalNotFound = errors.New("proposal not found")
	// ErrInvalidStateTransition is returned when a proposal transition violates state invariants.
	ErrInvalidStateTransition = errors.New("invalid proposal state transition")
	// ErrRollbackUnavailable is returned when a proposal has no signed rollback manifest.
	ErrRollbackUnavailable = errors.New("rollback manifest unavailable")
)

func NewActionService(deps ActionServiceDeps) *ActionService {
	if deps.AllowListStore == nil {
		deps.AllowListStore = allowlist.NewInMemoryConfigStore()
	}
	if deps.ManifestStore == nil {
		deps.ManifestStore = manifest.NewInMemoryManifestStore()
	}
	if deps.GitHubRepoVerifier == nil {
		deps.GitHubRepoVerifier = githubapp.VerifyRepoAccess
	}
	if deps.GitHubRepoLister == nil {
		deps.GitHubRepoLister = githubapp.ListAccessibleRepos
	}
	svc := &ActionService{
		deps:            deps,
		proposalsByID:   make(map[string]*ProposalRecord),
		proposalsByIdem: make(map[string]*ProposalRecord),
		githubConns:     make(map[string]*TenantGitHubConnection),
	}
	if deps.GitHubConnStore != nil {
		if existingConns, err := deps.GitHubConnStore.LoadAll(context.Background()); err == nil {
			for _, conn := range existingConns {
				if conn != nil && conn.TenantID != "" {
					svc.githubConns[conn.TenantID] = conn
				}
			}
		}
	}
	if deps.ProposalStore != nil {
		if existing, err := deps.ProposalStore.LoadAll(context.Background()); err == nil {
			for _, rec := range existing {
				if rec == nil || rec.ProposalID == "" {
					continue
				}
				svc.proposalsByID[rec.ProposalID] = rec
				if rec.IdempotencyKey != "" {
					svc.proposalsByIdem[rec.TenantID+":"+rec.IdempotencyKey] = rec
				}
			}
		}
	}
	return svc
}

func (s *ActionService) persistProposal(ctx context.Context, idempotencyKey string, rec *ProposalRecord) {
	if s.deps.ProposalStore == nil || rec == nil {
		return
	}
	if err := s.deps.ProposalStore.Save(ctx, idempotencyKey, rec); err != nil {
		log.Printf("WARN: proposal persistence failed: %v", err)
	}
}

func maskToken(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "app-env"
	}
	if len(trimmed) <= 8 {
		return "***"
	}
	return trimmed[:4] + "..." + trimmed[len(trimmed)-4:]
}

func cloneGitHubConn(c *TenantGitHubConnection) *TenantGitHubConnection {
	if c == nil {
		return nil
	}
	cp := *c
	cp.client = nil
	return &cp
}

func (s *ActionService) getGitHubConnectionInternal(tenantID string) *TenantGitHubConnection {
	s.githubMu.RLock()
	conn := s.githubConns[tenantID]
	s.githubMu.RUnlock()
	if conn != nil {
		return conn
	}
	if s.deps.GitHubConnStore != nil {
		if loaded, err := s.deps.GitHubConnStore.Get(context.Background(), tenantID); err == nil && loaded != nil {
			s.githubMu.Lock()
			if s.githubConns[tenantID] == nil {
				s.githubConns[tenantID] = loaded
			}
			conn = s.githubConns[tenantID]
			s.githubMu.Unlock()
		}
	}
	return conn
}

// GetGitHubConnection returns the sanitized GitHub connection metadata for a tenant.
func (s *ActionService) GetGitHubConnection(tenantID string) *TenantGitHubConnection {
	return cloneGitHubConn(s.getGitHubConnectionInternal(tenantID))
}

// GitHubOAuthStartInfo describes whether 1-click GitHub App installation or OAuth is configured.
func (s *ActionService) GitHubOAuthStartInfo(state, callbackURL string) map[string]any {
	appSlug := strings.TrimSpace(os.Getenv("GITHUB_APP_SLUG"))
	appID := strings.TrimSpace(os.Getenv("GITHUB_APP_ID"))
	appKey := strings.TrimSpace(os.Getenv("GITHUB_APP_PRIVATE_KEY"))
	appInstallConfigured := appSlug != "" && appID != "" && appKey != ""

	clientID := strings.TrimSpace(os.Getenv("GITHUB_APP_CLIENT_ID"))
	if clientID == "" {
		clientID = strings.TrimSpace(os.Getenv("GITHUB_OAUTH_CLIENT_ID"))
	}
	clientSecret := strings.TrimSpace(os.Getenv("GITHUB_APP_CLIENT_SECRET"))
	if clientSecret == "" {
		clientSecret = strings.TrimSpace(os.Getenv("GITHUB_OAUTH_CLIENT_SECRET"))
	}
	oauthConfigured := clientID != "" && clientSecret != ""

	if appInstallConfigured {
		q := url.Values{}
		if strings.TrimSpace(state) != "" {
			q.Set("state", state)
		}
		authorizeURL := fmt.Sprintf("https://github.com/apps/%s/installations/new?%s", url.PathEscape(appSlug), q.Encode())
		return map[string]any{
			"configured":           true,
			"mode":                 "github-app-installation",
			"authorizeUrl":         authorizeURL,
			"appInstallConfigured": true,
			"oauthConfigured":      oauthConfigured,
			"appSlug":              appSlug,
		}
	}

	if oauthConfigured {
		q := url.Values{}
		q.Set("client_id", clientID)
		q.Set("scope", "repo")
		if strings.TrimSpace(callbackURL) != "" {
			q.Set("redirect_uri", callbackURL)
		}
		if strings.TrimSpace(state) != "" {
			q.Set("state", state)
		}
		authorizeURL := "https://github.com/login/oauth/authorize?" + q.Encode()
		return map[string]any{
			"configured":           true,
			"mode":                 "github-oauth",
			"authorizeUrl":         authorizeURL,
			"appInstallConfigured": false,
			"oauthConfigured":      true,
		}
	}

	return map[string]any{
		"configured":           false,
		"mode":                 "unconfigured",
		"appInstallConfigured": false,
		"oauthConfigured":      false,
		"setupHint":            "Set GITHUB_APP_SLUG, GITHUB_APP_ID, and GITHUB_APP_PRIVATE_KEY (for 1-click GitHub App installation) or GITHUB_OAUTH_CLIENT_ID and GITHUB_OAUTH_CLIENT_SECRET (for OAuth), or connect with a PAT below.",
	}
}

func (s *ActionService) resolveTargetRepo(ctx context.Context, client *github.Client, isInstallation bool, requestedRepo, requestedBranch string) (string, string, error) {
	cleanRepo := strings.TrimSpace(requestedRepo)
	if cleanRepo != "" {
		return cleanRepo, strings.TrimSpace(requestedBranch), nil
	}
	repos, err := s.deps.GitHubRepoLister(ctx, client, isInstallation)
	if err != nil {
		return "", "", fmt.Errorf("auto-discover repositories failed: %w", err)
	}
	for _, r := range repos {
		if r.CanPush && r.FullName != "" {
			branch := strings.TrimSpace(requestedBranch)
			if branch == "" {
				branch = r.DefaultBranch
			}
			return r.FullName, branch, nil
		}
	}
	if len(repos) > 0 && repos[0].FullName != "" {
		branch := strings.TrimSpace(requestedBranch)
		if branch == "" {
			branch = repos[0].DefaultBranch
		}
		return repos[0].FullName, branch, nil
	}
	return "", "", fmt.Errorf("no accessible repositories found for this GitHub authorization")
}

// ConnectGitHubInstallation links a GitHub App installation ID from the 1-click setup callback.
func (s *ActionService) ConnectGitHubInstallation(ctx context.Context, tenantID string, installationID int64, githubRepo, baseBranch string) (*TenantGitHubConnection, error) {
	if installationID <= 0 {
		return nil, fmt.Errorf("installationId must be positive")
	}
	rawAppID := strings.TrimSpace(os.Getenv("GITHUB_APP_ID"))
	rawKey := strings.TrimSpace(os.Getenv("GITHUB_APP_PRIVATE_KEY"))
	if rawAppID == "" || rawKey == "" {
		return nil, fmt.Errorf("GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY must be configured on ActionService")
	}
	appID, err := strconv.ParseInt(rawAppID, 10, 64)
	if err != nil || appID <= 0 {
		return nil, fmt.Errorf("invalid GITHUB_APP_ID")
	}

	client, err := githubapp.NewClientFromConfig(githubapp.Config{
		AppID:          appID,
		PrivateKey:     rawKey,
		InstallationID: installationID,
	})
	if err != nil {
		return nil, err
	}

	targetRepo, targetBranch, err := s.resolveTargetRepo(ctx, client, true, githubRepo, baseBranch)
	if err != nil {
		return nil, err
	}
	owner, repo, err := parseRepo(targetRepo)
	if err != nil {
		return nil, fmt.Errorf("invalid target repository %q", targetRepo)
	}
	resolvedBranch, repoURL, canPush, err := s.deps.GitHubRepoVerifier(ctx, client, owner, repo, targetBranch)
	if err != nil {
		return nil, err
	}
	if !canPush {
		return nil, fmt.Errorf("GitHub App installation lacks write permission on %s/%s", owner, repo)
	}

	conn := &TenantGitHubConnection{
		TenantID:       tenantID,
		GithubRepo:     owner + "/" + repo,
		BaseBranch:     resolvedBranch,
		AuthMode:       "github-app-installation",
		InstallationID: installationID,
		AppSlug:        strings.TrimSpace(os.Getenv("GITHUB_APP_SLUG")),
		TokenMasked:    fmt.Sprintf("inst:%d", installationID),
		RepoURL:        repoURL,
		ConnectedAt:    time.Now().UTC().Format(time.RFC3339),
		Verified:       true,
		client:         client,
	}
	s.githubMu.Lock()
	s.githubConns[tenantID] = conn
	s.githubMu.Unlock()
	if s.deps.GitHubConnStore != nil {
		_ = s.deps.GitHubConnStore.Save(ctx, conn)
	}
	return cloneGitHubConn(conn), nil
}

// CompleteGitHubOAuth exchanges an OAuth code, verifies push access, and connects the tenant repository.
func (s *ActionService) CompleteGitHubOAuth(ctx context.Context, tenantID, code, redirectURI, githubRepo, baseBranch string) (*TenantGitHubConnection, error) {
	clientID := strings.TrimSpace(os.Getenv("GITHUB_APP_CLIENT_ID"))
	if clientID == "" {
		clientID = strings.TrimSpace(os.Getenv("GITHUB_OAUTH_CLIENT_ID"))
	}
	clientSecret := strings.TrimSpace(os.Getenv("GITHUB_APP_CLIENT_SECRET"))
	if clientSecret == "" {
		clientSecret = strings.TrimSpace(os.Getenv("GITHUB_OAUTH_CLIENT_SECRET"))
	}

	token, err := githubapp.ExchangeOAuthCode(ctx, clientID, clientSecret, code, redirectURI, s.deps.OAuthTokenEndpoint)
	if err != nil {
		return nil, err
	}

	client := githubapp.NewTokenClient(token)
	targetRepo, targetBranch, err := s.resolveTargetRepo(ctx, client, false, githubRepo, baseBranch)
	if err != nil {
		return nil, err
	}
	owner, repo, err := parseRepo(targetRepo)
	if err != nil {
		return nil, fmt.Errorf("invalid target repository %q", targetRepo)
	}
	resolvedBranch, repoURL, canPush, err := s.deps.GitHubRepoVerifier(ctx, client, owner, repo, targetBranch)
	if err != nil {
		return nil, err
	}
	if !canPush {
		return nil, fmt.Errorf("OAuth token lacks write permission on %s/%s", owner, repo)
	}

	conn := &TenantGitHubConnection{
		TenantID:    tenantID,
		GithubRepo:  owner + "/" + repo,
		BaseBranch:  resolvedBranch,
		AuthMode:    "github-oauth",
		TokenMasked: maskToken(token),
		RepoURL:     repoURL,
		ConnectedAt: time.Now().UTC().Format(time.RFC3339),
		Verified:    true,
		client:      client,
	}
	s.githubMu.Lock()
	s.githubConns[tenantID] = conn
	s.githubMu.Unlock()
	if s.deps.GitHubConnStore != nil {
		_ = s.deps.GitHubConnStore.Save(ctx, conn)
	}
	return cloneGitHubConn(conn), nil
}

// ConnectGitHubRepo verifies write access and connects a tenant GitHub repository for real PR creation.
func (s *ActionService) ConnectGitHubRepo(ctx context.Context, tenantID, githubRepo, baseBranch, token string) (*TenantGitHubConnection, error) {
	cleanRepo := strings.TrimSpace(githubRepo)
	owner, repo, err := parseRepo(cleanRepo)
	if err != nil || strings.TrimSpace(owner) == "" || strings.TrimSpace(repo) == "" {
		return nil, fmt.Errorf("invalid githubRepo %q (expected owner/repo)", githubRepo)
	}

	cleanToken := strings.TrimSpace(token)
	var client *github.Client
	authMode := "pat"
	if cleanToken != "" {
		client = githubapp.NewTokenClient(cleanToken)
	} else if !s.deps.LocalStagedPRMode && s.deps.GitHubClient != nil {
		client = s.deps.GitHubClient
		authMode = "github-app"
	} else {
		return nil, fmt.Errorf("github access token (PAT) is required when GITHUB_APP_ID is not configured")
	}

	resolvedBranch, repoURL, canPush, err := s.deps.GitHubRepoVerifier(ctx, client, owner, repo, baseBranch)
	if err != nil {
		return nil, err
	}
	if !canPush {
		return nil, fmt.Errorf("token lacks write access to %s/%s: Contents: Read & Write and Pull requests: Read & Write permissions required", owner, repo)
	}

	conn := &TenantGitHubConnection{
		TenantID:    tenantID,
		GithubRepo:  owner + "/" + repo,
		BaseBranch:  resolvedBranch,
		AuthMode:    authMode,
		TokenMasked: maskToken(cleanToken),
		RepoURL:     repoURL,
		ConnectedAt: time.Now().UTC().Format(time.RFC3339),
		Verified:    true,
		client:      client,
	}
	s.githubMu.Lock()
	s.githubConns[tenantID] = conn
	s.githubMu.Unlock()
	if s.deps.GitHubConnStore != nil {
		_ = s.deps.GitHubConnStore.Save(ctx, conn)
	}
	return cloneGitHubConn(conn), nil
}

// DisconnectGitHubRepo removes a tenant's connected GitHub repository configuration.
func (s *ActionService) DisconnectGitHubRepo(tenantID string) {
	s.githubMu.Lock()
	delete(s.githubConns, tenantID)
	s.githubMu.Unlock()
	if s.deps.GitHubConnStore != nil {
		_ = s.deps.GitHubConnStore.Delete(context.Background(), tenantID)
	}
}

// ModeLabel reports whether ActionService is operating in github-app, per-tenant github-connected, or local-staged-pr mode.
func (s *ActionService) ModeLabel() string {
	if !s.deps.LocalStagedPRMode {
		return "github-app"
	}
	s.githubMu.RLock()
	hasTenantConn := len(s.githubConns) > 0
	s.githubMu.RUnlock()
	if hasTenantConn {
		return "github-connected"
	}
	return "local-staged-pr"
}

func resolveTrustedTenant(header http.Header, bodyTenantID string) (string, error) {
	headerTenantID := strings.TrimSpace(header.Get("X-Tenant-Id"))
	if headerTenantID == "" {
		return "", connect.NewError(connect.CodeUnauthenticated, fmt.Errorf("missing trusted X-Tenant-Id header"))
	}
	if bodyTenantID != "" && bodyTenantID != headerTenantID {
		return "", connect.NewError(connect.CodePermissionDenied, fmt.Errorf("tenant_id mismatch between X-Tenant-Id header and request body"))
	}
	return headerTenantID, nil
}

// Ensure ActionService implements the Connect handler interface.
var _ servicev1connect.ActionServiceHandler = (*ActionService)(nil)

// ProposeIntervention proposes an intervention as a GitHub PR.
// Runs: idempotency check -> allow-list -> diff-review -> Cedar gate -> GitHub PR create -> manifest sign.
func (s *ActionService) ProposeIntervention(
	ctx context.Context,
	req *connect.Request[servicev1.ProposeInterventionRequest],
) (*connect.Response[servicev1.ProposeInterventionResponse], error) {
	msg := req.Msg

	// 1. Validate trusted tenant header & required fields
	tenantID, err := resolveTrustedTenant(req.Header(), msg.TenantId)
	if err != nil {
		return nil, err
	}
	if msg.IdempotencyKey == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, fmt.Errorf("idempotency_key required (CLAUDE.md §8)"))
	}
	if msg.GithubRepo == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, fmt.Errorf("github_repo required"))
	}
	if msg.BaseBranch == "" {
		msg.BaseBranch = "main"
	}

	// 2. Idempotency check
	idemKey := idempotency.IdempotencyKey(tenantID, "cycle", msg.IdempotencyKey, "propose")
	exists, err := s.deps.Idempotency.CheckAndSet(ctx, idemKey, 24*time.Hour)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("idempotency check failed: %w", err))
	}
	if exists {
		// Return existing proposal if found
		s.proposalsMu.RLock()
		existing, ok := s.proposalsByIdem[tenantID+":"+msg.IdempotencyKey]
		s.proposalsMu.RUnlock()
		if ok {
			return existingResponse(existing), nil
		}
		return nil, connect.NewError(connect.CodeAlreadyExists, fmt.Errorf("proposal with idempotency key %s already exists", msg.IdempotencyKey))
	}

	// 3. Extract diff paths + concrete file changes from intervention params
	patch, diffPaths, fileChanges := s.generatePatchAndPaths(msg.Params)

	// 4. Allow-list evaluation (tenant-scoped, default empty/fail-closed; deny-list is platform non-overridable)
	allowConfig := s.deps.AllowListStore.GetConfig(tenantID)
	allowResult := s.deps.AllowListEval.Evaluate(allowConfig, diffPaths)
	if !allowResult.Allowed {
		reason := "Allow-list denied (not explicitly permitted)"
		auditTag := "allowlist_deny: not_allowed"
		if allowResult.DenyMatched != "" {
			reason = "Allow-list denied: " + allowResult.DenyMatched
			auditTag = fmt.Sprintf("allowlist_deny: %s", allowResult.DenyMatched)
		}
		return &connect.Response[servicev1.ProposeInterventionResponse]{
			Msg: &servicev1.ProposeInterventionResponse{
				ProposalId:    "",
				PrUrl:         "",
				DialDecision:  servicev1.DialDecision_DIAL_DECISION_ESCALATION_REFUSED,
				CedarAudit:    []string{auditTag},
				DiffReview:    &servicev1.DiffReviewResult{Blocked: true, Reasons: []string{reason}},
			},
		}, nil
	}

	// 5. Diff-review (rule-based, no LLM) - runs BEFORE Cedar
	diffResult := s.deps.DiffReviewer.Review(patch, "")

	// 6. Dial gate evaluation (three-axis + Cedar two-pass + demote-on-alert)
	dialReq := ledger.DialRequest{
		TenantID:    tenantID,
		Action:      ledger.DialActionPropose,
		AxisCount:   0, // M3-thin: no axes cleared for propose
		BlastRadius: "single_page",
		DialLevel:   "propose",
	}
	dialDecision, dialReasons, _, err := s.deps.DialGateEval.Evaluate(ctx, dialReq)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("dial gate evaluation failed: %w", err))
	}

	cedarAudit := dialReasons

	// 7. Determine dial decision proto
	dialDecisionProto := servicev1.DialDecision_DIAL_DECISION_PROPOSE
	if dialDecision != ledger.DialDecisionAllow {
		dialDecisionProto = servicev1.DialDecision_DIAL_DECISION_ESCALATION_REFUSED
	}

	// If diff-review blocked or dial gate denied, return without creating PR
	if diffResult.Blocked || dialDecision != ledger.DialDecisionAllow {
		reasons := diffResult.Reasons
		if dialDecision != ledger.DialDecisionAllow {
			reasons = append(reasons, "Dial gate denied: policy violation")
		}
		return &connect.Response[servicev1.ProposeInterventionResponse]{
			Msg: &servicev1.ProposeInterventionResponse{
				ProposalId:    "",
				PrUrl:         "",
				DialDecision:  dialDecisionProto,
				CedarAudit:    cedarAudit,
				DiffReview:    toProtoDiffReview(diffResult),
			},
		}, nil
	}

	// 8. Create GitHub PR (per-tenant connected repo OR global GitHub App client OR local Co-pilot staging)
	proposalID := uuid.New().String()
	effectiveRepo := msg.GithubRepo
	effectiveBranch := msg.BaseBranch
	var activeClient *github.Client
	if conn := s.getGitHubConnectionInternal(tenantID); conn != nil && conn.client != nil {
		activeClient = conn.client
		if strings.TrimSpace(effectiveRepo) == "" || strings.TrimSpace(effectiveRepo) == "engenox/demo-site" {
			effectiveRepo = conn.GithubRepo
		}
		if strings.TrimSpace(effectiveBranch) == "" || strings.TrimSpace(msg.GithubRepo) == "engenox/demo-site" {
			effectiveBranch = conn.BaseBranch
		}
	} else if !s.deps.LocalStagedPRMode && s.deps.GitHubClient != nil {
		activeClient = s.deps.GitHubClient
	}

	var prURL string
	if activeClient != nil {
		var prErr error
		prURL, prErr = s.createGitHubPRWithClient(ctx, activeClient, tenantID, effectiveRepo, effectiveBranch, msg, patch, fileChanges, cedarAudit, dialDecisionProto)
		if prErr != nil {
			return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("create PR failed: %w", prErr))
		}
	} else {
		if len(fileChanges) == 0 {
			return nil, connect.NewError(connect.CodeInvalidArgument, fmt.Errorf("cannot stage proposal with zero file changes"))
		}
		shortID := proposalID
		if len(shortID) > 8 {
			shortID = shortID[:8]
		}
		prURL = fmt.Sprintf("local-staged://%s/pull/%s", effectiveRepo, shortID)
	}

	// 9. Generate and persist signed manifest
	intervention := &entityv1.Intervention{
		Id:                     uuid.New().String(),
		TenantId:               tenantID,
		InterventionType:       s.interventionTypeFromParams(msg.Params),
		TargetEntityId:         extractEntityID(msg.Params),
		TargetSurface:          entityv1.Surface_SURFACE_UNSPECIFIED, // thin
		TargetQuery:            "",                                    // thin
		Params:                 msg.Params,
		PredictedUplift:        &entityv1.LiftDistribution{PointEstimate: 0.0, CiLow: 0.0, CiHigh: 0.0}, // thin
		TargetsConflictId:      msg.ConflictId,
		BlastRadius:            policyv1.BlastRadiusBand_BLAST_RADIUS_BAND_SINGLE_PAGE,
	}
	signedManifest, err := s.deps.ManifestGen.Generate(ctx, intervention, patch, "propose", cedarAudit, allowResult.MatchedGlob, policyv1.DialLevel_DIAL_LEVEL_PROPOSE, policyv1.BlastRadiusBand_BLAST_RADIUS_BAND_SINGLE_PAGE)
	if err != nil {
		log.Printf("WARN: manifest generation failed: %v", err)
	} else if err := s.deps.ManifestStore.Save(ctx, signedManifest); err != nil {
		log.Printf("WARN: manifest persistence failed: %v", err)
	}

	// 10. Record proposal (mutex-protected + durable store)
	record := &ProposalRecord{
		ProposalID:     proposalID,
		TenantID:       tenantID,
		IdempotencyKey: msg.IdempotencyKey,
		ConflictID:     msg.ConflictId,
		GithubRepo:     effectiveRepo,
		BaseBranch:     effectiveBranch,
		PRURL:          prURL,
		State:          servicev1.ProposalState_PROPOSAL_STATE_OPEN,
		DialDecision:   dialDecisionProto,
		CedarAudit:     cedarAudit,
		DiffReview:     toProtoDiffReview(diffResult),
		Patch:          patch,
		FilePaths:      diffPaths,
		AllowListGlob:  allowResult.MatchedGlob,
		Manifest:       signedManifest,
		CreatedAt:      time.Now().UTC(),
		UpdatedAt:      time.Now().UTC(),
	}
	s.proposalsMu.Lock()
	s.proposalsByID[proposalID] = record
	s.proposalsByIdem[tenantID+":"+msg.IdempotencyKey] = record
	s.proposalsMu.Unlock()
	s.persistProposal(ctx, msg.IdempotencyKey, record)

	return &connect.Response[servicev1.ProposeInterventionResponse]{
		Msg: &servicev1.ProposeInterventionResponse{
			ProposalId:    proposalID,
			PrUrl:         prURL,
			DialDecision:  dialDecisionProto,
			CedarAudit:    cedarAudit,
			DiffReview:    toProtoDiffReview(diffResult),
		},
	}, nil
}

// GetProposalStatus returns the status of a proposed intervention.
func (s *ActionService) GetProposalStatus(
	ctx context.Context,
	req *connect.Request[servicev1.GetProposalStatusRequest],
) (*connect.Response[servicev1.GetProposalStatusResponse], error) {
	tenantID, err := resolveTrustedTenant(req.Header(), "")
	if err != nil {
		return nil, err
	}

	s.proposalsMu.RLock()
	record, ok := s.proposalsByID[req.Msg.ProposalId]
	s.proposalsMu.RUnlock()
	if (!ok || record.TenantID != tenantID) && s.deps.ProposalStore != nil {
		if loaded, found, dbErr := s.deps.ProposalStore.GetByID(ctx, tenantID, req.Msg.ProposalId); dbErr == nil && found {
			record = loaded
			ok = true
			s.proposalsMu.Lock()
			s.proposalsByID[loaded.ProposalID] = loaded
			s.proposalsMu.Unlock()
		}
	}
	if !ok || record.TenantID != tenantID {
		return nil, connect.NewError(connect.CodeNotFound, fmt.Errorf("proposal %s not found", req.Msg.ProposalId))
	}

	return &connect.Response[servicev1.GetProposalStatusResponse]{
		Msg: &servicev1.GetProposalStatusResponse{
			State:        record.State,
			PrUrl:        record.PRURL,
			DialDecision: record.DialDecision,
			CedarAudit:   record.CedarAudit,
			DiffReview:   record.DiffReview,
			CreatedAt:    timestamppb.New(record.CreatedAt),
			UpdatedAt:    timestamppb.New(record.UpdatedAt),
		},
	}, nil
}

// ListProposals lists proposals for a tenant.
func (s *ActionService) ListProposals(
	ctx context.Context,
	req *connect.Request[servicev1.ListProposalsRequest],
) (*connect.Response[servicev1.ListProposalsResponse], error) {
	tenantID, err := resolveTrustedTenant(req.Header(), req.Msg.TenantId)
	if err != nil {
		return nil, err
	}

	var results []*servicev1.ProposalSummary
	pageSize := int(req.Msg.PageSize)
	if pageSize <= 0 {
		pageSize = 20
	}

	s.proposalsMu.RLock()
	var tenantRecords []*ProposalRecord
	for _, r := range s.proposalsByID {
		if r.TenantID == tenantID {
			tenantRecords = append(tenantRecords, r)
		}
	}
	s.proposalsMu.RUnlock()

	sort.Slice(tenantRecords, func(i, j int) bool {
		if tenantRecords[i].CreatedAt.Equal(tenantRecords[j].CreatedAt) {
			return tenantRecords[i].ProposalID > tenantRecords[j].ProposalID
		}
		return tenantRecords[i].CreatedAt.After(tenantRecords[j].CreatedAt)
	})

	for idx, r := range tenantRecords {
		if idx >= pageSize {
			break
		}
		results = append(results, &servicev1.ProposalSummary{
			ProposalId:   r.ProposalID,
			ConflictId:   r.ConflictID,
			PrUrl:        r.PRURL,
			State:        r.State,
			DialDecision: r.DialDecision,
			CreatedAt:    timestamppb.New(r.CreatedAt),
		})
	}

	return &connect.Response[servicev1.ListProposalsResponse]{
		Msg: &servicev1.ListProposalsResponse{
			Proposals:       results,
			NextPageToken:   "", // thin: no pagination
		},
	}, nil
}

func cloneProposalRecord(r *ProposalRecord) *ProposalRecord {
	if r == nil {
		return nil
	}
	copyRec := *r
	if r.CedarAudit != nil {
		copyRec.CedarAudit = append([]string(nil), r.CedarAudit...)
	}
	if r.FilePaths != nil {
		copyRec.FilePaths = append([]string(nil), r.FilePaths...)
	}
	if r.RolledBackAt != nil {
		t := *r.RolledBackAt
		copyRec.RolledBackAt = &t
	}
	return &copyRec
}

// ListProposalRecords returns tenant-scoped proposal records ordered newest-first.
func (s *ActionService) ListProposalRecords(tenantID string, limit int) []*ProposalRecord {
	if limit <= 0 {
		limit = 50
	}
	if s.deps.ProposalStore != nil {
		if dbRows, err := s.deps.ProposalStore.ListByTenant(context.Background(), tenantID, limit); err == nil && len(dbRows) > 0 {
			s.proposalsMu.Lock()
			for _, rec := range dbRows {
				if rec != nil && rec.ProposalID != "" {
					if _, exists := s.proposalsByID[rec.ProposalID]; !exists {
						s.proposalsByID[rec.ProposalID] = rec
					}
				}
			}
			s.proposalsMu.Unlock()
		}
	}
	s.proposalsMu.RLock()
	var tenantRecords []*ProposalRecord
	for _, r := range s.proposalsByID {
		if r.TenantID == tenantID {
			tenantRecords = append(tenantRecords, cloneProposalRecord(r))
		}
	}
	s.proposalsMu.RUnlock()

	sort.Slice(tenantRecords, func(i, j int) bool {
		if tenantRecords[i].CreatedAt.Equal(tenantRecords[j].CreatedAt) {
			return tenantRecords[i].ProposalID > tenantRecords[j].ProposalID
		}
		return tenantRecords[i].CreatedAt.After(tenantRecords[j].CreatedAt)
	})
	if len(tenantRecords) > limit {
		tenantRecords = tenantRecords[:limit]
	}
	return tenantRecords
}

// GetProposalRecord fetches a single tenant-scoped proposal record.
func (s *ActionService) GetProposalRecord(tenantID, proposalID string) (*ProposalRecord, bool) {
	s.proposalsMu.RLock()
	r, ok := s.proposalsByID[proposalID]
	s.proposalsMu.RUnlock()
	if (!ok || r.TenantID != tenantID) && s.deps.ProposalStore != nil {
		if loaded, found, dbErr := s.deps.ProposalStore.GetByID(context.Background(), tenantID, proposalID); dbErr == nil && found {
			s.proposalsMu.Lock()
			s.proposalsByID[loaded.ProposalID] = loaded
			s.proposalsMu.Unlock()
			return cloneProposalRecord(loaded), true
		}
	}
	if !ok || r.TenantID != tenantID {
		return nil, false
	}
	return cloneProposalRecord(r), true
}

func parseGitHubPRURL(prURL string) (owner, repo string, number int, ok bool) {
	parsed, err := url.Parse(strings.TrimSpace(prURL))
	if err != nil || (parsed.Scheme != "https" && parsed.Scheme != "http") {
		return "", "", 0, false
	}
	parts := strings.Split(strings.Trim(parsed.Path, "/"), "/")
	if len(parts) < 4 || parts[2] != "pull" {
		return "", "", 0, false
	}
	num, err := strconv.Atoi(parts[3])
	if err != nil || num <= 0 {
		return "", "", 0, false
	}
	return parts[0], parts[1], num, true
}

func (s *ActionService) clientForTenantPR(tenantID string) *github.Client {
	if conn := s.getGitHubConnectionInternal(tenantID); conn != nil && conn.client != nil {
		return conn.client
	}
	if !s.deps.LocalStagedPRMode && s.deps.GitHubClient != nil {
		return s.deps.GitHubClient
	}
	return nil
}

// MergeProposal executes the human merge sync boundary (12 §6, 26 §6): OPEN -> MERGED.
// In MVP Co-pilot mode, Engenox NEVER calls GitHub Merge API on the customer's behalf;
// for real GitHub PRs, it checks GitHub PR status and syncs MERGED state once the customer
// has merged the PR directly in GitHub.
func (s *ActionService) MergeProposal(ctx context.Context, tenantID, proposalID string) (*ProposalRecord, error) {
	s.proposalsMu.RLock()
	r, ok := s.proposalsByID[proposalID]
	if !ok || r.TenantID != tenantID {
		s.proposalsMu.RUnlock()
		return nil, ErrProposalNotFound
	}
	if r.State != servicev1.ProposalState_PROPOSAL_STATE_OPEN {
		stateStr := r.State.String()
		s.proposalsMu.RUnlock()
		return nil, fmt.Errorf("%w: cannot merge proposal in state %s", ErrInvalidStateTransition, stateStr)
	}
	prURL := r.PRURL
	s.proposalsMu.RUnlock()

	var realSHA string
	if owner, repo, prNum, isGH := parseGitHubPRURL(prURL); isGH {
		if ghClient := s.clientForTenantPR(tenantID); ghClient != nil {
			pr, _, err := ghClient.PullRequests.Get(ctx, owner, repo, prNum)
			if err != nil {
				return nil, fmt.Errorf("github PR #%d status lookup failed: %w", prNum, err)
			}
			if !pr.GetMerged() {
				return nil, fmt.Errorf("co-pilot policy: Engenox does not auto-merge PRs — review and merge PR #%d on GitHub first, then sync status", prNum)
			}
			realSHA = strings.TrimSpace(pr.GetMergeCommitSHA())
		}
	}

	s.proposalsMu.Lock()
	r, ok = s.proposalsByID[proposalID]
	if !ok || r.TenantID != tenantID {
		s.proposalsMu.Unlock()
		return nil, ErrProposalNotFound
	}
	if r.State != servicev1.ProposalState_PROPOSAL_STATE_OPEN {
		stateStr := r.State.String()
		s.proposalsMu.Unlock()
		return nil, fmt.Errorf("%w: cannot merge proposal in state %s", ErrInvalidStateTransition, stateStr)
	}

	if realSHA != "" {
		r.MergeCommitSHA = realSHA
	} else {
		shortID := proposalID
		if len(shortID) > 8 {
			shortID = shortID[:8]
		}
		commitInput := fmt.Sprintf("%s:%s:%s:%d", tenantID, proposalID, r.PRURL, time.Now().UTC().UnixNano())
		sum := sha256.Sum256([]byte(commitInput))
		r.MergeCommitSHA = fmt.Sprintf("local-merge-%s-%s", shortID, hex.EncodeToString(sum[:6]))
	}
	r.State = servicev1.ProposalState_PROPOSAL_STATE_MERGED
	r.UpdatedAt = time.Now().UTC()
	snapshot := cloneProposalRecord(r)
	idemKey := r.IdempotencyKey
	s.proposalsMu.Unlock()
	s.persistProposal(ctx, idemKey, snapshot)
	return snapshot, nil
}

// RejectProposal closes an open proposal without merging: OPEN -> CLOSED.
// For real GitHub PRs, closes the pull request on GitHub as well.
func (s *ActionService) RejectProposal(ctx context.Context, tenantID, proposalID, reason string) (*ProposalRecord, error) {
	s.proposalsMu.RLock()
	r, ok := s.proposalsByID[proposalID]
	if !ok || r.TenantID != tenantID {
		s.proposalsMu.RUnlock()
		return nil, ErrProposalNotFound
	}
	if r.State != servicev1.ProposalState_PROPOSAL_STATE_OPEN {
		stateStr := r.State.String()
		s.proposalsMu.RUnlock()
		return nil, fmt.Errorf("%w: cannot reject proposal in state %s", ErrInvalidStateTransition, stateStr)
	}
	prURL := r.PRURL
	s.proposalsMu.RUnlock()

	if owner, repo, prNum, isGH := parseGitHubPRURL(prURL); isGH {
		if ghClient := s.clientForTenantPR(tenantID); ghClient != nil {
			_, _, err := ghClient.PullRequests.Edit(ctx, owner, repo, prNum, &github.PullRequest{
				State: github.String("closed"),
			})
			if err != nil {
				return nil, fmt.Errorf("github PR #%d close failed: %w", prNum, err)
			}
		}
	}

	s.proposalsMu.Lock()
	r, ok = s.proposalsByID[proposalID]
	if !ok || r.TenantID != tenantID {
		s.proposalsMu.Unlock()
		return nil, ErrProposalNotFound
	}
	if r.State != servicev1.ProposalState_PROPOSAL_STATE_OPEN {
		s.proposalsMu.Unlock()
		return nil, fmt.Errorf("%w: cannot reject proposal in state %s", ErrInvalidStateTransition, r.State.String())
	}

	if strings.TrimSpace(reason) == "" {
		reason = "Rejected by human reviewer"
	}
	r.State = servicev1.ProposalState_PROPOSAL_STATE_CLOSED
	r.RejectReason = strings.TrimSpace(reason)
	r.UpdatedAt = time.Now().UTC()
	snapshot := cloneProposalRecord(r)
	idemKey := r.IdempotencyKey
	s.proposalsMu.Unlock()
	s.persistProposal(ctx, idemKey, snapshot)
	return snapshot, nil
}

// RollbackProposal executes a mechanical rollback using the pre-staged manifest rollback hash
// and atomically logs a safety-valve demotion on the Dial Ledger (12 §7).
// For open GitHub PRs, it closes the PR on GitHub; for merged GitHub PRs, it opens a real Revert PR.
func (s *ActionService) RollbackProposal(ctx context.Context, tenantID, proposalID, reason string) (*ProposalRecord, error) {
	s.proposalsMu.RLock()
	r, ok := s.proposalsByID[proposalID]
	if !ok || r.TenantID != tenantID {
		s.proposalsMu.RUnlock()
		return nil, ErrProposalNotFound
	}
	if r.State != servicev1.ProposalState_PROPOSAL_STATE_OPEN && r.State != servicev1.ProposalState_PROPOSAL_STATE_MERGED {
		stateStr := r.State.String()
		s.proposalsMu.RUnlock()
		return nil, fmt.Errorf("%w: cannot rollback proposal in state %s", ErrInvalidStateTransition, stateStr)
	}
	if r.Manifest == nil || strings.TrimSpace(r.Manifest.RollbackPatch) == "" {
		s.proposalsMu.RUnlock()
		return nil, ErrRollbackUnavailable
	}
	prURL := r.PRURL
	wasMerged := r.State == servicev1.ProposalState_PROPOSAL_STATE_MERGED
	baseBranch := r.BaseBranch
	filePaths := append([]string(nil), r.FilePaths...)
	rollbackHash := r.Manifest.RollbackHash()
	rollbackPatch := r.Manifest.RollbackPatch
	s.proposalsMu.RUnlock()

	if strings.TrimSpace(reason) == "" {
		reason = "Mechanical rollback triggered via pre-staged rollback hash"
	}

	var rollbackPRURL string
	if owner, repo, prNum, isGH := parseGitHubPRURL(prURL); isGH {
		if ghClient := s.clientForTenantPR(tenantID); ghClient != nil {
			pr, _, err := ghClient.PullRequests.Get(ctx, owner, repo, prNum)
			if err != nil {
				return nil, fmt.Errorf("github PR #%d lookup failed during rollback: %w", prNum, err)
			}
			if !pr.GetMerged() && !wasMerged {
				_, _, closeErr := ghClient.PullRequests.Edit(ctx, owner, repo, prNum, &github.PullRequest{
					State: github.String("closed"),
				})
				if closeErr != nil {
					return nil, fmt.Errorf("github PR #%d close failed during rollback: %w", prNum, closeErr)
				}
			} else {
				revURL, revErr := s.createGitHubRevertPRWithClient(ctx, ghClient, owner, repo, baseBranch, proposalID, prNum, filePaths, rollbackHash, rollbackPatch, reason)
				if revErr != nil {
					return nil, fmt.Errorf("github revert PR failed for PR #%d: %w", prNum, revErr)
				}
				rollbackPRURL = revURL
			}
		}
	}

	now := time.Now().UTC()
	s.proposalsMu.Lock()
	r, ok = s.proposalsByID[proposalID]
	if !ok || r.TenantID != tenantID {
		s.proposalsMu.Unlock()
		return nil, ErrProposalNotFound
	}
	r.State = servicev1.ProposalState_PROPOSAL_STATE_CLOSED
	r.RolledBackAt = &now
	r.RollbackReason = strings.TrimSpace(reason)
	r.RollbackHashApplied = rollbackHash
	if rollbackPRURL != "" {
		r.RollbackPRURL = rollbackPRURL
	}
	r.UpdatedAt = now
	snapshot := cloneProposalRecord(r)
	idemKey := r.IdempotencyKey
	s.proposalsMu.Unlock()
	s.persistProposal(ctx, idemKey, snapshot)

	if s.deps.DialGateEval != nil {
		_, _, _, _ = s.deps.DialGateEval.Evaluate(ctx, ledger.DialRequest{
			TenantID:    tenantID,
			Action:      ledger.DialActionDemote,
			AxisCount:   0,
			BlastRadius: "single_page",
			DialLevel:   "propose",
		})
	}

	return snapshot, nil
}

func (s *ActionService) createGitHubRevertPRWithClient(
	ctx context.Context,
	ghClient *github.Client,
	owner, repo, baseBranch, proposalID string,
	originalPRNum int,
	filePaths []string,
	rollbackHash, rollbackPatch, reason string,
) (string, error) {
	branchTarget := strings.TrimSpace(baseBranch)
	if branchTarget == "" {
		branchTarget = "main"
	}
	baseRef, _, err := ghClient.Git.GetRef(ctx, owner, repo, fmt.Sprintf("refs/heads/%s", branchTarget))
	if err != nil {
		baseRef, _, err = ghClient.Git.GetRef(ctx, owner, repo, "refs/heads/main")
		if err != nil {
			return "", fmt.Errorf("get base ref: %w", err)
		}
		branchTarget = "main"
	}

	shortID := proposalID
	if len(shortID) > 8 {
		shortID = shortID[:8]
	}
	revertBranch := fmt.Sprintf("engenox/rollback-%s", shortID)
	_, _, err = ghClient.Git.CreateRef(ctx, owner, repo, &github.Reference{
		Ref:    github.String("refs/heads/" + revertBranch),
		Object: &github.GitObject{SHA: baseRef.Object.SHA},
	})
	if err != nil {
		return "", fmt.Errorf("create revert branch: %w", err)
	}

	committed := false
	for _, fp := range filePaths {
		if strings.TrimSpace(fp) == "" {
			continue
		}
		existing, _, _, getErr := ghClient.Repositories.GetContents(ctx, owner, repo, fp, &github.RepositoryContentGetOptions{Ref: branchTarget})
		if getErr == nil && existing != nil {
			_, _, delErr := ghClient.Repositories.DeleteFile(ctx, owner, repo, fp, &github.RepositoryContentFileOptions{
				Message: github.String(fmt.Sprintf("[Engenox Rollback] Revert %s (PR #%d)", fp, originalPRNum)),
				SHA:     existing.SHA,
				Branch:  github.String(revertBranch),
			})
			if delErr != nil {
				return "", fmt.Errorf("revert file %s: %w", fp, delErr)
			}
			committed = true
		}
	}

	if !committed {
		recordPath := fmt.Sprintf("rollback-%s.patch", shortID)
		_, _, _, existingErr := ghClient.Repositories.GetContents(ctx, owner, repo, recordPath, &github.RepositoryContentGetOptions{Ref: branchTarget})
		opts := &github.RepositoryContentFileOptions{
			Message: github.String(fmt.Sprintf("[Engenox Rollback] Record mechanical revert for PR #%d", originalPRNum)),
			Content: []byte(rollbackPatch),
			Branch:  github.String(revertBranch),
		}
		if existingErr == nil {
			if existingFile, _, _, _ := ghClient.Repositories.GetContents(ctx, owner, repo, recordPath, &github.RepositoryContentGetOptions{Ref: branchTarget}); existingFile != nil {
				opts.SHA = existingFile.SHA
			}
		}
		if _, _, createErr := ghClient.Repositories.CreateFile(ctx, owner, repo, recordPath, opts); createErr != nil {
			return "", fmt.Errorf("commit rollback patch record: %w", createErr)
		}
	}

	prBody := fmt.Sprintf(
		"## Engenox Mechanical Rollback\n\n- Reverts PR #%d\n- Rollback SHA-256: `%s`\n- Reason: %s\n",
		originalPRNum,
		rollbackHash,
		reason,
	)
	pr, _, err := ghClient.PullRequests.Create(ctx, owner, repo, &github.NewPullRequest{
		Title: github.String(fmt.Sprintf("[Engenox Rollback] Revert PR #%d (%s)", originalPRNum, shortID)),
		Head:  github.String(revertBranch),
		Base:  github.String(branchTarget),
		Body:  github.String(prBody),
	})
	if err != nil {
		return "", fmt.Errorf("create revert PR: %w", err)
	}
	return pr.GetHTMLURL(), nil
}

// PublicKeyHex returns the hex-encoded Ed25519 public key used to verify manifests.
func (s *ActionService) PublicKeyHex() string {
	if len(s.deps.SigningKey) == 0 {
		return ""
	}
	if pub, ok := s.deps.SigningKey.Public().(ed25519.PublicKey); ok {
		return hex.EncodeToString(pub)
	}
	return ""
}

// VerifyManifest verifies a manifest's Ed25519 signature against the service public key.
func (s *ActionService) VerifyManifest(m *manifest.Manifest) bool {
	if m == nil || len(s.deps.SigningKey) == 0 {
		return false
	}
	pub, ok := s.deps.SigningKey.Public().(ed25519.PublicKey)
	if !ok {
		return false
	}
	return m.Verify(pub)
}

type fileChange struct {
	Path    string
	Content string
}

func writeAddedDiffHunk(diff *strings.Builder, filePath, content string, isNewFile bool) {
	normalized := strings.ReplaceAll(content, "\r\n", "\n")
	normalized = strings.ReplaceAll(normalized, "\r", "\n")
	normalized = strings.TrimSuffix(normalized, "\n")
	lines := strings.Split(normalized, "\n")

	diff.WriteString(fmt.Sprintf("diff --git a/%s b/%s\n", filePath, filePath))
	if isNewFile {
		diff.WriteString("--- /dev/null\n")
	} else {
		diff.WriteString(fmt.Sprintf("--- a/%s\n", filePath))
	}
	diff.WriteString(fmt.Sprintf("+++ b/%s\n", filePath))
	diff.WriteString(fmt.Sprintf("@@ -0,0 +1,%d @@\n", len(lines)))
	for _, line := range lines {
		diff.WriteString("+" + line + "\n")
	}
}

// generatePatchAndPaths creates a unified diff and concrete file payloads from intervention params.
func (s *ActionService) generatePatchAndPaths(params *entityv1.InterventionParams) (string, []string, []fileChange) {
	var paths []string
	var files []fileChange
	var diff strings.Builder

	if params == nil {
		return "", nil, nil
	}

	switch p := params.Params.(type) {
	case *entityv1.InterventionParams_SchemaJsonLd:
		paths = []string{"schema.jsonld"}
		files = []fileChange{{Path: "schema.jsonld", Content: p.SchemaJsonLd}}
		writeAddedDiffHunk(&diff, "schema.jsonld", p.SchemaJsonLd, true)
	case *entityv1.InterventionParams_ContentBrief:
		paths = []string{"content-brief.md"}
		files = []fileChange{{Path: "content-brief.md", Content: p.ContentBrief}}
		writeAddedDiffHunk(&diff, "content-brief.md", p.ContentBrief, true)
	case *entityv1.InterventionParams_BrandCardField:
		filePath := fmt.Sprintf("brand-card/%s.json", p.BrandCardField.EntityId)
		paths = []string{filePath}
		payload := fmt.Sprintf(`{"entity_id":%q,"field":%q,"old_value":%q,"new_value":%q}`,
			p.BrandCardField.EntityId, p.BrandCardField.Field, p.BrandCardField.OldValue, p.BrandCardField.NewValue)
		files = []fileChange{{Path: filePath, Content: payload}}
		diff.WriteString(fmt.Sprintf("diff --git a/%s b/%s\n", filePath, filePath))
		diff.WriteString(fmt.Sprintf("--- a/%s\n", filePath))
		diff.WriteString(fmt.Sprintf("+++ b/%s\n", filePath))
		diff.WriteString(fmt.Sprintf("@@ -1 +1 @@\n-%s\n+%s\n", p.BrandCardField.OldValue, p.BrandCardField.NewValue))
	}

	return diff.String(), paths, files
}

// createGitHubPR commits intervention files to a branch and opens a GitHub PR using the default client.
func (s *ActionService) createGitHubPR(
	ctx context.Context,
	tenantID string,
	req *servicev1.ProposeInterventionRequest,
	patch string,
	files []fileChange,
	cedarAudit []string,
	dialDecision servicev1.DialDecision,
) (string, error) {
	return s.createGitHubPRWithClient(ctx, s.deps.GitHubClient, tenantID, req.GithubRepo, req.BaseBranch, req, patch, files, cedarAudit, dialDecision)
}

func (s *ActionService) createGitHubPRWithClient(
	ctx context.Context,
	ghClient *github.Client,
	tenantID string,
	targetRepo string,
	targetBaseBranch string,
	req *servicev1.ProposeInterventionRequest,
	patch string,
	files []fileChange,
	cedarAudit []string,
	dialDecision servicev1.DialDecision,
) (string, error) {
	if ghClient == nil {
		return "", fmt.Errorf("github client unavailable")
	}
	if len(files) == 0 {
		return "", fmt.Errorf("refusing to open empty PR with zero file changes")
	}

	// Get intervention type name for PR title
	interventionTypeName := s.interventionTypeNameFromParams(req.Params)
	Title := fmt.Sprintf("[Engenox] Intervention: %s (idem:%s)", interventionTypeName, req.IdempotencyKey)
	Body := s.buildPRBody(tenantID, req, patch, cedarAudit, dialDecision)

	// Parse owner/repo from targetRepo (format: "owner/repo")
	owner, repo, err := parseRepo(targetRepo)
	if err != nil {
		return "", fmt.Errorf("parse repo: %w", err)
	}

	if strings.TrimSpace(targetBaseBranch) == "" {
		targetBaseBranch = "main"
	}

	// Create branch
	branchName := fmt.Sprintf("engenox-intervention-%s", uuid.New().String()[:8])

	// Get base branch ref
	baseRef, _, err := ghClient.Git.GetRef(ctx, owner, repo, fmt.Sprintf("refs/heads/%s", targetBaseBranch))
	if err != nil {
		// Try main
		baseRef, _, err = ghClient.Git.GetRef(ctx, owner, repo, "refs/heads/main")
		if err != nil {
			return "", fmt.Errorf("get base ref: %w", err)
		}
	}

	// Create new branch
	newRef := &github.Reference{
		Ref: github.String(fmt.Sprintf("refs/heads/%s", branchName)),
		Object: &github.GitObject{
			SHA: baseRef.Object.SHA,
		},
	}
	_, _, err = ghClient.Git.CreateRef(ctx, owner, repo, newRef)
	if err != nil {
		return "", fmt.Errorf("create branch: %w", err)
	}

	// Commit each file change to the intervention branch before opening the PR
	for _, f := range files {
		commitMsg := fmt.Sprintf("[Engenox] %s (idem:%s)", f.Path, req.IdempotencyKey)
		existing, _, resp, err := ghClient.Repositories.GetContents(
			ctx,
			owner,
			repo,
			f.Path,
			&github.RepositoryContentGetOptions{Ref: branchName},
		)
		if err == nil && existing != nil {
			_, _, err = ghClient.Repositories.UpdateFile(ctx, owner, repo, f.Path, &github.RepositoryContentFileOptions{
				Message: github.String(commitMsg),
				Content: []byte(f.Content),
				SHA:     existing.SHA,
				Branch:  github.String(branchName),
			})
			if err != nil {
				return "", fmt.Errorf("update file %s: %w", f.Path, err)
			}
			continue
		}
		if resp != nil && resp.StatusCode == http.StatusNotFound || existing == nil {
			_, _, err = ghClient.Repositories.CreateFile(ctx, owner, repo, f.Path, &github.RepositoryContentFileOptions{
				Message: github.String(commitMsg),
				Content: []byte(f.Content),
				Branch:  github.String(branchName),
			})
			if err != nil {
				return "", fmt.Errorf("create file %s: %w", f.Path, err)
			}
			continue
		}
		return "", fmt.Errorf("inspect file %s: %w", f.Path, err)
	}

	pr := &github.NewPullRequest{
		Title: github.String(Title),
		Head:  github.String(branchName),
		Base:  github.String(targetBaseBranch),
		Body:  github.String(Body),
	}

	createdPR, _, err := ghClient.PullRequests.Create(ctx, owner, repo, pr)
	if err != nil {
		return "", fmt.Errorf("create PR: %w", err)
	}

	return createdPR.GetHTMLURL(), nil
}

// parseRepo splits "owner/repo" into owner and repo.
func parseRepo(fullRepo string) (string, string, error) {
	parts := strings.Split(fullRepo, "/")
	if len(parts) != 2 {
		return "", "", fmt.Errorf("invalid repo format: %s (expected owner/repo)", fullRepo)
	}
	return parts[0], parts[1], nil
}

func (s *ActionService) buildPRBody(tenantID string, req *servicev1.ProposeInterventionRequest, patch string, cedarAudit []string, dialDecision servicev1.DialDecision) string {
	var b strings.Builder
	b.WriteString("## Engenox Intervention Proposal\n\n")
	b.WriteString(fmt.Sprintf("**Tenant:** %s\n", tenantID))
	b.WriteString(fmt.Sprintf("**Conflict ID:** %s\n", req.ConflictId))
	b.WriteString(fmt.Sprintf("**Dial Decision:** %s\n\n", dialDecision.String()))

	b.WriteString("### Proposed Changes\n\n")
	b.WriteString("```diff\n")
	b.WriteString(patch)
	b.WriteString("\n```\n\n")

	b.WriteString("### Cedar Audit Trail\n\n")
	for _, audit := range cedarAudit {
		b.WriteString(fmt.Sprintf("- %s\n", audit))
	}

	b.WriteString("\n---\n*This PR was proposed by the Engenox Action layer. The dial is at `propose` — you merge this PR when ready.*")
	return b.String()
}

func (s *ActionService) interventionTypeFromParams(params *entityv1.InterventionParams) entityv1.InterventionType {
	switch params.Params.(type) {
	case *entityv1.InterventionParams_SchemaJsonLd:
		return entityv1.InterventionType_INTERVENTION_TYPE_ADD_SCHEMA_ELEMENT
	case *entityv1.InterventionParams_ContentBrief:
		return entityv1.InterventionType_INTERVENTION_TYPE_ADD_CONTENT_BRIEF
	case *entityv1.InterventionParams_BrandCardField:
		return entityv1.InterventionType_INTERVENTION_TYPE_FIX_BRAND_CARD_FIELD
	}
	return entityv1.InterventionType_INTERVENTION_TYPE_UNSPECIFIED
}

func (s *ActionService) interventionTypeNameFromParams(params *entityv1.InterventionParams) string {
	switch params.Params.(type) {
	case *entityv1.InterventionParams_SchemaJsonLd:
		return "schema_json_ld"
	case *entityv1.InterventionParams_ContentBrief:
		return "content_brief"
	case *entityv1.InterventionParams_BrandCardField:
		return "brand_card_field"
	}
	return "unknown"
}

func extractEntityID(params *entityv1.InterventionParams) string {
	if p, ok := params.Params.(*entityv1.InterventionParams_BrandCardField); ok {
		return p.BrandCardField.EntityId
	}
	return ""
}

func toProtoDiffReview(r diffreview.ReviewResult) *servicev1.DiffReviewResult {
	return &servicev1.DiffReviewResult{
		Blocked:       r.Blocked,
		Reasons:       r.Reasons,
		MatchedGlob:   r.MatchedGlob,
	}
}

func existingResponse(r *ProposalRecord) *connect.Response[servicev1.ProposeInterventionResponse] {
	return &connect.Response[servicev1.ProposeInterventionResponse]{
		Msg: &servicev1.ProposeInterventionResponse{
			ProposalId:    r.ProposalID,
			PrUrl:         r.PRURL,
			DialDecision:  r.DialDecision,
			CedarAudit:    r.CedarAudit,
			DiffReview:    r.DiffReview,
		},
	}
}

// UnaryLoggingInterceptor logs gRPC requests.
func UnaryLoggingInterceptor(ctx context.Context, req interface{}, info *grpc.UnaryServerInfo, handler grpc.UnaryHandler) (interface{}, error) {
	start := time.Now()
	resp, err := handler(ctx, req)
	log.Printf("[action] %s duration=%v err=%v", info.FullMethod, time.Since(start), err)
	return resp, err
}