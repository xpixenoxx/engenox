// web/src/lib/probe-window.ts
// Bi-temporal current-cycle window selector for ProbeObservations.
//
// Per 06_DOMAIN_MODEL.md §2.2 (SurfaceAssertion scoped per week/cycle) and
// 07_KNOWLEDGE_GRAPH.md §2 (living_facts vs trajectory), historical probe
// cycles remain append-only in Postgres for trend & causal-lift measurement,
// while current headline metrics read ONLY the latest cycle for the target brand.

export interface TargetBrandFilter {
  name?: string | undefined;
  website?: string | undefined;
}

export interface WindowedProbeItem {
  id?: string | undefined;
  cycleId?: string | undefined;
  surface?: string | undefined;
  mode?: string | undefined;
  query?: string | undefined;
  brandName?: string | undefined;
  brandWebsite?: string | undefined;
  cited?: boolean | undefined;
  crawlReady?: boolean | undefined;
  observedAt?: string | undefined;
}

export interface LatestCycleWindowResult<T extends WindowedProbeItem> {
  latestCycleProbes: T[];
  brandProbes: T[];
  latestCycleId: string | null;
  latestObservedAt: string | null;
  cycleCount: number;
  totalBrandProbes: number;
  excludedCompetitorProbes: number;
}

const LEGACY_CYCLE_GAP_MS = 15 * 60 * 1000;

function extractComparableHost(rawUrl?: string): string {
  const trimmed = (rawUrl ?? '').trim().toLowerCase();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`);
    return parsed.hostname.replace(/^(www\.|web\.)+/i, '');
  } catch {
    return trimmed
      .replace(/^https?:\/\//i, '')
      .split('/')[0]
      ?.replace(/^(www\.|web\.)+/i, '') ?? '';
  }
}

function hostsMatch(a: string, b: string): boolean {
  if (!a || !b) return false;
  return a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
}

function namesMatch(aRaw?: string, bRaw?: string): boolean {
  const a = (aRaw ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  const b = (bRaw ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!a || !b) return false;
  if (a === b) return true;
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  if (shorter.length >= 3 && longer.includes(shorter)) {
    return true;
  }
  return false;
}

/**
 * Checks whether a ProbeObservation belongs to the active tenant's target Brand Card
 * rather than a tracked competitor benchmark run stored in the same probe table.
 */
export function matchesTargetBrand(probe: WindowedProbeItem, target?: TargetBrandFilter): boolean {
  const targetName = target?.name?.trim() ?? '';
  const targetWebsite = target?.website?.trim() ?? '';
  if (!targetName && !targetWebsite) {
    return true;
  }

  const probeName = probe.brandName?.trim() ?? '';
  const probeWebsite = probe.brandWebsite?.trim() ?? '';
  // Legacy probes created before brand metadata was stamped stay attributed to the primary brand.
  if (!probeName && !probeWebsite) {
    return true;
  }

  const targetHost = extractComparableHost(targetWebsite);
  const probeHost = extractComparableHost(probeWebsite);
  if (targetHost && probeHost) {
    return hostsMatch(probeHost, targetHost);
  }

  if (targetName && probeName) {
    return namesMatch(probeName, targetName);
  }

  return false;
}

function parseObservedMs(raw?: string): number {
  if (!raw) return 0;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

function probeSurfaceQueryKey(probe: WindowedProbeItem): string {
  const surface = (probe.surface ?? '').trim().toUpperCase().replace(/^SURFACE_/, '');
  const query = (probe.query ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  return `${surface}::${query}`;
}

/**
 * Partitions probes by active brand, sorts newest-first, groups into cycles
 * (using explicit `cycleId` when present or 15-minute non-overlapping windows for
 * legacy probes), and returns the newest cycle alongside total historical counts.
 */
export function selectLatestCycleProbes<T extends WindowedProbeItem>(
  probes: readonly T[],
  target?: TargetBrandFilter,
): LatestCycleWindowResult<T> {
  const hasBrandFilter = Boolean(target?.name?.trim() || target?.website?.trim());
  const brandProbes = hasBrandFilter
    ? probes.filter((p) => matchesTargetBrand(p, target))
    : [...probes];
  const excludedCompetitorProbes = Math.max(0, probes.length - brandProbes.length);

  const sorted = brandProbes
    .map((item, idx) => ({ item, idx, ts: parseObservedMs(item.observedAt) }))
    .sort((a, b) => (b.ts !== a.ts ? b.ts - a.ts : a.idx - b.idx))
    .map((entry) => entry.item);

  if (sorted.length === 0) {
    return {
      latestCycleProbes: [],
      brandProbes: [],
      latestCycleId: null,
      latestObservedAt: null,
      cycleCount: 0,
      totalBrandProbes: 0,
      excludedCompetitorProbes,
    };
  }

  const cycles: T[][] = [];
  const cycleByExplicitId = new Map<string, T[]>();
  let activeLegacyBucket: {
    items: T[];
    lastTs: number;
    seenKeys: Set<string>;
  } | null = null;

  for (const item of sorted) {
    const explicitCycleId = item.cycleId?.trim() ?? '';
    if (explicitCycleId) {
      activeLegacyBucket = null;
      let bucket = cycleByExplicitId.get(explicitCycleId);
      if (!bucket) {
        bucket = [];
        cycleByExplicitId.set(explicitCycleId, bucket);
        cycles.push(bucket);
      }
      bucket.push(item);
      continue;
    }

    const ts = parseObservedMs(item.observedAt);
    const sqKey = probeSurfaceQueryKey(item);
    const canJoinLegacy =
      activeLegacyBucket !== null &&
      !activeLegacyBucket.seenKeys.has(sqKey) &&
      (ts === 0 ||
        activeLegacyBucket.lastTs === 0 ||
        Math.abs(activeLegacyBucket.lastTs - ts) <= LEGACY_CYCLE_GAP_MS);

    if (canJoinLegacy && activeLegacyBucket) {
      activeLegacyBucket.items.push(item);
      if (ts > 0) {
        activeLegacyBucket.lastTs = ts;
      }
      activeLegacyBucket.seenKeys.add(sqKey);
    } else {
      const items: T[] = [item];
      cycles.push(items);
      activeLegacyBucket = {
        items,
        lastTs: ts,
        seenKeys: new Set([sqKey]),
      };
    }
  }

  const latestCycleProbes = cycles[0] ?? [];
  return {
    latestCycleProbes,
    brandProbes: sorted,
    latestCycleId: latestCycleProbes[0]?.cycleId?.trim() || null,
    latestObservedAt: latestCycleProbes[0]?.observedAt ?? null,
    cycleCount: cycles.length,
    totalBrandProbes: sorted.length,
    excludedCompetitorProbes,
  };
}
