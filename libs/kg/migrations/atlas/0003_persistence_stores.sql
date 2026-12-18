-- 0003_persistence_stores.sql — Expand-only tenant-scoped persistence tables (pgvector + RLS).
--
-- Adds durable tables for Knowledge Graph entities, Perception observations & conflicts,
-- GDPR consent state/audit/DSRs, F8 referral pixel configs/events, Action PR proposals,
-- and Measurement outcomes & quarantine queue.
--
-- Every table carries tenant_id NOT NULL referencing public.tenants(id) ON DELETE CASCADE
-- and enforces ENABLE + FORCE ROW LEVEL SECURITY with USING + WITH CHECK tenant_isolation
-- reading current_setting('app.tenant_id', true)::uuid inside the active transaction.

-- Conditional pgvector extension (works seamlessly on CNPG/Supabase/Neon and vanilla Postgres)
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector') THEN
        CREATE EXTENSION IF NOT EXISTS vector;
    END IF;
END $$;

-- 1. public.kg_entities (Brand Card + Competitor graph snapshots per tenant)
CREATE TABLE IF NOT EXISTS public.kg_entities (
    tenant_id   uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
    entity_kind text NOT NULL CHECK (entity_kind IN ('brand_card', 'competitors')),
    payload     jsonb NOT NULL DEFAULT '{}'::jsonb,
    updated_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, entity_kind)
);
CREATE INDEX IF NOT EXISTS idx_kg_entities_updated ON public.kg_entities(tenant_id, updated_at DESC);

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') THEN
        ALTER TABLE public.kg_entities ADD COLUMN IF NOT EXISTS embedding vector(1536);
        CREATE INDEX IF NOT EXISTS idx_kg_entities_embedding
            ON public.kg_entities USING hnsw (embedding vector_cosine_ops);
    END IF;
END $$;

ALTER TABLE public.kg_entities ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.kg_entities FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.kg_entities;
CREATE POLICY tenant_isolation ON public.kg_entities
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- 2. public.probe_observations (Perception multi-sample observations)
CREATE TABLE IF NOT EXISTS public.probe_observations (
    id          text PRIMARY KEY,
    tenant_id   uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
    surface     text NOT NULL,
    mode        text NOT NULL,
    query       text NOT NULL,
    payload     jsonb NOT NULL DEFAULT '{}'::jsonb,
    observed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_probe_observations_tenant_obs
    ON public.probe_observations(tenant_id, observed_at DESC);

ALTER TABLE public.probe_observations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.probe_observations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.probe_observations;
CREATE POLICY tenant_isolation ON public.probe_observations
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- 3. public.reconciled_conflicts (Perception Brand-Truth reconciled KnowledgeConflicts)
CREATE TABLE IF NOT EXISTS public.reconciled_conflicts (
    conflict_id   text PRIMARY KEY,
    tenant_id     uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
    surface       text NOT NULL,
    conflict_type text NOT NULL,
    severity      double precision NOT NULL DEFAULT 0,
    payload       jsonb NOT NULL DEFAULT '{}'::jsonb,
    detected_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_reconciled_conflicts_tenant_det
    ON public.reconciled_conflicts(tenant_id, detected_at DESC);

ALTER TABLE public.reconciled_conflicts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reconciled_conflicts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.reconciled_conflicts;
CREATE POLICY tenant_isolation ON public.reconciled_conflicts
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- 4. public.consent_state (Per-tenant surface & purpose consent snapshot)
CREATE TABLE IF NOT EXISTS public.consent_state (
    tenant_id  uuid PRIMARY KEY REFERENCES public.tenants(id) ON DELETE CASCADE,
    payload    jsonb NOT NULL DEFAULT '{}'::jsonb,
    updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.consent_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.consent_state FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.consent_state;
CREATE POLICY tenant_isolation ON public.consent_state
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- 5. public.consent_audit_log (Immutable GDPR Art. 7 consent records)
CREATE TABLE IF NOT EXISTS public.consent_audit_log (
    id           text PRIMARY KEY,
    tenant_id    uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
    subject_type text NOT NULL,
    subject_id   text NOT NULL,
    granted      boolean NOT NULL,
    payload      jsonb NOT NULL DEFAULT '{}'::jsonb,
    recorded_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_consent_audit_log_tenant_rec
    ON public.consent_audit_log(tenant_id, recorded_at DESC);

ALTER TABLE public.consent_audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.consent_audit_log FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.consent_audit_log;
CREATE POLICY tenant_isolation ON public.consent_audit_log
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- 6. public.data_subject_requests (GDPR Art. 15-22 DSR tracking)
CREATE TABLE IF NOT EXISTS public.data_subject_requests (
    id           text PRIMARY KEY,
    tenant_id    uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
    request_type text NOT NULL,
    status       text NOT NULL,
    payload      jsonb NOT NULL DEFAULT '{}'::jsonb,
    submitted_at timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_data_subject_requests_tenant_sub
    ON public.data_subject_requests(tenant_id, submitted_at DESC);

ALTER TABLE public.data_subject_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.data_subject_requests FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.data_subject_requests;
CREATE POLICY tenant_isolation ON public.data_subject_requests
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- 7. public.pixel_site_configs (F8 opaque referral pixel site keys per tenant)
CREATE TABLE IF NOT EXISTS public.pixel_site_configs (
    site_key   text PRIMARY KEY,
    tenant_id  uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
    payload    jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pixel_site_configs_tenant
    ON public.pixel_site_configs(tenant_id);

ALTER TABLE public.pixel_site_configs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pixel_site_configs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.pixel_site_configs;
CREATE POLICY tenant_isolation ON public.pixel_site_configs
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- 8. public.pixel_events (F8 privacy-safe AI referral telemetry)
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
CREATE INDEX IF NOT EXISTS idx_pixel_events_tenant_obs
    ON public.pixel_events(tenant_id, observed_at DESC);

ALTER TABLE public.pixel_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pixel_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.pixel_events;
CREATE POLICY tenant_isolation ON public.pixel_events
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- 9. public.action_proposals (ActionService PR proposals, manifests, rollback state)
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
CREATE INDEX IF NOT EXISTS idx_action_proposals_tenant_created
    ON public.action_proposals(tenant_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_action_proposals_tenant_idem
    ON public.action_proposals(tenant_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL AND idempotency_key <> '';

ALTER TABLE public.action_proposals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.action_proposals FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.action_proposals;
CREATE POLICY tenant_isolation ON public.action_proposals
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- 10. public.measurement_outcomes (Realized causal estimates & conformal CIs)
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
CREATE INDEX IF NOT EXISTS idx_measurement_outcomes_tenant_created
    ON public.measurement_outcomes(tenant_id, created_at DESC);

ALTER TABLE public.measurement_outcomes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.measurement_outcomes FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.measurement_outcomes;
CREATE POLICY tenant_isolation ON public.measurement_outcomes
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- 11. public.measurement_quarantine (EWMA/CUSUM quarantined windows pending human review)
CREATE TABLE IF NOT EXISTS public.measurement_quarantine (
    outcome_id text PRIMARY KEY,
    tenant_id  uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
    status     text NOT NULL,
    payload    jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_measurement_quarantine_tenant_created
    ON public.measurement_quarantine(tenant_id, created_at DESC);

ALTER TABLE public.measurement_quarantine ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.measurement_quarantine FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.measurement_quarantine;
CREATE POLICY tenant_isolation ON public.measurement_quarantine
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
