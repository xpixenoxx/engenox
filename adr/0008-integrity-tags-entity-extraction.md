# ADR-0008 — Extract `IntegrityTags` into `engenox/entity/v1/integrity.proto`

> **Status:** ACCEPTED
> **Date:** 2026-12-12
> **Supercedes:** `14_EVENT_SCHEMAS.md` (initial inline placement of `IntegrityTags` in `event.proto`)
> **Evidence:** `docs/_RECOVERY.md` §80 + `pkg/contracts/proto/engenox/entity/v1/integrity.proto` + `pkg/contracts/buf.yaml`
> **Binds at:** M0 + Contracts

## Context

`IntegrityTags` (provenance signature, hash, and tamper-detection tags) originally lived inside `engenox/event/v1/event.proto`. During M0 contract stabilization (`pkg/contracts/`), `IntegrityTags` was needed cleanly across entity records (brand assertions, interventions, measurement corpus entries, and UI provenance strips) without creating circular imports from `entity/v1` into `event/v1` — violating `check-contract-graph`. Extracting `IntegrityTags` into its own entity contract file (`engenox/entity/v1/integrity.proto`) produced a file-level `buf breaking` diff against the earliest baseline commit (`docs/_RECOVERY.md:80`).

## Decision

**Ratify the extraction of `IntegrityTags` (and related `IntegrityStatus` enums) into `pkg/contracts/proto/engenox/entity/v1/integrity.proto` as `ACCEPTED`, establishing it as the canonical cross-language contract source for integrity metadata.**

## Alternatives Considered

- **Duplicate `IntegrityTags` separately in `entity/v1` and `event/v1`:** Rejected. Violates the contract-spine-first single-source-of-truth invariant (`CLAUDE.md` §4).

## Consequences

**Positives:**
- Preserves a strict DAG (`entity/v1` → `event/v1` → `service/v1`) verified by `check-contract-graph`.
- Exposes `@engenox/contracts/entity/v1/integrity` cleanly to TS, Go, Python, and `web/`.

**Negatives / risks:**
- Any historical `buf breaking` comparison targeting commits prior to `integrity.proto` will report the one-time file move; subsequent strict-add-only `v1` compatibility guarantees (`14` §5) enforce forward/backward safety against `main`.

**Closure work required:**
- Keep `pkg/contracts` leaf-only (`check-contract-graph`) and preserve `v1` additive-only evolution from this baseline onward.

## References

- `docs/_RECOVERY.md` line 80
- `pkg/contracts/proto/engenox/entity/v1/integrity.proto`
- `CLAUDE.md` §4
