-- 0004_connectors_and_github_installs.sql — Tenant-scoped Postgres + RLS tables for
-- MVP connectors (GSC, GA4, CMS, Git) and verified GitHub App / OAuth installations.
--
-- Never stores raw PATs, OAuth access tokens, or webhook secrets; only sanitized metadata,
-- masked hints, installation IDs, and last sync summaries are persisted.

-- 1. public.connector_configs
CREATE TABLE IF NOT EXISTS public.connector_configs (
    tenant_id      uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
    connector_type text NOT NULL CHECK (connector_type IN ('gsc', 'ga4', 'cms', 'git')),
    payload        jsonb NOT NULL DEFAULT '{}'::jsonb,
    updated_at     timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, connector_type)
);
CREATE INDEX IF NOT EXISTS idx_connector_configs_updated
    ON public.connector_configs(tenant_id, updated_at DESC);

ALTER TABLE public.connector_configs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.connector_configs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.connector_configs;
CREATE POLICY tenant_isolation ON public.connector_configs
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- 2. public.tenant_github_connections
CREATE TABLE IF NOT EXISTS public.tenant_github_connections (
    tenant_id       uuid PRIMARY KEY REFERENCES public.tenants(id) ON DELETE CASCADE,
    github_repo     text NOT NULL,
    base_branch     text NOT NULL,
    auth_mode       text NOT NULL,
    installation_id bigint NOT NULL DEFAULT 0,
    payload         jsonb NOT NULL DEFAULT '{}'::jsonb,
    updated_at      timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.tenant_github_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenant_github_connections FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.tenant_github_connections;
CREATE POLICY tenant_isolation ON public.tenant_github_connections
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
