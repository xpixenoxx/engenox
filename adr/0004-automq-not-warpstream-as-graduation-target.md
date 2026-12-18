# ADR-0004 — AutoMQ as the Event Bus Graduation Target over WarpStream

> **Status:** PROPOSED
> **Date:** 2026-12-12
> **Supercedes:** `16_INFRASTRUCTURE.md` (WarpStream Kafka graduation target)
> **Evidence:** `docs/29_STACK_VERIFICATION.md` §3 Swap 3 + `CLAUDE.md` §3 + `infra/tofu/modules/cell/main.tf`
> **Binds at:** Phase-2 graduation

## Context

The MVP infrastructure uses **Redpanda** (interim in-cell Kafka-compatible bus in `infra/tofu/modules/cell/main.tf`) while reserving an object-storage-native diskless Kafka graduation target for Phase 2 scale. The original blueprint named WarpStream for that graduation role. Following the acquisition of WarpStream (Confluent / IBM), vendor lock-in and pricing/control-plane assumptions changed.

## Decision

**Designate AutoMQ as the Phase-2 diskless Kafka graduation target in place of WarpStream, while continuing to operate Redpanda as the interim M0–M9/MVP bus.**

## Alternatives Considered

- **Retain WarpStream for Phase-2 graduation:** Rejected due to post-acquisition vendor risk flagged in `29_STACK_VERIFICATION.md` §3 Swap 3.
- **Migrate directly to AutoMQ during MVP (M0–M6):** Rejected per `ADR-0007` thin-column discipline; Redpanda remains sufficient and already provisioned for MVP throughput.

## Consequences

**Positives:**
- Preserves an open, S3/GCS/R2-backed diskless Kafka graduation path with zero broker-stateful disk bottlenecks at Phase-2 scale.
- Unblocks enforcement rules banning `warpstream` across `services/` and `infra/`.

**Negatives / risks:**
- Requires AutoMQ Helm/operator validation and migration runbooks when bus throughput hits graduation thresholds.

**Closure work required:**
- Keep Redpanda (`redpanda_interim`) in `infra/tofu/modules/cell/` through MVP; enforce no `warpstream` references via `tools/check-stack-drift.{sh,ps1}`.

## References

- `docs/29_STACK_VERIFICATION.md` §3 Swap 3
- `CLAUDE.md` §3 & §8
- `docs/enforcement/STACK_DRIFT_WATCHDOG.md` Category 1
