# ADR-0006 — 2026 Cross-Family Model Roster & Gateway Adaptive Thinking Contract

> **Status:** ACCEPTED
> **Date:** 2026-12-12
> **Supercedes:** `11_AI_ARCHITECTURE.md` (2025 model identifiers & `{type: "enabled", budget_tokens}` thinking shape)
> **Evidence:** `docs/29_STACK_VERIFICATION.md` §4 + `CLAUDE.md` §2 + `services/gateway/src/client/litellm.ts`
> **Binds at:** M2

## Context

Engenox's AI Gateway (`services/gateway/`) enforces bounded, stateless seams (`Extract`, `Adjudicate`, `Draft`, `Critique`, `Embed`, `Abduce`) with a hard cross-family adversarial invariant: the `Critique` seam must run on a distinct model family (OpenAI GPT-5 or Google Gemini 3) from the Planner/Adjudicate/Draft family (Anthropic Claude 4.5 / 5 / 4.8). Legacy 2025 model aliases and Anthropic's old `thinking: { type: "enabled", budget_tokens: N }` payload cause HTTP 400 rejections or fail cross-family verification.

## Decision

**Ratify the 2026 cross-family model roster and adaptive thinking contract in `services/gateway/` (`M2`):**
- **Extract / Draft / Embed / Triage:** `claude-haiku-4-5` (and `gemini-embedding-001` / provider embedding route via LiteLLM)
- **Planner (Adjudicate, ScoreAndPlan):** `claude-opus-4-8` (`thinking: { type: "adaptive" }`)
- **Specialist (schema.org / content-brief / canonical-tag / robots.txt):** `claude-sonnet-5` (`thinking: { type: "adaptive" }`)
- **Abduce:** `claude-opus-4-8` primary (`claude-fable-5` optional per-tenant; omits explicit `thinking` block)
- **Cross-family Critic:** `gpt-5` (OpenAI) or `gemini-3` (Google) — `Critique` must fail closed if the selected Critic shares a model family with the Drafter/Planner.
- All provider SDK / LiteLLM traffic remains strictly isolated inside `services/gateway/`.

## Alternatives Considered

- **Same-family Claude Critic:** Rejected. Violates the core cross-family adversarial verification invariant (`11_AI_ARCHITECTURE.md` §2).
- **Retain `budget_tokens` parameters:** Rejected with HTTP 400 on Opus 4.8 / Sonnet 5.

## Consequences

**Positives:**
- Aligns `services/gateway/src/client/litellm.ts` model IDs and request shapes with live 2026 provider APIs and cross-family fail-closed Critic enforcement.

**Negatives / risks:**
- Requires maintaining clean model-family mapping metadata inside `services/gateway` whenever new provider model aliases roll out.

**Closure work required:**
- `tools/check-stack-drift.{sh,ps1}` blocks `budget_tokens`, legacy `web_search_20250305`/`web_fetch_20250910` strings, and provider SDK imports outside `services/gateway/`.

## References

- `docs/29_STACK_VERIFICATION.md` §4
- `CLAUDE.md` §2 & §8
- `services/gateway/src/client/litellm.ts` & `services/gateway/src/seams/critique.ts`
