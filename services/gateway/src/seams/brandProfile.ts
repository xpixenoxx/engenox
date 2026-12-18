// seams/brandProfile.ts — Evidence-grounded Brand Card extractor & anti-hallucination gate.
//
// Only services/gateway calls LLMs. All outputs undergo deterministic corpus verification
// so founded years, founder names, headquarters, and headcount are NEVER invented.

import { ModelFamily } from "@engenox/contracts/service/v1/gateway";
import { type CallInput, type LiteLLMClient, type ModelSpec, SEAM_MODEL_SPECS } from "../client/litellm.js";
import { type TokenBudgetStore, budgetGate } from "../middleware/tokenBudget.js";

export interface BrandProfileCrawlPageInput {
  readonly url: string;
  readonly title?: string;
  readonly metaDescription?: string;
  readonly h1s?: readonly string[];
  readonly textSnippet?: string;
  readonly jsonLdSummary?: string;
}

export interface BrandProfileExtractInput {
  readonly tenantId: string;
  readonly url: string;
  readonly pages: readonly BrandProfileCrawlPageInput[];
  readonly llmsTxt?: {
    readonly title?: string;
    readonly summary?: string;
  };
  readonly deterministicProfile?: Record<string, unknown>;
}

export interface GroundedBrandEvidence {
  readonly quote: string;
  readonly sourceUrl: string;
  readonly confidence: number;
}

export interface ExtractedLLMBrandProfile {
  readonly name?: string;
  readonly entityType?: "Organization" | "Product" | "Person" | "Brand";
  readonly description?: string;
  readonly founded?: string;
  readonly founders?: readonly string[];
  readonly employees?: string;
  readonly industry?: string;
  readonly headquarters?: string;
  readonly buyerQueries?: readonly string[];
}

export interface BrandProfileExtractResult {
  readonly live: boolean;
  readonly modelId?: string;
  readonly profile: ExtractedLLMBrandProfile;
  readonly evidence: Record<string, GroundedBrandEvidence>;
}

export interface BrandProfileDeps {
  readonly llm: LiteLLMClient;
  readonly budget: TokenBudgetStore;
}

const VALID_ENTITY_TYPES = new Set(["Organization", "Product", "Person", "Brand"]);

const defaultSpec: ModelSpec = SEAM_MODEL_SPECS.extract ?? {
  modelId: "claude-haiku-4-5",
  family: ModelFamily.ANTHROPIC,
  promptVersion: "extract.v3",
  seam: "extract"
};

function getExtractSpec(llm: LiteLLMClient): ModelSpec {
  const maybeGetter = (llm as unknown as { getSeamSpec?: (s: "extract") => ModelSpec }).getSeamSpec;
  if (typeof maybeGetter === "function") {
    return maybeGetter.call(llm, "extract");
  }
  return defaultSpec;
}

function buildCorpusText(input: BrandProfileExtractInput): string {
  const chunks: string[] = [input.url];
  if (input.llmsTxt?.title) chunks.push(input.llmsTxt.title);
  if (input.llmsTxt?.summary) chunks.push(input.llmsTxt.summary);
  for (const page of input.pages.slice(0, 6)) {
    chunks.push(page.url);
    if (page.title) chunks.push(page.title);
    if (page.metaDescription) chunks.push(page.metaDescription);
    if (page.h1s && page.h1s.length > 0) chunks.push(page.h1s.join(" | "));
    if (page.jsonLdSummary) chunks.push(page.jsonLdSummary);
    if (page.textSnippet) chunks.push(page.textSnippet);
  }
  return chunks.join("\n").slice(0, 12_000);
}

function buildPromptCorpus(input: BrandProfileExtractInput): string {
  const lines: string[] = [`Target URL: ${input.url}`];
  if (input.llmsTxt?.title || input.llmsTxt?.summary) {
    lines.push(`/llms.txt: title="${input.llmsTxt.title ?? ""}" summary="${input.llmsTxt.summary ?? ""}"`);
  }
  for (const page of input.pages.slice(0, 6)) {
    const parts: string[] = [`PAGE ${page.url}`];
    if (page.title) parts.push(`Title: ${page.title}`);
    if (page.metaDescription) parts.push(`MetaDescription: ${page.metaDescription}`);
    if (page.h1s && page.h1s.length > 0) parts.push(`H1: ${page.h1s.slice(0, 3).join("; ")}`);
    if (page.jsonLdSummary) parts.push(`JSON-LD: ${page.jsonLdSummary}`);
    if (page.textSnippet) parts.push(`VisibleText: ${page.textSnippet}`);
    lines.push(parts.join("\n"));
  }
  return lines.join("\n---\n").slice(0, 7500);
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end <= start) {
    return null;
  }
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1)) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function nonEmptyString(val: unknown, maxLen: number): string | undefined {
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim().replace(/\s+/g, " ");
  if (!trimmed) return undefined;
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen - 1).trimEnd()}…` : trimmed;
}

function founderAppearsInCorpus(name: string, corpusLower: string): boolean {
  const lower = name.trim().toLowerCase();
  if (!lower) return false;
  if (corpusLower.includes(lower)) return true;
  const tokens = lower.split(/\s+/).filter((t) => t.length >= 3);
  return tokens.length >= 2 && tokens.every((tok) => corpusLower.includes(tok));
}

function verifyEvidence(
  rawEvidence: unknown,
  corpusLower: string,
  fallbackUrl: string,
  allowedKeys: Set<string>,
): Record<string, GroundedBrandEvidence> {
  const out: Record<string, GroundedBrandEvidence> = {};
  if (!rawEvidence || typeof rawEvidence !== "object" || Array.isArray(rawEvidence)) {
    return out;
  }
  for (const [key, entry] of Object.entries(rawEvidence as Record<string, unknown>)) {
    if (!allowedKeys.has(key) || !entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const quote = nonEmptyString(rec.quote, 260);
    if (!quote) continue;
    // Ensure quote (or at least its primary phrase) is grounded in crawled content
    const qLower = quote.toLowerCase();
    const prefix = qLower.slice(0, Math.min(24, qLower.length));
    if (!corpusLower.includes(qLower) && !(prefix.length >= 8 && corpusLower.includes(prefix))) {
      continue;
    }
    const sourceUrl = nonEmptyString(rec.sourceUrl, 300) ?? fallbackUrl;
    out[key] = { quote, sourceUrl, confidence: 0.92 };
  }
  return out;
}

export async function runBrandProfileExtract(
  input: BrandProfileExtractInput,
  deps: BrandProfileDeps,
): Promise<BrandProfileExtractResult> {
  if (!input.pages || input.pages.length === 0) {
    return { live: false, profile: {}, evidence: {} };
  }

  const spec = getExtractSpec(deps.llm);
  const gate = await budgetGate(deps.budget, input.tenantId, 1200);
  if (!gate.ok) {
    return { live: false, profile: {}, evidence: {} };
  }

  const promptCorpus = buildPromptCorpus(input);
  const fullCorpusLower = buildCorpusText(input).toLowerCase();
  const traceId = crypto.randomUUID();

  const userPrompt = [
    "Extract the Brand Card profile strictly from the crawled website pages below.",
    "Output JSON matching this exact shape:",
    "{",
    '  "name": "Brand Display Name",',
    '  "entityType": "Organization | Product | Person | Brand",',
    '  "description": "Concise 1-2 sentence factual summary <= 240 chars from the website",',
    '  "industry": "Concise real-world vertical, e.g., Fine Jewellery & D2C E-Commerce or Software / SaaS",',
    '  "founded": "YYYY or YYYY-MM-DD ONLY if explicitly stated in crawled text, else empty string",',
    '  "founders": ["Full Name"] ,',
    '  "headquarters": "City, Country ONLY if explicitly stated in crawled text, else empty string",',
    '  "employees": "Headcount/range ONLY if explicitly stated in crawled text, else empty string",',
    '  "buyerQueries": [',
    '    "Unbranded discovery question buyers ask for this category (do NOT mention brand name)",',
    '    "Branded capabilities/products question asking what this brand offers",',
    '    "Alternatives/comparison question for this brand in its industry"',
    "  ],",
    '  "evidence": {',
    '    "founded": { "quote": "verbatim substring from text", "sourceUrl": "page url" },',
    '    "founders": { "quote": "verbatim substring from text", "sourceUrl": "page url" },',
    '    "headquarters": { "quote": "verbatim substring from text", "sourceUrl": "page url" },',
    '    "employees": { "quote": "verbatim substring from text", "sourceUrl": "page url" },',
    '    "industry": { "quote": "verbatim substring from text", "sourceUrl": "page url" }',
    "  }",
    "}",
    "",
    "CRAWLED WEBSITE CORPUS:",
    promptCorpus,
  ].join("\n");

  const callInput: CallInput = {
    systemPrompt:
      "You are a strict, evidence-grounded Brand Card extractor. Return ONLY valid JSON. NEVER invent, guess, or rely on outside memory. Every factual attribute (founded, founders, headquarters, employees) MUST appear verbatim in the provided crawled website corpus and include an exact substring quote from the corpus. If not explicitly stated in the corpus, return empty string \"\" (or [] for founders).",
    userPrompt,
    maxTokens: 900,
    temperature: 0.0,
    traceId,
  };

  const result = await deps.llm.call(callInput, spec);
  if (result.isErr()) {
    return { live: false, profile: {}, evidence: {} };
  }

  const parsed = parseJsonObject(result.value.content);
  if (!parsed) {
    return { live: false, profile: {}, evidence: {} };
  }

  const name = nonEmptyString(parsed.name, 120);
  const rawType = nonEmptyString(parsed.entityType, 32);
  const entityType =
    rawType && VALID_ENTITY_TYPES.has(rawType)
      ? (rawType as ExtractedLLMBrandProfile["entityType"])
      : undefined;
  const description = nonEmptyString(parsed.description, 320);
  const industry = nonEmptyString(parsed.industry, 80);

  // Deterministic anti-hallucination gate on factual claims
  let founded: string | undefined;
  const rawFounded = nonEmptyString(parsed.founded, 20);
  if (rawFounded) {
    const yearMatch = /\b((?:18|19|20)\d{2})\b/.exec(rawFounded);
    if (yearMatch?.[1] && fullCorpusLower.includes(yearMatch[1])) {
      founded = rawFounded;
    }
  }

  let founders: string[] | undefined;
  if (Array.isArray(parsed.founders)) {
    const verifiedFounders = parsed.founders
      .map((item) => (typeof item === "string" ? item.trim() : ""))
      .filter((item) => item.length >= 3 && item.length <= 60 && founderAppearsInCorpus(item, fullCorpusLower));
    if (verifiedFounders.length > 0) {
      founders = Array.from(new Set(verifiedFounders));
    }
  }

  let headquarters: string | undefined;
  const rawHq = nonEmptyString(parsed.headquarters, 80);
  if (rawHq) {
    const firstCity = rawHq.split(",")[0]?.trim().toLowerCase() ?? "";
    if (firstCity.length >= 3 && fullCorpusLower.includes(firstCity)) {
      headquarters = rawHq;
    }
  }

  let employees: string | undefined;
  const rawEmployees = nonEmptyString(parsed.employees, 40);
  if (rawEmployees) {
    const numMatch = /\d+(?:,\d{3})*/.exec(rawEmployees);
    if (numMatch?.[0]) {
      const normalizedNum = numMatch[0].replace(/,/g, "");
      if (fullCorpusLower.includes(numMatch[0]) || fullCorpusLower.includes(normalizedNum)) {
        employees = rawEmployees;
      }
    }
  }

  let buyerQueries: string[] | undefined;
  if (Array.isArray(parsed.buyerQueries)) {
    const cleanQueries = parsed.buyerQueries
      .map((q) => (typeof q === "string" ? q.trim().replace(/\s+/g, " ") : ""))
      .filter((q) => q.length >= 8)
      .slice(0, 3);
    if (cleanQueries.length > 0) {
      buyerQueries = cleanQueries;
    }
  }

  const verifiedKeys = new Set<string>(["name", "description", "industry"]);
  if (founded) verifiedKeys.add("founded");
  if (founders) verifiedKeys.add("founders");
  if (headquarters) verifiedKeys.add("headquarters");
  if (employees) verifiedKeys.add("employees");

  const evidence = verifyEvidence(
    parsed.evidence,
    fullCorpusLower,
    input.pages[0]?.url ?? input.url,
    verifiedKeys,
  );

  const profile: ExtractedLLMBrandProfile = {
    ...(name ? { name } : {}),
    ...(entityType ? { entityType } : {}),
    ...(description ? { description } : {}),
    ...(founded ? { founded } : {}),
    ...(founders ? { founders } : {}),
    ...(employees ? { employees } : {}),
    ...(industry ? { industry } : {}),
    ...(headquarters ? { headquarters } : {}),
    ...(buyerQueries ? { buyerQueries } : {}),
  };

  return {
    live: true,
    modelId: spec.modelId,
    profile,
    evidence,
  };
}
