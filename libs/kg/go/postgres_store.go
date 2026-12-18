// postgres_store.go — Postgres + pgvector + RLS persistence layer for @engenox/kg.
//
// Enforces tenant isolation inside every transaction via:
//   SELECT set_config('app.tenant_id', $1, true)
// and houses the ONLY sanctioned bi-temporal query path for `public.assertions` (13 §3).

package kg

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	entityv1 "github.com/engenox/contracts/generated/go/engenox/entity/v1"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"google.golang.org/protobuf/encoding/protojson"
)

// NormalizeTenantUUID converts an arbitrary tenant ID string into a valid Postgres UUID.
// Real UUID strings are preserved cleanly; dev labels (e.g. "tenant-founder-1") map
// deterministically to UUIDv5 (matching Python normalize_tenant_uuid bit-for-bit).
func NormalizeTenantUUID(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	if parsed, err := uuid.Parse(trimmed); err == nil {
		return parsed.String()
	}
	return uuid.NewSHA1(uuid.NameSpaceOID, []byte("engenox:tenant:"+trimmed)).String()
}

// deterministicUUID generates a stable UUIDv5 under a namespace prefix.
func deterministicUUID(prefix, value string) string {
	return uuid.NewSHA1(uuid.NameSpaceOID, []byte(prefix+":"+value)).String()
}

// OpenPostgresPool opens and pings a pgxpool.Pool with cloud/Supabase-compatible TLS & pooler defaults.
func OpenPostgresPool(ctx context.Context, databaseURL string) (*pgxpool.Pool, error) {
	trimmed := strings.TrimSpace(databaseURL)
	if trimmed == "" {
		return nil, errors.New("DATABASE_URL is empty")
	}
	lower := strings.ToLower(trimmed)
	isSupabase := strings.Contains(lower, ".supabase.co") || strings.Contains(lower, ".supabase.com")
	if isSupabase && !strings.Contains(lower, "sslmode=") {
		sep := "?"
		if strings.Contains(trimmed, "?") {
			sep = "&"
		}
		trimmed += sep + "sslmode=require"
	}

	cfg, err := pgxpool.ParseConfig(trimmed)
	if err != nil {
		return nil, fmt.Errorf("parse DATABASE_URL: %w", err)
	}
	cfg.MaxConns = 10
	cfg.MinConns = 1
	cfg.ConnConfig.ConnectTimeout = 8 * time.Second
	if strings.Contains(strings.ToLower(cfg.ConnConfig.Host), "pooler.supabase.com") {
		cfg.ConnConfig.DefaultQueryExecMode = pgx.QueryExecModeSimpleProtocol
	}

	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, fmt.Errorf("create pgx pool: %w", err)
	}
	pingCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	if err := pool.Ping(pingCtx); err != nil {
		pool.Close()
		return nil, fmt.Errorf("ping postgres: %w", err)
	}
	return pool, nil
}

// WithTenantTx starts a transaction, sets transaction-local `app.tenant_id` for PostgreSQL RLS,
// ensures the tenant row exists in `public.tenants`, and commits on success.
func WithTenantTx(
	ctx context.Context,
	pool *pgxpool.Pool,
	tenantID string,
	fn func(tx pgx.Tx, tenantUUID string) error,
) error {
	if pool == nil {
		return errors.New("postgres pool is nil")
	}
	tenantUUID := NormalizeTenantUUID(tenantID)
	if tenantUUID == "" {
		return errors.New("tenantID is required for RLS transaction")
	}

	tx, err := pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return err
	}
	defer func() {
		_ = tx.Rollback(ctx)
	}()

	if _, err := tx.Exec(ctx, `SELECT set_config('app.tenant_id', $1, true)`, tenantUUID); err != nil {
		return fmt.Errorf("set app.tenant_id: %w", err)
	}
	if _, err := tx.Exec(
		ctx,
		`INSERT INTO public.tenants (id, name) VALUES ($1::uuid, $2) ON CONFLICT (id) DO NOTHING`,
		tenantUUID,
		strings.TrimSpace(tenantID),
	); err != nil {
		return fmt.Errorf("ensure tenant root: %w", err)
	}

	if err := fn(tx, tenantUUID); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// ApplyPersistenceSchema idempotently creates the core + M5 tables with pgvector (when available)
// and ENABLE/FORCE ROW LEVEL SECURITY policies.
func ApplyPersistenceSchema(ctx context.Context, pool *pgxpool.Pool) error {
	if pool == nil {
		return errors.New("postgres pool is nil")
	}
	_, err := pool.Exec(ctx, schemaBootstrapSQL)
	if err != nil {
		return fmt.Errorf("apply persistence schema: %w", err)
	}
	return nil
}

const (
	minPostgresUnix int64 = 0            // 1970-01-01T00:00:00Z
	maxPostgresUnix int64 = 253402300799 // 9999-12-31T23:59:59Z
)

func clampPostgresUnix(sec int64) time.Time {
	if sec < minPostgresUnix {
		sec = minPostgresUnix
	}
	if sec > maxPostgresUnix {
		sec = maxPostgresUnix
	}
	return time.Unix(sec, 0).UTC()
}

type storedAssertionEnvelope struct {
	Kind    string          `json:"_kind"`
	Payload json.RawMessage `json:"payload"`
}

type preparedAssertionRow struct {
	tenantID    string
	subjectID   string
	predicate   string
	literalJSON string
	validStart  time.Time
	validEnd    *time.Time
	txStart     time.Time
	txEnd       *time.Time
	provUUID    string
	tagsJSON    string
}

func prepareAssertionRow(node any) (*preparedAssertionRow, error) {
	var (
		tenantID   string
		subjectID  string
		predicate  string
		provSource string
		validStart time.Time
		validEnd   *time.Time
		txStart    time.Time
		txEnd      *time.Time
		envelope   storedAssertionEnvelope
	)

	switch n := node.(type) {
	case *entityv1.AssertedNode:
		id := n.GetId()
		if id == "" {
			return nil, &KgError{Kind: "missing-id", NodeId: ""}
		}
		tenantID = n.GetTenantId()
		if tenantID == "" {
			return nil, &KgError{Kind: "missing-tenant", NodeId: id}
		}
		vt := n.GetValidTime()
		if vt == nil || vt.GetStart() == nil {
			return nil, &KgError{Kind: "missing-valid-time", NodeId: id}
		}
		tt := n.GetTxTime()
		if tt == nil || tt.GetStart() == nil {
			return nil, &KgError{Kind: "missing-tx-time", NodeId: id}
		}
		if n.GetProvenance() == nil {
			return nil, &KgError{Kind: "missing-provenance", NodeId: id}
		}
		subjectID = id
		predicate = "asserted_node"
		provSource = n.GetProvenance().GetSourceId()
		if provSource == "" {
			provSource = id
		}
		validStart = vt.GetStart().AsTime().UTC()
		if vt.GetEnd() != nil {
			t := vt.GetEnd().AsTime().UTC()
			validEnd = &t
		}
		txStart = tt.GetStart().AsTime().UTC()
		if tt.GetEnd() != nil {
			t := tt.GetEnd().AsTime().UTC()
			txEnd = &t
		}
		raw, err := protojson.Marshal(n)
		if err != nil {
			return nil, fmt.Errorf("marshal AssertedNode: %w", err)
		}
		envelope = storedAssertionEnvelope{Kind: "AssertedNode", Payload: raw}

	case *entityv1.SurfaceAssertion:
		id := n.GetEntityId()
		tenantID = n.GetTenantId()
		if tenantID == "" {
			return nil, &KgError{Kind: "missing-tenant", NodeId: id}
		}
		vt := n.GetValidTime()
		if vt == nil || vt.GetStart() == nil {
			return nil, &KgError{Kind: "missing-valid-time", NodeId: id}
		}
		subjectID = id
		predicate = "surface_assertion"
		provSource = fmt.Sprintf("surface:%s:%s", n.GetSurface().String(), id)
		validStart = vt.GetStart().AsTime().UTC()
		if vt.GetEnd() != nil {
			t := vt.GetEnd().AsTime().UTC()
			validEnd = &t
		}
		txStart = time.Now().UTC()
		raw, err := protojson.Marshal(n)
		if err != nil {
			return nil, fmt.Errorf("marshal SurfaceAssertion: %w", err)
		}
		envelope = storedAssertionEnvelope{Kind: "SurfaceAssertion", Payload: raw}

	default:
		return nil, &KgError{Kind: "unsupported-type", NodeId: ""}
	}

	literalBytes, err := json.Marshal(envelope)
	if err != nil {
		return nil, err
	}
	provUUID := deterministicUUID("engenox:prov", provSource)
	tagsBytes, _ := json.Marshal(map[string]string{
		"kind":        envelope.Kind,
		"rawTenantId": tenantID,
	})

	return &preparedAssertionRow{
		tenantID:    tenantID,
		subjectID:   subjectID,
		predicate:   predicate,
		literalJSON: string(literalBytes),
		validStart:  validStart,
		validEnd:    validEnd,
		txStart:     txStart,
		txEnd:       txEnd,
		provUUID:    provUUID,
		tagsJSON:    string(tagsBytes),
	}, nil
}

func insertPreparedAssertionsInTx(
	ctx context.Context,
	tx pgx.Tx,
	tenantUUID string,
	rows []*preparedAssertionRow,
) error {
	if len(rows) == 0 {
		return nil
	}
	var sqlBuilder strings.Builder
	sqlBuilder.WriteString(
		`INSERT INTO public.assertions (
			tenant_id, subject_id, predicate, object_literal,
			valid_time, tx_time, provenance_id, integrity_tags
		) VALUES `,
	)
	args := make([]any, 0, len(rows)*10)
	for i, row := range rows {
		if i > 0 {
			sqlBuilder.WriteString(", ")
		}
		base := i * 10
		fmt.Fprintf(
			&sqlBuilder,
			"($%d::uuid, $%d, $%d, $%d::jsonb, tstzrange($%d::timestamptz, $%d::timestamptz, '[)'), tstzrange($%d::timestamptz, $%d::timestamptz, '[)'), $%d::uuid, $%d::jsonb)",
			base+1, base+2, base+3, base+4, base+5, base+6, base+7, base+8, base+9, base+10,
		)
		args = append(
			args,
			tenantUUID,
			row.subjectID,
			row.predicate,
			row.literalJSON,
			row.validStart,
			row.validEnd,
			row.txStart,
			row.txEnd,
			row.provUUID,
			row.tagsJSON,
		)
	}
	_, err := tx.Exec(ctx, sqlBuilder.String(), args...)
	return err
}

// PostgresAssertionStore implements AssertionStore backed by RLS-scoped Postgres `public.assertions`.
type PostgresAssertionStore struct {
	pool *pgxpool.Pool
}

// NewPostgresAssertionStore creates an AssertionStore backed by a live Postgres pool.
func NewPostgresAssertionStore(pool *pgxpool.Pool) *PostgresAssertionStore {
	return &PostgresAssertionStore{pool: pool}
}

func (s *PostgresAssertionStore) Append(ctx context.Context, node any) error {
	row, err := prepareAssertionRow(node)
	if err != nil {
		return err
	}
	if s.pool == nil {
		return errors.New("postgres assertion store pool is nil")
	}

	return WithTenantTx(ctx, s.pool, row.tenantID, func(tx pgx.Tx, tenantUUID string) error {
		return insertPreparedAssertionsInTx(ctx, tx, tenantUUID, []*preparedAssertionRow{row})
	})
}

func (s *PostgresAssertionStore) ReadAssertions(
	ctx context.Context,
	tenantID, entityID string,
	validFrom, validTo int64,
) ([]any, error) {
	if s.pool == nil {
		return nil, errors.New("postgres assertion store pool is nil")
	}
	fromTS := clampPostgresUnix(validFrom)
	toTS := clampPostgresUnix(validTo)

	var results []any
	err := WithTenantTx(ctx, s.pool, tenantID, func(tx pgx.Tx, _ string) error {
		rows, err := tx.Query(
			ctx,
			`SELECT object_literal
			 FROM public.assertions
			 WHERE ($1 = '' OR subject_id = $1)
			   AND valid_time && tstzrange($2::timestamptz, $3::timestamptz, '[]')
			 ORDER BY created_at ASC`,
			strings.TrimSpace(entityID),
			fromTS,
			toTS,
		)
		if err != nil {
			return err
		}
		defer rows.Close()

		for rows.Next() {
			var raw []byte
			if err := rows.Scan(&raw); err != nil {
				return err
			}
			var env storedAssertionEnvelope
			if err := json.Unmarshal(raw, &env); err != nil {
				continue
			}
			switch env.Kind {
			case "AssertedNode":
				var node entityv1.AssertedNode
				if err := protojson.Unmarshal(env.Payload, &node); err == nil {
					results = append(results, &node)
				}
			case "SurfaceAssertion":
				var sa entityv1.SurfaceAssertion
				if err := protojson.Unmarshal(env.Payload, &sa); err == nil {
					results = append(results, &sa)
				}
			}
		}
		return rows.Err()
	})
	if err != nil {
		return nil, err
	}
	return results, nil
}

const schemaBootstrapSQL = `
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector') THEN
        CREATE EXTENSION IF NOT EXISTS vector;
    END IF;
END $$;

CREATE SCHEMA IF NOT EXISTS measurement;

CREATE TABLE IF NOT EXISTS public.tenants (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name       text NOT NULL,
    plan       text NOT NULL DEFAULT 'starter',
    settings   jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.assertions (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id      uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
    subject_id     text NOT NULL,
    predicate      text NOT NULL,
    object_id      text,
    object_literal jsonb,
    valid_time     tstzrange NOT NULL,
    tx_time        tstzrange NOT NULL,
    provenance_id  uuid NOT NULL,
    integrity_tags jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_assertions_tenant_subj_valid ON public.assertions(tenant_id, subject_id, valid_time);
CREATE INDEX IF NOT EXISTS idx_assertions_tenant_tx ON public.assertions(tenant_id, tx_time);

CREATE TABLE IF NOT EXISTS public.dial_ledger (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id  uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
    action     text NOT NULL,
    axis_count integer NOT NULL,
    decision   text NOT NULL,
    reasons    jsonb NOT NULL DEFAULT '[]'::jsonb,
    tx_time    timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_dial_ledger_tenant_tx ON public.dial_ledger(tenant_id, tx_time DESC);

CREATE TABLE IF NOT EXISTS public.kg_entities (
    tenant_id   uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
    entity_kind text NOT NULL CHECK (entity_kind IN ('brand_card', 'competitors')),
    payload     jsonb NOT NULL DEFAULT '{}'::jsonb,
    updated_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, entity_kind)
);

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') THEN
        ALTER TABLE public.kg_entities ADD COLUMN IF NOT EXISTS embedding vector(1536);
        CREATE INDEX IF NOT EXISTS idx_kg_entities_embedding
            ON public.kg_entities USING hnsw (embedding vector_cosine_ops);
    END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.probe_observations (
    id          text PRIMARY KEY,
    tenant_id   uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
    surface     text NOT NULL,
    mode        text NOT NULL,
    query       text NOT NULL,
    payload     jsonb NOT NULL DEFAULT '{}'::jsonb,
    observed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_probe_observations_tenant_obs ON public.probe_observations(tenant_id, observed_at DESC);

CREATE TABLE IF NOT EXISTS public.reconciled_conflicts (
    conflict_id   text PRIMARY KEY,
    tenant_id     uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
    surface       text NOT NULL,
    conflict_type text NOT NULL,
    severity      double precision NOT NULL DEFAULT 0,
    payload       jsonb NOT NULL DEFAULT '{}'::jsonb,
    detected_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_reconciled_conflicts_tenant_det ON public.reconciled_conflicts(tenant_id, detected_at DESC);

CREATE TABLE IF NOT EXISTS public.consent_state (
    tenant_id  uuid PRIMARY KEY REFERENCES public.tenants(id) ON DELETE CASCADE,
    payload    jsonb NOT NULL DEFAULT '{}'::jsonb,
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.consent_audit_log (
    id           text PRIMARY KEY,
    tenant_id    uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
    subject_type text NOT NULL,
    subject_id   text NOT NULL,
    granted      boolean NOT NULL,
    payload      jsonb NOT NULL DEFAULT '{}'::jsonb,
    recorded_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_consent_audit_log_tenant_rec ON public.consent_audit_log(tenant_id, recorded_at DESC);

CREATE TABLE IF NOT EXISTS public.data_subject_requests (
    id           text PRIMARY KEY,
    tenant_id    uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
    request_type text NOT NULL,
    status       text NOT NULL,
    payload      jsonb NOT NULL DEFAULT '{}'::jsonb,
    submitted_at timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_data_subject_requests_tenant_sub ON public.data_subject_requests(tenant_id, submitted_at DESC);

CREATE TABLE IF NOT EXISTS public.pixel_site_configs (
    site_key   text PRIMARY KEY,
    tenant_id  uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
    payload    jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pixel_site_configs_tenant ON public.pixel_site_configs(tenant_id);

CREATE TABLE IF NOT EXISTS public.pixel_events (
    event_id     text PRIMARY KEY,
    tenant_id    uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
    site_key     text NOT NULL,
    surface      text NOT NULL,
    confidence   text NOT NULL,
    landing_path text NOT NULL,
    payload      jsonb NOT NULL DEFAULT '{}'::jsonb,
    observed_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pixel_events_tenant_obs ON public.pixel_events(tenant_id, observed_at DESC);

CREATE TABLE IF NOT EXISTS public.action_proposals (
    proposal_id     text PRIMARY KEY,
    tenant_id       uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
    idempotency_key text,
    conflict_id     text NOT NULL,
    state           text NOT NULL,
    payload         jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_action_proposals_tenant_created ON public.action_proposals(tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.measurement_outcomes (
    outcome_id            text PRIMARY KEY,
    tenant_id             uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
    intervention_id       text NOT NULL,
    point_estimate        double precision,
    ci_low                double precision,
    ci_high               double precision,
    sample_count          integer NOT NULL DEFAULT 0,
    foreign_change_status integer NOT NULL DEFAULT 0,
    payload               jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_measurement_outcomes_tenant_created ON public.measurement_outcomes(tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.measurement_quarantine (
    outcome_id text PRIMARY KEY,
    tenant_id  uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
    status     text NOT NULL,
    payload    jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_measurement_quarantine_tenant_created ON public.measurement_quarantine(tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS measurement.cio_corpus (
    id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    intervention_id     text NOT NULL,
    tenant_id           uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
    estimator           text NOT NULL,
    lift                double precision,
    lift_ci_lower       double precision,
    lift_ci_upper       double precision,
    status              text NOT NULL CHECK (status IN ('ok', 'fallback', 'infeasible')),
    integrity_tags      jsonb NOT NULL DEFAULT '{}'::jsonb,
    foreign_change_tags jsonb,
    estimated_at        timestamptz NOT NULL,
    canonical_json      text NOT NULL,
    signature           bytea NOT NULL,
    created_at          timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.connector_configs (
    tenant_id      uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
    connector_type text NOT NULL CHECK (connector_type IN ('gsc', 'ga4', 'cms', 'git')),
    payload        jsonb NOT NULL DEFAULT '{}'::jsonb,
    updated_at     timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, connector_type)
);
CREATE INDEX IF NOT EXISTS idx_connector_configs_updated ON public.connector_configs(tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS public.tenant_github_connections (
    tenant_id       uuid PRIMARY KEY REFERENCES public.tenants(id) ON DELETE CASCADE,
    github_repo     text NOT NULL,
    base_branch     text NOT NULL,
    auth_mode       text NOT NULL,
    installation_id bigint NOT NULL DEFAULT 0,
    payload         jsonb NOT NULL DEFAULT '{}'::jsonb,
    updated_at      timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenants FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.tenants;
CREATE POLICY tenant_isolation ON public.tenants
    USING (id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE public.assertions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.assertions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.assertions;
CREATE POLICY tenant_isolation ON public.assertions
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE public.dial_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.dial_ledger FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.dial_ledger;
CREATE POLICY tenant_isolation ON public.dial_ledger
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE public.kg_entities ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.kg_entities FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.kg_entities;
CREATE POLICY tenant_isolation ON public.kg_entities
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE public.probe_observations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.probe_observations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.probe_observations;
CREATE POLICY tenant_isolation ON public.probe_observations
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE public.reconciled_conflicts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reconciled_conflicts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.reconciled_conflicts;
CREATE POLICY tenant_isolation ON public.reconciled_conflicts
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE public.consent_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.consent_state FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.consent_state;
CREATE POLICY tenant_isolation ON public.consent_state
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE public.consent_audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.consent_audit_log FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.consent_audit_log;
CREATE POLICY tenant_isolation ON public.consent_audit_log
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE public.data_subject_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.data_subject_requests FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.data_subject_requests;
CREATE POLICY tenant_isolation ON public.data_subject_requests
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE public.pixel_site_configs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pixel_site_configs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.pixel_site_configs;
CREATE POLICY tenant_isolation ON public.pixel_site_configs
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE public.pixel_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pixel_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.pixel_events;
CREATE POLICY tenant_isolation ON public.pixel_events
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE public.action_proposals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.action_proposals FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.action_proposals;
CREATE POLICY tenant_isolation ON public.action_proposals
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE public.measurement_outcomes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.measurement_outcomes FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.measurement_outcomes;
CREATE POLICY tenant_isolation ON public.measurement_outcomes
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE public.measurement_quarantine ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.measurement_quarantine FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.measurement_quarantine;
CREATE POLICY tenant_isolation ON public.measurement_quarantine
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE measurement.cio_corpus ENABLE ROW LEVEL SECURITY;
ALTER TABLE measurement.cio_corpus FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON measurement.cio_corpus;
CREATE POLICY tenant_isolation ON measurement.cio_corpus
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE public.connector_configs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.connector_configs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.connector_configs;
CREATE POLICY tenant_isolation ON public.connector_configs
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE public.tenant_github_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenant_github_connections FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.tenant_github_connections;
CREATE POLICY tenant_isolation ON public.tenant_github_connections
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
`
