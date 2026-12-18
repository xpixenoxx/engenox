// web/src/__tests__/competitor-benchmark.test.ts
// Unit tests for deterministic Competitor vs. Brand Card benchmarking and CSV export.

import { describe, expect, it } from 'vitest';
import {
  analyzeHeadToHeadProbes,
  buildCompetitorsCsv,
  computeMentionRateCi,
  normalizeWebsiteUrl,
  summarizeCrawlReport,
  summarizeEntityBenchmark,
} from '@/lib/competitor-benchmark';

describe('competitor-benchmark', () => {
  it('normalizes website URLs safely and rejects invalid inputs', () => {
    expect(normalizeWebsiteUrl('caratlane.com/')).toBe('https://caratlane.com');
    expect(normalizeWebsiteUrl('https://web.giva.co/')).toBe('https://web.giva.co');
    expect(normalizeWebsiteUrl('')).toBe('');
    expect(normalizeWebsiteUrl('not a url with spaces')).toBe('');
  });

  it('computes deterministic multi-surface scores and detects Schema/llms.txt advantages over Brand Card', () => {
    const brandCrawl = summarizeCrawlReport({
      pagesCrawled: 2,
      score: { overall: 70, crawlability: 80, structuredData: 50, metadata: 80, technicalHealth: 70 },
      llmsTxt: { found: false },
      pages: [{ jsonLdTypes: ['Organization'] }],
      robots: { botAccess: [{ bot: 'OAI-SearchBot', allowed: true }] },
      findings: [],
    });

    const compProbes = [
      {
        surface: 'CHATGPT',
        cited: true,
        stance: 'NEUTRAL',
        mode: 'live_web_grounded',
        confidence: 0.9,
        assertionsFound: 2,
        answerSnippet: 'CaratLane offers diamond and gold jewellery.',
        citedSources: ['https://www.caratlane.com/'],
        observedAt: '2026-12-13T10:00:00Z',
      },
      {
        surface: 'GEMINI',
        cited: false,
        stance: 'MISREPRESENTED',
        mode: 'live_api',
        confidence: 0,
        assertionsFound: 0,
        answerSnippet: 'Homonym ambiguity observed.',
        citedSources: [],
        observedAt: '2026-12-13T10:00:01Z',
      },
    ];

    const compCrawl = {
      pagesCrawled: 4,
      score: { overall: 90, crawlability: 95, structuredData: 90, metadata: 85, technicalHealth: 90 },
      llmsTxt: { found: true, soft404: false },
      pages: [{ jsonLdTypes: ['Organization', 'Product'] }],
      robots: {
        botAccess: [
          { bot: 'OAI-SearchBot', allowed: true },
          { bot: 'PerplexityBot', allowed: false },
        ],
      },
      findings: [{ severity: 'high', code: 'BOT_BLOCKED' }],
    };

    const rec = summarizeEntityBenchmark(
      {
        id: 'comp-1',
        name: 'CaratLane',
        website: 'https://www.caratlane.com',
        industry: 'Jewellery',
      },
      compProbes,
      compCrawl,
      brandCrawl,
    );

    expect(rec.status).toBe('tracking');
    expect(rec.liveAiCitedCount).toBe(0);
    expect(rec.liveAiSurfacesProbed).toBe(1);
    expect(rec.crawlFallbackSurfacesProbed).toBe(1);
    expect(rec.crawlReadySurfaceCount).toBe(1);
    expect(rec.citedSurfaceCount).toBe(0);
    expect(rec.totalSurfacesProbed).toBe(1);
    // citationRate = 0/1 live AI (web-grounded fallback excluded) -> 0*60 + (90/100)*40 = 36
    expect(rec.visibilityScore).toBe(36);
    expect(rec.avgConfidence).toBe(0);
    // 1 uncited/misrepresented live surface (GEMINI) + 1 critical/high crawl finding = 2
    expect(rec.conflictCount).toBe(2);
    expect(rec.schemaAdvantagesOverBrand).toEqual(['Product schema', '/llms.txt']);
    expect(rec.crawl?.allowedBots).toEqual(['OAI-SearchBot']);
    expect(rec.crawl?.blockedBots).toEqual(['PerplexityBot']);
  });

  it('handles empty probes and null crawl without NaN and marks status pending', () => {
    const rec = summarizeEntityBenchmark(
      {
        id: 'comp-empty',
        name: 'Pending Co',
        website: 'https://pending.example',
        industry: '',
      },
      [],
      null,
    );

    expect(rec.status).toBe('pending');
    expect(rec.visibilityScore).toBe(0);
    expect(rec.avgConfidence).toBe(0);
    expect(rec.assertionCount).toBe(0);
    expect(rec.conflictCount).toBe(0);
    expect(rec.industry).toBe('General');
  });

  it('exports RFC 4180 CSV with brand baseline and competitor rows', () => {
    const brandRec = summarizeEntityBenchmark(
      { id: '__brand__', name: 'Pixenox, Inc.', website: 'https://pixenox.com', industry: 'AI' },
      [{ surface: 'CHATGPT', mode: 'live_api', cited: true, stance: 'NEUTRAL', confidence: 0.9 }],
      null,
    );
    const compRec = summarizeEntityBenchmark(
      { id: 'c1', name: 'Rival "One"', website: 'https://rival.com', industry: 'AI' },
      [{ surface: 'CHATGPT', mode: 'live_api', cited: false, stance: 'OMITTED', confidence: 0.2 }],
      null,
    );

    const csv = buildCompetitorsCsv(brandRec, [compRec]);
    const lines = csv.split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('Role,Name,Website,Industry,Status,VisibilityScore');
    expect(lines[0]).toContain('MentionRatePct,MentionCI90');
    expect(lines[1]).toContain('YourBrand,"Pixenox, Inc.",https://pixenox.com');
    expect(lines[2]).toContain('Competitor,"Rival ""One""",https://rival.com');
  });

  it('computes non-zero-width 90% Wilson CIs across edge counts', () => {
    const empty = computeMentionRateCi(0, 0);
    expect(empty.ciLowerPct).toBeLessThan(empty.ciUpperPct);

    const zero = computeMentionRateCi(0, 5);
    expect(zero.ratePct).toBe(0);
    expect(zero.ciLowerPct).toBe(0);
    expect(zero.ciUpperPct).toBeGreaterThan(0);

    const full = computeMentionRateCi(5, 5);
    expect(full.ratePct).toBe(100);
    expect(full.ciLowerPct).toBeLessThan(100);
    expect(full.ciUpperPct).toBe(100);

    const large = computeMentionRateCi(1000, 1000);
    expect(large.ciLowerPct).toBeLessThan(large.ciUpperPct);
  });

  it('analyzes head-to-head shared buyer-query probes, ranking mentions and flagging Competitor Distortion', () => {
    const report = analyzeHeadToHeadProbes(
      'Who are the best Fine Jewellery brands in India?',
      [
        {
          surface: 'CHATGPT',
          mode: 'live_api',
          latencyMs: 320,
          answerSnippet:
            'Top picks include CaratLane and BlueStone for everyday diamond jewellery.',
          citedSources: ['https://www.caratlane.com/jewellery'],
          observedAt: '2026-12-14T10:00:00Z',
        },
        {
          surface: 'GEMINI',
          mode: 'live_api',
          latencyMs: 410,
          answerSnippet:
            'Giva leads affordable sterling silver, alongside CaratLane and BlueStone.',
          citedSources: ['https://web.giva.co/silver'],
          observedAt: '2026-12-14T10:00:02Z',
        },
      ],
      { name: 'Giva', website: 'https://web.giva.co/' },
      [
        { id: 'comp-carat', name: 'CaratLane', website: 'https://www.caratlane.com' },
        { id: 'comp-blue', name: 'BlueStone', website: 'https://www.bluestone.com' },
      ],
    );

    expect(report.totalSurfaces).toBe(2);
    expect(report.liveAiSurfaces).toBe(2);
    expect(report.distortionCount).toBe(1);

    const chatgpt = report.surfaces.find((s) => s.surface === 'CHATGPT')!;
    expect(chatgpt.brandMentioned).toBe(false);
    expect(chatgpt.competitorDistortion).toBe(true);
    expect(chatgpt.mentionedOrder.map((m) => `${m.rank}:${m.name}`)).toEqual([
      '1:CaratLane',
      '2:BlueStone',
    ]);
    expect(chatgpt.mentionedOrder[0]!.domainCited).toBe(true);

    const gemini = report.surfaces.find((s) => s.surface === 'GEMINI')!;
    expect(gemini.brandMentioned).toBe(true);
    expect(gemini.competitorDistortion).toBe(false);
    expect(gemini.mentionedOrder[0]!.name).toBe('Giva');

    const givaScore = report.entities.find((e) => e.isBrand)!;
    expect(givaScore.mentionedSurfaces).toBe(1);
    expect(givaScore.domainCitedSurfaces).toBe(1);
    expect(givaScore.mentionRatePct).toBe(50);
    expect(givaScore.ciLowerPct).toBeLessThan(givaScore.ciUpperPct);
    expect(givaScore.avgRank).toBe(1);

    const caratScore = report.entities.find((e) => e.name === 'CaratLane')!;
    expect(caratScore.mentionedSurfaces).toBe(2);
    expect(caratScore.mentionRatePct).toBe(100);
    expect(caratScore.avgRank).toBe(1.5);
  });

  it('prevents web-grounded fallback probes from inflating AI citation & head-to-head denominators', () => {
    const rec = summarizeEntityBenchmark(
      { id: '__brand__', name: 'Giva', website: 'https://web.giva.co', industry: 'Jewellery' },
      [
        { surface: 'GEMINI', mode: 'live_api', cited: false, stance: 'OMITTED', confidence: 0.2, observedAt: '2026-12-15T10:00:00Z' },
        { surface: 'CHATGPT', mode: 'live_web_grounded', cited: true, crawlReady: true, stance: 'NEUTRAL', confidence: 0.9, matchedUrls: ['https://web.giva.co/'], observedAt: '2026-12-15T10:00:00Z' },
        { surface: 'PERPLEXITY', mode: 'live_web_grounded', cited: true, crawlReady: true, stance: 'NEUTRAL', confidence: 0.9, matchedUrls: ['https://web.giva.co/'], observedAt: '2026-12-15T10:00:00Z' },
        { surface: 'CLAUDE', mode: 'live_web_grounded', cited: true, crawlReady: true, stance: 'NEUTRAL', confidence: 0.9, matchedUrls: ['https://web.giva.co/'], observedAt: '2026-12-15T10:00:00Z' },
        { surface: 'GROK', mode: 'live_web_grounded', cited: true, crawlReady: true, stance: 'NEUTRAL', confidence: 0.9, matchedUrls: ['https://web.giva.co/'], observedAt: '2026-12-15T10:00:00Z' },
      ],
      null,
    );

    expect(rec.citedSurfaceCount).toBe(0);
    expect(rec.totalSurfacesProbed).toBe(1);
    expect(rec.mentionRatePct).toBe(0);
    expect(rec.crawlFallbackSurfacesProbed).toBe(4);
    expect(rec.crawlReadySurfaceCount).toBe(4);
    expect(rec.surfaces.CHATGPT?.cited).toBe(false);
    expect(rec.surfaces.CHATGPT?.crawlReady).toBe(true);

    const h2h = analyzeHeadToHeadProbes(
      'Best silver jewellery brands in India?',
      [
        { surface: 'GEMINI', mode: 'live_api', answerSnippet: 'CaratLane and BlueStone lead the market.', citedSources: ['https://caratlane.com'] },
        { surface: 'CHATGPT', mode: 'live_web_grounded', answerSnippet: 'Giva (https://web.giva.co) crawl check passed.', citedSources: ['https://web.giva.co/'] },
        { surface: 'PERPLEXITY', mode: 'live_web_grounded', answerSnippet: 'Giva (https://web.giva.co) crawl check passed.', citedSources: ['https://web.giva.co/'] },
        { surface: 'CLAUDE', mode: 'live_web_grounded', answerSnippet: 'Giva (https://web.giva.co) crawl check passed.', citedSources: ['https://web.giva.co/'] },
        { surface: 'GROK', mode: 'live_web_grounded', answerSnippet: 'Giva (https://web.giva.co) crawl check passed.', citedSources: ['https://web.giva.co/'] },
      ],
      { name: 'Giva', website: 'https://web.giva.co' },
      [{ id: 'comp-carat', name: 'CaratLane', website: 'https://caratlane.com' }],
    );

    expect(h2h.evaluatedAiSurfaces).toBe(1);
    expect(h2h.excludedFallbackSurfaces).toBe(4);
    expect(h2h.totalSurfaces).toBe(1);
    const givaH2H = h2h.entities.find((e) => e.isBrand)!;
    expect(givaH2H.mentionedSurfaces).toBe(0);
    expect(givaH2H.totalSurfaces).toBe(1);
    expect(givaH2H.mentionRatePct).toBe(0);
    const fallbackChatGpt = h2h.surfaces.find((s) => s.surface === 'CHATGPT')!;
    expect(fallbackChatGpt.excludedFromAiMetrics).toBe(true);
    expect(fallbackChatGpt.brandMentioned).toBe(false);
  });
});
