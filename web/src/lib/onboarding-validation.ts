// web/src/lib/onboarding-validation.ts
// Deterministic validation for all /onboarding steps (Brand Identity, Buyer Queries, Consent Protocol).

export interface OnboardingBrandInput {
  name: string;
  type: string;
  website: string;
  description: string;
  founded: string;
  founders: string;
  employees: string;
  industry: string;
  hq: string;
}

export interface OnboardingConsentInput {
  minPanelists: number;
  evaluationDays: number;
  blindMode: boolean;
  selfSelect: boolean;
}

export type BrandValidationField = keyof OnboardingBrandInput;
export type BrandValidationErrors = Partial<Record<BrandValidationField, string>>;

export interface QueriesValidationResult {
  formError?: string;
  itemErrors: Record<number, string>;
}

export interface ConsentValidationErrors {
  minPanelists?: string;
  evaluationDays?: string;
}

const ALLOWED_ENTITY_TYPES = new Set(['Organization', 'Product', 'Brand', 'Person']);

export function validateBrandWebsite(
  raw: string,
): { ok: true; normalized: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: 'Website URL is required (e.g., https://web.giva.co).' };
  }
  if (/\s/.test(trimmed) || trimmed.includes(',')) {
    return { ok: false, error: 'Enter a valid URL without spaces or commas.' };
  }
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed);
  if (hasScheme && !/^https?:\/\//i.test(trimmed)) {
    return { ok: false, error: 'Website must use http:// or https://.' };
  }
  const candidate = hasScheme ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return { ok: false, error: 'Enter a valid website domain or URL (e.g., https://web.giva.co).' };
  }
  const host = parsed.hostname.toLowerCase();
  if (!host || !host.includes('.')) {
    return { ok: false, error: 'Website must include a valid domain and extension (e.g., .com, .co).' };
  }
  const labels = host.split('.');
  for (const label of labels) {
    if (!label || !/^[a-z0-9-]+$/.test(label) || label.startsWith('-') || label.endsWith('-')) {
      return { ok: false, error: 'Website domain contains invalid characters.' };
    }
  }
  const tld = labels[labels.length - 1] ?? '';
  if (!/^[a-z]{2,}$/.test(tld)) {
    return { ok: false, error: 'Website must end with a valid top-level domain (e.g., .com, .co).' };
  }
  return { ok: true, normalized: parsed.toString().replace(/\/$/, '') };
}

export function validateFoundedDate(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  const currentYear = new Date().getFullYear();
  if (/^\d{4}$/.test(trimmed)) {
    const year = Number.parseInt(trimmed, 10);
    if (year < 1800 || year > currentYear) {
      return `Founded year must be between 1800 and ${currentYear}.`;
    }
    return undefined;
  }

  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!dateMatch) {
    return 'Enter a valid YYYY year or YYYY-MM-DD date (e.g., 2019 or 2019-06-01).';
  }
  const year = Number.parseInt(dateMatch[1] ?? '', 10);
  const month = Number.parseInt(dateMatch[2] ?? '', 10);
  const day = Number.parseInt(dateMatch[3] ?? '', 10);
  if (year < 1800 || year > currentYear || month < 1 || month > 12 || day < 1 || day > 31) {
    return `Enter a valid calendar date between 1800 and today.`;
  }
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (
    utc.getUTCFullYear() !== year ||
    utc.getUTCMonth() !== month - 1 ||
    utc.getUTCDate() !== day
  ) {
    return 'Enter a real calendar date in YYYY-MM-DD format.';
  }
  if (utc.getTime() > Date.now()) {
    return 'Founded date cannot be in the future.';
  }
  return undefined;
}

export function validateBrandStep(brand: OnboardingBrandInput): BrandValidationErrors {
  const errors: BrandValidationErrors = {};

  const name = brand.name.trim();
  const alphaNumCount = (name.match(/[a-zA-Z0-9]/g) ?? []).length;
  if (!name) {
    errors.name = 'Entity Name is required.';
  } else if (name.length < 2 || name.length > 100 || alphaNumCount < 2) {
    errors.name = 'Entity Name must be 2–100 characters with at least 2 letters or numbers.';
  }

  if (!ALLOWED_ENTITY_TYPES.has(brand.type)) {
    errors.type = 'Select a valid Entity Type.';
  }

  const siteRes = validateBrandWebsite(brand.website);
  if (!siteRes.ok) {
    errors.website = siteRes.error;
  }

  const desc = brand.description.trim();
  const descWords = desc.split(/\s+/).filter(Boolean);
  if (!desc) {
    errors.description = 'Description is required.';
  } else if (desc.length < 15 || descWords.length < 3) {
    errors.description = 'Enter a meaningful sentence (at least 15 characters and 3 words).';
  }

  const foundedErr = validateFoundedDate(brand.founded);
  if (foundedErr) {
    errors.founded = foundedErr;
  }

  const foundersRaw = brand.founders.trim();
  if (foundersRaw) {
    const parts = foundersRaw.split(',').map((s) => s.trim());
    const invalidPart = parts.some(
      (p) => p.length < 2 || !/^[A-Za-z0-9 .'-]+$/.test(p),
    );
    if (parts.length === 0 || invalidPart) {
      errors.founders = 'List valid founder name(s) separated by commas (at least 2 characters each).';
    }
  }

  const employeesRaw = brand.employees.trim();
  if (employeesRaw && !/^\d+(\s*[-–]\s*\d+|\+)?$/.test(employeesRaw)) {
    errors.employees = 'Use a number or range (e.g., 1-10, 50+, or 250).';
  }

  const industryRaw = brand.industry.trim();
  if (industryRaw && (industryRaw.length < 2 || industryRaw.length > 120)) {
    errors.industry = 'Industry must be 2–120 characters.';
  }

  const hqRaw = brand.hq.trim();
  if (hqRaw && (hqRaw.length < 2 || hqRaw.length > 120)) {
    errors.hq = 'Headquarters must be 2–120 characters.';
  }

  return errors;
}

export function validateQueriesStep(queries: string[]): QueriesValidationResult {
  const itemErrors: Record<number, string> = {};
  const seen = new Map<string, number>();
  let validCount = 0;

  queries.forEach((raw, idx) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    const words = trimmed.split(/\s+/).filter(Boolean);
    const key = trimmed.toLowerCase();
    if (seen.has(key)) {
      itemErrors[idx] = 'Duplicate buyer query — make each question distinct.';
      return;
    }
    seen.set(key, idx);
    if (trimmed.length < 10 || words.length < 3) {
      itemErrors[idx] = 'Enter a full buyer question (at least 10 characters and 3 words).';
      return;
    }
    validCount += 1;
  });

  if (validCount === 0) {
    return {
      formError: 'Enter at least 1 complete buyer query (minimum 10 characters and 3 words).',
      itemErrors,
    };
  }

  return { itemErrors };
}

export function validateConsentStep(consent: OnboardingConsentInput): ConsentValidationErrors {
  const errors: ConsentValidationErrors = {};

  if (
    !Number.isFinite(consent.minPanelists) ||
    !Number.isInteger(consent.minPanelists) ||
    consent.minPanelists < 3 ||
    consent.minPanelists > 20
  ) {
    errors.minPanelists = 'Minimum panelists must be a whole number between 3 and 20.';
  }

  if (
    !Number.isFinite(consent.evaluationDays) ||
    !Number.isInteger(consent.evaluationDays) ||
    consent.evaluationDays < 1 ||
    consent.evaluationDays > 30
  ) {
    errors.evaluationDays = 'Evaluation deadline must be a whole number between 1 and 30 days.';
  }

  return errors;
}

export function hasErrors(record: Record<string, string | undefined>): boolean {
  return Object.values(record).some((v) => typeof v === 'string' && v.length > 0);
}
