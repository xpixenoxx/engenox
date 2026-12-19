'use client';
// web/src/components/InterventionActionControls.tsx
// Interactive client controls for ActionService proposal lifecycle (merge, reject, rollback) and live Autonomy Dial.

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { DialSliderCard, type DialPosition, Panel, PanelSection } from '@engenox/design-system/patterns';
import { Badge, Button, Separator } from '@engenox/design-system/primitives';
import { AlertTriangle, CheckCircle, Eye, RotateCcw, Settings, ShieldAlert, XCircle } from 'lucide-react';

export interface DialStatePayload {
  live?: boolean;
  currentDialLevel?: string;
  currentDialPosition?: number;
  llmCount?: number;
  threeAxis?: {
    calibrationCoverage?: boolean;
    humanApprovalRate?: boolean;
    pooledOverlap?: boolean;
    axesCleared?: number;
    details?: string;
  };
  demoteOnAlert?: {
    active?: boolean;
    alertCount?: number;
    alertThreshold?: number;
    hasRegret?: boolean;
    reason?: string;
  };
  allowList?: {
    allowGlobs?: string[];
    platformDenyGlobs?: string[];
  };
  ledger?: Array<{
    id: string;
    action: string;
    axisCount: number;
    decision: string;
    reasons: string[];
    txTime: string;
    blastRadius: string;
    dialLevel: string;
  }>;
}

interface InterventionActionControlsProps {
  proposalId: string;
  status: string;
  prUrl?: string;
  rollbackHash?: string;
  mergeCommitSha?: string;
  rollbackHashApplied?: string;
}

export function InterventionActionControls({
  proposalId,
  status,
  prUrl,
  rollbackHash,
  mergeCommitSha,
  rollbackHashApplied,
}: InterventionActionControlsProps) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const [dryRunMode, setDryRunMode] = React.useState(true);
  const [feedback, setFeedback] = React.useState<{
    kind: 'info' | 'warning' | 'error';
    message: string;
  } | null>(null);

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
      router.refresh();
      const reasons = (data.reasons ?? []).filter(Boolean).join(' · ');
      if (data.decision === 'deny') {
        setFeedback({
          kind: 'warning',
          message: `Dial transition denied by gate: ${reasons || 'Insufficient 3-axis empirical evidence'}`,
        });
      } else {
        setFeedback({
          kind: 'info',
          message: `Dial ledger updated: ${reasons || 'Permitted by Cedar policy'}`,
        });
      }
    },
    onError: (err) => {
      setFeedback({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Dial transition failed',
      });
    },
  });

  const lifecycleMutation = useMutation({
    mutationFn: async (action: 'merge' | 'reject' | 'rollback') => {
      const reason =
        action === 'reject'
          ? 'Rejected during human Co-Pilot review'
          : action === 'rollback'
            ? 'Mechanical rollback executed from Intervention Detail'
            : undefined;
      const res = await fetch(`/api/interventions/${encodeURIComponent(proposalId)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, ...(reason ? { reason } : {}) }),
      });
      const json = (await res.json()) as {
        error?: string;
        rollbackHashApplied?: string;
        proposal?: { mergeCommitSha?: string; state?: string };
      };
      if (!res.ok) {
        throw new Error(json.error ?? `Action ${action} failed`);
      }
      return { action, json };
    },
    onSuccess: ({ action, json }) => {
      void queryClient.invalidateQueries({ queryKey: ['interventions'] });
      void queryClient.invalidateQueries({ queryKey: ['dial'] });
      router.refresh();
      if (action === 'merge') {
        setFeedback({
          kind: 'info',
          message: `Merged by human operator (commit ${json.proposal?.mergeCommitSha ?? 'staged'}). Ready for Measurement.`,
        });
      } else if (action === 'rollback') {
        setFeedback({
          kind: 'warning',
          message: `Mechanical rollback applied (hash ${json.rollbackHashApplied?.slice(0, 12) ?? 'staged'}). Dial auto-demoted.`,
        });
      } else {
        setFeedback({
          kind: 'info',
          message: 'Proposal closed/rejected by reviewer.',
        });
      }
    },
    onError: (err) => {
      setFeedback({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Action failed',
      });
    },
  });

  const rawPos = dialQuery.data?.currentDialPosition ?? 1;
  const dialPos = Math.min(3, Math.max(0, rawPos)) as DialPosition;
  const demoteAlert = dialQuery.data?.demoteOnAlert;
  const threeAxis = dialQuery.data?.threeAxis;
  const failedAxes: number[] = [];
  if (threeAxis) {
    if (!threeAxis.calibrationCoverage) failedAxes.push(0);
    if (!threeAxis.humanApprovalRate) failedAxes.push(1);
    if (!threeAxis.pooledOverlap) failedAxes.push(2);
  }
  const demotionAlertProp = demoteAlert?.active
    ? {
        active: true,
        axes: failedAxes.length > 0 ? failedAxes : [0, 1, 2],
        reason: demoteAlert.reason || 'Demote-on-alert active',
      }
    : undefined;

  return (
    <div className="space-y-6">
      {/* Live Autonomy Dial */}
      <Panel variant="outlined" density="comfortable" data-testid="autonomy-dial">
        <PanelSection
          title="Autonomy Dial"
          description="Controls write authority. Default: Propose (Co-Pilot). Zero LLMs."
        >
          <div className="space-y-3">
            <div className="flex items-center justify-between text-body-xs">
              <Badge variant={dialQuery.data?.live ? 'success' : 'warning'} size="xs">
                {dialQuery.data?.live ? 'Cedar + Dial Ledger Live' : 'Offline Fallback'}
              </Badge>
              <Badge variant="outline" size="xs">
                3-Axis: {threeAxis?.axesCleared ?? 0}/3
              </Badge>
            </div>
            <DialSliderCard
              data-testid="dial-slider"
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
          </div>
        </PanelSection>
      </Panel>

      {/* Lifecycle Actions */}
      <Panel variant="outlined" density="comfortable">
        <PanelSection
          title="Human Merge &amp; Rollback Gate"
          description="Engenox never auto-merges in Co-pilot mode — merge directly in GitHub, then sync status."
        >
          <div className="space-y-3">
            {status === 'pending' && (
              <>
                {prUrl && /^https:\/\/github\.com\//i.test(prUrl) && (
                  <Button
                    variant="primary"
                    size="sm"
                    className="w-full justify-start"
                    asChild
                  >
                    <a href={prUrl} target="_blank" rel="noopener noreferrer">
                      <CheckCircle className="h-4 w-4 mr-2" />
                      Review &amp; Merge on GitHub ↗
                    </a>
                  </Button>
                )}
                <Button
                  data-testid="propose-button"
                  variant={prUrl && /^https:\/\/github\.com\//i.test(prUrl) ? 'secondary' : 'primary'}
                  size="sm"
                  className="w-full justify-start"
                  disabled={lifecycleMutation.isPending}
                  onClick={() => lifecycleMutation.mutate('merge')}
                >
                  <CheckCircle className="h-4 w-4 mr-2" />
                  {lifecycleMutation.isPending
                    ? 'Syncing...'
                    : prUrl && /^https:\/\/github\.com\//i.test(prUrl)
                      ? 'Sync GitHub Merge Status'
                      : 'Mark Merged (Local Stage)'}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  className="w-full justify-start text-critical"
                  disabled={lifecycleMutation.isPending}
                  onClick={() => lifecycleMutation.mutate('reject')}
                >
                  <XCircle className="h-4 w-4 mr-2" />
                  Reject Proposal
                </Button>
              </>
            )}

            {(status === 'pending' || status === 'completed' || status === 'approved') && rollbackHash && (
              <Button
                variant="secondary"
                size="sm"
                className="w-full justify-start text-warning"
                disabled={lifecycleMutation.isPending}
                onClick={() => lifecycleMutation.mutate('rollback')}
              >
                <RotateCcw className="h-4 w-4 mr-2" />
                Mechanical Rollback ({rollbackHash.slice(0, 10)}...)
              </Button>
            )}

            {status === 'completed' && (
              <div className="p-2.5 rounded-md bg-success/10 border border-success/20 text-body-xs text-success">
                Merged cleanly{mergeCommitSha ? ` · ${mergeCommitSha}` : ''}. Ready for Step 4 Measurement.
              </div>
            )}

            {status === 'rolled_back' && (
              <div className="p-2.5 rounded-md bg-warning/10 border border-warning/20 text-body-xs text-warning">
                Rolled back deterministically{rollbackHashApplied ? ` (${rollbackHashApplied.slice(0, 12)})` : ''}. Dial safety-demoted.
              </div>
            )}

            {status === 'rejected' && (
              <div className="p-2.5 rounded-md bg-critical/10 border border-critical/20 text-body-xs text-critical">
                Proposal rejected by human reviewer.
              </div>
            )}

            {feedback && (
              <div
                data-testid="action-feedback"
                className={`p-2.5 rounded-md border text-body-xs flex items-start gap-2 ${
                  feedback.kind === 'error'
                    ? 'bg-critical/10 border-critical/20 text-critical'
                    : feedback.kind === 'warning'
                      ? 'bg-warning/10 border-warning/20 text-warning'
                      : 'bg-brand/10 border-brand/20 text-text'
                }`}
              >
                {feedback.kind === 'error' || feedback.kind === 'warning' ? (
                  <AlertTriangle className="h-3.5 w-3.5 mt-0.5 flex-shrink-0" />
                ) : (
                  <ShieldAlert className="h-3.5 w-3.5 mt-0.5 flex-shrink-0 text-brand" />
                )}
                <span>{feedback.message}</span>
              </div>
            )}

            <Separator className="my-2" />

            {prUrl && (
              <div className="text-body-xs font-mono text-text-muted break-all px-1">
                Target PR: {prUrl}
              </div>
            )}

            <Button variant="secondary" size="sm" className="w-full justify-start" asChild>
              <a href="/report">
                <Eye className="h-4 w-4 mr-2" />
                View Measurement & Candor Report
              </a>
            </Button>
            <Button variant="ghost" size="sm" className="w-full justify-start" asChild>
              <a href="/interventions">
                <Settings className="h-4 w-4 mr-2" />
                All Interventions & Dial Ledger
              </a>
            </Button>
          </div>
        </PanelSection>
      </Panel>
    </div>
  );
}
