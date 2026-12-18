// web/src/app/(dashboard)/report/page.tsx
// Causal Visibility & Candor Report — real-time SSE-synced SCM/DML/Conformal/EWMA-CUSUM
// outcomes, brand-isolated Wilson 90% CIs, Contrarian Block, Honesty coverage diagnostics,
// Ed25519 Signed CIO Corpus, Quarantine Review, and Click-to-Provenance Audit.

'use client';

import * as React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Badge, Button, CandorStat, Panel } from '@engenox/design-system';
import {
  Area,
  Bar,
  BarChart,
  CartesianGrid,
  ComposedChart,
  Legend,
  Line,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip as RechartsTooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  Activity,
  AlertTriangle,
  CheckCircle,
  ChevronDown,
  ChevronRight,
  Download,
  Eye,
  KeyRound,
  Play,
  Radio,
  RefreshCw,
  ShieldAlert,
  XCircle,
} from 'lucide-react';
import {
  DEFAULT_BRAND_CARD,
  fetchBrandCardFromKG,
  loadBrandCard,
  type BrandCardProfile,
} from '@/lib/brand-card-storage';
import { useEventStream } from '@/lib/events/use-event-stream';
import {
  type ReportProbeObservation,
  computeCoverageSummary,
  computeLiveBrandReportMetrics,
} from '@/lib/report-metrics';

// React 19 JSX compatibility wrappers for recharts@2 class components
const TypedXAxis = XAxis as unknown as React.ComponentType<Record<string, unknown>>;
const TypedYAxis = YAxis as unknown as React.ComponentType<Record<string, unknown>>;
const TypedTooltip = RechartsTooltip as unknown as React.ComponentType<Record<string, unknown>>;
const TypedLine = Line as unknown as React.ComponentType<Record<string, unknown>>;
const TypedBar = Bar as unknown as React.ComponentType<Record<string, unknown>>;
const TypedArea = Area as unknown as React.ComponentType<Record<string, unknown>>;
const TypedLegend = Legend as unknown as React.ComponentType<Record<string, unknown>>;
const TypedReferenceLine = ReferenceLine as unknown as React.ComponentType<Record<string, unknown>>;

interface ScmTrajectoryPoint {
  timestamp?: string;
  actual?: number;
  counterfactual?: number;
  gap?: number;
  is_post?: boolean;
}

interface OutcomeRecord {
  id?: string;
  outcomeId?: string;
  interventionId?: string;
  date?: string;
  treatmentTime?: string;
  surface?: string;
  status?: string;
  isDrill?: boolean;
  brandName?: string | null;
  baselineCitationRate?: number | null;
  latestCitationRate?: number | null;
  visibilityScore?: number;
  ate?: number;
  ateCiLower?: number;
  ateCiUpper?: number;
  ciLower?: number;
  ciUpper?: number;
  sampleCount?: number;
  candorMicrocopy?: string;
  conformalCoverage?: {
    coverageContained?: number;
    coverageTotal?: number;
    alpha?: number;
  };
  identificationStrategy?: string;
  foreignChangeStatus?: number;
  quarantineStatus?: string;
  quarantineReason?: string;
  contrarianBlock?: string[];
  scmResult?: {
    status?: string;
    ate?: number | null;
    pre_fit_rmse?: number | null;
    weights?: Record<string, number> | null;
    reason?: string | null;
  } | null;
  scmTrajectory?: ScmTrajectoryPoint[] | null;
  dmlResult?: {
    status?: string;
    lift?: number | null;
    lift_se?: number | null;
    reason?: string | null;
  } | null;
  foreignChangeResult?: {
    combined_signal?: string;
    reason?: string | null;
    ewma?: { value?: number; signal?: string; threshold?: number };
    cusum?: { c_plus?: number; c_minus?: number; signal?: string; threshold?: number };
  } | null;
  corpusWritten?: boolean;
  corpusRowId?: string | null;
  signature?: string | null;
  signatureVerified?: boolean;
  payloadHash?: string | null;
}

interface CorpusRowRecord {
  row_id?: string;
  outcome_id?: string;
  intervention_id?: string;
  estimator?: string;
  lift?: number | null;
  lift_ci_lower?: number | null;
  lift_ci_upper?: number | null;
  status?: string;
  identification_strategy?: string;
  surface?: string;
  integrity_tags?: Record<string, unknown>;
  estimated_at?: string;
  signature?: string;
  public_key_hex?: string;
  signature_verified?: boolean;
  payload_hash?: string | null;
  storage_mode?: string;
}

interface QuarantinedRecord {
  outcome_id: string;
  intervention_id?: string;
  estimator?: string;
  lift?: number | null;
  status?: string;
  is_drill?: boolean;
  identification_strategy?: string;
  surface?: string;
  integrity_tags?: Record<string, unknown>;
  quarantine_decision?: { status?: string; reason?: string; allowed?: boolean };
  review_justification?: string;
  created_at?: string;
}

type TrajectoryViewMode = 'auto' | 'latest5' | 'scm';

function formatShortTimestamp(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function formatScmDateLabel(iso?: string, idx = 0): string {
  if (iso) {
    const d = new Date(iso);
    if (!Number.isNaN(d.getTime())) {
      return d.toLocaleString([], {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
    }
  }
  return `T+${idx + 1}`;
}

export default function ReportPage() {
  const queryClient = useQueryClient();
  const [activeBrand, setActiveBrand] = React.useState<BrandCardProfile>(DEFAULT_BRAND_CARD);
  const [brandLoaded, setBrandLoaded] = React.useState(false);
  const [lastSyncedAt, setLastSyncedAt] = React.useState<string | null>(null);
  const [honestyOpen, setHonestyOpen] = React.useState(false);
  const [contrarianOpen, setContrarianOpen] = React.useState(true);
  const [trajectoryView, setTrajectoryView] = React.useState<TrajectoryViewMode>('auto');
  const [selectedProvenanceId, setSelectedProvenanceId] = React.useState<string | null>(null);
  const [pipelineFeedback, setPipelineFeedback] = React.useState<{
    kind: 'info' | 'warning' | 'error';
    message: string;
  } | null>(null);

  React.useEffect(() => {
    let active = true;
    setActiveBrand(loadBrandCard());
    setBrandLoaded(true);

    void fetchBrandCardFromKG().then((res) => {
      if (active && res.profile) {
        setActiveBrand(res.profile);
      }
    });
    return () => {
      active = false;
    };
  }, []);

  const invalidateReportQueries = React.useCallback(() => {
    setLastSyncedAt(new Date().toISOString());
    void queryClient.invalidateQueries({ queryKey: ['report'] });
    void queryClient.invalidateQueries({ queryKey: ['perception'] });
    void queryClient.invalidateQueries({ queryKey: ['precedents'] });
    void queryClient.invalidateQueries({ queryKey: ['pixel'] });
  }, [queryClient]);

  const sse = useEventStream({
    enabled: true,
    onProbePartial: invalidateReportQueries,
    onCyclePhase: invalidateReportQueries,
    onDegradationAlert: invalidateReportQueries,
    onMeasurementUpdate: invalidateReportQueries,
    onSpineHealth: () => {
      setLastSyncedAt(new Date().toISOString());
    },
  });

  const { data, isFetching, refetch } = useQuery({
    queryKey: ['report'],
    queryFn: async () => {
      const res = await fetch('/api/report', { cache: 'no-store' });
      if (!res.ok) {
        throw new Error(`Report fetch failed (${res.status})`);
      }
      setLastSyncedAt(new Date().toISOString());
      return res.json() as Promise<{
        outcomes: OutcomeRecord[];
        corpusRows?: CorpusRowRecord[];
        quarantinedRows?: QuarantinedRecord[];
        live: boolean;
        error?: string;
      }>;
    },
  });

  const perceptionQuery = useQuery({
    queryKey: ['perception'],
    queryFn: async () => {
      const res = await fetch('/api/perception', { cache: 'no-store' });
      if (!res.ok) return { probes: [] as ReportProbeObservation[], live: false };
      return res.json() as Promise<{ probes?: ReportProbeObservation[]; live?: boolean }>;
    },
  });

  const pixelQuery = useQuery({
    queryKey: ['pixel'],
    queryFn: async () => {
      const res = await fetch('/api/pixel', { cache: 'no-store' });
      if (!res.ok) return null;
      return res.json() as Promise<{
        live?: boolean;
        verified?: boolean;
        totalEvents?: number;
        totalAiReferrals?: number;
        highConfidenceCount?: number;
        mediumConfidenceCount?: number;
        unattributedCount?: number;
        uniqueSessions?: number;
        bySurface?: Record<string, number>;
        topLandingPaths?: Array<{ path: string; count: number }>;
        candorNotice?: string;
      }>;
    },
  });

  const precedentsQuery = useQuery({
    queryKey: ['precedents'],
    queryFn: async () => {
      const res = await fetch('/api/measurement/precedents?limit=5', { cache: 'no-store' });
      if (!res.ok) return null;
      return res.json() as Promise<{
        live?: boolean;
        prior_count?: number;
        is_small_n?: boolean;
        small_n_disclosure?: string;
        regret_count?: number;
      }>;
    },
  });

  const pipelineMutation = useMutation({
    mutationFn: async (mode: 'live' | 'foreign_shock') => {
      const bodyPayload =
        mode === 'live'
          ? {
              action: 'run_live_analysis',
              identificationStrategy: 'QUASI_EXPERIMENTAL',
            }
          : {
              action: 'run_pipeline',
              scenario: 'foreign_shock',
              identificationStrategy: 'QUASI_EXPERIMENTAL',
              surface: 'CHATGPT',
            };

      const res = await fetch('/api/report', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(bodyPayload),
      });
      const json = (await res.json()) as {
        outcome_id?: string;
        corpus_written?: boolean;
        signature_verified?: boolean;
        quarantine_decision?: { status?: string; reason?: string; allowed?: boolean };
        scm_result?: { status?: string; reason?: string | null };
        dml_result?: { status?: string; reason?: string | null };
        liveInputSummary?: {
          brandName?: string;
          treatedCount?: number;
          donorCount?: number;
        };
        error?: string;
      };
      if (!res.ok) {
        throw new Error(json.error ?? 'Measurement pipeline failed');
      }
      return { mode, json };
    },
    onSuccess: ({ mode, json }) => {
      invalidateReportQueries();
      if (json.quarantine_decision && !json.quarantine_decision.allowed) {
        setPipelineFeedback({
          kind: 'warning',
          message: `${mode === 'foreign_shock' ? 'Quarantine drill triggered: ' : 'Foreign-Change Quarantine triggered: '}${json.quarantine_decision.reason ?? 'EWMA/CUSUM alert'} — excluded from CIO Corpus and routed to Quarantine Review.`,
        });
      } else {
        const summary = json.liveInputSummary;
        const scmStatus = json.scm_result?.status ?? 'n/a';
        const dmlStatus = json.dml_result?.status ?? 'n/a';
        setPipelineFeedback({
          kind: 'info',
          message: `Live causal analysis for ${summary?.brandName ?? activeBrand.name} completed (${summary?.treatedCount ?? 0} live observations, ${summary?.donorCount ?? 0} donor series · SCM=${scmStatus}, DML=${dmlStatus}) · Ed25519 verified=${String(Boolean(json.signature_verified))} · CIO Corpus written=${String(Boolean(json.corpus_written))}`,
        });
      }
    },
    onError: (err) => {
      setPipelineFeedback({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Pipeline run failed',
      });
    },
  });

  const quarantineReviewMutation = useMutation({
    mutationFn: async (params: { outcomeId: string; override: boolean }) => {
      const res = await fetch('/api/report', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'review_quarantine',
          outcomeId: params.outcomeId,
          override: params.override,
          justification: params.override
            ? 'Human analyst confirmed brand attribution despite external variance'
            : 'Rejected due to confirmed external model/algorithm shift',
        }),
      });
      const json = (await res.json()) as {
        status?: string;
        corpus_written?: boolean;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(json.error ?? 'Quarantine review failed');
      }
      return json;
    },
    onSuccess: (json) => {
      invalidateReportQueries();
      setPipelineFeedback({
        kind: json.status === 'overridden' ? 'info' : 'warning',
        message:
          json.status === 'overridden'
            ? 'Quarantined window approved by human override — Ed25519 signed & committed to CIO Corpus.'
            : 'Quarantined window rejected — permanently kept out of CIO Corpus.',
      });
    },
    onError: (err) => {
      setPipelineFeedback({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Review failed',
      });
    },
  });

  const outcomes = data?.outcomes ?? [];
  const realOutcomes = React.useMemo(
    () => outcomes.filter((o) => !o.isDrill),
    [outcomes],
  );
  const corpusRows = data?.corpusRows ?? [];
  const quarantinedRows = data?.quarantinedRows ?? [];
  const activeQuarantinedCount = quarantinedRows.filter(
    (q) => q.status === 'quarantined',
  ).length;

  const probes = perceptionQuery.data?.probes ?? [];
  const brandMetrics = React.useMemo(
    () =>
      computeLiveBrandReportMetrics(probes, {
        name: activeBrand.name,
        website: activeBrand.website,
      }),
    [probes, activeBrand.name, activeBrand.website],
  );

  const latestRealOutcome = realOutcomes[0];
  const latestAnyOutcome = outcomes[0];
  const coverageSummary = React.useMemo(
    () => computeCoverageSummary(realOutcomes, corpusRows),
    [realOutcomes, corpusRows],
  );

  // Selected provenance probe (defaults to first in active brand's latest cycle)
  const selectedProvenance = React.useMemo(() => {
    if (brandMetrics.provenanceProbes.length === 0) return null;
    return (
      brandMetrics.provenanceProbes.find((p) => p.id === selectedProvenanceId) ??
      brandMetrics.provenanceProbes[0] ??
      null
    );
  }, [brandMetrics.provenanceProbes, selectedProvenanceId]);

  const hasScmTrajectory =
    Array.isArray(latestRealOutcome?.scmTrajectory) &&
    latestRealOutcome.scmTrajectory.length > 0;

  // Build chart data for left trajectory chart
  const chartData = React.useMemo(() => {
    const useScm =
      hasScmTrajectory && (trajectoryView === 'scm' || trajectoryView === 'auto');
    if (useScm && latestRealOutcome?.scmTrajectory) {
      const ateHalfBandPct = Math.max(
        4,
        Math.round(
          Math.max(
            Math.abs((latestRealOutcome.ateCiUpper ?? 0.1) - (latestRealOutcome.ate ?? 0)),
            Math.abs((latestRealOutcome.ate ?? 0) - (latestRealOutcome.ateCiLower ?? -0.1)),
          ) * 100,
        ),
      );
      return {
        mode: 'scm' as const,
        points: latestRealOutcome.scmTrajectory.map((pt, idx) => {
          const actualPct = Math.round((pt.actual ?? 0) * 1000) / 10;
          const cfPct = Math.round((pt.counterfactual ?? 0) * 1000) / 10;
          const lower = Math.max(0, Math.round((cfPct - ateHalfBandPct) * 10) / 10);
          const upper = Math.min(100, Math.round((cfPct + ateHalfBandPct) * 10) / 10);
          return {
            label: formatScmDateLabel(pt.timestamp, idx),
            actualPct,
            counterfactualPct: cfPct,
            ciBand: [lower, upper] as [number, number],
            isPost: Boolean(pt.is_post),
          };
        }),
      };
    }

    const basePoints =
      trajectoryView === 'latest5'
        ? brandMetrics.probeTrajectory.slice(-5)
        : brandMetrics.probeTrajectory;

    return {
      mode: 'probes' as const,
      points: basePoints.map((pt) => ({
        label: pt.label,
        actualPct: pt.mentionRatePct,
        ciBand: [pt.ciLowerPct, pt.ciUpperPct] as [number, number],
        sampleCount: pt.sampleCount,
      })),
    };
  }, [
    hasScmTrajectory,
    trajectoryView,
    latestRealOutcome,
    brandMetrics.probeTrajectory,
  ]);

  const treatmentStartLabel = React.useMemo(() => {
    if (chartData.mode !== 'scm') return null;
    const firstPost = chartData.points.find((p) => 'isPost' in p && p.isPost);
    return firstPost?.label ?? null;
  }, [chartData]);

  // Headline Mention Rate (strictly active brand, latest cycle, live_api probes only)
  const headlineRateValue =
    brandMetrics.headline.mentionRatePct !== null
      ? brandMetrics.headline.mentionRatePct
      : '—';
  const headlineCi =
    brandMetrics.headline.ciLowerPct !== null && brandMetrics.headline.ciUpperPct !== null
      ? {
          lower: brandMetrics.headline.ciLowerPct,
          upper: brandMetrics.headline.ciUpperPct,
          level: 0.9,
        }
      : undefined;

  // Headline Causal Lift (ATE) (strictly real non-drill outcomes; never fabricated +12.0%)
  const hasRealOutcome = Boolean(latestRealOutcome);
  const latestAteDisplay = hasRealOutcome
    ? `${(latestRealOutcome!.ate ?? 0) >= 0 ? '+' : ''}${((latestRealOutcome!.ate ?? 0) * 100).toFixed(1)}%`
    : '—';
  const ateCiPctLower = hasRealOutcome
    ? Math.round((latestRealOutcome!.ateCiLower ?? -0.1) * 1000) / 10
    : null;
  const ateCiPctUpper = hasRealOutcome
    ? Math.round((latestRealOutcome!.ateCiUpper ?? 0.1) * 1000) / 10
    : null;

  const contrarianCaveats =
    latestRealOutcome?.contrarianBlock && latestRealOutcome.contrarianBlock.length > 0
      ? latestRealOutcome.contrarianBlock
      : latestAnyOutcome?.contrarianBlock && latestAnyOutcome.contrarianBlock.length > 0
        ? latestAnyOutcome.contrarianBlock
        : [
            brandMetrics.headline.liveProbeCount < 20
              ? `Small-sample finite horizon (n=${brandMetrics.headline.totalSamples} live probe samples in latest cycle): Wilson 90% CI is intentionally wide.`
              : 'Model drift caveat: upstream AI model updates or index refreshes can shift baseline mention rates outside your site changes.',
            'No non-drill causal intervention window has completed yet — click "Run Live Causal Analysis" to evaluate SCM, DML, and EWMA/CUSUM against your real observations.',
          ];

  const handleDownloadJson = () => {
    const payload = {
      generatedAt: new Date().toISOString(),
      live: Boolean(data?.live),
      activeBrand: {
        name: activeBrand.name,
        website: activeBrand.website,
      },
      liveMetrics: brandMetrics,
      coverageSummary,
      outcomes,
      corpusRows,
      quarantinedRows,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `engenox-candor-report-${activeBrand.name.toLowerCase().replace(/[^a-z0-9]+/g, '-') || 'brand'}.json`;
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="max-w-7xl mx-auto p-6 space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-display-sm font-bold text-text">Causal Visibility &amp; Candor Report</h1>
          <p className="text-body-sm text-text-muted mt-1">
            Step 4 Measurement: Python SCM + DML + Split-Conformal CI + EWMA/CUSUM Quarantine + Ed25519 Signed CIO Corpus.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Badge
            variant={sse.connectionState === 'live' ? 'success' : 'outline'}
            size="sm"
          >
            <Radio className="h-3 w-3 mr-1" />
            {sse.connectionState === 'live'
              ? 'Live SSE'
              : sse.connectionState === 'connecting'
                ? 'SSE Connecting'
                : 'SSE Reconnecting'}
          </Badge>
          <Badge variant={data?.live ? 'success' : 'critical'} size="sm">
            {data?.live ? 'Measurement Live (:8083)' : 'Measurement Offline (:8083)'}
          </Badge>
          <Button
            variant="primary"
            size="sm"
            onClick={() => pipelineMutation.mutate('live')}
            disabled={pipelineMutation.isPending}
          >
            <Play className="h-3.5 w-3.5 mr-1.5" />
            {pipelineMutation.isPending ? 'Analyzing...' : 'Run Live Causal Analysis'}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => pipelineMutation.mutate('foreign_shock')}
            disabled={pipelineMutation.isPending}
          >
            <ShieldAlert className="h-3.5 w-3.5 mr-1.5" />
            Test Quarantine Drill
          </Button>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              void refetch();
              void perceptionQuery.refetch();
              void precedentsQuery.refetch();
              void pixelQuery.refetch();
            }}
            disabled={isFetching}
          >
            <RefreshCw className="h-3.5 w-3.5 mr-1.5" />
            Refresh
          </Button>
          <Button variant="secondary" size="sm" onClick={handleDownloadJson}>
            <Download className="h-3.5 w-3.5 mr-1.5" />
            Raw JSON
          </Button>
        </div>
      </div>

      {/* Active Brand Scope & Sync Telemetry Strip */}
      <div className="rounded-md border border-border bg-surface-muted/40 px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-body-xs">
        <div className="flex flex-wrap items-center gap-2 text-text-muted">
          <span>
            Active Brand:{' '}
            <strong className="text-text">{brandLoaded ? activeBrand.name : 'Loading...'}</strong>{' '}
            ({activeBrand.website})
          </span>
          <span>·</span>
          <span>
            <strong className="text-text">{brandMetrics.headline.liveProbeCount}</strong> live AI
            probe(s) ({brandMetrics.headline.totalSamples} samples) in latest cycle
          </span>
          {brandMetrics.headline.webCheckCount > 0 && (
            <>
              <span>·</span>
              <span>
                {brandMetrics.headline.webCheckCount} crawl-check fallback(s) excluded
              </span>
            </>
          )}
          {brandMetrics.headline.excludedCompetitorProbes > 0 && (
            <>
              <span>·</span>
              <span>
                {brandMetrics.headline.excludedCompetitorProbes} competitor/other-brand probe(s) excluded
              </span>
            </>
          )}
        </div>
        <div className="flex items-center gap-3 shrink-0">
          <span className="font-mono text-text-muted">
            Last synced: {formatShortTimestamp(lastSyncedAt)}
          </span>
          <a href="/brand-card" className="text-brand hover:underline font-medium">
            Brand Card
          </a>
          <a href="/perception" className="text-brand hover:underline font-medium">
            Perception Workbench
          </a>
        </div>
      </div>

      {/* Honest Offline Banner */}
      {data && !data.live && (
        <div className="rounded-lg border border-critical/30 bg-critical/10 px-4 py-3 text-body-sm text-text flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 text-critical shrink-0" />
            <span>
              <strong className="text-critical">Measurement Service Offline:</strong>{' '}
              {data.error ?? 'Unable to reach Measurement (:8083).'}{' '}
              Causal lift and CIO corpus rows are omitted rather than fabricated.
            </span>
          </div>
          <Button variant="secondary" size="sm" onClick={() => void refetch()}>
            Retry Connection
          </Button>
        </div>
      )}

      {/* Real-time Degradation / Foreign-Change Quarantine Alert Banner (19 §7) */}
      {(sse.degradationAlert?.active || activeQuarantinedCount > 0) && (
        <div className="rounded-lg border border-critical/40 bg-critical/10 px-4 py-3 text-body-sm text-text flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <ShieldAlert className="h-4 w-4 text-critical shrink-0" />
            <span>
              <strong className="text-critical">Foreign-Change Quarantine Active:</strong>{' '}
              {sse.degradationAlert?.reason ||
                `We can't attribute ${activeQuarantinedCount} window(s) — an exogenous series shock (EWMA/CUSUM PERIOD_INVALID) contaminated the comparison window. We quarantined the result rather than guess.`}
            </span>
          </div>
          <a href="/interventions" className="text-brand hover:underline font-medium shrink-0">
            Inspect Autonomy Dial
          </a>
        </div>
      )}

      {pipelineFeedback && (
        <div
          className={`p-3 rounded-lg border text-body-sm flex items-center justify-between gap-3 ${
            pipelineFeedback.kind === 'error'
              ? 'bg-critical/10 border-critical/20 text-critical'
              : pipelineFeedback.kind === 'warning'
                ? 'bg-warning/10 border-warning/20 text-warning'
                : 'bg-brand/10 border-brand/20 text-text'
          }`}
        >
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 flex-shrink-0" />
            <span>{pipelineFeedback.message}</span>
          </div>
          <Button variant="ghost" size="sm" onClick={() => setPipelineFeedback(null)}>
            Dismiss
          </Button>
        </div>
      )}

      {/* Candor Summary KPIs (never omit CIs on lift estimates; never fabricate numbers) */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
        <CandorStat
          label="Live AI Mention Rate"
          value={headlineRateValue}
          {...(headlineRateValue === '—' ? {} : { unit: '%' })}
          {...(headlineCi ? { ci: headlineCi } : {})}
          honesty={
            brandMetrics.headline.totalSamples >= 20
              ? 'high'
              : brandMetrics.headline.totalSamples > 0
                ? 'medium'
                : 'low'
          }
          honestyDetail={[
            brandMetrics.headline.liveProbeCount === 0
              ? `No live AI probes for ${activeBrand.name} in latest cycle yet${brandMetrics.headline.webCheckCount > 0 ? ` (${brandMetrics.headline.webCheckCount} crawl-fallback check(s) excluded)` : ''}.`
              : brandMetrics.headline.totalSamples < 20
                ? `Preliminary Wilson 90% CI (${brandMetrics.headline.mentionedSamples}/${brandMetrics.headline.totalSamples} samples < 20 across ${brandMetrics.headline.liveProbeCount} live probe(s)).`
                : `Measured across ${brandMetrics.headline.totalSamples} live samples in latest cycle (${brandMetrics.headline.mentionedSamples} cited/resolved).`,
          ]}
          onHonestyToggle={() => setHonestyOpen(true)}
        />
        <CandorStat
          label="Causal Lift (ATE)"
          value={latestAteDisplay}
          {...(ateCiPctLower !== null && ateCiPctUpper !== null
            ? { ci: { lower: ateCiPctLower, upper: ateCiPctUpper, level: 0.9 } }
            : {})}
          honesty={
            !hasRealOutcome
              ? 'low'
              : latestRealOutcome?.quarantineStatus === 'quarantined'
                ? 'low'
                : (latestRealOutcome?.sampleCount ?? 0) >= 20
                  ? 'high'
                  : 'medium'
          }
          honestyDetail={[
            hasRealOutcome
              ? latestRealOutcome!.candorMicrocopy ||
                `Conformal CI [${ateCiPctLower}%, ${ateCiPctUpper}%] · n=${latestRealOutcome!.sampleCount ?? 0}`
              : 'No causal intervention window measured yet (n=0). Click "Run Live Causal Analysis" above.',
          ]}
          onHonestyToggle={() => setHonestyOpen(true)}
        />
        <CandorStat
          label="Signed CIO Corpus Rows"
          value={corpusRows.length}
          honesty={corpusRows.length > 0 ? 'high' : 'medium'}
          honestyDetail={[
            corpusRows.length > 0
              ? `${corpusRows.length} append-only Ed25519 canonical JSON row(s) persisted.`
              : '0 signed rows yet — empirical priors grow as clean intervention windows close.',
          ]}
        />
        <CandorStat
          label="Quarantined Windows"
          value={activeQuarantinedCount}
          honesty={activeQuarantinedCount > 0 ? 'low' : 'high'}
          honestyDetail={[
            activeQuarantinedCount > 0
              ? `${activeQuarantinedCount} window(s) awaiting human override or rejection.`
              : 'EWMA/CUSUM PERIOD_INVALID review queue clear.',
          ]}
        />
      </div>

      {/* Small-N Corpus Precedents Banner */}
      {precedentsQuery.data && (
        <Panel className="p-4 border-warning/30 bg-warning/5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="text-body-xs text-text">
              <strong className="font-semibold">Corpus Precedents (Small-N Honesty):</strong>{' '}
              {precedentsQuery.data.small_n_disclosure}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={precedentsQuery.data.is_small_n ? 'warning' : 'success'} size="xs">
                N={precedentsQuery.data.prior_count ?? 0} Signed Priors
              </Badge>
              {(precedentsQuery.data.regret_count ?? 0) > 0 && (
                <Badge variant="critical" size="xs">
                  {precedentsQuery.data.regret_count} Regret-Rollback Triggered
                </Badge>
              )}
            </div>
          </div>
        </Panel>
      )}

      {/* Mandatory "Honesty" Expandable (19 §4c) */}
      <Panel variant="outlined" density="comfortable">
        <button
          type="button"
          aria-expanded={honestyOpen}
          onClick={() => setHonestyOpen((prev) => !prev)}
          className="w-full flex items-center justify-between text-left gap-3 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand rounded"
        >
          <div>
            <h2 className="text-heading-sm font-semibold text-text">
              Honesty &amp; Calibration Diagnostic
            </h2>
            <p className="text-body-xs text-text-muted mt-0.5">
              {coverageSummary.label}
            </p>
          </div>
          <span className="inline-flex items-center gap-1 text-body-xs font-medium text-brand shrink-0">
            {honestyOpen ? 'Hide details' : 'Inspect calibration'}
            {honestyOpen ? (
              <ChevronDown className="h-4 w-4" aria-hidden="true" />
            ) : (
              <ChevronRight className="h-4 w-4" aria-hidden="true" />
            )}
          </span>
        </button>

        {honestyOpen && (
          <div className="mt-4 pt-4 border-t border-border grid grid-cols-1 md:grid-cols-3 gap-4 text-body-xs">
            <div className="p-3 rounded-lg bg-surface-muted/40 border border-border/60 space-y-1">
              <div className="font-semibold text-text">Current Interval Bounds (90% CI)</div>
              <div className="font-mono text-text">
                {ateCiPctLower !== null && ateCiPctUpper !== null
                  ? `Causal Lift ${latestAteDisplay} [${ateCiPctLower}%, ${ateCiPctUpper}%]`
                  : headlineCi
                    ? `Mention Rate ${headlineRateValue}% [${headlineCi.lower}%, ${headlineCi.upper}%]`
                    : 'Awaiting live observations — no interval estimated yet.'}
              </div>
              <div className="text-text-muted">
                Strategy: {latestRealOutcome?.identificationStrategy ?? 'QUASI_EXPERIMENTAL'}
              </div>
            </div>
            <div className="p-3 rounded-lg bg-surface-muted/40 border border-border/60 space-y-1">
              <div className="font-semibold text-text">Past Interval Containment</div>
              <div className="font-mono text-text">
                {coverageSummary.contained} / {coverageSummary.total} intervals contained realized lift
              </div>
              <div className="text-text-muted">{coverageSummary.label}</div>
            </div>
            <div className="p-3 rounded-lg bg-surface-muted/40 border border-border/60 space-y-1">
              <div className="font-semibold text-text">Why We Show Wide Intervals</div>
              <p className="text-text-muted">
                We tell you exactly how much we don&apos;t know — unlike vanity visibility scores.
                Intervals stay wide under small sample counts or unrandomized comparisons until real post-merge windows accumulate.
              </p>
            </div>
          </div>
        )}
      </Panel>

      {/* Mandatory Contrarian Block (19 §4d, 26 §6) */}
      <Panel variant="outlined" density="comfortable">
        <button
          type="button"
          aria-expanded={contrarianOpen}
          onClick={() => setContrarianOpen((prev) => !prev)}
          className="w-full flex items-center justify-between text-left gap-3 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand rounded"
        >
          <div>
            <h2 className="text-heading-sm font-semibold text-text">
              Contrarian Block — When This Estimate Might Not Hold
            </h2>
            <p className="text-body-xs text-text-muted mt-0.5">
              Mandatory Candor disclosure (26 §6): risks, sample-size limits, and non-RCT caveats.
            </p>
          </div>
          <span className="inline-flex items-center gap-1 text-body-xs font-medium text-brand shrink-0">
            {contrarianOpen ? 'Collapse' : 'Expand'}
            {contrarianOpen ? (
              <ChevronDown className="h-4 w-4" aria-hidden="true" />
            ) : (
              <ChevronRight className="h-4 w-4" aria-hidden="true" />
            )}
          </span>
        </button>

        {contrarianOpen && (
          <ul className="mt-3 pt-3 border-t border-border space-y-1.5 text-body-sm text-text-muted list-disc list-inside">
            {contrarianCaveats.map((caveat) => (
              <li key={caveat}>{caveat}</li>
            ))}
          </ul>
        )}
      </Panel>

      {/* Estimator Diagnostics for Latest Real Pipeline Run */}
      {(latestRealOutcome?.scmResult ||
        latestRealOutcome?.dmlResult ||
        latestRealOutcome?.foreignChangeResult) && (
        <Panel
          variant="outlined"
          density="comfortable"
          title="Causal Estimator & Foreign-Change Diagnostics"
          subtitle={`Outcome ${latestRealOutcome.outcomeId} · Strategy: ${latestRealOutcome.identificationStrategy ?? 'QUASI_EXPERIMENTAL'} · Status: ${latestRealOutcome.status ?? 'VERIFIED_SIGNED'}`}
        >
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-body-xs">
            <div className="p-3 rounded-lg border border-border bg-surface-muted/40 space-y-1">
              <div className="font-semibold text-text flex items-center gap-1.5">
                <Activity className="h-3.5 w-3.5 text-brand" />
                Synthetic Control (SCM)
              </div>
              <div>Status: {latestRealOutcome.scmResult?.status ?? 'n/a'}</div>
              <div>
                ATE:{' '}
                {typeof latestRealOutcome.scmResult?.ate === 'number'
                  ? `${(latestRealOutcome.scmResult.ate * 100).toFixed(2)}%`
                  : '—'}{' '}
                · Pre-fit RMSE:{' '}
                {typeof latestRealOutcome.scmResult?.pre_fit_rmse === 'number'
                  ? latestRealOutcome.scmResult.pre_fit_rmse.toFixed(4)
                  : '—'}
              </div>
              {latestRealOutcome.scmResult?.reason && (
                <div className="text-text-muted">Reason: {latestRealOutcome.scmResult.reason}</div>
              )}
              {latestRealOutcome.scmResult?.weights && (
                <div className="font-mono text-text-muted">
                  Weights:{' '}
                  {Object.entries(latestRealOutcome.scmResult.weights)
                    .map(([k, v]) => `${k}=${v.toFixed(2)}`)
                    .join(', ')}
                </div>
              )}
            </div>

            <div className="p-3 rounded-lg border border-border bg-surface-muted/40 space-y-1">
              <div className="font-semibold text-text">Double Machine Learning (DML)</div>
              <div>Status: {latestRealOutcome.dmlResult?.status ?? 'n/a'}</div>
              <div>
                Cross-fit Lift:{' '}
                {typeof latestRealOutcome.dmlResult?.lift === 'number'
                  ? `${(latestRealOutcome.dmlResult.lift * 100).toFixed(2)}%`
                  : '—'}
              </div>
              <div className="font-mono text-text-muted">
                Influence SE:{' '}
                {typeof latestRealOutcome.dmlResult?.lift_se === 'number'
                  ? latestRealOutcome.dmlResult.lift_se.toFixed(4)
                  : '—'}
              </div>
              {latestRealOutcome.dmlResult?.reason && (
                <div className="text-text-muted">Reason: {latestRealOutcome.dmlResult.reason}</div>
              )}
            </div>

            <div className="p-3 rounded-lg border border-border bg-surface-muted/40 space-y-1">
              <div className="font-semibold text-text">EWMA / CUSUM Foreign-Change Guard</div>
              <div>
                Signal:{' '}
                <Badge
                  variant={
                    latestRealOutcome.foreignChangeResult?.combined_signal === 'ALERT'
                      ? 'critical'
                      : latestRealOutcome.foreignChangeResult?.combined_signal === 'WARNING'
                        ? 'warning'
                        : 'success'
                  }
                  size="xs"
                >
                  {latestRealOutcome.foreignChangeResult?.combined_signal ?? 'CLEAR'}
                </Badge>
              </div>
              <div className="text-text-muted">
                {latestRealOutcome.quarantineReason ||
                  latestRealOutcome.foreignChangeResult?.reason ||
                  'No exogenous shock detected in series'}
              </div>
            </div>
          </div>
        </Panel>
      )}

      {/* Charts */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <Panel
          variant="outlined"
          density="comfortable"
          title={
            chartData.mode === 'scm'
              ? 'Actual vs Synthetic Control Trajectory (%)'
              : 'Live AI Mention Rate Trajectory (%)'
          }
          subtitle={
            chartData.mode === 'scm'
              ? 'Actual brand mention trajectory vs synthetic donor counterfactual with 90% CI band'
              : `Real chronological live_api cycles for ${activeBrand.name} with Wilson 90% CI band`
          }
          actions={
            <fieldset className="flex items-center gap-1 border-0 p-0 m-0 min-w-0" aria-label="Trajectory window view">
              <Button
                variant={trajectoryView === 'auto' ? 'secondary' : 'ghost'}
                size="sm"
                onClick={() => setTrajectoryView('auto')}
              >
                All Windows
              </Button>
              <Button
                variant={trajectoryView === 'latest5' ? 'secondary' : 'ghost'}
                size="sm"
                onClick={() => setTrajectoryView('latest5')}
              >
                Latest 5
              </Button>
              {hasScmTrajectory && (
                <Button
                  variant={trajectoryView === 'scm' ? 'secondary' : 'ghost'}
                  size="sm"
                  onClick={() => setTrajectoryView('scm')}
                >
                  SCM Counterfactual
                </Button>
              )}
            </fieldset>
          }
        >
          {chartData.points.length > 0 ? (
            <>
              <p className="sr-only">
                {chartData.mode === 'scm'
                  ? `Actual vs synthetic control trajectory across ${chartData.points.length} periods for ${activeBrand.name}.`
                  : `Live AI mention rate trajectory across ${chartData.points.length} probe cycle(s) for ${activeBrand.name}.`}
              </p>
              <div className="h-72 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <ComposedChart data={chartData.points} margin={{ top: 10, right: 20, left: 0, bottom: 0 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#e5e5e5" />
                    <TypedXAxis dataKey="label" tick={{ fontSize: 11 }} stroke="#737373" />
                    <TypedYAxis tick={{ fontSize: 12 }} stroke="#737373" domain={[0, 100]} unit="%" />
                    <TypedTooltip
                      contentStyle={{ backgroundColor: '#fafafa', border: '1px solid #e5e5e5', borderRadius: 8 }}
                      labelStyle={{ color: '#171717' }}
                    />
                    <TypedLegend />
                    <TypedArea
                      type="monotone"
                      dataKey="ciBand"
                      name="90% CI Band"
                      fill="#94a3b8"
                      fillOpacity={0.22}
                      stroke="none"
                    />
                    {chartData.mode === 'scm' && (
                      <TypedLine
                        type="monotone"
                        dataKey="counterfactualPct"
                        name="Synthetic Control (%)"
                        stroke="#64748b"
                        strokeDasharray="5 5"
                        strokeWidth={2}
                        dot={false}
                      />
                    )}
                    {treatmentStartLabel && (
                      <TypedReferenceLine
                        x={treatmentStartLabel}
                        stroke="#d97706"
                        strokeDasharray="3 3"
                        label={{ value: 'Intervention', position: 'top', fontSize: 11 }}
                      />
                    )}
                    <TypedLine
                      type="monotone"
                      dataKey="actualPct"
                      name="Actual Mention Rate (%)"
                      stroke="#0f172a"
                      strokeWidth={2}
                      dot={{ r: 4, strokeWidth: 2, fill: '#0f172a' }}
                      activeDot={{ r: 6 }}
                    />
                  </ComposedChart>
                </ResponsiveContainer>
              </div>
            </>
          ) : (
            <div className="h-72 flex flex-col items-center justify-center text-center p-6 border border-dashed border-border rounded-lg text-body-sm text-text-muted space-y-2">
              <p className="font-medium text-text">
                No live AI mention trajectory for {activeBrand.name} yet
              </p>
              <p className="text-body-xs max-w-md">
                Run a live probe in Perception Workbench or an Atlas Cycle on the Dashboard to record real `live_api` observations.
              </p>
              <a href="/perception" className="text-body-xs text-brand hover:underline font-medium">
                Open Perception Workbench →
              </a>
            </div>
          )}
        </Panel>

        <Panel
          variant="outlined"
          density="comfortable"
          title="Mention Rate by AI Surface (%)"
          subtitle={`Latest-cycle live_api citation & entity resolution parity for ${activeBrand.name}`}
        >
          {brandMetrics.surfaceParity.length > 0 ? (
            <>
              <p className="sr-only">
                {`Surface mention parity for ${activeBrand.name}: ${brandMetrics.surfaceParity
                  .map((s) => `${s.surface} ${s.score}% (n=${s.sampleCount})`)
                  .join(', ')}.`}
              </p>
              <div className="h-72 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                    data={brandMetrics.surfaceParity}
                    margin={{ top: 10, right: 20, left: 0, bottom: 0 }}
                  >
                    <CartesianGrid strokeDasharray="3 3" stroke="#e5e5e5" />
                    <TypedXAxis dataKey="surface" tick={{ fontSize: 12 }} stroke="#737373" />
                    <TypedYAxis tick={{ fontSize: 12 }} stroke="#737373" domain={[0, 100]} unit="%" />
                    <TypedTooltip
                      formatter={(val: unknown, _name: unknown, props: { payload?: { sampleCount?: number; ciLower?: number; ciUpper?: number } }) => {
                        const p = props?.payload;
                        return [
                          `${val}% (90% CI [${p?.ciLower ?? 0}%, ${p?.ciUpper ?? 0}%] · n=${p?.sampleCount ?? 0})`,
                          'Mention Rate',
                        ];
                      }}
                    />
                    <TypedBar dataKey="score" name="Mention Rate (%)" fill="#334155" radius={[4, 4, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </>
          ) : (
            <div className="h-72 flex flex-col items-center justify-center text-center p-6 border border-dashed border-border rounded-lg text-body-sm text-text-muted space-y-2">
              <p className="font-medium text-text">
                No latest-cycle `live_api` surface observations for {activeBrand.name}
              </p>
              <p className="text-body-xs max-w-md">
                {brandMetrics.headline.webCheckCount > 0
                  ? `${brandMetrics.headline.webCheckCount} crawl-fallback check(s) were excluded so surface parity never conflates site crawlability with real AI engine citations.`
                  : 'Run an Atlas Cycle or live probe across ChatGPT, Perplexity, or Gemini to measure per-surface mention parity.'}
              </p>
              <a href="/dashboard" className="text-body-xs text-brand hover:underline font-medium">
                Go to Dashboard →
              </a>
            </div>
          )}
        </Panel>
      </div>

      {/* Provenance Audit Panel (19 §4e — click-to-provenance AnswerEvent & SourceDocs) */}
      <Panel
        variant="outlined"
        density="comfortable"
        title="Provenance Audit Trail (Click-to-Inspect AnswerEvents)"
        subtitle={`Latest-cycle observations for ${activeBrand.name} — inspect the verbatim AnswerEvent, model ID, and cited sources behind every headline number`}
      >
        {brandMetrics.provenanceProbes.length > 0 ? (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="divide-y divide-border border border-border rounded-lg max-h-80 overflow-y-auto">
              {brandMetrics.provenanceProbes.map((probe, idx) => {
                const isSelected = selectedProvenance?.id === probe.id;
                return (
                  <button
                    key={probe.id ?? `prov-${idx}`}
                    type="button"
                    onClick={() => setSelectedProvenanceId(probe.id ?? null)}
                    className={`w-full text-left px-3 py-2.5 text-body-xs transition-colors flex items-start justify-between gap-3 ${
                      isSelected ? 'bg-brand/10' : 'hover:bg-surface-muted/50'
                    }`}
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant="outline" size="xs">
                          {(probe.surface ?? 'SURFACE').replace(/^SURFACE_/, '')}
                        </Badge>
                        <Badge variant={probe.mode === 'live_api' ? 'success' : 'warning'} size="xs">
                          {probe.mode ?? 'unknown'}
                        </Badge>
                        <Badge
                          variant={
                            probe.cited || probe.brandDomainCited ? 'success' : 'outline'
                          }
                          size="xs"
                        >
                          {probe.cited || probe.brandDomainCited ? 'Cited' : 'Not Cited'}
                        </Badge>
                      </div>
                      <p className="text-text truncate font-medium">
                        {probe.query || 'Brand perception probe'}
                      </p>
                      <p className="text-text-muted font-mono">
                        {probe.modelId || 'model-unspecified'} · n={probe.sampleCount ?? 1} ·{' '}
                        {formatShortTimestamp(probe.observedAt)}
                      </p>
                    </div>
                    <Eye className="h-3.5 w-3.5 text-text-muted shrink-0 mt-1" aria-hidden="true" />
                  </button>
                );
              })}
            </div>

            <div className="p-4 rounded-lg border border-border bg-surface-muted/40 space-y-3 text-body-xs">
              {selectedProvenance ? (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono text-text font-semibold">
                      {selectedProvenance.id ?? 'probe-observation'}
                    </span>
                    <Badge variant="outline" size="xs">
                      Stance: {selectedProvenance.stance ?? 'NEUTRAL'}
                    </Badge>
                  </div>
                  <div className="space-y-1 text-text-muted">
                    <div>
                      <strong className="text-text">Surface / Model:</strong>{' '}
                      {(selectedProvenance.surface ?? '').replace(/^SURFACE_/, '')} ·{' '}
                      <span className="font-mono">{selectedProvenance.modelId ?? '—'}</span>
                    </div>
                    <div>
                      <strong className="text-text">Extract Seam Model:</strong>{' '}
                      <span className="font-mono">{selectedProvenance.extractModelId ?? '—'}</span>
                    </div>
                    <div>
                      <strong className="text-text">Observed At:</strong>{' '}
                      {selectedProvenance.observedAt ?? '—'}
                    </div>
                  </div>
                  <div>
                    <div className="font-semibold text-text mb-1">Verbatim Answer Snippet</div>
                    <p className="p-2.5 rounded bg-surface border border-border text-text whitespace-pre-wrap max-h-36 overflow-y-auto">
                      {selectedProvenance.answerSnippet || 'No verbatim snippet captured.'}
                    </p>
                  </div>
                  <div>
                    <div className="font-semibold text-text mb-1">
                      Cited Sources ({selectedProvenance.citedSources?.length ?? 0})
                    </div>
                    {selectedProvenance.citedSources &&
                    selectedProvenance.citedSources.length > 0 ? (
                      <ul className="space-y-1 font-mono text-text-muted max-h-24 overflow-y-auto">
                        {(() => {
                          const seen = new Map<string, number>();
                          return selectedProvenance.citedSources.map((src) => {
                            const occ = (seen.get(src) ?? 0) + 1;
                            seen.set(src, occ);
                            return (
                              <li key={`${src}#${occ}`} className="truncate">
                                {src}
                              </li>
                            );
                          });
                        })()}
                      </ul>
                    ) : (
                      <p className="text-text-muted">No sources cited in this answer.</p>
                    )}
                  </div>
                </>
              ) : (
                <p className="text-text-muted">Select an observation to inspect provenance.</p>
              )}
            </div>
          </div>
        ) : (
          <p className="text-body-sm text-text-muted">
            No latest-cycle probe observations recorded for {activeBrand.name} yet.
          </p>
        )}
      </Panel>

      {/* Foreign-Change Quarantine Review Queue */}
      {quarantinedRows.length > 0 && (
        <Panel
          variant="outlined"
          density="comfortable"
          title="Foreign-Change Quarantine Review Queue"
          subtitle="Contaminated windows blocked by EWMA/CUSUM (PERIOD_INVALID). Approve override only with documented causal isolation."
        >
          <div className="divide-y divide-border">
            {quarantinedRows.map((q) => {
              const isDrillRow = Boolean(
                q.is_drill ||
                  q.integrity_tags?.is_drill ||
                  q.intervention_id?.startsWith('drill-'),
              );
              return (
                <div
                  key={q.outcome_id}
                  className="py-3 flex flex-wrap items-center justify-between gap-4 text-body-sm"
                >
                  <div className="space-y-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-body-xs text-text">{q.outcome_id}</span>
                      {isDrillRow && (
                        <Badge variant="outline" size="xs">
                          DRILL
                        </Badge>
                      )}
                      <Badge
                        variant={
                          q.status === 'overridden'
                            ? 'success'
                            : q.status === 'rejected'
                              ? 'critical'
                              : 'warning'
                        }
                        size="xs"
                      >
                        {(q.status ?? 'quarantined').toUpperCase()}
                      </Badge>
                    </div>
                    <p className="text-body-xs text-text-muted">
                      {q.quarantine_decision?.reason ?? 'Foreign change detected'}
                      {q.review_justification ? ` · Review: ${q.review_justification}` : ''}
                    </p>
                  </div>
                  {q.status === 'quarantined' && (
                    <div className="flex items-center gap-2">
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={quarantineReviewMutation.isPending}
                        onClick={() =>
                          quarantineReviewMutation.mutate({ outcomeId: q.outcome_id, override: false })
                        }
                      >
                        <XCircle className="h-3.5 w-3.5 mr-1 text-critical" />
                        Reject (Keep Out)
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={quarantineReviewMutation.isPending}
                        onClick={() =>
                          quarantineReviewMutation.mutate({ outcomeId: q.outcome_id, override: true })
                        }
                      >
                        <CheckCircle className="h-3.5 w-3.5 mr-1 text-success" />
                        Human Override &amp; Sign
                      </Button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </Panel>
      )}

      {/* Ed25519 Signed CIO Corpus Ledger */}
      <Panel
        variant="outlined"
        density="comfortable"
        title="Ed25519 Signed CIO Corpus Ledger"
        subtitle="Append-only Action Spine rows with IntegrityTags and cryptographic signatures"
      >
        {corpusRows.length > 0 ? (
          <div className="overflow-x-auto border border-border rounded-lg">
            <table className="w-full text-left text-body-xs">
              <thead className="bg-surface-muted text-text-muted border-b border-border">
                <tr>
                  <th className="px-3 py-2 font-medium">Intervention</th>
                  <th className="px-3 py-2 font-medium">Estimator</th>
                  <th className="px-3 py-2 font-medium">Lift (90% CI)</th>
                  <th className="px-3 py-2 font-medium">ID Strategy</th>
                  <th className="px-3 py-2 font-medium">Signature</th>
                  <th className="px-3 py-2 font-medium">Payload Hash</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {corpusRows.map((row, idx) => (
                  <tr key={row.row_id ?? idx}>
                    <td className="px-3 py-2 font-mono">{row.intervention_id}</td>
                    <td className="px-3 py-2 font-mono">{row.estimator}</td>
                    <td className="px-3 py-2 font-mono">
                      {typeof row.lift === 'number' ? `${(row.lift * 100).toFixed(1)}%` : '—'}{' '}
                      [
                      {typeof row.lift_ci_lower === 'number'
                        ? `${(row.lift_ci_lower * 100).toFixed(1)}%`
                        : '—'}
                      ,{' '}
                      {typeof row.lift_ci_upper === 'number'
                        ? `${(row.lift_ci_upper * 100).toFixed(1)}%`
                        : '—'}
                      ]
                    </td>
                    <td className="px-3 py-2">
                      <Badge variant="outline" size="xs">
                        {row.identification_strategy ?? 'QUASI_EXPERIMENTAL'}
                      </Badge>
                    </td>
                    <td className="px-3 py-2">
                      <Badge variant={row.signature_verified ? 'success' : 'critical'} size="xs">
                        <KeyRound className="h-3 w-3 mr-1" />
                        {row.signature_verified ? 'Ed25519 Verified' : 'Unverified'}
                      </Badge>
                    </td>
                    <td className="px-3 py-2 font-mono text-text-muted">
                      {row.payload_hash ? `${row.payload_hash.slice(0, 14)}...` : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="text-body-sm text-text-muted">
            No Ed25519 signed CIO Corpus rows yet. Click &ldquo;Run Live Causal Analysis&rdquo; above after probing {activeBrand.name} to compute SCM/DML/Conformal and persist a signed row.
          </p>
        )}
      </Panel>

      {outcomes.length > 0 && (
        <Panel
          variant="outlined"
          density="comfortable"
          title="Active Measurement Windows & Candor Ledger"
          subtitle="Open and completed causal tracking horizons across AtlasCycle and pipeline runs"
        >
          <div className="divide-y divide-border">
            {outcomes.map((o, idx) => (
              <div
                key={o.outcomeId ?? o.id ?? idx}
                className="py-3 flex flex-wrap items-center justify-between gap-4 text-body-sm"
              >
                <div className="space-y-0.5 min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="font-medium text-text truncate">
                      Intervention Window:{' '}
                      <span className="font-mono text-body-xs">
                        {o.interventionId || o.outcomeId || o.id}
                      </span>
                    </p>
                    {o.isDrill && (
                      <Badge variant="outline" size="xs">
                        DRILL
                      </Badge>
                    )}
                    {o.brandName && (
                      <Badge variant="outline" size="xs">
                        {o.brandName}
                      </Badge>
                    )}
                  </div>
                  <p className="text-body-xs text-text-muted">
                    {o.candorMicrocopy ||
                      'measurement window open — awaiting post-merge observation horizon'}
                  </p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <Badge variant="outline" size="xs">
                    {o.identificationStrategy ?? 'QUASI_EXPERIMENTAL'}
                  </Badge>
                  <Badge
                    variant={
                      o.status?.includes('QUARANTINED')
                        ? 'critical'
                        : o.status?.includes('SIGNED')
                          ? 'success'
                          : 'outline'
                    }
                    size="xs"
                  >
                    {o.status ?? 'WINDOW_OPEN'}
                  </Badge>
                  <Badge variant="success" size="xs">
                    Mention Rate {o.visibilityScore ?? 0}% · n={o.sampleCount ?? 0}
                  </Badge>
                </div>
              </div>
            ))}
          </div>
        </Panel>
      )}

      {/* F8 AI-Referral Pixel Attribution (Conservative Lower Bound) */}
      <Panel
        variant="outlined"
        density="comfortable"
        title="AI-Referral Attribution (F8 Pixel — Conservative Lower Bound)"
        subtitle="Zero-PII, zero-cookie first-party referral telemetry across AI answer engines"
        actions={
          <Button variant="secondary" size="sm" onClick={() => { window.location.href = '/settings'; }}>
            {pixelQuery.data?.verified ? 'Manage Pixel' : 'Install & Test Pixel'}
          </Button>
        }
      >
        <div className="space-y-4">
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            <CandorStat
              label="AI-Attributed Referrals"
              value={pixelQuery.data?.totalAiReferrals ?? 0}
              honesty={pixelQuery.data?.verified ? 'high' : 'low'}
              honestyDetail={['Lower bound — only explicit AI referrer or UTM sessions counted']}
            />
            <CandorStat
              label="Direct AI Referrer (HIGH)"
              value={pixelQuery.data?.highConfidenceCount ?? 0}
              honesty="high"
              honestyDetail={['Exact AI host match (chatgpt.com, perplexity.ai, gemini.google.com, claude.ai, grok.com)']}
            />
            <CandorStat
              label="UTM Tagged Fallback (MED)"
              value={pixelQuery.data?.mediumConfidenceCount ?? 0}
              honesty="medium"
              honestyDetail={['utm_source attribute when referrer header absent']}
            />
            <CandorStat
              label="Stripped / Unattributed"
              value={pixelQuery.data?.unattributedCount ?? 0}
              honesty="medium"
              honestyDetail={['Excluded from AI referral numerator; never over-claimed']}
            />
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-body-xs">
            <div className="p-3 rounded-lg border border-border bg-surface-muted/40 space-y-2">
              <div className="font-medium text-text">Attributed Referrals by AI Surface</div>
              <div className="flex flex-wrap gap-2">
                {['CHATGPT', 'PERPLEXITY', 'GEMINI', 'CLAUDE', 'GROK'].map((surface) => (
                  <Badge key={surface} variant="outline" size="xs">
                    {surface}: {pixelQuery.data?.bySurface?.[surface] ?? 0}
                  </Badge>
                ))}
              </div>
            </div>
            <div className="p-3 rounded-lg border border-border bg-surface-muted/40 space-y-2">
              <div className="font-medium text-text">Top AI-Referred Landing Paths</div>
              {pixelQuery.data?.topLandingPaths && pixelQuery.data.topLandingPaths.length > 0 ? (
                <div className="flex flex-wrap gap-2 font-mono">
                  {pixelQuery.data.topLandingPaths.map((p) => (
                    <span key={p.path} className="px-2 py-0.5 rounded bg-surface border border-border">
                      {p.path} ({p.count})
                    </span>
                  ))}
                </div>
              ) : (
                <p className="text-text-muted">No AI-referred landing paths recorded yet.</p>
              )}
            </div>
          </div>

          <p className="text-body-xs text-text-muted border-t border-border pt-3">
            <strong className="text-text">Candor Disclosure:</strong>{' '}
            {pixelQuery.data?.candorNotice ??
              'Conservative lower bound: AI engines frequently strip HTTP referrers or answer without clicks. Mention-rate lift remains the MVP north star; revenue attribution is intentionally excluded.'}
          </p>
        </div>
      </Panel>
    </div>
  );
}
