# rls_introspection.py — the RLS-introspection gate (23 §3 + CLAUDE.md §7).
#
# This gate queries BOTH `pg_class` (to verify relrowsecurity AND relforcerowsecurity
# are enabled) AND `pg_policies` (to verify USING + WITH CHECK tenant_id policies)
# for EVERY scoping-required table in the Atlas-defined schema, including
# `public.tenants` and `measurement.cio_corpus`.
#
# The tenant_id MUST come from `current_setting('app.tenant_id', ...)` (the JWT-bound
# session variable, 15 §3) — a client-supplied tenant_id is a watchdog cat-4 hit.
#
# Cites: 23 §3 (RLS-introspection gate) · 15 §3 (tenant_id from JWT) · 13 §2 (schema)
#        · 0002_rls_and_cio_corpus.sql · CLAUDE.md §7/§12 (candor floor).

import os
import sys

import psycopg2
import pytest
from psycopg2.extras import RealDictCursor

# Exhaustive (schema, table, scoping_column) specification for the schema.
SCOPING_TABLES: list[tuple[str, str, str]] = [
    ("public", "tenants", "id"),
    ("public", "surfaces", "tenant_id"),
    ("public", "assertions", "tenant_id"),
    ("public", "conflicts", "tenant_id"),
    ("public", "interventions", "tenant_id"),
    ("public", "outcomes", "tenant_id"),
    ("public", "dial_ledger", "tenant_id"),
    ("measurement", "cio_corpus", "tenant_id"),
    ("public", "kg_entities", "tenant_id"),
    ("public", "probe_observations", "tenant_id"),
    ("public", "reconciled_conflicts", "tenant_id"),
    ("public", "consent_state", "tenant_id"),
    ("public", "consent_audit_log", "tenant_id"),
    ("public", "data_subject_requests", "tenant_id"),
    ("public", "pixel_site_configs", "tenant_id"),
    ("public", "pixel_events", "tenant_id"),
    ("public", "action_proposals", "tenant_id"),
    ("public", "measurement_outcomes", "tenant_id"),
    ("public", "measurement_quarantine", "tenant_id"),
]


def run_gate() -> bool:
    """Run the RLS-introspection gate. Returns True on PASS, False on FAIL."""
    db_url = os.environ.get("DATABASE_URL")
    if not db_url:
        print("SKIP: DATABASE_URL not set — RLS-introspection gate requires live Postgres")
        return True
    conn = psycopg2.connect(db_url, cursor_factory=RealDictCursor)
    try:
        with conn.cursor() as cur:
            failed_tables: list[str] = []

            for schema, table, scoping_col in SCOPING_TABLES:
                fq_name = f"{schema}.{table}"

                # 1. Verify table exists and BOTH ENABLE + FORCE RLS are set on pg_class
                cur.execute(
                    """
                    SELECT c.relrowsecurity, c.relforcerowsecurity
                    FROM pg_class c
                    JOIN pg_namespace n ON n.oid = c.relnamespace
                    WHERE n.nspname = %s
                      AND c.relname = %s
                      AND c.relkind IN ('r', 'p')
                    """,
                    (schema, table),
                )
                rls_flags = cur.fetchone()
                if not rls_flags:
                    failed_tables.append(f"{fq_name}: table missing")
                    continue
                if not rls_flags.get("relrowsecurity"):
                    failed_tables.append(
                        f"{fq_name}: ENABLE ROW LEVEL SECURITY (relrowsecurity) is FALSE"
                    )
                    continue
                if not rls_flags.get("relforcerowsecurity"):
                    failed_tables.append(
                        f"{fq_name}: FORCE ROW LEVEL SECURITY (relforcerowsecurity) is FALSE"
                    )
                    continue

                # 2. Check pg_policies for a tenant_isolation policy (USING + WITH CHECK)
                cur.execute(
                    """
                    SELECT policyname, cmd, permissive, qual, with_check
                    FROM pg_policies
                    WHERE schemaname = %s
                      AND tablename = %s
                    """,
                    (schema, table),
                )
                policies = cur.fetchall()

                if not policies:
                    failed_tables.append(f"{fq_name}: NO policies found in pg_policies")
                    continue

                has_tenant_policy = False
                for p in policies:
                    qual = (p.get("qual") or "").lower()
                    with_check = (p.get("with_check") or "").lower()
                    if (
                        scoping_col in qual
                        and "current_setting" in qual
                        and scoping_col in with_check
                        and "current_setting" in with_check
                    ):
                        has_tenant_policy = True
                        break

                if not has_tenant_policy:
                    failed_tables.append(
                        f"{fq_name}: policies exist but lack {scoping_col} + current_setting "
                        f"in BOTH USING and WITH CHECK: {policies}"
                    )

            if failed_tables:
                print("RLS-INTROSPECTION GATE FAILED:")
                for f in failed_tables:
                    print(f"  - {f}")
                return False

            print(
                f"RLS-INTROSPECTION GATE PASSED: all {len(SCOPING_TABLES)} scoping tables "
                "have ENABLE+FORCE RLS and tenant_id USING+WITH CHECK policies."
            )
            return True

    finally:
        conn.close()


def test_rls_introspection() -> None:
    if not os.environ.get("DATABASE_URL"):
        pytest.skip("DATABASE_URL not set — RLS-introspection gate requires live Postgres")
    assert run_gate(), "RLS introspection gate failed"


if __name__ == "__main__":
    success = run_gate()
    sys.exit(0 if success else 1)
