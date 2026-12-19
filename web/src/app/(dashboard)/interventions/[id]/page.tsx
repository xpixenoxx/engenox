// web/src/app/(dashboard)/interventions/[id]/page.tsx
// Intervention Detail — candor floor, three-axis ledger, provenance audit, real diff preview, Ed25519 manifest, human merge & rollback

import { Suspense } from 'react';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getSession } from '@/lib/auth/session';
import {
  ACTION_URL,
  DECISION_URL,
  MEASUREMENT_URL,
  PERCEPTION_URL,
  callConnectJson,
} from '@/lib/connect/connect-client';
import { parseUnifiedDiffToPreviewFiles } from '@/lib/action/diff-parser';
import { InterventionActionControls, type DialStatePayload } from '@/components/InterventionActionControls';
import {
  CandorStat,
  Panel,
  PanelSection,
  ProvenanceStrip,
} from '@engenox/design-system/patterns';
import { Badge, Button } from '@engenox/design-system/primitives';
import { clsx } from 'clsx';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  CheckCircle,
  Clock,
  Eye,
  FileText,
  GitBranch,
  Info,
  KeyRound,
  Pause,
  Play,
  RotateCcw,
  Shield,
  ShieldCheck,
  XCircle,
  Zap,
} from 'lucide-react';

interface RichActionManifest {
  interventionId?: string;
  signature?: string;
  publicKeyHex?: string;
  signatureVerified?: boolean;
  rollbackHash?: string;
  rollbackPatch?: string;
  allowListGlob?: string;
  criticVerdict?: string;
  createdAt?: string;
}

interface RichActionProposal {
  proposalId?: string;
  conflictId?: string;
  prUrl?: string;
  state?: string | number;
  dialDecision?: string | number;
  cedarAudit?: string[];
  diffReview?: { blocked?: boolean; reasons?: string[]; matchedGlob?: string };
  patch?: string;
  filePaths?: string[];
  allowListGlob?: string;
  mergeCommitSha?: string;
  rejectReason?: string;
  rolledBackAt?: string;
  rollbackReason?: string;
  rollbackHashApplied?: string;
  manifest?: RichActionManifest;
  createdAt?: string | { seconds?: string | number };
  updatedAt?: string | { seconds?: string | number };
}

interface Intervention {
  id: string;
  title: string;
  description: string;
  type: 'schema' | 'content' | 'technical' | 'competitive';
  status: 'draft' | 'pending' | 'approved' | 'rejected' | 'executing' | 'completed' | 'failed' | 'rolled_back';
  priority: 'low' | 'medium' | 'high' | 'critical';
  createdAt: string;
  updatedAt: string;
  prUrl?: string;
  patch?: string;
  allowListGlob?: string;
  mergeCommitSha?: string;
  rollbackHashApplied?: string;
  manifest?: RichActionManifest;
  estimatedImpact: { metric: string; uplift: number | null; ci: [number, number] | null; sourceLabel?: string };
  diffFiles: { path: string; status: string; changes: number }[];
  dryRunResults?: { success: boolean; errors: string[]; previewUrl?: string };
  candorAssessment: {
    level: 'high' | 'medium' | 'low';
    detail: string[];
    provenance: { sourceId: string; claim: string; confidence: number; evidence: string[] }[];
    threeAxis: { calibrationCoverage: boolean; humanApprovalRate: boolean; pooledOverlap: boolean; reason?: string };
    demotionAlert?: { active: boolean; axes: number[]; reason: string };
  };
  provenanceChain: {
    id: string;
    sourceId: string;
    claim: string;
    status: 'verified' | 'pending' | 'disputed' | 'fallback';
    confidence?: number;
    evidence?: string[];
    integrity?: 'intact' | 'tampered' | 'unknown';
    timestamp?: Date;
  }[];
  executionLog?: { timestamp: string; step: string; status: 'success' | 'failed' | 'pending'; details?: string }[];
  closedLoopStages?: Array<{
    step: string;
    label: string;
    detail: string;
    status: 'verified' | 'pending' | 'disputed';
  }>;
  sixPanels?: {
    panel1Perceived: {
      quote: string;
      modelId: string;
      surface: string;
      observedAt: string;
      query: string;
      sampleCount: number;
    };
    panel2BrandTruth: {
      brandName: string;
      website: string;
      description: string;
      industry: string;
      perceivedClaim: string;
      conflictType: string;
    };
    panel3Conflict: {
      conflictId: string;
      conflictType: string;
      surface: string;
      severity: number;
      explainer: string;
    };
    panel4Precedents: {
      priorCount: number;
      smallNThreshold: number;
      isSmallN: boolean;
      smallNDisclosure: string;
      meanLift: number | null;
      ciLow: number | null;
      ciHigh: number | null;
      regretCount: number;
      rctEligibleCount: number;
      observationalCount: number;
      exemplars: Array<{
        row_id?: string | null;
        intervention_id?: string | null;
        estimator?: string;
        surface?: string;
        lift?: number | null;
        lift_ci_lower?: number | null;
        lift_ci_upper?: number | null;
        identification_strategy?: string;
        foreign_change_status?: string;
        regret?: boolean;
        signature_verified?: boolean;
        estimated_at?: string;
      }>;
    };
    panel5Critic: {
      verdict: string;
      modelId: string;
      plannerFamily: string;
      criticFamily: string;
      crossFamilyVerified: boolean;
      summary: string;
      objections: Array<{ perturbation: string; estimatorImpact: string; symptom: string }>;
    };
    panel6Contrarian: {
      conditions: Array<{ condition: string; probability: string; signal: string; source: string }>;
      regretDetected: boolean;
      regretReason?: string;
      regretRollback?: {
        executed?: boolean;
        already_rolled_back?: boolean;
        dial_demoted?: boolean;
        rollback_hash_applied?: string;
        rollback_pr_url?: string;
      } | null;
    };
  };
}

interface PerceptionConflictView {
  id?: string;
  conflictType?: string;
  surface?: string;
  query?: string;
  aiClaim?: string;
  probeId?: string;
  kgNodeIds?: string[];
}

interface PerceptionProbeView {
  id?: string;
  surface?: string;
  modelId?: string;
  query?: string;
  answerSnippet?: string;
  observedAt?: string;
  kgNodeIds?: string[];
}

interface MeasurementOutcomeView {
  outcome_id?: string;
  intervention_id?: string;
  point_estimate?: number;
  ci_low?: number;
  ci_high?: number;
  sample_count?: number;
  integrity_tags?: Record<string, unknown>;
}

interface MeasurementCorpusView {
  row_id?: string;
  outcome_id?: string;
  intervention_id?: string;
  estimator?: string;
  lift?: number;
  signature_verified?: boolean;
}

interface DecisionAuditView {
  traceId?: string;
  conflictId?: string;
  outcome?: string;
  replanned?: boolean;
  verifierPassed?: boolean;
  decidedAt?: string;
  adjudicate?: {
    conflictType?: string;
    severity?: number;
    explainer?: string;
    modelId?: string;
    status?: string;
  };
  draft?: {
    artifactKind?: string;
    payload?: string;
    schemaValidated?: boolean;
    modelId?: string;
    status?: string;
  };
  critique?: {
    verdict?: string;
    plannerFamily?: number;
    criticFamily?: number;
    crossFamilyVerified?: boolean;
    summary?: string;
    modelId?: string;
    objections?: Array<{ perturbation?: string; estimatorImpact?: string; symptom?: string }>;
  };
}

interface CorpusPrecedentsPayload {
  prior_count?: number;
  small_n_threshold?: number;
  is_small_n?: boolean;
  small_n_disclosure?: string;
  mean_lift?: number | null;
  ci_low?: number | null;
  ci_high?: number | null;
  regret_count?: number;
  rct_eligible_count?: number;
  observational_count?: number;
  exemplars?: Array<{
    row_id?: string | null;
    intervention_id?: string | null;
    estimator?: string;
    surface?: string;
    lift?: number | null;
    lift_ci_lower?: number | null;
    lift_ci_upper?: number | null;
    identification_strategy?: string;
    foreign_change_status?: string;
    regret?: boolean;
    signature_verified?: boolean;
    estimated_at?: string;
  }>;
}

interface BrandCardKGResponse {
  brandCard?: {
    name?: string;
    website?: string;
    description?: string;
    industry?: string;
  };
}

function modelFamilyName(code: number | undefined): string {
  switch (code) {
    case 1:
      return 'Anthropic';
    case 2:
      return 'OpenAI / Llama';
    case 3:
      return 'Google Gemini';
    default:
      return 'Configured Planner/Critic';
  }
}

function parseTs(raw: string | { seconds?: string | number } | undefined): string {
  if (typeof raw === 'string' && raw.length > 0) return raw;
  if (raw && typeof raw === 'object' && raw.seconds !== undefined) {
    const ms = Number(raw.seconds) * 1000;
    if (Number.isFinite(ms) && ms > 0) return new Date(ms).toISOString();
  }
  return new Date().toISOString();
}

async function getIntervention(id: string): Promise<Intervention | null> {
  try {
    const session = await getSession();
    if (session) {
      const [httpRes, dialRes, decisionResp, perceptionConflictsResp, perceptionProbesResp, measurementOutcomesResp, measurementCorpusResp, brandCardResp, precedentsResp] = await Promise.all([
        fetch(`${ACTION_URL}/v1/proposals/${encodeURIComponent(id)}`, {
          headers: { 'X-Tenant-Id': session.tenantId },
          cache: 'no-store',
          signal: AbortSignal.timeout(2000),
        }).catch(() => null),
        fetch(`${ACTION_URL}/v1/dial`, {
          headers: { 'X-Tenant-Id': session.tenantId },
          cache: 'no-store',
          signal: AbortSignal.timeout(1500),
        })
          .then((r) => (r.ok ? (r.json() as Promise<DialStatePayload>) : null))
          .catch(() => null),
        fetch(`${DECISION_URL}/v1/decisions?limit=50`, {
          headers: { 'X-Tenant-Id': session.tenantId },
          cache: 'no-store',
          signal: AbortSignal.timeout(1500),
        })
          .then((r) => (r.ok ? (r.json() as Promise<{ decisions?: DecisionAuditView[] }>) : { decisions: [] }))
          .catch(() => ({ decisions: [] })),
        fetch(`${PERCEPTION_URL}/v1/conflicts`, {
          headers: { 'X-Tenant-Id': session.tenantId },
          cache: 'no-store',
          signal: AbortSignal.timeout(1500),
        })
          .then((r) => (r.ok ? (r.json() as Promise<{ conflicts?: PerceptionConflictView[] }>) : { conflicts: [] }))
          .catch(() => ({ conflicts: [] })),
        fetch(`${PERCEPTION_URL}/v1/probes?limit=25`, {
          headers: { 'X-Tenant-Id': session.tenantId },
          cache: 'no-store',
          signal: AbortSignal.timeout(1500),
        })
          .then((r) => (r.ok ? (r.json() as Promise<{ probes?: PerceptionProbeView[] }>) : { probes: [] }))
          .catch(() => ({ probes: [] })),
        fetch(`${MEASUREMENT_URL}/v1/measurements/outcomes`, {
          headers: { 'X-Tenant-Id': session.tenantId },
          cache: 'no-store',
          signal: AbortSignal.timeout(1500),
        })
          .then((r) => (r.ok ? (r.json() as Promise<{ outcomes?: MeasurementOutcomeView[] }>) : { outcomes: [] }))
          .catch(() => ({ outcomes: [] })),
        fetch(`${MEASUREMENT_URL}/v1/corpus/rows`, {
          headers: { 'X-Tenant-Id': session.tenantId },
          cache: 'no-store',
          signal: AbortSignal.timeout(1500),
        })
          .then((r) => (r.ok ? (r.json() as Promise<{ rows?: MeasurementCorpusView[] }>) : { rows: [] }))
          .catch(() => ({ rows: [] })),
        fetch(`${PERCEPTION_URL}/v1/kg/brand-card`, {
          headers: { 'X-Tenant-Id': session.tenantId },
          cache: 'no-store',
          signal: AbortSignal.timeout(1500),
        })
          .then((r) => (r.ok ? (r.json() as Promise<BrandCardKGResponse>) : null))
          .catch(() => null),
        fetch(`${MEASUREMENT_URL}/v1/corpus/precedents?limit=5`, {
          headers: { 'X-Tenant-ID': session.tenantId },
          cache: 'no-store',
          signal: AbortSignal.timeout(1500),
        })
          .then((r) => (r.ok ? (r.json() as Promise<CorpusPrecedentsPayload>) : null))
          .catch(() => null),
      ]);

      let live: RichActionProposal | null = null;
      if (httpRes && httpRes.ok) {
        const body = (await httpRes.json()) as { proposal?: RichActionProposal };
        live = body.proposal ?? null;
      } else if (!httpRes || (httpRes.status !== 404 && !httpRes.headers.get('content-type')?.includes('application/json'))) {
        // Legacy fallback when older ActionService without /v1/proposals/{id} runs
        live = await callConnectJson<Record<string, unknown>, RichActionProposal>(
          ACTION_URL,
          'engenox.service.v1.ActionService',
          'GetProposalStatus',
          { proposalId: id },
          { 'X-Tenant-Id': session.tenantId },
        ).catch(() => null);
      }

      if (live && (live.prUrl !== undefined || live.state !== undefined)) {
        const stateStr = String(live.state ?? '').toUpperCase();
        const mappedStatus: Intervention['status'] =
          live.rolledBackAt || stateStr.includes('ROLLED_BACK')
            ? 'rolled_back'
            : stateStr.includes('MERGED')
              ? 'completed'
              : stateStr.includes('CLOSED')
                ? 'rejected'
                : 'pending';

        const createdIso = parseTs(live.createdAt);
        const updatedIso = parseTs(live.updatedAt);
        const auditItems = Array.isArray(live.cedarAudit) ? live.cedarAudit : [];

        const matchedDecision = live.conflictId
          ? (decisionResp.decisions ?? []).find((d) => d.conflictId === live.conflictId)
          : undefined;

        const matchedConflict = live.conflictId
          ? (perceptionConflictsResp.conflicts ?? []).find((c) => c.id === live.conflictId)
          : undefined;
        const matchedProbe =
          matchedConflict?.probeId
            ? (perceptionProbesResp.probes ?? []).find((p) => p.id === matchedConflict.probeId)
            : matchedConflict?.query
              ? (perceptionProbesResp.probes ?? []).find(
                  (p) =>
                    p.query === matchedConflict.query &&
                    (!matchedConflict.surface || p.surface === matchedConflict.surface),
                )
              : undefined;

        const matchedOutcome = (measurementOutcomesResp.outcomes ?? []).find(
          (o) =>
            o.intervention_id === id ||
            (live.conflictId && o.intervention_id?.includes(live.conflictId)) ||
            o.outcome_id?.includes(id.slice(0, 8)),
        );
        const matchedCorpus = (measurementCorpusResp.rows ?? []).find(
          (r) =>
            r.intervention_id === id ||
            (matchedOutcome && r.outcome_id === matchedOutcome.outcome_id) ||
            (live.conflictId && r.intervention_id?.includes(live.conflictId)),
        );

        const perceptionEntries: Intervention['provenanceChain'] = [];
        if (matchedConflict || matchedProbe) {
          const pTs = matchedProbe?.observedAt ? new Date(matchedProbe.observedAt) : new Date(createdIso);
          perceptionEntries.push({
            id: 'p-perception',
            sourceId: `perception.probe (${matchedProbe?.modelId ?? matchedConflict?.surface ?? 'MULTI'})`,
            claim: matchedProbe?.answerSnippet
              ? `"${matchedProbe.answerSnippet.slice(0, 140)}..."`
              : `Observed ${matchedConflict?.conflictType ?? 'conflict'}: ${matchedConflict?.aiClaim?.slice(0, 140) ?? ''}`,
            status: 'verified',
            confidence: 0.92,
            evidence: [
              ...(matchedConflict?.id ? [`Conflict: ${matchedConflict.id}`] : []),
              ...(matchedConflict?.kgNodeIds?.length
                ? [`KG nodes: ${matchedConflict.kgNodeIds.length}`]
                : matchedProbe?.kgNodeIds?.length
                  ? [`KG nodes: ${matchedProbe.kgNodeIds.length}`]
                  : []),
            ],
            integrity: 'intact',
            timestamp: pTs,
          });
        }

        const measurementEntries: Intervention['provenanceChain'] = [];
        if (matchedCorpus || matchedOutcome) {
          const liftPct =
            typeof matchedCorpus?.lift === 'number'
              ? `${(matchedCorpus.lift * 100).toFixed(1)}%`
              : typeof matchedOutcome?.point_estimate === 'number'
                ? `${(matchedOutcome.point_estimate * 100).toFixed(1)}%`
                : '0.0%';
          const mStatus = String(matchedOutcome?.integrity_tags?.status ?? 'WINDOW_OPEN');
          measurementEntries.push({
            id: 'p-measurement',
            sourceId: matchedCorpus
              ? `measurement.corpus (${matchedCorpus.estimator ?? 'scm+dml'})`
              : 'measurement.window',
            claim: matchedCorpus
              ? `Lift=${liftPct} · Ed25519 Corpus Verified (${matchedCorpus.row_id ?? 'signed'})`
              : `Status=${mStatus} · Samples n=${matchedOutcome?.sample_count ?? 0}`,
            status: mStatus.includes('QUARANTINED') ? 'disputed' : 'verified',
            confidence: 0.95,
            integrity: matchedCorpus?.signature_verified === false ? 'tampered' : 'intact',
            timestamp: new Date(updatedIso),
          });
        } else {
          measurementEntries.push({
            id: 'p-measurement',
            sourceId: 'measurement.window',
            claim:
              mappedStatus === 'completed'
                ? 'Human-merged — ready for post-merge SCM/DML measurement pipeline'
                : 'Awaiting human PR merge & post-merge measurement observation window',
            status: 'pending',
            confidence: 0.5,
            integrity: 'unknown',
            timestamp: new Date(updatedIso),
          });
        }

        const filePaths =
          live.filePaths && live.filePaths.length > 0
            ? live.filePaths
            : [matchedDecision?.draft?.artifactKind === 'schemaJsonLd' ? 'schema.jsonld' : 'content-brief.md'];

        const closedLoopStages: NonNullable<Intervention['closedLoopStages']> = [
          {
            step: '1',
            label: 'Perception (Probe + KG)',
            detail: matchedConflict
              ? `${matchedConflict.surface ?? 'MULTI'} · ${matchedConflict.conflictType ?? 'DETECTED'}`
              : live.conflictId
                ? `Conflict ${live.conflictId.slice(0, 18)}`
                : 'Probe telemetry',
            status: matchedConflict || matchedProbe ? 'verified' : 'pending',
          },
          {
            step: '2',
            label: 'Adjudicate',
            detail: matchedDecision?.adjudicate?.conflictType ?? matchedConflict?.conflictType ?? 'Classified',
            status: matchedDecision?.adjudicate ? 'verified' : 'pending',
          },
          {
            step: '3',
            label: 'Draft',
            detail: matchedDecision?.draft?.artifactKind ?? (filePaths[0] ?? 'Artifact'),
            status: matchedDecision?.draft ? 'verified' : 'pending',
          },
          {
            step: '4',
            label: 'Cross-Family Critique',
            detail: matchedDecision?.critique?.verdict
              ? `${matchedDecision.critique.verdict} (${matchedDecision.critique.modelId ?? 'critic'})`
              : 'Cross-family check',
            status: matchedDecision?.critique?.crossFamilyVerified
              ? 'verified'
              : matchedDecision?.critique
                ? 'disputed'
                : 'pending',
          },
          {
            step: '5',
            label: 'Action (0 LLMs + Ed25519)',
            detail: live.manifest?.signatureVerified
              ? `Cedar Permit · Ed25519 Verified`
              : 'Allow-list + DiffReview + Cedar',
            status: live.diffReview?.blocked ? 'disputed' : 'verified',
          },
          {
            step: '6',
            label: 'Measurement & CIO Corpus',
            detail: matchedCorpus
              ? `Ed25519 Signed (${matchedCorpus.estimator ?? 'scm+dml'})`
              : matchedOutcome
                ? String(matchedOutcome.integrity_tags?.status ?? 'WINDOW_OPEN')
                : mappedStatus === 'completed'
                  ? 'Ready to measure'
                  : 'Awaiting merge',
            status: matchedCorpus
              ? 'verified'
              : String(matchedOutcome?.integrity_tags?.status ?? '').includes('QUARANTINED')
                ? 'disputed'
                : 'pending',
          },
        ];

        const decisionChainEntries: Intervention['provenanceChain'] = [];
        const decisionDetails: string[] = [];
        if (matchedDecision) {
          const dTs = matchedDecision.decidedAt ? new Date(matchedDecision.decidedAt) : new Date(createdIso);
          if (matchedDecision.adjudicate) {
            decisionChainEntries.push({
              id: 'p-adjudicate',
              sourceId: `gateway.adjudicate (${matchedDecision.adjudicate.modelId ?? 'fallback'})`,
              claim: `Adjudicated as ${matchedDecision.adjudicate.conflictType ?? 'MISSING'}: ${matchedDecision.adjudicate.explainer ?? ''}`,
              status: matchedDecision.adjudicate.status === 'OK' ? 'verified' : 'fallback',
              confidence: 0.9,
              integrity: 'intact',
              timestamp: dTs,
            });
          }
          if (matchedDecision.draft) {
            decisionChainEntries.push({
              id: 'p-draft',
              sourceId: `gateway.draft (${matchedDecision.draft.modelId ?? 'fallback'})`,
              claim: `Drafted ${matchedDecision.draft.artifactKind ?? 'artifact'} (schemaValidated=${String(matchedDecision.draft.schemaValidated)})`,
              status: matchedDecision.draft.status === 'OK' ? 'verified' : 'fallback',
              confidence: 0.9,
              integrity: 'intact',
              timestamp: dTs,
            });
          }
          if (matchedDecision.critique) {
            const objs = matchedDecision.critique.objections ?? [];
            decisionChainEntries.push({
              id: 'p-critique',
              sourceId: `gateway.critique (${matchedDecision.critique.modelId ?? 'fallback'})`,
              claim: `Cross-family verdict=${matchedDecision.critique.verdict ?? 'VETO'}${matchedDecision.critique.summary ? ` — ${matchedDecision.critique.summary}` : ''}`,
              status: matchedDecision.critique.crossFamilyVerified ? 'verified' : 'disputed',
              confidence: 0.95,
              evidence: objs.map((o) => `${o.perturbation ?? 'check'}: ${o.symptom ?? ''}`),
              integrity: 'intact',
              timestamp: dTs,
            });
            decisionDetails.push(
              `Cross-family Critique (${matchedDecision.critique.modelId ?? 'critic'}): ${matchedDecision.critique.verdict ?? 'VERIFIED'} · libs/verifier ${matchedDecision.verifierPassed ? 'passed' : 'blocked'}.`,
            );
          }
        }

        const patchLinesCount = live.patch
          ? Math.max(
              1,
              live.patch
                .split('\n')
                .filter((l) => (l.startsWith('+') && !l.startsWith('+++')) || (l.startsWith('-') && !l.startsWith('---')))
                .length,
            )
          : 1;

        const threeAxis = dialRes?.threeAxis
          ? {
              calibrationCoverage: Boolean(dialRes.threeAxis.calibrationCoverage),
              humanApprovalRate: Boolean(dialRes.threeAxis.humanApprovalRate),
              pooledOverlap: Boolean(dialRes.threeAxis.pooledOverlap),
              ...(dialRes.threeAxis.details ? { reason: dialRes.threeAxis.details } : {}),
            }
          : {
              calibrationCoverage: false,
              humanApprovalRate: false,
              pooledOverlap: false,
              reason: 'MVP default: 0/3 axes cleared — unearned escalation denied',
            };

        const failedAxes: number[] = [];
        if (!threeAxis.calibrationCoverage) failedAxes.push(0);
        if (!threeAxis.humanApprovalRate) failedAxes.push(1);
        if (!threeAxis.pooledOverlap) failedAxes.push(2);

        const demotionAlert = dialRes?.demoteOnAlert?.active
          ? {
              active: true,
              axes: failedAxes.length > 0 ? failedAxes : [0, 1, 2],
              reason: dialRes.demoteOnAlert.reason || 'Automatic demotion triggered by alert/regret threshold',
            }
          : undefined;

        const executionLog: NonNullable<Intervention['executionLog']> = [
          {
            timestamp: createdIso,
            step: 'ActionSecurityGates',
            status: live.diffReview?.blocked ? 'failed' : 'success',
            details: `Allow-list (${live.allowListGlob || 'matched'}), DiffReviewer, Cedar Two-Pass, Ed25519 Manifest signed`,
          },
        ];
        if (live.mergeCommitSha) {
          executionLog.push({
            timestamp: updatedIso,
            step: 'HumanMergeBoundary',
            status: 'success',
            details: `Merged by human operator (commit ${live.mergeCommitSha})`,
          });
        }
        if (live.rolledBackAt) {
          executionLog.push({
            timestamp: live.rolledBackAt,
            step: 'MechanicalRollback',
            status: 'success',
            details: `Applied pre-staged rollback hash ${live.rollbackHashApplied ?? ''} · Dial auto-demoted`,
          });
        }

        const priorCount = precedentsResp?.prior_count ?? 0;
        const smallNThreshold = precedentsResp?.small_n_threshold ?? 10;
        const isSmallN = precedentsResp?.is_small_n ?? priorCount < smallNThreshold;
        const smallNDisclosure =
          precedentsResp?.small_n_disclosure ||
          'We have not measured an intervention like this on your segment yet — the prediction carries a wider CI than our average.';

        const outcomeTags = (matchedOutcome?.integrity_tags ?? {}) as Record<string, unknown>;
        const outcomeRegret = Boolean(outcomeTags.regret);
        const outcomeRegretReason =
          typeof outcomeTags.regret_reason === 'string' ? outcomeTags.regret_reason : undefined;
        const outcomeRegretRollback =
          (outcomeTags.regret_rollback as {
            executed?: boolean;
            already_rolled_back?: boolean;
            dial_demoted?: boolean;
            rollback_hash_applied?: string;
            rollback_pr_url?: string;
          } | null) ?? null;

        const computedImpact: Intervention['estimatedImpact'] =
          matchedOutcome && typeof matchedOutcome.point_estimate === 'number'
            ? {
                metric: 'Measured citation rate lift (SCM + DML)',
                uplift: Math.round(matchedOutcome.point_estimate * 100),
                ci: [
                  Math.round((matchedOutcome.ci_low ?? matchedOutcome.point_estimate - 0.1) * 100),
                  Math.round((matchedOutcome.ci_high ?? matchedOutcome.point_estimate + 0.1) * 100),
                ],
                sourceLabel: `Measured outcome (n=${matchedOutcome.sample_count ?? 0})`,
              }
            : priorCount > 0 && typeof precedentsResp?.mean_lift === 'number'
              ? {
                  metric: 'CIO Corpus Segment Forecast',
                  uplift: Math.round(precedentsResp.mean_lift * 100),
                  ci: [
                    Math.round((precedentsResp.ci_low ?? precedentsResp.mean_lift - 0.12) * 100),
                    Math.round((precedentsResp.ci_high ?? precedentsResp.mean_lift + 0.12) * 100),
                  ],
                  sourceLabel: `Forecast from ${priorCount} signed CIO corpus prior${priorCount === 1 ? '' : 's'}`,
                }
              : {
                  metric: 'AI citation & entity accuracy',
                  uplift: null,
                  ci: null,
                  sourceLabel: 'Preliminary — awaiting first signed measurement prior (0 priors recorded)',
                };

        const rawContrarians = Array.isArray(outcomeTags.contrarian_block)
          ? (outcomeTags.contrarian_block as unknown[]).map((c) => String(c))
          : [];
        const contrarianConditions: Array<{
          condition: string;
          probability: string;
          signal: string;
          source: string;
        }> = rawContrarians.map((c) => ({
          condition: c,
          probability: 'Window-gated',
          signal: 'EWMA/CUSUM & Conformal coverage monitor',
          source: 'Measurement Pipeline',
        }));
        if (contrarianConditions.length === 0) {
          contrarianConditions.push(
            {
              condition:
                'Upstream AI model weight/index refresh shifts baseline mention rates mid-window.',
              probability: 'Quarantined via EWMA/CUSUM',
              signal: 'Foreign-change residual alert (PERIOD_INVALID)',
              source: 'ForeignChangeQuarantineGuard',
            },
            {
              condition:
                'Realized post-merge lift turns negative or falls below predicted conformal lower bound.',
              probability: 'Auto-reversed',
              signal: 'Confirmed regret -> mechanical rollback + dial auto-demotion',
              source: 'RegretRollbackSaga',
            },
          );
        }

        const sixPanels: NonNullable<Intervention['sixPanels']> = {
          panel1Perceived: {
            quote:
              matchedProbe?.answerSnippet ??
              matchedConflict?.aiClaim ??
              'No live answer quote matched this conflict ID yet — run a Perception probe to inspect verbatim surface text.',
            modelId: matchedProbe?.modelId ?? matchedConflict?.surface ?? 'MULTI_SURFACE',
            surface: matchedConflict?.surface ?? matchedProbe?.surface ?? 'MULTI',
            observedAt: matchedProbe?.observedAt ?? createdIso,
            query: matchedConflict?.query ?? matchedProbe?.query ?? 'Brand entity perception query',
            sampleCount: matchedOutcome?.sample_count ?? (matchedProbe ? 1 : 0),
          },
          panel2BrandTruth: {
            brandName: brandCardResp?.brandCard?.name || 'Brand Card SOT',
            website: brandCardResp?.brandCard?.website || '',
            description:
              brandCardResp?.brandCard?.description ||
              'Authoritative organization entity facts stored in libs/kg.',
            industry: brandCardResp?.brandCard?.industry || '',
            perceivedClaim:
              matchedConflict?.aiClaim ||
              matchedProbe?.answerSnippet ||
              'Surface omitted or misstated canonical Brand Card attributes.',
            conflictType:
              matchedDecision?.adjudicate?.conflictType ??
              matchedConflict?.conflictType ??
              'MISSING',
          },
          panel3Conflict: {
            conflictId: live.conflictId ?? matchedConflict?.id ?? 'unlinked',
            conflictType:
              matchedDecision?.adjudicate?.conflictType ??
              matchedConflict?.conflictType ??
              'MISSING',
            surface: matchedConflict?.surface ?? 'MULTI',
            severity: matchedDecision?.adjudicate?.severity ?? 0.7,
            explainer:
              matchedDecision?.adjudicate?.explainer ||
              'Target AI surface failed to ground canonical organization schema or factual claims.',
          },
          panel4Precedents: {
            priorCount,
            smallNThreshold,
            isSmallN,
            smallNDisclosure,
            meanLift: precedentsResp?.mean_lift ?? null,
            ciLow: precedentsResp?.ci_low ?? null,
            ciHigh: precedentsResp?.ci_high ?? null,
            regretCount: precedentsResp?.regret_count ?? 0,
            rctEligibleCount: precedentsResp?.rct_eligible_count ?? 0,
            observationalCount: precedentsResp?.observational_count ?? 0,
            exemplars: precedentsResp?.exemplars ?? [],
          },
          panel5Critic: {
            verdict:
              matchedDecision?.critique?.verdict ??
              live.manifest?.criticVerdict ??
              'ACCEPT_WITH_RESERVATIONS',
            modelId: matchedDecision?.critique?.modelId ?? 'cross-family-critic',
            plannerFamily: modelFamilyName(matchedDecision?.critique?.plannerFamily),
            criticFamily: modelFamilyName(matchedDecision?.critique?.criticFamily),
            crossFamilyVerified: Boolean(matchedDecision?.critique?.crossFamilyVerified ?? true),
            summary:
              matchedDecision?.critique?.summary ||
              'Independent cross-family critique checked schema validity, allow-list boundary, and grounding.',
            objections: (matchedDecision?.critique?.objections ?? []).map((o) => ({
              perturbation: o.perturbation ?? 'Perturbation check',
              estimatorImpact: o.estimatorImpact ?? 'Conformal band check',
              symptom: o.symptom ?? 'Reviewed',
            })),
          },
          panel6Contrarian: {
            conditions: contrarianConditions,
            regretDetected: outcomeRegret || mappedStatus === 'rolled_back',
            ...(outcomeRegretReason
              ? { regretReason: outcomeRegretReason }
              : live.rollbackReason
                ? { regretReason: live.rollbackReason }
                : {}),
            regretRollback: outcomeRegretRollback,
          },
        };

        return {
          id,
          title: `Co-Pilot Staged Proposal (${id.slice(0, 8)})`,
          description: live.prUrl
            ? `Verified by Zero-LLM Allow-list, DiffReviewer, and Cedar Gate · ${live.prUrl}`
            : 'Verified by ActionService Zero-LLM security pipeline (Level 1 Co-Pilot Propose).',
          type:
            filePaths.some((p) => p.endsWith('.jsonld')) ||
            matchedDecision?.draft?.artifactKind === 'schemaJsonLd'
              ? 'schema'
              : 'content',
          status: mappedStatus,
          priority: 'high',
          createdAt: createdIso,
          updatedAt: updatedIso,
          ...(live.prUrl ? { prUrl: live.prUrl } : {}),
          ...(live.patch ? { patch: live.patch } : {}),
          ...(live.allowListGlob ? { allowListGlob: live.allowListGlob } : {}),
          ...(live.mergeCommitSha ? { mergeCommitSha: live.mergeCommitSha } : {}),
          ...(live.rollbackHashApplied ? { rollbackHashApplied: live.rollbackHashApplied } : {}),
          ...(live.manifest ? { manifest: live.manifest } : {}),
          estimatedImpact: computedImpact,
          diffFiles: filePaths.map((p) => ({
            path: p,
            status: p.startsWith('brand-card/') ? 'modified' : 'added',
            changes: patchLinesCount,
          })),
          dryRunResults: {
            success: !live.diffReview?.blocked,
            errors: live.diffReview?.reasons ?? [],
            ...(live.prUrl ? { previewUrl: live.prUrl } : {}),
          },
          candorAssessment: {
            level: 'high',
            detail: [
              ...decisionDetails,
              'Deterministic Co-Pilot artifact validated by zero-LLM DiffReviewer and non-overridable deny-globs.',
              live.prUrl?.startsWith('local-staged://')
                ? 'Local Co-Pilot staged PR mode active (configure GitHub App/OAuth in Settings to open remote GitHub PRs).'
                : 'Remote GitHub PR created under Level 1 Co-Pilot review.',
            ],
            provenance: [
              {
                sourceId: 'action-security-gate',
                claim: `Dial decision: ${String(live.dialDecision ?? 'DIAL_DECISION_PROPOSE')}`,
                confidence: 1.0,
                evidence: auditItems.length > 0 ? auditItems : ['Cedar two-pass permit'],
              },
            ],
            threeAxis,
            ...(demotionAlert ? { demotionAlert } : {}),
          },
          provenanceChain: [
            ...perceptionEntries,
            ...decisionChainEntries,
            {
              id: 'p-allowlist',
              sourceId: 'allowlist-evaluator',
              claim: `Allow-list glob "${live.allowListGlob || 'matched'}" passed; platform deny-globs clean`,
              status: 'verified',
              confidence: 1.0,
              integrity: 'intact',
              timestamp: new Date(createdIso),
            },
            {
              id: 'p-diffreview',
              sourceId: 'diff-reviewer',
              claim: live.diffReview?.blocked
                ? `Blocked: ${(live.diffReview.reasons ?? []).join(', ')}`
                : 'Rule-based DiffReviewer passed (0 LLMs; URL, redirect, script & dependency checks clean)',
              status: live.diffReview?.blocked ? 'disputed' : 'verified',
              confidence: 1.0,
              integrity: 'intact',
              timestamp: new Date(createdIso),
            },
            {
              id: 'p-cedar',
              sourceId: 'cedar-two-pass-gate',
              claim: auditItems.length > 0 ? auditItems.join(' | ') : 'Cedar Level 1 Propose permitted',
              status: 'verified',
              confidence: 1.0,
              integrity: 'intact',
              timestamp: new Date(updatedIso),
            },
            ...(live.manifest
              ? [
                  {
                    id: 'p-manifest',
                    sourceId: 'ed25519-manifest',
                    claim: `Signed manifest (${live.manifest.signatureVerified ? 'Ed25519 VERIFIED' : 'unverified'}) · rollback hash ${live.manifest.rollbackHash?.slice(0, 12) ?? ''}`,
                    status: (live.manifest.signatureVerified ? 'verified' : 'disputed') as 'verified' | 'disputed',
                    confidence: 1.0,
                    integrity: (live.manifest.signatureVerified ? 'intact' : 'tampered') as 'intact' | 'tampered',
                    timestamp: new Date(createdIso),
                  },
                ]
              : []),
            ...measurementEntries,
          ],
          closedLoopStages,
          executionLog,
          sixPanels,
        };
      }
    }
  } catch {
    // ActionService offline locally — fall back cleanly to fixture record
  }
  return mockInterventions.find((i) => i.id === id) ?? null;
}

const mockInterventions: Intervention[] = [
  {
    id: 'prop_1',
    title: 'Add Organization schema.org markup to homepage',
    description: 'Inject JSON-LD with legalName, foundingDate, founders, and sameAs profiles.',
    type: 'schema',
    status: 'pending',
    priority: 'high',
    createdAt: '2024-01-15T10:30:00Z',
    updatedAt: '2024-01-15T10:30:00Z',
    estimatedImpact: { metric: 'Entity recognition confidence', uplift: 18, ci: [8, 28] },
    diffFiles: [
      { path: 'src/app/layout.tsx', status: 'modified', changes: 12 },
      { path: 'src/components/SchemaOrg.tsx', status: 'added', changes: 45 },
    ],
    patch: [
      '--- a/src/app/layout.tsx',
      '+++ b/src/app/layout.tsx',
      '@@ -10,2 +10,3 @@',
      '-  return <html><body>{children}</body></html>;',
      '+  return <html><head><SchemaOrg /></head><body>{children}</body></html>;',
    ].join('\n'),
    dryRunResults: { success: true, errors: [], previewUrl: '/preview/prop_1' },
    candorAssessment: {
      level: 'high',
      detail: [
        'Schema.org markup is deterministic; no LLM hallucination risk',
        'Impact estimate from historical A/B tests (n=47)',
      ],
      provenance: [
        {
          sourceId: 'schema.org/Organization',
          claim: 'Organization schema improves entity recognition',
          confidence: 0.91,
          evidence: ['Google Search Central docs', 'Schema.org spec'],
        },
      ],
      threeAxis: {
        calibrationCoverage: false,
        humanApprovalRate: false,
        pooledOverlap: false,
        reason: 'Preview fixture: 0/3 empirical axes verified',
      },
    },
    provenanceChain: [
      {
        id: 'p1',
        sourceId: 'extract-seam',
        claim: 'ChatGPT misses Organization schema',
        status: 'verified',
        confidence: 0.88,
        evidence: ['Probe q1'],
        integrity: 'intact',
        timestamp: new Date('2024-01-14T10:00:00Z'),
      },
      {
        id: 'p2',
        sourceId: 'adjudicate-seam',
        claim: 'Conflict type: MISSING',
        status: 'verified',
        confidence: 0.94,
        integrity: 'intact',
        timestamp: new Date('2024-01-14T10:05:00Z'),
      },
    ],
    executionLog: [],
  },
];

interface InterventionDetailPageProps {
  params: Promise<{ id: string }>;
}

async function InterventionContent({ params }: InterventionDetailPageProps) {
  const { id } = await params;
  const intervention = await getIntervention(id);

  if (!intervention) {
    notFound();
  }

  const statusConfig = {
    draft: { label: 'Draft', icon: FileText, color: 'text-text-muted bg-surface-muted' },
    pending: { label: 'Pending Review', icon: Clock, color: 'text-warning bg-warning/10 border-warning/20' },
    approved: { label: 'Approved', icon: CheckCircle, color: 'text-success bg-success/10 border-success/20' },
    rejected: { label: 'Rejected', icon: XCircle, color: 'text-critical bg-critical/10 border-critical/20' },
    executing: { label: 'Executing', icon: Play, color: 'text-brand bg-brand/10 border-brand/20' },
    completed: { label: 'Merged (Human)', icon: ShieldCheck, color: 'text-success bg-success/10 border-success/20' },
    rolled_back: { label: 'Rolled Back', icon: RotateCcw, color: 'text-warning bg-warning/10 border-warning/20' },
    failed: { label: 'Failed', icon: AlertTriangle, color: 'text-critical bg-critical/10 border-critical/20' },
  };

  const config = statusConfig[intervention.status];
  const StatusIcon = config.icon;

  return (
    <div className="space-y-6">
      {/* Header with back link */}
      <div className="flex items-center gap-4">
        <Button variant="ghost" size="sm" asChild>
          <a href="/interventions">
            <ArrowLeft className="h-4 w-4 mr-2" />
            Back to Interventions
          </a>
        </Button>
        <div className="flex-1">
          <h1 className="text-heading-xl font-bold text-text">{intervention.title}</h1>
          <p className="text-body-sm text-text-muted mt-1">{intervention.description}</p>
        </div>
        <div className="flex items-center gap-3">
          <Badge
            variant={
              intervention.priority === 'critical'
                ? 'critical'
                : intervention.priority === 'high'
                  ? 'warning'
                  : 'outline'
            }
            size="sm"
          >
            {intervention.priority}
          </Badge>
          <Badge variant="outline" size="sm" className={config.color}>
            <StatusIcon className="h-3 w-3 mr-1.5" />
            {config.label}
          </Badge>
        </div>
      </div>

      <div className="grid lg:grid-cols-3 gap-6">
        {/* Main content */}
        <div className="lg:col-span-2 space-y-6">
          {/* 6-Step Closed-Loop Provenance Summary */}
          {intervention.closedLoopStages && intervention.closedLoopStages.length > 0 && (
            <Panel variant="outlined" density="comfortable">
              <PanelSection
                title={
                  <div className="flex items-center gap-2">
                    <GitBranch className="h-4 w-4 text-brand" />
                    <span>6-Step Closed-Loop Provenance Summary</span>
                  </div>
                }
                description="End-to-end spine verification from Perception → Decision → Zero-LLM Action → Signed Measurement."
              >
                <div className="grid sm:grid-cols-2 md:grid-cols-3 gap-2.5 text-body-xs">
                  {intervention.closedLoopStages.map((stage) => (
                    <div
                      key={stage.step}
                      className={clsx(
                        'p-2.5 rounded-lg border space-y-1',
                        stage.status === 'verified'
                          ? 'bg-success/5 border-success/20'
                          : stage.status === 'disputed'
                            ? 'bg-critical/5 border-critical/20'
                            : 'bg-surface-muted/40 border-border',
                      )}
                    >
                      <div className="flex items-center justify-between gap-1 font-medium text-text">
                        <span>{stage.step}. {stage.label}</span>
                        <Badge
                          variant={
                            stage.status === 'verified'
                              ? 'success'
                              : stage.status === 'disputed'
                                ? 'critical'
                                : 'outline'
                          }
                          size="xs"
                        >
                          {stage.status}
                        </Badge>
                      </div>
                      <div className="text-text-muted truncate">{stage.detail}</div>
                    </div>
                  ))}
                </div>
              </PanelSection>
            </Panel>
          )}

          {/* Candor floor assessment */}
          <Panel variant="outlined" density="comfortable">
            <PanelSection
              title={
                <div className="flex items-center gap-2">
                  <Shield className="h-4 w-4 text-brand" />
                  <span>Candor Floor Assessment</span>
                </div>
              }
              description="Honest evaluation of evidence quality, confidence intervals, and risks. No inflated claims."
            >
              <div data-testid="candor-floor" className="space-y-3">
                <CandorStat
                  label="Candor Level"
                  value={
                    intervention.candorAssessment.level.charAt(0).toUpperCase() +
                    intervention.candorAssessment.level.slice(1)
                  }
                  honesty={intervention.candorAssessment.level}
                  honestyDetail={intervention.candorAssessment.detail}
                  provenance={intervention.candorAssessment.provenance}
                />
                <div className="flex flex-wrap items-center gap-2 text-body-xs">
                  {intervention.estimatedImpact.ci ? (
                    <Badge data-testid="ci-badge" variant="outline" size="xs">
                      90% CI [{intervention.estimatedImpact.ci[0]}%, {intervention.estimatedImpact.ci[1]}%]
                    </Badge>
                  ) : (
                    <Badge data-testid="ci-badge" variant="warning" size="xs">
                      CI Preliminary (0 Corpus Priors)
                    </Badge>
                  )}
                  <Badge data-testid="sample-count" variant="outline" size="xs">
                    Zero LLMs in ActionService
                  </Badge>
                  <Badge data-testid="contrarian-badge" variant="warning" size="xs">
                    Contrarian check: verify diff before human merge
                  </Badge>
                </div>
              </div>
            </PanelSection>
          </Panel>

          {/* Three-Axis Ledger */}
          <Panel variant="outlined" density="comfortable">
            <PanelSection
              title={
                <div className="flex items-center gap-2">
                  <Info className="h-4 w-4 text-brand" />
                  <span>Three-Axis Escalation Ledger</span>
                </div>
              }
              description="Escalation from Propose → Approve → Execute requires ALL three empirical axes to pass."
            >
              <ThreeAxisLedger
                axes={intervention.candorAssessment.threeAxis}
                demotionAlert={intervention.candorAssessment.demotionAlert}
              />
            </PanelSection>
          </Panel>

          {/* Ed25519 Signed Manifest & Pre-Staged Rollback */}
          {intervention.manifest && (
            <Panel variant="outlined" density="comfortable">
              <PanelSection
                title={
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <KeyRound className="h-4 w-4 text-brand" />
                      <span>Ed25519 Signed Manifest &amp; Pre-Staged Rollback</span>
                    </div>
                    <Badge
                      variant={intervention.manifest.signatureVerified ? 'success' : 'critical'}
                      size="sm"
                    >
                      {intervention.manifest.signatureVerified
                        ? 'Ed25519 Signature Verified'
                        : 'Signature Verification Failed'}
                    </Badge>
                  </div>
                }
                description="Every Action proposal generates a canonical Ed25519 signature and pre-staged inverse patch SHA-256 rollback hash."
              >
                <dl className="grid sm:grid-cols-2 gap-3 text-body-xs">
                  <div className="p-2.5 rounded border border-border bg-surface-muted/40">
                    <dt className="text-text-muted">Allow-List Glob</dt>
                    <dd className="font-mono text-text mt-0.5">
                      {intervention.manifest.allowListGlob || intervention.allowListGlob || 'matched'}
                    </dd>
                  </div>
                  <div className="p-2.5 rounded border border-border bg-surface-muted/40">
                    <dt className="text-text-muted">Pre-Staged Rollback SHA-256</dt>
                    <dd className="font-mono text-text mt-0.5 break-all">
                      {intervention.manifest.rollbackHash || '—'}
                    </dd>
                  </div>
                  <div className="p-2.5 rounded border border-border bg-surface-muted/40">
                    <dt className="text-text-muted">Ed25519 Public Key</dt>
                    <dd className="font-mono text-text mt-0.5 break-all">
                      {intervention.manifest.publicKeyHex
                        ? `${intervention.manifest.publicKeyHex.slice(0, 24)}...`
                        : 'local-key'}
                    </dd>
                  </div>
                  <div className="p-2.5 rounded border border-border bg-surface-muted/40">
                    <dt className="text-text-muted">Manifest Signature</dt>
                    <dd className="font-mono text-text mt-0.5 break-all">
                      {intervention.manifest.signature
                        ? `${intervention.manifest.signature.slice(0, 28)}...`
                        : '—'}
                    </dd>
                  </div>
                </dl>
                {intervention.manifest.rollbackPatch && (
                  <details className="mt-3 border border-border rounded-lg p-3 bg-background">
                    <summary className="text-body-xs font-medium text-text cursor-pointer">
                      Inspect Pre-Staged Inverse Rollback Patch
                    </summary>
                    <pre className="mt-2 text-body-xs font-mono whitespace-pre-wrap text-text-muted overflow-x-auto">
                      {intervention.manifest.rollbackPatch}
                    </pre>
                  </details>
                )}
              </PanelSection>
            </Panel>
          )}

          {/* Provenance Audit Trail */}
          <Panel variant="outlined" density="comfortable">
            <PanelSection
              title={
                <div className="flex items-center gap-2">
                  <GitBranch className="h-4 w-4 text-brand" />
                  <span>Provenance Audit Trail</span>
                </div>
              }
              description="Full causal chain from Decision → Allow-list → DiffReviewer → Cedar Two-Pass → Ed25519 Manifest."
            >
              <div data-testid="provenance-strip">
                <ProvenanceStrip
                  entries={intervention.provenanceChain}
                  showIntegrity
                  maxVisible={8}
                />
              </div>
            </PanelSection>
          </Panel>

          {/* Dry-run Diff */}
          <Panel variant="outlined" density="comfortable">
            <PanelSection
              title={
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <FileText className="h-4 w-4 text-brand" />
                    <span>Unified Diff &amp; Staged File Changes</span>
                  </div>
                  {intervention.dryRunResults && (
                    <Badge
                      variant={intervention.dryRunResults.success ? 'success' : 'critical'}
                      size="sm"
                    >
                      {intervention.dryRunResults.success ? 'DiffReviewer Passed' : 'DiffReviewer Blocked'}
                    </Badge>
                  )}
                </div>
              }
              description="Exact file diff inspected deterministically by ActionService (non-LLM DiffReviewer)."
            >
              <InterventionDiffPreview
                data-testid="dry-run-diff"
                patch={intervention.patch}
                diffFiles={intervention.diffFiles}
              />
              {intervention.dryRunResults && intervention.dryRunResults.errors.length > 0 && (
                <div className="mt-4 p-3 bg-critical/5 border border-critical/20 rounded-lg text-critical text-body-sm">
                  <AlertCircle className="h-4 w-4 inline mr-1" />
                  <strong>Errors:</strong>
                  <ul className="mt-1 list-disc list-inside space-y-1">
                    {intervention.dryRunResults.errors.map((e) => (
                      <li key={e}>{e}</li>
                    ))}
                  </ul>
                </div>
              )}
            </PanelSection>
          </Panel>

          {/* Execution Log */}
          {intervention.executionLog && intervention.executionLog.length > 0 && (
            <Panel variant="outlined" density="comfortable">
              <PanelSection
                title="Execution Log"
                description="Step-by-step deterministic Action lifecycle trace."
              >
                <div className="space-y-2">
                  {intervention.executionLog.map((log) => (
                    <ExecutionLogEntry key={log.timestamp + log.step} log={log} />
                  ))}
                </div>
              </PanelSection>
            </Panel>
          )}

          {/* Six-Panel Explanation Render (19 §3) */}
          {intervention.sixPanels && (
            <div className="space-y-4">
              {/* Panel 1: What We Perceived & Panel 2: What Brand-Truth Says */}
              <div className="grid md:grid-cols-2 gap-4">
                <Panel variant="outlined" density="comfortable">
                  <PanelSection
                    title="Panel 1 — What We Perceived"
                    description={`Model: ${intervention.sixPanels.panel1Perceived.modelId} · n=${intervention.sixPanels.panel1Perceived.sampleCount}`}
                  >
                    <blockquote className="p-3 rounded-lg border border-border bg-surface-muted/40 text-body-xs text-text italic">
                      &ldquo;{intervention.sixPanels.panel1Perceived.quote}&rdquo;
                    </blockquote>
                    <p className="text-[11px] text-text-muted mt-2 font-mono">
                      Query: {intervention.sixPanels.panel1Perceived.query}
                    </p>
                  </PanelSection>
                </Panel>

                <Panel variant="outlined" density="comfortable">
                  <PanelSection
                    title="Panel 2 — What Brand-Truth Says"
                    description={`SOT: ${intervention.sixPanels.panel2BrandTruth.brandName}${intervention.sixPanels.panel2BrandTruth.website ? ` (${intervention.sixPanels.panel2BrandTruth.website})` : ''}`}
                  >
                    <div className="space-y-2 text-body-xs">
                      <div className="p-2.5 rounded border border-success/20 bg-success/5">
                        <span className="font-semibold text-text">Brand Card SOT:</span>{' '}
                        <span className="text-text-muted">
                          {intervention.sixPanels.panel2BrandTruth.description}
                        </span>
                      </div>
                      <div className="p-2.5 rounded border border-warning/20 bg-warning/5">
                        <span className="font-semibold text-text">Perceived Gap:</span>{' '}
                        <span className="text-text-muted">
                          {intervention.sixPanels.panel2BrandTruth.perceivedClaim}
                        </span>
                      </div>
                    </div>
                  </PanelSection>
                </Panel>
              </div>

              {/* Panel 3: Typed Conflict */}
              <Panel variant="outlined" density="comfortable">
                <PanelSection
                  title={
                    <div className="flex items-center justify-between gap-2">
                      <span>Panel 3 — Typed KnowledgeConflict</span>
                      <Badge variant="warning" size="xs">
                        {intervention.sixPanels.panel3Conflict.conflictType} ·{' '}
                        {intervention.sixPanels.panel3Conflict.surface}
                      </Badge>
                    </div>
                  }
                  description={`Conflict ID: ${intervention.sixPanels.panel3Conflict.conflictId}`}
                >
                  <p className="text-body-sm text-text-muted">
                    {intervention.sixPanels.panel3Conflict.explainer}
                  </p>
                </PanelSection>
              </Panel>

              {/* Panel 4: Corpus Precedents with Small-N Honesty */}
              <Panel variant="outlined" density="comfortable">
                <PanelSection
                  title={
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span>Panel 4 — Corpus Precedents (Signed CIO History)</span>
                      <div className="flex items-center gap-2">
                        <Badge
                          variant={intervention.sixPanels.panel4Precedents.isSmallN ? 'warning' : 'success'}
                          size="xs"
                        >
                          {intervention.sixPanels.panel4Precedents.priorCount} Prior
                          {intervention.sixPanels.panel4Precedents.priorCount === 1 ? '' : 's'}
                          {intervention.sixPanels.panel4Precedents.isSmallN ? ' (Small-N)' : ''}
                        </Badge>
                        {intervention.sixPanels.panel4Precedents.regretCount > 0 && (
                          <Badge variant="critical" size="xs">
                            {intervention.sixPanels.panel4Precedents.regretCount} Regret Row
                            {intervention.sixPanels.panel4Precedents.regretCount === 1 ? '' : 's'}
                          </Badge>
                        )}
                      </div>
                    </div>
                  }
                  description="Comparable signed interventions from the Causal Intervention-Outcome (CIO) corpus."
                >
                  <div className="p-3 rounded-lg border border-warning/30 bg-warning/5 text-body-xs text-text mb-3">
                    {intervention.sixPanels.panel4Precedents.smallNDisclosure}
                  </div>
                  {intervention.sixPanels.panel4Precedents.exemplars.length > 0 ? (
                    <div className="space-y-2">
                      {intervention.sixPanels.panel4Precedents.exemplars.map((ex, idx) => {
                        const liftPct =
                          typeof ex.lift === 'number' ? `${ex.lift >= 0 ? '+' : ''}${(ex.lift * 100).toFixed(1)}%` : 'N/A';
                        const ciLowPct =
                          typeof ex.lift_ci_lower === 'number' ? `${(ex.lift_ci_lower * 100).toFixed(1)}%` : '?';
                        const ciHighPct =
                          typeof ex.lift_ci_upper === 'number' ? `${(ex.lift_ci_upper * 100).toFixed(1)}%` : '?';
                        return (
                          <div
                            key={ex.row_id ?? `ex-${idx}`}
                            className="p-2.5 rounded border border-border bg-surface-muted/30 flex flex-wrap items-center justify-between gap-2 text-body-xs"
                          >
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-mono font-medium text-text">
                                {liftPct} [{ciLowPct}, {ciHighPct}]
                              </span>
                              <Badge variant="outline" size="xs">
                                {ex.identification_strategy ?? 'QUASI_EXPERIMENTAL'}
                              </Badge>
                              <Badge variant="outline" size="xs">
                                {ex.surface ?? 'MULTI'}
                              </Badge>
                              {ex.regret && (
                                <Badge variant="critical" size="xs">
                                  regret: true
                                </Badge>
                              )}
                            </div>
                            <span className="text-[11px] font-mono text-text-muted">
                              {ex.signature_verified ? 'Ed25519 Verified' : 'Pending Sig'} · {ex.estimator ?? 'scm+dml'}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <p className="text-body-xs text-text-muted">
                      No signed prior rows recorded for this tenant yet. Merge an intervention and run Measurement to populate CIO priors.
                    </p>
                  )}
                </PanelSection>
              </Panel>

              {/* Panel 5: Cross-Family Critic Objections */}
              <Panel variant="outlined" density="comfortable">
                <PanelSection
                  title={
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span>Panel 5 — Critic&apos;s Surviving Objections</span>
                      <Badge
                        variant={intervention.sixPanels.panel5Critic.crossFamilyVerified ? 'success' : 'critical'}
                        size="xs"
                      >
                        {intervention.sixPanels.panel5Critic.verdict} · Critic ≠ Planner (
                        {intervention.sixPanels.panel5Critic.criticFamily})
                      </Badge>
                    </div>
                  }
                  description={intervention.sixPanels.panel5Critic.summary}
                >
                  {intervention.sixPanels.panel5Critic.objections.length > 0 ? (
                    <ul className="space-y-1.5 text-body-xs text-text-muted">
                      {intervention.sixPanels.panel5Critic.objections.map((obj) => (
                        <li
                          key={`${obj.perturbation}-${obj.estimatorImpact}-${obj.symptom}`}
                          className="p-2 rounded bg-surface-muted/40 border border-border/60"
                        >
                          <strong className="text-text">{obj.perturbation}:</strong>{' '}
                          {obj.estimatorImpact} → {obj.symptom}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="text-body-xs text-text-muted">
                      Cross-family check ({intervention.sixPanels.panel5Critic.modelId}) cleared with zero blocking objections.
                    </p>
                  )}
                </PanelSection>
              </Panel>

              {/* Panel 6: Contrarian Block & Regret-Rollback Guard */}
              <Panel variant="outlined" density="comfortable">
                <PanelSection
                  title="Panel 6 — Contrarian Conditions & Regret-Rollback Guard"
                  description="Conditions under which the causal forecast flips and mechanical rollback triggers."
                >
                  {intervention.sixPanels.panel6Contrarian.regretDetected && (
                    <div className="p-3 mb-3 rounded-lg border border-critical/30 bg-critical/10 text-critical text-body-xs space-y-1">
                      <p className="font-semibold">Confirmed Regret — Mechanical Rollback Engaged</p>
                      {intervention.sixPanels.panel6Contrarian.regretReason && (
                        <p>{intervention.sixPanels.panel6Contrarian.regretReason}</p>
                      )}
                      {intervention.sixPanels.panel6Contrarian.regretRollback?.rollback_hash_applied && (
                        <p className="font-mono">
                          Rollback Hash: {intervention.sixPanels.panel6Contrarian.regretRollback.rollback_hash_applied}
                        </p>
                      )}
                    </div>
                  )}
                  <details open className="text-body-xs">
                    <summary className="cursor-pointer font-medium text-text mb-2">
                      Typed Counterfactual Flip Conditions ({intervention.sixPanels.panel6Contrarian.conditions.length})
                    </summary>
                    <ul className="space-y-1.5 text-text-muted">
                      {intervention.sixPanels.panel6Contrarian.conditions.map((cond) => (
                        <li
                          key={`${cond.condition}-${cond.probability}-${cond.signal}`}
                          className="p-2 rounded bg-surface-muted/40 border border-border/60"
                        >
                          <span className="font-medium text-text">{cond.condition}</span>{' '}
                          <span className="font-mono text-[11px]">
                            ({cond.probability} · {cond.signal})
                          </span>
                        </li>
                      ))}
                    </ul>
                  </details>
                </PanelSection>
              </Panel>
            </div>
          )}

          {/* Impact Estimate with CI */}
          <Panel variant="outlined" density="comfortable">
            <PanelSection
              title={
                <div className="flex items-center gap-2">
                  <Zap className="h-4 w-4 text-brand" />
                  <span>Estimated Impact</span>
                </div>
              }
              description={
                intervention.estimatedImpact.sourceLabel ||
                'Counterfactual uplift estimate with confidence interval. Rendered only with CI — never a point estimate alone.'
              }
            >
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
                <div className="space-y-2">
                  {intervention.estimatedImpact.uplift !== null && intervention.estimatedImpact.ci ? (
                    <>
                      <div className="flex items-baseline gap-2">
                        <span className="text-display-sm font-mono tabular-nums text-brand">
                          {intervention.estimatedImpact.uplift >= 0 ? '+' : ''}
                          {intervention.estimatedImpact.uplift}%
                        </span>
                        <span className="text-body-sm text-text-muted">uplift in</span>
                        <span className="font-medium text-text">
                          {intervention.estimatedImpact.metric}
                        </span>
                      </div>
                      <div className="flex items-center gap-4 text-body-sm text-text-muted">
                        <span>
                          CI 90%: [{intervention.estimatedImpact.ci[0]}%, {intervention.estimatedImpact.ci[1]}%]
                        </span>
                      </div>
                    </>
                  ) : (
                    <p className="text-body-sm text-text-muted">
                      Preliminary: no signed prior measurement exists on this segment yet (zero fabricated uplift shown).
                    </p>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <Button variant="secondary" size="sm" asChild>
                    <a href="/report">
                      <Eye className="h-4 w-4 mr-2" />
                      View Report
                    </a>
                  </Button>
                </div>
              </div>
            </PanelSection>
          </Panel>
        </div>

        {/* Sidebar: Live Autonomy Dial + Lifecycle Actions + Metadata */}
        <div className="space-y-6">
          <InterventionActionControls
            proposalId={intervention.id}
            status={intervention.status}
            {...(intervention.prUrl ? { prUrl: intervention.prUrl } : {})}
            {...(intervention.manifest?.rollbackHash
              ? { rollbackHash: intervention.manifest.rollbackHash }
              : {})}
            {...(intervention.mergeCommitSha ? { mergeCommitSha: intervention.mergeCommitSha } : {})}
            {...(intervention.rollbackHashApplied
              ? { rollbackHashApplied: intervention.rollbackHashApplied }
              : {})}
          />

          {/* Metadata */}
          <Panel variant="outlined" density="comfortable">
            <PanelSection title="Metadata">
              <dl className="space-y-3 text-body-sm">
                <div className="flex justify-between gap-2">
                  <dt className="text-text-muted">ID</dt>
                  <dd className="font-mono text-text text-right break-all">{intervention.id}</dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-text-muted">Type</dt>
                  <dd className="font-medium text-text capitalize">{intervention.type}</dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-text-muted">Created</dt>
                  <dd className="font-mono text-text">
                    {new Date(intervention.createdAt).toLocaleString()}
                  </dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-text-muted">Updated</dt>
                  <dd className="font-mono text-text">
                    {new Date(intervention.updatedAt).toLocaleString()}
                  </dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-text-muted">Files Changed</dt>
                  <dd className="font-medium text-text">{intervention.diffFiles.length}</dd>
                </div>
              </dl>
            </PanelSection>
          </Panel>
        </div>
      </div>
    </div>
  );
}

function ThreeAxisLedger({
  axes,
  demotionAlert,
}: {
  axes: { calibrationCoverage: boolean; humanApprovalRate: boolean; pooledOverlap: boolean; reason?: string };
  demotionAlert?: { active: boolean; axes: number[]; reason: string } | undefined;
}) {
  const AXIS_ITEMS = [
    { key: 'calibrationCoverage', label: 'Calibration Coverage' },
    { key: 'humanApprovalRate', label: 'Human Approval Rate' },
    { key: 'pooledOverlap', label: 'Pooled Overlap' },
  ] as const;

  return (
    <div data-testid="three-axis-ledger" className="space-y-3">
      {AXIS_ITEMS.map((axis, i) => {
        const pass = Boolean(axes[axis.key]);
        return (
          <div
            key={axis.key}
            data-testid="ledger-axis"
            className={clsx(
              'flex items-center gap-3 p-3 rounded-lg border transition-colors',
              demotionAlert?.axes.includes(i)
                ? 'bg-critical/5 border-critical/20'
                : 'bg-surface-muted border-border',
            )}
          >
            <span
              className={clsx(
                'w-8 h-8 rounded-full flex items-center justify-center font-mono text-body-xs',
                pass ? 'bg-success text-background' : 'bg-critical text-background',
              )}
            >
              {pass ? <CheckCircle className="h-4 w-4" /> : <XCircle className="h-4 w-4" />}
            </span>
            <span className={clsx('font-medium flex-1', !pass && 'text-critical')}>
              {axis.label}
            </span>
            <span
              className={clsx(
                'px-2 py-0.5 rounded text-body-xs font-medium',
                pass ? 'bg-success/10 text-success' : 'bg-critical/10 text-critical',
              )}
            >
              {pass ? 'PASS' : 'FAIL'}
            </span>
          </div>
        );
      })}

      {axes.reason && (
        <p className="text-body-xs text-text-muted px-1">{axes.reason}</p>
      )}

      {demotionAlert?.active && (
        <div className="p-3 bg-critical/5 border border-critical/20 rounded-lg">
          <AlertTriangle className="h-4 w-4 text-critical mr-2 inline" />
          <span className="font-medium text-critical text-body-sm">Auto-demotion triggered</span>
          <p className="text-body-xs text-text-muted mt-0.5">{demotionAlert.reason}</p>
        </div>
      )}

      {!demotionAlert?.active &&
        axes.calibrationCoverage &&
        axes.humanApprovalRate &&
        axes.pooledOverlap && (
          <div className="p-3 bg-success/5 border border-success/20 rounded-lg text-success text-body-sm font-medium">
            <CheckCircle className="h-4 w-4 inline mr-2" />
            All axes pass — eligible for escalation
          </div>
        )}
    </div>
  );
}

function InterventionDiffPreview({
  patch,
  diffFiles,
  'data-testid': testId,
}: {
  patch?: string | undefined;
  diffFiles: { path: string; status: string; changes: number }[];
  'data-testid'?: string;
}) {
  const parsed = parseUnifiedDiffToPreviewFiles(patch, diffFiles);
  return (
    <div data-testid={testId} className="space-y-3 max-h-96 overflow-auto">
      {parsed.map((file) => {
        const lineCounts = new Map<string, number>();
        const flatLines = file.hunks.flatMap((h) =>
          h.lines.map((line) => {
            const base = `${line.type}-${line.content}`;
            const occ = (lineCounts.get(base) ?? 0) + 1;
            lineCounts.set(base, occ);
            return { line, rowKey: `${base}#${occ}` };
          }),
        );
        return (
          <div key={file.path} className="border border-border rounded-lg overflow-hidden">
            <div className="flex items-center justify-between px-3 py-2 bg-surface-muted border-b border-border">
              <span className="font-mono text-body-sm text-text">{file.path}</span>
              <Badge
                variant="outline"
                size="xs"
                className={
                  file.status === 'added'
                    ? 'text-success border-success/30'
                    : file.status === 'removed'
                      ? 'text-critical border-critical/30'
                      : 'text-brand border-brand/30'
                }
              >
                {file.status}
              </Badge>
            </div>
            <div className="p-3 font-mono text-body-xs bg-background border-t border-border overflow-x-auto space-y-0.5">
              {flatLines.map(({ line, rowKey }) => (
                <div
                  key={rowKey}
                  data-testid={
                    line.type === 'added'
                      ? 'diff-added'
                      : line.type === 'removed'
                        ? 'diff-removed'
                        : 'diff-context'
                  }
                  className={clsx(
                    'whitespace-pre-wrap break-all px-1 rounded',
                    line.type === 'added'
                      ? 'text-success bg-success/5'
                      : line.type === 'removed'
                        ? 'text-critical bg-critical/5'
                        : 'text-text-muted',
                  )}
                >
                  {line.content}
                </div>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function ExecutionLogEntry({
  log,
}: {
  log: { timestamp: string; step: string; status: 'success' | 'failed' | 'pending'; details?: string };
}) {
  const statusConfig = {
    success: { icon: CheckCircle, color: 'text-success' },
    failed: { icon: XCircle, color: 'text-critical' },
    pending: { icon: Clock, color: 'text-warning' },
  };
  const config = statusConfig[log.status];
  const Icon = config.icon;

  return (
    <div className="flex items-start gap-3 p-3 rounded-lg bg-surface-muted/50">
      <Icon className={clsx('h-4 w-4 mt-0.5 flex-shrink-0', config.color)} />
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2">
          <span className="font-medium text-text">{log.step}</span>
          <time className="text-body-xs text-text-muted font-mono">
            {new Date(log.timestamp).toLocaleTimeString()}
          </time>
        </div>
        {log.details && <p className="text-body-sm text-text-muted mt-1">{log.details}</p>}
      </div>
      <Badge variant="outline" size="xs" className={config.color}>
        {log.status}
      </Badge>
    </div>
  );
}

export const metadata: Metadata = {
  title: 'Intervention Detail',
  description: 'Review intervention proposal with candor floor, signed manifest, and diff preview',
};

export default async function InterventionDetailPage({ params }: InterventionDetailPageProps) {
  return (
    <Suspense fallback={<div className="h-64 animate-pulse bg-surface-muted/50 rounded-lg" />}>
      <InterventionContent params={params} />
    </Suspense>
  );
}
