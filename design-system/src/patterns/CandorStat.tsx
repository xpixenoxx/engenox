// design-system/src/patterns/CandorStat.tsx
// CandorStat — single metric tile with CI badge, Honesty toggle proxy, provenance hover

import * as React from 'react';
import { clsx } from 'clsx';
import { ChevronDown } from 'lucide-react';
import { Badge } from '../primitives/Badge';
import { HoverCard, HoverCardTrigger, HoverCardContent } from '../primitives/HoverCard';
import { Button } from '../primitives/Button';
import { Collapsible, CollapsibleTrigger, CollapsibleContent } from '../primitives/Collapsible';

interface CandorStatProps {
  label: string;
  value: string | number;
  unit?: string;
  ci?: { lower: number; upper: number; level?: number };
  delta?: { value: number; label: string; trend: 'up' | 'down' | 'neutral' };
  honesty?: 'high' | 'medium' | 'low';
  honestyDetail?: string[];
  provenance?: {
    sourceId: string;
    claim: string;
    confidence: number;
    evidence: string[];
  }[];
  onHonestyToggle?: () => void;
  className?: string;
}

export const CandorStat = React.memo(function CandorStat({
  label,
  value,
  unit,
  ci,
  delta,
  honesty = 'high',
  honestyDetail,
  provenance,
  onHonestyToggle,
  className,
}: CandorStatProps) {
  const honestyColors = {
    high: 'text-success bg-success/10 border-success/20',
    medium: 'text-warning bg-warning/10 border-warning/20',
    low: 'text-critical bg-critical/10 border-critical/20',
  };

  const hasHonestySurface = Boolean(onHonestyToggle || (honestyDetail && honestyDetail.length > 0));

  return (
    <div className={clsx('p-4 rounded-lg border bg-surface-raised flex flex-col justify-between min-w-0', className)}>
      <div className="min-w-0">
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5 mb-2">
          <span className="text-body-sm font-semibold text-text leading-snug">{label}</span>
          {hasHonestySurface && (
            <HoverCard>
              <HoverCardTrigger asChild>
                <button
                  type="button"
                  className="inline-flex shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand rounded"
                  aria-label={`Honesty details (${honesty})`}
                >
                  <Badge
                    variant="outline"
                    size="sm"
                    className={clsx('cursor-pointer transition-colors shrink-0 whitespace-nowrap', honestyColors[honesty])}
                  >
                    <span className="flex items-center gap-1 whitespace-nowrap">
                      <span className={clsx('w-1.5 h-1.5 rounded-full', honesty === 'high' && 'bg-success', honesty === 'medium' && 'bg-warning', honesty === 'low' && 'bg-critical')} />
                      Honesty: {honesty}
                      <ChevronDown className="h-3 w-3" aria-hidden="true" />
                    </span>
                  </Badge>
                </button>
              </HoverCardTrigger>
              <HoverCardContent align="end" sideOffset={4} className="w-72">
                <div className="space-y-2 p-1">
                  <p className="text-body-xs font-medium text-text-muted">Candor &amp; estimation basis:</p>
                  {honestyDetail && honestyDetail.length > 0 ? (
                    <ul className="space-y-1 text-body-xs text-text">
                      {honestyDetail.map((d) => (
                        <li key={d} className="flex gap-1.5">
                          <span aria-hidden="true">•</span>
                          <span>{d}</span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="text-body-xs text-text-muted">Standard candor floor verified.</p>
                  )}
                  {onHonestyToggle && (
                    <Button variant="ghost" size="sm" className="w-full justify-start" onClick={onHonestyToggle}>
                      View Honesty Ledger
                    </Button>
                  )}
                </div>
              </HoverCardContent>
            </HoverCard>
          )}
        </div>
        <div className="flex items-baseline gap-1">
          <span className="text-display-sm font-mono tabular-nums text-text">{value}</span>
          {unit && <span className="text-body-sm text-text-muted">{unit}</span>}
        </div>
        {ci && (
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <Badge variant="outline" size="xs" className="whitespace-nowrap">
              CI {Math.round((ci.level ?? 0.95) * 100)}%
            </Badge>
            <span className="text-body-xs text-text-muted font-mono">
              [{ci.lower.toFixed(2)}, {ci.upper.toFixed(2)}]
            </span>
          </div>
        )}
        {delta && (
          <div className={clsx('mt-1.5 flex items-center gap-1 text-body-xs font-medium', delta.trend === 'up' ? 'text-success' : delta.trend === 'down' ? 'text-critical' : 'text-text-muted')}>
            <span aria-hidden="true">{delta.trend === 'up' ? '↑' : delta.trend === 'down' ? '↓' : '→'}</span>
            <span>{Math.abs(delta.value).toFixed(1)}% vs {delta.label}</span>
          </div>
        )}
        {honestyDetail && honestyDetail.length > 0 && (
          <p className="mt-2 text-body-xs text-text-muted leading-snug">
            {honestyDetail[0]}
          </p>
        )}
      </div>
      {provenance && provenance.length > 0 && (
        <div className="mt-4 pt-4 border-t border-border">
          <Collapsible>
            <CollapsibleTrigger className="text-body-sm text-brand hover:text-brand/80 font-medium flex items-center gap-1">
              Provenance ({provenance.length})
              <ChevronDown className="h-3 w-3 transition-transform data-[state=open]:rotate-180" aria-hidden="true" />
            </CollapsibleTrigger>
            <CollapsibleContent className="mt-2 space-y-2 text-body-xs text-text-muted">
              {provenance.map((p) => (
                <div key={`${p.sourceId}-${p.claim}`} className="flex items-start gap-2 p-2 rounded bg-surface-muted">
                  <span className="font-mono text-brand/80 shrink-0">{p.sourceId}</span>
                  <div className="flex-1 min-w-0">
                    <p className="font-medium text-text">{p.claim}</p>
                    <div className="flex items-center gap-1 mt-1">
                      <span className="font-mono tabular-nums">{Math.round(p.confidence * 100)}%</span>
                      {p.evidence && (
                        <Badge variant="outline" size="xs">{p.evidence.length} evidence</Badge>
                      )}
                    </div>
                  </div>
                </div>
              ))}
            </CollapsibleContent>
          </Collapsible>
        </div>
      )}
    </div>
  );
});

CandorStat.displayName = 'CandorStat';