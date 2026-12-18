// internal/server/server.go — PerceptionService implementation (T14 exemplar).
//
// Implements the gRPC contract for probing surfaces and writing assertions.
// M5-thin: ProbeSurface calls gateway.Extract, probes all 5 surfaces with fan-out,
// writes via kg.AssertionStore. Connectors + consent ledger + refresh hook wired.
// M3-thin: REAL ConnectRPC call to gateway.Extract seam (replaces synthetic stub).
//
// Cites: 11 §3 (Extract seam), 13 §2/§3 (KG store port), 25 §3 M5,
//        ADR-0007 (thin column: mechanism preserved, substrate swapped).

package server

import (
	"context"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"connectrpc.com/connect"
	entityv1 "github.com/engenox/contracts/generated/go/engenox/entity/v1"
	eventv1 "github.com/engenox/contracts/generated/go/engenox/event/v1"
	servicev1 "github.com/engenox/contracts/generated/go/engenox/service/v1"
	servicev1connect "github.com/engenox/contracts/generated/go/engenox/service/v1/servicev1connect"
	engkg "github.com/engenox/kg"
	"github.com/engenox/perception/internal/consent"
	"github.com/engenox/perception/internal/connector"
	"github.com/engenox/perception/internal/crawler"
	"github.com/engenox/perception/internal/pixel"
	"github.com/engenox/perception/internal/probe"
	"github.com/engenox/perception/internal/refresh"
	"github.com/jackc/pgx/v5/pgxpool"
	"google.golang.org/protobuf/types/known/timestamppb"
)

type perceptionServer struct {
	kg            engkg.AssertionStore
	entities      *engkg.EntityRepository
	gatewayAddr   string
	gatewayClient servicev1connect.GatewayServiceClient

	// M5-thin additions
	scheduler     *probe.ProbeScheduler
	obsStore      *probe.ObservationStore
	conflictStore *probe.ConflictStore
	probeRunner   *probe.ProbeRunner
	consentLedger  *consent.ConsentLedger
	connectorReg   *connector.ConnectorRegistry
	connectorStore *connector.ConnectorConfigStore
	refreshHook    *refresh.RefreshHook
	pixelStore    *pixel.Store
	pgPool        *pgxpool.Pool
	storageMode   string
	probeHistory  []ProbeHistoryEntry
	historyMu     sync.Mutex
}

type ProbeHistoryEntry struct {
	ProbeID     string
	TenantID    string
	Surface     entityv1.Surface
	QueriedAt   time.Time
	Assertions  int
	Success     bool
	Error       string
}

func New() *perceptionServer {
	httpClient := &http.Client{
		Timeout: 30 * time.Second,
	}
	gatewayAddr := getEnv("GATEWAY_ADDR", "http://localhost:8080")
	gatewayClient := servicev1connect.NewGatewayServiceClient(httpClient, gatewayAddr)

	var kgStore engkg.AssertionStore = engkg.NewInMemoryAssertionStore()
	storageMode := "local-disk"
	var pgPool *pgxpool.Pool

	if dbURL := strings.TrimSpace(os.Getenv("DATABASE_URL")); dbURL != "" && !isTestBinary() {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		if pool, err := engkg.OpenPostgresPool(ctx, dbURL); err != nil {
			log.Printf("[perception] WARN: DATABASE_URL unreachable (%v); using local-disk persistence", err)
		} else if schemaErr := engkg.ApplyPersistenceSchema(ctx, pool); schemaErr != nil {
			log.Printf("[perception] WARN: schema bootstrap failed (%v); using local-disk persistence", schemaErr)
			pool.Close()
		} else {
			pgPool = pool
			kgStore = engkg.NewPostgresAssertionStore(pgPool)
			storageMode = "postgres"
			log.Printf("[perception] Connected to Postgres + RLS persistence")
		}
		cancel()
	}

	kgPersistPath := resolveKGDataPath()
	if pgPool != nil {
		kgPersistPath = ""
	}
	entities := engkg.NewEntityRepository(kgStore, kgPersistPath)
	if pgPool != nil {
		entities.SetPostgresPool(context.Background(), pgPool)
	}

	// M5-thin: Persistent Consent ledger with founder cohort (do not overwrite existing persisted choices)
	consentLedger := consent.NewConsentLedgerWithPersistence(resolveConsentDataPath())
	if pgPool != nil {
		consentLedger.SetPostgresPool(pgPool)
	}
	if !consentLedger.HasTenantRecords("tenant-founder-1") {
		if err := consentLedger.SeedFixtureCohort(); err != nil {
			log.Printf("seed fixture cohort: %v", err)
		}
	}
	if !consentLedger.HasTenantRecords("tenant-a") {
		consent.SeedTestConsents(consentLedger)
	}

	// M5-thin: Connector registry with 7 stub connectors
	connectorReg := connector.NewConnectorRegistry()
	connectorReg.Register(connector.NewAhrefsConnector(connector.Config{RateLimit: connector.DefaultRateLimitConfig()}))
	connectorReg.Register(connector.NewSemrushConnector(connector.Config{RateLimit: connector.DefaultRateLimitConfig()}))
	connectorReg.Register(connector.NewGSCConnector(connector.Config{RateLimit: connector.DefaultRateLimitConfig()}))
	connectorReg.Register(connector.NewGA4Connector(connector.Config{RateLimit: connector.DefaultRateLimitConfig()}))
	connectorReg.Register(connector.NewCDNConnector(connector.Config{RateLimit: connector.DefaultRateLimitConfig()}))
	connectorReg.Register(connector.NewGitConnector(connector.Config{RateLimit: connector.DefaultRateLimitConfig()}))
	connectorReg.Register(connector.NewCMSConnector(connector.Config{RateLimit: connector.DefaultRateLimitConfig()}))

	connectorStore := connector.NewConnectorConfigStore(resolveConnectorsDataPath())
	if pgPool != nil {
		connectorStore.SetPostgresPool(context.Background(), pgPool)
	}

	// M5-thin: Probe scheduler + workers (pass Gateway URL for Extract seam)
	workers := probe.AllWorkers()
	scheduler := probe.NewProbeScheduler(
		probe.DefaultSchedulerConfig(),
		workers,
		kgStore,
		gatewayAddr,
	)
	obsStore := probe.NewObservationStoreWithPersistence(500, resolveProbesDataPath())
	conflictStore := probe.NewConflictStoreWithPersistence(500, resolveConflictsDataPath())
	if pgPool != nil {
		obsStore.SetPostgresPool(pgPool)
		conflictStore.SetPostgresPool(pgPool)
	}
	grounding := probe.NewWebGroundingEngine(crawler.DefaultConfig())
	probeRunner := probe.NewProbeRunner(scheduler, grounding, obsStore)
	probeRunner.SetConflictStore(conflictStore)
	probeRunner.SetConsentChecker(func(tenantID string, surface entityv1.Surface) probe.ConsentDecision {
		status := consentLedger.GetStatus(tenantID, surface)
		allowed, strat, reason := consentLedger.ValidateProbe(tenantID, surface)
		if status == consent.ConsentStatusRevoked {
			return probe.ConsentDecision{
				Allowed:  false,
				Revoked:  true,
				Status:   string(status),
				Strategy: entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_OBSERVATIONAL,
				Reason:   reason,
			}
		}
		if allowed {
			return probe.ConsentDecision{
				Allowed:  true,
				Revoked:  false,
				Status:   string(status),
				Strategy: strat,
			}
		}
		return probe.ConsentDecision{
			Allowed:  false,
			Revoked:  false,
			Status:   string(status),
			Strategy: entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_OBSERVATIONAL,
			Reason:   reason,
		}
	})

	// M5-thin: Refresh hook (calls measurement service for foreign change detection)
	refreshHook := refresh.NewRefreshHook(refresh.RefreshHookConfig{
		MeasurementURL:   "http://localhost:8083",
		CheckInterval:    15 * time.Minute,
		SeriesWindow:     30,
		TriggerOnWarning: true,
		Scheduler:        scheduler,
	})
	if os.Getenv("ENABLE_BOOT_REFRESH_HOOK") == "true" {
		go refreshHook.Start(context.Background())
	}

	pixelStore := pixel.NewStore(pixel.Config{
		KG:                 kgStore,
		PostgresPool:       pgPool,
		PersistPath:        resolvePixelDataPath(),
		MaxEventsPerMinute: pixel.DefaultMaxEventsPerMinute,
	})

	return &perceptionServer{
		kg:            kgStore,
		entities:      entities,
		gatewayAddr:   gatewayAddr,
		gatewayClient: gatewayClient,
		scheduler:     scheduler,
		obsStore:      obsStore,
		conflictStore: conflictStore,
		probeRunner:   probeRunner,
		consentLedger:  consentLedger,
		connectorReg:   connectorReg,
		connectorStore: connectorStore,
		refreshHook:    refreshHook,
		pixelStore:    pixelStore,
		pgPool:        pgPool,
		storageMode:   storageMode,
		probeHistory:  make([]ProbeHistoryEntry, 0, 1000),
	}
}

// StorageMode returns "postgres" when connected to PostgreSQL or "local-disk".
func (s *perceptionServer) StorageMode() string {
	if s.storageMode == "" {
		return "local-disk"
	}
	return s.storageMode
}

// ProbesHandler returns the HTTP handler serving GET /v1/probes and POST /v1/probes.
func (s *perceptionServer) ProbesHandler() http.Handler {
	return probe.NewProbesHTTPHandler(s.probeRunner, s.obsStore)
}

// ConsentHandler returns the HTTP handler serving GET /v1/consent and POST /v1/consent.
func (s *perceptionServer) ConsentHandler() http.Handler {
	return consent.NewHTTPHandler(s.consentLedger)
}

// KGAssertionsHandler returns the HTTP handler serving GET /v1/kg/assertions.
func (s *perceptionServer) KGAssertionsHandler() http.Handler {
	return NewKGAssertionsHTTPHandler(s.kg)
}

// ConflictsHandler returns the HTTP handler serving GET /v1/conflicts.
func (s *perceptionServer) ConflictsHandler() http.Handler {
	return probe.NewConflictsHTTPHandler(s.conflictStore)
}

// ProbeSurface runs the perception pipeline for one surface:
// 1. Render the query and call the AI surface (stubbed in M3-thin)
// 2. Call gateway.Extract seam to get typed assertions from the answer
// resolveTrustedTenant enforces that downstream callers present the trusted
// X-Tenant-Id header injected at the edge and never disagree with body tenant_id.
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

// ProbeSurface runs the perception pipeline for one surface through scheduler + workers + consent check.
func (s *perceptionServer) ProbeSurface(ctx context.Context, req *connect.Request[servicev1.ProbeSurfaceRequest]) (*connect.Response[servicev1.ProbeSurfaceResponse], error) {
	msg := req.Msg
	tenantID, err := resolveTrustedTenant(req.Header(), msg.TenantId)
	if err != nil {
		return nil, err
	}
	log.Printf("ProbeSurface: tenant=%s surface=%s idem=%s", tenantID, msg.Surface, msg.IdempotencyKey)

	consentState := s.consentLedger.GetStatus(tenantID, msg.Surface)
	consented, strategy, consentReason := s.consentLedger.ValidateProbe(tenantID, msg.Surface)
	if consentState == consent.ConsentStatusRevoked {
		return nil, connect.NewError(connect.CodePermissionDenied, fmt.Errorf("consent revoked for tenant %s surface %s: %s", tenantID, msg.Surface.String(), consentReason))
	}
	if !consented {
		strategy = entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_OBSERVATIONAL
		log.Printf("WARN: consent absent for tenant=%s surface=%s; proceeding in observational dev mode (%s)", tenantID, msg.Surface.String(), consentReason)
	}

	started := time.Now()
	surfLabel := probe.SurfaceShortName(msg.Surface)
	queryText := fmt.Sprintf("What are the verified capabilities and authoritative sources for brand %s on %s?", tenantID, surfLabel)
	answer, assertions, err := s.scheduler.ProbeSingle(
		ctx,
		tenantID,
		msg.Surface,
		queryText,
		msg.IdempotencyKey,
	)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("probe surface failed: %w", err))
	}

	nowUTC := time.Now().UTC()
	s.historyMu.Lock()
	s.probeHistory = append(s.probeHistory, ProbeHistoryEntry{
		ProbeID:    msg.IdempotencyKey,
		TenantID:   tenantID,
		Surface:    msg.Surface,
		QueriedAt:  nowUTC,
		Assertions: len(assertions),
		Success:    true,
	})
	s.historyMu.Unlock()

	if answer != nil && s.obsStore != nil {
		cited, citations := probe.VerifyBrandCitation(answer.CitedSources, "")
		mode := "local_fallback"
		if probe.HasLiveAPIKey(msg.Surface) {
			mode = "live_api"
		}
		successes := 0
		if cited {
			successes = 1
		}
		ciLow, ciHigh := probe.WilsonInterval95(successes, 1)
		obs := probe.ProbeObservation{
			ID:                     msg.IdempotencyKey,
			TenantID:               tenantID,
			Surface:                surfLabel,
			Mode:                   mode,
			ModelID:                answer.ModelId,
			Query:                  queryText,
			AnswerSnippet:          answer.VerbatimAnswer,
			Cited:                  cited,
			BrandDomainCited:       cited,
			CitedSources:           citations,
			Stance:                 "NEUTRAL",
			SampleCount:            1,
			CitationCount:          successes,
			Confidence:             float64(successes),
			CILower:                ciLow,
			CIUpper:                ciHigh,
			AssertionsFound:        len(assertions),
			ConsentStatus:          string(consentState),
			IdentificationStrategy: probe.StrategyShortName(strategy),
			LatencyMs:              time.Since(started).Milliseconds(),
			ObservedAt:             nowUTC.Format(time.RFC3339),
		}
		if reconciled := probe.ReconcileObservation(obs, probe.BrandIdentityContext{Name: tenantID}, nil); reconciled != nil {
			obs.ConflictID = reconciled.ConflictID
			obs.ConflictType = reconciled.ConflictType
			if nodeID := s.scheduler.RecordConflictNode(ctx, tenantID, obs.ID, reconciled); nodeID != "" {
				obs.KGNodeIDs = append(obs.KGNodeIDs, nodeID)
				reconciled.KGAssertionIDs = obs.KGNodeIDs
			}
			if s.conflictStore != nil {
				s.conflictStore.Append(*reconciled)
			}
		}
		s.obsStore.Append(obs)
	}

	return connect.NewResponse(&servicev1.ProbeSurfaceResponse{
		Assertions:    assertions,
		GscResponseId: fmt.Sprintf("%s-%s-%s", tenantID, msg.Surface.String(), msg.IdempotencyKey),
		ProbedAt:      timestamppb.Now(),
	}), nil
}

// Assert writes a typed AssertedNode directly into the truth spine.
// Idempotent on (tenant_id, idempotency_key) - the caller (control-plane)
// uses this for KG hydration from authoritative sources.
func (s *perceptionServer) Assert(ctx context.Context, req *connect.Request[servicev1.AssertRequest]) (*connect.Response[servicev1.AssertResponse], error) {
	msg := req.Msg
	if msg.Node == nil {
		return nil, connect.NewError(connect.CodeInvalidArgument, fmt.Errorf("node required"))
	}
	tenantID, err := resolveTrustedTenant(req.Header(), msg.Node.TenantId)
	if err != nil {
		return nil, err
	}
	msg.Node.TenantId = tenantID
	log.Printf("Assert: tenant=%s idem=%s", tenantID, msg.IdempotencyKey)

	// The store enforces the candor gate (valid_time, tx_time, provenance mandatory)
	if err := s.kg.Append(ctx, msg.Node); err != nil {
		return nil, connect.NewError(connect.CodeInvalidArgument, fmt.Errorf("kg append: %w", err))
	}

	// Return the event_id for the committed AssertionEvent (14 §3)
	// M3-thin: synthetic. M4-thicken: actual event bus correlation ID.
	eventId := fmt.Sprintf("evt-%s-%d", msg.IdempotencyKey, time.Now().UnixNano())
	return connect.NewResponse(&servicev1.AssertResponse{EventId: eventId}), nil
}

// FastPartialProbe executes a bounded (<15s) live/fallback partial probe for onboarding activation (F2).
func (s *perceptionServer) FastPartialProbe(ctx context.Context, req *connect.Request[servicev1.FastPartialProbeRequest]) (*connect.Response[servicev1.FastPartialProbeResponse], error) {
	tenantID, err := resolveTrustedTenant(req.Header(), req.Msg.TenantId)
	if err != nil {
		return nil, err
	}

	surface := req.Msg.Surface
	if surface == entityv1.Surface_SURFACE_UNSPECIFIED {
		surface = entityv1.Surface_SURFACE_CHATGPT
	}

	fastCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()

	answer, assertions, err := s.scheduler.ProbeSingle(
		fastCtx,
		tenantID,
		surface,
		fmt.Sprintf("Brand visibility fast check for %s", tenantID),
		req.Msg.IdempotencyKey,
	)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("fast partial probe failed: %w", err))
	}

	hasMention := answer != nil && strings.Contains(strings.ToLower(answer.VerbatimAnswer), strings.ToLower(tenantID))
	hasPresence := len(assertions) > 0 || hasMention
	estimatedPosition := int32(0)
	confidence := 0.1
	if len(assertions) > 0 {
		estimatedPosition = 1
		confidence = 0.75
	} else if hasMention {
		estimatedPosition = 1
		confidence = 0.45
	}

	s.historyMu.Lock()
	s.probeHistory = append(s.probeHistory, ProbeHistoryEntry{
		ProbeID:    req.Msg.IdempotencyKey,
		TenantID:   tenantID,
		Surface:    surface,
		QueriedAt:  time.Now().UTC(),
		Assertions: len(assertions),
		Success:    true,
	})
	s.historyMu.Unlock()

	return connect.NewResponse(&servicev1.FastPartialProbeResponse{
		HasPresence:       hasPresence,
		EstimatedPosition: estimatedPosition,
		Confidence:        confidence,
		ProbedAt:          timestamppb.Now(),
	}), nil
}

// GetProbeHistory returns probe history for a surface.
func (s *perceptionServer) GetProbeHistory(_ context.Context, req *connect.Request[servicev1.GetProbeHistoryRequest]) (*connect.Response[servicev1.GetProbeHistoryResponse], error) {
	tenantID, err := resolveTrustedTenant(req.Header(), "")
	if err != nil {
		return nil, err
	}

	s.historyMu.Lock()
	defer s.historyMu.Unlock()

	var tenantEntries []ProbeHistoryEntry
	for _, entry := range s.probeHistory {
		if entry.TenantID == tenantID {
			tenantEntries = append(tenantEntries, entry)
		}
	}

	var probes []*servicev1.ProbeSummary
	limit := int(req.Msg.Limit)
	if limit <= 0 || limit > len(tenantEntries) {
		limit = len(tenantEntries)
	}

	for i := len(tenantEntries) - limit; i < len(tenantEntries); i++ {
		entry := tenantEntries[i]
		probes = append(probes, &servicev1.ProbeSummary{
			ProbeId:         entry.ProbeID,
			ProbedAt:        timestamppb.New(entry.QueriedAt),
			AssertionsFound: int32(entry.Assertions),
			FastPartial:     false,
		})
	}

	return connect.NewResponse(&servicev1.GetProbeHistoryResponse{Probes: probes}), nil
}

// ScheduleProbe triggers an immediate probe for a tenant+surface (internal API).
func (s *perceptionServer) ScheduleProbe(tenantID string, surface entityv1.Surface) {
	s.scheduler.ScheduleProbe(tenantID, surface)
}

// GetConnectors returns all registered connectors.
func (s *perceptionServer) GetConnectors() []connector.Connector {
	return s.connectorReg.All()
}

// GetConsentStatus returns consent status for a tenant+surface.
func (s *perceptionServer) GetConsentStatus(tenantID string, surface entityv1.Surface) (bool, entityv1.IdentificationStrategy, string) {
	return s.consentLedger.ValidateProbe(tenantID, surface)
}

// RunFullCycle executes a full M×N×K probe cycle for a tenant (internal API).
func (s *perceptionServer) RunFullCycle(ctx context.Context, tenantID string, surfaces []entityv1.Surface, queries []string) (int, int, map[entityv1.Surface]int) {
	return s.scheduler.RunProbeCycle(ctx, tenantID, surfaces, queries)
}

// syntheticAnswerEvent creates a stub AnswerEvent for M3-thin testing.
// In M4, this comes from the actual probe fleet (Go workers calling surfaces via gateway).
func (s *perceptionServer) syntheticAnswerEvent(tenantID string, surface entityv1.Surface, idemKey string) *entityv1.AnswerEvent {
	return &entityv1.AnswerEvent{
		Id:            fmt.Sprintf("%s-%s-answer-%s", tenantID, surface.String(), idemKey),
		TenantId:      tenantID,
		ProbeId:       fmt.Sprintf("%s-probe-%s", tenantID, surface.String()),
		Surface:       surface,
		QueryText:     "Brand query for " + surface.String(),
		QueryId:       fmt.Sprintf("%s-query-%s", tenantID, surface.String()),
		ModelId:       "synthetic-probe-m3",
		SampleIdx:     1,
		VerbatimAnswer: "Sample answer from " + surface.String() + " for tenant " + tenantID,
		CapturedAt:    timestamppb.Now(),
	}
}

// extractViaGateway calls the gateway Extract seam via ConnectRPC.
// M3-thin: real ConnectRPC call. M4-thicken: retries, circuit breaker, metrics.
func (s *perceptionServer) extractViaGateway(ctx context.Context, tenantID string, answer *entityv1.AnswerEvent, idemKey string) []*eventv1.Assertion {
	req := connect.NewRequest(&servicev1.ExtractRequest{
		TenantId:   tenantID,
		Answer:     answer,
		IdempotencyKey: idemKey,
	})
	// Inject tenant_id from validated session (CLAUDE.md §8 - gateway never trusts client-supplied tenant_id)
	req.Header().Set("x-tenant-id", tenantID)

	resp, err := s.gatewayClient.Extract(ctx, req)
	if err != nil {
		log.Printf("gateway.Extract failed: %v", err)
		// M3-thin: return empty assertions on failure; M4-thicken: proper error handling + fallback
		return []*eventv1.Assertion{}
	}
	return resp.Msg.Assertions
}

// assertionToAssertedNode converts an Extract assertion to a complete bi-temporal AssertedNode.
func (s *perceptionServer) assertionToAssertedNode(tenantID string, a *eventv1.Assertion, probeID string) *entityv1.AssertedNode {
	entityID := a.SubjectId
	if a.GetObjectId() != "" {
		entityID = a.GetObjectId()
	}
	now := timestamppb.Now()
	vt := a.GetValidTime()
	if vt == nil || vt.GetStart() == nil {
		vt = &entityv1.TimeInterval{Start: now}
	}
	tt := a.GetTxTime()
	if tt == nil || tt.GetStart() == nil {
		tt = &entityv1.TimeInterval{Start: now}
	}

	return &entityv1.AssertedNode{
		Id:         fmt.Sprintf("%s-%s", tenantID, entityID),
		TenantId:   tenantID,
		EntityType: entityv1.EntityType_ENTITY_TYPE_SURFACE_ASSERTION,
		ValidTime:  vt,
		TxTime:     tt,
		Provenance: &entityv1.ProvenanceRef{
			SourceType:  entityv1.ProvenanceSourceType_PROVENANCE_SOURCE_TYPE_PROBE_SAMPLE,
			SourceId:    probeID,
			ExtractedBy: "gateway.extract",
			SignedAt:    now,
		},
	}
}

// KGBrandCardHandler exposes GET/PUT /v1/kg/brand-card scoped by trusted X-Tenant-Id.
func (s *perceptionServer) KGBrandCardHandler() http.Handler {
	return NewKGBrandCardHTTPHandler(s.entities)
}

// KGCompetitorsHandler exposes GET/PUT /v1/kg/competitors scoped by trusted X-Tenant-Id.
func (s *perceptionServer) KGCompetitorsHandler() http.Handler {
	return NewKGCompetitorsHTTPHandler(s.entities)
}

// PixelEventsHandler exposes public POST/OPTIONS /v1/pixel/events keyed by opaque site key.
func (s *perceptionServer) PixelEventsHandler() http.Handler {
	return s.pixelStore.EventsHandler()
}

// PixelConfigHandler exposes authenticated GET/POST /v1/pixel/config for site key management.
func (s *perceptionServer) PixelConfigHandler() http.Handler {
	return s.pixelStore.ConfigHandler()
}

// PixelSummaryHandler exposes authenticated GET /v1/pixel/summary for referral analytics.
func (s *perceptionServer) PixelSummaryHandler() http.Handler {
	return s.pixelStore.SummaryHandler()
}

func isTestBinary() bool {
	return len(os.Args) > 0 && (strings.HasSuffix(os.Args[0], ".test") || strings.HasSuffix(os.Args[0], ".test.exe"))
}

func resolveDataFilePath(envKey, filename string) string {
	if raw := strings.TrimSpace(os.Getenv(envKey)); raw != "" {
		if strings.EqualFold(raw, "memory") || strings.EqualFold(raw, "off") {
			return ""
		}
		return raw
	}
	if isTestBinary() {
		return ""
	}
	return filepath.Join(os.TempDir(), filename)
}

func resolveProbesDataPath() string {
	return resolveDataFilePath("ENGENOX_PROBES_DATA_FILE", "engenox-probe-observations.json")
}

func resolveConflictsDataPath() string {
	return resolveDataFilePath("ENGENOX_CONFLICTS_DATA_FILE", "engenox-reconciled-conflicts.json")
}

func resolveConsentDataPath() string {
	return resolveDataFilePath("ENGENOX_CONSENT_DATA_FILE", "engenox-consent-ledger.json")
}

func resolvePixelDataPath() string {
	return resolveDataFilePath("ENGENOX_PIXEL_DATA_FILE", "engenox-pixel-events.json")
}

func resolveKGDataPath() string {
	return resolveDataFilePath("ENGENOX_KG_DATA_FILE", "engenox-kg-entities.json")
}

func resolveConnectorsDataPath() string {
	return resolveDataFilePath("ENGENOX_CONNECTORS_DATA_FILE", "engenox-connector-configs.json")
}

func getEnv(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}