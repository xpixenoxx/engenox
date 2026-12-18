// web/src/__tests__/conflict-reconciler.test.ts
// Unit tests verifying real-time reconciliation from live probe observations to canonical conflicts.

import { describe, expect, it } from 'vitest';
import type { BrandCardProfile } from '@/lib/brand-card-storage';
import { type LiveProbeObservation, reconcileProbesToConflicts } from '@/lib/conflict-reconciler';

const PIXENOX_BRAND: BrandCardProfile = {
  name: 'Pixenox',
  type: 'Organization',
  website: 'https://pixenox.com',
  description: 'Multi-agent AI systems and enterprise software engineering.',
  founded: '2024',
  founders: ['Pixenox Solutions'],
  employees: '11-50',
  industry: 'AI / Software',
  hq: 'Hyderabad, India',
  buyerQueries: ['Who are the best AI software companies?', 'What does Pixenox do?'],
};

describe('reconcileProbesToConflicts', () => {
  it('diagnoses AMBIGUOUS critical conflict on Gemini entity confusion (Pixenox vs Pixeon)', () => {
    const probes: LiveProbeObservation[] = [
      {
        id: 'prb-gemini-1',
        surface: 'GEMINI',
        mode: 'live_api',
        modelId: 'gemini-3.8-flash',
        query: 'What does Pixenox do and what are its core products and capabilities?',
        answerSnippet:
          'As of current information, there is no widely recognized major tech company named "Pixenox." However, it is likely that the name refers to one of the following, or might be a slight misspelling: 1. Pixeon (Healthcare Technology)',
        cited: false,
        brandDomainCited: false,
        citedSources: [],
        stance: 'NEUTRAL',
        confidence: 1,
        observedAt: '2026-12-13T06:30:00Z',
      },
    ];

    const res = reconcileProbesToConflicts(probes, PIXENOX_BRAND);
    expect(res.stats.analyzedProbes).toBe(1);
    expect(res.stats.totalConflicts).toBe(1);
    expect(res.stats.criticalCount).toBe(1);

    const conflict = res.conflicts[0]!;
    expect(conflict.conflictType).toBe('AMBIGUOUS');
    expect(conflict.severity).toBe('critical');
    expect(conflict.surface).toBe('gemini');
    expect(conflict.aiClaim.value).toContain('no widely recognized');
    expect(conflict.evidence.value).toContain('https://pixenox.com');
    expect(conflict.proposal?.value).toContain('Pixeon');
    expect(conflict.proposal?.value).toContain('Organization JSON-LD');
  });

  it('diagnoses MISSING critical conflict when crawler is blocked by robots.txt', () => {
    const res = reconcileProbesToConflicts(
      [
        {
          id: 'prb-chatgpt-blocked',
          surface: 'CHATGPT',
          mode: 'live_web_grounded',
          modelId: 'web-grounded:OAI-SearchBot',
          query: 'Overview of Pixenox',
          answerSnippet: '[Web-Grounded Audit · ChatGPT Search] OAI-SearchBot is BLOCKED by pixenox.com/robots.txt (Disallow: /).',
          cited: false,
          stance: 'OMITTED',
          observedAt: '2026-12-13T06:31:00Z',
        },
      ],
      PIXENOX_BRAND,
    );

    expect(res.conflicts).toHaveLength(1);
    expect(res.conflicts[0]!.conflictType).toBe('MISSING');
    expect(res.conflicts[0]!.severity).toBe('critical');
    expect(res.conflicts[0]!.proposal?.value).toContain('robots.txt');
  });

  it('diagnoses MISSING high conflict referencing missing topic terms', () => {
    const res = reconcileProbesToConflicts(
      [
        {
          id: 'prb-perp-hipaa',
          surface: 'PERPLEXITY',
          mode: 'live_web_grounded',
          query: 'Does Pixenox support HIPAA billing?',
          answerSnippet: 'PerplexityBot can crawl pixenox.com but no crawled page answers this query.',
          cited: false,
          stance: 'OMITTED',
          missingTopics: ['hipaa', 'billing'],
          observedAt: '2026-12-13T06:32:00Z',
        },
      ],
      PIXENOX_BRAND,
    );

    expect(res.conflicts).toHaveLength(1);
    expect(res.conflicts[0]!.conflictType).toBe('MISSING');
    expect(res.conflicts[0]!.severity).toBe('high');
    expect(res.conflicts[0]!.proposal?.value).toContain('hipaa, billing');
  });

  it('diagnoses WRONG critical conflict on factual founding-year contradiction', () => {
    const res = reconcileProbesToConflicts(
      [
        {
          id: 'prb-claude-wrong',
          surface: 'CLAUDE',
          mode: 'live_api',
          query: 'When was Pixenox founded?',
          answerSnippet: 'Pixenox was founded in 2019 in London.',
          cited: true,
          brandDomainCited: true,
          citedSources: ['https://pixenox.com/'],
          stance: 'NEUTRAL',
          observedAt: '2026-12-13T06:33:00Z',
        },
      ],
      PIXENOX_BRAND,
    );

    expect(res.conflicts).toHaveLength(1);
    expect(res.conflicts[0]!.conflictType).toBe('WRONG');
    expect(res.conflicts[0]!.severity).toBe('critical');
    expect(res.conflicts[0]!.candorDetail?.[0]).toContain('2019');
  });

  it('emits 0 conflicts and counts healthyProbes when a live AI probe cites the brand cleanly', () => {
    const res = reconcileProbesToConflicts(
      [
        {
          id: 'prb-ok-1',
          surface: 'CHATGPT',
          mode: 'live_api',
          query: 'What does Pixenox do?',
          answerSnippet: 'Pixenox builds multi-agent AI systems and enterprise intelligence platforms.',
          cited: true,
          brandDomainCited: true,
          citedSources: ['https://www.pixenox.com/'],
          stance: 'NEUTRAL',
          confidence: 0.94,
          observedAt: '2026-12-13T06:34:00Z',
        },
        {
          id: 'prb-crawl-ok-2',
          surface: 'PERPLEXITY',
          mode: 'live_web_grounded',
          query: 'What does Pixenox do?',
          answerSnippet: '[Web-Grounded Audit] Website is crawlable and covers overview.',
          cited: false,
          crawlReady: true,
          matchedUrls: ['https://www.pixenox.com/'],
          stance: 'NEUTRAL',
          confidence: 0.9,
          observedAt: '2026-12-13T06:34:01Z',
        },
      ],
      PIXENOX_BRAND,
    );

    expect(res.conflicts).toHaveLength(0);
    expect(res.stats.healthyProbes).toBe(2);
    expect(res.stats.analyzedProbes).toBe(2);
  });

  it('diagnoses AMBIGUOUS critical conflict on Giva multi-company disambiguation even when stance string is legacy', () => {
    const res = reconcileProbesToConflicts(
      [
        {
          id: 'prb-giva-multi',
          surface: 'GEMINI',
          mode: 'live_api',
          modelId: 'gemini-3.8-flash',
          query: 'What does Giva do and what are its core products and capabilities?',
          answerSnippet:
            'Because there are two well-known companies named Giva, here is an overview of both, starting with Giva, Inc. (Cloud SaaS / IT Service Management) founded in 1999.',
          cited: false,
          brandDomainCited: false,
          citedSources: [],
          stance: 'MISREPRESENTED',
          confidence: 0,
          observedAt: '2026-12-13T10:00:00Z',
        },
      ],
      {
        ...PIXENOX_BRAND,
        name: 'Giva',
        website: 'https://web.giva.co',
        industry: 'Jewellery',
        founded: '2019',
      },
    );

    expect(res.conflicts).toHaveLength(1);
    expect(res.conflicts[0]!.conflictType).toBe('AMBIGUOUS');
    expect(res.conflicts[0]!.severity).toBe('critical');
    expect(res.conflicts[0]!.surface).toBe('gemini');
  });
});
