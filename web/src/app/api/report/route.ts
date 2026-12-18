// web/src/app/api/report/route.ts
// Authenticated BFF proxy to MeasurementService (/v1/measurements/*, /v1/corpus/*).

import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { type BrandCardProfile } from '@/lib/brand-card-storage';
import { ACTION_URL, MEASUREMENT_URL, PERCEPTION_URL } from '@/lib/connect/connect-client';
import {
  type CompetitorStateLike,
  type ReportProbeObservation,
  buildLiveMeasurementPayload,
} from '@/lib/report-metrics';

interface RawMeasurementOutcome {
  outcome_id?: string;
  outcomeId?: string;
  intervention_id?: string;
  interventionId?: string;
  point_estimate?: number;
  pointEstimate?: number;
  ci_low?: number;
  ciLow?: number;
  ci_high?: number;
  ciHigh?: number;
  sample_count?: number;
  sampleCount?: number;
  foreign_change_status?: number;
  foreignChangeStatus?: number;
  integrity_tags?: Record<string, unknown>;
  conformal_coverage?: Record<string, unknown> | null;
}

function formatShortDate(iso: unknown, fallbackIdx: number): string {
  if (typeof iso === 'string' && iso.length > 0) {
    const d = new Date(iso);
    if (!Number.isNaN(d.getTime())) {
      return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    }
  }
  return `Cycle ${fallbackIdx + 1}`;
}

function buildScenarioPipelinePayload(options: {
  interventionId: string;
  scenario: 'clean' | 'foreign_shock';
  identificationStrategy: string;
  surface: string;
}) {
  const preDates = Array.from({ length: 10 }, (_, i) =>
    `2026-03-${String(i + 1).padStart(2, '0')}T00:00:00Z`,
  );
  const postDates = Array.from({ length: 10 }, (_, i) =>
    `2026-03-${String(i + 11).padStart(2, '0')}T00:00:00Z`,
  );

  const isShock = options.scenario === 'foreign_shock';
  const treatedPre = preDates.map((ts, i) => ({ timestamp: ts, value: 0.42 + 0.01 * i }));
  const treatedPost = postDates.map((ts, i) => ({
    timestamp: ts,
    value: (isShock ? 0.85 : 0.68) + 0.01 * i,
  }));

  const donorAPre = preDates.map((ts, i) => ({ timestamp: ts, value: 0.41 + 0.01 * i }));
  const donorAPost = postDates.map((ts, i) => ({ timestamp: ts, value: 0.51 + 0.005 * i }));
  const donorBPre = preDates.map((ts, i) => ({ timestamp: ts, value: 0.43 + 0.01 * i }));
  const donorBPost = postDates.map((ts, i) => ({ timestamp: ts, value: 0.52 + 0.005 * i }));

  const foreignChangeSeries = Array.from({ length: 20 }, (_, i) => {
    const ts = `2026-03-${String(i + 1).padStart(2, '0')}T00:00:00Z`;
    const value =
      isShock && i >= 15
        ? 450 + (i - 15) * 90
        : i === 0
          ? 100
          : 100 + (i % 2 === 1 ? 0.2 : -0.2);
    return { timestamp: ts, value };
  });

  return {
    intervention_id: options.interventionId,
    treated_pre_series: treatedPre,
    control_pre_panel: { donor_a: donorAPre, donor_b: donorBPre },
    treated_post_series: treatedPost,
    control_post_panel: { donor_a: donorAPost, donor_b: donorBPost },
    treatment_start_index: 10,
    dml_outcome: [0.42, 0.43, 0.44, 0.41, 0.45, 0.66, 0.68, 0.7, 0.72, 0.74, 0.43, 0.44],
    dml_treatment: [0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 0, 0],
    dml_covariates: Array.from({ length: 12 }, (_, i) => [i, i % 3]),
    foreign_change_series: foreignChangeSeries,
    identification_strategy: options.identificationStrategy,
    surface: options.surface,
    idempotency_key: `web-pipe-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
  };
}

export async function GET() {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const baseUrl = MEASUREMENT_URL.replace(/\/$/, '');

  try {
    const [outcomesRes, corpusRes] = await Promise.all([
      fetch(`${baseUrl}/v1/measurements/outcomes`, {
        method: 'GET',
        headers: { 'X-Tenant-Id': session.tenantId },
        cache: 'no-store',
        signal: AbortSignal.timeout(10000),
      }),
      fetch(`${baseUrl}/v1/corpus/rows`, {
        method: 'GET',
        headers: { 'X-Tenant-Id': session.tenantId },
        cache: 'no-store',
        signal: AbortSignal.timeout(10000),
      }).catch(() => null),
    ]);

    if (!outcomesRes.ok) {
      throw new Error(`MeasurementService /v1/measurements/outcomes failed (${outcomesRes.status})`);
    }

    const data = (await outcomesRes.json()) as { outcomes?: RawMeasurementOutcome[] };
    const rawOutcomes = Array.isArray(data.outcomes) ? data.outcomes : [];

    let corpusRows: unknown[] = [];
    let quarantinedRows: unknown[] = [];
    if (corpusRes && corpusRes.ok) {
      const corpusJson = (await corpusRes.json()) as {
        rows?: unknown[];
        quarantined?: unknown[];
      };
      corpusRows = Array.isArray(corpusJson.rows) ? corpusJson.rows : [];
      quarantinedRows = Array.isArray(corpusJson.quarantined) ? corpusJson.quarantined : [];
    }

    const normalized = rawOutcomes.map((item, idx) => {
      const tags = item.integrity_tags ?? {};
      const conformal = item.conformal_coverage ?? {};
      const latestRate =
        typeof tags.latest_citation_rate === 'number'
          ? tags.latest_citation_rate
          : typeof tags.baseline_citation_rate === 'number'
            ? tags.baseline_citation_rate
            : 0;
      const ate = Number(item.point_estimate ?? item.pointEstimate ?? 0);
      const rawCiLow = Number(item.ci_low ?? item.ciLow ?? ate - 0.1);
      const rawCiHigh = Number(item.ci_high ?? item.ciHigh ?? ate + 0.1);
      const ateCiLow = rawCiHigh - rawCiLow < 0.01 ? Number((ate - 0.1).toFixed(4)) : rawCiLow;
      const ateCiHigh = rawCiHigh - rawCiLow < 0.01 ? Number((ate + 0.1).toFixed(4)) : rawCiHigh;
      const visibilityScore = Math.max(0, Math.min(100, Math.round(latestRate * 100)));
      const visHalfWidth = Math.max(0.08, Math.abs(ateCiHigh - ate), Math.abs(ate - ateCiLow));
      let ciLower = Math.max(0, Math.min(100, Math.round((latestRate - visHalfWidth) * 100)));
      let ciUpper = Math.max(0, Math.min(100, Math.round((latestRate + visHalfWidth) * 100)));
      if (ciLower >= ciUpper) {
        ciLower = Math.max(0, visibilityScore - 8);
        ciUpper = Math.min(100, Math.max(ciLower + 8, visibilityScore + 8));
      }

      const scmResult = (tags.scm_result as Record<string, unknown> | undefined) ?? null;
      const rawTrajectory = tags.scm_trajectory ?? scmResult?.trajectory_series;
      const scmTrajectory = Array.isArray(rawTrajectory) ? rawTrajectory : null;

      return {
        id: item.outcome_id ?? item.outcomeId ?? `outcome-${idx + 1}`,
        outcomeId: item.outcome_id ?? item.outcomeId ?? `outcome-${idx + 1}`,
        interventionId: item.intervention_id ?? item.interventionId ?? '',
        date: formatShortDate(tags.treatment_time, rawOutcomes.length - 1 - idx),
        treatmentTime: typeof tags.treatment_time === 'string' ? tags.treatment_time : '',
        surface: typeof tags.last_surface === 'string' ? tags.last_surface : 'MULTI',
        status: typeof tags.status === 'string' ? tags.status : 'WINDOW_OPEN',
        isDrill: Boolean(tags.is_drill),
        brandName: typeof tags.brand_name === 'string' ? tags.brand_name : null,
        baselineCitationRate:
          typeof tags.baseline_citation_rate === 'number' ? tags.baseline_citation_rate : null,
        latestCitationRate:
          typeof tags.latest_citation_rate === 'number' ? tags.latest_citation_rate : null,
        visibilityScore,
        ate,
        ateCiLower: ateCiLow,
        ateCiUpper: ateCiHigh,
        ciLower,
        ciUpper,
        sampleCount: Number(item.sample_count ?? item.sampleCount ?? 0),
        candorMicrocopy:
          typeof conformal.candor_microcopy === 'string'
            ? conformal.candor_microcopy
            : 'measurement window open — awaiting post-merge observation horizon',
        conformalCoverage: {
          coverageContained:
            typeof conformal.coverage_contained === 'number' ? conformal.coverage_contained : 0,
          coverageTotal:
            typeof conformal.coverage_total === 'number' ? conformal.coverage_total : 0,
          alpha: typeof conformal.alpha === 'number' ? conformal.alpha : 0.1,
        },
        identificationStrategy:
          typeof tags.identification_strategy === 'string'
            ? tags.identification_strategy
            : 'QUASI_EXPERIMENTAL',
        foreignChangeStatus: Number(item.foreign_change_status ?? item.foreignChangeStatus ?? 0),
        quarantineStatus:
          typeof tags.quarantine_status === 'string' ? tags.quarantine_status : 'clean',
        quarantineReason:
          typeof tags.quarantine_reason === 'string' ? tags.quarantine_reason : '',
        contrarianBlock: Array.isArray(tags.contrarian_block)
          ? (tags.contrarian_block as unknown[]).map((c) => String(c))
          : [],
        scmResult,
        scmTrajectory,
        dmlResult: (tags.dml_result as Record<string, unknown> | undefined) ?? null,
        foreignChangeResult:
          (tags.foreign_change_result as Record<string, unknown> | undefined) ?? null,
        corpusWritten: Boolean(tags.corpus_written),
        corpusRowId: typeof tags.corpus_row_id === 'string' ? tags.corpus_row_id : null,
        signature: typeof tags.signature === 'string' ? tags.signature : null,
        signatureVerified: Boolean(tags.signature_verified),
        payloadHash: typeof tags.payload_hash === 'string' ? tags.payload_hash : null,
      };
    });

    return NextResponse.json({
      outcomes: normalized,
      corpusRows,
      quarantinedRows,
      live: true,
    });
  } catch (err) {
    return NextResponse.json({
      outcomes: [],
      corpusRows: [],
      quarantinedRows: [],
      live: false,
      error: err instanceof Error ? err.message : 'Measurement service unreachable (start :8083)',
    });
  }
}

export async function POST(request: Request) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let body: {
    action?: string;
    interventionId?: string;
    outcomeId?: string;
    scenario?: 'clean' | 'foreign_shock' | 'live';
    identificationStrategy?: string;
    surface?: string;
    surfaceId?: string;
    value?: number;
    override?: boolean;
    justification?: string;
    pipelinePayload?: Record<string, unknown>;
  } = {};
  try {
    body = (await request.json()) as typeof body;
  } catch {
    body = {};
  }

  const action = String(body.action ?? '').trim().toLowerCase();
  if (!['run_live_analysis', 'run_pipeline', 'record_observation', 'review_quarantine'].includes(action)) {
    return NextResponse.json(
      {
        error:
          'Invalid action. Expected run_live_analysis, run_pipeline, record_observation, or review_quarantine.',
      },
      { status: 400 },
    );
  }

  const baseUrl = MEASUREMENT_URL.replace(/\/$/, '');
  const idemKey = `web-meas-${action}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

  try {
    let targetUrl = '';
    let upstreamBody: Record<string, unknown> = {};
    let liveInputSummary: Record<string, unknown> | undefined;

    if (action === 'run_live_analysis' || (action === 'run_pipeline' && body.scenario === 'live')) {
      targetUrl = `${baseUrl}/v1/measurements/pipeline`;
      const perceptionBase = PERCEPTION_URL.replace(/\/$/, '');
      const actionBase = ACTION_URL.replace(/\/$/, '');
      const headers = { 'X-Tenant-Id': session.tenantId };

      const [brandRes, probesRes, compRes, proposalsRes] = await Promise.all([
        fetch(`${perceptionBase}/v1/kg/brand-card`, {
          headers,
          cache: 'no-store',
          signal: AbortSignal.timeout(8000),
        }).catch(() => null),
        fetch(`${perceptionBase}/v1/probes?limit=200`, {
          headers,
          cache: 'no-store',
          signal: AbortSignal.timeout(8000),
        }).catch(() => null),
        fetch(`${perceptionBase}/v1/kg/competitors`, {
          headers,
          cache: 'no-store',
          signal: AbortSignal.timeout(8000),
        }).catch(() => null),
        fetch(`${actionBase}/v1/proposals`, {
          headers,
          cache: 'no-store',
          signal: AbortSignal.timeout(5000),
        }).catch(() => null),
      ]);

      const brandJson = brandRes?.ok
        ? ((await brandRes.json().catch(() => ({}))) as {
            exists?: boolean;
            brandCard?: Partial<BrandCardProfile> | null;
          })
        : {};
      const probesJson = probesRes?.ok
        ? ((await probesRes.json().catch(() => ({}))) as { probes?: ReportProbeObservation[] })
        : {};
      const compJson = compRes?.ok
        ? ((await compRes.json().catch(() => ({}))) as CompetitorStateLike)
        : {};
      const proposalsJson = proposalsRes?.ok
        ? ((await proposalsRes.json().catch(() => ({}))) as {
            proposals?: Array<{ id?: string; state?: string; updatedAt?: string }>;
          })
        : {};

      const mergedProposal = (proposalsJson.proposals ?? []).find((p) => p.state === 'MERGED');
      const built = buildLiveMeasurementPayload({
        brandCard: brandJson.exists && brandJson.brandCard ? brandJson.brandCard : null,
        probes: Array.isArray(probesJson.probes) ? probesJson.probes : [],
        competitorState: compJson,
        latestInterventionId: body.interventionId?.trim() || mergedProposal?.id || null,
        treatmentTimeIso: mergedProposal?.updatedAt ?? null,
      });

      if (!built.ok) {
        return NextResponse.json(
          { error: built.error, live: true, needsProbes: true },
          { status: 422 },
        );
      }

      upstreamBody = built.payload;
      liveInputSummary = built.summary;
    } else if (action === 'run_pipeline') {
      targetUrl = `${baseUrl}/v1/measurements/pipeline`;
      const scenario = body.scenario === 'foreign_shock' ? 'foreign_shock' : 'clean';
      const isShock = scenario === 'foreign_shock';
      upstreamBody =
        body.pipelinePayload ?? {
          ...buildScenarioPipelinePayload({
            interventionId:
              body.interventionId?.trim() ||
              (isShock
                ? `drill-foreign-shock-${Date.now().toString(36)}`
                : `int-${scenario}-${Date.now().toString(36)}`),
            scenario,
            identificationStrategy: body.identificationStrategy || 'QUASI_EXPERIMENTAL',
            surface: body.surface || 'CHATGPT',
          }),
          ...(isShock ? { is_drill: true } : {}),
        };
    } else if (action === 'record_observation') {
      const outcomeId = body.outcomeId?.trim();
      if (!outcomeId) {
        return NextResponse.json({ error: 'outcomeId is required' }, { status: 400 });
      }
      targetUrl = `${baseUrl}/v1/measurements/record`;
      upstreamBody = {
        outcome_id: outcomeId,
        surface_id: body.surfaceId || body.surface || 'CHATGPT',
        value: typeof body.value === 'number' ? body.value : 0.5,
        idempotency_key: idemKey,
      };
    } else {
      const outcomeId = body.outcomeId?.trim();
      if (!outcomeId) {
        return NextResponse.json({ error: 'outcomeId is required' }, { status: 400 });
      }
      targetUrl = `${baseUrl}/v1/corpus/quarantine/${encodeURIComponent(outcomeId)}/review`;
      upstreamBody = {
        override: Boolean(body.override),
        justification: body.justification?.trim() || '',
      };
    }

    const res = await fetch(targetUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Tenant-ID': session.tenantId,
        'Idempotency-Key': idemKey,
      },
      body: JSON.stringify(upstreamBody),
      cache: 'no-store',
      signal: AbortSignal.timeout(20000),
    });

    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      return NextResponse.json(
        {
          error:
            typeof json.detail === 'string'
              ? json.detail
              : `Measurement request failed (${res.status})`,
          live: true,
        },
        { status: res.status },
      );
    }

    return NextResponse.json({
      ...json,
      live: true,
      ...(liveInputSummary ? { liveInputSummary } : {}),
    });
  } catch (err) {
    return NextResponse.json(
      {
        error: err instanceof Error ? err.message : 'Measurement service unreachable (start :8083)',
        live: false,
      },
      { status: 503 },
    );
  }
}
