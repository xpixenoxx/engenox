// internal/probe/observation.go — Rich multi-sample probe runner, tenant-scoped
// ObservationStore, and HTTP /v1/probes handler for Perception Workbench & Dashboard.

package probe

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	entityv1 "github.com/engenox/contracts/generated/go/engenox/entity/v1"
	engkg "github.com/engenox/kg"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// ErrConsentRevoked is returned when a tenant explicitly revoked probe consent for a surface.
var ErrConsentRevoked = errors.New("consent revoked")

// ConsentDecision describes the Consent Ledger check outcome for a probe surface.
type ConsentDecision struct {
	Allowed  bool
	Revoked  bool
	Status   string // "GRANTED" | "REVOKED" | "ABSENT"
	Strategy entityv1.IdentificationStrategy
	Reason   string
}

// ConsentChecker evaluates probe consent before executing a surface probe.
type ConsentChecker func(tenantID string, surface entityv1.Surface) ConsentDecision

func StrategyShortName(strategy entityv1.IdentificationStrategy) string {
	switch strategy {
	case entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_RCT_ELIGIBLE:
		return "RCT_ELIGIBLE"
	case entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_QUASI_EXPERIMENTAL:
		return "QUASI_EXPERIMENTAL"
	case entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_OBSERVATIONAL:
		return "OBSERVATIONAL"
	default:
		return "OBSERVATIONAL"
	}
}

// ProbeObservation records the full telemetry, verified citations, stance, and 95% CI
// for a surface probe execution.
type ProbeObservation struct {
	ID                     string         `json:"id"`
	TenantID               string         `json:"tenantId"`
	CycleID                string         `json:"cycleId,omitempty"`
	Surface                string         `json:"surface"`
	Mode                   string         `json:"mode"` // "live_api" | "live_web_grounded" | "local_fallback"
	ModelID                string         `json:"modelId"`
	Query                  string         `json:"query"`
	BrandName              string         `json:"brandName,omitempty"`
	BrandWebsite           string         `json:"brandWebsite,omitempty"`
	AnswerSnippet          string         `json:"answerSnippet"`
	Cited                  bool           `json:"cited"`
	BrandDomainCited       bool           `json:"brandDomainCited"`
	CitedSources           []string       `json:"citedSources"`
	CrawlReady             bool           `json:"crawlReady,omitempty"`
	MatchedURLs            []string       `json:"matchedUrls,omitempty"`
	Stance                 string         `json:"stance"` // "POSITIVE" | "NEUTRAL" | "NEGATIVE" | "MISREPRESENTED" | "OMITTED"
	EntityResolved         bool           `json:"entityResolved"`
	StanceReason           string         `json:"stanceReason,omitempty"`
	StanceDistribution     map[string]int `json:"stanceDistribution,omitempty"`
	SampleCount            int            `json:"sampleCount"`
	MentionCount           int            `json:"mentionCount"`
	CitationCount          int            `json:"citationCount"`
	Confidence             float64        `json:"confidence"`
	CILower                float64        `json:"ciLower"`
	CIUpper                float64        `json:"ciUpper"`
	MatchedTopics          []string       `json:"matchedTopics,omitempty"`
	MissingTopics          []string       `json:"missingTopics,omitempty"`
	AssertionsFound        int            `json:"assertionsFound"`
	ConsentStatus          string         `json:"consentStatus,omitempty"`
	IdentificationStrategy string         `json:"identificationStrategy,omitempty"`
	ExtractStatus          string         `json:"extractStatus,omitempty"`
	ExtractModelID         string         `json:"extractModelId,omitempty"`
	ExtractGrounded        bool           `json:"extractGrounded"`
	KGNodeIDs              []string       `json:"kgNodeIds,omitempty"`
	ConflictID             string         `json:"conflictId,omitempty"`
	ConflictType           string         `json:"conflictType,omitempty"`
	LatencyMs              int64          `json:"latencyMs"`
	ObservedAt             string         `json:"observedAt"`
}

// ObservationStore retains recent ProbeObservations per tenant in memory (bounded ring)
// with optional Postgres (RLS) or local JSON file persistence.
type ObservationStore struct {
	mu          sync.RWMutex
	maxSize     int
	persistPath string
	pool        *pgxpool.Pool
	items       []ProbeObservation
}

// NewObservationStore creates a thread-safe ObservationStore capped at maxSize entries.
func NewObservationStore(maxSize int) *ObservationStore {
	return NewObservationStoreWithPersistence(maxSize, "")
}

// NewObservationStoreWithPersistence creates an ObservationStore backed by an optional disk snapshot.
func NewObservationStoreWithPersistence(maxSize int, persistPath string) *ObservationStore {
	if maxSize <= 0 {
		maxSize = 500
	}
	s := &ObservationStore{
		maxSize:     maxSize,
		persistPath: strings.TrimSpace(persistPath),
		items:       make([]ProbeObservation, 0, maxSize),
	}
	s.loadFromDisk()
	return s
}

// SetPostgresPool attaches a live Postgres pool for RLS-scoped persistence.
func (s *ObservationStore) SetPostgresPool(pool *pgxpool.Pool) {
	s.mu.Lock()
	s.pool = pool
	s.mu.Unlock()
}

func (s *ObservationStore) loadFromDisk() {
	if s.persistPath == "" {
		return
	}
	raw, err := os.ReadFile(s.persistPath)
	if err != nil || len(raw) == 0 {
		return
	}
	var items []ProbeObservation
	if err := json.Unmarshal(raw, &items); err != nil {
		return
	}
	if len(items) > s.maxSize {
		items = items[len(items)-s.maxSize:]
	}
	s.items = items
}

func (s *ObservationStore) persistLocked() {
	if s.persistPath == "" {
		return
	}
	data, err := json.MarshalIndent(s.items, "", "  ")
	if err != nil {
		return
	}
	_ = os.MkdirAll(filepath.Dir(s.persistPath), 0o755)
	tmp := fmt.Sprintf("%s.tmp.%d", s.persistPath, time.Now().UnixNano())
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return
	}
	if err := os.Rename(tmp, s.persistPath); err != nil {
		_ = os.WriteFile(s.persistPath, data, 0o600)
		_ = os.Remove(tmp)
	}
}

// Append adds one or more ProbeObservations to the store, evicting oldest entries if full.
func (s *ObservationStore) Append(obs ...ProbeObservation) {
	if len(obs) == 0 {
		return
	}
	s.mu.Lock()
	s.items = append(s.items, obs...)
	if len(s.items) > s.maxSize {
		excess := len(s.items) - s.maxSize
		s.items = append([]ProbeObservation(nil), s.items[excess:]...)
	}
	pool := s.pool
	if pool == nil {
		s.persistLocked()
	}
	s.mu.Unlock()

	if pool != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
		defer cancel()
		for _, item := range obs {
			raw, err := json.Marshal(item)
			if err != nil || strings.TrimSpace(item.TenantID) == "" {
				continue
			}
			obsTime := time.Now().UTC()
			if parsed, err := time.Parse(time.RFC3339, item.ObservedAt); err == nil {
				obsTime = parsed.UTC()
			}
			dbErr := engkg.WithTenantTx(ctx, pool, item.TenantID, func(tx pgx.Tx, tenantUUID string) error {
				_, execErr := tx.Exec(
					ctx,
					`INSERT INTO public.probe_observations (id, tenant_id, surface, mode, query, payload, observed_at)
					 VALUES ($1, $2::uuid, $3, $4, $5, $6::jsonb, $7)
					 ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload, observed_at = EXCLUDED.observed_at`,
					item.ID,
					tenantUUID,
					item.Surface,
					item.Mode,
					item.Query,
					string(raw),
					obsTime,
				)
				return execErr
			})
			if dbErr != nil {
				log.Printf("[perception][obs-store] postgres insert failed for id=%s tenant=%s: %v", item.ID, item.TenantID, dbErr)
			}
		}
	}
}

// ListByTenant returns observations for tenantID newest-first, optionally filtered by surface.
func (s *ObservationStore) ListByTenant(tenantID, surfaceFilter string, limit int) []ProbeObservation {
	if limit <= 0 {
		limit = 50
	}
	wantSurf := strings.ToUpper(strings.TrimPrefix(strings.TrimSpace(surfaceFilter), "SURFACE_"))

	s.mu.RLock()
	pool := s.pool
	s.mu.RUnlock()

	if pool != nil && strings.TrimSpace(tenantID) != "" {
		ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
		defer cancel()
		var out []ProbeObservation
		err := engkg.WithTenantTx(ctx, pool, tenantID, func(tx pgx.Tx, _ string) error {
			filterSurf := wantSurf
			if filterSurf == "ALL" {
				filterSurf = ""
			}
			rows, qErr := tx.Query(
				ctx,
				`SELECT payload FROM public.probe_observations
				 WHERE ($1 = '' OR UPPER(surface) = $1)
				 ORDER BY observed_at DESC
				 LIMIT $2`,
				filterSurf,
				limit,
			)
			if qErr != nil {
				return qErr
			}
			defer rows.Close()
			for rows.Next() {
				var raw []byte
				if scanErr := rows.Scan(&raw); scanErr != nil {
					return scanErr
				}
				var item ProbeObservation
				if jsonErr := json.Unmarshal(raw, &item); jsonErr == nil {
					out = append(out, item)
				}
			}
			return rows.Err()
		})
		if err != nil {
			log.Printf("[perception][obs-store] postgres list failed for tenant=%s: %v", tenantID, err)
		} else if len(out) > 0 {
			return out
		}
	}

	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]ProbeObservation, 0, limit)
	for i := len(s.items) - 1; i >= 0 && len(out) < limit; i-- {
		item := s.items[i]
		if item.TenantID != tenantID {
			continue
		}
		if wantSurf != "" && wantSurf != "ALL" && !strings.EqualFold(item.Surface, wantSurf) {
			continue
		}
		out = append(out, item)
	}
	return out
}

// ProbeRunRequest is the JSON request body accepted by POST /v1/probes.
type ProbeRunRequest struct {
	Surface          string   `json:"surface"`
	CycleID          string   `json:"cycleId,omitempty"`
	Query            string   `json:"query"`
	BrandName        string   `json:"brandName"`
	BrandWebsite     string   `json:"brandWebsite"`
	BrandDescription string   `json:"brandDescription,omitempty"`
	BrandIndustry    string   `json:"brandIndustry,omitempty"`
	BrandFounded     string   `json:"brandFounded,omitempty"`
	BrandHQ          string   `json:"brandHq,omitempty"`
	BrandFounders    []string `json:"brandFounders,omitempty"`
	Competitors      []string `json:"competitors,omitempty"`
	Samples          int      `json:"samples"`
}

// ProbeRunResponse is returned by POST /v1/probes.
type ProbeRunResponse struct {
	TenantID     string             `json:"tenantId"`
	Observations []ProbeObservation `json:"observations"`
	TotalSamples int                `json:"totalSamples"`
	DurationMs   int64              `json:"durationMs"`
}

// ProbeRunner coordinates concurrent multi-surface, multi-sample probes across live LLM
// APIs and the live WebGroundingEngine, writing extracted assertions to the KG.
type ProbeRunner struct {
	scheduler      *ProbeScheduler
	grounding      *WebGroundingEngine
	store          *ObservationStore
	conflictStore  *ConflictStore
	consentChecker ConsentChecker
}

// NewProbeRunner constructs a ProbeRunner sharing the scheduler and observation store.
func NewProbeRunner(scheduler *ProbeScheduler, grounding *WebGroundingEngine, store *ObservationStore) *ProbeRunner {
	return &ProbeRunner{
		scheduler: scheduler,
		grounding: grounding,
		store:     store,
	}
}

// SetConsentChecker wires the Consent Ledger validator into ProbeRunner.
func (r *ProbeRunner) SetConsentChecker(fn ConsentChecker) {
	r.consentChecker = fn
}

// SetConflictStore wires the first-class ConflictStore into ProbeRunner.
func (r *ProbeRunner) SetConflictStore(cs *ConflictStore) {
	r.conflictStore = cs
}

func (r *ProbeRunner) checkConsent(tenantID string, surface entityv1.Surface) ConsentDecision {
	if r.consentChecker == nil {
		return ConsentDecision{
			Allowed:  false,
			Revoked:  false,
			Status:   "ABSENT",
			Strategy: entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_OBSERVATIONAL,
			Reason:   "consent ledger not wired; using observational dev mode",
		}
	}
	return r.consentChecker(tenantID, surface)
}

func buildExtraEntitySlugs(brandName, brandWebsite string, competitors []string) []string {
	var extra []string
	if strings.TrimSpace(brandName) != "" {
		extra = append(extra, brandName)
	}
	if strings.TrimSpace(brandWebsite) != "" {
		extra = append(extra, brandWebsite)
	}
	for _, c := range competitors {
		if strings.TrimSpace(c) != "" {
			extra = append(extra, c)
		}
	}
	return extra
}

func (r *ProbeRunner) finalizeObservation(
	ctx context.Context,
	tenantID string,
	obs ProbeObservation,
	identity BrandIdentityContext,
	competitors []string,
	ext ExtractOutcome,
	consentDec ConsentDecision,
) ProbeObservation {
	obs.ConsentStatus = consentDec.Status
	obs.IdentificationStrategy = StrategyShortName(consentDec.Strategy)
	obs.ExtractStatus = ext.Status
	obs.ExtractModelID = ext.ModelID
	obs.ExtractGrounded = ext.Grounded
	obs.AssertionsFound = len(ext.Assertions)

	kgNodes := append([]string(nil), ext.KGNodes...)
	if len(kgNodes) > 0 {
		obs.KGNodeIDs = kgNodes
	}

	conflict := ReconcileObservation(obs, identity, competitors)
	if conflict != nil {
		if nodeID := r.scheduler.RecordConflictNode(ctx, tenantID, obs.ID, conflict); nodeID != "" {
			kgNodes = append(kgNodes, nodeID)
			obs.KGNodeIDs = kgNodes
			conflict.KGAssertionIDs = kgNodes
		}
		if r.conflictStore != nil {
			r.conflictStore.Append(*conflict)
		}
		obs.ConflictID = conflict.ConflictID
		obs.ConflictType = conflict.ConflictType
	}
	return obs
}

// Execute runs probes for one surface or all 5 surfaces concurrently, aggregates K samples,
// computes 95% Wilson confidence intervals, persists KG assertions, and records observations.
func (r *ProbeRunner) Execute(ctx context.Context, tenantID string, req ProbeRunRequest) (*ProbeRunResponse, error) {
	started := time.Now()

	surfaces, err := resolveTargetSurfaces(req.Surface)
	if err != nil {
		return nil, err
	}

	brandName := strings.TrimSpace(req.BrandName)
	brandWebsite := strings.TrimSpace(req.BrandWebsite)
	if brandWebsite != "" && !strings.Contains(brandWebsite, "://") {
		brandWebsite = "https://" + brandWebsite
	}
	query := strings.TrimSpace(req.Query)
	if query == "" {
		targetLabel := brandName
		if targetLabel == "" {
			targetLabel = "this brand"
		}
		query = fmt.Sprintf("What does %s do, what are its core capabilities, and what official sources verify it?", targetLabel)
	}

	samples := req.Samples
	if samples <= 0 {
		samples = 3
	}
	if samples > 5 {
		samples = 5
	}

	type surfaceOutcome struct {
		idx int
		obs ProbeObservation
		err error
	}

	outcomes := make([]surfaceOutcome, len(surfaces))
	var wg sync.WaitGroup
	wg.Add(len(surfaces))

	for idx, surf := range surfaces {
		go func(i int, surface entityv1.Surface) {
			defer wg.Done()
			obs, sErr := r.probeOneSurface(ctx, tenantID, surface, query, req, brandName, brandWebsite, samples)
			outcomes[i] = surfaceOutcome{idx: i, obs: obs, err: sErr}
		}(idx, surf)
	}
	wg.Wait()

	observations := make([]ProbeObservation, 0, len(surfaces))
	totalSamples := 0
	var firstErr error
	for _, out := range outcomes {
		if out.err != nil {
			if firstErr == nil {
				firstErr = out.err
			}
			continue
		}
		observations = append(observations, out.obs)
		totalSamples += out.obs.SampleCount
	}

	if len(observations) == 0 && firstErr != nil {
		return nil, firstErr
	}

	r.store.Append(observations...)

	return &ProbeRunResponse{
		TenantID:     tenantID,
		Observations: observations,
		TotalSamples: totalSamples,
		DurationMs:   time.Since(started).Milliseconds(),
	}, nil
}

func (r *ProbeRunner) probeOneSurface(
	ctx context.Context,
	tenantID string,
	surface entityv1.Surface,
	query string,
	req ProbeRunRequest,
	brandName string,
	brandWebsite string,
	samples int,
) (ProbeObservation, error) {
	surfStart := time.Now()
	surfName := SurfaceShortName(surface)
	nowUTC := time.Now().UTC()
	obsID := fmt.Sprintf("prb-%s-%s-%d", tenantID, strings.ToLower(surfName), nowUTC.UnixNano())

	// Enforce Consent Ledger BEFORE any probe touches an AI surface.
	consentDec := r.checkConsent(tenantID, surface)
	if consentDec.Revoked {
		return ProbeObservation{}, fmt.Errorf("%w: %s", ErrConsentRevoked, consentDec.Reason)
	}

	identity := BrandIdentityContext{
		Name:        brandName,
		Website:     brandWebsite,
		Description: strings.TrimSpace(req.BrandDescription),
		Industry:    strings.TrimSpace(req.BrandIndustry),
		Founded:     strings.TrimSpace(req.BrandFounded),
		HQ:          strings.TrimSpace(req.BrandHQ),
		Founders:    req.BrandFounders,
	}
	extraEntities := buildExtraEntitySlugs(brandName, brandWebsite, req.Competitors)

	// Tier 1: Live Provider API Key configured -> run K concurrent live samples for empirical binomial CI.
	if HasLiveAPIKey(surface) {
		worker, ok := r.scheduler.GetWorker(surface)
		if !ok {
			return ProbeObservation{}, fmt.Errorf("no worker registered for %s", surfName)
		}

		if identity.Description == "" && identity.Industry == "" && brandWebsite != "" && r.grounding != nil {
			fetched := r.grounding.FetchBrandIdentity(ctx, tenantID, brandWebsite)
			if fetched.Description != "" {
				identity.Description = fetched.Description
			}
			if fetched.Industry != "" {
				identity.Industry = fetched.Industry
			}
			if identity.Founded == "" && fetched.Founded != "" {
				identity.Founded = fetched.Founded
			}
			if identity.HQ == "" && fetched.HQ != "" {
				identity.HQ = fetched.HQ
			}
			if len(identity.Founders) == 0 && len(fetched.Founders) > 0 {
				identity.Founders = fetched.Founders
			}
		}

		type sampleResult struct {
			answer *entityv1.AnswerEvent
			err    error
		}
		results := make([]sampleResult, samples)
		var sampleWG sync.WaitGroup
		sampleWG.Add(samples)
		for k := 0; k < samples; k++ {
			go func(sampleIdx int) {
				defer sampleWG.Done()
				pReq := ProbeRequest{
					TenantID:       tenantID,
					Surface:        surface,
					QueryTemplate:  query,
					BrandName:      brandName,
					BrandWebsite:   brandWebsite,
					SampleIdx:      sampleIdx,
					IdempotencyKey: fmt.Sprintf("%s-s%d", obsID, sampleIdx),
				}
				ans, pErr := worker.Probe(ctx, pReq)
				results[sampleIdx-1] = sampleResult{answer: ans, err: pErr}
			}(k + 1)
		}
		sampleWG.Wait()

		var (
			validSamples   int
			citedSamples   int
			mentionCount   int
			allCitations   []string
			repAnswer      *entityv1.AnswerEvent
			repReason      string
			firstSampleErr error
		)
		stanceDist := make(map[string]int)

		for _, sr := range results {
			if sr.err != nil || sr.answer == nil {
				if firstSampleErr == nil {
					firstSampleErr = sr.err
				}
				continue
			}
			validSamples++
			brandCited, deduped := VerifyBrandCitation(sr.answer.CitedSources, brandWebsite)
			allCitations = append(allCitations, deduped...)
			if brandCited {
				citedSamples++
			}
			analysis := AnalyzeBrandStance(sr.answer.VerbatimAnswer, identity, surface)
			if repAnswer == nil {
				repAnswer = sr.answer
				if len(analysis.Mentions) > 0 {
					repAnswer.Mentions = analysis.Mentions
				}
				repReason = analysis.Reason
			}
			stanceDist[analysis.StanceLabel]++
			if analysis.EntityResolved && len(analysis.Mentions) > 0 {
				mentionCount++
			}
		}

		if validSamples == 0 {
			if firstSampleErr != nil {
				return ProbeObservation{}, firstSampleErr
			}
			return ProbeObservation{}, fmt.Errorf("all samples failed on %s", surfName)
		}

		brandCitedOverall, uniqueCitations := VerifyBrandCitation(allCitations, brandWebsite)
		// Compute initial confidence before ExtractAndPersistDetailed so SurfaceAssertion records real probability.
		initSuccesses := citedSamples
		if mentionCount > initSuccesses {
			initSuccesses = mentionCount
		}
		initProb := roundProb(float64(initSuccesses) / float64(validSamples))

		ext := r.scheduler.ExtractAndPersistDetailed(
			ctx,
			tenantID,
			repAnswer,
			obsID,
			extraEntities,
			consentDec.Strategy,
			validSamples,
			initProb,
		)

		dominantStance := pickDominantStance(stanceDist)
		if gwStance, gwResolved, ok := extractGroundedStanceFromMentions(ext.Mentions); ok {
			dominantStance = gwStance
			repReason = "classified by Gateway Extract seam (SHACL-grounded)"
			if !gwResolved && mentionCount > 0 {
				mentionCount = 0
			}
		}

		entityResolved := (mentionCount > 0 || brandCitedOverall) &&
			dominantStance != "MISREPRESENTED" &&
			dominantStance != "OMITTED"

		successes := citedSamples
		if entityResolved && mentionCount > successes {
			successes = mentionCount
		}
		if !entityResolved && !brandCitedOverall {
			successes = 0
		}
		conf := roundProb(float64(successes) / float64(validSamples))
		ciLow, ciHigh := WilsonInterval95(successes, validSamples)

		obs := ProbeObservation{
			ID:                 obsID,
			TenantID:           tenantID,
			CycleID:            strings.TrimSpace(req.CycleID),
			Surface:            surfName,
			Mode:               "live_api",
			ModelID:            repAnswer.ModelId,
			Query:              query,
			BrandName:          brandName,
			BrandWebsite:       brandWebsite,
			AnswerSnippet:      truncateRunes(repAnswer.VerbatimAnswer, 420),
			Cited:              brandCitedOverall,
			BrandDomainCited:   brandCitedOverall,
			CitedSources:       nonNilStrings(uniqueCitations),
			Stance:             dominantStance,
			EntityResolved:     entityResolved,
			StanceReason:       repReason,
			StanceDistribution: stanceDist,
			SampleCount:        validSamples,
			MentionCount:       mentionCount,
			CitationCount:      citedSamples,
			Confidence:         conf,
			CILower:            ciLow,
			CIUpper:            ciHigh,
			AssertionsFound:    len(ext.Assertions),
			LatencyMs:          time.Since(surfStart).Milliseconds(),
			ObservedAt:         nowUTC.Format(time.RFC3339),
		}
		return r.finalizeObservation(ctx, tenantID, obs, identity, req.Competitors, ext, consentDec), nil
	}

	// Tier 2: Live Web-Grounded evaluation when BrandWebsite is provided (no paid LLM API key required).
	if brandWebsite != "" && r.grounding != nil {
		pReq := ProbeRequest{
			TenantID:       tenantID,
			Surface:        surface,
			QueryTemplate:  query,
			BrandName:      brandName,
			BrandWebsite:   brandWebsite,
			SampleIdx:      1,
			IdempotencyKey: obsID,
		}
		res, err := r.grounding.GroundProbe(ctx, tenantID, pReq)
		if err != nil {
			return ProbeObservation{}, err
		}

		crawlMatched, uniqueMatchedURLs := VerifyBrandCitation(res.Answer.CitedSources, brandWebsite)
		if res.Stance == "OMITTED" || len(uniqueMatchedURLs) == 0 {
			crawlMatched = false
			uniqueMatchedURLs = []string{}
		}

		// Honesty invariant: web-grounded crawl checks are NOT live AI engine answers and
		// MUST NEVER count as AI citations or inflate mention-rate denominators.
		stanceReason := res.StanceReason
		if crawlMatched {
			stanceReason = fmt.Sprintf(
				"Crawl readiness check only (no live API key for %s) — site is crawlable and covers query; excluded from AI citation metrics",
				surfName,
			)
		}

		ext := r.scheduler.ExtractAndPersistDetailed(
			ctx,
			tenantID,
			res.Answer,
			obsID,
			extraEntities,
			consentDec.Strategy,
			1,
			0.0,
		)

		obs := ProbeObservation{
			ID:                 obsID,
			TenantID:           tenantID,
			CycleID:            strings.TrimSpace(req.CycleID),
			Surface:            surfName,
			Mode:               "live_web_grounded",
			ModelID:            res.Answer.ModelId,
			Query:              query,
			BrandName:          brandName,
			BrandWebsite:       brandWebsite,
			AnswerSnippet:      truncateRunes(res.Answer.VerbatimAnswer, 420),
			Cited:              false,
			BrandDomainCited:   false,
			CitedSources:       []string{},
			CrawlReady:         crawlMatched,
			MatchedURLs:        nonNilStrings(uniqueMatchedURLs),
			Stance:             res.Stance,
			EntityResolved:     crawlMatched,
			StanceReason:       stanceReason,
			StanceDistribution: map[string]int{res.Stance: 1},
			SampleCount:        1,
			MentionCount:       0,
			CitationCount:      0,
			Confidence:         res.Confidence,
			CILower:            0,
			CIUpper:            0,
			MatchedTopics:      res.MatchedTopics,
			MissingTopics:      res.MissingTopics,
			AssertionsFound:    len(ext.Assertions),
			LatencyMs:          time.Since(surfStart).Milliseconds(),
			ObservedAt:         nowUTC.Format(time.RFC3339),
		}
		return r.finalizeObservation(ctx, tenantID, obs, identity, req.Competitors, ext, consentDec), nil
	}

	// Tier 3: Candid local fallback when neither API key nor BrandWebsite is provided.
	worker, ok := r.scheduler.GetWorker(surface)
	if !ok {
		return ProbeObservation{}, fmt.Errorf("no worker registered for %s", surfName)
	}
	ans, err := worker.Probe(ctx, ProbeRequest{
		TenantID:       tenantID,
		Surface:        surface,
		QueryTemplate:  query,
		BrandName:      brandName,
		SampleIdx:      1,
		IdempotencyKey: obsID,
	})
	if err != nil {
		return ProbeObservation{}, err
	}
	ext := r.scheduler.ExtractAndPersistDetailed(
		ctx,
		tenantID,
		ans,
		obsID,
		extraEntities,
		consentDec.Strategy,
		1,
		0,
	)
	ciLow, ciHigh := WilsonInterval95(0, 1)

	obs := ProbeObservation{
		ID:                 obsID,
		TenantID:           tenantID,
		CycleID:            strings.TrimSpace(req.CycleID),
		Surface:            surfName,
		Mode:               "local_fallback",
		ModelID:            ans.ModelId,
		Query:              query,
		BrandName:          brandName,
		AnswerSnippet:      truncateRunes(ans.VerbatimAnswer, 420),
		Cited:              false,
		BrandDomainCited:   false,
		CitedSources:       []string{},
		Stance:             "OMITTED",
		EntityResolved:     false,
		StanceReason:       "offline fallback — configure provider API key or Brand Card website",
		StanceDistribution: map[string]int{"OMITTED": 1},
		SampleCount:        1,
		MentionCount:       0,
		CitationCount:      0,
		Confidence:         0,
		CILower:            ciLow,
		CIUpper:            ciHigh,
		AssertionsFound:    len(ext.Assertions),
		LatencyMs:          time.Since(surfStart).Milliseconds(),
		ObservedAt:         nowUTC.Format(time.RFC3339),
	}
	return r.finalizeObservation(ctx, tenantID, obs, identity, req.Competitors, ext, consentDec), nil
}

func pickDominantStance(dist map[string]int) string {
	// Break ties conservatively per Candor Floor (never inflate ties to POSITIVE).
	order := []string{"MISREPRESENTED", "NEGATIVE", "OMITTED", "NEUTRAL", "POSITIVE"}
	bestLabel := "OMITTED"
	bestCount := -1
	for _, lbl := range order {
		if c := dist[lbl]; c > bestCount {
			bestCount = c
			bestLabel = lbl
		}
	}
	return bestLabel
}

func extractGroundedStanceFromMentions(mentions []*entityv1.MentionRef) (label string, resolved bool, ok bool) {
	if len(mentions) == 0 {
		return "", false, false
	}
	for _, m := range mentions {
		switch m.Stance {
		case entityv1.Stance_STANCE_MISREPRESENTED:
			return "MISREPRESENTED", false, true
		case entityv1.Stance_STANCE_NEGATIVE:
			return "NEGATIVE", m.EntityId != "", true
		case entityv1.Stance_STANCE_POSITIVE:
			return "POSITIVE", m.EntityId != "", true
		case entityv1.Stance_STANCE_NEUTRAL:
			return "NEUTRAL", m.EntityId != "", true
		case entityv1.Stance_STANCE_OMITTED:
			return "OMITTED", false, true
		}
	}
	return "", false, false
}

func resolveTargetSurfaces(raw string) ([]entityv1.Surface, error) {
	cleaned := strings.ToUpper(strings.TrimSpace(raw))
	if cleaned == "" {
		return []entityv1.Surface{entityv1.Surface_SURFACE_CHATGPT}, nil
	}
	if cleaned == "ALL" || cleaned == "ALL_SURFACES" {
		out := make([]entityv1.Surface, len(AllSupportedSurfaces))
		copy(out, AllSupportedSurfaces)
		return out, nil
	}
	surf, ok := ParseSurfaceName(cleaned)
	if !ok {
		return nil, fmt.Errorf("unsupported surface %q (expected CHATGPT, PERPLEXITY, GEMINI, CLAUDE, GROK, or ALL)", raw)
	}
	return []entityv1.Surface{surf}, nil
}

func nonNilStrings(in []string) []string {
	if in == nil {
		return []string{}
	}
	return in
}

// NewProbesHTTPHandler exposes GET /v1/probes and POST /v1/probes with strict X-Tenant-Id enforcement.
func NewProbesHTTPHandler(runner *ProbeRunner, store *ObservationStore) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		tenantID := strings.TrimSpace(req.Header.Get("X-Tenant-Id"))
		if tenantID == "" {
			writeProbeJSON(w, http.StatusUnauthorized, map[string]string{
				"error": "missing trusted X-Tenant-Id header",
			})
			return
		}

		switch req.Method {
		case http.MethodGet:
			limit := 50
			if rawLim := req.URL.Query().Get("limit"); rawLim != "" {
				if parsed, err := strconv.Atoi(rawLim); err == nil && parsed > 0 && parsed <= 200 {
					limit = parsed
				}
			}
			surfaceFilter := req.URL.Query().Get("surface")
			items := store.ListByTenant(tenantID, surfaceFilter, limit)
			writeProbeJSON(w, http.StatusOK, map[string]any{
				"tenantId": tenantID,
				"probes":   items,
			})

		case http.MethodPost:
			var body ProbeRunRequest
			dec := json.NewDecoder(http.MaxBytesReader(w, req.Body, 64<<10))
			if err := dec.Decode(&body); err != nil {
				writeProbeJSON(w, http.StatusBadRequest, map[string]string{
					"error": fmt.Sprintf("invalid JSON request body: %v", err),
				})
				return
			}
			resp, err := runner.Execute(req.Context(), tenantID, body)
			if err != nil {
				status := http.StatusBadGateway
				if errors.Is(err, ErrConsentRevoked) {
					status = http.StatusForbidden
				} else if strings.Contains(err.Error(), "unsupported surface") || strings.Contains(err.Error(), "blocked") || strings.Contains(err.Error(), "invalid") {
					status = http.StatusBadRequest
				}
				writeProbeJSON(w, status, map[string]string{
					"error": err.Error(),
				})
				return
			}
			writeProbeJSON(w, http.StatusOK, resp)

		default:
			w.Header().Set("Allow", "GET, POST")
			writeProbeJSON(w, http.StatusMethodNotAllowed, map[string]string{
				"error": "method not allowed; use GET or POST /v1/probes",
			})
		}
	})
}

func writeProbeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}
