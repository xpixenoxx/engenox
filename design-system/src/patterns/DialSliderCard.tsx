// design-system/src/patterns/DialSliderCard.tsx
// DialSliderCard — 4-tier autonomy dial with metaphor labels, three-axis ledger explainer, demotion-on-alert

import * as React from 'react';
import { clsx } from 'clsx';
import { Slider } from '../primitives/Slider';
import { Switch } from '../primitives/Switch';
import { Badge } from '../primitives/Badge';
import { Button } from '../primitives/Button';
import { Panel, PanelSection } from './Panel';
import { IntegrityChip, IntegrityDot } from './IntegrityChip';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '../primitives/Tooltip';
import { Info, AlertTriangle, CheckCircle, XCircle, Lock } from 'lucide-react';

export type DialPosition = 0 | 1 | 2 | 3;

export interface DialAxisStatus {
  calibrationCleared: boolean;
  humanApprovalCleared: boolean;
  pooledOverlapCleared: boolean;
}

const DIAL_CONFIG: Record<DialPosition, { label: string; shortLabel: string; metaphor: string; description: string; color: string }> = {
  0: {
    label: 'Off',
    shortLabel: 'Off',
    metaphor: 'Observe only',
    description: 'Observe only. No PRs drafted.',
    color: 'intelligence-idle',
  },
  1: {
    label: 'Co-pilot',
    shortLabel: 'Co-pilot',
    metaphor: 'Default MVP',
    description: 'Draft PRs. Human reviews and merges in GitHub.',
    color: 'intelligence-probing',
  },
  2: {
    label: 'Auto-pilot with review',
    shortLabel: 'Auto-pilot w/ review',
    metaphor: 'Locked in MVP',
    description: 'Locked in MVP — requires 3/3 empirical axes & human sign-off.',
    color: 'intelligence-complete',
  },
  3: {
    label: 'Full auto-pilot',
    shortLabel: 'Full auto-pilot',
    metaphor: 'Locked in MVP',
    description: 'Locked in MVP — reserved for post-MVP graduation.',
    color: 'intelligence-conflict',
  },
};

const AXIS_LABELS = ['Calibration Coverage', 'Human Approval Rate', 'Pooled Overlap'] as const;

interface DialSliderCardProps {
  value: DialPosition;
  onChange: (value: DialPosition) => void;
  disabled?: boolean;
  demotionAlert?: { active: boolean; axes: number[]; reason: string } | undefined;
  axisStatus?: DialAxisStatus | undefined;
  maxAllowedLevel?: DialPosition | undefined;
  allowDenialProbe?: boolean | undefined;
  dryRunMode?: boolean;
  onDryRunToggle?: ((enabled: boolean) => void) | undefined;
  className?: string;
}

export const DialSliderCard = React.forwardRef<HTMLDivElement, DialSliderCardProps>(
  (
    {
      value,
      onChange,
      disabled,
      demotionAlert,
      axisStatus,
      maxAllowedLevel = 1,
      allowDenialProbe = false,
      dryRunMode = false,
      onDryRunToggle,
      className,
    }: DialSliderCardProps,
    ref
  ) => {
    const config = DIAL_CONFIG[value];
    const isDemoted = demotionAlert?.active;

    const effectiveAxes: [boolean, boolean, boolean] = axisStatus
      ? [axisStatus.calibrationCleared, axisStatus.humanApprovalCleared, axisStatus.pooledOverlapCleared]
      : [false, false, false];

    const handleSelectPosition = (next: DialPosition) => {
      if (disabled) return;
      if (next > maxAllowedLevel && !allowDenialProbe) {
        return;
      }
      onChange(next);
    };

    const positions: DialPosition[] = [0, 1, 2, 3];

    return (
      <Panel ref={ref} variant="outlined" density="comfortable" className={clsx('w-full max-w-lg', className)}>
        <PanelSection
          title="Autonomy Dial"
          description="Controls write authority for interventions. MVP cap: Co-pilot (human merges in GitHub)."
        >
          <div className="space-y-4">
            {/* Main Slider */}
            <div className="relative pt-3 pb-1 px-1">
              <Slider
                min={0}
                max={3}
                step={1}
                value={value}
                onValueChange={((v: number | number[]) => {
                  const raw = (Array.isArray(v) ? v[0] : v) as DialPosition;
                  handleSelectPosition(raw);
                }) as (value: number | number[]) => void}
                {...(disabled !== undefined ? { disabled } : {})}
                className="w-full"
                aria-label="Autonomy level"
              />

              {/* 4-position interactive selector bar with explicit MVP locks */}
              <div className="grid grid-cols-4 gap-1.5 mt-3">
                {positions.map((pos) => {
                  const posCfg = DIAL_CONFIG[pos];
                  const isLocked = pos > maxAllowedLevel;
                  const isSelected = value === pos;
                  const buttonDisabled = Boolean(disabled || (isLocked && !allowDenialProbe));
                  return (
                    <button
                      key={pos}
                      type="button"
                      disabled={buttonDisabled}
                      onClick={() => handleSelectPosition(pos)}
                      title={isLocked ? `${posCfg.label} — ${posCfg.metaphor}` : posCfg.label}
                      className={clsx(
                        'flex items-center justify-center gap-1 px-1.5 py-1.5 rounded border text-[11px] font-medium transition-colors text-center leading-tight',
                        isSelected
                          ? 'bg-brand text-white border-brand'
                          : isLocked
                            ? 'bg-surface-muted/60 text-text-muted/60 border-border/60 cursor-not-allowed'
                            : 'bg-surface text-text border-border hover:bg-surface-muted',
                        isLocked && allowDenialProbe && !disabled && 'cursor-pointer hover:border-warning/60'
                      )}
                    >
                      {isLocked && <Lock className="h-3 w-3 shrink-0" aria-hidden="true" />}
                      <span className="truncate">{posCfg.shortLabel}</span>
                    </button>
                  );
                })}
              </div>

              {/* Demotion alert overlay */}
              {isDemoted && (
                <div className="mt-2 px-3 py-1.5 bg-critical/10 border border-critical/30 text-critical text-body-xs font-medium rounded flex items-center gap-1.5">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>Demoted: {demotionAlert.reason}</span>
                </div>
              )}
            </div>

            {/* Current state display */}
            <div className={clsx('flex items-center gap-4 p-3 rounded-lg border', isDemoted ? 'bg-critical/5 border-critical/20' : 'bg-surface-muted')}>
              <IntegrityDot integrity={isDemoted ? 'tampered' : 'intact'} size={12} />
              <div className="flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={isDemoted ? 'critical' : config.color as any} size="md">
                    {config.label}
                  </Badge>
                  <span className="text-body-sm text-text-muted">{config.metaphor}</span>
                </div>
                <p className="text-body-xs text-text-muted mt-0.5">{config.description}</p>
                {isDemoted && (
                  <div className="mt-1.5 flex items-center gap-1.5 text-body-xs text-critical">
                    <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                    <span>Demoted from {DIAL_CONFIG[Math.min(value + 1, 3) as DialPosition]?.label ?? 'higher'} — {demotionAlert.reason}</span>
                  </div>
                )}
              </div>
            </div>

            {/* Three-axis ledger explainer */}
            <TooltipProvider>
              <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="ghost" size="sm" className="w-full justify-start gap-2">
                  <Info className="h-4 w-4 text-text-muted" aria-hidden="true" />
                  <span className="text-body-sm text-text">View Three-Axis Ledger</span>
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom" align="center" className="w-80">
                <div className="space-y-3 p-1">
                  <p className="text-body-sm font-medium text-text">Escalation requires all three empirical axes:</p>
                  <div className="space-y-2 text-body-xs">
                    {AXIS_LABELS.map((axis, i) => {
                      const demotedAxis = demotionAlert?.axes.includes(i) ?? false;
                      const passed = Boolean(effectiveAxes[i]) && !demotedAxis;
                      return (
                        <div
                          key={axis}
                          className={clsx(
                            'flex items-center gap-2 p-2 rounded bg-surface-muted',
                            !passed && 'bg-critical/5 border border-critical/20'
                          )}
                        >
                          <span className={clsx('w-5 h-5 rounded-full flex items-center justify-center font-mono text-body-xs', passed ? 'bg-success text-background' : 'bg-critical text-background')}>
                            {passed ? (
                              <CheckCircle className="h-3 w-3" aria-hidden="true" />
                            ) : (
                              <XCircle className="h-3 w-3" aria-hidden="true" />
                            )}
                          </span>
                          <span className={clsx('font-medium', !passed && 'text-critical')}>
                            {axis}
                          </span>
                          <span className="text-text-muted flex-1 text-right font-mono">
                            {passed ? 'PASS' : 'FAIL'}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                  {isDemoted && (
                    <p className="text-body-xs text-critical bg-critical/5 p-2 rounded">
                      Auto-demotion triggered. Manual override required to re-escalate.
                    </p>
                  )}
                </div>
              </TooltipContent>
              </Tooltip>
            </TooltipProvider>

            {/* Dry-run / Commit toggle */}
            {onDryRunToggle && (
              <div className="flex items-center justify-between pt-2 border-t border-border">
                <div>
                  <p className="text-body-sm font-medium text-text">Dry-run mode</p>
                  <p className="text-body-xs text-text-muted">Preview changes without writing</p>
                </div>
                <Switch
                  checked={dryRunMode}
                  onCheckedChange={onDryRunToggle}
                  {...(disabled !== undefined ? { disabled } : {})}
                  aria-label="Toggle dry-run mode"
                />
              </div>
            )}
          </div>
        </PanelSection>
      </Panel>
    );
  }
);
DialSliderCard.displayName = 'DialSliderCard';