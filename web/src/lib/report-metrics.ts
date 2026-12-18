// web/src/lib/report-metrics.ts
// Pure, deterministic analytics for the Causal Visibility & Candor Report (/report).
// Enforces brand isolation, latest-cycle windowing, exact Wilson 90% CIs, and honest
// causal input construction from live ProbeObservations (never synthetic 2026-03 fixtures).

import {
  type TargetBrandFilter,
  type WindowedProbeItem,
  matchesTargetBrand,
  selectLatestCycleProbes,
} from '@/lib/probe-window';

export const WILSON_Z_90 = 1.6448536269514722;

export interface WilsonResult {
  ratePct: number;
  lowerPct: number;
  upperPct: number;
}

export interface ReportProbeObservation extends WindowedProbeItem {
  modelId?: string | undefined;
  answerSnippet?: string | undefined;
  brandDomainCited?: boolean | undefined;
  citedSources?: string[] | undefined;
  stance?: string | undefined;
  sampleCount?: number | undefined;
  mentionCount?: number | undefined;
  citationCount?: number | undefined;
  confidence?: number | undefined;
  ciLower?: number | undefined;
  ciUpper?: number | undefined;
  extractModelId?: string | undefined;
  conflictType?: string | undefined;
  latencyMs?: number | undefined;
}

export interface SurfaceParityStat {
  surface: string;
  score: number;
  ciLower: number;
  ciUpper: number;
  probeCount: number;
  sampleCount: number;
  mentionedSamples: number;
}

export interface ProbeTrajectoryPoint {
  label: string;
  timestamp: string;
  mentionRatePct: number;
  ciLowerPct: number;
  ciUpperPct: number;
  sampleCount: number;
  probeCount: number;
}

export interface LiveBrandReportMetrics {
  headline: {
    mentionRatePct: number | null;
    ciLowerPct: number | null;
    ciUpperPct: number | null;
    liveProbeCount: number;
    totalSamples: number;
    mentionedSamples: number;
    webCheckCount: number;
    excludedCompetitorProbes: number;
    latestCycleId: string | null;
    latestObservedAt: string | null;
  };
  surfaceParity: SurfaceParityStat[];
  probeTrajectory: ProbeTrajectoryPoint[];
  provenanceProbes: ReportProbeObservation[];
}

export interface CoverageSummary {
  contained: number;
  total: number;
  label: string;
}

export interface CoverageOutcomeLike {
  isDrill?: boolean | undefined;
  conformalCoverage?: {
    coverageContained?: number | undefined;
    coverageTotal?: number | undefined;
  } | null;
}

export interface CoverageCorpusRowLike {
  lift?: number | null | undefined;
  lift_ci_lower?: number | null | undefined;
  lift_ci_upper?: number | null | undefined;
  integrity_tags?: Record<string, unknown> | undefined;
}

export interface CompetitorBenchmarkRecord {
  id: string;
  name: string;
  website?: string | undefined;
  industry?: string | undefined;
}

export interface CompetitorStateLike {
  competitors?: CompetitorBenchmarkRecord[] | undefined;
  trajectory?: Array<Record<string, unknown>> | undefined;
}

export interface LiveMeasurementBuildSuccess {
  ok: true;
  payload: Record<string, unknown>;
  summary: {
    brandName: string;
    treatedCount: number;
    preCount: number;
    postCount: number;
    donorCount: number;
    interventionId: string;
  };
}

export interface LiveMeasurementBuildError {
  ok: false;
  error: string;
}

export type LiveMeasurementBuildResult = LiveMeasurementBuildSuccess | LiveMeasurementBuildError;

const CANONICAL_SURFACES = ['CHATGPT', 'PERPLEXITY', 'GEMINI', 'CLAUDE', 'GROK'] as const;
const LEGACY_CYCLE_GAP_MS = 15 * 60 * 1000;

function round1(val: number): number {
  return Math.round(val * 10) / 10;
}

function clampPct(val: number): number {
  return Math.max(0, Math.min(100, val));
}

/**
 * Exact Wilson score confidence interval on [0, 100] percentage scale.
 * Defaults to 90% nominal confidence (z = 1.6448536269514722).
 */
export function wilsonInterval(
  successes: number,
  trials: number,
  z = WILSON_Z_90,
): WilsonResult | null {
  if (!Number.isFinite(trials) || trials <= 0) {
    return null;
  }
  const safeTrials = Math.max(1, trials);
  const safeSuccesses = Math.max(0, Math.min(safeTrials, successes));
  const p = safeSuccesses / safeTrials;
  const z2 = z * z;
  const denom = 1 + z2 / safeTrials;
  const center = p + z2 / (2 * safeTrials);
  const half = z * Math.sqrt((p * (1 - p) + z2 / (4 * safeTrials)) / safeTrials);

  const lower = clampPct(((center - half) / denom) * 100);
  const upper = clampPct(((center + half) / denom) * 100);

  return {
    ratePct: round1(clampPct(p * 100)),
    lowerPct: round1(lower),
    upperPct: round1(upper),
  };
}

function probeCounts(probe: ReportProbeObservation): { trials: number; successes: number } {
  const trials = Math.max(1, Math.round(Number(probe.sampleCount ?? 1) || 1));
  const rawSuccess = Math.max(
    Number(probe.mentionCount ?? 0) || 0,
    Number(probe.citationCount ?? 0) || 0,
    probe.cited || probe.brandDomainCited ? 1 : 0,
  );
  const successes = Math.max(0, Math.min(trials, Math.round(rawSuccess)));
  return { trials, successes };
}

function normalizeSurfaceName(raw?: string): string {
  return (raw ?? '').trim().toUpperCase().replace(/^SURFACE_/, '');
}

function formatWindowLabel(iso?: string, fallbackIdx = 0): string {
  if (iso) {
    const ms = Date.parse(iso);
    if (Number.isFinite(ms)) {
      const d = new Date(ms);
      return d.toLocaleString([], {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
    }
  }
  return `Cycle ${fallbackIdx + 1}`;
}

function parseObservedMs(raw?: string): number {
  if (!raw) return 0;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Computes active-brand, latest-cycle headline mention rate, exact Wilson 90% CI,
 * surface parity breakdown, chronological cycle trajectory, and provenance probes.
 */
export function computeLiveBrandReportMetrics(
  probes: readonly ReportProbeObservation[],
  activeBrand?: TargetBrandFilter,
): LiveBrandReportMetrics {
  const windowed = selectLatestCycleProbes(probes, activeBrand);
  const latestLive = windowed.latestCycleProbes.filter((p) => p.mode === 'live_api');
  const webCheckCount = windowed.latestCycleProbes.length - latestLive.length;

  let totalSamples = 0;
  let mentionedSamples = 0;
  const bySurface = new Map<
    string,
    { probeCount: number; sampleCount: number; mentionedSamples: number }
  >();

  for (const probe of latestLive) {
    const { trials, successes } = probeCounts(probe);
    totalSamples += trials;
    mentionedSamples += successes;

    const surface = normalizeSurfaceName(probe.surface);
    if (surface) {
      const prev = bySurface.get(surface) ?? {
        probeCount: 0,
        sampleCount: 0,
        mentionedSamples: 0,
      };
      prev.probeCount += 1;
      prev.sampleCount += trials;
      prev.mentionedSamples += successes;
      bySurface.set(surface, prev);
    }
  }

  const headlineWilson = wilsonInterval(mentionedSamples, totalSamples);

  const orderedSurfaces = Array.from(bySurface.keys()).sort((a, b) => {
    const ia = CANONICAL_SURFACES.indexOf(a as (typeof CANONICAL_SURFACES)[number]);
    const ib = CANONICAL_SURFACES.indexOf(b as (typeof CANONICAL_SURFACES)[number]);
    if (ia >= 0 && ib >= 0) return ia - ib;
    if (ia >= 0) return -1;
    if (ib >= 0) return 1;
    return a.localeCompare(b);
  });

  const surfaceParity: SurfaceParityStat[] = orderedSurfaces.map((surface) => {
    const entry = bySurface.get(surface)!;
    const w = wilsonInterval(entry.mentionedSamples, entry.sampleCount);
    return {
      surface,
      score: w ? w.ratePct : 0,
      ciLower: w ? w.lowerPct : 0,
      ciUpper: w ? w.upperPct : 0,
      probeCount: entry.probeCount,
      sampleCount: entry.sampleCount,
      mentionedSamples: entry.mentionedSamples,
    };
  });

  // Group all brand live_api probes chronologically into cycles/windows (oldest-first)
  const allLiveBrand = windowed.brandProbes
    .filter((p) => p.mode === 'live_api')
    .map((item, idx) => ({ item, idx, ts: parseObservedMs(item.observedAt) }))
    .sort((a, b) => (a.ts !== b.ts ? a.ts - b.ts : a.idx - b.idx))
    .map((entry) => entry.item);

  const buckets: ReportProbeObservation[][] = [];
  const byCycleId = new Map<string, ReportProbeObservation[]>();
  let legacyBucket: { items: ReportProbeObservation[]; lastTs: number } | null = null;

  for (const probe of allLiveBrand) {
    const cid = probe.cycleId?.trim() ?? '';
    if (cid) {
      legacyBucket = null;
      let group = byCycleId.get(cid);
      if (!group) {
        group = [];
        byCycleId.set(cid, group);
        buckets.push(group);
      }
      group.push(probe);
      continue;
    }

    const ts = parseObservedMs(probe.observedAt);
    const canJoin =
      legacyBucket !== null &&
      (ts === 0 ||
        legacyBucket.lastTs === 0 ||
        Math.abs(ts - legacyBucket.lastTs) <= LEGACY_CYCLE_GAP_MS);
    if (canJoin && legacyBucket) {
      legacyBucket.items.push(probe);
      if (ts > 0) legacyBucket.lastTs = ts;
    } else {
      const items = [probe];
      buckets.push(items);
      legacyBucket = { items, lastTs: ts };
    }
  }

  const probeTrajectory: ProbeTrajectoryPoint[] = buckets.map((items, idx) => {
    let bucketSamples = 0;
    let bucketMentioned = 0;
    for (const p of items) {
      const { trials, successes } = probeCounts(p);
      bucketSamples += trials;
      bucketMentioned += successes;
    }
    const w = wilsonInterval(bucketMentioned, bucketSamples);
    const latestTs = items[items.length - 1]?.observedAt ?? '';
    return {
      label: formatWindowLabel(latestTs, idx),
      timestamp: latestTs,
      mentionRatePct: w ? w.ratePct : 0,
      ciLowerPct: w ? w.lowerPct : 0,
      ciUpperPct: w ? w.upperPct : 0,
      sampleCount: bucketSamples,
      probeCount: items.length,
    };
  });

  const provenanceProbes = windowed.latestCycleProbes.slice(0, 25);

  return {
    headline: {
      mentionRatePct: headlineWilson ? headlineWilson.ratePct : null,
      ciLowerPct: headlineWilson ? headlineWilson.lowerPct : null,
      ciUpperPct: headlineWilson ? headlineWilson.upperPct : null,
      liveProbeCount: latestLive.length,
      totalSamples,
      mentionedSamples,
      webCheckCount,
      excludedCompetitorProbes: windowed.excludedCompetitorProbes,
      latestCycleId: windowed.latestCycleId,
      latestObservedAt: windowed.latestObservedAt,
    },
    surfaceParity,
    probeTrajectory,
    provenanceProbes,
  };
}

/**
 * Computes empirical historical interval coverage across non-drill signed CIO corpus rows.
 */
export function computeCoverageSummary(
  outcomes: readonly CoverageOutcomeLike[],
  corpusRows: readonly CoverageCorpusRowLike[],
): CoverageSummary {
  let contained = 0;
  let total = 0;

  for (const row of corpusRows) {
    const tags = row.integrity_tags ?? {};
    if (tags.is_drill) continue;
    const lift = row.lift;
    const low = row.lift_ci_lower;
    const high = row.lift_ci_upper;
    if (
      typeof lift === 'number' &&
      Number.isFinite(lift) &&
      typeof low === 'number' &&
      Number.isFinite(low) &&
      typeof high === 'number' &&
      Number.isFinite(high)
    ) {
      total += 1;
      if (low <= lift && lift <= high) {
        contained += 1;
      }
    }
  }

  if (total === 0) {
    const nonDrill = outcomes.filter((o) => !o.isDrill);
    for (const o of nonDrill) {
      const cov = o.conformalCoverage;
      if (cov && typeof cov.coverageTotal === 'number' && cov.coverageTotal > 0) {
        total += cov.coverageTotal;
        contained += Math.min(cov.coverageTotal, cov.coverageContained ?? 0);
      }
    }
  }

  if (total === 0) {
    return {
      contained: 0,
      total: 0,
      label:
        '0 of 0 completed intervention windows — empirical interval coverage calibration begins after your first verified post-merge window',
    };
  }

  return {
    contained,
    total,
    label: `${contained} of ${total} completed intervention intervals contained the realized lift`,
  };
}

function surfaceCode(raw?: string): number {
  const s = normalizeSurfaceName(raw);
  const idx = CANONICAL_SURFACES.indexOf(s as (typeof CANONICAL_SURFACES)[number]);
  return idx >= 0 ? idx + 1 : 0;
}

function uniqueIsoTimestamps(probes: readonly ReportProbeObservation[]): string[] {
  const used = new Set<number>();
  const baseFallback = Date.now() - probes.length * 1000;
  return probes.map((p, idx) => {
    let ms = parseObservedMs(p.observedAt);
    if (ms <= 0) {
      ms = baseFallback + idx * 1000;
    }
    while (used.has(ms)) {
      ms += 1;
    }
    used.add(ms);
    return new Date(ms).toISOString();
  });
}

/**
 * Builds an honest `/v1/measurements/pipeline` payload exclusively from real tenant
 * live AI observations and tracked competitor benchmarks (never synthetic 2026-03 fixtures).
 */
export function buildLiveMeasurementPayload(options: {
  brandCard?: TargetBrandFilter | null;
  probes: readonly ReportProbeObservation[];
  competitorState?: CompetitorStateLike | null;
  latestInterventionId?: string | null;
  treatmentTimeIso?: string | null;
}): LiveMeasurementBuildResult {
  const brandName = options.brandCard?.name?.trim() || 'Active Brand';
  const brandTarget: TargetBrandFilter = {
    name: options.brandCard?.name,
    website: options.brandCard?.website,
  };

  const brandLiveProbes = selectLatestCycleProbes(options.probes, brandTarget)
    .brandProbes.filter((p) => p.mode === 'live_api')
    .map((item, idx) => ({ item, idx, ts: parseObservedMs(item.observedAt) }))
    .sort((a, b) => (a.ts !== b.ts ? a.ts - b.ts : a.idx - b.idx))
    .map((entry) => entry.item);

  if (brandLiveProbes.length === 0) {
    return {
      ok: false,
      error: `No live AI probe observations found for ${brandName} yet. Run an Atlas Cycle or live probe first so causal estimation uses real observations.`,
    };
  }

  const timestamps = uniqueIsoTimestamps(brandLiveProbes);
  const treatedSeries = brandLiveProbes.map((probe, idx) => {
    const { trials, successes } = probeCounts(probe);
    return {
      timestamp: timestamps[idx]!,
      value: Math.round((successes / trials) * 10000) / 10000,
    };
  });

  // Determine pre/post split from merged intervention timestamp when possible, else chronological midpoint.
  let splitIdx = 0;
  const treatmentMs = options.treatmentTimeIso ? parseObservedMs(options.treatmentTimeIso) : 0;
  if (treatmentMs > 0) {
    const candidateIdx = timestamps.findIndex((ts) => parseObservedMs(ts) >= treatmentMs);
    if (candidateIdx >= 1 && candidateIdx < treatedSeries.length) {
      splitIdx = candidateIdx;
    }
  }
  if (splitIdx === 0) {
    splitIdx = Math.max(1, Math.floor(treatedSeries.length / 2));
  }
  if (splitIdx >= treatedSeries.length && treatedSeries.length > 1) {
    splitIdx = treatedSeries.length - 1;
  }

  const treatedPreSeries = treatedSeries.slice(0, splitIdx);
  const treatedPostSeries =
    splitIdx < treatedSeries.length ? treatedSeries.slice(splitIdx) : [treatedSeries[treatedSeries.length - 1]!];

  // Build real donor series from tracked competitors that actually have live_api probe observations.
  const controlPrePanel: Record<string, Array<{ timestamp: string; value: number }>> = {};
  const controlPostPanel: Record<string, Array<{ timestamp: string; value: number }>> = {};
  const competitors = options.competitorState?.competitors ?? [];

  for (const comp of competitors) {
    const compProbes = options.probes
      .filter(
        (p) =>
          p.mode === 'live_api' &&
          matchesTargetBrand(p, { name: comp.name, website: comp.website }),
      )
      .map((item, idx) => ({ item, idx, ts: parseObservedMs(item.observedAt) }))
      .sort((a, b) => (a.ts !== b.ts ? a.ts - b.ts : a.idx - b.idx))
      .map((entry) => entry.item);

    if (compProbes.length < 2) continue;

    // Align nearest chronological competitor observation to treated timestamps
    const compValues = timestamps.map((tsStr) => {
      const targetMs = parseObservedMs(tsStr);
      let best = compProbes[0]!;
      let bestDist = Math.abs(parseObservedMs(best.observedAt) - targetMs);
      for (const cp of compProbes) {
        const dist = Math.abs(parseObservedMs(cp.observedAt) - targetMs);
        if (dist < bestDist) {
          best = cp;
          bestDist = dist;
        }
      }
      const { trials, successes } = probeCounts(best);
      return {
        timestamp: tsStr,
        value: Math.round((successes / trials) * 10000) / 10000,
      };
    });

    const slug =
      comp.id ||
      comp.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_|_$/g, '') ||
      'competitor';
    controlPrePanel[slug] = compValues.slice(0, splitIdx);
    controlPostPanel[slug] =
      splitIdx < compValues.length ? compValues.slice(splitIdx) : [compValues[compValues.length - 1]!];
  }

  const dmlOutcome = treatedSeries.map((pt) => pt.value);
  const dmlTreatment = treatedSeries.map((_, idx) => (idx >= splitIdx ? 1 : 0));
  const dmlCovariates = brandLiveProbes.map((p, idx) => [surfaceCode(p.surface), idx]);

  const foreignChangeSeries = brandLiveProbes.map((p, idx) => {
    const rate = treatedSeries[idx]!.value;
    const latency = typeof p.latencyMs === 'number' && p.latencyMs > 0 ? p.latencyMs : null;
    return {
      timestamp: timestamps[idx]!,
      value: latency !== null ? Math.round(rate * 1000 + latency / 1000) / 10 : rate * 100,
    };
  });

  const interventionId =
    options.latestInterventionId?.trim() || `live-${brandName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'brand'}-${Date.now().toString(36)}`;
  const primarySurface = normalizeSurfaceName(brandLiveProbes[brandLiveProbes.length - 1]?.surface) || 'MULTI';

  return {
    ok: true,
    payload: {
      intervention_id: interventionId,
      treated_pre_series: treatedPreSeries,
      control_pre_panel: controlPrePanel,
      treated_post_series: treatedPostSeries,
      control_post_panel: controlPostPanel,
      treatment_start_index: splitIdx,
      dml_outcome: dmlOutcome,
      dml_treatment: dmlTreatment,
      dml_covariates: dmlCovariates,
      foreign_change_series: foreignChangeSeries,
      identification_strategy: 'QUASI_EXPERIMENTAL',
      surface: primarySurface,
      brand_name: brandName,
      is_drill: false,
      idempotency_key: `web-live-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    },
    summary: {
      brandName,
      treatedCount: treatedSeries.length,
      preCount: treatedPreSeries.length,
      postCount: treatedPostSeries.length,
      donorCount: Object.keys(controlPrePanel).length,
      interventionId,
    },
  };
}
