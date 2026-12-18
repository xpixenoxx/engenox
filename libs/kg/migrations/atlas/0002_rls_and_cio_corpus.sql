-- 0002_rls_and_cio_corpus.sql — Expand-only RLS + measurement.cio_corpus migration (15 §3, 17 §4).
--
-- Ensures every scoping table has ENABLE + FORCE ROW LEVEL SECURITY and an explicit
-- USING + WITH CHECK `tenant_isolation` policy baked directly into Atlas migrations,
-- and provisions `measurement.cio_corpus` with FK + RLS + tenant_isolation policy.

-- 1. Enable + force RLS and attach tenant_isolation policy on all 7 public tables
ALTER TABLE public.tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenants FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.tenants;
CREATE POLICY tenant_isolation ON public.tenants
    USING (id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE public.surfaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.surfaces FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.surfaces;
CREATE POLICY tenant_isolation ON public.surfaces
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE public.assertions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.assertions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.assertions;
CREATE POLICY tenant_isolation ON public.assertions
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE public.conflicts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.conflicts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.conflicts;
CREATE POLICY tenant_isolation ON public.conflicts
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE public.interventions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.interventions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.interventions;
CREATE POLICY tenant_isolation ON public.interventions
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE public.outcomes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.outcomes FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.outcomes;
CREATE POLICY tenant_isolation ON public.outcomes
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE public.dial_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.dial_ledger FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.dial_ledger;
CREATE POLICY tenant_isolation ON public.dial_ledger
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- 2. Provision measurement schema and RLS-enforced signed CIO corpus table
CREATE SCHEMA IF NOT EXISTS measurement;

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

CREATE INDEX IF NOT EXISTS cio_corpus_tenant_estimated_idx
    ON measurement.cio_corpus (tenant_id, estimated_at DESC);
CREATE INDEX IF NOT EXISTS cio_corpus_intervention_idx
    ON measurement.cio_corpus (intervention_id);

ALTER TABLE measurement.cio_corpus ENABLE ROW LEVEL SECURITY;
ALTER TABLE measurement.cio_corpus FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON measurement.cio_corpus;
CREATE POLICY tenant_isolation ON measurement.cio_corpus
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
