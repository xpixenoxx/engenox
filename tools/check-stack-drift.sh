#!/usr/bin/env bash
# tools/check-stack-drift.sh — Expanded Stack-Drift Watchdog (CLAUDE.md §8 + docs/enforcement/STACK_DRIFT_WATCHDOG.md).
# Enforces Categories 1-4: stack swaps, stale LLM API shapes, gateway leaf isolation, and security/candor invariants.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

fail=0

report_hit() {
  local rule="$1"
  local output="$2"
  if [ -n "$output" ]; then
    echo "FAIL [$rule]:"
    printf '%s\n' "$output"
    fail=1
  fi
}

# Cat 1: Unpinned GitHub Actions (@latest / @main)
report_hit "cat1-unpinned-actions" "$(grep -RnE 'uses: .*@(latest|main)\b' .github/workflows/ || true)"

# Cat 1: Forbidden stack vendors in tracked infra / services
report_hit "cat1-alloydb" "$(grep -RniE '\balloydb\b' infra/ --exclude='*.md' --exclude-dir=.terraform --exclude-dir=node_modules || true)"
report_hit "cat1-warpstream" "$(grep -RniE '\bwarpstream\b' services/ infra/ --exclude='*.md' --exclude-dir=node_modules --exclude-dir=.venv --exclude-dir=.terraform --exclude-dir=dist || true)"
report_hit "cat1-quickwit" "$(grep -RniE '\bquickwit\b' services/ infra/ --exclude='*.md' --exclude-dir=node_modules --exclude-dir=.venv --exclude-dir=.terraform --exclude-dir=dist || true)"

# Cat 1: Banned framework / ORM dependencies in manifests (excluding generated / node_modules / .venv)
manifests="$(find . -maxdepth 4 \( -name 'package.json' -o -name 'pyproject.toml' \) \
  ! -path '*/node_modules/*' ! -path '*/.venv/*' ! -path '*/.next/*' ! -path '*/dist/*' ! -path '*/generated/*')"
if [ -n "$manifests" ]; then
  # shellcheck disable=SC2086
  report_hit "cat1-banned-deps" "$(grep -En '"(express|jest|prisma|mongoose|langchain|langgraph|crewai|autogen|redux)"\s*:|(express|jest|prisma|mongoose|langchain|langgraph|crewai|autogen|redux)\s*(==|>=|~=)' $manifests || true)"
fi
if [ -f web/package.json ]; then
  report_hit "cat1-next-15-pin" "$(grep -En '"next"\s*:\s*"[\^~]?15\.' web/package.json || true)"
fi

# Cat 2: Stale Anthropic/LLM API parameters in gateway
if [ -d services/gateway/src ]; then
  report_hit "cat2-budget-tokens" "$(grep -RnE '\bbudget_tokens\b' services/gateway/src/ || true)"
fi
report_hit "cat2-stale-web-tools" "$(grep -RnE 'web_search_20250305|web_fetch_20250910' services/ --exclude-dir=node_modules --exclude-dir=.venv --exclude-dir=dist || true)"

# Cat 3: Provider SDK imports outside services/gateway/
report_hit "cat3-sdk-outside-gateway" "$(find services/ -maxdepth 5 -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.js' -o -name '*.mjs' -o -name '*.py' -o -name '*.go' \) \
  ! -path 'services/gateway/*' ! -path '*/node_modules/*' ! -path '*/.venv/*' ! -path '*/dist/*' ! -path '*/__tests__/*' \
  -exec grep -HnE '(from|import).*(@anthropic-ai/sdk|@google/genai|["\x27]openai["\x27]|["\x27]litellm["\x27])' {} + || true)"

# Cat 4: Hook bypass, hand-written bi-temporal SQL outside libs/kg, and client-supplied tenant_id in API routes
report_hit "cat4-no-verify" "$(grep -RnE -- '--no-verify\b' .github/workflows/ scripts/ || true)"
report_hit "cat4-raw-valid-time" "$(grep -RnE 'valid_time\s*@>' services/ web/src/ --exclude-dir=node_modules --exclude-dir=.venv --exclude-dir=dist --exclude-dir=.next || true)"
if [ -d web/src/app/api ]; then
  report_hit "cat4-client-tenant-id" "$(grep -RnE '\b(body|reqBody|payload)\.(tenantId|tenant_id)\b' web/src/app/api/ || true)"
fi

if [ "$fail" -ne 0 ]; then
  echo "STACK DRIFT WATCHDOG: FAILED"
  exit 1
fi

echo "stack-drift-watchdog: clean (Categories 1-4 passed)."
