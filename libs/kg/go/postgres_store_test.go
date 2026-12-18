package kg

import (
	"context"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	entityv1 "github.com/engenox/contracts/generated/go/engenox/entity/v1"
	"google.golang.org/protobuf/types/known/timestamppb"
)

func TestNormalizeTenantUUID(t *testing.T) {
	realUUID := "00000000-0000-0000-0000-000000000001"
	if got := NormalizeTenantUUID(realUUID); got != realUUID {
		t.Fatalf("expected canonical UUID preserved, got %q", got)
	}
	if got := NormalizeTenantUUID(""); got != "" {
		t.Fatalf("expected empty string for blank input, got %q", got)
	}
	a1 := NormalizeTenantUUID("tenant-founder-1")
	a2 := NormalizeTenantUUID("tenant-founder-1")
	b := NormalizeTenantUUID("tenant-founder-2")
	if a1 == "" || a1 != a2 {
		t.Fatalf("expected deterministic non-empty UUIDv5, got %q vs %q", a1, a2)
	}
	if a1 == b {
		t.Fatalf("distinct tenants mapped to colliding UUID %q", a1)
	}
}

func TestPostgresAssertionStoreCandorGate(t *testing.T) {
	store := NewPostgresAssertionStore(nil)
	ctx := context.Background()
	now := timestamppb.Now()

	cases := []struct {
		name     string
		node     any
		wantKind string
	}{
		{
			name:     "missing id",
			node:     &entityv1.AssertedNode{TenantId: "tenant-1"},
			wantKind: "missing-id",
		},
		{
			name:     "missing tenant",
			node:     &entityv1.AssertedNode{Id: "node-1"},
			wantKind: "missing-tenant",
		},
		{
			name:     "missing valid_time",
			node:     &entityv1.AssertedNode{Id: "node-1", TenantId: "tenant-1"},
			wantKind: "missing-valid-time",
		},
		{
			name: "missing tx_time",
			node: &entityv1.AssertedNode{
				Id:        "node-1",
				TenantId:  "tenant-1",
				ValidTime: &entityv1.TimeInterval{Start: now},
			},
			wantKind: "missing-tx-time",
		},
		{
			name: "missing provenance",
			node: &entityv1.AssertedNode{
				Id:        "node-1",
				TenantId:  "tenant-1",
				ValidTime: &entityv1.TimeInterval{Start: now},
				TxTime:    &entityv1.TimeInterval{Start: now},
			},
			wantKind: "missing-provenance",
		},
		{
			name:     "unsupported type",
			node:     struct{}{},
			wantKind: "unsupported-type",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := store.Append(ctx, tc.node)
			kgErr, ok := err.(*KgError)
			if !ok {
				t.Fatalf("expected *KgError, got %T (%v)", err, err)
			}
			if kgErr.Kind != tc.wantKind {
				t.Fatalf("expected kind %q, got %q", tc.wantKind, kgErr.Kind)
			}
		})
	}
}

func TestMigration0003HasStrictRLS(t *testing.T) {
	sqlBytes, err := os.ReadFile(filepath.Join("..", "migrations", "atlas", "0003_persistence_stores.sql"))
	if err != nil {
		t.Fatalf("read 0003_persistence_stores.sql: %v", err)
	}
	sqlText := string(sqlBytes)

	expectedTables := []string{
		"public.kg_entities",
		"public.probe_observations",
		"public.reconciled_conflicts",
		"public.consent_state",
		"public.consent_audit_log",
		"public.data_subject_requests",
		"public.pixel_site_configs",
		"public.pixel_events",
		"public.action_proposals",
		"public.measurement_outcomes",
		"public.measurement_quarantine",
	}

	for _, tbl := range expectedTables {
		if !strings.Contains(sqlText, "ALTER TABLE "+tbl+" ENABLE ROW LEVEL SECURITY;") {
			t.Errorf("migration missing ENABLE ROW LEVEL SECURITY for %s", tbl)
		}
		if !strings.Contains(sqlText, "ALTER TABLE "+tbl+" FORCE ROW LEVEL SECURITY;") {
			t.Errorf("migration missing FORCE ROW LEVEL SECURITY for %s", tbl)
		}
		if !strings.Contains(sqlText, "CREATE POLICY tenant_isolation ON "+tbl) {
			t.Errorf("migration missing tenant_isolation policy for %s", tbl)
		}
	}
	if !strings.Contains(sqlText, "current_setting('app.tenant_id'") {
		t.Error("migration missing current_setting('app.tenant_id', ...) RLS expression")
	}
}

func TestClampPostgresUnix(t *testing.T) {
	if got := clampPostgresUnix(-100); !got.Equal(time.Unix(0, 0).UTC()) {
		t.Fatalf("expected negative unix clamped to epoch, got %s", got.Format(time.RFC3339))
	}
	if got := clampPostgresUnix(0); !got.Equal(time.Unix(0, 0).UTC()) {
		t.Fatalf("expected 0 unix to equal epoch, got %s", got.Format(time.RFC3339))
	}
	ts2026 := int64(1797480000)
	if got := clampPostgresUnix(ts2026); got.Unix() != ts2026 {
		t.Fatalf("expected 2026 timestamp preserved, got %d", got.Unix())
	}
	if got := clampPostgresUnix(math.MaxInt64); !got.Equal(time.Date(9999, 12, 31, 23, 59, 59, 0, time.UTC)) {
		t.Fatalf("expected MaxInt64 clamped to 9999-12-31T23:59:59Z, got %s", got.Format(time.RFC3339))
	}
}
