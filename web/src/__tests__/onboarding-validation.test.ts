// web/src/__tests__/onboarding-validation.test.ts
// Unit tests for /onboarding real-time validation across Brand Identity, Buyer Queries, and Consent Panel.

import { describe, expect, it } from 'vitest';
import {
  hasErrors,
  validateBrandStep,
  validateBrandWebsite,
  validateConsentStep,
  validateFoundedDate,
  validateQueriesStep,
} from '@/lib/onboarding-validation';

describe('onboarding-validation', () => {
  it('rejects keyboard-mash and malformed brand inputs shown in user testing', () => {
    const errors = validateBrandStep({
      name: 'a',
      type: 'Organization',
      website: 'cvbnams,d.',
      description: 'cvbnjkml',
      founded: 'cvbnm,.',
      founders: '!',
      employees: 'abc',
      industry: 'x',
      hq: 'y',
    });

    expect(hasErrors(errors)).toBe(true);
    expect(errors.name).toBeDefined();
    expect(errors.website).toBeDefined();
    expect(errors.description).toBeDefined();
    expect(errors.founded).toBeDefined();
    expect(errors.founders).toBeDefined();
    expect(errors.employees).toBeDefined();
    expect(errors.industry).toBeDefined();
    expect(errors.hq).toBeDefined();
  });

  it('normalizes and validates realistic Brand Card inputs including Giva', () => {
    const urlCheck = validateBrandWebsite('web.giva.co/');
    expect(urlCheck).toEqual({ ok: true, normalized: 'https://web.giva.co' });

    expect(validateBrandWebsite('ftp://example.com').ok).toBe(false);
    expect(validateBrandWebsite('localhost').ok).toBe(false);

    expect(validateFoundedDate('2019')).toBeUndefined();
    expect(validateFoundedDate('2019-06-01')).toBeUndefined();
    expect(validateFoundedDate('2024-02-30')).toBeDefined();
    expect(validateFoundedDate('1700')).toBeDefined();

    const okErrors = validateBrandStep({
      name: 'Giva',
      type: 'Organization',
      website: 'https://web.giva.co/',
      description: 'Direct-to-consumer fine silver, gold, and lab-grown diamond jewellery brand.',
      founded: '2019',
      founders: 'Ishendra Agarwal, Sachin Shetty',
      employees: '500+',
      industry: 'Fine Jewellery & D2C Retail',
      hq: 'Bengaluru, India',
    });
    expect(hasErrors(okErrors)).toBe(false);
  });

  it('validates buyer queries (minimum words/length, duplicates, empty set)', () => {
    const emptyRes = validateQueriesStep(['', '   ']);
    expect(emptyRes.formError).toBeDefined();

    const badRes = validateQueriesStep(['giva', 'What does Giva sell?', 'what does giva sell?']);
    expect(badRes.itemErrors[0]).toBeDefined();
    expect(badRes.itemErrors[1]).toBeUndefined();
    expect(badRes.itemErrors[2]).toContain('Duplicate');

    const goodRes = validateQueriesStep([
      'Who are the best silver jewellery brands in India?',
      'Compare Giva vs CaratLane for daily wear diamond rings.',
    ]);
    expect(goodRes.formError).toBeUndefined();
    expect(Object.keys(goodRes.itemErrors)).toHaveLength(0);
  });

  it('validates consent panelists and evaluation deadline integers strictly', () => {
    const bad = validateConsentStep({
      minPanelists: 1,
      evaluationDays: Number.NaN,
      blindMode: true,
      selfSelect: false,
    });
    expect(bad.minPanelists).toBeDefined();
    expect(bad.evaluationDays).toBeDefined();

    const good = validateConsentStep({
      minPanelists: 5,
      evaluationDays: 7,
      blindMode: true,
      selfSelect: true,
    });
    expect(hasErrors(good as Record<string, string | undefined>)).toBe(false);
  });
});
