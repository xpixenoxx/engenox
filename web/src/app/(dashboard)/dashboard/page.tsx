// web/src/app/(dashboard)/dashboard/page.tsx
// Main Engenox Dashboard overview — 6-service Spine health, AtlasCycle, live Autonomy Dial, and Candor provenance.

'use client';

import * as React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  DEFAULT_BRAND_CARD,
  buildDefaultBuyerQueries,
  fetchBrandCardFromKG,
  loadBrandCard,
  type BrandCardProfile,
} from '@/lib/brand-card-storage';
import { fetchCompetitorStateFromKG, loadTrackedCompetitors } from '@/lib/competitor-benchmark';
import { selectLatestCycleProbes } from '@/lib/probe-window';
import { useEventStream, type SseConnectionState, type UseEventStreamResult } from '@/lib/events/use-event-stream';
import type { DialStatePayload } from '@/components/InterventionActionControls';
import {
  Badge,
  Button,
  CandorStat,
  DialSliderCard,
  EmptyStates,
  Panel,
  type DialPosition,
} from '@engenox/design-system';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  KeyRound,
  Loader2,
  Lock,
  Play,
  Server,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';

interface ProbeRecord {
  id?: string;
  cycleId?: string;
  surface?: string;
  mode?: string;
  query?: string;
  brandName?: string;
  brandWebsite?: string;
  cited?: boolean;
  crawlReady?: boolean;
  confidence?: number;
  observedAt?: string;
}

interface ProposalRecord {
  id?: string;
  title?: string;
  status?: string;
  conflictType?: string;
  prUrl?: string;
  allowListGlob?: string;
  cedarAudit?: string[];
  diffReview?: { blocked?: boolean };
  manifest?: { signatureVerified?: boolean; rollbackHash?: string };
  mergeCommitSha?: string;
  rolledBackAt?: string;
  createdAt?: string;
}

interface OutcomeRecord {
  id?: string;
  visibilityScore?: number;
  ate?: number;
  ateCiLower?: number;
  ateCiUpper?: number;
  ciLower?: number;
  ciUpper?: number;
  sampleCount?: number;
  candorMicrocopy?: string;
  contrarianBlock?: string[];
  status?: string;
}

interface CycleStatusResponse {
  phase?: string;
  currentActivity?: string;
  completedSurfaces?: string[];
  errorMessage?: string;
  live?: boolean;
  error?: string;
}

interface SystemStatusResponse {
  checkedAt?: string;
  allHealthy?: boolean;
  healthyCount?: number;
  totalCount?: number;
  services?: Record<
    string,
    {
      key: string;
      name: string;
      healthy: boolean;
      details?: Record<string, unknown> | null;
      error?: string;
    }
  >;
}

const CYCLE_STEPS = [
  { key: 'PERCEPTION_RUNNING', label: '1. Perception Probes' },
  { key: 'DECISION_RUNNING', label: '2. Conflict & Decision' },
  { key: 'ACTION_RUNNING', label: '3. Co-Pilot PR Action' },
  { key: 'MEASUREMENT_RUNNING', label: '4. Causal Measurement' },
] as const;

const PHASE_ORDER: Record<string, number> = {
  PERCEPTION_RUNNING: 0,
  DECISION_RUNNING: 1,
  ACTION_RUNNING: 2,
  MEASUREMENT_RUNNING: 3,
  COMPLETED: 4,
};

const SPINE_ORDER = [
  'controlPlane',
  'perception',
  'gateway',
  'decision',
  'action',
  'measurement',
] as const;

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) {
    throw new Error(`Request failed (${res.status})`);
  }
  return res.json() as Promise<T>;
}

function SseStatusBadge({ state }: { state: SseConnectionState }) {
  const variant = state === 'live' ? 'success' : state === 'connecting' ? 'outline' : 'warning';
  const label =
    state === 'live'
      ? 'SSE Live'
      : state === 'connecting'
        ? 'SSE Connecting'
        : state === 'reconnecting'
          ? 'SSE Reconnecting'
          : 'SSE Paused';
  return (
    <Badge variant={variant} size="xs">
      {label}
    </Badge>
  );
}

function SpineHealthStrip({ connectionState }: { connectionState: SseConnectionState }) {
  const statusQuery = useQuery({
    queryKey: ['system-status'],
    queryFn: () => fetchJson<SystemStatusResponse>('/api/system/status'),
    staleTime: 15_000,
  });

  const servicesMap = statusQuery.data?.services ?? {};
  const healthyCount = statusQuery.data?.healthyCount ?? 0;
  const totalCount = statusQuery.data?.totalCount ?? 6;
  const gatewayRouting = (servicesMap.gateway?.details?.routing ?? null) as
    | { mode?: string; crossFamilyCritiqueReady?: boolean; activeProviders?: string[] }
    | null;

  return (
    <Panel
      variant="outlined"
      density="compact"
      title={
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Server className="h-4 w-4 text-brand" />
            <span className="text-body-sm font-semibold">Closed-Loop Spine Health</span>
            <Badge
              variant={healthyCount === totalCount ? 'success' : healthyCount > 0 ? 'warning' : 'critical'}
              size="xs"
            >
              {healthyCount}/{totalCount} Online
            </Badge>
            <SseStatusBadge state={connectionState} />
          </div>
          {gatewayRouting && (
            <div className="flex items-center gap-1.5 text-body-xs">
              <Badge variant="outline" size="xs">
                Gateway: {gatewayRouting.mode ?? 'configured'} ({(gatewayRouting.activeProviders ?? []).join(' + ') || 'local'})
              </Badge>
              <Badge
                variant={gatewayRouting.crossFamilyCritiqueReady ? 'success' : 'warning'}
                size="xs"
              >
                {gatewayRouting.crossFamilyCritiqueReady ? 'Cross-Family Critique Ready' : 'Same-Family Fallback'}
              </Badge>
            </div>
          )}
        </div>
      }
    >
      <div className="flex flex-wrap items-center gap-2 pt-1">
        {SPINE_ORDER.map((key) => {
          const svc = servicesMap[key];
          const ok = Boolean(svc?.healthy);
          return (
            <Badge
              key={key}
              variant={statusQuery.isLoading ? 'outline' : ok ? 'success' : 'critical'}
              size="xs"
            >
              {svc?.name ?? key}: {statusQuery.isLoading ? 'checking' : ok ? 'OK' : svc?.error ?? 'offline'}
            </Badge>
          );
        })}
      </div>
    </Panel>
  );
}

function PerceptionSummary({
  activeWorkflowId,
  onWorkflowStarted,
  sse,
}: {
  activeWorkflowId: string;
  onWorkflowStarted: (workflowId: string) => void;
  sse: UseEventStreamResult;
}) {
  const queryClient = useQueryClient();
  const [activeBrand, setActiveBrand] = React.useState<BrandCardProfile>(DEFAULT_BRAND_CARD);
  const [competitorCount, setCompetitorCount] = React.useState<number>(0);
  const lastRefreshedPhaseRef = React.useRef<string>('');

  React.useEffect(() => {
    let active = true;
    setActiveBrand(loadBrandCard());
    setCompetitorCount(loadTrackedCompetitors().length);

    void Promise.all([fetchBrandCardFromKG(), fetchCompetitorStateFromKG()]).then(
      ([cardRes, compRes]) => {
        if (!active) return;
        setActiveBrand(cardRes.profile);
        setCompetitorCount(compRes.competitors.length);
      },
    );

    return () => {
      active = false;
    };
  }, []);

  const perceptionQuery = useQuery({
    queryKey: ['perception'],
    queryFn: () => fetchJson<{ probes: ProbeRecord[]; live: boolean; error?: string }>('/api/perception'),
  });

  const reportQuery = useQuery({
    queryKey: ['report'],
    queryFn: () =>
      fetchJson<{
        outcomes: OutcomeRecord[];
        corpusRows?: unknown[];
        live: boolean;
        error?: string;
      }>('/api/report'),
  });

  const cycleStatusQuery = useQuery({
    queryKey: ['atlas-cycle-status', activeWorkflowId],
    queryFn: () =>
      fetchJson<CycleStatusResponse>(
        `/api/cycles?workflowId=${encodeURIComponent(activeWorkflowId)}`,
      ),
    enabled:
      Boolean(activeWorkflowId) &&
      (sse.connectionState === 'reconnecting' || sse.connectionState === 'closed'),
  });

  const matchingSseCycle =
    sse.cyclePhase?.workflowId === activeWorkflowId ? sse.cyclePhase : null;
  const currentPhase = matchingSseCycle?.phase ?? cycleStatusQuery.data?.phase ?? '';
  const currentErrorMessage =
    matchingSseCycle?.errorMessage ?? cycleStatusQuery.data?.errorMessage ?? '';
  const isCycleRunning =
    Boolean(activeWorkflowId) &&
    currentPhase !== 'COMPLETED' &&
    currentPhase !== 'FAILED' &&
    currentPhase !== 'CANCELLED' &&
    !cycleStatusQuery.isError;

  React.useEffect(() => {
    if (!currentPhase || currentPhase === lastRefreshedPhaseRef.current) {
      return;
    }
    lastRefreshedPhaseRef.current = currentPhase;
    void queryClient.invalidateQueries({ queryKey: ['perception'] });
    void queryClient.invalidateQueries({ queryKey: ['conflicts'] });
    void queryClient.invalidateQueries({ queryKey: ['interventions'] });
    void queryClient.invalidateQueries({ queryKey: ['report'] });
    void queryClient.invalidateQueries({ queryKey: ['dial'] });
    void queryClient.invalidateQueries({ queryKey: ['system-status'] });
  }, [currentPhase, queryClient]);

  const runCycleMutation = useMutation({
    mutationFn: async () => {
      const [cardRes, compRes] = await Promise.all([
        fetchBrandCardFromKG(),
        fetchCompetitorStateFromKG(),
      ]);
      const latestBrand = cardRes.profile;
      const competitors = compRes.competitors;
      setActiveBrand(latestBrand);
      setCompetitorCount(competitors.length);

      const competitorNames = competitors.map((c) => c.name);
      const buyerQueries =
        latestBrand.buyerQueries.length > 0
          ? latestBrand.buyerQueries
          : buildDefaultBuyerQueries(latestBrand, competitorNames);

      const res = await fetch('/api/cycles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          surfaceIds: ['CHATGPT', 'PERPLEXITY', 'GEMINI'],
          brandCardOverride: {
            ...latestBrand,
            buyerQueries,
            competitors: competitors.map((c) => ({
              name: c.name,
              website: c.website,
              industry: c.industry,
            })),
          },
        }),
      });
      const data = (await res.json()) as { workflowId?: string; error?: string };
      if (!res.ok) {
        throw new Error(data.error ?? 'Failed to start Atlas cycle');
      }
      return data;
    },
    onSuccess: (data) => {
      lastRefreshedPhaseRef.current = '';
      if (data.workflowId) {
        onWorkflowStarted(data.workflowId);
      }
      void queryClient.invalidateQueries({ queryKey: ['perception'] });
      void queryClient.invalidateQueries({ queryKey: ['conflicts'] });
      void queryClient.invalidateQueries({ queryKey: ['interventions'] });
      void queryClient.invalidateQueries({ queryKey: ['report'] });
      void queryClient.invalidateQueries({ queryKey: ['dial'] });
    },
  });

  const probes = perceptionQuery.data?.probes ?? [];
  const probeWindow = React.useMemo(
    () =>
      selectLatestCycleProbes(probes, {
        name: activeBrand.name,
        website: activeBrand.website,
      }),
    [probes, activeBrand.name, activeBrand.website],
  );
  const currentCycleProbes = probeWindow.latestCycleProbes;
  const liveAiProbes = currentCycleProbes.filter((p) => p.mode === 'live_api');
  const fallbackProbes = currentCycleProbes.filter((p) => p.mode !== 'live_api');
  const outcomes = reportQuery.data?.outcomes ?? [];
  const corpusCount = reportQuery.data?.corpusRows?.length ?? 0;
  const latestOutcome = outcomes[0];
  const citedCount = liveAiProbes.filter((p) => p.cited).length;
  const citationRate =
    liveAiProbes.length > 0 ? Math.round((citedCount / liveAiProbes.length) * 100) : null;
  const visibilityScore =
    typeof latestOutcome?.visibilityScore === 'number'
      ? Math.round(latestOutcome.visibilityScore)
      : citationRate !== null
        ? citationRate
        : 0;
  const rawVisCiLower =
    typeof latestOutcome?.ciLower === 'number'
      ? latestOutcome.ciLower
      : Math.max(0, visibilityScore - 10);
  const rawVisCiUpper =
    typeof latestOutcome?.ciUpper === 'number'
      ? latestOutcome.ciUpper
      : Math.min(100, visibilityScore + 10);
  const visCiLower =
    rawVisCiLower >= rawVisCiUpper ? Math.max(0, visibilityScore - 8) : rawVisCiLower;
  const visCiUpper =
    rawVisCiLower >= rawVisCiUpper
      ? Math.min(100, Math.max(visCiLower + 8, visibilityScore + 8))
      : rawVisCiUpper;
  const latestAte =
    typeof latestOutcome?.ate === 'number'
      ? `${latestOutcome.ate >= 0 ? '+' : ''}${(latestOutcome.ate * 100).toFixed(1)}%`
      : '0.0%';
  const rawAteCiLower =
    typeof latestOutcome?.ateCiLower === 'number' ? Math.round(latestOutcome.ateCiLower * 100) : -8;
  const rawAteCiUpper =
    typeof latestOutcome?.ateCiUpper === 'number' ? Math.round(latestOutcome.ateCiUpper * 100) : 8;
  const ateCenterPct =
    typeof latestOutcome?.ate === 'number' ? Math.round(latestOutcome.ate * 100) : 0;
  const ateCiLower = rawAteCiLower >= rawAteCiUpper ? ateCenterPct - 8 : rawAteCiLower;
  const ateCiUpper = rawAteCiLower >= rawAteCiUpper ? ateCenterPct + 8 : rawAteCiUpper;

  const servicesLive = Boolean(perceptionQuery.data?.live || reportQuery.data?.live);
  const currentStepIdx = PHASE_ORDER[currentPhase] ?? -1;
  const topContrarian = latestOutcome?.contrarianBlock?.[0];

  return (
    <Panel
      variant="outlined"
      density="comfortable"
      title="Perception & Visibility Summary"
      subtitle="MVP AI answer-engine telemetry across ChatGPT, Perplexity, and Gemini (Claude & Grok in Phase 1.5)"
      actions={
        <div className="flex items-center gap-2">
          <SseStatusBadge state={sse.connectionState} />
          <Badge variant={servicesLive ? 'success' : 'warning'} size="sm">
            {servicesLive ? 'Services Live' : 'Local Preview'}
          </Badge>
          <Button
            variant="primary"
            size="sm"
            onClick={() => runCycleMutation.mutate()}
            disabled={runCycleMutation.isPending || isCycleRunning}
          >
            {runCycleMutation.isPending || isCycleRunning ? (
              <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />
            ) : (
              <Play className="h-3.5 w-3.5 mr-1.5" />
            )}
            {runCycleMutation.isPending
              ? 'Starting Cycle...'
              : isCycleRunning
                ? 'Cycle Running...'
                : 'Run Atlas Cycle'}
          </Button>
        </div>
      }
    >
      {sse.degradationAlert?.active && (
        <div className="rounded-md border border-critical/40 bg-critical/10 px-3 py-2.5 text-body-xs text-text flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 text-critical shrink-0" />
            <span>
              <strong className="text-critical">Live Degradation Alert:</strong>{' '}
              {sse.degradationAlert.reason ||
                'Autonomy demotion or quarantined causal window detected on stream.'}
            </span>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            <a href="/interventions" className="text-brand hover:underline font-medium">
              Review Dial Ledger
            </a>
            <a href="/report" className="text-brand hover:underline font-medium">
              Inspect Quarantine
            </a>
          </div>
        </div>
      )}
      {activeWorkflowId && (
        <div className="rounded-md border border-border bg-surface-muted/40 p-3 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-body-xs">
            <div className="flex items-center gap-2">
              {currentPhase === 'COMPLETED' ? (
                <CheckCircle2 className="h-4 w-4 text-success shrink-0" />
              ) : currentPhase === 'FAILED' || cycleStatusQuery.isError ? (
                <AlertTriangle className="h-4 w-4 text-warning shrink-0" />
              ) : (
                <Loader2 className="h-4 w-4 text-brand animate-spin shrink-0" />
              )}
              <span className="font-medium text-text">
                {currentPhase === 'COMPLETED'
                  ? 'Atlas Cycle Completed — probes, conflicts, Co-Pilot PRs, and measurement windows updated'
                  : currentPhase === 'FAILED'
                    ? `Atlas Cycle Failed: ${currentErrorMessage || 'check Temporal worker logs'}`
                    : `Running Atlas Cycle (${currentPhase || 'STARTING'})`}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <Badge variant="outline" size="xs">
                {sse.connectionState === 'live' ? 'Live SSE stream' : 'Fallback check'}
              </Badge>
              <span className="font-mono text-text-muted text-[11px]">{activeWorkflowId}</span>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            {CYCLE_STEPS.map((step, idx) => {
              const isDone = currentPhase === 'COMPLETED' || currentStepIdx > idx;
              const isActive = currentPhase === step.key;
              return (
                <div
                  key={step.key}
                  className={`rounded border px-2.5 py-1.5 text-body-xs flex items-center justify-between ${
                    isDone
                      ? 'border-success/40 bg-success/10 text-success font-medium'
                      : isActive
                        ? 'border-brand/50 bg-brand/10 text-text font-medium'
                        : 'border-border bg-surface text-text-muted'
                  }`}
                >
                  <span>{step.label}</span>
                  {isDone ? (
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                  ) : isActive ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {runCycleMutation.isError && (
        <div className="rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-body-xs text-warning">
          {runCycleMutation.error instanceof Error ? runCycleMutation.error.message : 'Unable to start cycle'}
        </div>
      )}

      <div className="rounded-md border border-border bg-surface-muted/40 px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-body-xs">
        <span className="text-text-muted">
          Target Brand: <strong className="text-text">{activeBrand.name}</strong> ({activeBrand.website}) ·{' '}
          <strong className="text-text">{activeBrand.buyerQueries.length}</strong> buyer queries ·{' '}
          <strong className="text-text">{competitorCount}</strong> tracked competitors
        </span>
        <div className="flex items-center gap-3">
          <a href="/competitors" className="text-brand hover:underline font-medium">
            Manage Competitors
          </a>
          <a href="/brand-card" className="text-brand hover:underline font-medium">
            Edit Brand Card &amp; Queries
          </a>
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <CandorStat
          label="Live AI Mention Rate"
          value={visibilityScore}
          unit="%"
          ci={{ lower: visCiLower, upper: visCiUpper, level: 0.9 }}
          honesty={liveAiProbes.length >= 20 ? 'high' : liveAiProbes.length > 0 ? 'medium' : 'low'}
          honestyDetail={[
            latestOutcome?.candorMicrocopy
              ? latestOutcome.candorMicrocopy
              : liveAiProbes.length > 0 && liveAiProbes.length < 20
                ? `Preliminary CI (n=${liveAiProbes.length} live probes in latest cycle < 20) — crawl-fallback checks excluded.`
                : liveAiProbes.length > 0
                  ? `Derived from ${liveAiProbes.length} live AI observations in latest cycle (90% CI).`
                  : 'No live AI observations in latest cycle yet — crawl-fallback checks excluded.',
          ]}
        />
        <CandorStat
          label="Causal Lift (ATE)"
          value={latestAte}
          ci={{ lower: ateCiLower, upper: ateCiUpper, level: 0.9 }}
          honesty={corpusCount > 0 ? 'high' : 'medium'}
          honestyDetail={[
            `n=${latestOutcome?.sampleCount ?? liveAiProbes.length} live samples · ${corpusCount} Ed25519 corpus row(s)`,
          ]}
        />
        <CandorStat
          label="Citation Rate"
          value={citationRate !== null ? `${citationRate}%` : 'N/A'}
          honesty={liveAiProbes.length > 0 ? 'high' : 'low'}
          honestyDetail={[
            liveAiProbes.length > 0
              ? `${citedCount} of ${liveAiProbes.length} live AI probe(s) in latest cycle cited canonical brand sources (${fallbackProbes.length} crawl-fallback check(s) excluded).`
              : `0 live AI probes in latest cycle (${fallbackProbes.length} crawl-readiness fallback check(s) excluded to prevent inflation).`,
          ]}
        />
        <CandorStat
          label="Latest Cycle Probes"
          value={currentCycleProbes.length}
          honesty="high"
          honestyDetail={[
            `${liveAiProbes.length} live AI · ${fallbackProbes.length} crawl-readiness fallback in latest cycle (${probeWindow.totalBrandProbes} total across ${probeWindow.cycleCount} cycle(s) retained in history${probeWindow.excludedCompetitorProbes > 0 ? `; ${probeWindow.excludedCompetitorProbes} competitor probe(s) excluded` : ''}).`,
          ]}
        />
      </div>

      {topContrarian && (
        <div className="rounded-md border border-warning/30 bg-warning/5 px-3 py-2 text-body-xs text-text-muted flex items-start gap-2">
          <AlertTriangle className="h-3.5 w-3.5 text-warning mt-0.5 shrink-0" />
          <span>
            <strong className="text-text">Contrarian Note:</strong> {topContrarian}
          </span>
        </div>
      )}

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-2">
        <Button variant="secondary" size="sm" onClick={() => (window.location.href = '/perception')}>
          Perception <ArrowRight className="h-3.5 w-3.5 ml-1" />
        </Button>
        <Button data-testid="conflicts-count" variant="secondary" size="sm" onClick={() => (window.location.href = '/conflicts')}>
          Conflicts <ArrowRight className="h-3.5 w-3.5 ml-1" />
        </Button>
        <Button data-testid="interventions-count" variant="secondary" size="sm" onClick={() => (window.location.href = '/interventions')}>
          Interventions <ArrowRight className="h-3.5 w-3.5 ml-1" />
        </Button>
        <Button variant="secondary" size="sm" onClick={() => (window.location.href = '/report')}>
          Candor Report <ArrowRight className="h-3.5 w-3.5 ml-1" />
        </Button>
      </div>
    </Panel>
  );
}

function AutonomyDialSection() {
  const queryClient = useQueryClient();
  const [dryRunMode, setDryRunMode] = React.useState<boolean>(true);
  const [dialFeedback, setDialFeedback] = React.useState<{
    kind: 'info' | 'warning' | 'error';
    message: string;
  } | null>(null);

  const dialQuery = useQuery({
    queryKey: ['dial'],
    queryFn: () => fetchJson<DialStatePayload>('/api/dial'),
  });

  const dialMutation = useMutation({
    mutationFn: async (targetPos: DialPosition) => {
      const action =
        targetPos > 1 ? 'escalate' : targetPos === 0 ? 'demote' : 'propose';
      const dialLevel =
        targetPos === 0
          ? 'read'
          : targetPos === 1
            ? 'propose'
            : targetPos === 2
              ? 'execute_with_approval'
              : 'autonomous';

      const res = await fetch('/api/dial', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action,
          blastRadius: 'single_page',
          dialLevel,
        }),
      });
      const json = (await res.json()) as {
        decision?: string;
        reasons?: string[];
        error?: string;
      };
      if (!res.ok) {
        throw new Error(json.error ?? 'Dial gate request failed');
      }
      return json;
    },
    onSuccess: (data) => {
      void queryClient.invalidateQueries({ queryKey: ['dial'] });
      const reasons = (data.reasons ?? []).filter(Boolean).join(' · ');
      if (data.decision === 'deny') {
        setDialFeedback({
          kind: 'warning',
          message: `Escalation denied by 3-Axis + Cedar Gate: ${reasons || '0/3 empirical axes cleared'}`,
        });
      } else {
        setDialFeedback({
          kind: 'info',
          message: `Dial Ledger appended: ${reasons || 'Cedar permit'}`,
        });
      }
    },
    onError: (err) => {
      setDialFeedback({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Dial gate error',
      });
    },
  });

  const rawPos = dialQuery.data?.currentDialPosition ?? 1;
  const dialPos = Math.min(3, Math.max(0, rawPos)) as DialPosition;
  const threeAxis = dialQuery.data?.threeAxis;
  const demoteOnAlert = dialQuery.data?.demoteOnAlert;
  const failedAxes: number[] = [];
  if (threeAxis) {
    if (!threeAxis.calibrationCoverage) failedAxes.push(0);
    if (!threeAxis.humanApprovalRate) failedAxes.push(1);
    if (!threeAxis.pooledOverlap) failedAxes.push(2);
  }
  const demotionAlertProp = demoteOnAlert?.active
    ? {
        active: true,
        axes: failedAxes.length > 0 ? failedAxes : [0, 1, 2],
        reason: demoteOnAlert.reason || 'Automatic demotion triggered',
      }
    : undefined;

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
      <div className="space-y-3">
        <DialSliderCard
          value={dialPos}
          onChange={(nextPos) => dialMutation.mutate(nextPos)}
          axisStatus={{
            calibrationCleared: Boolean(threeAxis?.calibrationCoverage),
            humanApprovalCleared: Boolean(threeAxis?.humanApprovalRate),
            pooledOverlapCleared: Boolean(threeAxis?.pooledOverlap),
          }}
          maxAllowedLevel={1}
          allowDenialProbe={true}
          dryRunMode={dryRunMode}
          onDryRunToggle={setDryRunMode}
          disabled={dialMutation.isPending}
          {...(demotionAlertProp ? { demotionAlert: demotionAlertProp } : {})}
        />
        {dialFeedback && (
          <div
            className={`p-2.5 rounded-md border text-body-xs ${
              dialFeedback.kind === 'error'
                ? 'bg-critical/10 border-critical/20 text-critical'
                : dialFeedback.kind === 'warning'
                  ? 'bg-warning/10 border-warning/20 text-warning'
                  : 'bg-brand/10 border-brand/20 text-text'
            }`}
          >
            {dialFeedback.message}
          </div>
        )}
      </div>

      <Panel
        variant="outlined"
        density="comfortable"
        title="Live Autonomy Governance & Dial Ledger"
        subtitle="Backed by ActionService (:9091) Cedar two-pass gate + 3-axis watchdog"
        actions={
          <Badge variant={dialQuery.data?.live ? 'success' : 'warning'} size="xs">
            <Lock className="h-3 w-3 mr-1" />
            {dialQuery.data?.live ? 'Zero LLMs · Live' : 'Offline Fallback'}
          </Badge>
        }
      >
        <div className="space-y-3 text-body-sm text-text-muted">
          <div className="flex items-start gap-2.5">
            <ShieldCheck className="h-4 w-4 text-accent mt-0.5 shrink-0" />
            <span>
              Dial level:{' '}
              <strong className="text-text font-mono">
                {dialQuery.data?.currentDialLevel ?? 'propose'}
              </strong>{' '}
              ({threeAxis?.axesCleared ?? 0}/3 empirical axes cleared)
            </span>
          </div>

          <div className="flex flex-wrap gap-1.5">
            <Badge variant={threeAxis?.calibrationCoverage ? 'success' : 'critical'} size="xs">
              Calibration: {threeAxis?.calibrationCoverage ? 'PASS' : 'FAIL'}
            </Badge>
            <Badge variant={threeAxis?.humanApprovalRate ? 'success' : 'critical'} size="xs">
              Human Approval: {threeAxis?.humanApprovalRate ? 'PASS' : 'FAIL'}
            </Badge>
            <Badge variant={threeAxis?.pooledOverlap ? 'success' : 'critical'} size="xs">
              Pooled Overlap: {threeAxis?.pooledOverlap ? 'PASS' : 'FAIL'}
            </Badge>
          </div>

          {dialQuery.data?.ledger && dialQuery.data.ledger.length > 0 && (
            <div className="space-y-1 pt-1 border-t border-border">
              <div className="text-body-xs font-medium text-text">Recent Dial Ledger Entries</div>
              {dialQuery.data.ledger.slice(0, 3).map((entry) => (
                <div
                  key={entry.id}
                  className="text-body-xs flex items-center justify-between gap-2"
                >
                  <span className="font-mono truncate">
                    {entry.action} ({entry.decision.toUpperCase()})
                  </span>
                  <span className="text-text-muted shrink-0">
                    {entry.axisCount}/3 · {new Date(entry.txTime).toLocaleTimeString()}
                  </span>
                </div>
              ))}
            </div>
          )}

          <div className="flex items-start gap-2.5">
            <Sparkles className="h-4 w-4 text-accent mt-0.5 shrink-0" />
            <span>
              Review conflicts and stage human-approved PRs; Engenox never auto-merges in Co-Pilot mode.
            </span>
          </div>
        </div>
        <div className="flex flex-wrap gap-2 pt-3">
          <Button variant="primary" size="sm" onClick={() => (window.location.href = '/conflicts')}>
            Inspect Conflicts
          </Button>
          <Button variant="secondary" size="sm" onClick={() => (window.location.href = '/interventions')}>
            Review Staged PRs
          </Button>
          <Button variant="secondary" size="sm" onClick={() => (window.location.href = '/consent')}>
            Surface Consent
          </Button>
        </div>
      </Panel>
    </div>
  );
}

function RecentActivity() {
  const interventionsQuery = useQuery({
    queryKey: ['interventions'],
    queryFn: () => fetchJson<{ proposals: ProposalRecord[]; live: boolean }>('/api/interventions'),
  });

  const proposals = interventionsQuery.data?.proposals ?? [];

  return (
    <Panel
      variant="outlined"
      density="comfortable"
      title="Recent Interventions & 6-Step Provenance"
      subtitle="Latest pull-request proposals with deterministic Action security verification"
      actions={
        <Button variant="ghost" size="sm" onClick={() => (window.location.href = '/interventions')}>
          View All
        </Button>
      }
    >
      {proposals.length === 0 ? (
        <EmptyStates.NoPerceptionData
          customPrimaryAction={{
            label: 'Run Probe',
            onClick: () => {
              window.location.href = '/perception';
            },
          }}
        />
      ) : (
        <div className="divide-y divide-border">
          {proposals.slice(0, 5).map((item, idx) => (
            <div key={item.id ?? idx} className="py-3 space-y-2">
              <div className="flex items-center justify-between gap-4">
                <div className="flex items-center gap-3 min-w-0">
                  <Activity className="h-4 w-4 text-accent shrink-0" />
                  <div className="min-w-0">
                    <p className="text-body-sm font-medium text-text truncate">
                      {item.title ?? `Intervention ${item.id ?? idx + 1}`}
                    </p>
                    <p className="text-body-xs text-text-muted truncate">
                      {item.conflictType ?? 'CONFLICT'} ·{' '}
                      {item.prUrl ? `${item.prUrl} · ` : ''}
                      {item.createdAt ? new Date(item.createdAt).toLocaleTimeString() : 'Recently'}
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <Badge
                    variant={
                      item.status === 'completed'
                        ? 'success'
                        : item.status === 'rolled_back' || item.status === 'rejected'
                          ? 'warning'
                          : 'outline'
                    }
                    size="xs"
                  >
                    {(item.status ?? 'PENDING').toUpperCase()}
                  </Badge>
                  {item.id && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => (window.location.href = `/interventions/${item.id}`)}
                    >
                      Open
                    </Button>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5 pl-7 text-body-xs">
                <Badge variant="outline" size="xs">1. Perception</Badge>
                <Badge variant="outline" size="xs">2. Decision (3 Seams)</Badge>
                <Badge variant={item.allowListGlob ? 'success' : 'outline'} size="xs">
                  3. Allow-list {item.allowListGlob ? `(${item.allowListGlob})` : ''}
                </Badge>
                <Badge variant={item.diffReview?.blocked ? 'critical' : 'success'} size="xs">
                  4. DiffReview (0 LLMs)
                </Badge>
                <Badge variant="outline" size="xs">
                  5. Cedar {item.cedarAudit && item.cedarAudit.length > 0 ? 'Permitted' : 'Propose'}
                </Badge>
                {item.manifest?.signatureVerified && (
                  <Badge variant="success" size="xs">
                    <KeyRound className="h-3 w-3 mr-1" />
                    6. Ed25519 Signed
                  </Badge>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </Panel>
  );
}

export default function DashboardPage() {
  const queryClient = useQueryClient();
  const [activeWorkflowId, setActiveWorkflowId] = React.useState<string>('');

  const invalidateDashboardQueries = React.useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['perception'] });
    void queryClient.invalidateQueries({ queryKey: ['conflicts'] });
    void queryClient.invalidateQueries({ queryKey: ['interventions'] });
    void queryClient.invalidateQueries({ queryKey: ['report'] });
    void queryClient.invalidateQueries({ queryKey: ['dial'] });
    void queryClient.invalidateQueries({ queryKey: ['system-status'] });
  }, [queryClient]);

  const sse = useEventStream({
    workflowId: activeWorkflowId || undefined,
    onCyclePhase: invalidateDashboardQueries,
    onProbePartial: () => {
      void queryClient.invalidateQueries({ queryKey: ['perception'] });
      void queryClient.invalidateQueries({ queryKey: ['conflicts'] });
    },
    onDegradationAlert: () => {
      void queryClient.invalidateQueries({ queryKey: ['dial'] });
      void queryClient.invalidateQueries({ queryKey: ['report'] });
    },
    onSpineHealth: () => {
      void queryClient.invalidateQueries({ queryKey: ['system-status'] });
    },
  });

  return (
    <div className="max-w-7xl mx-auto p-6 space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-display-sm font-bold text-text">Engenox Overview</h1>
          <p className="text-body-sm text-text-muted mt-1">
            Monitor AI visibility, adjudicate brand-truth conflicts, and ship verified interventions.
          </p>
        </div>
        <Button variant="primary" size="md" onClick={() => (window.location.href = '/perception')}>
          Open Perception Workbench
        </Button>
      </div>

      <SpineHealthStrip connectionState={sse.connectionState} />
      <PerceptionSummary
        activeWorkflowId={activeWorkflowId}
        onWorkflowStarted={setActiveWorkflowId}
        sse={sse}
      />
      <AutonomyDialSection />
      <RecentActivity />
    </div>
  );
}
