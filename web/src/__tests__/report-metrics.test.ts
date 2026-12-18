// web/src/__tests__/report-metrics.test.ts
// Unit tests for brand-isolated live report analytics, exact Wilson 90% CIs,
// real-probe causal pipeline payload builder, and empirical coverage diagnostics.

import { describe, expect, it } from 'vitest';
import {
  buildLiveMeasurementPayload,
  computeCoverageSummary,
  computeLiveBrandReportMetrics,
  wilsonInterval,
} from '@/lib/report-metrics';

describe('report-metrics', () => {
  it('computes exact Wilson 90% confidence intervals and returns null for 0 trials', () => {
    expect(wilsonInterval(0, 0)).toBeNull();

    const zero = wilsonInterval(0, 10);
    expect(zero).not.toBeNull();
    expect(zero!.ratePct).toBe(0);
    expect(zero!.lowerPct).toBe(0);
    expect(zero!.upperPct).toBeGreaterThan(10);
    expect(zero!.upperPct).toBeLessThan(35);

    const half = wilsonInterval(5, 10);
    expect(half).not.toBeNull();
    expect(half!.ratePct).toBe(50);
    expect(half!.lowerPct).toBeLessThan(50);
    expect(half!.upperPct).toBeGreaterThan(50);

    const full = wilsonInterval(10, 10);
    expect(full).not.toBeNull();
    expect(full!.ratePct).toBe(100);
    expect(full!.lowerPct).toBeGreaterThan(65);
    expect(full!.upperPct).toBe(100);
  });

  it('isolates active brand, excludes competitor probes and crawl fallbacks, and computes surface parity', () => {
    const metrics = computeLiveBrandReportMetrics(
      [
        // Competitor probe (must be excluded)
        {
          id: 'p-comp',
          surface: 'CHATGPT',
          mode: 'live_api',
          brandName: 'CaratLane',
          brandWebsite: 'https://www.caratlane.com',
          cited: true,
          sampleCount: 3,
          mentionCount: 3,
          observedAt: '2026-12-18T10:05:00Z',
        },
        // Stale older cycle for active brand (excluded from headline, kept in trajectory)
        {
          id: 'p-old',
          cycleId: 'cycle-1',
          surface: 'CHATGPT',
          mode: 'live_api',
          brandName: 'Pixenox',
          brandWebsite: 'https://pixenox.com',
          cited: false,
          sampleCount: 2,
          mentionCount: 0,
          observedAt: '2026-12-17T10:00:00Z',
        },
        // Latest cycle live_api probes for active brand
        {
          id: 'p-new-1',
          cycleId: 'cycle-2',
          surface: 'CHATGPT',
          mode: 'live_api',
          brandName: 'Pixenox',
          brandWebsite: 'https://pixenox.com',
          cited: true,
          sampleCount: 2,
          mentionCount: 2,
          observedAt: '2026-12-18T10:00:00Z',
        },
        {
          id: 'p-new-2',
          cycleId: 'cycle-2',
          surface: 'GEMINI',
          mode: 'live_api',
          brandName: 'Pixenox',
          brandWebsite: 'https://pixenox.com',
          cited: false,
          sampleCount: 2,
          mentionCount: 0,
          observedAt: '2026-12-18T10:01:00Z',
        },
        // Latest cycle crawl fallback check (must NOT inflate/dilute live_api headline rate)
        {
          id: 'p-new-web',
          cycleId: 'cycle-2',
          surface: 'PERPLEXITY',
          mode: 'live_web_grounded',
          brandName: 'Pixenox',
          brandWebsite: 'https://pixenox.com',
          cited: false,
          sampleCount: 1,
          observedAt: '2026-12-18T10:02:00Z',
        },
      ],
      { name: 'Pixenox', website: 'https://pixenox.com' },
    );

    expect(metrics.headline.excludedCompetitorProbes).toBe(1);
    expect(metrics.headline.liveProbeCount).toBe(2);
    expect(metrics.headline.webCheckCount).toBe(1);
    expect(metrics.headline.totalSamples).toBe(4);
    expect(metrics.headline.mentionedSamples).toBe(2);
    expect(metrics.headline.mentionRatePct).toBe(50);
    expect(metrics.headline.ciLowerPct).not.toBeNull();
    expect(metrics.headline.ciUpperPct).not.toBeNull();
    expect(metrics.headline.ciLowerPct!).toBeLessThan(50);
    expect(metrics.headline.ciUpperPct!).toBeGreaterThan(50);

    expect(metrics.surfaceParity).toHaveLength(2);
    expect(metrics.surfaceParity[0]).toMatchObject({ surface: 'CHATGPT', score: 100, sampleCount: 2 });
    expect(metrics.surfaceParity[1]).toMatchObject({ surface: 'GEMINI', score: 0, sampleCount: 2 });

    expect(metrics.probeTrajectory).toHaveLength(2);
    expect(metrics.probeTrajectory[0]?.mentionRatePct).toBe(0);
    expect(metrics.probeTrajectory[1]?.mentionRatePct).toBe(50);
    expect(metrics.provenanceProbes).toHaveLength(3);
  });

  it('refuses to fabricate causal payload when zero live brand observations exist and builds real series when present', () => {
    const emptyRes = buildLiveMeasurementPayload({
      brandCard: { name: 'Pixenox', website: 'https://pixenox.com' },
      probes: [
        {
          id: 'web-only',
          mode: 'live_web_grounded',
          brandName: 'Pixenox',
          brandWebsite: 'https://pixenox.com',
          observedAt: '2026-12-18T10:00:00Z',
        },
      ],
    });
    expect(emptyRes.ok).toBe(false);

    const built = buildLiveMeasurementPayload({
      brandCard: { name: 'Pixenox', website: 'https://pixenox.com' },
      probes: [
        {
          id: 'b1',
          surface: 'CHATGPT',
          mode: 'live_api',
          brandName: 'Pixenox',
          brandWebsite: 'https://pixenox.com',
          sampleCount: 2,
          mentionCount: 0,
          latencyMs: 420,
          observedAt: '2026-12-16T10:00:00Z',
        },
        {
          id: 'b2',
          surface: 'GEMINI',
          mode: 'live_api',
          brandName: 'Pixenox',
          brandWebsite: 'https://pixenox.com',
          sampleCount: 2,
          mentionCount: 1,
          latencyMs: 510,
          observedAt: '2026-12-17T10:00:00Z',
        },
        {
          id: 'b3',
          surface: 'CHATGPT',
          mode: 'live_api',
          brandName: 'Pixenox',
          brandWebsite: 'https://pixenox.com',
          sampleCount: 2,
          mentionCount: 2,
          latencyMs: 480,
          observedAt: '2026-12-18T10:00:00Z',
        },
        {
          id: 'c1',
          surface: 'CHATGPT',
          mode: 'live_api',
          brandName: 'CaratLane',
          brandWebsite: 'https://caratlane.com',
          sampleCount: 2,
          mentionCount: 1,
          observedAt: '2026-12-16T10:00:00Z',
        },
        {
          id: 'c2',
          surface: 'CHATGPT',
          mode: 'live_api',
          brandName: 'CaratLane',
          brandWebsite: 'https://caratlane.com',
          sampleCount: 2,
          mentionCount: 1,
          observedAt: '2026-12-18T10:00:00Z',
        },
      ],
      competitorState: {
        competitors: [{ id: 'comp-1', name: 'CaratLane', website: 'https://caratlane.com' }],
      },
      latestInterventionId: 'prop-real-1',
    });

    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.summary.brandName).toBe('Pixenox');
      expect(built.summary.treatedCount).toBe(3);
      expect(built.summary.donorCount).toBe(1);
      expect(built.summary.interventionId).toBe('prop-real-1');
      expect(built.payload.is_drill).toBe(false);
      expect(built.payload.dml_outcome).toEqual([0, 0.5, 1]);
    }
  });

  it('computes honest historical coverage counts across non-drill signed corpus rows', () => {
    const emptyCov = computeCoverageSummary([], []);
    expect(emptyCov.contained).toBe(0);
    expect(emptyCov.total).toBe(0);
    expect(emptyCov.label).toContain('0 of 0');

    const cov = computeCoverageSummary(
      [],
      [
        { lift: 0.12, lift_ci_lower: 0.04, lift_ci_upper: 0.2 },
        { lift: 0.25, lift_ci_lower: 0.01, lift_ci_upper: 0.15 },
        {
          lift: 0.5,
          lift_ci_lower: 0.4,
          lift_ci_upper: 0.6,
          integrity_tags: { is_drill: true },
        },
      ],
    );
    expect(cov.contained).toBe(1);
    expect(cov.total).toBe(2);
    expect(cov.label).toContain('1 of 2');
  });
});
