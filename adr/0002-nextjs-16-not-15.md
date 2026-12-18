# ADR-0002 — Next.js 16 over 15

> **Status:** ACCEPTED
> **Date:** 2026-12-12
> **Supercedes:** `00_FOUNDATION_FINAL.md` §1 layer 1 (Next.js 15 pin)
> **Evidence:** `docs/29_STACK_VERIFICATION.md` §3 Swap 1 + `web/package.json` (`next: "^16"`) + `web/next.config.ts`
> **Binds at:** M6

## Context

The frozen architecture initially referenced Next.js 15 alongside React 19 App Router and Turbopack. During M6 (`web/` and `@engenox/design-system`), verified React 19 runtime stability, Turbopack production bundling, and App Router Proxy/Middleware APIs stabilized cleanly on **Next.js 16** (`16.2.10` in the workspace). Continuing to pin Next.js 15 would hold back React 19 compatibility and App Router build improvements already exercised across `web/`.

Additionally, during local/Windows pnpm production builds on Next.js 16 Turbopack, listing pure-JS ESM ConnectRPC client libraries (`@connectrpc/connect`, `@connectrpc/connect-web`, `@connectrpc/connect-next`) in `serverExternalPackages` triggered concurrent external junction-point collisions under `.next/node_modules`. Removing them from `serverExternalPackages` lets Turbopack bundle the client cleanly on Windows and Linux.

## Decision

**Standardize `web/` on Next.js 16 (with React 19, TypeScript strict, and Turbopack bundling without `@connectrpc/*` in `serverExternalPackages`), ratifying Swap 1 as `ACCEPTED` at M6.**

## Alternatives Considered

- **Pin `web/package.json` back to Next.js 15.x:** Rejected. Forces downgrading App Router / React 19 integrations already verified against `web/` and `@engenox/design-system`.
- **Force Webpack-only builds (`next build --webpack`) to work around `serverExternalPackages`:** Rejected. Removing unnecessary `@connectrpc/*` entries from `serverExternalPackages` resolves the issue directly without forfeiting Turbopack compilation speed.

## Consequences

**Positives:**
- Next.js 16.2.10 compiles all App Router static pages and dynamic `/api/*` BFF route handlers cleanly under Turbopack.
- Removes ambiguity in `STACK_DRIFT_WATCHDOG.md` Category 1 (`next: "^15"` is now forbidden post-M6 ratification).

**Negatives / risks:**
- Next.js 16 deprecates the `middleware.ts` file convention in favor of `proxy.ts` (currently a build warning only; migration tracked separately if Next 17 drops `middleware.ts`).

**Closure work required:**
- `tools/check-stack-drift.{sh,ps1}` enforces that `web/package.json` does not regress to `"next": "^15"`.

## References

- `docs/29_STACK_VERIFICATION.md` §3 Swap 1
- `CLAUDE.md` §3 Swap table (`adr/0002-nextjs-16-not-15.md`)
- `web/next.config.ts` & `web/package.json`
