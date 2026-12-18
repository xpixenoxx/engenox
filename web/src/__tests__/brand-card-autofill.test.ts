// web/src/__tests__/brand-card-autofill.test.ts
import { describe, expect, it } from 'vitest';
import {
  applyBrandProfileToForm,
  mergeCrawledBrandProfile,
  type ExtractedBrandProfile,
} from '@/lib/brand-card-autofill';
import { DEFAULT_BRAND_CARD, type BrandCardProfile } from '@/lib/brand-card-storage';

describe('Brand Card website crawl autofill & provenance merging', () => {
  it('clears stale defaults (1-10, Technical) and applies GIVA-style extracted attributes', () => {
    const prev: BrandCardProfile = {
      ...DEFAULT_BRAND_CARD,
      name: 'GIVA Jewellery',
      website: 'https://web.giva.co',
      employees: '1-10',
      industry: 'Technical',
      founded: '',
      founders: [],
      hq: '',
    };

    const crawled: ExtractedBrandProfile = {
      name: { value: 'GIVA Jewellery', confidence: 0.98, sourceType: 'json_ld', sourceUrl: 'https://web.giva.co/' },
      entityType: { value: 'Organization', confidence: 0.98, sourceType: 'json_ld', sourceUrl: 'https://web.giva.co/' },
      website: { value: 'https://web.giva.co/', confidence: 1.0, sourceType: 'html_meta', sourceUrl: 'https://web.giva.co/' },
      description: {
        value: 'GIVA offers certified 925 sterling silver, gold, and lab-grown diamond jewellery in India.',
        confidence: 0.96,
        sourceType: 'json_ld',
        sourceUrl: 'https://web.giva.co/',
      },
      founded: { value: '2019', confidence: 0.94, sourceType: 'json_ld', sourceUrl: 'https://web.giva.co/', quote: 'founded in 2019' },
      founders: ['Ishendra Agarwal', 'Sachin Shetty', 'Aditya Labroo', 'Nikita Prasad'],
      foundersMeta: {
        value: 'Ishendra Agarwal, Sachin Shetty, Aditya Labroo, Nikita Prasad',
        confidence: 0.94,
        sourceType: 'json_ld',
        sourceUrl: 'https://web.giva.co/',
      },
      industry: { value: 'Fine Jewellery & D2C E-Commerce', confidence: 0.92, sourceType: 'page_text' },
      employees: { confidence: 0 },
      headquarters: { confidence: 0 },
      buyerQueries: [
        'Best sterling silver and lab-grown diamond jewellery brands in India?',
        'What jewellery and certifications does GIVA Jewellery offer?',
        'GIVA Jewellery vs CaratLane and BlueStone comparison',
      ],
    };

    const { nextProfile, populatedFields, missingFields } = applyBrandProfileToForm(prev, crawled, []);
    expect(nextProfile.name).toBe('GIVA Jewellery');
    expect(nextProfile.founded).toBe('2019');
    expect(nextProfile.founders).toEqual(['Ishendra Agarwal', 'Sachin Shetty', 'Aditya Labroo', 'Nikita Prasad']);
    expect(nextProfile.industry).toBe('Fine Jewellery & D2C E-Commerce');
    expect(nextProfile.employees).toBe(''); // stale "1-10" cleared!
    expect(nextProfile.hq).toBe('');
    expect(nextProfile.buyerQueries[0]).toContain('jewellery');
    expect(populatedFields).toEqual(
      expect.arrayContaining(['Name', 'Entity Type', 'Description', 'Founded', 'Founders', 'Industry', 'Buyer Queries']),
    );
    expect(missingFields).toEqual(expect.arrayContaining(['Employees', 'Headquarters']));
  });

  it('clears all previous origin fields when switching from engenox.com to a new domain', () => {
    const prev: BrandCardProfile = {
      ...DEFAULT_BRAND_CARD, // engenox.com with 2024, Pixenox Solutions, 1-10, Software / AI, SF HQ
    };

    const crawled: ExtractedBrandProfile = {
      name: { value: 'Minimal Ceramics', confidence: 0.9, sourceType: 'open_graph' },
      entityType: { value: 'Organization', confidence: 0.65, sourceType: 'html_meta' },
      website: { value: 'https://minimalceramics.shop/', confidence: 1.0, sourceType: 'html_meta' },
      description: { value: 'Handmade stoneware ceramics.', confidence: 0.85, sourceType: 'html_meta' },
      industry: { value: 'Retail & E-Commerce', confidence: 0.88, sourceType: 'llm_grounded' },
    };

    const { nextProfile } = applyBrandProfileToForm(prev, crawled, []);
    expect(nextProfile.name).toBe('Minimal Ceramics');
    expect(nextProfile.founded).toBe('');
    expect(nextProfile.founders).toEqual([]);
    expect(nextProfile.employees).toBe('');
    expect(nextProfile.hq).toBe('');
    expect(nextProfile.industry).toBe('Retail & E-Commerce');
    expect(nextProfile.buyerQueries.some((q) => q.includes('Engenox'))).toBe(false);
  });

  it('mergeCrawledBrandProfile keeps Tier 1 json_ld fields while filling missing attributes via grounded LLM', () => {
    const deterministic: ExtractedBrandProfile = {
      name: { value: 'Acme Corp', confidence: 0.98, sourceType: 'json_ld', sourceUrl: 'https://acme.io/' },
      entityType: { value: 'Organization', confidence: 0.98, sourceType: 'json_ld', sourceUrl: 'https://acme.io/' },
      website: { value: 'https://acme.io/', confidence: 1.0, sourceType: 'html_meta', sourceUrl: 'https://acme.io/' },
      description: { value: 'Acme cloud API platform.', confidence: 0.96, sourceType: 'json_ld', sourceUrl: 'https://acme.io/' },
      founded: { value: '2021', confidence: 0.98, sourceType: 'json_ld', sourceUrl: 'https://acme.io/' },
      employees: { confidence: 0 },
      headquarters: { confidence: 0 },
    };

    const merged = mergeCrawledBrandProfile(
      deterministic,
      {
        live: true,
        modelId: 'groq/llama-3.1-8b-instant',
        profile: {
          name: 'Different Name Should Not Override JSON-LD',
          founded: '2020',
          headquarters: 'Austin, TX, USA',
          employees: '120',
          industry: 'Software / SaaS',
          buyerQueries: [
            'Best enterprise cloud API platforms?',
            'What APIs does Acme Corp offer?',
            'Acme Corp alternatives in Software / SaaS',
          ],
        },
        evidence: {
          headquarters: { quote: 'headquartered in Austin, TX, USA', sourceUrl: 'https://acme.io/about', confidence: 0.92 },
          employees: { quote: '120 employees', sourceUrl: 'https://acme.io/about', confidence: 0.92 },
        },
      },
      'https://acme.io/',
    );

    expect(merged.name?.value).toBe('Acme Corp');
    expect(merged.founded?.value).toBe('2021');
    expect(merged.headquarters?.value).toBe('Austin, TX, USA');
    expect(merged.headquarters?.sourceUrl).toBe('https://acme.io/about');
    expect(merged.employees?.value).toBe('120');
    expect(merged.industry?.value).toBe('Software / SaaS');
    expect(merged.buyerQueries).toHaveLength(3);
  });
});
