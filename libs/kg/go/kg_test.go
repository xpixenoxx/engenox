package kg

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	entityv1 "github.com/engenox/contracts/generated/go/engenox/entity/v1"
	"github.com/jackc/pgx/v5/pgxpool"
	"google.golang.org/protobuf/types/known/timestamppb"
)

func TestInMemoryAssertionStore_CandorGateParity(t *testing.T) {
	ctx := context.Background()
	store := NewInMemoryAssertionStore()
	now := timestamppb.New(time.Now().UTC())
	interval := &entityv1.TimeInterval{Start: now}
	prov := &entityv1.ProvenanceRef{
		SourceType:  entityv1.ProvenanceSourceType_PROVENANCE_SOURCE_TYPE_PROBE_SAMPLE,
		SourceId:    "probe-1",
		ExtractedBy: "claude-haiku-4-5",
		SignedAt:    now,
	}

	cases := []struct {
		name     string
		node     *entityv1.AssertedNode
		wantKind string
	}{
		{
			name:     "missing id",
			node:     &entityv1.AssertedNode{TenantId: "t1", ValidTime: interval, TxTime: interval, Provenance: prov},
			wantKind: "missing-id",
		},
		{
			name:     "missing tenant",
			node:     &entityv1.AssertedNode{Id: "n1", ValidTime: interval, TxTime: interval, Provenance: prov},
			wantKind: "missing-tenant",
		},
		{
			name:     "missing valid_time",
			node:     &entityv1.AssertedNode{Id: "n1", TenantId: "t1", TxTime: interval, Provenance: prov},
			wantKind: "missing-valid-time",
		},
		{
			name:     "missing tx_time",
			node:     &entityv1.AssertedNode{Id: "n1", TenantId: "t1", ValidTime: interval, Provenance: prov},
			wantKind: "missing-tx-time",
		},
		{
			name:     "missing provenance",
			node:     &entityv1.AssertedNode{Id: "n1", TenantId: "t1", ValidTime: interval, TxTime: interval},
			wantKind: "missing-provenance",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := store.Append(ctx, tc.node)
			if err == nil {
				t.Fatalf("expected KgError %q, got nil", tc.wantKind)
			}
			kgErr, ok := err.(*KgError)
			if !ok || kgErr.Kind != tc.wantKind {
				t.Fatalf("expected KgError kind %q, got %#v", tc.wantKind, err)
			}
		})
	}

	validNode := &entityv1.AssertedNode{
		Id:         "n-valid",
		TenantId:   "t1",
		EntityType: entityv1.EntityType_ENTITY_TYPE_ORGANIZATION,
		ValidTime:  interval,
		TxTime:     interval,
		Provenance: prov,
	}
	if err := store.Append(ctx, validNode); err != nil {
		t.Fatalf("expected valid node append to succeed, got %v", err)
	}

	got, err := store.ReadAssertions(ctx, "t1", "n-valid", now.AsTime().Unix()-10, now.AsTime().Unix()+10)
	if err != nil || len(got) != 1 {
		t.Fatalf("expected 1 read assertion, got len=%d err=%v", len(got), err)
	}
}

func TestEntityRepository_BrandCardCompetitorsAndDiskPersistence(t *testing.T) {
	ctx := context.Background()
	persistFile := filepath.Join(t.TempDir(), "kg-entities.json")
	store := NewInMemoryAssertionStore()
	repo := NewEntityRepository(store, persistFile)

	savedCard, queryIDs, err := repo.SaveBrandCard(ctx, "tenant-a", BrandCardRecord{
		Name:         "GIVA Jewellery",
		Type:         "Organization",
		Website:      "https://web.giva.co",
		Description:  "925 sterling silver and lab-grown diamond jewellery.",
		Founded:      "2019",
		Founders:     []string{"Ishendra Agarwal", "Sachin Shetty"},
		Industry:     "Fine Jewellery & D2C E-Commerce",
		BuyerQueries: []string{"Best silver jewellery brands?", "What does GIVA Jewellery do?"},
	})
	if err != nil {
		t.Fatalf("SaveBrandCard failed: %v", err)
	}
	if savedCard.KGNodeID != "org:tenant-a" || len(queryIDs) != 2 {
		t.Fatalf("unexpected KG IDs: card=%+v queryIDs=%v", savedCard, queryIDs)
	}

	// Verify tenant isolation
	if _, ok := repo.GetBrandCard("tenant-b"); ok {
		t.Fatalf("expected tenant-b not to see tenant-a Brand Card")
	}

	// Verify AssertedNodes written to AssertionStore
	from := time.Now().UTC().Add(-time.Minute).Unix()
	to := time.Now().UTC().Add(time.Minute).Unix()
	orgNodes, err := store.ReadAssertions(ctx, "tenant-a", "org:tenant-a", from, to)
	if err != nil || len(orgNodes) != 1 {
		t.Fatalf("expected 1 Organization AssertedNode in AssertionStore, got len=%d err=%v", len(orgNodes), err)
	}

	// Update competitors, benchmarks, headToHead, and trajectory
	comps := []CompetitorNodeRecord{
		{ID: "comp-1", Name: "CaratLane", Website: "https://caratlane.com", Industry: "Jewellery"},
	}
	benchmarks := map[string]map[string]any{
		"comp-1": {"visibilityScore": 72},
	}
	updatedState, err := repo.UpdateCompetitorState(ctx, "tenant-a", CompetitorStatePatch{
		Competitors:           &comps,
		Benchmarks:            &benchmarks,
		HeadToHead:            map[string]any{"query": "Best silver jewellery?"},
		AppendTrajectoryPoint: map[string]any{"id": "pt-1", "brandMentionRatePct": 0},
	})
	if err != nil {
		t.Fatalf("UpdateCompetitorState failed: %v", err)
	}
	if len(updatedState.Competitors) != 1 || updatedState.Competitors[0].KGNodeID != "comp:tenant-a:comp-1" {
		t.Fatalf("unexpected competitor state: %+v", updatedState)
	}

	// Reconstruct repository from disk & confirm replay into fresh AssertionStore
	reloadedStore := NewInMemoryAssertionStore()
	reloadedRepo := NewEntityRepository(reloadedStore, persistFile)

	gotCard, ok := reloadedRepo.GetBrandCard("tenant-a")
	if !ok || gotCard.Name != "GIVA Jewellery" || len(gotCard.BuyerQueries) != 2 {
		t.Fatalf("expected persisted Brand Card after reload, got ok=%v card=%+v", ok, gotCard)
	}
	gotCompState := reloadedRepo.GetCompetitorState("tenant-a")
	if len(gotCompState.Competitors) != 1 || len(gotCompState.Trajectory) != 1 || gotCompState.HeadToHead["query"] != "Best silver jewellery?" {
		t.Fatalf("expected persisted Competitor state after reload, got %+v", gotCompState)
	}
	replayedCompNodes, err := reloadedStore.ReadAssertions(ctx, "tenant-a", "comp:tenant-a:comp-1", from, to)
	if err != nil || len(replayedCompNodes) != 1 {
		t.Fatalf("expected Competitor node replayed into reloaded AssertionStore, got len=%d err=%v", len(replayedCompNodes), err)
	}
}

func TestEntityRepository_SetPostgresPoolClearsDiskCacheAndPreparesAssertions(t *testing.T) {
	ctx := context.Background()
	persistFile := filepath.Join(t.TempDir(), "kg-entities.json")
	store := NewInMemoryAssertionStore()
	repo := NewEntityRepository(store, persistFile)

	if _, _, err := repo.SaveBrandCard(ctx, "tenant-a", BrandCardRecord{
		Name:         "Stale Disk Brand",
		Website:      "https://stale.example.com",
		BuyerQueries: []string{"Best stale brand?"},
	}); err != nil {
		t.Fatalf("SaveBrandCard failed: %v", err)
	}
	comps := []CompetitorNodeRecord{{ID: "comp-1", Name: "Stale Competitor"}}
	if _, err := repo.UpdateCompetitorState(ctx, "tenant-a", CompetitorStatePatch{
		Competitors: &comps,
	}); err != nil {
		t.Fatalf("UpdateCompetitorState failed: %v", err)
	}

	reloaded := NewEntityRepository(NewInMemoryAssertionStore(), persistFile)
	if len(reloaded.brandCards) != 1 || len(reloaded.competitors) != 1 {
		t.Fatalf("expected disk cache populated before SetPostgresPool, got brandCards=%d competitors=%d", len(reloaded.brandCards), len(reloaded.competitors))
	}

	// Attaching a non-nil Postgres pool clears stale disk cache and persistPath so Postgres is authoritative.
	reloaded.SetPostgresPool(ctx, new(pgxpool.Pool))
	if len(reloaded.brandCards) != 0 || len(reloaded.competitors) != 0 || reloaded.persistPath != "" {
		t.Fatalf("expected SetPostgresPool to clear disk cache and persistPath, got brandCards=%d competitors=%d persistPath=%q",
			len(reloaded.brandCards), len(reloaded.competitors), reloaded.persistPath)
	}

	// Verify prepareAssertionRow enforces the candor gate and supports both AssertedNode and SurfaceAssertion.
	if _, err := prepareAssertionRow(struct{}{}); err == nil {
		t.Fatalf("expected unsupported-type error from prepareAssertionRow")
	}
	now := timestamppb.New(time.Now().UTC())
	vt := &entityv1.TimeInterval{Start: now}
	assertedRow, err := prepareAssertionRow(&entityv1.AssertedNode{
		Id:         "org:tenant-a",
		TenantId:   "tenant-a",
		EntityType: entityv1.EntityType_ENTITY_TYPE_ORGANIZATION,
		ValidTime:  vt,
		TxTime:     vt,
		Provenance: &entityv1.ProvenanceRef{SourceId: "https://pixenox.com"},
	})
	if err != nil || assertedRow.predicate != "asserted_node" || assertedRow.subjectID != "org:tenant-a" {
		t.Fatalf("unexpected prepared AssertedNode row: row=%+v err=%v", assertedRow, err)
	}
	surfaceRow, err := prepareAssertionRow(&entityv1.SurfaceAssertion{
		EntityId:  "pixenox",
		TenantId:  "tenant-a",
		Surface:   entityv1.Surface_SURFACE_CHATGPT,
		ValidTime: vt,
	})
	if err != nil || surfaceRow.predicate != "surface_assertion" || surfaceRow.subjectID != "pixenox" {
		t.Fatalf("unexpected prepared SurfaceAssertion row: row=%+v err=%v", surfaceRow, err)
	}
}
