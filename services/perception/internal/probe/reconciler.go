// internal/probe/reconciler.go — Deterministic Perception-side Brand-Truth Reconciler
// and thread-safe ConflictStore emitting first-class KnowledgeConflict records (06 §2.3).

package probe

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	engkg "github.com/engenox/kg"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

var (
	homonymConfusionRe = regexp.MustCompile(`(?i)no widely recognized|not a widely recognized|likely candidates|might be a slight misspelling|refers to one of the following|could not find verifiable|no public information|share the (?:same )?name|\b(?:two|three|several|multiple|different|distinct)\s+(?:well-known\s+|major\s+|notable\s+|different\s+|distinct\s+)?(?:companies|brands|entities|organizations|businesses)\s+(?:named|called|known as|sharing)`)
	crawlFailureRe     = regexp.MustCompile(`(?i)could not be fetched|blocked by robots\.txt|context deadline exceeded|timeout exceeded`)
	yearTokenRe        = regexp.MustCompile(`\b(19\d{2}|20\d{2})\b`)
	foundedYearRe      = regexp.MustCompile(`(?i)(?:founded|established|started|launched|incorporated)\s+(?:in\s+)?(19\d{2}|20\d{2})`)
	comparisonQueryRe  = regexp.MustCompile(`(?i)alternative|compare|competitor|\bvs\b`)
)

// ReconciledConflict is a first-class typed disagreement between Brand-Truth and a surface observation.
type ReconciledConflict struct {
	ConflictID             string   `json:"conflictId"`
	TenantID               string   `json:"tenantId"`
	ConflictType           string   `json:"conflictType"` // MISSING | WRONG | STALE | AMBIGUOUS | COMPETITOR_DISTORTION
	Severity               float64  `json:"severity"`
	Surface                string   `json:"surface"`
	Query                  string   `json:"query"`
	AIClaim                string   `json:"aiClaim"`
	BrandTruth             string   `json:"brandTruth"`
	Explainer              string   `json:"explainer"`
	Cited                  bool     `json:"cited"`
	MentionedCompetitors   []string `json:"mentionedCompetitors,omitempty"`
	KGAssertionIDs         []string `json:"kgAssertionIds,omitempty"`
	IdentificationStrategy string   `json:"identificationStrategy"`
	DetectedAt             string   `json:"detectedAt"`
}

// ConflictStore retains recent reconciled conflicts per tenant in a bounded thread-safe ring
// with optional Postgres (RLS) or local JSON file persistence.
type ConflictStore struct {
	mu          sync.RWMutex
	maxSize     int
	persistPath string
	pool        *pgxpool.Pool
	items       []ReconciledConflict
}

// NewConflictStore constructs a thread-safe ConflictStore capped at maxSize entries.
func NewConflictStore(maxSize int) *ConflictStore {
	return NewConflictStoreWithPersistence(maxSize, "")
}

// NewConflictStoreWithPersistence constructs a ConflictStore with optional disk durability.
func NewConflictStoreWithPersistence(maxSize int, persistPath string) *ConflictStore {
	if maxSize <= 0 {
		maxSize = 500
	}
	s := &ConflictStore{
		maxSize:     maxSize,
		persistPath: strings.TrimSpace(persistPath),
		items:       make([]ReconciledConflict, 0, maxSize),
	}
	s.loadFromDisk()
	return s
}

// SetPostgresPool attaches a live Postgres pool for RLS-scoped conflict persistence.
func (s *ConflictStore) SetPostgresPool(pool *pgxpool.Pool) {
	s.mu.Lock()
	s.pool = pool
	s.mu.Unlock()
}

func (s *ConflictStore) loadFromDisk() {
	if s.persistPath == "" {
		return
	}
	raw, err := os.ReadFile(s.persistPath)
	if err != nil || len(raw) == 0 {
		return
	}
	var items []ReconciledConflict
	if err := json.Unmarshal(raw, &items); err != nil {
		return
	}
	if len(items) > s.maxSize {
		items = items[len(items)-s.maxSize:]
	}
	s.items = items
}

func (s *ConflictStore) persistLocked() {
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

// Append adds one or more ReconciledConflicts, evicting oldest entries when over capacity.
func (s *ConflictStore) Append(conflicts ...ReconciledConflict) {
	if len(conflicts) == 0 {
		return
	}
	s.mu.Lock()
	s.items = append(s.items, conflicts...)
	if len(s.items) > s.maxSize {
		excess := len(s.items) - s.maxSize
		s.items = append([]ReconciledConflict(nil), s.items[excess:]...)
	}
	pool := s.pool
	if pool == nil {
		s.persistLocked()
	}
	s.mu.Unlock()

	if pool != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
		defer cancel()
		for _, item := range conflicts {
			raw, err := json.Marshal(item)
			if err != nil || strings.TrimSpace(item.TenantID) == "" {
				continue
			}
			detTime := time.Now().UTC()
			if parsed, err := time.Parse(time.RFC3339, item.DetectedAt); err == nil {
				detTime = parsed.UTC()
			}
			dbErr := engkg.WithTenantTx(ctx, pool, item.TenantID, func(tx pgx.Tx, tenantUUID string) error {
				_, execErr := tx.Exec(
					ctx,
					`INSERT INTO public.reconciled_conflicts
					   (conflict_id, tenant_id, surface, conflict_type, severity, payload, detected_at)
					 VALUES ($1, $2::uuid, $3, $4, $5, $6::jsonb, $7)
					 ON CONFLICT (conflict_id) DO UPDATE SET payload = EXCLUDED.payload, severity = EXCLUDED.severity`,
					item.ConflictID,
					tenantUUID,
					item.Surface,
					item.ConflictType,
					item.Severity,
					string(raw),
					detTime,
				)
				return execErr
			})
			if dbErr != nil {
				log.Printf("[perception][conflict-store] postgres insert failed for id=%s tenant=%s: %v", item.ConflictID, item.TenantID, dbErr)
			}
		}
	}
}

// ListByTenant returns conflicts for tenantID newest-first, optionally filtered by surface.
func (s *ConflictStore) ListByTenant(tenantID, surfaceFilter string, limit int) []ReconciledConflict {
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
		var out []ReconciledConflict
		err := engkg.WithTenantTx(ctx, pool, tenantID, func(tx pgx.Tx, _ string) error {
			filterSurf := wantSurf
			if filterSurf == "ALL" {
				filterSurf = ""
			}
			rows, qErr := tx.Query(
				ctx,
				`SELECT payload FROM public.reconciled_conflicts
				 WHERE ($1 = '' OR UPPER(surface) = $1)
				 ORDER BY detected_at DESC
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
				var item ReconciledConflict
				if jsonErr := json.Unmarshal(raw, &item); jsonErr == nil {
					out = append(out, item)
				}
			}
			return rows.Err()
		})
		if err != nil {
			log.Printf("[perception][conflict-store] postgres list failed for tenant=%s: %v", tenantID, err)
		} else if len(out) > 0 {
			return out
		}
	}

	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]ReconciledConflict, 0, limit)
	for i := len(s.items) - 1; i >= 0 && len(out) < limit; i-- {
		c := s.items[i]
		if c.TenantID != tenantID {
			continue
		}
		if wantSurf != "" && wantSurf != "ALL" && !strings.EqualFold(c.Surface, wantSurf) {
			continue
		}
		out = append(out, c)
	}
	return out
}

func buildBrandTruthLine(identity BrandIdentityContext) string {
	name := strings.TrimSpace(identity.Name)
	if name == "" {
		name = "Brand"
	}
	website := strings.TrimSpace(identity.Website)
	website = strings.TrimPrefix(strings.TrimPrefix(website, "https://"), "http://")

	var parts []string
	if website != "" {
		parts = append(parts, fmt.Sprintf("%s (%s)", name, website))
	} else {
		parts = append(parts, name)
	}
	if d := strings.TrimSpace(identity.Description); d != "" {
		parts = append(parts, d)
	}
	if f := strings.TrimSpace(identity.Founded); f != "" {
		parts = append(parts, "Founded: "+f)
	}
	if h := strings.TrimSpace(identity.HQ); h != "" {
		parts = append(parts, "HQ: "+h)
	}
	if len(identity.Founders) > 0 {
		parts = append(parts, "Founders: "+strings.Join(identity.Founders, ", "))
	}
	return strings.Join(parts, " — ")
}

func detectCompetitorMentions(text string, competitors []string) []string {
	if text == "" || len(competitors) == 0 {
		return nil
	}
	lower := strings.ToLower(text)
	var found []string
	seen := make(map[string]bool)
	for _, raw := range competitors {
		clean := strings.TrimSpace(raw)
		if clean == "" {
			continue
		}
		key := strings.ToLower(clean)
		if seen[key] {
			continue
		}
		if strings.Contains(lower, key) {
			seen[key] = true
			found = append(found, clean)
		}
	}
	return found
}

// ReconcileObservation deterministically compares a ProbeObservation against verified BrandTruth
// and emits a typed ReconciledConflict when any gap, distortion, staleness, or error exists.
func ReconcileObservation(
	obs ProbeObservation,
	identity BrandIdentityContext,
	competitors []string,
) *ReconciledConflict {
	snippet := strings.TrimSpace(obs.AnswerSnippet)
	lower := strings.ToLower(snippet)
	cited := obs.Cited || obs.BrandDomainCited
	mentionedComp := detectCompetitorMentions(snippet, competitors)
	brandTruth := buildBrandTruthLine(identity)

	// Web-grounded fallback probes test crawlability & on-site content coverage only.
	// When crawlReady=true, do NOT emit a false MISSING conflict just because Cited=false.
	if obs.Mode == "live_web_grounded" {
		if obs.CrawlReady && obs.Stance != "OMITTED" && !crawlFailureRe.MatchString(snippet) {
			return nil
		}
		cType := "MISSING"
		sev := 0.70
		exp := fmt.Sprintf(
			"Crawl-readiness fallback for %s found insufficient on-site coverage or blocked bot access on %s for %q.",
			obs.Surface,
			nonEmptyStr(identity.Website, "your website"),
			obs.Query,
		)
		if crawlFailureRe.MatchString(snippet) || obs.Stance == "NEGATIVE" {
			cType = "WRONG"
			sev = 0.85
			exp = fmt.Sprintf(
				"Crawl-readiness fallback for %s hit a crawler block or fetch failure on %s.",
				obs.Surface,
				nonEmptyStr(identity.Website, "your website"),
			)
		}
		return &ReconciledConflict{
			ConflictID:             fmt.Sprintf("cnf-%s", obs.ID),
			TenantID:               obs.TenantID,
			ConflictType:           cType,
			Severity:               sev,
			Surface:                obs.Surface,
			Query:                  obs.Query,
			AIClaim:                truncateRunes(snippet, 260),
			BrandTruth:             brandTruth,
			Explainer:              exp,
			Cited:                  false,
			KGAssertionIDs:         append([]string(nil), obs.KGNodeIDs...),
			IdentificationStrategy: obs.IdentificationStrategy,
			DetectedAt:             nonEmptyStr(obs.ObservedAt, time.Now().UTC().Format(time.RFC3339)),
		}
	}

	conflictType := ""
	severity := 0.0
	explainer := ""

	switch {
	case obs.Stance == "MISREPRESENTED" || homonymConfusionRe.MatchString(snippet):
		conflictType = "AMBIGUOUS"
		severity = 0.90
		explainer = fmt.Sprintf("%s confused %s with a namesake or could not resolve its canonical identity.", obs.Surface, nonEmptyStr(identity.Name, "the brand"))
	case (!cited || obs.Stance == "OMITTED") && (len(mentionedComp) > 0 || comparisonQueryRe.MatchString(obs.Query)):
		conflictType = "COMPETITOR_DISTORTION"
		severity = 0.85
		if len(mentionedComp) > 0 {
			explainer = fmt.Sprintf("%s cited competitor(s) (%s) without citing %s.", obs.Surface, strings.Join(mentionedComp, ", "), nonEmptyStr(identity.Name, "your brand"))
		} else {
			explainer = fmt.Sprintf("%s omitted %s on a comparison query.", obs.Surface, nonEmptyStr(identity.Name, "your brand"))
		}
	case !cited || obs.Stance == "OMITTED":
		conflictType = "MISSING"
		severity = 0.80
		explainer = fmt.Sprintf("%s omitted %s / its canonical domain on %q.", obs.Surface, nonEmptyStr(identity.Name, "your brand"), obs.Query)
	case crawlFailureRe.MatchString(snippet) || obs.Stance == "NEGATIVE":
		conflictType = "WRONG"
		severity = 0.85
		explainer = fmt.Sprintf("%s returned a negative framing or crawl/indexing block preventing authoritative citation.", obs.Surface)
	default:
		founded := strings.TrimSpace(identity.Founded)
		if len(founded) == 4 {
			if m := foundedYearRe.FindStringSubmatch(snippet); len(m) > 1 && m[1] != founded {
				conflictType = "STALE"
				severity = 0.70
				explainer = fmt.Sprintf("%s stated founding year %s instead of Brand Card truth %s.", obs.Surface, m[1], founded)
			} else if len(yearTokenRe.FindAllString(snippet, -1)) == 0 && !strings.Contains(lower, strings.ToLower(founded)) {
				conflictType = "MISSING"
				severity = 0.60
				explainer = fmt.Sprintf("%s answer omitted verified founding year %s.", obs.Surface, founded)
			}
		}
		if conflictType == "" && len(identity.Founders) > 0 {
			anyFounder := false
			for _, f := range identity.Founders {
				fClean := strings.TrimSpace(f)
				if fClean != "" && strings.Contains(lower, strings.ToLower(fClean)) {
					anyFounder = true
					break
				}
			}
			if !anyFounder {
				conflictType = "MISSING"
				severity = 0.60
				explainer = fmt.Sprintf("%s answer omitted founder attribution (%s).", obs.Surface, strings.Join(identity.Founders, ", "))
			}
		}
	}

	if conflictType == "" {
		return nil
	}

	suffix := strings.ReplaceAll(obs.ID, " ", "")
	if len(suffix) > 16 {
		suffix = suffix[len(suffix)-16:]
	}
	if suffix == "" {
		suffix = fmt.Sprintf("%d", time.Now().UnixNano())
	}

	strategy := obs.IdentificationStrategy
	if strategy == "" {
		strategy = "OBSERVATIONAL"
	}

	return &ReconciledConflict{
		ConflictID:             fmt.Sprintf("%s-%s-%s", strings.ToLower(obs.Surface), strings.ToLower(conflictType), suffix),
		TenantID:               obs.TenantID,
		ConflictType:           conflictType,
		Severity:               severity,
		Surface:                obs.Surface,
		Query:                  obs.Query,
		AIClaim:                truncateRunes(snippet, 420),
		BrandTruth:             brandTruth,
		Explainer:              explainer,
		Cited:                  cited,
		MentionedCompetitors:   mentionedComp,
		KGAssertionIDs:         obs.KGNodeIDs,
		IdentificationStrategy: strategy,
		DetectedAt:             nonEmptyStr(obs.ObservedAt, time.Now().UTC().Format(time.RFC3339)),
	}
}

func nonEmptyStr(val, fallback string) string {
	if strings.TrimSpace(val) != "" {
		return strings.TrimSpace(val)
	}
	return fallback
}

// NewConflictsHTTPHandler exposes GET /v1/conflicts scoped to X-Tenant-Id.
func NewConflictsHTTPHandler(store *ConflictStore) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		tenantID := strings.TrimSpace(req.Header.Get("X-Tenant-Id"))
		if tenantID == "" {
			writeProbeJSON(w, http.StatusUnauthorized, map[string]string{
				"error": "missing trusted X-Tenant-Id header",
			})
			return
		}
		if req.Method != http.MethodGet {
			w.Header().Set("Allow", "GET")
			writeProbeJSON(w, http.StatusMethodNotAllowed, map[string]string{
				"error": "method not allowed; use GET /v1/conflicts",
			})
			return
		}

		limit := 50
		if rawLim := req.URL.Query().Get("limit"); rawLim != "" {
			if parsed, err := strconv.Atoi(rawLim); err == nil && parsed > 0 && parsed <= 200 {
				limit = parsed
			}
		}
		surfaceFilter := req.URL.Query().Get("surface")
		conflicts := store.ListByTenant(tenantID, surfaceFilter, limit)
		writeProbeJSON(w, http.StatusOK, map[string]any{
			"tenantId":  tenantID,
			"count":     len(conflicts),
			"conflicts": conflicts,
		})
	})
}
