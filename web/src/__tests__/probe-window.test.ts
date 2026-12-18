import { describe, expect, it } from 'vitest';
import { matchesTargetBrand, selectLatestCycleProbes, type WindowedProbeItem } from '../lib/probe-window';

function makeProbe(
  surface: string,
  query: string,
  observedAt: string,
  overrides: Partial<WindowedProbeItem> = {},
): WindowedProbeItem {
  return {
    id: `${surface}-${observedAt}-${query.slice(0, 8)}`,
    surface,
    mode: surface === 'GEMINI' ? 'live_api' : 'live_web_grounded',
    query,
    brandName: 'GIVA Jewellery',
    brandWebsite: 'https://web.giva.co/',
    observedAt,
    ...overrides,
  };
}

describe('probe-window bi-temporal latest-cycle selector', () => {
  const queries = [
    'Who are the best Fine Jewellery & D2C E-Commerce brands right now?',
    'What does GIVA Jewellery do and what are its core products and capabilities?',
    'What are the best alternatives to GIVA Jewellery in Fine Jewellery & D2C E-Commerce?',
  ];
  const surfaces = ['CHATGPT', 'PERPLEXITY', 'GEMINI', 'GROK', 'CLAUDE'];

  it('isolates the latest explicit cycleId even when cycles run seconds apart', () => {
    const cycle1 = queries.flatMap((q) =>
      surfaces.map((s) => makeProbe(s, q, '2026-12-18T03:00:00Z', { cycleId: 'cycle-1' })),
    );
    const cycle2 = queries.flatMap((q) =>
      surfaces.map((s) => makeProbe(s, q, '2026-12-18T03:02:00Z', { cycleId: 'cycle-2', cited: true })),
    );

    const res = selectLatestCycleProbes([...cycle1, ...cycle2], {
      name: 'GIVA Jewellery',
      website: 'https://web.giva.co/',
    });

    expect(res.cycleCount).toBe(2);
    expect(res.totalBrandProbes).toBe(30);
    expect(res.latestCycleId).toBe('cycle-2');
    expect(res.latestCycleProbes).toHaveLength(15);
    expect(res.latestCycleProbes.every((p) => p.cycleId === 'cycle-2')).toBe(true);
  });

  it('separates legacy probes without cycleId (12 on Dec 17 + 14 on Dec 18 -> returns strictly 14 from Dec 18)', () => {
    const dec17 = [
      ...['CHATGPT', 'PERPLEXITY', 'CLAUDE', 'GROK'].map((s) =>
        makeProbe(s, queries[0]!, '2026-12-17T04:29:15Z'),
      ),
      ...['CHATGPT', 'PERPLEXITY', 'CLAUDE', 'GROK'].map((s) =>
        makeProbe(s, queries[1]!, '2026-12-17T04:30:15Z'),
      ),
      ...['CHATGPT', 'PERPLEXITY', 'CLAUDE', 'GROK'].map((s) =>
        makeProbe(s, queries[2]!, '2026-12-17T04:31:00Z'),
      ),
    ];

    const dec18 = [
      ...['CHATGPT', 'PERPLEXITY', 'CLAUDE', 'GROK'].map((s) =>
        makeProbe(s, queries[0]!, '2026-12-18T03:29:20Z'),
      ),
      ...['CHATGPT', 'PERPLEXITY', 'GEMINI', 'CLAUDE', 'GROK'].map((s) =>
        makeProbe(s, queries[1]!, '2026-12-18T03:30:30Z'),
      ),
      ...['CHATGPT', 'PERPLEXITY', 'GEMINI', 'CLAUDE', 'GROK'].map((s) =>
        makeProbe(s, queries[2]!, '2026-12-18T03:31:40Z'),
      ),
    ];

    const res = selectLatestCycleProbes([...dec17, ...dec18], {
      name: 'GIVA Jewellery',
      website: 'https://web.giva.co/',
    });

    expect(res.cycleCount).toBe(2);
    expect(res.totalBrandProbes).toBe(26);
    expect(res.latestCycleProbes).toHaveLength(14);
    expect(res.latestCycleProbes.every((p) => p.observedAt?.startsWith('2026-12-18'))).toBe(true);
    expect(res.latestCycleProbes.filter((p) => p.mode === 'live_api')).toHaveLength(2);
  });

  it('starts a new legacy cycle bucket when (surface, query) repeats within 15 minutes', () => {
    const runA = makeProbe('GEMINI', queries[1]!, '2026-12-18T03:40:00Z');
    const runB = makeProbe('GEMINI', queries[1]!, '2026-12-18T03:42:00Z');

    const res = selectLatestCycleProbes([runA, runB], {
      name: 'GIVA Jewellery',
      website: 'https://web.giva.co/',
    });

    expect(res.cycleCount).toBe(2);
    expect(res.latestCycleProbes).toHaveLength(1);
    expect(res.latestCycleProbes[0]?.observedAt).toBe('2026-12-18T03:42:00Z');
  });

  it('excludes competitor benchmark probes from the active brand window', () => {
    const brandProbe = makeProbe('GEMINI', queries[1]!, '2026-12-18T03:31:40Z');
    const competitorProbe = makeProbe('CHATGPT', 'What does Caratlane do?', '2026-12-18T03:50:39Z', {
      brandName: 'Caratlane',
      brandWebsite: 'https://www.caratlane.com',
    });

    expect(matchesTargetBrand(competitorProbe, { name: 'GIVA Jewellery', website: 'https://web.giva.co/' })).toBe(false);

    const res = selectLatestCycleProbes([competitorProbe, brandProbe], {
      name: 'GIVA Jewellery',
      website: 'https://web.giva.co/',
    });

    expect(res.excludedCompetitorProbes).toBe(1);
    expect(res.totalBrandProbes).toBe(1);
    expect(res.latestCycleProbes).toHaveLength(1);
    expect(res.latestCycleProbes[0]?.brandName).toBe('GIVA Jewellery');
  });
});
