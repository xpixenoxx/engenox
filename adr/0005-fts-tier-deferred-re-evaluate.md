# ADR-0005 — Defer Verbatim-FTS Tier (Postgres FTS for MVP)

> **Status:** PROPOSED
> **Date:** 2026-12-12
> **Supercedes:** `08_DATABASE_ARCHITECTURE.md` / `16_INFRASTRUCTURE.md` (dedicated Quickwit verbatim-FTS cluster)
> **Evidence:** `docs/29_STACK_VERIFICATION.md` §3 Swap 4 + `CLAUDE.md` §3
> **Binds at:** Phase-2 corpus-search milestone

## Context

The initial stack included a dedicated sub-second object-storage full-text search tier (`Quickwit`) for searching verbatim AI probe responses and CIO corpus payloads. Following Quickwit's acquisition by Datadog and to avoid operating another distributed StatefulSet alongside PostgreSQL 17, ClickHouse, Redpanda, Valkey, and Temporal during MVP, `29_STACK_VERIFICATION.md` §3 Swap 4 deferred the external FTS cluster.

## Decision

**Defer any dedicated external full-text search cluster (`Quickwit`) and serve MVP verbatim text search using PostgreSQL built-in FTS (`tsvector` + GIN indexes) inside the existing CNPG/Postgres 17 cluster, re-evaluating the external FTS tier at Phase 2 corpus-search scale.**

## Alternatives Considered

- **Operate Quickwit or OpenSearch in M0–M6:** Rejected. Increases GKE node memory/ops overhead prematurely with negligible MVP benefit.

## Consequences

**Positives:**
- Eliminates a distributed search cluster from MVP compute/memory footprint and keeps corpus search subject to Postgres RLS policies automatically.

**Negatives / risks:**
- High-cardinality full-text scans over multi-terabyte archives will eventually require re-evaluating an external FTS tier at Phase 2.

**Closure work required:**
- Enforce no `quickwit` deployment/service references via `tools/check-stack-drift.{sh,ps1}` until a Phase-2 ADR ratifies an external FTS engine.

## References

- `docs/29_STACK_VERIFICATION.md` §3 Swap 4
- `CLAUDE.md` §3
- `docs/enforcement/STACK_DRIFT_WATCHDOG.md` Category 1
