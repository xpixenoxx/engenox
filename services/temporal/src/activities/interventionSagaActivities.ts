// activities/interventionSagaActivities.ts — InterventionSaga activity implementations.
//
// Each activity is an independent Temporal activity — retriable, traced, idempotent.

import { create } from "@bufbuild/protobuf";
import { decide, type DialAction } from "@engenox/cedar/cedar";
import { InterventionParamsSchema, type InterventionParams } from "@engenox/contracts/entity/v1/intervention";
import { DiffReviewResultSchema } from "@engenox/contracts/service/v1/action";
import { proposeIntervention } from "../client/actionClient.js";

const PLATFORM_DENY_PATTERNS: readonly RegExp[] = [
  /(^|\/)\.env/i,
  /(^|\/)package\.json$/i,
  /^\.github\//i,
  /\.sh$/i,
  /(^|\/)Dockerfile$/i,
];

function extractTargetPaths(params: Record<string, unknown>): string[] {
  if (typeof params.path === "string" && params.path.trim()) {
    return [params.path.trim()];
  }
  if (typeof params.filePath === "string" && params.filePath.trim()) {
    return [params.filePath.trim()];
  }
  const inner = params.params as { case?: string; value?: { entityId?: string } } | undefined;
  if (inner?.case === "schemaJsonLd" || typeof params.schemaJsonLd === "string") {
    return ["schema.jsonld"];
  }
  if (inner?.case === "contentBrief" || typeof params.contentBrief === "string") {
    return ["content-brief.md"];
  }
  if (inner?.case === "brandCardField" && inner.value?.entityId) {
    return [`brand-card/${inner.value.entityId}.json`];
  }
  return [];
}

function globMatches(pattern: string, targetPath: string): boolean {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "(?:.*/)?")
    .replace(/\*\*/g, ".*")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]");
  return new RegExp(`^${escaped}$`).test(targetPath);
}

// ============================================================================
// STEP 1: Allow-list-glob (default-empty / fail-closed, 15 §5a).
// ============================================================================

export async function checkAllowList(input: {
  tenantId: string;
  params: Record<string, unknown>;
  githubRepo: string;
}): Promise<{ allowed: boolean; matchedGlob: string }> {
  const paths = extractTargetPaths(input.params);
  if (paths.length === 0) {
    return { allowed: false, matchedGlob: "" };
  }

  for (const p of paths) {
    if (PLATFORM_DENY_PATTERNS.some((re) => re.test(p))) {
      return { allowed: false, matchedGlob: "" };
    }
  }

  let tenantGlobs: string[] = [];
  const rawMap = process.env.ACTION_TENANT_ALLOW_GLOBS?.trim();
  if (rawMap) {
    try {
      const parsed = JSON.parse(rawMap) as Record<string, unknown>;
      const list = parsed[input.tenantId];
      if (Array.isArray(list)) {
        tenantGlobs = list.filter((x): x is string => typeof x === "string" && x.length > 0);
      }
    } catch {
      return { allowed: false, matchedGlob: "" };
    }
  }

  if (tenantGlobs.length === 0) {
    return { allowed: false, matchedGlob: "" };
  }

  let firstMatch = "";
  for (const p of paths) {
    const match = tenantGlobs.find((g) => globMatches(g, p));
    if (!match) {
      return { allowed: false, matchedGlob: "" };
    }
    if (!firstMatch) firstMatch = match;
  }

  return { allowed: true, matchedGlob: firstMatch };
}

// ============================================================================
// STEP 2: Rule-based diff-review blocker (NO LLM).
// ============================================================================

function isAllowedUrlHost(rawUrl: string, brandWebsite?: unknown): boolean {
  try {
    const parsed = new URL(rawUrl.replace(/[),.;'"]+$/, ""));
    const host = parsed.hostname.toLowerCase();
    if (host === "schema.org" || host === "www.schema.org") {
      return true;
    }
    if (typeof brandWebsite === "string" && brandWebsite.trim()) {
      const normalizedBrand = /^https?:\/\//i.test(brandWebsite.trim())
        ? brandWebsite.trim()
        : `https://${brandWebsite.trim()}`;
      const brandHost = new URL(normalizedBrand).hostname.toLowerCase();
      if (host === brandHost || host.endsWith(`.${brandHost}`)) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

export async function runDiffReview(input: {
  tenantId: string;
  params: Record<string, unknown>;
}): Promise<ReturnType<typeof create<typeof DiffReviewResultSchema>>> {
  const reasons: string[] = [];

  const content = JSON.stringify(input.params);
  const urlMatches = content.match(/https?:\/\/[^\s"'<>\\]+/gi) ?? [];
  const disallowedUrls = urlMatches.filter((u) => !isAllowedUrlHost(u, input.params.brandWebsite));
  if (disallowedUrls.length > 0) {
    reasons.push("External URL detected in intervention content (blocked by diff-review rule)");
  }

  if (
    content.includes("location.href") ||
    content.includes("window.location") ||
    /meta\s+http-equiv\s*=\s*["']?refresh/i.test(content)
  ) {
    reasons.push("Redirect chain detected (blocked by diff-review rule)");
  }

  if (
    content.includes("package.json") ||
    content.match(/"scripts"/) ||
    /<script[\s>]/i.test(content) ||
    /javascript:/i.test(content)
  ) {
    reasons.push("Package.json or script injection detected (blocked by diff-review rule)");
  }

  return create(DiffReviewResultSchema, {
    blocked: reasons.length > 0,
    reasons,
    matchedGlob: "N/A",
  });
}

// ============================================================================
// STEP 3: Cedar two-pass gate (@engenox/cedar real WASM policy evaluation)
// ============================================================================

function parseDialAction(raw: unknown): DialAction {
  if (raw === "escalate" || raw === "demote" || raw === "propose") {
    return raw;
  }
  return "propose";
}

export async function runCedarGate(input: {
  tenantId: string;
  params: Record<string, unknown>;
}): Promise<{ auditTrail: string[]; authorized: boolean }> {
  const action = parseDialAction(input.params.dialAction);
  const rawAxisCount = input.params.axisCount;
  const axisCount =
    typeof rawAxisCount === "number" && Number.isFinite(rawAxisCount) ? Math.floor(rawAxisCount) : 0;

  const verdictResult = decide({
    tenantId: input.tenantId,
    action,
    axisCount,
  });

  if (verdictResult.isErr()) {
    return {
      auditTrail: [
        `CEDAR PASS 1: structural rejection — kind=${verdictResult.error.kind}`,
      ],
      authorized: false,
    };
  }

  const verdict = verdictResult.value;
  return {
    auditTrail: [
      "CEDAR PASS 1: structural validation — policy schema matches",
      `CEDAR PASS 2: isAuthorized — action=${action}, axisCount=${axisCount}, resource=Dial::the-dial, policies=[${verdict.reasons.join(",")}] — RESULT: ${verdict.decision.toUpperCase()}`,
    ],
    authorized: verdict.decision === "allow",
  };
}

// ============================================================================
// STEP 5: GitHub PR creation via ActionService (the ONLY external side-effect).
// ============================================================================

export async function createGitHubPr(input: {
  tenantId: string;
  params: Record<string, unknown>;
  githubRepo: string;
  baseBranch: string;
  idempotencyKey: string;
}): Promise<{ proposalId: string; prUrl: string }> {
  const inner = input.params as { params?: { case?: string; value?: unknown }; conflictId?: string };
  const paramsProto = inner.params
    ? create(InterventionParamsSchema, {
        params: inner.params as InterventionParams["params"],
      })
    : create(InterventionParamsSchema, {
        params: { case: "contentBrief", value: JSON.stringify(input.params) },
      });

  const result = await proposeIntervention({
    tenantId: input.tenantId,
    conflictId: inner.conflictId ?? input.idempotencyKey,
    params: paramsProto,
    idempotencyKey: input.idempotencyKey,
    githubRepo: input.githubRepo,
    baseBranch: input.baseBranch,
  });

  return {
    proposalId: result.proposalId,
    prUrl: result.prUrl,
  };
}
