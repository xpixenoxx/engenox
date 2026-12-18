// internal/probe/scheduler.go — Probe fleet scheduler (M5-thin).
//
// Orchestrates M×N×K fan-out: for each tenant, each active surface, each query template,
// each sample (1..N). Calls surface workers, gateway.Extract, writes assertions via Assert.
//
// Thin = in-process scheduler, in-memory state, no Spot fleet. The interface + orchestrator
// IS the mechanism preserved; thickening swaps in-process for distributed workers + queue.
//
// Cites: 11 §3 (perception fan-out), 13 §2 (KG write path), 24 §3 (services via gRPC client),
//        ADR-0007 Thinning Rule (mechanism preserved, substrate swapped).

package probe

import (
	"context"
	"fmt"
	"log"
	"math"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"google.golang.org/protobuf/types/known/timestamppb"

	"connectrpc.com/connect"
	entityv1 "github.com/engenox/contracts/generated/go/engenox/entity/v1"
	eventv1 "github.com/engenox/contracts/generated/go/engenox/event/v1"
	servicev1 "github.com/engenox/contracts/generated/go/engenox/service/v1"
	servicev1connect "github.com/engenox/contracts/generated/go/engenox/service/v1/servicev1connect"
	"github.com/engenox/kg"
)

// SchedulerConfig controls the probe fleet behavior.
type SchedulerConfig struct {
	// Samples per (tenant, surface, query) — M5-thin default 3.
	SamplesPerQuery int
	// Concurrency limit for probe workers (M5-thin: 8; thickening: N*M*K pods).
	MaxConcurrency int
	// Per-probe timeout (M5-thin: 30s; hardening: 120s with cancellation).
	ProbeTimeout time.Duration
	// Cooldown between probe attempts for same (tenant, surface, query).
	Cooldown time.Duration
	// Gateways to call for Extract seam.
	GatewayAddr string
}

// DefaultSchedulerConfig returns M5-thin defaults.
func DefaultSchedulerConfig() SchedulerConfig {
	return SchedulerConfig{
		SamplesPerQuery: 3,
		MaxConcurrency:  8,
		ProbeTimeout:    30 * time.Second,
		Cooldown:        5 * time.Minute,
		GatewayAddr:     "http://localhost:8080",
	}
}

// ProbeSchedulerInterface is the interface for scheduling probes.
// Both the real ProbeScheduler and test mocks implement this.
type ProbeSchedulerInterface interface {
	ScheduleProbe(tenantID string, surface entityv1.Surface)
	RunProbeCycle(ctx context.Context, tenantID string, surfaces []entityv1.Surface, queries []string) (int, int, map[entityv1.Surface]int)
}

// ProbeScheduler orchestrates the M×N×K fan-out.
type ProbeScheduler struct {
	cfg        SchedulerConfig
	workers    map[entityv1.Surface]SurfaceWorker
	kgStore    kg.AssertionStore
	gatewayCli servicev1connect.GatewayServiceClient
	httpClient *http.Client

	mu       sync.Mutex
	lastProbe map[string]time.Time // key: tenant|surface|query -> last probe time
}

func NewProbeScheduler(cfg SchedulerConfig, workers []SurfaceWorker, kgStore kg.AssertionStore, gatewayAddr string) *ProbeScheduler {
	workerMap := make(map[entityv1.Surface]SurfaceWorker)
	for _, w := range workers {
		workerMap[w.Surface()] = w
	}

	httpClient := &http.Client{Timeout: cfg.ProbeTimeout}
	gatewayCli := servicev1connect.NewGatewayServiceClient(httpClient, gatewayAddr)

	return &ProbeScheduler{
		cfg:        cfg,
		workers:    workerMap,
		kgStore:    kgStore,
		gatewayCli: gatewayCli,
		httpClient: httpClient,
		lastProbe:  make(map[string]time.Time),
	}
}

// ProbeRequest is the input to a single probe execution.
type ProbeRequest struct {
	TenantID       string
	Surface        entityv1.Surface
	QueryTemplate  string
	BrandName      string
	BrandWebsite   string
	SampleIdx      int
	IdempotencyKey string
}

// RunProbeCycle executes one full fan-out cycle for a tenant.
// Returns (totalProbes, successfulProbes, errorsBySurface).
func (s *ProbeScheduler) RunProbeCycle(ctx context.Context, tenantID string, surfaceIDs []entityv1.Surface, queryTemplates []string) (int, int, map[entityv1.Surface]int) {
	errs := make(map[entityv1.Surface]int)
	var total, success int
	sem := make(chan struct{}, s.cfg.MaxConcurrency)

	var wg sync.WaitGroup
	var mu sync.Mutex

	for _, surface := range surfaceIDs {
		worker, ok := s.workers[surface]
		if !ok {
			log.Printf("scheduler: no worker for surface %s, skipping", surface)
			continue
		}

		for _, tmpl := range queryTemplates {
			for i := 0; i < s.cfg.SamplesPerQuery; i++ {
				sampleIdx := i + 1

				// Cooldown check
				key := fmt.Sprintf("%s|%s|%s", tenantID, surface.String(), tmpl)
				s.mu.Lock()
				last, seen := s.lastProbe[key]
				s.mu.Unlock()
				if seen && time.Since(last) < s.cfg.Cooldown {
					continue
				}

				wg.Add(1)
				sem <- struct{}{}
				go func(surf entityv1.Surface, tmpl string, idx int) {
					defer wg.Done()
					defer func() { <-sem }()

					probeCtx, cancel := context.WithTimeout(ctx, s.cfg.ProbeTimeout)
					defer cancel()

					req := ProbeRequest{
						TenantID:      tenantID,
						Surface:       surf,
						QueryTemplate: tmpl,
						SampleIdx:     idx,
						IdempotencyKey: fmt.Sprintf("%s-%s-%s-%d", tenantID, surf.String(), tmpl, idx),
					}

					_, err := s.runSingleProbe(probeCtx, worker, req)
					mu.Lock()
					total++
					if err != nil {
						errs[surf]++
					} else {
						success++
					}
					mu.Unlock()

					// Update last probe time
					s.mu.Lock()
					s.lastProbe[key] = time.Now()
					s.mu.Unlock()
				}(surface, tmpl, sampleIdx)
			}
		}
	}

	wg.Wait()
	return total, success, errs
}

// GetWorker returns the registered SurfaceWorker for a given surface.
func (s *ProbeScheduler) GetWorker(surface entityv1.Surface) (SurfaceWorker, bool) {
	w, ok := s.workers[surface]
	return w, ok
}

// KGStore returns the underlying bi-temporal KG AssertionStore.
func (s *ProbeScheduler) KGStore() kg.AssertionStore {
	return s.kgStore
}

// ExtractOutcome captures verbatim Gateway Seam 1 (Extract) metadata, grounded assertions,
// mentions, and all bi-temporal KG node IDs written for a probe.
type ExtractOutcome struct {
	Assertions    []*eventv1.Assertion
	Mentions      []*entityv1.MentionRef
	Status        string // "OK" | "FALLBACK" | "REJECTED" | "UNAVAILABLE"
	ModelID       string
	PromptVersion string
	Grounded      bool
	CostTokens    uint32
	TraceID       string
	KGNodes       []string
}

func formatSeamStatus(st servicev1.SeamStatus) string {
	switch st {
	case servicev1.SeamStatus_SEAM_STATUS_OK:
		return "OK"
	case servicev1.SeamStatus_SEAM_STATUS_FALLBACK:
		return "FALLBACK"
	case servicev1.SeamStatus_SEAM_STATUS_REJECTED:
		return "REJECTED"
	default:
		return "FALLBACK"
	}
}

func weekTimeInterval(now time.Time) *entityv1.TimeInterval {
	utc := now.UTC()
	daysSinceSunday := int(utc.Weekday())
	startDay := time.Date(utc.Year(), utc.Month(), utc.Day()-daysSinceSunday, 0, 0, 0, 0, time.UTC)
	endDay := startDay.Add(7 * 24 * time.Hour)
	return &entityv1.TimeInterval{
		Start: timestamppb.New(startDay),
		End:   timestamppb.New(endDay),
	}
}

func hostSlugsFromWebsite(rawWebsite string) []string {
	cleaned := strings.TrimSpace(rawWebsite)
	if cleaned == "" {
		return nil
	}
	if !strings.Contains(cleaned, "://") {
		cleaned = "https://" + cleaned
	}
	parsed, err := url.Parse(cleaned)
	if err != nil || parsed.Host == "" {
		return nil
	}
	host := strings.ToLower(parsed.Hostname())
	host = strings.TrimPrefix(host, "www.")
	var out []string
	if s := slugifyBrand(host); s != "" {
		out = append(out, s)
	}
	parts := strings.Split(host, ".")
	if len(parts) > 0 {
		if s := slugifyBrand(parts[0]); s != "" {
			out = append(out, s)
		}
	}
	return out
}

// ExtractAndPersist sends an AnswerEvent through the Gateway Extract seam, appends
// resulting assertions into the Knowledge Graph store, and returns both assertions and resolved mentions.
// Non-fatal if Gateway is offline or in FALLBACK mode.
func (s *ProbeScheduler) ExtractAndPersist(
	ctx context.Context,
	tenantID string,
	answer *entityv1.AnswerEvent,
	idemKey string,
) ([]*eventv1.Assertion, []*entityv1.MentionRef) {
	outcome := s.ExtractAndPersistDetailed(
		ctx,
		tenantID,
		answer,
		idemKey,
		nil,
		entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_OBSERVATIONAL,
		1,
		0,
	)
	return outcome.Assertions, outcome.Mentions
}

// ExtractAndPersistDetailed calls Gateway Seam 1 (Extract) with rich brand/competitor
// knownEntityIds, writes extracted bi-temporal AssertedNodes + an aggregated SurfaceAssertion
// to libs/kg, and returns verbatim SeamMeta telemetry.
func (s *ProbeScheduler) ExtractAndPersistDetailed(
	ctx context.Context,
	tenantID string,
	answer *entityv1.AnswerEvent,
	idemKey string,
	extraKnownEntities []string,
	strategy entityv1.IdentificationStrategy,
	sampleCount int,
	mentionProb float64,
) ExtractOutcome {
	if answer == nil {
		return ExtractOutcome{Status: "UNAVAILABLE"}
	}

	known := buildKnownEntityIDs(tenantID, answer, extraKnownEntities)
	respMsg, err := s.extractViaGatewayRaw(ctx, tenantID, answer, idemKey, known)

	outcome := ExtractOutcome{
		Status: "UNAVAILABLE",
	}

	if err != nil {
		log.Printf("gateway extract failed: tenant=%s surface=%s err=%v", tenantID, answer.Surface, err)
	} else if respMsg != nil {
		outcome.Assertions = respMsg.Assertions
		outcome.Mentions = respMsg.Mentions
		if meta := respMsg.Meta; meta != nil {
			outcome.Status = formatSeamStatus(meta.Status)
			outcome.ModelID = meta.ModelId
			outcome.PromptVersion = meta.PromptVersion
			outcome.Grounded = meta.Grounded
			outcome.CostTokens = meta.CostTokens
			outcome.TraceID = meta.TraceId
		}
	}

	extractedBy := "symbolic.fallback"
	if outcome.Status == "OK" && outcome.ModelID != "" {
		if outcome.PromptVersion != "" {
			extractedBy = fmt.Sprintf("%s@%s", outcome.ModelID, outcome.PromptVersion)
		} else {
			extractedBy = outcome.ModelID
		}
	}
	reverifiedBy := ""
	if outcome.Grounded {
		reverifiedBy = "verifier.reGroundExtract"
	}

	now := time.Now().UTC()
	weekVT := weekTimeInterval(now)
	txInterval := &entityv1.TimeInterval{Start: timestamppb.New(now)}

	for _, a := range outcome.Assertions {
		node := s.assertionToNode(tenantID, a, answer.Id, idemKey, weekVT, txInterval, extractedBy, reverifiedBy)
		if err := s.kgStore.Append(ctx, node); err != nil {
			log.Printf("kg append failed: %v", err)
			continue
		}
		outcome.KGNodes = append(outcome.KGNodes, node.Id)
	}

	// Always record a bi-temporal SurfaceAssertion snapshot (even when OMITTED / 0 assertions).
	if sampleCount <= 0 {
		sampleCount = 1
	}
	primaryEntity := slugifyBrand(tenantID)
	if len(extraKnownEntities) > 0 {
		if sSlug := slugifyBrand(extraKnownEntities[0]); sSlug != "" {
			primaryEntity = sSlug
		}
	}
	if len(outcome.Assertions) > 0 && strings.TrimSpace(outcome.Assertions[0].SubjectId) != "" {
		primaryEntity = outcome.Assertions[0].SubjectId
	}
	queryID := strings.TrimSpace(answer.QueryId)
	if queryID == "" {
		queryID = slugifyBrand(answer.QueryText)
	}
	if primaryEntity != "" {
		sd := 0.0
		if mentionProb > 0 && mentionProb < 1 {
			sd = roundProb(math.Sqrt((mentionProb * (1.0 - mentionProb)) / float64(sampleCount)))
		}
		sa := &entityv1.SurfaceAssertion{
			EntityId:    primaryEntity,
			TenantId:    tenantID,
			Surface:     answer.Surface,
			QueryId:     queryID,
			SampleCount: uint32(sampleCount),
			MentionProb: &entityv1.Distribution{
				SampleCount:       uint32(sampleCount),
				Mean:              mentionProb,
				StandardDeviation: sd,
			},
			ValidTime: weekVT,
		}
		if err := s.kgStore.Append(ctx, sa); err != nil {
			log.Printf("kg surface assertion append failed: %v", err)
		} else {
			outcome.KGNodes = append(outcome.KGNodes, fmt.Sprintf("sa:%s:%s", primaryEntity, SurfaceShortName(answer.Surface)))
		}
	}

	_ = strategy // Tracked alongside observation & conflict provenance
	return outcome
}

// RecordConflictNode appends a bi-temporal KNOWLEDGE_CONFLICT node into the KG AssertionStore.
func (s *ProbeScheduler) RecordConflictNode(ctx context.Context, tenantID, sourceObsID string, conflict *ReconciledConflict) string {
	if s == nil || s.kgStore == nil || conflict == nil {
		return ""
	}
	now := time.Now().UTC()
	nowTS := timestamppb.New(now)
	node := &entityv1.AssertedNode{
		Id:         conflict.ConflictID,
		TenantId:   tenantID,
		EntityType: entityv1.EntityType_ENTITY_TYPE_KNOWLEDGE_CONFLICT,
		ValidTime:  weekTimeInterval(now),
		TxTime:     &entityv1.TimeInterval{Start: nowTS},
		Provenance: &entityv1.ProvenanceRef{
			SourceType:  entityv1.ProvenanceSourceType_PROVENANCE_SOURCE_TYPE_PROBE_SAMPLE,
			SourceId:    nonEmptyStr(sourceObsID, conflict.ConflictID),
			ExtractedBy: "perception.reconciler",
			SignedAt:    nowTS,
		},
	}
	if err := s.kgStore.Append(ctx, node); err != nil {
		log.Printf("kg conflict append failed: %v", err)
		return ""
	}
	return node.Id
}

// ProbeSingle executes a single surface probe through the registered SurfaceWorker,
// calls gateway.Extract, persists any extracted assertions into the KG, and returns results.
func (s *ProbeScheduler) ProbeSingle(
	ctx context.Context,
	tenantID string,
	surface entityv1.Surface,
	queryTemplate string,
	idemKey string,
) (*entityv1.AnswerEvent, []*eventv1.Assertion, error) {
	worker, ok := s.workers[surface]
	if !ok {
		worker, ok = s.workers[entityv1.Surface_SURFACE_CHATGPT]
		if !ok {
			return nil, nil, fmt.Errorf("no worker registered for surface %s", surface.String())
		}
	}

	req := ProbeRequest{
		TenantID:       tenantID,
		Surface:        worker.Surface(),
		QueryTemplate:  queryTemplate,
		SampleIdx:      1,
		IdempotencyKey: idemKey,
	}

	answer, err := worker.Probe(ctx, req)
	if err != nil {
		return nil, nil, err
	}

	outcome := s.ExtractAndPersistDetailed(
		ctx,
		tenantID,
		answer,
		idemKey,
		nil,
		entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_OBSERVATIONAL,
		1,
		0,
	)
	return answer, outcome.Assertions, nil
}

func (s *ProbeScheduler) runSingleProbe(ctx context.Context, worker SurfaceWorker, req ProbeRequest) (*entityv1.AnswerEvent, error) {
	// 1. Call surface worker to get raw answer
	answer, err := worker.Probe(ctx, req)
	if err != nil {
		log.Printf("probe failed: tenant=%s surface=%s query=%s sample=%d err=%v",
			req.TenantID, req.Surface, req.QueryTemplate, req.SampleIdx, err)
		return nil, err
	}

	// 2. Call gateway.Extract seam to get typed assertions and persist bi-temporally to KG
	outcome := s.ExtractAndPersistDetailed(
		ctx,
		req.TenantID,
		answer,
		req.IdempotencyKey,
		[]string{req.BrandName, req.BrandWebsite},
		entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_OBSERVATIONAL,
		1,
		0,
	)
	_ = outcome

	return answer, nil
}

func buildKnownEntityIDs(tenantID string, answer *entityv1.AnswerEvent, extra []string) []string {
	knownMap := make(map[string]bool)
	var knownEntityIDs []string
	addSlug := func(raw string) {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			return
		}
		if strings.Contains(trimmed, "://") || strings.Contains(trimmed, ".") {
			for _, hs := range hostSlugsFromWebsite(trimmed) {
				if hs != "" && !knownMap[hs] {
					knownMap[hs] = true
					knownEntityIDs = append(knownEntityIDs, hs)
				}
			}
			return
		}
		if slug := slugifyBrand(trimmed); slug != "" && !knownMap[slug] {
			knownMap[slug] = true
			knownEntityIDs = append(knownEntityIDs, slug)
		}
		if !knownMap[trimmed] {
			knownMap[trimmed] = true
			knownEntityIDs = append(knownEntityIDs, trimmed)
		}
	}

	for _, item := range extra {
		addSlug(item)
	}
	if cleanTenant := slugifyBrand(tenantID); cleanTenant != "" && !knownMap[cleanTenant] {
		knownMap[cleanTenant] = true
		knownEntityIDs = append(knownEntityIDs, cleanTenant)
	}
	if answer != nil {
		for _, m := range answer.Mentions {
			if id := strings.TrimSpace(m.EntityId); id != "" && !knownMap[id] {
				knownMap[id] = true
				knownEntityIDs = append(knownEntityIDs, id)
			}
		}
	}
	return knownEntityIDs
}

func (s *ProbeScheduler) extractViaGateway(ctx context.Context, tenantID string, answer *entityv1.AnswerEvent, idemKey string) ([]*eventv1.Assertion, []*entityv1.MentionRef, error) {
	knownEntityIDs := buildKnownEntityIDs(tenantID, answer, nil)
	msg, err := s.extractViaGatewayRaw(ctx, tenantID, answer, idemKey, knownEntityIDs)
	if err != nil {
		return nil, nil, err
	}
	return msg.Assertions, msg.Mentions, nil
}

func (s *ProbeScheduler) extractViaGatewayRaw(
	ctx context.Context,
	tenantID string,
	answer *entityv1.AnswerEvent,
	idemKey string,
	knownEntityIDs []string,
) (*servicev1.ExtractResponse, error) {
	req := connect.NewRequest(&servicev1.ExtractRequest{
		TenantId:       tenantID,
		Answer:         answer,
		IdempotencyKey: idemKey,
		KnownEntityIds: knownEntityIDs,
	})
	req.Header().Set("x-tenant-id", tenantID)

	resp, err := s.gatewayCli.Extract(ctx, req)
	if err != nil {
		return nil, err
	}
	return resp.Msg, nil
}

func (s *ProbeScheduler) assertionToNode(
	tenantID string,
	a *eventv1.Assertion,
	sourceID string,
	probeID string,
	defaultVT *entityv1.TimeInterval,
	defaultTT *entityv1.TimeInterval,
	extractedBy string,
	reverifiedBy string,
) *entityv1.AssertedNode {
	entityID := a.SubjectId
	if a.GetObjectId() != "" {
		entityID = a.GetObjectId()
	}
	now := timestamppb.Now()
	vt := a.GetValidTime()
	if vt == nil || vt.GetStart() == nil {
		if defaultVT != nil {
			vt = defaultVT
		} else {
			vt = &entityv1.TimeInterval{Start: now}
		}
	}
	tt := a.GetTxTime()
	if tt == nil || tt.GetStart() == nil {
		if defaultTT != nil {
			tt = defaultTT
		} else {
			tt = &entityv1.TimeInterval{Start: now}
		}
	}
	if strings.TrimSpace(sourceID) == "" {
		sourceID = probeID
	}
	if strings.TrimSpace(extractedBy) == "" {
		extractedBy = "gateway.extract"
	}

	return &entityv1.AssertedNode{
		Id:         fmt.Sprintf("%s-%s-%s", tenantID, entityID, probeID),
		TenantId:   tenantID,
		EntityType: entityv1.EntityType_ENTITY_TYPE_SURFACE_ASSERTION,
		ValidTime:  vt,
		TxTime:     tt,
		Provenance: &entityv1.ProvenanceRef{
			SourceType:   entityv1.ProvenanceSourceType_PROVENANCE_SOURCE_TYPE_PROBE_SAMPLE,
			SourceId:     sourceID,
			ExtractedBy:  extractedBy,
			ReverifiedBy: reverifiedBy,
			SignedAt:     now,
		},
	}
}

// ScheduleProbe schedules an immediate probe for a tenant+surface (internal API).
func (s *ProbeScheduler) ScheduleProbe(tenantID string, surface entityv1.Surface) {
	// For M5-thin, we schedule a single immediate probe with default query/template
	// Thickening: this would enqueue to a distributed queue
	ctx := context.Background()
	queries := []string{"Brand perception query", "Competitor comparison query"}
	s.RunProbeCycle(ctx, tenantID, []entityv1.Surface{surface}, queries)
}

// SurfaceWorker is the interface each AI surface probe implements.
type SurfaceWorker interface {
	Surface() entityv1.Surface
	Probe(ctx context.Context, req ProbeRequest) (*entityv1.AnswerEvent, error)
	Config() ProbeConfig
	HealthCheck(ctx context.Context) error
}