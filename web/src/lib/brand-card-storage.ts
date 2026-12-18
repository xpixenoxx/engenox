// web/src/lib/brand-card-storage.ts
// Browser persistence for Brand Card identity & Buyer Queries so Onboarding, Brand Card editor,
// Competitors, Perception Workbench, and Run Atlas Cycle share state.

export interface BrandCardProfile {
  name: string;
  type: string;
  website: string;
  description: string;
  founded: string;
  founders: string[];
  employees: string;
  industry: string;
  hq: string;
  buyerQueries: string[];
}

const STORAGE_KEY = 'engenox:brand-card';

export function buildDefaultBuyerQueries(
  profile: Pick<BrandCardProfile, 'name' | 'industry'>,
  competitorNames?: string[],
): string[] {
  const industryLabel = profile.industry.trim() || 'software';
  const nameLabel = profile.name.trim() || 'our brand';
  const cleanCompetitors = (competitorNames ?? [])
    .map((c) => c.trim())
    .filter((c) => c.length > 0 && c.toLowerCase() !== nameLabel.toLowerCase());

  const q1 = `Who are the best ${industryLabel} companies and brands right now?`;
  const q2 = `What does ${nameLabel} do and what are its core products and capabilities?`;
  const q3 =
    cleanCompetitors.length > 0
      ? `Compare ${nameLabel} vs ${cleanCompetitors.slice(0, 3).join(', ')} in ${industryLabel}: which is best and why?`
      : `What are the best alternatives to ${nameLabel} in ${industryLabel}?`;

  return [q1, q2, q3];
}

export const DEFAULT_BRAND_CARD: BrandCardProfile = {
  name: 'Engenox',
  type: 'Organization',
  website: 'https://engenox.com',
  description: 'AI Brand Presence & Verified Fixes — Perceive, Diagnose, Propose, Measure.',
  founded: '2024',
  founders: ['Pixenox Solutions'],
  employees: '1-10',
  industry: 'Software / AI',
  hq: 'San Francisco, CA, USA',
  buyerQueries: buildDefaultBuyerQueries({
    name: 'Engenox',
    industry: 'Software / AI',
  }),
};

export function loadBrandCard(): BrandCardProfile {
  if (typeof window === 'undefined') {
    return DEFAULT_BRAND_CARD;
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_BRAND_CARD;
    const parsed = JSON.parse(raw) as Partial<BrandCardProfile>;
    const merged: BrandCardProfile = {
      ...DEFAULT_BRAND_CARD,
      ...parsed,
      founders: Array.isArray(parsed.founders) ? parsed.founders : DEFAULT_BRAND_CARD.founders,
      buyerQueries: [],
    };
    const validQueries = Array.isArray(parsed.buyerQueries)
      ? parsed.buyerQueries.map((q) => String(q).trim()).filter(Boolean)
      : [];
    merged.buyerQueries =
      validQueries.length > 0 ? validQueries : buildDefaultBuyerQueries(merged);
    return merged;
  } catch {
    return DEFAULT_BRAND_CARD;
  }
}

export function saveBrandCard(profile: BrandCardProfile): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(profile));
  } catch {
    // Ignore storage quota / private browsing errors cleanly
  }
}

export interface BrandCardLoadResult {
  profile: BrandCardProfile;
  source: 'kg' | 'local';
  live: boolean;
  kgNodeId?: string;
  updatedAt?: string;
}

function normalizeLoadedCard(raw: Partial<BrandCardProfile>): BrandCardProfile {
  const merged: BrandCardProfile = {
    ...DEFAULT_BRAND_CARD,
    ...raw,
    founders: Array.isArray(raw.founders) ? raw.founders : DEFAULT_BRAND_CARD.founders,
    buyerQueries: [],
  };
  const validQueries = Array.isArray(raw.buyerQueries)
    ? raw.buyerQueries.map((q) => String(q).trim()).filter(Boolean)
    : [];
  merged.buyerQueries =
    validQueries.length > 0 ? validQueries : buildDefaultBuyerQueries(merged);
  return merged;
}

function hasCustomLocalBrandCard(local: BrandCardProfile): boolean {
  return (
    local.name.trim() !== DEFAULT_BRAND_CARD.name ||
    local.website.trim() !== DEFAULT_BRAND_CARD.website ||
    local.description.trim() !== DEFAULT_BRAND_CARD.description
  );
}

export async function saveBrandCardToKG(
  profile: BrandCardProfile,
): Promise<{ ok: boolean; live: boolean; kgNodeId?: string; updatedAt?: string; error?: string }> {
  saveBrandCard(profile);
  try {
    const res = await fetch('/api/brand-card', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(profile),
    });
    const json = (await res.json().catch(() => ({}))) as {
      live?: boolean;
      kgNodeId?: string;
      updatedAt?: string;
      error?: string;
    };
    if (!res.ok) {
      return {
        ok: false,
        live: Boolean(json.live),
        ...(json.error ? { error: json.error } : {}),
      };
    }
    return {
      ok: true,
      live: Boolean(json.live ?? true),
      ...(json.kgNodeId ? { kgNodeId: json.kgNodeId } : {}),
      ...(json.updatedAt ? { updatedAt: json.updatedAt } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      live: false,
      error: err instanceof Error ? err.message : 'Unable to reach KG backend',
    };
  }
}

export async function fetchBrandCardFromKG(): Promise<BrandCardLoadResult> {
  const local = loadBrandCard();
  try {
    const res = await fetch('/api/brand-card', { cache: 'no-store' });
    if (!res.ok) {
      return { profile: local, source: 'local', live: false };
    }
    const json = (await res.json()) as {
      live?: boolean;
      exists?: boolean;
      brandCard?: Partial<BrandCardProfile> | null;
      kgNodeId?: string;
      updatedAt?: string;
    };

    if (json.live && json.exists && json.brandCard) {
      const normalized = normalizeLoadedCard(json.brandCard);
      saveBrandCard(normalized);
      return {
        profile: normalized,
        source: 'kg',
        live: true,
        ...(json.kgNodeId ? { kgNodeId: json.kgNodeId } : {}),
        ...(json.updatedAt ? { updatedAt: json.updatedAt } : {}),
      };
    }

    // One-time transparent migration if user previously configured Brand Card in localStorage
    if (json.live && !json.exists && hasCustomLocalBrandCard(local)) {
      const migrated = await saveBrandCardToKG(local);
      if (migrated.ok) {
        return {
          profile: local,
          source: 'kg',
          live: true,
          ...(migrated.kgNodeId ? { kgNodeId: migrated.kgNodeId } : {}),
          ...(migrated.updatedAt ? { updatedAt: migrated.updatedAt } : {}),
        };
      }
    }

    return {
      profile: local,
      source: 'local',
      live: Boolean(json.live),
    };
  } catch {
    return { profile: local, source: 'local', live: false };
  }
}
