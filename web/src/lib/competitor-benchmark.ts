// web/src/lib/competitor-benchmark.ts
// Domain logic and browser persistence for real-time Competitor vs. Brand Card benchmarking.

export const CANONICAL_SURFACES = [
  'CHATGPT',
  'PERPLEXITY',
  'GEMINI',
  'CLAUDE',
  'GROK',
] as const;

export interface CompetitorProfile {
  id: string;
  name: string;
  website: string;
  industry: string;
  description?: string;
  addedAt: string;
}

export interface SurfaceBenchmarkEntry {
  surface: string;
  cited: boolean;
  crawlReady?: boolean;
  matchedUrls?: string[];
  stance: string;
  mode: string;
  confidence: number;
  answerSnippet: string;
  citedSources: string[];
  stanceReason?: string;
  latencyMs?: number;
  observedAt?: string;
}

export interface CrawlBenchmarkSummary {
  overallScore: number;
  crawlability: number;
  structuredData: number;
  metadata: number;
  technicalHealth: number;
  jsonLdTypes: string[];
  llmsTxtFound: boolean;
  pagesCrawled: number;
  allowedBots: string[];
  blockedBots: string[];
  findingsCount: number;
  criticalFindings: number;
}

export interface EntityBenchmarkRecord {
  entityId: string;
  name: string;
  website: string;
  industry: string;
  status: 'tracking' | 'pending' | 'error';
  lastProbedAt: string;
  visibilityScore: number;
  mentionRatePct: number;
  mentionCiLowerPct: number;
  mentionCiUpperPct: number;
  avgConfidence: number;
  citedSurfaceCount: number;
  totalSurfacesProbed: number;
  liveAiSurfacesProbed: number;
  liveAiCitedCount: number;
  crawlFallbackSurfacesProbed: number;
  crawlReadySurfaceCount: number;
  assertionCount: number;
  conflictCount: number;
  surfaces: Record<string, SurfaceBenchmarkEntry>;
  crawl?: CrawlBenchmarkSummary;
  schemaAdvantagesOverBrand: string[];
  warnings?: string[];
  error?: string;
}

export interface HeadToHeadEntityInput {
  entityId: string;
  name: string;
  website: string;
  isBrand: boolean;
}

export interface HeadToHeadMentionEntry {
  entityId: string;
  name: string;
  isBrand: boolean;
  domainCited: boolean;
  rank: number;
}

export interface HeadToHeadSurfaceResult {
  surface: string;
  mode: string;
  excludedFromAiMetrics: boolean;
  latencyMs?: number;
  answerSnippet: string;
  citedSources: string[];
  mentionedOrder: HeadToHeadMentionEntry[];
  brandMentioned: boolean;
  competitorDistortion: boolean;
}

export interface HeadToHeadEntityScore {
  entityId: string;
  name: string;
  website: string;
  isBrand: boolean;
  mentionedSurfaces: number;
  domainCitedSurfaces: number;
  totalSurfaces: number;
  mentionRatePct: number;
  ciLowerPct: number;
  ciUpperPct: number;
  avgRank: number | null;
}

export interface HeadToHeadReport {
  query: string;
  ranAt: string;
  totalSurfaces: number;
  liveAiSurfaces: number;
  evaluatedAiSurfaces: number;
  excludedFallbackSurfaces: number;
  distortionCount: number;
  entities: HeadToHeadEntityScore[];
  surfaces: HeadToHeadSurfaceResult[];
}

export interface CompetitorTrajectoryPoint {
  id: string;
  recordedAt: string;
  mode: 'head_to_head' | 'entity_benchmark';
  query: string;
  brandName: string;
  brandMentionRatePct: number;
  brandCiLowerPct: number;
  brandCiUpperPct: number;
  competitors: Array<{
    entityId: string;
    name: string;
    mentionRatePct: number;
    ciLowerPct: number;
    ciUpperPct: number;
    citedSurfaces: number;
    totalSurfaces: number;
  }>;
}

const COMPETITORS_STORAGE_KEY = 'engenox:competitors';
const BENCHMARKS_STORAGE_KEY = 'engenox:competitor-benchmarks';
const TRAJECTORY_STORAGE_KEY = 'engenox:competitor-trajectory';
const HEAD_TO_HEAD_STORAGE_KEY = 'engenox:competitor-head-to-head';

/**
 * 90% Wilson score interval for finite-sample mention rates.
 * Enforces the Candor Floor: intervals are always non-zero-width.
 */
export function computeMentionRateCi(
  cited: number,
  total: number,
): { ratePct: number; ciLowerPct: number; ciUpperPct: number } {
  if (total <= 0) {
    return { ratePct: 0, ciLowerPct: 0, ciUpperPct: 35 };
  }
  const clampedCited = Math.max(0, Math.min(total, cited));
  const p = clampedCited / total;
  const z = 1.6449;
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const center = p + z2 / (2 * total);
  const margin = z * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total);
  const rawLow = Math.max(0, (center - margin) / denom);
  const rawHigh = Math.min(1, (center + margin) / denom);
  const ratePct = Math.round(p * 100);
  let ciLowerPct = Math.max(0, Math.round(rawLow * 100));
  let ciUpperPct = Math.min(100, Math.round(rawHigh * 100));
  if (ciLowerPct >= ciUpperPct) {
    ciLowerPct = Math.max(0, ratePct - 5);
    ciUpperPct = Math.min(100, Math.max(ciLowerPct + 5, ratePct + 5));
  }
  return { ratePct, ciLowerPct, ciUpperPct };
}

export function normalizeWebsiteUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (!parsed.hostname || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
      return '';
    }
    return parsed.toString().replace(/\/$/, '');
  } catch {
    return '';
  }
}

export function summarizeCrawlReport(
  rawCrawl: Record<string, unknown> | null | undefined,
): CrawlBenchmarkSummary | undefined {
  if (!rawCrawl || typeof rawCrawl !== 'object') {
    return undefined;
  }

  const score = (rawCrawl.score ?? {}) as Record<string, unknown>;
  const pages = Array.isArray(rawCrawl.pages)
    ? (rawCrawl.pages as Array<Record<string, unknown>>)
    : [];
  const robots = (rawCrawl.robots ?? {}) as Record<string, unknown>;
  const botAccess = Array.isArray(robots.botAccess)
    ? (robots.botAccess as Array<Record<string, unknown>>)
    : [];
  const llmsTxt = (rawCrawl.llmsTxt ?? {}) as Record<string, unknown>;
  const findings = Array.isArray(rawCrawl.findings)
    ? (rawCrawl.findings as Array<Record<string, unknown>>)
    : [];

  const jsonLdSet = new Set<string>();
  for (const page of pages) {
    if (Array.isArray(page.jsonLdTypes)) {
      for (const t of page.jsonLdTypes) {
        if (typeof t === 'string' && t.trim()) {
          jsonLdSet.add(t.trim());
        }
      }
    }
  }

  const allowedBots: string[] = [];
  const blockedBots: string[] = [];
  for (const b of botAccess) {
    const botName = typeof b.bot === 'string' ? b.bot.trim() : '';
    if (!botName) continue;
    if (b.allowed === true) {
      allowedBots.push(botName);
    } else if (b.allowed === false) {
      blockedBots.push(botName);
    }
  }

  const criticalFindings = findings.filter((f) => {
    const sev = String(f.severity ?? '').toLowerCase();
    return sev === 'critical' || sev === 'high';
  }).length;

  return {
    overallScore: Number(score.overall ?? 0),
    crawlability: Number(score.crawlability ?? 0),
    structuredData: Number(score.structuredData ?? 0),
    metadata: Number(score.metadata ?? 0),
    technicalHealth: Number(score.technicalHealth ?? 0),
    jsonLdTypes: Array.from(jsonLdSet).sort(),
    llmsTxtFound: Boolean(llmsTxt.found) && !Boolean(llmsTxt.soft404),
    pagesCrawled: Number(rawCrawl.pagesCrawled ?? pages.length ?? 0),
    allowedBots,
    blockedBots,
    findingsCount: findings.length,
    criticalFindings,
  };
}

export function summarizeEntityBenchmark(
  profile: { id: string; name: string; website: string; industry: string },
  rawProbes: Array<Record<string, unknown>>,
  rawCrawl: Record<string, unknown> | null | undefined,
  brandCrawl?: CrawlBenchmarkSummary,
  warnings?: string[],
): EntityBenchmarkRecord {
  const surfaces: Record<string, SurfaceBenchmarkEntry> = {};
  let assertionSum = 0;
  let latestObserved = '';

  for (const raw of rawProbes) {
    const surfKey = String(raw.surface ?? '')
      .trim()
      .toUpperCase()
      .replace(/^SURFACE_/, '');
    if (!surfKey) continue;

    const observedAt = typeof raw.observedAt === 'string' ? raw.observedAt : '';
    if (observedAt && (!latestObserved || observedAt > latestObserved)) {
      latestObserved = observedAt;
    }

    const existing = surfaces[surfKey];
    if (!existing || (observedAt && (!existing.observedAt || observedAt > existing.observedAt))) {
      const mode = typeof raw.mode === 'string' && raw.mode ? raw.mode : 'live_web_grounded';
      const isLiveAi = mode === 'live_api';
      const rawCitedSources = Array.isArray(raw.citedSources)
        ? raw.citedSources.filter((s): s is string => typeof s === 'string')
        : [];
      const rawMatchedUrls = Array.isArray(raw.matchedUrls)
        ? raw.matchedUrls.filter((s): s is string => typeof s === 'string')
        : [];
      const stance = typeof raw.stance === 'string' && raw.stance ? raw.stance.toUpperCase() : 'OMITTED';
      const crawlReady = !isLiveAi
        ? Boolean(raw.crawlReady ?? (stance !== 'OMITTED' && (raw.cited || raw.brandDomainCited || rawMatchedUrls.length > 0 || rawCitedSources.length > 0)))
        : undefined;
      const cited = isLiveAi ? Boolean(raw.cited || raw.brandDomainCited) : false;
      const citedSources = isLiveAi ? rawCitedSources : [];
      const matchedUrls = !isLiveAi ? (rawMatchedUrls.length > 0 ? rawMatchedUrls : rawCitedSources) : undefined;
      const stanceReason =
        typeof raw.stanceReason === 'string' && raw.stanceReason.trim()
          ? raw.stanceReason.trim()
          : undefined;
      const latencyMs = typeof raw.latencyMs === 'number' ? raw.latencyMs : undefined;

      surfaces[surfKey] = {
        surface: surfKey,
        cited,
        ...(crawlReady !== undefined ? { crawlReady } : {}),
        ...(matchedUrls && matchedUrls.length > 0 ? { matchedUrls } : {}),
        stance,
        mode,
        confidence: typeof raw.confidence === 'number' ? raw.confidence : 0,
        answerSnippet: typeof raw.answerSnippet === 'string' ? raw.answerSnippet : '',
        citedSources,
        ...(stanceReason ? { stanceReason } : {}),
        ...(latencyMs !== undefined ? { latencyMs } : {}),
        ...(observedAt ? { observedAt } : {}),
      };
    }

    if (typeof raw.assertionsFound === 'number') {
      assertionSum += raw.assertionsFound;
    }
  }

  const surfaceEntries = Object.values(surfaces);
  const liveAiEntries = surfaceEntries.filter((s) => s.mode === 'live_api');
  const fallbackEntries = surfaceEntries.filter((s) => s.mode !== 'live_api');

  const liveAiSurfacesProbed = liveAiEntries.length;
  const liveAiCitedCount = liveAiEntries.filter((s) => s.cited).length;
  const crawlFallbackSurfacesProbed = fallbackEntries.length;
  const crawlReadySurfaceCount = fallbackEntries.filter((s) => Boolean(s.crawlReady)).length;

  // Honesty invariant: only live AI probes enter AI citation/mention denominators.
  const totalSurfacesProbed = liveAiSurfacesProbed;
  const citedSurfaceCount = liveAiCitedCount;
  const citationRate = liveAiSurfacesProbed > 0 ? liveAiCitedCount / liveAiSurfacesProbed : 0;
  const confidenceSample = liveAiEntries.length > 0 ? liveAiEntries : fallbackEntries;
  const avgConfidence =
    confidenceSample.length > 0
      ? Number(
          (
            confidenceSample.reduce((acc, s) => acc + s.confidence, 0) / confidenceSample.length
          ).toFixed(3),
        )
      : 0;

  const crawl = summarizeCrawlReport(rawCrawl);

  let visibilityScore = 0;
  if (liveAiSurfacesProbed > 0 && crawl) {
    visibilityScore = Math.round(citationRate * 60 + (crawl.overallScore / 100) * 40);
  } else if (liveAiSurfacesProbed > 0) {
    visibilityScore = Math.round(citationRate * 100);
  } else if (crawl) {
    visibilityScore = Math.round(crawl.overallScore);
  }

  const liveGapCount = liveAiEntries.filter(
    (s) =>
      !s.cited ||
      s.stance === 'MISREPRESENTED' ||
      s.stance === 'NEGATIVE' ||
      s.stance === 'OMITTED',
  ).length;
  const fallbackGapCount = fallbackEntries.filter((s) => !s.crawlReady).length;
  const surfaceGapCount = liveGapCount + fallbackGapCount;
  const conflictCount = surfaceGapCount + (crawl?.criticalFindings ?? 0);
  const assertionCount =
    surfaceEntries.length > 0 || crawl
      ? assertionSum + (crawl?.jsonLdTypes.length ?? 0) + liveAiSurfacesProbed
      : 0;

  const schemaAdvantagesOverBrand: string[] = [];
  if (brandCrawl && crawl) {
    const brandSchemas = new Set(brandCrawl.jsonLdTypes.map((t) => t.toLowerCase()));
    for (const schemaType of crawl.jsonLdTypes) {
      if (!brandSchemas.has(schemaType.toLowerCase())) {
        schemaAdvantagesOverBrand.push(`${schemaType} schema`);
      }
    }
    if (crawl.llmsTxtFound && !brandCrawl.llmsTxtFound) {
      schemaAdvantagesOverBrand.push('/llms.txt');
    }
  }

  const hasData = surfaceEntries.length > 0 || Boolean(crawl);
  const mentionStats = computeMentionRateCi(liveAiCitedCount, liveAiSurfacesProbed);

  return {
    entityId: profile.id,
    name: profile.name,
    website: profile.website,
    industry: profile.industry || 'General',
    status: hasData ? 'tracking' : 'pending',
    lastProbedAt: latestObserved || (hasData ? new Date().toISOString() : ''),
    visibilityScore,
    mentionRatePct: mentionStats.ratePct,
    mentionCiLowerPct: mentionStats.ciLowerPct,
    mentionCiUpperPct: mentionStats.ciUpperPct,
    avgConfidence,
    citedSurfaceCount,
    totalSurfacesProbed,
    liveAiSurfacesProbed,
    liveAiCitedCount,
    crawlFallbackSurfacesProbed,
    crawlReadySurfaceCount,
    assertionCount,
    conflictCount,
    surfaces,
    ...(crawl ? { crawl } : {}),
    schemaAdvantagesOverBrand,
    ...(warnings && warnings.length > 0 ? { warnings } : {}),
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractHostToken(website: string): string {
  const normalized = normalizeWebsiteUrl(website);
  if (!normalized) return '';
  try {
    return new URL(normalized).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

function findEntityMentionIndex(text: string, entityName: string): number {
  const cleanName = entityName.trim();
  if (!text || !cleanName) return -1;
  const escaped = escapeRegExp(cleanName);
  const regex = new RegExp(`(?:^|[^a-z0-9])(${escaped})(?=$|[^a-z0-9])`, 'i');
  const match = regex.exec(text);
  if (!match) return -1;
  const full = match[0] ?? '';
  const captured = match[1] ?? '';
  return match.index + Math.max(0, full.length - captured.length);
}

/**
 * Deterministically score a shared buyer query across all 5 surfaces for
 * your brand + tracked competitors (head-to-head Share of Voice + COMPETITOR_DISTORTION).
 */
export function analyzeHeadToHeadProbes(
  query: string,
  rawProbes: Array<Record<string, unknown>>,
  brand: { name: string; website: string },
  competitors: Array<{ id: string; name: string; website: string }>,
): HeadToHeadReport {
  const participants: Array<HeadToHeadEntityInput & { host: string }> = [
    {
      entityId: '__brand__',
      name: brand.name.trim() || 'Your Brand',
      website: brand.website,
      isBrand: true,
      host: extractHostToken(brand.website),
    },
    ...competitors.map((c) => ({
      entityId: c.id,
      name: c.name.trim(),
      website: c.website,
      isBrand: false,
      host: extractHostToken(c.website),
    })),
  ].filter((p) => p.name.length > 0);

  const dedupedBySurface = new Map<string, Record<string, unknown>>();
  for (const raw of rawProbes) {
    const surfKey = String(raw.surface ?? '')
      .trim()
      .toUpperCase()
      .replace(/^SURFACE_/, '');
    if (!surfKey) continue;
    const prev = dedupedBySurface.get(surfKey);
    const obsAt = typeof raw.observedAt === 'string' ? raw.observedAt : '';
    const prevAt = prev && typeof prev.observedAt === 'string' ? prev.observedAt : '';
    if (!prev || (obsAt && (!prevAt || obsAt > prevAt))) {
      dedupedBySurface.set(surfKey, raw);
    }
  }

  const orderedSurfaceKeys = [
    ...CANONICAL_SURFACES.filter((s) => dedupedBySurface.has(s)),
    ...Array.from(dedupedBySurface.keys()).filter(
      (k) => !(CANONICAL_SURFACES as readonly string[]).includes(k),
    ),
  ];

  const surfaceResults: HeadToHeadSurfaceResult[] = [];
  const stats = new Map<
    string,
    { mentioned: number; domainCited: number; ranks: number[] }
  >();
  for (const p of participants) {
    stats.set(p.entityId, { mentioned: 0, domainCited: 0, ranks: [] });
  }

  let liveAiSurfaces = 0;

  for (const surfKey of orderedSurfaceKeys) {
    const raw = dedupedBySurface.get(surfKey);
    if (!raw) continue;
    const mode = typeof raw.mode === 'string' ? raw.mode : 'live_web_grounded';
    const isLiveAi = mode === 'live_api';
    const snippet = typeof raw.answerSnippet === 'string' ? raw.answerSnippet : '';
    const latencyMs = typeof raw.latencyMs === 'number' ? raw.latencyMs : undefined;

    if (!isLiveAi) {
      surfaceResults.push({
        surface: surfKey,
        mode,
        excludedFromAiMetrics: true,
        ...(latencyMs !== undefined ? { latencyMs } : {}),
        answerSnippet: snippet,
        citedSources: [],
        mentionedOrder: [],
        brandMentioned: false,
        competitorDistortion: false,
      });
      continue;
    }

    liveAiSurfaces++;
    const snippetLower = snippet.toLowerCase();
    const citedSources = Array.isArray(raw.citedSources)
      ? raw.citedSources.filter((s): s is string => typeof s === 'string')
      : [];

    const matchedWithPos: Array<{
      entity: HeadToHeadEntityInput;
      domainCited: boolean;
      pos: number;
    }> = [];

    for (const p of participants) {
      const textIdx = findEntityMentionIndex(snippet, p.name);
      const hostCitedInSources =
        p.host.length > 0 && citedSources.some((src) => src.toLowerCase().includes(p.host));
      const hostInSnippet = p.host.length > 0 && snippetLower.includes(p.host);
      const explicitBrandDomainCited =
        p.isBrand && Boolean(raw.brandDomainCited || raw.cited) && hostCitedInSources;
      const domainCited = hostCitedInSources || hostInSnippet || explicitBrandDomainCited;
      const isMentioned = textIdx >= 0 || domainCited;

      if (isMentioned) {
        matchedWithPos.push({
          entity: p,
          domainCited,
          pos: textIdx >= 0 ? textIdx : Number.MAX_SAFE_INTEGER,
        });
      }
    }

    matchedWithPos.sort((a, b) => {
      if (a.pos !== b.pos) return a.pos - b.pos;
      if (a.domainCited !== b.domainCited) return a.domainCited ? -1 : 1;
      return a.entity.isBrand ? -1 : 1;
    });

    const mentionedOrder: HeadToHeadMentionEntry[] = matchedWithPos.map((item, idx) => {
      const rank = idx + 1;
      const cur = stats.get(item.entity.entityId);
      if (cur) {
        cur.mentioned += 1;
        if (item.domainCited) cur.domainCited += 1;
        cur.ranks.push(rank);
      }
      return {
        entityId: item.entity.entityId,
        name: item.entity.name,
        isBrand: item.entity.isBrand,
        domainCited: item.domainCited,
        rank,
      };
    });

    const brandMentioned = mentionedOrder.some((m) => m.isBrand);
    const competitorDistortion = !brandMentioned && mentionedOrder.some((m) => !m.isBrand);

    surfaceResults.push({
      surface: surfKey,
      mode,
      excludedFromAiMetrics: false,
      ...(latencyMs !== undefined ? { latencyMs } : {}),
      answerSnippet: snippet,
      citedSources,
      mentionedOrder,
      brandMentioned,
      competitorDistortion,
    });
  }

  // Only live AI engine probes form the Share-of-Voice denominator.
  const totalSurfaces = liveAiSurfaces;
  const excludedFallbackSurfaces = Math.max(0, surfaceResults.length - liveAiSurfaces);
  const entities: HeadToHeadEntityScore[] = participants.map((p) => {
    const st = stats.get(p.entityId) ?? { mentioned: 0, domainCited: 0, ranks: [] };
    const ci = computeMentionRateCi(st.mentioned, totalSurfaces);
    const avgRank =
      st.ranks.length > 0
        ? Number((st.ranks.reduce((a, b) => a + b, 0) / st.ranks.length).toFixed(1))
        : null;
    return {
      entityId: p.entityId,
      name: p.name,
      website: p.website,
      isBrand: p.isBrand,
      mentionedSurfaces: st.mentioned,
      domainCitedSurfaces: st.domainCited,
      totalSurfaces,
      mentionRatePct: ci.ratePct,
      ciLowerPct: ci.ciLowerPct,
      ciUpperPct: ci.ciUpperPct,
      avgRank,
    };
  });

  entities.sort((a, b) => {
    if (b.mentionRatePct !== a.mentionRatePct) return b.mentionRatePct - a.mentionRatePct;
    if (b.domainCitedSurfaces !== a.domainCitedSurfaces) {
      return b.domainCitedSurfaces - a.domainCitedSurfaces;
    }
    return a.isBrand ? -1 : 1;
  });

  return {
    query: query.trim(),
    ranAt: new Date().toISOString(),
    totalSurfaces,
    liveAiSurfaces,
    evaluatedAiSurfaces: liveAiSurfaces,
    excludedFallbackSurfaces,
    distortionCount: surfaceResults.filter((s) => s.competitorDistortion).length,
    entities,
    surfaces: surfaceResults,
  };
}

function escapeCsvCell(value: string | number): string {
  const str = String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function buildCompetitorsCsv(
  brandRecord: EntityBenchmarkRecord | null,
  competitorRecords: EntityBenchmarkRecord[],
): string {
  const header = [
    'Role',
    'Name',
    'Website',
    'Industry',
    'Status',
    'VisibilityScore',
    'AIReadinessScore',
    'CitedSurfaces',
    'AvgConfidence',
    'Assertions',
    'Conflicts',
    'JsonLdTypes',
    'LlmsTxt',
    'LastProbedAt',
    'MentionRatePct',
    'MentionCI90',
  ].join(',');

  const rows: string[] = [header];
  const entries: Array<{ role: string; rec: EntityBenchmarkRecord }> = [];
  if (brandRecord) {
    entries.push({ role: 'YourBrand', rec: brandRecord });
  }
  for (const comp of competitorRecords) {
    entries.push({ role: 'Competitor', rec: comp });
  }

  for (const { role, rec } of entries) {
    const ci = computeMentionRateCi(rec.citedSurfaceCount, rec.totalSurfacesProbed);
    rows.push(
      [
        role,
        rec.name,
        rec.website,
        rec.industry,
        rec.status,
        rec.visibilityScore,
        rec.crawl?.overallScore ?? 0,
        `${rec.citedSurfaceCount}/${rec.totalSurfacesProbed}`,
        `${Math.round(rec.avgConfidence * 100)}%`,
        rec.assertionCount,
        rec.conflictCount,
        (rec.crawl?.jsonLdTypes ?? []).join('; '),
        rec.crawl ? (rec.crawl.llmsTxtFound ? 'Yes' : 'No') : 'Unknown',
        rec.lastProbedAt || 'Never',
        rec.mentionRatePct ?? ci.ratePct,
        `[${rec.mentionCiLowerPct ?? ci.ciLowerPct}%, ${rec.mentionCiUpperPct ?? ci.ciUpperPct}%]`,
      ]
        .map(escapeCsvCell)
        .join(','),
    );
  }

  return rows.join('\n');
}

export function loadTrackedCompetitors(): CompetitorProfile[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(COMPETITORS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as CompetitorProfile[]) : [];
  } catch {
    return [];
  }
}

export function saveTrackedCompetitors(items: CompetitorProfile[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(COMPETITORS_STORAGE_KEY, JSON.stringify(items));
  } catch {
    // Ignore storage quota / private mode errors cleanly
  }
}

export function loadCompetitorBenchmarks(): Record<string, EntityBenchmarkRecord> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(BENCHMARKS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Record<string, EntityBenchmarkRecord> = {};
    for (const [k, rec] of Object.entries(parsed as Record<string, EntityBenchmarkRecord>)) {
      if (!rec || typeof rec !== 'object') continue;
      const surfList = Object.values(rec.surfaces ?? {});
      const liveSurfaces = surfList.filter((s) => s.mode === 'live_api');
      const fallbackSurfaces = surfList.filter((s) => s.mode !== 'live_api');
      const liveAiSurfacesProbed =
        typeof rec.liveAiSurfacesProbed === 'number'
          ? rec.liveAiSurfacesProbed
          : liveSurfaces.length;
      const liveAiCitedCount =
        typeof rec.liveAiCitedCount === 'number'
          ? rec.liveAiCitedCount
          : liveSurfaces.filter((s) => s.cited).length;
      const crawlFallbackSurfacesProbed =
        typeof rec.crawlFallbackSurfacesProbed === 'number'
          ? rec.crawlFallbackSurfacesProbed
          : fallbackSurfaces.length;
      const crawlReadySurfaceCount =
        typeof rec.crawlReadySurfaceCount === 'number'
          ? rec.crawlReadySurfaceCount
          : fallbackSurfaces.filter((s) => Boolean(s.crawlReady)).length;
      const ci = computeMentionRateCi(liveAiCitedCount, liveAiSurfacesProbed);
      out[k] = {
        ...rec,
        citedSurfaceCount: liveAiCitedCount,
        totalSurfacesProbed: liveAiSurfacesProbed,
        liveAiSurfacesProbed,
        liveAiCitedCount,
        crawlFallbackSurfacesProbed,
        crawlReadySurfaceCount,
        mentionRatePct: ci.ratePct,
        mentionCiLowerPct: ci.ciLowerPct,
        mentionCiUpperPct: ci.ciUpperPct,
      };
    }
    return out;
  } catch {
    return {};
  }
}

export function saveCompetitorBenchmarks(map: Record<string, EntityBenchmarkRecord>): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(BENCHMARKS_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota / private mode errors cleanly
  }
}

export function loadCompetitorTrajectory(): CompetitorTrajectoryPoint[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(TRAJECTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as CompetitorTrajectoryPoint[]) : [];
  } catch {
    return [];
  }
}

export function appendCompetitorTrajectoryPoint(
  point: CompetitorTrajectoryPoint,
  maxPoints = 24,
): CompetitorTrajectoryPoint[] {
  const existing = loadCompetitorTrajectory();
  const next = [...existing, point].slice(-maxPoints);
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(TRAJECTORY_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore storage quota errors cleanly
    }
  }
  return next;
}

export function loadLatestHeadToHead(): HeadToHeadReport | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(HEAD_TO_HEAD_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as HeadToHeadReport) : null;
  } catch {
    return null;
  }
}

export function saveLatestHeadToHead(report: HeadToHeadReport): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(HEAD_TO_HEAD_STORAGE_KEY, JSON.stringify(report));
  } catch {
    // Ignore storage quota errors cleanly
  }
}

export interface CompetitorKGState {
  live: boolean;
  source: 'kg' | 'local';
  competitors: CompetitorProfile[];
  benchmarks: Record<string, EntityBenchmarkRecord>;
  headToHead: HeadToHeadReport | null;
  trajectory: CompetitorTrajectoryPoint[];
  updatedAt?: string;
}

export interface CompetitorKGPatch {
  competitors?: CompetitorProfile[];
  benchmarks?: Record<string, EntityBenchmarkRecord>;
  headToHead?: HeadToHeadReport;
  clearHeadToHead?: boolean;
  trajectory?: CompetitorTrajectoryPoint[];
  appendTrajectoryPoint?: CompetitorTrajectoryPoint;
}

export async function saveCompetitorStateToKG(
  patch: CompetitorKGPatch,
): Promise<{ ok: boolean; live: boolean; updatedAt?: string }> {
  if (patch.competitors) saveTrackedCompetitors(patch.competitors);
  if (patch.benchmarks) saveCompetitorBenchmarks(patch.benchmarks);
  if (patch.headToHead) saveLatestHeadToHead(patch.headToHead);
  if (patch.appendTrajectoryPoint) appendCompetitorTrajectoryPoint(patch.appendTrajectoryPoint);

  try {
    const res = await fetch('/api/competitors', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    const json = (await res.json().catch(() => ({}))) as {
      live?: boolean;
      updatedAt?: string;
    };
    return {
      ok: res.ok,
      live: Boolean(json.live ?? res.ok),
      ...(json.updatedAt ? { updatedAt: json.updatedAt } : {}),
    };
  } catch {
    return { ok: false, live: false };
  }
}

export async function fetchCompetitorStateFromKG(): Promise<CompetitorKGState> {
  const localCompetitors = loadTrackedCompetitors();
  const localBenchmarks = loadCompetitorBenchmarks();
  const localHeadToHead = loadLatestHeadToHead();
  const localTrajectory = loadCompetitorTrajectory();

  try {
    const res = await fetch('/api/competitors', { cache: 'no-store' });
    if (!res.ok) {
      return {
        live: false,
        source: 'local',
        competitors: localCompetitors,
        benchmarks: localBenchmarks,
        headToHead: localHeadToHead,
        trajectory: localTrajectory,
      };
    }

    const json = (await res.json()) as {
      live?: boolean;
      competitors?: CompetitorProfile[];
      benchmarks?: Record<string, EntityBenchmarkRecord>;
      headToHead?: HeadToHeadReport | null;
      trajectory?: CompetitorTrajectoryPoint[];
      updatedAt?: string;
    };

    const kgComps = Array.isArray(json.competitors) ? json.competitors : [];
    const kgBenchmarks =
      json.benchmarks && typeof json.benchmarks === 'object' ? json.benchmarks : {};
    const kgH2H = json.headToHead && typeof json.headToHead === 'object' ? json.headToHead : null;
    const kgTrajectory = Array.isArray(json.trajectory) ? json.trajectory : [];
    const kgHasData =
      kgComps.length > 0 ||
      Object.keys(kgBenchmarks).length > 0 ||
      kgH2H !== null ||
      kgTrajectory.length > 0;

    if (json.live && kgHasData) {
      saveTrackedCompetitors(kgComps);
      if (Object.keys(kgBenchmarks).length > 0) {
        saveCompetitorBenchmarks(kgBenchmarks);
      }
      if (kgH2H) {
        saveLatestHeadToHead(kgH2H);
      }
      if (kgTrajectory.length > 0 && typeof window !== 'undefined') {
        try {
          window.localStorage.setItem(TRAJECTORY_STORAGE_KEY, JSON.stringify(kgTrajectory));
        } catch {
          // ignore
        }
      }
      return {
        live: true,
        source: 'kg',
        competitors: kgComps,
        benchmarks: loadCompetitorBenchmarks(),
        headToHead: kgH2H,
        trajectory: kgTrajectory,
        ...(json.updatedAt ? { updatedAt: json.updatedAt } : {}),
      };
    }

    // One-time transparent migration if user already stored competitors locally before KG endpoint existed
    const localHasData =
      localCompetitors.length > 0 ||
      Object.keys(localBenchmarks).length > 0 ||
      localHeadToHead !== null ||
      localTrajectory.length > 0;
    if (json.live && !kgHasData && localHasData) {
      const migrated = await saveCompetitorStateToKG({
        competitors: localCompetitors,
        benchmarks: localBenchmarks,
        ...(localHeadToHead ? { headToHead: localHeadToHead } : {}),
        trajectory: localTrajectory,
      });
      if (migrated.ok) {
        return {
          live: true,
          source: 'kg',
          competitors: localCompetitors,
          benchmarks: localBenchmarks,
          headToHead: localHeadToHead,
          trajectory: localTrajectory,
          ...(migrated.updatedAt ? { updatedAt: migrated.updatedAt } : {}),
        };
      }
    }

    return {
      live: Boolean(json.live),
      source: json.live ? 'kg' : 'local',
      competitors: kgComps,
      benchmarks: kgBenchmarks,
      headToHead: kgH2H,
      trajectory: kgTrajectory,
      ...(json.updatedAt ? { updatedAt: json.updatedAt } : {}),
    };
  } catch {
    return {
      live: false,
      source: 'local',
      competitors: localCompetitors,
      benchmarks: localBenchmarks,
      headToHead: localHeadToHead,
      trajectory: localTrajectory,
    };
  }
}
