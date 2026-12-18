'use client';
// web/src/app/(dashboard)/interventions/page.tsx
// Interventions — Zero-LLM Action security gates, signed manifests, human merge, mechanical rollback, and Autonomy Dial Ledger.

import * as React from 'react';
import { Suspense } from 'react';
import { useSearchParams } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  DialSliderCard,
  DiffPreview,
  EmptyStates,
  Panel,
  PanelDivider,
  PanelSection,
  type DialPosition,
} from '@engenox/design-system/patterns';
import {
  Badge,
  Button,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@engenox/design-system/primitives';
import {
  AlertTriangle,
  Check,
  Clock,
  FileText,
  KeyRound,
  Lock,
  Pause,
  Play,
  RotateCcw,
  Settings,
  Shield,
  ShieldCheck,
  X,
  Zap,
} from 'lucide-react';
import { parseUnifiedDiffToPreviewFiles } from '@/lib/action/diff-parser';
import type { DialStatePayload } from '@/components/InterventionActionControls';

interface ManifestInfo {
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

interface Proposal {
  id: string;
  conflictId?: string;
  title: string;
  description: string;
  type: 'schema' | 'content' | 'technical' | 'competitive';
  status:
    | 'draft'
    | 'pending'
    | 'approved'
    | 'rejected'
    | 'executing'
    | 'completed'
    | 'failed'
    | 'rolled_back';
  priority: 'low' | 'medium' | 'high' | 'critical';
  createdAt: string;
  prUrl?: string;
  patch?: string;
  allowListGlob?: string;
  cedarAudit?: string[];
  diffReview?: { blocked?: boolean; reasons?: string[]; matchedGlob?: string };
  mergeCommitSha?: string;
  rejectReason?: string;
  rolledBackAt?: string;
  rollbackReason?: string;
  rollbackHashApplied?: string;
  manifest?: ManifestInfo;
  estimatedImpact: { metric: string; uplift: number; ci: [number, number] };
  diffFiles: { path: string; status: string; changes: number }[];
  dryRunResults?: { success: boolean; errors: string[]; previewUrl?: string };
}

function InterventionsContent() {
  const fixtureProposals: Proposal[] = [
    {
      id: 'prop_1',
      title: 'Add Organization schema.org markup to homepage',
      description: 'Inject JSON-LD with legalName, foundingDate, founders, and sameAs profiles.',
      type: 'schema',
      status: 'pending',
      priority: 'high',
      createdAt: '2024-01-15T10:30:00Z',
      estimatedImpact: { metric: 'Entity recognition confidence', uplift: 18, ci: [8, 28] },
      diffFiles: [{ path: 'schema.jsonld', status: 'added', changes: 1 }],
      dryRunResults: { success: true, errors: [], previewUrl: '/preview/prop_1' },
    },
  ];

  const queryClient = useQueryClient();
  const searchParams = useSearchParams();
  const initialConflictFilter = searchParams.get('conflictId') ?? '';
  const [conflictFilter, setConflictFilter] = React.useState<string>(initialConflictFilter);
  const [dryRunMode, setDryRunMode] = React.useState<boolean>(true);
  const [activeTab, setActiveTab] = React.useState<string>('all');
  const [dialFeedback, setDialFeedback] = React.useState<{
    kind: 'info' | 'warning' | 'error';
    message: string;
  } | null>(null);

  const proposalsQuery = useQuery({
    queryKey: ['interventions'],
    queryFn: async () => {
      const res = await fetch('/api/interventions', { cache: 'no-store' });
      if (!res.ok) {
        throw new Error(`Failed to fetch proposals (${res.status})`);
      }
      return res.json() as Promise<{
        proposals?: Partial<Proposal>[];
        live?: boolean;
        mode?: string;
        llmCount?: number;
      }>;
    },
  });

  const dialQuery = useQuery({
    queryKey: ['dial'],
    queryFn: async () => {
      const res = await fetch('/api/dial', { cache: 'no-store' });
      if (!res.ok) {
        throw new Error(`Failed to fetch dial state (${res.status})`);
      }
      return res.json() as Promise<DialStatePayload>;
    },
  });

  const githubQuery = useQuery({
    queryKey: ['github-config'],
    queryFn: async () => {
      const res = await fetch('/api/github', { cache: 'no-store' });
      if (!res.ok) return { connected: false };
      return res.json() as Promise<{
        connected?: boolean;
        githubRepo?: string;
        baseBranch?: string;
        repoUrl?: string;
      }>;
    },
  });

  const proposeMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch('/api/interventions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          conflictId: `conflict-${Date.now()}`,
          params: {
            dryRun: dryRunMode,
            dialLevel: dialQuery.data?.currentDialPosition ?? 1,
          },
        }),
      });
      const json = (await res.json()) as { error?: string };
      if (!res.ok) {
        throw new Error(json.error ?? 'Failed to propose intervention');
      }
      return json;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['interventions'] });
      void queryClient.invalidateQueries({ queryKey: ['dial'] });
    },
  });

  const dialMutation = useMutation({
    mutationFn: async (params: { action: 'propose' | 'escalate' | 'demote'; dialLevel?: string }) => {
      const res = await fetch('/api/dial', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: params.action,
          blastRadius: 'single_page',
          dialLevel: params.dialLevel ?? 'propose',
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
          message: `Escalation denied by 3-Axis + Cedar Gate: ${reasons || 'Insufficient empirical evidence (0/3 axes cleared)'}`,
        });
      } else {
        setDialFeedback({
          kind: 'info',
          message: `Dial Ledger appended (${data.decision?.toUpperCase() ?? 'ALLOW'}): ${reasons || 'Policy permitted'}`,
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

  const handleDialSlide = (targetPos: DialPosition) => {
    const action: 'propose' | 'escalate' | 'demote' =
      targetPos > 1 ? 'escalate' : targetPos === 0 ? 'demote' : 'propose';
    const dialLevel =
      targetPos === 0
        ? 'read'
        : targetPos === 1
          ? 'propose'
          : targetPos === 2
            ? 'execute_with_approval'
            : 'autonomous';
    dialMutation.mutate({ action, dialLevel });
  };

  const liveProposals: Proposal[] = (proposalsQuery.data?.proposals ?? []).map((p, idx) => ({
    id: p.id ?? `live-${idx}`,
    ...(p.conflictId ? { conflictId: p.conflictId } : {}),
    title: p.title ?? `Intervention ${p.id ?? idx + 1}`,
    description: p.description ?? 'Generated from live ActionService proposal queue.',
    type: (p.type ?? 'schema') as Proposal['type'],
    status: (p.status ?? 'pending') as Proposal['status'],
    priority: (p.priority ?? 'medium') as Proposal['priority'],
    createdAt: p.createdAt ?? new Date().toISOString(),
    ...(p.prUrl ? { prUrl: p.prUrl } : {}),
    ...(p.patch ? { patch: p.patch } : {}),
    ...(p.allowListGlob ? { allowListGlob: p.allowListGlob } : {}),
    ...(p.cedarAudit ? { cedarAudit: p.cedarAudit } : {}),
    ...(p.diffReview ? { diffReview: p.diffReview } : {}),
    ...(p.mergeCommitSha ? { mergeCommitSha: p.mergeCommitSha } : {}),
    ...(p.rejectReason ? { rejectReason: p.rejectReason } : {}),
    ...(p.rolledBackAt ? { rolledBackAt: p.rolledBackAt } : {}),
    ...(p.rollbackReason ? { rollbackReason: p.rollbackReason } : {}),
    ...(p.rollbackHashApplied ? { rollbackHashApplied: p.rollbackHashApplied } : {}),
    ...(p.manifest ? { manifest: p.manifest } : {}),
    estimatedImpact: p.estimatedImpact ?? { metric: 'AI citation share', uplift: 10, ci: [3, 18] },
    diffFiles: p.diffFiles ?? [],
    ...(p.diffReview
      ? {
          dryRunResults: {
            success: !p.diffReview.blocked,
            errors: p.diffReview.reasons ?? [],
            ...(p.prUrl ? { previewUrl: p.prUrl } : {}),
          },
        }
      : {}),
  }));

  const isLive = Boolean(proposalsQuery.data?.live);
  const allProposals = isLive
    ? liveProposals
    : liveProposals.length > 0
      ? liveProposals
      : fixtureProposals;

  const filtered = allProposals.filter((p) => {
    if (conflictFilter && p.conflictId !== conflictFilter && p.id !== conflictFilter) {
      return false;
    }
    if (activeTab === 'all') return true;
    if (activeTab === 'pending') return ['pending', 'draft'].includes(p.status);
    if (activeTab === 'approved') return ['approved', 'executing'].includes(p.status);
    return ['completed', 'failed', 'rolled_back', 'rejected'].includes(p.status);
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
    <div className="space-y-6">
      {/* Header with live Autonomy Dial */}
      <div className="flex flex-col lg:flex-row lg:items-end lg:justify-between gap-6">
        <div className="space-y-3">
          <div>
            <h1 className="text-heading-xl font-bold text-text">Interventions</h1>
            <p className="text-body-sm text-text-muted mt-1">
              Deterministic Step 3 Action boundary: Allow-list → DiffReviewer → Cedar Two-Pass → Ed25519 Signed Manifest → Human Merge.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={isLive ? 'success' : 'warning'} size="xs">
              {isLive ? 'Action Live (:9091)' : 'Preview Fixture'}
            </Badge>
            <Badge variant="outline" size="xs">
              <Lock className="h-3 w-3 mr-1" />
              Zero LLMs ({proposalsQuery.data?.llmCount ?? dialQuery.data?.llmCount ?? 0} LLMs)
            </Badge>
            {proposalsQuery.data?.mode && (
              <Badge
                variant={githubQuery.data?.connected ? 'success' : 'outline'}
                size="xs"
              >
                {githubQuery.data?.connected && githubQuery.data.githubRepo
                  ? `GitHub PR Target: ${githubQuery.data.githubRepo} (${githubQuery.data.baseBranch ?? 'main'})`
                  : `Mode: ${proposalsQuery.data.mode}`}
              </Badge>
            )}
            {!githubQuery.data?.connected && (
              <Button
                variant="secondary"
                size="xs"
                onClick={() => (window.location.href = '/settings')}
              >
                Connect GitHub Repo
              </Button>
            )}
            <Button
              variant="primary"
              size="sm"
              onClick={() => proposeMutation.mutate()}
              disabled={proposeMutation.isPending}
            >
              <Zap className="h-3.5 w-3.5 mr-1.5" />
              {proposeMutation.isPending ? 'Proposing...' : 'Propose Intervention'}
            </Button>
          </div>
          {proposeMutation.isError && (
            <p className="text-body-xs text-warning">
              {proposeMutation.error instanceof Error ? proposeMutation.error.message : 'Propose failed'}
            </p>
          )}
        </div>
        <DialSliderCard
          value={dialPos}
          onChange={handleDialSlide}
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
      </div>

      {conflictFilter && (
        <div className="p-3 rounded-lg border border-brand/30 bg-brand/5 text-body-xs flex items-center justify-between gap-3">
          <span>
            Filtered for conflict <code className="font-mono text-text">{conflictFilter}</code> ({filtered.length} matching proposal{filtered.length === 1 ? '' : 's'})
          </span>
          <Button variant="ghost" size="xs" onClick={() => setConflictFilter('')}>
            Show all proposals
          </Button>
        </div>
      )}

      {dialFeedback && (
        <div
          className={`p-3 rounded-lg border text-body-sm flex items-center justify-between gap-3 ${
            dialFeedback.kind === 'error'
              ? 'bg-critical/10 border-critical/20 text-critical'
              : dialFeedback.kind === 'warning'
                ? 'bg-warning/10 border-warning/20 text-warning'
                : 'bg-brand/10 border-brand/20 text-text'
          }`}
        >
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 flex-shrink-0" />
            <span>{dialFeedback.message}</span>
          </div>
          <Button variant="ghost" size="sm" onClick={() => setDialFeedback(null)}>
            Dismiss
          </Button>
        </div>
      )}

      {/* Autonomy Dial Ledger & Zero-LLM Safety Gates */}
      <Panel variant="outlined" density="comfortable">
        <PanelSection
          title={
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <ShieldCheck className="h-4 w-4 text-brand" />
                <span>Autonomy Dial Ledger &amp; Zero-LLM Safety Gates</span>
              </div>
              <div className="flex items-center gap-2">
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={dialMutation.isPending}
                  onClick={() => dialMutation.mutate({ action: 'escalate', dialLevel: 'execute_with_approval' })}
                >
                  Simulate Escalation Check
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={dialMutation.isPending}
                  onClick={() => dialMutation.mutate({ action: 'demote', dialLevel: 'propose' })}
                >
                  Trigger Safety Demote
                </Button>
              </div>
            </div>
          }
          description="Escalation requires all 3 empirical axes (Calibration Coverage, Human Approval Rate, Pooled Overlap). Denied attempts are logged append-only."
        >
          <div className="grid md:grid-cols-3 gap-4 mb-4">
            <div className="p-3 rounded-lg border border-border bg-surface-muted/40 space-y-1.5">
              <div className="text-body-xs font-medium text-text-muted">Three-Axis Watchdog</div>
              <div className="text-body-sm font-semibold text-text">
                {threeAxis?.axesCleared ?? 0}/3 axes cleared (Level: {dialQuery.data?.currentDialLevel ?? 'propose'})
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
            </div>

            <div className="p-3 rounded-lg border border-border bg-surface-muted/40 space-y-1.5">
              <div className="text-body-xs font-medium text-text-muted">Allow-List &amp; Non-Overridable Deny-Globs</div>
              <div className="text-body-xs font-mono text-text">
                Allow: {(dialQuery.data?.allowList?.allowGlobs ?? ['schema.jsonld', 'content-brief.md']).join(', ')}
              </div>
              <div className="text-body-xs font-mono text-text-muted">
                Deny (Platform): {(dialQuery.data?.allowList?.platformDenyGlobs ?? ['**/.env*', '**/package.json', '**/*.sh']).slice(0, 4).join(', ')}
              </div>
            </div>

            <div className="p-3 rounded-lg border border-border bg-surface-muted/40 space-y-1.5">
              <div className="text-body-xs font-medium text-text-muted">Demote-on-Alert Watchdog</div>
              <div className="text-body-sm font-semibold text-text">
                {demoteOnAlert?.active ? 'DEMOTION ACTIVE' : 'Armed (Threshold: 2 alerts or 1 regret)'}
              </div>
              <div className="text-body-xs text-text-muted">
                Alerts in window: {demoteOnAlert?.alertCount ?? 0}/{demoteOnAlert?.alertThreshold ?? 2} · Regret: {demoteOnAlert?.hasRegret ? 'YES' : 'No'}
              </div>
            </div>
          </div>

          {dialQuery.data?.ledger && dialQuery.data.ledger.length > 0 ? (
            <div className="overflow-x-auto border border-border rounded-lg">
              <table className="w-full text-left text-body-xs">
                <thead className="bg-surface-muted text-text-muted border-b border-border">
                  <tr>
                    <th className="px-3 py-2 font-medium">Action</th>
                    <th className="px-3 py-2 font-medium">Decision</th>
                    <th className="px-3 py-2 font-medium">Axes</th>
                    <th className="px-3 py-2 font-medium">Reason</th>
                    <th className="px-3 py-2 font-medium">Timestamp</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {dialQuery.data.ledger.slice(0, 6).map((entry) => (
                    <tr key={entry.id}>
                      <td className="px-3 py-2 font-mono">{entry.action}</td>
                      <td className="px-3 py-2">
                        <Badge variant={entry.decision === 'allow' ? 'success' : 'critical'} size="xs">
                          {entry.decision.toUpperCase()}
                        </Badge>
                      </td>
                      <td className="px-3 py-2 font-mono">{entry.axisCount}/3</td>
                      <td className="px-3 py-2 text-text-muted">{entry.reasons.filter(Boolean).join(' · ') || '—'}</td>
                      <td className="px-3 py-2 font-mono text-text-muted">{new Date(entry.txTime).toLocaleTimeString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="text-body-xs text-text-muted">
              No dial transitions logged yet. Click &ldquo;Simulate Escalation Check&rdquo; or propose an intervention to record an append-only Cedar ledger entry.
            </p>
          )}
        </PanelSection>
      </Panel>

      {/* Tabs */}
      <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v)}>
        <TabsList>
          <TabsTrigger value="all">All ({allProposals.length})</TabsTrigger>
          <TabsTrigger value="pending">
            Pending ({allProposals.filter((p) => ['pending', 'draft'].includes(p.status)).length})
          </TabsTrigger>
          <TabsTrigger value="approved">
            Approved ({allProposals.filter((p) => ['approved', 'executing'].includes(p.status)).length})
          </TabsTrigger>
          <TabsTrigger value="completed">
            Completed / Closed ({allProposals.filter((p) => ['completed', 'failed', 'rolled_back', 'rejected'].includes(p.status)).length})
          </TabsTrigger>
        </TabsList>

        {(['all', 'pending', 'approved', 'completed'] as const).map((tabKey) => (
          <TabsContent key={tabKey} value={tabKey} className="mt-6 space-y-4">
            {filtered.map((proposal) => (
              <ProposalCard key={proposal.id} proposal={proposal} />
            ))}
          </TabsContent>
        ))}
      </Tabs>

      {filtered.length === 0 && (
        <EmptyStates.NoProposals
          customPrimaryAction={{
            label: 'Run AtlasCycle',
            onClick: () => {
              window.location.href = '/perception';
            },
          }}
        />
      )}
    </div>
  );
}

function ProposalCard({ proposal }: { proposal: Proposal }) {
  const queryClient = useQueryClient();
  const [actionError, setActionError] = React.useState<string | null>(null);

  const lifecycleMutation = useMutation({
    mutationFn: async (action: 'merge' | 'reject' | 'rollback') => {
      const reason =
        action === 'reject'
          ? 'Rejected by human reviewer'
          : action === 'rollback'
            ? 'Mechanical rollback executed from Interventions queue'
            : undefined;
      const res = await fetch(`/api/interventions/${encodeURIComponent(proposal.id)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, ...(reason ? { reason } : {}) }),
      });
      const json = (await res.json()) as { error?: string };
      if (!res.ok) {
        throw new Error(json.error ?? `Proposal ${action} failed`);
      }
      return json;
    },
    onSuccess: () => {
      setActionError(null);
      void queryClient.invalidateQueries({ queryKey: ['interventions'] });
      void queryClient.invalidateQueries({ queryKey: ['dial'] });
    },
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : 'Action failed');
    },
  });

  const statusConfig = {
    draft: { label: 'Draft', icon: FileText, color: 'text-text-muted bg-surface-muted' },
    pending: { label: 'Pending Review', icon: Clock, color: 'text-warning bg-warning/10 border-warning/20' },
    approved: { label: 'Approved', icon: Check, color: 'text-success bg-success/10 border-success/20' },
    rejected: { label: 'Rejected', icon: X, color: 'text-critical bg-critical/10 border-critical/20' },
    executing: { label: 'Executing', icon: Play, color: 'text-brand bg-brand/10 border-brand/20' },
    completed: { label: 'Merged (Human)', icon: Shield, color: 'text-success bg-success/10 border-success/20' },
    rolled_back: { label: 'Rolled Back', icon: RotateCcw, color: 'text-warning bg-warning/10 border-warning/20' },
    failed: { label: 'Failed', icon: AlertTriangle, color: 'text-critical bg-critical/10 border-critical/20' },
  };

  const config = statusConfig[proposal.status];
  const Icon = config.icon;
  const diffs = parseUnifiedDiffToPreviewFiles(proposal.patch, proposal.diffFiles);

  return (
    <Panel variant="outlined" density="comfortable">
      <PanelSection
        title={
          <div className="flex items-start justify-between">
            <div className="flex-1">
              <div className="flex items-center gap-2 mb-1">
                <h3 className="text-heading-sm font-semibold text-text">{proposal.title}</h3>
                <Badge
                  variant={
                    proposal.priority === 'critical'
                      ? 'critical'
                      : proposal.priority === 'high'
                        ? 'warning'
                        : 'outline'
                  }
                  size="xs"
                >
                  {proposal.priority}
                </Badge>
              </div>
              <p className="text-body-sm text-text-muted">{proposal.description}</p>
            </div>
            <div className="flex items-center gap-2 ml-4">
              <Badge variant="outline" size="xs" className={config.color}>
                <Icon className="h-3 w-3 mr-1" aria-hidden="true" />
                {config.label}
              </Badge>
            </div>
          </div>
        }
        description={
          <div className="flex flex-wrap items-center gap-3 text-body-xs text-text-muted">
            <span>
              <FileText className="h-3 w-3 inline mr-1" /> {diffs.length} file(s)
            </span>
            {proposal.allowListGlob && (
              <span className="font-mono">Allow-glob: {proposal.allowListGlob}</span>
            )}
            {proposal.manifest?.signatureVerified && (
              <Badge variant="success" size="xs">
                <KeyRound className="h-3 w-3 mr-1" />
                Ed25519 Signed
              </Badge>
            )}
            {proposal.manifest?.rollbackHash && (
              <span className="font-mono">
                Rollback SHA-256: {proposal.manifest.rollbackHash.slice(0, 12)}...
              </span>
            )}
            {proposal.mergeCommitSha && (
              <span className="font-mono text-success">Commit: {proposal.mergeCommitSha}</span>
            )}
          </div>
        }
      >
        {/* Real Diff preview */}
        <DiffPreview diffs={diffs} defaultView="unified" maxLinesPerFile={50} />

        {/* Cedar / DiffReview summary */}
        {((proposal.cedarAudit && proposal.cedarAudit.length > 0) || proposal.diffReview) && (
          <div className="mt-3 flex flex-wrap items-center gap-2 text-body-xs">
            <Badge variant={proposal.diffReview?.blocked ? 'critical' : 'success'} size="xs">
              {proposal.diffReview?.blocked ? 'DiffReviewer Blocked' : 'DiffReviewer Passed (0 LLMs)'}
            </Badge>
            {(proposal.cedarAudit ?? []).map((audit, idx) => (
              <Badge key={`${proposal.id}-audit-${idx}`} variant="outline" size="xs">
                Cedar: {audit}
              </Badge>
            ))}
          </div>
        )}

        {actionError && (
          <p className="mt-2 text-body-xs text-critical">{actionError}</p>
        )}

        {/* Actions */}
        <PanelDivider className="my-3" />
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-2 text-body-xs text-text-muted">
            {proposal.dryRunResults && (
              <Badge
                variant={proposal.dryRunResults.success ? 'success' : 'critical'}
                size="xs"
              >
                {proposal.dryRunResults.success ? 'Gate Checks Passed' : 'Gate Checks Failed'}
              </Badge>
            )}
            {proposal.prUrl &&
              (/^https?:\/\//i.test(proposal.prUrl) ? (
                <a
                  href={proposal.prUrl}
                  target="_blank"
                  rel="noreferrer noopener"
                  className="font-mono text-brand hover:underline"
                >
                  {proposal.prUrl}
                </a>
              ) : (
                <span className="font-mono">{proposal.prUrl}</span>
              ))}
          </div>
          <div className="flex items-center gap-2">
            {proposal.status === 'pending' && (
              <>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={lifecycleMutation.isPending}
                  onClick={() => lifecycleMutation.mutate('reject')}
                >
                  <X className="h-3.5 w-3.5 mr-1.5" />
                  Reject
                </Button>
                {proposal.prUrl && /^https:\/\/github\.com\//i.test(proposal.prUrl) && (
                  <Button variant="primary" size="sm" asChild>
                    <a href={proposal.prUrl} target="_blank" rel="noopener noreferrer">
                      <Check className="h-3.5 w-3.5 mr-1.5" />
                      Review &amp; Merge on GitHub ↗
                    </a>
                  </Button>
                )}
                <Button
                  variant={proposal.prUrl && /^https:\/\/github\.com\//i.test(proposal.prUrl) ? 'secondary' : 'primary'}
                  size="sm"
                  disabled={lifecycleMutation.isPending}
                  onClick={() => lifecycleMutation.mutate('merge')}
                >
                  <Check className="h-3.5 w-3.5 mr-1.5" />
                  {lifecycleMutation.isPending
                    ? 'Syncing...'
                    : proposal.prUrl && /^https:\/\/github\.com\//i.test(proposal.prUrl)
                      ? 'Sync GitHub Merge Status'
                      : 'Mark Merged (Local Stage)'}
                </Button>
              </>
            )}
            {(proposal.status === 'completed' || proposal.status === 'pending') &&
              proposal.manifest?.rollbackHash && (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={lifecycleMutation.isPending}
                  onClick={() => lifecycleMutation.mutate('rollback')}
                >
                  <RotateCcw className="h-3.5 w-3.5 mr-1.5" />
                  Mechanical Rollback
                </Button>
              )}
            {proposal.status === 'executing' && (
              <Button variant="secondary" size="sm" disabled>
                <Pause className="h-3.5 w-3.5 mr-1.5" />
                Executing...
              </Button>
            )}
            <Button variant="ghost" size="sm" asChild>
              <a href={`/interventions/${proposal.id}`}>
                <Settings className="h-3.5 w-3.5 mr-1.5" />
                Details
              </a>
            </Button>
          </div>
        </div>
      </PanelSection>
    </Panel>
  );
}

export default function InterventionsPage() {
  return (
    <Suspense fallback={<div className="h-64 animate-pulse bg-surface-muted/50 rounded-lg" />}>
      <InterventionsContent />
    </Suspense>
  );
}
