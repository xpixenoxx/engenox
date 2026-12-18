// web/src/lib/conflict-reconciler.ts
// Real-time reconciliation between live Perception probe observations and canonical Brand Card truth.

import type { BrandCardProfile } from './brand-card-storage';

export type CanonicalConflictType =
  | 'STALE'
  | 'WRONG'
  | 'MISSING'
  | 'AMBIGUOUS'
  | 'COMPETITOR_DISTORTION';

export type SurfaceSlug = 'chatgpt' | 'perplexity' | 'gemini' | 'grok' | 'claude';

export interface LiveProbeObservation {
  id: string;
  tenantId?: string;
  surface: string;
  mode?: string;
  modelId?: string;
  query: string;
  brandName?: string;
  brandWebsite?: string;
  answerSnippet: string;
  cited: boolean;
  brandDomainCited?: boolean;
  citedSources?: string[];
  crawlReady?: boolean;
  matchedUrls?: string[];
  stance?: string;
  sampleCount?: number;
  confidence?: number;
  ciLower?: number;
  ciUpper?: number;
  matchedTopics?: string[];
  missingTopics?: string[];
  latencyMs?: number;
  observedAt: string;
}

export interface ConflictClaim {
  value: string;
  confidence?: number;
  sources?: string[];
  evidence?: string[];
  status?: 'verified' | 'pending' | 'disputed' | 'fallback';
  integrity?: 'intact' | 'tampered' | 'unknown';
  metadata?: Record<string, string>;
}

export interface DiagnosedConflict {
  id: string;
  probeId: string;
  entityId: string;
  entityName: string;
  entityType: string;
  entityAvatar?: string;
  surface: SurfaceSlug;
  surfaceName: string;
  conflictType: CanonicalConflictType;
  severity: 'low' | 'medium' | 'high' | 'critical';
  status: 'open' | 'triaged' | 'proposed' | 'approved' | 'rejected' | 'resolved';
  aiClaim: ConflictClaim;
  evidence: ConflictClaim;
  proposal?: ConflictClaim;
  detectedAt: string;
  updatedAt: string;
  candorLevel?: 'high' | 'medium' | 'low';
  candorDetail?: string[];
  probeMode?: string;
  modelId?: string;
  query?: string;
  occurrenceCount: number;
}

export interface ReconcileStats {
  analyzedProbes: number;
  healthyProbes: number;
  totalConflicts: number;
  openCount: number;
  criticalCount: number;
}

export interface ReconcileResult {
  conflicts: DiagnosedConflict[];
  stats: ReconcileStats;
}

const SURFACE_DISPLAY: Record<SurfaceSlug, { name: string; avatar: string }> = {
  chatgpt: { name: 'ChatGPT', avatar: '🟢' },
  perplexity: { name: 'Perplexity', avatar: '🔍' },
  gemini: { name: 'Gemini', avatar: '✨' },
  grok: { name: 'Grok', avatar: '⚡' },
  claude: { name: 'Claude', avatar: '🧠' },
};

const CONFUSION_CUES = [
  'no widely recognized',
  'no known company',
  'slight misspelling',
  'might be a misspelling',
  'likely refers to',
  'likely candidates or confusions',
  'did you mean',
  'may be confused with',
  'often confused with',
  'no prominent',
  'does not exist',
  'share the name',
  'share the same name',
  'different companies named',
  'multiple companies named',
];

const MULTI_ENTITY_DISAMBIGUATION_RE =
  /\b(?:two|three|several|multiple|different|distinct)\s+(?:well-known\s+|major\s+|notable\s+|different\s+|distinct\s+)?(?:companies|brands|entities|organizations|businesses)\s+(?:named|called|known as|sharing)/i;

const STALE_CUES = [
  'as of 2022',
  'as of 2023',
  'as of 2024 cutoff',
  'training cutoff',
  'outdated',
  'deprecated',
  'discontinued',
  'formerly known as',
];

function normalizeSurface(raw?: string): SurfaceSlug {
  const cleaned = (raw ?? '').trim().toLowerCase().replace(/^surface_/, '');
  if (
    cleaned === 'chatgpt' ||
    cleaned === 'perplexity' ||
    cleaned === 'gemini' ||
    cleaned === 'grok' ||
    cleaned === 'claude'
  ) {
    return cleaned;
  }
  return 'chatgpt';
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'brand';
}

function extractConfusedCandidate(snippet: string): string | null {
  const numbered = /\b1\.\s*\*{0,2}([A-Z][A-Za-z0-9_-]{2,40})/.exec(snippet);
  if (numbered?.[1]) return numbered[1];

  const confused = /(?:confused with|refers to|did you mean)\s+["']?([A-Z][A-Za-z0-9_-]{2,40})/i.exec(snippet);
  if (confused?.[1]) return confused[1];
  return null;
}

function findYearMismatch(snippet: string, brandFounded: string): string | null {
  const expected = /^\d{4}/.exec(brandFounded.trim())?.[0];
  if (!expected) return null;
  const match = /(?:founded|incorporated|established|started)\s+(?:in|on)?\s*(\d{4})\b/i.exec(snippet);
  if (match?.[1] && match[1] !== expected) {
    return match[1];
  }
  return null;
}

function formatBrandTruthSummary(brand: BrandCardProfile): string {
  const parts = [`${brand.name} (${brand.type})`];
  if (brand.website) parts.push(`Website: ${brand.website}`);
  if (brand.founded) parts.push(`Founded: ${brand.founded}`);
  if (brand.founders.length > 0) parts.push(`Founders: ${brand.founders.join(', ')}`);
  if (brand.industry) parts.push(`Industry: ${brand.industry}`);
  if (brand.hq) parts.push(`HQ: ${brand.hq}`);
  if (brand.description) parts.push(`Summary: ${brand.description}`);
  return parts.join(' · ');
}

function buildDiagnostic(
  probe: LiveProbeObservation,
  brand: BrandCardProfile,
): {
  conflictType: CanonicalConflictType;
  severity: DiagnosedConflict['severity'];
  proposalValue: string;
  proposalConfidence: number;
  candorLevel: 'high' | 'medium' | 'low';
  candorDetail: string[];
} | null {
  const snippet = (probe.answerSnippet ?? '').trim();
  const lowerSnippet = snippet.toLowerCase();
  const lowerQuery = (probe.query ?? '').toLowerCase();
  const stance = (probe.stance ?? '').toUpperCase();
  const citedSources = probe.citedSources ?? [];
  const brandDomainCited = probe.brandDomainCited ?? probe.cited;
  const missingTopics = probe.missingTopics ?? [];
  const isFallbackCrawl = probe.mode === 'live_web_grounded';

  // Web-grounded fallback probes test site crawlability & content coverage ONLY.
  // Never emit a false MISSING/COMPETITOR_DISTORTION conflict when crawlReady=true.
  if (isFallbackCrawl) {
    const isBlocked =
      lowerSnippet.includes('is blocked by') ||
      lowerSnippet.includes('noindex/noai') ||
      lowerSnippet.includes('blocks indexing');
    if (isBlocked) {
      return {
        conflictType: 'MISSING',
        severity: 'critical',
        proposalValue: `Unblock ${probe.surface}'s crawler in robots.txt / X-Robots-Tag on ${brand.website || 'your site'} so AI search bots can index and cite official product pages.`,
        proposalConfidence: 0.94,
        candorLevel: 'high',
        candorDetail: ['Observed explicit RFC 9309 robots.txt or noindex block during crawl'],
      };
    }
    if (probe.crawlReady === true && stance !== 'OMITTED') {
      return null;
    }
    const missingDetail =
      missingTopics.length > 0
        ? `Crawl-readiness gap — missing on-site evidence for topic(s): ${missingTopics.join(', ')}`
        : `Website crawl readiness check did not match "${probe.query}" cleanly`;
    return {
      conflictType: 'MISSING',
      severity: missingTopics.length > 0 ? 'high' : 'medium',
      proposalValue:
        missingTopics.length > 0
          ? `Publish server-rendered documentation and FAQ schema covering "${missingTopics.join(', ')}" on ${brand.website || 'your site'} so ${probe.surface} can ground citations.`
          : `Add clear server-rendered summary copy, Organization JSON-LD, and /llms.txt facts on ${brand.website || 'your site'} answering "${probe.query}".`,
      proposalConfidence: 0.85,
      candorLevel: 'high',
      candorDetail: [missingDetail],
    };
  }

  const isConfused =
    stance === 'MISREPRESENTED' ||
    CONFUSION_CUES.some((cue) => lowerSnippet.includes(cue)) ||
    MULTI_ENTITY_DISAMBIGUATION_RE.test(snippet);

  if (isConfused) {
    const candidate = extractConfusedCandidate(snippet);
    const confusedTarget = candidate ? ` (confusing "${brand.name}" with "${candidate}")` : '';
    return {
      conflictType: 'AMBIGUOUS',
      severity: 'critical',
      proposalValue:
        `Resolve entity ambiguity${confusedTarget}: publish Organization JSON-LD on ${brand.website || 'the canonical domain'} with legalName, sameAs provenance links, and an authoritative "${brand.name} vs ${candidate ?? 'similar entities'}" overview section.`,
      proposalConfidence: 0.91,
      candorLevel: 'high',
      candorDetail: [
        `Directly observed ${probe.surface} confusion/non-recognition in live output`,
        `Grounded against Brand Card truth for ${brand.name}`,
      ],
    };
  }

  const isCrawlerBlocked =
    !probe.cited &&
    (lowerSnippet.includes('is blocked by') ||
      lowerSnippet.includes('noindex/noai') ||
      lowerSnippet.includes('blocks indexing'));

  if (isCrawlerBlocked) {
    return {
      conflictType: 'MISSING',
      severity: 'critical',
      proposalValue:
        `Unblock ${probe.surface}'s crawler in robots.txt / X-Robots-Tag on ${brand.website || 'your site'} so AI search bots can index and cite official product pages.`,
      proposalConfidence: 0.94,
      candorLevel: 'high',
      candorDetail: ['Observed explicit RFC 9309 robots.txt or noindex block during crawl'],
    };
  }

  const isCompetitorDistortion =
    (citedSources.length > 0 && !brandDomainCited) ||
    (!probe.cited &&
      (lowerQuery.includes('alternative') || lowerQuery.includes('competitor') || lowerQuery.includes('compare')));

  if (isCompetitorDistortion) {
    return {
      conflictType: 'COMPETITOR_DISTORTION',
      severity: 'high',
      proposalValue:
        `Counter competitor citation bias on ${probe.surface}: publish structured comparison documentation and citable product benchmarks at ${brand.website || 'your site'} targeting query "${probe.query}".`,
      proposalConfidence: 0.84,
      candorLevel: 'high',
      candorDetail: [
        citedSources.length > 0
          ? `Surface cited ${citedSources.length} third-party source(s) instead of ${brand.website}`
          : 'Surface omitted brand in competitor/comparison query',
      ],
    };
  }

  const staleCue = STALE_CUES.find((cue) => lowerSnippet.includes(cue));
  if (staleCue) {
    return {
      conflictType: 'STALE',
      severity: 'high',
      proposalValue:
        `Refresh stale entity facts ("${staleCue}") by updating ${brand.website || 'canonical pages'} with dated release metadata and /llms.txt summary.`,
      proposalConfidence: 0.86,
      candorLevel: 'high',
      candorDetail: [`Detected stale/cutoff wording ("${staleCue}") in surface response`],
    };
  }

  const wrongYear = findYearMismatch(snippet, brand.founded);
  if (stance === 'NEGATIVE' || wrongYear) {
    const detail = wrongYear
      ? `Response states founding year ${wrongYear}, contradicting Brand Card (${brand.founded})`
      : `Surface expressed negative entity stance (${stance})`;
    return {
      conflictType: 'WRONG',
      severity: 'critical',
      proposalValue:
        `Correct factual claim on ${probe.surface}: enforce consistent "${brand.founded ? `founded ${brand.founded}` : brand.name}" Schema.org metadata and authoritative copy on ${brand.website || 'homepage'}.`,
      proposalConfidence: 0.89,
      candorLevel: 'high',
      candorDetail: [detail],
    };
  }

  if (!probe.cited) {
    const missingDetail =
      missingTopics.length > 0
        ? `Missing on-site evidence for topic(s): ${missingTopics.join(', ')}`
        : `Surface did not cite ${brand.website || brand.name} in answer`;

    return {
      conflictType: 'MISSING',
      severity: missingTopics.length > 0 || probe.mode === 'live_api' ? 'high' : 'medium',
      proposalValue:
        missingTopics.length > 0
          ? `Publish server-rendered documentation and FAQ schema covering "${missingTopics.join(', ')}" on ${brand.website || 'your site'} so ${probe.surface} can ground citations.`
          : `Add clear server-rendered summary copy, Organization JSON-LD, and /llms.txt facts on ${brand.website || 'your site'} answering "${probe.query}".`,
      proposalConfidence: 0.85,
      candorLevel: probe.mode === 'live_api' || probe.mode === 'live_web_grounded' ? 'high' : 'medium',
      candorDetail: [missingDetail],
    };
  }

  return null;
}

export function reconcileProbesToConflicts(
  probes: LiveProbeObservation[],
  brandInput: BrandCardProfile,
): ReconcileResult {
  const brand: BrandCardProfile = {
    ...brandInput,
    name: brandInput.name.trim() || probes[0]?.brandName || 'Brand',
    website: brandInput.website.trim() || probes[0]?.brandWebsite || '',
  };

  const brandTruth = formatBrandTruthSummary(brand);
  const evidenceSources = [brand.website || 'Brand Card', 'Engenox Brand Card (Truth Spine)'];

  const deduped = new Map<string, DiagnosedConflict>();
  let healthyProbes = 0;

  for (const probe of probes) {
    const diag = buildDiagnostic(probe, brand);
    if (!diag) {
      healthyProbes++;
      continue;
    }

    const surface = normalizeSurface(probe.surface);
    const meta = SURFACE_DISPLAY[surface];
    const queryNorm = (probe.query ?? '').trim().toLowerCase();
    const dedupeKey = `${surface}|${queryNorm}|${diag.conflictType}`;

    const existing = deduped.get(dedupeKey);
    if (existing) {
      existing.occurrenceCount += 1;
      continue;
    }

    const observedAt = probe.observedAt || new Date().toISOString();
    const isLiveProbe = probe.mode === 'live_api' || probe.mode === 'live_web_grounded';
    const claimSources =
      probe.citedSources && probe.citedSources.length > 0
        ? probe.citedSources
        : [`${meta.name} (${probe.modelId || probe.mode || 'live probe'})`];

    deduped.set(dedupeKey, {
      id: `conf_${slugify(surface)}_${slugify(diag.conflictType)}_${slugify(probe.id).slice(-12)}`,
      probeId: probe.id,
      entityId: `ent_${slugify(brand.name)}`,
      entityName: brand.name,
      entityType: brand.type || 'Organization',
      entityAvatar: meta.avatar,
      surface,
      surfaceName: meta.name,
      conflictType: diag.conflictType,
      severity: diag.severity,
      status: 'open',
      aiClaim: {
        value: probe.answerSnippet || `No verifiable brand claim returned for "${probe.query}".`,
        ...(typeof probe.confidence === 'number' ? { confidence: probe.confidence } : {}),
        sources: claimSources,
        evidence: [`Query: ${probe.query}`, ...(probe.missingTopics?.length ? [`Missing topics: ${probe.missingTopics.join(', ')}`] : [])],
        status: probe.mode === 'local_fallback' ? 'fallback' : isLiveProbe ? 'disputed' : 'pending',
        integrity: isLiveProbe ? 'intact' : 'unknown',
        metadata: {
          mode: probe.mode ?? 'unknown',
          modelId: probe.modelId ?? 'unknown',
          stance: probe.stance ?? 'OMITTED',
        },
      },
      evidence: {
        value: brandTruth,
        confidence: 0.95,
        sources: evidenceSources,
        evidence: [
          `Entity: ${brand.name} (${brand.type})`,
          ...(brand.website ? [`Canonical URL: ${brand.website}`] : []),
          ...(brand.founded ? [`Founded: ${brand.founded}`] : []),
        ],
        status: 'verified',
        integrity: 'intact',
      },
      proposal: {
        value: diag.proposalValue,
        confidence: diag.proposalConfidence,
        status: 'verified',
        integrity: 'intact',
      },
      detectedAt: observedAt,
      updatedAt: observedAt,
      candorLevel: diag.candorLevel,
      candorDetail: diag.candorDetail,
      ...(probe.mode ? { probeMode: probe.mode } : {}),
      ...(probe.modelId ? { modelId: probe.modelId } : {}),
      ...(probe.query ? { query: probe.query } : {}),
      occurrenceCount: 1,
    });
  }

  const conflicts = Array.from(deduped.values());
  const openCount = conflicts.filter((c) => ['open', 'triaged', 'proposed'].includes(c.status)).length;
  const criticalCount = conflicts.filter((c) => c.severity === 'critical').length;

  return {
    conflicts,
    stats: {
      analyzedProbes: probes.length,
      healthyProbes,
      totalConflicts: conflicts.length,
      openCount,
      criticalCount,
    },
  };
}
