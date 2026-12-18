// web/src/lib/brand-card-autofill.ts
// Pure, evidence-grounded Brand Card autofill merge & stale-default clearing logic.

import {
  DEFAULT_BRAND_CARD,
  buildDefaultBuyerQueries,
  type BrandCardProfile,
} from './brand-card-storage';

export interface BrandFieldEvidence {
  value?: string;
  confidence: number;
  sourceType?: string;
  sourceUrl?: string;
  quote?: string;
}

export interface ExtractedBrandProfile {
  name?: BrandFieldEvidence;
  entityType?: BrandFieldEvidence;
  website?: BrandFieldEvidence;
  description?: BrandFieldEvidence;
  founded?: BrandFieldEvidence;
  founders?: string[];
  foundersMeta?: BrandFieldEvidence;
  employees?: BrandFieldEvidence;
  industry?: BrandFieldEvidence;
  headquarters?: BrandFieldEvidence;
  sameAs?: string[];
  buyerQueries?: string[];
}

export interface GatewayBrandProfileResponse {
  live?: boolean;
  modelId?: string;
  profile?: {
    name?: string;
    entityType?: string;
    description?: string;
    founded?: string;
    founders?: string[];
    employees?: string;
    industry?: string;
    headquarters?: string;
    buyerQueries?: string[];
  };
  evidence?: Record<string, { quote?: string; sourceUrl?: string; confidence?: number }>;
}

function pickField(
  det: BrandFieldEvidence | undefined,
  llmValue: string | undefined,
  llmEvidence: { quote?: string; sourceUrl?: string; confidence?: number } | undefined,
  options: { preferDeterministic?: boolean; targetUrl: string },
): BrandFieldEvidence {
  const detVal = det?.value?.trim() ?? '';
  if (det?.sourceType === 'json_ld' && det.confidence >= 0.95 && detVal) {
    return det;
  }
  if (options.preferDeterministic && detVal) {
    return det!;
  }
  const cleanLlm = llmValue?.trim() ?? '';
  if (cleanLlm) {
    return {
      value: cleanLlm,
      confidence: llmEvidence?.confidence ?? 0.9,
      sourceType: 'llm_grounded',
      sourceUrl: llmEvidence?.sourceUrl?.trim() || det?.sourceUrl || options.targetUrl,
      ...(llmEvidence?.quote?.trim() ? { quote: llmEvidence.quote.trim() } : {}),
    };
  }
  return det ?? { confidence: 0 };
}

export function mergeCrawledBrandProfile(
  deterministic: ExtractedBrandProfile | undefined,
  llmResult: GatewayBrandProfileResponse | undefined,
  targetUrl: string,
): ExtractedBrandProfile {
  const det = deterministic ?? {};
  const llm = llmResult?.live && llmResult.profile ? llmResult.profile : undefined;
  const ev = llmResult?.live && llmResult.evidence ? llmResult.evidence : {};

  const mergedFoundersDet = det.founders?.filter(Boolean) ?? [];
  const mergedFoundersLlm = llm?.founders?.map((f) => f.trim()).filter(Boolean) ?? [];
  const keepDetFounders =
    mergedFoundersDet.length > 0 &&
    (det.foundersMeta?.sourceType === 'json_ld' || mergedFoundersDet.length >= mergedFoundersLlm.length);
  const finalFounders = keepDetFounders
    ? mergedFoundersDet
    : mergedFoundersLlm.length > 0
      ? mergedFoundersLlm
      : mergedFoundersDet;

  const foundersMeta: BrandFieldEvidence =
    keepDetFounders && det.foundersMeta?.value
      ? det.foundersMeta
      : mergedFoundersLlm.length > 0
        ? {
            value: mergedFoundersLlm.join(', '),
            confidence: ev.founders?.confidence ?? 0.92,
            sourceType: 'llm_grounded',
            sourceUrl: ev.founders?.sourceUrl?.trim() || det.foundersMeta?.sourceUrl || targetUrl,
            ...(ev.founders?.quote?.trim() ? { quote: ev.founders.quote.trim() } : {}),
          }
        : det.foundersMeta ?? { confidence: 0 };

  const llmQueries = llm?.buyerQueries?.map((q) => q.trim()).filter(Boolean) ?? [];
  const detQueries = det.buyerQueries?.map((q) => q.trim()).filter(Boolean) ?? [];
  const buyerQueries = llmQueries.length > 0 ? llmQueries.slice(0, 3) : detQueries.slice(0, 3);

  return {
    name: pickField(det.name, llm?.name, ev.name, { preferDeterministic: det.name?.confidence !== undefined && det.name.confidence >= 0.88, targetUrl }),
    entityType: pickField(det.entityType, llm?.entityType, undefined, { preferDeterministic: det.entityType?.sourceType === 'json_ld', targetUrl }),
    website: det.website?.value ? det.website : { value: targetUrl, confidence: 1.0, sourceType: 'html_meta', sourceUrl: targetUrl },
    description: pickField(det.description, llm?.description, ev.description, { preferDeterministic: det.description?.confidence !== undefined && det.description.confidence >= 0.9, targetUrl }),
    founded: pickField(det.founded, llm?.founded, ev.founded, { preferDeterministic: true, targetUrl }),
    founders: finalFounders,
    foundersMeta,
    employees: pickField(det.employees, llm?.employees, ev.employees, { preferDeterministic: true, targetUrl }),
    industry: pickField(det.industry, llm?.industry, ev.industry, { preferDeterministic: det.industry?.sourceType === 'json_ld', targetUrl }),
    headquarters: pickField(det.headquarters, llm?.headquarters, ev.headquarters, { preferDeterministic: true, targetUrl }),
    ...(det.sameAs && det.sameAs.length > 0 ? { sameAs: det.sameAs } : {}),
    ...(buyerQueries.length > 0 ? { buyerQueries } : {}),
  };
}

function normalizedOrigin(rawUrl: string): string {
  try {
    return new URL(rawUrl.trim()).origin.toLowerCase();
  } catch {
    return rawUrl.trim().toLowerCase();
  }
}

export function applyBrandProfileToForm(
  prev: BrandCardProfile,
  crawled: ExtractedBrandProfile | undefined,
  competitorNames: string[],
): {
  nextProfile: BrandCardProfile;
  populatedFields: string[];
  missingFields: string[];
} {
  const c = crawled ?? {};
  const crawledWebsite = c.website?.value?.trim() || prev.website.trim();
  const originChanged = normalizedOrigin(prev.website) !== normalizedOrigin(crawledWebsite);

  const keepOrClear = (prevVal: string, staleValues: readonly string[]): string => {
    const clean = prevVal.trim();
    if (originChanged) return '';
    if (staleValues.some((s) => s.toLowerCase() === clean.toLowerCase())) return '';
    return clean;
  };

  const nextName = c.name?.value?.trim() || keepOrClear(prev.name, [DEFAULT_BRAND_CARD.name]) || prev.name;
  const nextType = c.entityType?.value?.trim() || prev.type || 'Organization';
  const nextDesc =
    c.description?.value?.trim() || keepOrClear(prev.description, [DEFAULT_BRAND_CARD.description]);
  const nextFounded =
    c.founded?.value?.trim() || keepOrClear(prev.founded, [DEFAULT_BRAND_CARD.founded]);

  const crawledFounders = c.founders?.map((s) => s.trim()).filter(Boolean) ?? [];
  const prevFoundersStale =
    prev.founders.length === DEFAULT_BRAND_CARD.founders.length &&
    prev.founders.every((f, idx) => f.toLowerCase() === DEFAULT_BRAND_CARD.founders[idx]?.toLowerCase());
  const nextFounders =
    crawledFounders.length > 0
      ? crawledFounders
      : originChanged || prevFoundersStale
        ? []
        : prev.founders;

  const nextEmployees =
    c.employees?.value?.trim() || keepOrClear(prev.employees, [DEFAULT_BRAND_CARD.employees]);
  const nextIndustry =
    c.industry?.value?.trim() ||
    keepOrClear(prev.industry, [DEFAULT_BRAND_CARD.industry, 'Technical']);
  const nextHq =
    c.headquarters?.value?.trim() || keepOrClear(prev.hq, [DEFAULT_BRAND_CARD.hq]);

  const populatedFields: string[] = [];
  if (c.name?.value?.trim()) populatedFields.push('Name');
  if (c.entityType?.value?.trim()) populatedFields.push('Entity Type');
  if (c.description?.value?.trim()) populatedFields.push('Description');
  if (c.founded?.value?.trim()) populatedFields.push('Founded');
  if (crawledFounders.length > 0) populatedFields.push('Founders');
  if (c.employees?.value?.trim()) populatedFields.push('Employees');
  if (c.industry?.value?.trim()) populatedFields.push('Industry');
  if (c.headquarters?.value?.trim()) populatedFields.push('Headquarters');

  const missingFields: string[] = [];
  if (!nextFounded) missingFields.push('Founded');
  if (nextFounders.length === 0) missingFields.push('Founders');
  if (!nextEmployees) missingFields.push('Employees');
  if (!nextIndustry) missingFields.push('Industry');
  if (!nextHq) missingFields.push('Headquarters');

  const crawledQueries = c.buyerQueries?.map((q) => q.trim()).filter(Boolean) ?? [];
  const nameOrIndustryChanged =
    originChanged ||
    nextName.toLowerCase() !== prev.name.trim().toLowerCase() ||
    nextIndustry.toLowerCase() !== prev.industry.trim().toLowerCase();

  let nextQueries = prev.buyerQueries;
  if (crawledQueries.length > 0) {
    nextQueries = crawledQueries;
    populatedFields.push('Buyer Queries');
  } else if (nameOrIndustryChanged || prev.buyerQueries.length === 0) {
    nextQueries = buildDefaultBuyerQueries({ name: nextName, industry: nextIndustry }, competitorNames);
  }

  return {
    nextProfile: {
      name: nextName,
      type: nextType,
      website: crawledWebsite,
      description: nextDesc,
      founded: nextFounded,
      founders: nextFounders,
      employees: nextEmployees,
      industry: nextIndustry,
      hq: nextHq,
      buyerQueries: nextQueries,
    },
    populatedFields,
    missingFields,
  };
}
