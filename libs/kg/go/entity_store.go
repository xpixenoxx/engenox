// entity_store.go — Durable, tenant-scoped bi-temporal Knowledge Graph entity repository
// for Brand Cards (Organization + BuyerQuery nodes) and Competitors (Competitor nodes,
// Entity Benchmarks, Head-to-Head reports, and Mention-Rate Trajectories).

package kg

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	entityv1 "github.com/engenox/contracts/generated/go/engenox/entity/v1"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"google.golang.org/protobuf/types/known/timestamppb"
)

// BrandCardRecord is the tenant-scoped Brand-Truth profile persisted as an Organization node + BuyerQuery nodes.
type BrandCardRecord struct {
	Name         string   `json:"name"`
	Type         string   `json:"type"`
	Website      string   `json:"website"`
	Description  string   `json:"description"`
	Founded      string   `json:"founded"`
	Founders     []string `json:"founders"`
	Employees    string   `json:"employees"`
	Industry     string   `json:"industry"`
	HQ           string   `json:"hq"`
	BuyerQueries []string `json:"buyerQueries"`
	KGNodeID     string   `json:"kgNodeId,omitempty"`
	UpdatedAt    string   `json:"updatedAt,omitempty"`
}

// CompetitorNodeRecord represents a tracked Competitor entity in the Knowledge Graph.
type CompetitorNodeRecord struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Website     string `json:"website"`
	Industry    string `json:"industry"`
	Description string `json:"description,omitempty"`
	AddedAt     string `json:"addedAt"`
	KGNodeID    string `json:"kgNodeId,omitempty"`
}

// TenantCompetitorState stores a tenant's tracked competitors, benchmark snapshots,
// latest head-to-head comparison, and mention-rate trajectory.
type TenantCompetitorState struct {
	Competitors []CompetitorNodeRecord    `json:"competitors"`
	Benchmarks  map[string]map[string]any `json:"benchmarks"`
	HeadToHead  map[string]any            `json:"headToHead,omitempty"`
	Trajectory  []map[string]any          `json:"trajectory"`
	UpdatedAt   string                    `json:"updatedAt,omitempty"`
}

// CompetitorStatePatch selectively updates fields of TenantCompetitorState.
type CompetitorStatePatch struct {
	Competitors           *[]CompetitorNodeRecord    `json:"competitors,omitempty"`
	Benchmarks            *map[string]map[string]any `json:"benchmarks,omitempty"`
	HeadToHead            map[string]any             `json:"headToHead,omitempty"`
	ClearHeadToHead       bool                       `json:"clearHeadToHead,omitempty"`
	Trajectory            *[]map[string]any          `json:"trajectory,omitempty"`
	AppendTrajectoryPoint map[string]any             `json:"appendTrajectoryPoint,omitempty"`
}

type persistedEntitySnapshot struct {
	BrandCards  map[string]BrandCardRecord       `json:"brandCards"`
	Competitors map[string]TenantCompetitorState `json:"competitors"`
}

// EntityRepository persists Organization, BuyerQuery, and Competitor entities per tenant
// with bi-temporal AssertionStore writes and optional Postgres + JSON disk durability.
type EntityRepository struct {
	mu          sync.RWMutex
	assertions  AssertionStore
	pool        *pgxpool.Pool
	persistPath string
	brandCards  map[string]BrandCardRecord
	competitors map[string]TenantCompetitorState
}

// SetPostgresPool attaches a live Postgres pool for RLS-scoped entity persistence.
// When pool is non-nil, local disk persistence and any pre-loaded disk cache entries are
// cleared so stale JSON snapshots never shadow authoritative Postgres state.
func (r *EntityRepository) SetPostgresPool(ctx context.Context, pool *pgxpool.Pool) {
	r.mu.Lock()
	r.pool = pool
	if pool != nil {
		r.persistPath = ""
		r.brandCards = make(map[string]BrandCardRecord)
		r.competitors = make(map[string]TenantCompetitorState)
	}
	r.mu.Unlock()
	_ = ctx
}

// NewEntityRepository constructs a repository wrapped around AssertionStore.
// When persistPath is non-empty, existing tenant records are restored from disk and
// replayed as bi-temporal AssertedNodes into assertions.
func NewEntityRepository(assertions AssertionStore, persistPath string) *EntityRepository {
	if assertions == nil {
		assertions = NewInMemoryAssertionStore()
	}
	repo := &EntityRepository{
		assertions:  assertions,
		persistPath: strings.TrimSpace(persistPath),
		brandCards:  make(map[string]BrandCardRecord),
		competitors: make(map[string]TenantCompetitorState),
	}
	repo.loadFromDisk()
	return repo
}

// GetBrandCard returns the tenant's persisted Brand Card if one exists.
func (r *EntityRepository) GetBrandCard(tenantID string) (BrandCardRecord, bool) {
	tid := strings.TrimSpace(tenantID)
	r.mu.RLock()
	rec, ok := r.brandCards[tid]
	pool := r.pool
	r.mu.RUnlock()
	if ok {
		return cloneBrandCard(rec), true
	}
	if pool != nil && tid != "" {
		if loaded, found := r.loadBrandCardFromPostgres(tid, pool); found {
			r.mu.Lock()
			r.brandCards[tid] = cloneBrandCard(loaded)
			r.mu.Unlock()
			return cloneBrandCard(loaded), true
		}
	}
	return BrandCardRecord{}, false
}

// SaveBrandCard persists the tenant's Brand Card, appends bi-temporal ENTITY_TYPE_ORGANIZATION
// and ENTITY_TYPE_BUYER_QUERY nodes to AssertionStore, and flushes to Postgres or disk.
func (r *EntityRepository) SaveBrandCard(
	ctx context.Context,
	tenantID string,
	card BrandCardRecord,
) (BrandCardRecord, []string, error) {
	tid := strings.TrimSpace(tenantID)
	if tid == "" {
		return BrandCardRecord{}, nil, errors.New("tenantId is required")
	}
	card.Name = strings.TrimSpace(card.Name)
	if card.Name == "" {
		return BrandCardRecord{}, nil, errors.New("brand card name is required")
	}
	if strings.TrimSpace(card.Type) == "" {
		card.Type = "Organization"
	} else {
		card.Type = strings.TrimSpace(card.Type)
	}
	card.Website = strings.TrimSpace(card.Website)
	card.Description = strings.TrimSpace(card.Description)
	card.Founded = strings.TrimSpace(card.Founded)
	card.Employees = strings.TrimSpace(card.Employees)
	card.Industry = strings.TrimSpace(card.Industry)
	card.HQ = strings.TrimSpace(card.HQ)
	card.Founders = cleanNonEmptyStrings(card.Founders)
	card.BuyerQueries = cleanNonEmptyStrings(card.BuyerQueries)
	card.KGNodeID = fmt.Sprintf("org:%s", tid)
	card.UpdatedAt = time.Now().UTC().Format(time.RFC3339)

	nodes, queryNodeIDs := buildBrandCardAssertionNodes(tid, card)

	r.mu.RLock()
	pool := r.pool
	r.mu.RUnlock()

	if pool != nil {
		if _, isPG := r.assertions.(*PostgresAssertionStore); isPG {
			preparedRows, err := prepareAssertionRows(nodes)
			if err != nil {
				return BrandCardRecord{}, nil, err
			}
			if err := WithTenantTx(ctx, pool, tid, func(tx pgx.Tx, tenantUUID string) error {
				if err := upsertEntityPayloadInTx(ctx, tx, tenantUUID, "brand_card", card); err != nil {
					return err
				}
				return insertPreparedAssertionsInTx(ctx, tx, tenantUUID, preparedRows)
			}); err != nil {
				return BrandCardRecord{}, nil, err
			}
		} else {
			if err := appendAssertionNodes(ctx, r.assertions, nodes); err != nil {
				return BrandCardRecord{}, nil, err
			}
			if err := r.upsertEntityPayloadPostgres(ctx, pool, tid, "brand_card", card); err != nil {
				return BrandCardRecord{}, nil, err
			}
		}

		r.mu.Lock()
		r.brandCards[tid] = cloneBrandCard(card)
		r.mu.Unlock()
		return cloneBrandCard(card), queryNodeIDs, nil
	}

	if err := appendAssertionNodes(ctx, r.assertions, nodes); err != nil {
		return BrandCardRecord{}, nil, err
	}

	r.mu.Lock()
	r.brandCards[tid] = cloneBrandCard(card)
	r.persistLocked()
	r.mu.Unlock()

	return cloneBrandCard(card), queryNodeIDs, nil
}

// GetCompetitorState returns a deep copy of the tenant's tracked competitors,
// benchmarks, head-to-head report, and mention-rate trajectory.
func (r *EntityRepository) GetCompetitorState(tenantID string) TenantCompetitorState {
	tid := strings.TrimSpace(tenantID)
	r.mu.RLock()
	state, ok := r.competitors[tid]
	pool := r.pool
	r.mu.RUnlock()
	if ok {
		return cloneCompetitorState(state)
	}
	if pool != nil && tid != "" {
		if loaded, found := r.loadCompetitorStateFromPostgres(tid, pool); found {
			r.mu.Lock()
			r.competitors[tid] = cloneCompetitorState(loaded)
			r.mu.Unlock()
			return cloneCompetitorState(loaded)
		}
	}
	return TenantCompetitorState{
		Competitors: []CompetitorNodeRecord{},
		Benchmarks:  make(map[string]map[string]any),
		Trajectory:  []map[string]any{},
	}
}

// UpdateCompetitorState applies a partial update to the tenant's competitor graph,
// writes ENTITY_TYPE_COMPETITOR assertions when Competitors is provided, and persists to Postgres or disk.
func (r *EntityRepository) UpdateCompetitorState(
	ctx context.Context,
	tenantID string,
	patch CompetitorStatePatch,
) (TenantCompetitorState, error) {
	tid := strings.TrimSpace(tenantID)
	if tid == "" {
		return TenantCompetitorState{}, errors.New("tenantId is required")
	}

	r.mu.RLock()
	cached, ok := r.competitors[tid]
	pool := r.pool
	r.mu.RUnlock()

	var cur TenantCompetitorState
	if ok {
		cur = cloneCompetitorState(cached)
	} else if pool != nil {
		if loaded, found := r.loadCompetitorStateFromPostgres(tid, pool); found {
			cur = cloneCompetitorState(loaded)
		} else {
			cur = TenantCompetitorState{
				Competitors: []CompetitorNodeRecord{},
				Benchmarks:  make(map[string]map[string]any),
				Trajectory:  []map[string]any{},
			}
		}
	} else {
		cur = TenantCompetitorState{
			Competitors: []CompetitorNodeRecord{},
			Benchmarks:  make(map[string]map[string]any),
			Trajectory:  []map[string]any{},
		}
	}

	var updatedCompetitors []CompetitorNodeRecord
	competitorsChanged := false
	if patch.Competitors != nil {
		competitorsChanged = true
		seen := make(map[string]bool)
		cleaned := make([]CompetitorNodeRecord, 0, len(*patch.Competitors))
		for i, c := range *patch.Competitors {
			name := strings.TrimSpace(c.Name)
			website := strings.TrimSpace(c.Website)
			if name == "" {
				continue
			}
			id := strings.TrimSpace(c.ID)
			if id == "" {
				id = fmt.Sprintf("comp-%d", i+1)
			}
			if seen[id] {
				continue
			}
			seen[id] = true
			addedAt := strings.TrimSpace(c.AddedAt)
			if addedAt == "" {
				addedAt = time.Now().UTC().Format(time.RFC3339)
			}
			cleaned = append(cleaned, CompetitorNodeRecord{
				ID:          id,
				Name:        name,
				Website:     website,
				Industry:    strings.TrimSpace(c.Industry),
				Description: strings.TrimSpace(c.Description),
				AddedAt:     addedAt,
				KGNodeID:    fmt.Sprintf("comp:%s:%s", tid, id),
			})
		}
		cur.Competitors = cleaned
		updatedCompetitors = cleaned
	}

	if patch.Benchmarks != nil {
		cur.Benchmarks = cloneNestedMap(*patch.Benchmarks)
	}
	if patch.ClearHeadToHead {
		cur.HeadToHead = nil
	} else if patch.HeadToHead != nil {
		cur.HeadToHead = cloneAnyMap(patch.HeadToHead)
	}
	if patch.Trajectory != nil {
		cur.Trajectory = cloneMapSlice(*patch.Trajectory)
		if len(cur.Trajectory) > 48 {
			cur.Trajectory = cur.Trajectory[len(cur.Trajectory)-48:]
		}
	}
	if patch.AppendTrajectoryPoint != nil {
		cur.Trajectory = append(cur.Trajectory, cloneAnyMap(patch.AppendTrajectoryPoint))
		if len(cur.Trajectory) > 48 {
			cur.Trajectory = cur.Trajectory[len(cur.Trajectory)-48:]
		}
	}
	cur.UpdatedAt = time.Now().UTC().Format(time.RFC3339)

	var compNodes []any
	if competitorsChanged {
		compNodes = buildCompetitorAssertionNodes(tid, updatedCompetitors)
	}

	if pool != nil {
		_, isPG := r.assertions.(*PostgresAssertionStore)
		var preparedRows []*preparedAssertionRow
		if competitorsChanged && isPG {
			var err error
			preparedRows, err = prepareAssertionRows(compNodes)
			if err != nil {
				return TenantCompetitorState{}, err
			}
		}

		if err := WithTenantTx(ctx, pool, tid, func(tx pgx.Tx, tenantUUID string) error {
			if err := upsertEntityPayloadInTx(ctx, tx, tenantUUID, "competitors", cur); err != nil {
				return err
			}
			if competitorsChanged && isPG {
				return insertPreparedAssertionsInTx(ctx, tx, tenantUUID, preparedRows)
			}
			return nil
		}); err != nil {
			return TenantCompetitorState{}, err
		}

		if competitorsChanged && !isPG {
			if err := appendAssertionNodes(ctx, r.assertions, compNodes); err != nil {
				return TenantCompetitorState{}, err
			}
		}

		r.mu.Lock()
		r.competitors[tid] = cloneCompetitorState(cur)
		r.mu.Unlock()
		return cloneCompetitorState(cur), nil
	}

	if competitorsChanged {
		if err := appendAssertionNodes(ctx, r.assertions, compNodes); err != nil {
			return TenantCompetitorState{}, err
		}
	}

	r.mu.Lock()
	r.competitors[tid] = cloneCompetitorState(cur)
	r.persistLocked()
	r.mu.Unlock()

	return cloneCompetitorState(cur), nil
}

func buildBrandCardAssertionNodes(tenantID string, card BrandCardRecord) ([]any, []string) {
	now := timestamppb.Now()
	vt := &entityv1.TimeInterval{Start: now}
	tt := &entityv1.TimeInterval{Start: now}
	src := card.Website
	if src == "" {
		src = "brand-card-editor"
	}

	nodes := make([]any, 0, 1+len(card.BuyerQueries))
	nodes = append(nodes, &entityv1.AssertedNode{
		Id:         fmt.Sprintf("org:%s", tenantID),
		TenantId:   tenantID,
		EntityType: entityv1.EntityType_ENTITY_TYPE_ORGANIZATION,
		ValidTime:  vt,
		TxTime:     tt,
		Provenance: &entityv1.ProvenanceRef{
			SourceType:  entityv1.ProvenanceSourceType_PROVENANCE_SOURCE_TYPE_BRAND_CARD_EDIT,
			SourceId:    src,
			ExtractedBy: "brand-card-api",
			SignedAt:    now,
		},
	})

	queryIDs := make([]string, 0, len(card.BuyerQueries))
	for i := range card.BuyerQueries {
		qid := fmt.Sprintf("query:%s:%d", tenantID, i+1)
		nodes = append(nodes, &entityv1.AssertedNode{
			Id:         qid,
			TenantId:   tenantID,
			EntityType: entityv1.EntityType_ENTITY_TYPE_BUYER_QUERY,
			ValidTime:  vt,
			TxTime:     tt,
			Provenance: &entityv1.ProvenanceRef{
				SourceType:  entityv1.ProvenanceSourceType_PROVENANCE_SOURCE_TYPE_BRAND_CARD_EDIT,
				SourceId:    card.KGNodeID,
				ExtractedBy: "brand-card-api",
				SignedAt:    now,
			},
		})
		queryIDs = append(queryIDs, qid)
	}
	return nodes, queryIDs
}

func buildCompetitorAssertionNodes(tenantID string, comps []CompetitorNodeRecord) []any {
	now := timestamppb.Now()
	vt := &entityv1.TimeInterval{Start: now}
	tt := &entityv1.TimeInterval{Start: now}

	nodes := make([]any, 0, len(comps))
	for _, c := range comps {
		src := c.Website
		if src == "" {
			src = c.Name
		}
		nodes = append(nodes, &entityv1.AssertedNode{
			Id:         c.KGNodeID,
			TenantId:   tenantID,
			EntityType: entityv1.EntityType_ENTITY_TYPE_COMPETITOR,
			ValidTime:  vt,
			TxTime:     tt,
			Provenance: &entityv1.ProvenanceRef{
				SourceType:  entityv1.ProvenanceSourceType_PROVENANCE_SOURCE_TYPE_BRAND_CARD_EDIT,
				SourceId:    src,
				ExtractedBy: "competitors-api",
				SignedAt:    now,
			},
		})
	}
	return nodes
}

func prepareAssertionRows(nodes []any) ([]*preparedAssertionRow, error) {
	rows := make([]*preparedAssertionRow, 0, len(nodes))
	for _, n := range nodes {
		row, err := prepareAssertionRow(n)
		if err != nil {
			return nil, err
		}
		rows = append(rows, row)
	}
	return rows, nil
}

func appendAssertionNodes(ctx context.Context, store AssertionStore, nodes []any) error {
	for _, n := range nodes {
		if err := store.Append(ctx, n); err != nil {
			return err
		}
	}
	return nil
}

func (r *EntityRepository) appendBrandCardAssertions(
	ctx context.Context,
	tenantID string,
	card BrandCardRecord,
) ([]string, error) {
	nodes, queryIDs := buildBrandCardAssertionNodes(tenantID, card)
	if err := appendAssertionNodes(ctx, r.assertions, nodes); err != nil {
		return nil, err
	}
	return queryIDs, nil
}

func (r *EntityRepository) appendCompetitorAssertions(
	ctx context.Context,
	tenantID string,
	comps []CompetitorNodeRecord,
) error {
	nodes := buildCompetitorAssertionNodes(tenantID, comps)
	return appendAssertionNodes(ctx, r.assertions, nodes)
}

func (r *EntityRepository) loadFromDisk() {
	if r.persistPath == "" {
		return
	}
	raw, err := os.ReadFile(r.persistPath)
	if err != nil || len(raw) == 0 {
		return
	}
	var snap persistedEntitySnapshot
	if err := json.Unmarshal(raw, &snap); err != nil {
		return
	}
	ctx := context.Background()
	for tid, card := range snap.BrandCards {
		card.Founders = cleanNonEmptyStrings(card.Founders)
		card.BuyerQueries = cleanNonEmptyStrings(card.BuyerQueries)
		r.brandCards[tid] = cloneBrandCard(card)
		_, _ = r.appendBrandCardAssertions(ctx, tid, card)
	}
	for tid, state := range snap.Competitors {
		normalized := cloneCompetitorState(state)
		r.competitors[tid] = normalized
		_ = r.appendCompetitorAssertions(ctx, tid, normalized.Competitors)
	}
}

func (r *EntityRepository) persistLocked() {
	if r.persistPath == "" {
		return
	}
	snap := persistedEntitySnapshot{
		BrandCards:  r.brandCards,
		Competitors: r.competitors,
	}
	data, err := json.MarshalIndent(snap, "", "  ")
	if err != nil {
		return
	}
	dir := filepath.Dir(r.persistPath)
	if dir != "" && dir != "." {
		_ = os.MkdirAll(dir, 0o755)
	}
	tmpPath := fmt.Sprintf("%s.tmp.%d", r.persistPath, time.Now().UnixNano())
	if err := os.WriteFile(tmpPath, data, 0o600); err != nil {
		return
	}
	if err := os.Rename(tmpPath, r.persistPath); err != nil {
		_ = os.WriteFile(r.persistPath, data, 0o600)
		_ = os.Remove(tmpPath)
	}
}

func upsertEntityPayloadInTx(
	ctx context.Context,
	tx pgx.Tx,
	tenantUUID, entityKind string,
	payload any,
) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	_, err = tx.Exec(
		ctx,
		`INSERT INTO public.kg_entities (tenant_id, entity_kind, payload, updated_at)
		 VALUES ($1::uuid, $2, $3::jsonb, now())
		 ON CONFLICT (tenant_id, entity_kind)
		 DO UPDATE SET payload = EXCLUDED.payload, updated_at = now()`,
		tenantUUID,
		entityKind,
		string(raw),
	)
	return err
}

func (r *EntityRepository) upsertEntityPayloadPostgres(
	ctx context.Context,
	pool *pgxpool.Pool,
	tenantID, entityKind string,
	payload any,
) error {
	return WithTenantTx(ctx, pool, tenantID, func(tx pgx.Tx, tenantUUID string) error {
		return upsertEntityPayloadInTx(ctx, tx, tenantUUID, entityKind, payload)
	})
}

func (r *EntityRepository) loadBrandCardFromPostgres(tenantID string, pool *pgxpool.Pool) (BrandCardRecord, bool) {
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	var card BrandCardRecord
	var found bool
	err := WithTenantTx(ctx, pool, tenantID, func(tx pgx.Tx, tenantUUID string) error {
		var raw []byte
		err := tx.QueryRow(
			ctx,
			`SELECT payload FROM public.kg_entities WHERE tenant_id = $1::uuid AND entity_kind = 'brand_card'`,
			tenantUUID,
		).Scan(&raw)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if err := json.Unmarshal(raw, &card); err != nil {
			return err
		}
		card.Founders = cleanNonEmptyStrings(card.Founders)
		card.BuyerQueries = cleanNonEmptyStrings(card.BuyerQueries)
		found = true
		return nil
	})
	if err != nil {
		log.Printf("[kg][entity-store] load brand card postgres error tenant=%s: %v", tenantID, err)
		return BrandCardRecord{}, false
	}
	if !found {
		return BrandCardRecord{}, false
	}
	return card, true
}

func (r *EntityRepository) loadCompetitorStateFromPostgres(tenantID string, pool *pgxpool.Pool) (TenantCompetitorState, bool) {
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	var state TenantCompetitorState
	var found bool
	err := WithTenantTx(ctx, pool, tenantID, func(tx pgx.Tx, tenantUUID string) error {
		var raw []byte
		err := tx.QueryRow(
			ctx,
			`SELECT payload FROM public.kg_entities WHERE tenant_id = $1::uuid AND entity_kind = 'competitors'`,
			tenantUUID,
		).Scan(&raw)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if err := json.Unmarshal(raw, &state); err != nil {
			return err
		}
		if state.Competitors == nil {
			state.Competitors = []CompetitorNodeRecord{}
		}
		if state.Benchmarks == nil {
			state.Benchmarks = make(map[string]map[string]any)
		}
		if state.Trajectory == nil {
			state.Trajectory = []map[string]any{}
		}
		found = true
		return nil
	})
	if err != nil {
		log.Printf("[kg][entity-store] load competitor state postgres error tenant=%s: %v", tenantID, err)
		return TenantCompetitorState{}, false
	}
	if !found {
		return TenantCompetitorState{}, false
	}
	return state, true
}

func cleanNonEmptyStrings(in []string) []string {
	out := make([]string, 0, len(in))
	for _, s := range in {
		if trimmed := strings.TrimSpace(s); trimmed != "" {
			out = append(out, trimmed)
		}
	}
	return out
}

func cloneBrandCard(in BrandCardRecord) BrandCardRecord {
	out := in
	out.Founders = append([]string{}, in.Founders...)
	out.BuyerQueries = append([]string{}, in.BuyerQueries...)
	return out
}

func cloneCompetitorState(in TenantCompetitorState) TenantCompetitorState {
	out := TenantCompetitorState{
		Competitors: make([]CompetitorNodeRecord, len(in.Competitors)),
		Benchmarks:  cloneNestedMap(in.Benchmarks),
		HeadToHead:  cloneAnyMap(in.HeadToHead),
		Trajectory:  cloneMapSlice(in.Trajectory),
		UpdatedAt:   in.UpdatedAt,
	}
	copy(out.Competitors, in.Competitors)
	return out
}

func cloneNestedMap(in map[string]map[string]any) map[string]map[string]any {
	out := make(map[string]map[string]any, len(in))
	for k, v := range in {
		out[k] = cloneAnyMap(v)
	}
	return out
}

func cloneMapSlice(in []map[string]any) []map[string]any {
	out := make([]map[string]any, len(in))
	for i, item := range in {
		out[i] = cloneAnyMap(item)
	}
	return out
}

func cloneAnyMap(in map[string]any) map[string]any {
	if in == nil {
		return nil
	}
	raw, err := json.Marshal(in)
	if err != nil {
		out := make(map[string]any, len(in))
		for k, v := range in {
			out[k] = v
		}
		return out
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil
	}
	return out
}
