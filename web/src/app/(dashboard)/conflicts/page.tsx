'use client';
// web/src/app/(dashboard)/conflicts/page.tsx
// Conflicts — live brand-truth vs. AI-surface conflict detection, triage, and resolution queue.

import { CandorStat, ConflictTrio, EmptyStates, Panel, PanelSection, ProvenanceStrip } from '@engenox/design-system/patterns';
import { Badge, Button, Input } from '@engenox/design-system/primitives';
import { ConflictType } from '@engenox/contracts/entity/v1/conflict';
import { useQuery } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { AlertCircle, AlertTriangle, CheckCircle, Eye, FileText, RefreshCw, Search, XCircle } from 'lucide-react';
import { useSearchParams } from 'next/navigation';
import { Suspense } from 'react';
import * as React from 'react';
import { type BrandCardProfile, DEFAULT_BRAND_CARD, fetchBrandCardFromKG, loadBrandCard } from '@/lib/brand-card-storage';
import type {
  CanonicalConflictType,
  DiagnosedConflict,
  ReconcileStats,
  SurfaceSlug,
} from '@/lib/conflict-reconciler';

const CONFLICT_TYPE_OPTIONS: { value: CanonicalConflictType; label: string }[] = [
  { value: ConflictType[ConflictType.STALE] as CanonicalConflictType, label: 'Stale' },
  { value: ConflictType[ConflictType.WRONG] as CanonicalConflictType, label: 'Wrong' },
  { value: ConflictType[ConflictType.MISSING] as CanonicalConflictType, label: 'Missing' },
  { value: ConflictType[ConflictType.AMBIGUOUS] as CanonicalConflictType, label: 'Ambiguous' },
  { value: ConflictType[ConflictType.COMPETITOR_DISTORTION] as CanonicalConflictType, label: 'Competitor Distortion' },
];

const CONFLICT_TYPE_HINTS: Record<CanonicalConflictType, string> = {
  'STALE': 'Outdated model facts or cutoff mismatch',
  'WRONG': 'Direct factual contradiction against Brand Card',
  'MISSING': 'Brand omitted, uncited, or crawler blocked',
  'AMBIGUOUS': 'Entity confused with another company or misspelled',
  'COMPETITOR_DISTORTION': 'Competitors cited in place of canonical brand domain',
};

const TRIAGE_STORAGE_KEY = 'engenox:conflict-triage';

type Conflict = DiagnosedConflict;

const FALLBACK_CONFLICTS: Conflict[] = [
  {
    id: 'conf_1',
    probeId: 'fixture-probe-1',
    entityId: 'ent_engenox',
    entityName: 'Engenox',
    entityType: 'Organization',
    entityAvatar: '🟢',
    surface: 'chatgpt',
    surfaceName: 'ChatGPT',
    conflictType: 'WRONG',
    severity: 'critical',
    status: 'open',
    aiClaim: {
      value: '"Engenox was founded in 2023 by John Smith"',
      confidence: 0.62,
      sources: ['ChatGPT-4o training data'],
      evidence: [],
      status: 'disputed',
      integrity: 'unknown',
    },
    evidence: {
      value: 'No public record of "John Smith" as founder. Engenox incorporated 2024. Founder: Pixenox Solutions.',
      confidence: 0.94,
      sources: ['Delaware Corp Registry', 'Engenox.com/about'],
      evidence: ['Certificate of Incorporation 2024', 'Engenox About page'],
      status: 'verified',
      integrity: 'intact',
    },
    proposal: {
      value: 'Correct founding entity to "Pixenox Solutions (2024)". Flag ChatGPT assertion as hallucination.',
      confidence: 0.89,
      status: 'verified',
      integrity: 'intact',
    },
    detectedAt: '2024-01-15T10:30:00Z',
    updatedAt: '2024-01-15T10:30:00Z',
    candorLevel: 'high',
    candorDetail: ['Preview fixture — start Perception (:9090) and run a probe to inspect live conflicts'],
    occurrenceCount: 1,
  },
  {
    id: 'conf_2',
    probeId: 'fixture-probe-2',
    entityId: 'ent_founder',
    entityName: 'Pixenox Solutions',
    entityType: 'Organization',
    entityAvatar: '✨',
    surface: 'gemini',
    surfaceName: 'Gemini',
    conflictType: 'AMBIGUOUS',
    severity: 'medium',
    status: 'triaged',
    aiClaim: {
      value: '"Pixenox Solutions is a design agency based in London"',
      confidence: 0.55,
      sources: ['Gemini fallback preview'],
      status: 'disputed',
      integrity: 'unknown',
    },
    evidence: {
      value: 'Update from Brand Card to verify real entity claims in live mode.',
      confidence: 0.88,
      sources: ['Brand Card'],
      evidence: ['Brand Card baseline'],
      status: 'verified',
      integrity: 'intact',
    },
    proposal: {
      value: 'Publish Organization JSON-LD and sameAs provenance links on canonical domain.',
      confidence: 0.81,
      status: 'verified',
      integrity: 'intact',
    },
    detectedAt: '2024-01-13T09:15:00Z',
    updatedAt: '2024-01-14T11:30:00Z',
    candorLevel: 'medium',
    occurrenceCount: 1,
  },
];

function normalizeSurfaceParam(raw: string | null): 'all' | SurfaceSlug {
  const cleaned = (raw ?? '').trim().toLowerCase().replace(/^surface_/, '');
  if (
    cleaned === 'chatgpt' ||
    cleaned === 'perplexity' ||
    cleaned === 'gemini' ||
    cleaned === 'grok' ||
    cleaned === 'claude'
  ) {
    return cleaned;
  }
  return 'all';
}

function loadTriageOverrides(): Record<string, Conflict['status']> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(TRIAGE_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as Record<string, Conflict['status']>) : {};
  } catch {
    return {};
  }
}

function saveTriageOverrides(next: Record<string, Conflict['status']>): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(TRIAGE_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore private browsing / quota errors cleanly
  }
}

interface ConflictsApiResponse {
  conflicts: Conflict[];
  stats: ReconcileStats;
  live: boolean;
  decisionLive?: boolean;
  error?: string;
}

function ConflictsContent() {
  const searchParams = useSearchParams();
  const initialSurface = normalizeSurfaceParam(searchParams.get('surface'));

  const [brandCard, setBrandCard] = React.useState<BrandCardProfile>(DEFAULT_BRAND_CARD);
  const [brandLoaded, setBrandLoaded] = React.useState(false);
  const [triageMap, setTriageMap] = React.useState<Record<string, Conflict['status']>>({});

  const [searchQuery, setSearchQuery] = React.useState('');
  const [surfaceFilter, setSurfaceFilter] = React.useState<'all' | SurfaceSlug>(initialSurface);
  const [statusFilter, setStatusFilter] = React.useState<string>('all');
  const [severityFilter, setSeverityFilter] = React.useState<string>('all');
  const [typeFilter, setTypeFilter] = React.useState<string>('all');
  const [sortBy, setSortBy] = React.useState<string>('detectedAt_desc');
  const [selectedConflictId, setSelectedConflictId] = React.useState<string | null>(null);

  React.useEffect(() => {
    let active = true;
    setBrandCard(loadBrandCard());
    setTriageMap(loadTriageOverrides());
    setBrandLoaded(true);

    void fetchBrandCardFromKG().then((res) => {
      if (active && res.source === 'kg') {
        setBrandCard(res.profile);
      }
    });
    return () => {
      active = false;
    };
  }, []);

  React.useEffect(() => {
    const param = normalizeSurfaceParam(searchParams.get('surface'));
    setSurfaceFilter(param);
  }, [searchParams]);

  const { data, isLoading, isFetching, refetch } = useQuery<ConflictsApiResponse>({
    queryKey: ['conflicts', brandCard.name, brandCard.website],
    enabled: brandLoaded,
    queryFn: async () => {
      const res = await fetch('/api/conflicts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ brandCard }),
        cache: 'no-store',
      });
      if (!res.ok) {
        throw new Error(`Failed to fetch conflicts (${res.status})`);
      }
      return res.json() as Promise<ConflictsApiResponse>;
    },
  });

  const isLive = data?.live === true;
  const baseConflicts = isLive ? (data?.conflicts ?? []) : FALLBACK_CONFLICTS;
  const conflicts = React.useMemo(
    () =>
      baseConflicts.map((c) => ({
        ...c,
        status: triageMap[c.id] ?? c.status,
      })),
    [baseConflicts, triageMap],
  );

  const handleStatusChange = (conflictId: string, nextStatus: Conflict['status']) => {
    setTriageMap((prev) => {
      const updated = { ...prev, [conflictId]: nextStatus };
      saveTriageOverrides(updated);
      return updated;
    });
  };

  const filteredConflicts = React.useMemo(
    () =>
      conflicts
        .filter((c) => {
          if (surfaceFilter !== 'all' && c.surface !== surfaceFilter) return false;
          if (
            searchQuery &&
            !c.entityName.toLowerCase().includes(searchQuery.toLowerCase()) &&
            !c.aiClaim.value.toLowerCase().includes(searchQuery.toLowerCase()) &&
            !(c.query ?? '').toLowerCase().includes(searchQuery.toLowerCase())
          ) {
            return false;
          }
          if (statusFilter !== 'all' && c.status !== statusFilter) return false;
          if (severityFilter !== 'all' && c.severity !== severityFilter) return false;
          if (typeFilter !== 'all' && c.conflictType !== typeFilter) return false;
          return true;
        })
        .sort((a, b) => {
          if (sortBy === 'detectedAt_desc') return new Date(b.detectedAt).getTime() - new Date(a.detectedAt).getTime();
          if (sortBy === 'detectedAt_asc') return new Date(a.detectedAt).getTime() - new Date(b.detectedAt).getTime();
          if (sortBy === 'severity_desc') {
            const severityOrder = { critical: 4, high: 3, medium: 2, low: 1 };
            return severityOrder[b.severity] - severityOrder[a.severity];
          }
          if (sortBy === 'severity_asc') {
            const severityOrder = { critical: 4, high: 3, medium: 2, low: 1 };
            return severityOrder[a.severity] - severityOrder[b.severity];
          }
          if (sortBy === 'status') return b.status.localeCompare(a.status);
          if (sortBy === 'entityName') return a.entityName.localeCompare(b.entityName);
          return new Date(b.detectedAt).getTime() - new Date(a.detectedAt).getTime();
        }),
    [conflicts, surfaceFilter, searchQuery, statusFilter, severityFilter, typeFilter, sortBy],
  );

  // Auto-select the first matching conflict when arriving from ?surface=...
  React.useEffect(() => {
    if (filteredConflicts.length > 0 && initialSurface !== 'all' && !selectedConflictId) {
      setSelectedConflictId(filteredConflicts[0]!.id);
    }
  }, [filteredConflicts, initialSurface, selectedConflictId]);

  const selectedConflict =
    conflicts.find((c) => c.id === selectedConflictId) ?? null;

  const openConflicts = conflicts.filter((c) => ['open', 'triaged', 'proposed'].includes(c.status)).length;
  const resolvedConflicts = conflicts.filter((c) => c.status === 'resolved').length;
  const criticalConflicts = conflicts.filter((c) => c.severity === 'critical').length;
  const analyzedProbes = isLive ? (data?.stats?.analyzedProbes ?? 0) : conflicts.length;
  const healthyProbes = isLive ? (data?.stats?.healthyProbes ?? 0) : 0;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col lg:flex-row lg:items-end lg:justify-between gap-6">
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-heading-xl font-bold text-text">Conflicts</h1>
            <Badge variant={isLive ? 'success' : 'warning'} size="sm">
              {isLive ? 'Perception Live (:9090)' : 'Preview Fixture'}
            </Badge>
            <Button variant="secondary" size="sm" onClick={() => void refetch()} disabled={isFetching}>
              <RefreshCw className="h-3.5 w-3.5 mr-1.5" />
              Refresh
            </Button>
          </div>
          <p className="text-body-sm text-text-muted">
            Real-time brand-truth vs. AI-surface divergences for{' '}
            <strong className="text-text">{brandCard.name}</strong> ({brandCard.website}). Triage → Propose → Resolve.
          </p>
        </div>

        {/* Candor-floor summary stats */}
        <div data-testid="candor-stats" className="grid grid-cols-2 md:grid-cols-4 gap-4 w-full lg:w-auto">
          <div data-testid="conflict-count">
            <CandorStat
              label="Open Conflicts"
              value={openConflicts}
              honesty={isLive ? 'high' : 'medium'}
              honestyDetail={[
                isLive
                  ? `Reconciled across ${analyzedProbes} live probe observation(s)`
                  : 'Preview fixture data (start Perception :9090 for live results)',
              ]}
            />
          </div>
          <CandorStat
            label="Critical"
            value={criticalConflicts}
            honesty={isLive ? 'high' : 'medium'}
          />
          <CandorStat
            label="Resolved"
            value={resolvedConflicts}
            honesty="high"
          />
          <div data-testid="honesty-score">
            <CandorStat
              label="Clean Probes"
              value={healthyProbes}
              honesty={isLive ? 'high' : 'low'}
              honestyDetail={[
                isLive
                  ? `${healthyProbes} of ${analyzedProbes} probes cited ${brandCard.website} without contradiction`
                  : 'Start Perception (:9090) for live counts',
              ]}
            />
          </div>
        </div>
      </div>

      {/* Controls */}
      <Panel variant="outlined" density="compact" className="space-y-4 p-4">
        <div className="flex flex-wrap gap-3 items-center" data-testid="filter-controls">
          <div className="relative flex-1 min-w-[200px] max-w-md">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-text-muted" aria-hidden="true" />
            <Input
              data-testid="search-input"
              placeholder="Search conflicts, queries, or AI claims..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="pl-10"
            />
          </div>
          <select
            aria-label="Filter by AI surface"
            data-testid="surface-filter"
            value={surfaceFilter}
            onChange={(e) => setSurfaceFilter(e.target.value as 'all' | SurfaceSlug)}
            className="h-9 rounded-md border border-border bg-surface-raised px-3 text-body-sm text-text"
          >
            <option value="all">All surfaces</option>
            <option value="chatgpt">ChatGPT</option>
            <option value="perplexity">Perplexity</option>
            <option value="gemini">Gemini</option>
            <option value="claude">Claude</option>
            <option value="grok">Grok</option>
          </select>
          <select
            aria-label="Filter by status"
            data-testid="status-filter"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="h-9 rounded-md border border-border bg-surface-raised px-3 text-body-sm text-text"
          >
            <option value="all">All statuses</option>
            <option value="open">Open</option>
            <option value="triaged">Triaged</option>
            <option value="proposed">Proposed</option>
            <option value="approved">Approved</option>
            <option value="rejected">Rejected</option>
            <option value="resolved">Resolved</option>
          </select>
          <select
            aria-label="Filter by severity"
            data-testid="severity-filter"
            value={severityFilter}
            onChange={(e) => setSeverityFilter(e.target.value)}
            className="h-9 rounded-md border border-border bg-surface-raised px-3 text-body-sm text-text"
          >
            <option value="all">All severities</option>
            <option value="critical">Critical</option>
            <option value="high">High</option>
            <option value="medium">Medium</option>
            <option value="low">Low</option>
          </select>
          <select
            aria-label="Filter by conflict type"
            data-testid="type-filter"
            value={typeFilter}
            onChange={(e) => setTypeFilter(e.target.value)}
            className="h-9 rounded-md border border-border bg-surface-raised px-3 text-body-sm text-text"
          >
            <option value="all">All types</option>
            {CONFLICT_TYPE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
          <select
            aria-label="Sort conflicts"
            data-testid="sort-select"
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value)}
            className="h-9 rounded-md border border-border bg-surface-raised px-3 text-body-sm text-text"
          >
            <option value="detectedAt_desc">Detected (newest)</option>
            <option value="detectedAt_asc">Detected (oldest)</option>
            <option value="severity_desc">Severity (highest)</option>
            <option value="severity_asc">Severity (lowest)</option>
            <option value="status">Status</option>
            <option value="entityName">Entity Name</option>
          </select>
        </div>
      </Panel>

      {/* Conflict list */}
      <Panel variant="outlined" density="comfortable" className="overflow-hidden">
        <PanelSection
          title={
            <div className="flex items-center justify-between">
              <span>Conflict Queue</span>
              <Badge variant="outline" size="sm">{filteredConflicts.length} results</Badge>
            </div>
          }
          description="Conflicts diagnosed between live Perception probes and your Brand Card. Click any row to inspect evidence and propose a fix."
        >
          {isLoading ? (
            <p className="text-body-sm text-text-muted py-6">Diagnosing conflicts against live probes...</p>
          ) : filteredConflicts.length === 0 ? (
            isLive && analyzedProbes > 0 && conflicts.length === 0 ? (
              <div className="rounded-md border border-success/30 bg-success/10 p-4 flex flex-wrap items-center justify-between gap-4">
                <div className="space-y-1">
                  <p className="text-body-sm font-semibold text-success flex items-center gap-2">
                    <CheckCircle className="h-4 w-4" />
                    No Conflicts Across {analyzedProbes} Live Probe(s)
                  </p>
                  <p className="text-body-xs text-text-muted">
                    Every probed surface verified clean against {brandCard.name} ({brandCard.website}). Run additional buyer queries on Perception to test deeper topics.
                  </p>
                </div>
                <Button variant="secondary" size="sm" onClick={() => (window.location.href = '/perception')}>
                  Run More Probes
                </Button>
              </div>
            ) : (
              <EmptyStates.NoPerceptionData
                customTitle={analyzedProbes === 0 && isLive ? 'No Live Probes Recorded Yet' : 'No Matching Conflicts'}
                customDescription={
                  analyzedProbes === 0 && isLive
                    ? 'Run a live probe in the Perception Workbench first so Engenox can compare AI answers against your Brand Card.'
                    : 'Adjust your surface, status, severity, or conflict-type filters.'
                }
                customPrimaryAction={{
                  label: analyzedProbes === 0 && isLive ? 'Open Perception Workbench' : 'Reset Filters',
                  onClick: () => {
                    if (analyzedProbes === 0 && isLive) {
                      window.location.href = '/perception';
                      return;
                    }
                    setSurfaceFilter('all');
                    setStatusFilter('all');
                    setSeverityFilter('all');
                    setTypeFilter('all');
                    setSearchQuery('');
                  },
                }}
              />
            )
          ) : (
            <div className="divide-y divide-border">
              {filteredConflicts.map((conflict) => (
                <ConflictRow
                  key={conflict.id}
                  conflict={conflict}
                  isSelected={selectedConflict?.id === conflict.id}
                  onClick={() => setSelectedConflictId(conflict.id)}
                />
              ))}
            </div>
          )}
        </PanelSection>
      </Panel>

      {/* Detail panel */}
      {selectedConflict && (
        <ConflictDetailPanel
          conflict={selectedConflict}
          brandCard={brandCard}
          onClose={() => setSelectedConflictId(null)}
          onStatusChange={(next) => handleStatusChange(selectedConflict.id, next)}
        />
      )}
    </div>
  );
}

interface ConflictRowProps {
  conflict: Conflict;
  isSelected: boolean;
  onClick: () => void;
}

function ConflictRow({ conflict, isSelected, onClick }: ConflictRowProps) {
  const severityConfig = {
    critical: { color: 'text-critical', bg: 'bg-critical/10', border: 'border-critical/20', icon: AlertTriangle },
    high: { color: 'text-warning', bg: 'bg-warning/10', border: 'border-warning/20', icon: AlertCircle },
    medium: { color: 'text-brand', bg: 'bg-brand/10', border: 'border-brand/20', icon: FileText },
    low: { color: 'text-text-muted', bg: 'bg-surface-muted', border: 'border-border', icon: FileText },
  };

  const statusConfig = {
    open: { label: 'Unresolved', color: 'text-text-muted bg-surface-muted' },
    triaged: { label: 'Triaged', color: 'text-brand bg-brand/10 border-brand/20' },
    proposed: { label: 'Proposed', color: 'text-warning bg-warning/10 border-warning/20' },
    approved: { label: 'Approved', color: 'text-success bg-success/10 border-success/20' },
    rejected: { label: 'Rejected', color: 'text-critical bg-critical/10 border-critical/20' },
    resolved: { label: 'Resolved', color: 'text-success bg-success/10' },
  };

  const sev = severityConfig[conflict.severity];
  const sta = statusConfig[conflict.status];
  const SevIcon = sev.icon;

  return (
    <button
      type="button"
      data-testid="conflict-row"
      data-conflict-id={conflict.id}
      onClick={onClick}
      className={clsx(
        'w-full px-4 py-4 text-left transition-colors',
        'hover:bg-surface-muted/50',
        isSelected && 'bg-brand/5 border-l-4 border-brand',
        !isSelected && 'border-l-4 border-transparent'
      )}
      aria-pressed={isSelected}
    >
      <div className="flex flex-col sm:flex-row sm:items-center gap-4">
        {/* Entity + Surface */}
        <div className="flex items-center gap-3 min-w-0 flex-1">
          {conflict.entityAvatar && (
            <span className="h-8 w-8 rounded-full bg-brand/10 flex items-center justify-center text-lg shrink-0">
              {conflict.entityAvatar}
            </span>
          )}
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-text truncate">{conflict.entityName}</span>
              <Badge variant="outline" size="xs" className="text-body-xs">{conflict.entityType}</Badge>
              {conflict.occurrenceCount > 1 && (
                <Badge variant="outline" size="xs" className="text-body-xs font-mono">
                  ×{conflict.occurrenceCount} probes
                </Badge>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2 text-body-xs text-text-muted mt-0.5">
              <span className="px-1.5 py-0.5 rounded text-body-xs bg-brand/10 text-brand">
                {conflict.surfaceName}
              </span>
              <span
                title={CONFLICT_TYPE_HINTS[conflict.conflictType]}
                className="px-1.5 py-0.5 rounded text-body-xs bg-surface-muted border border-border"
              >
                {conflict.conflictType}
              </span>
              {conflict.modelId && (
                <span className="font-mono text-text-muted">{conflict.modelId}</span>
              )}
            </div>
          </div>
        </div>

        {/* Severity + Status */}
        <div className="flex items-center gap-4 sm:ml-auto">
          <div className={clsx('flex items-center gap-1.5 px-2.5 py-1 rounded-lg border', sev.bg, sev.border)}>
            <SevIcon className={clsx('h-3.5 w-3.5', sev.color)} aria-hidden="true" />
            <span className={clsx('font-medium text-body-xs', sev.color)}>{conflict.severity}</span>
          </div>
          <Badge variant="outline" size="sm" className={sta.color}>
            {sta.label}
          </Badge>
          <span className="inline-flex items-center gap-1.5 rounded-md border border-brand/30 bg-brand/10 px-2.5 py-1 text-body-xs font-medium text-brand">
            <Eye className="h-3.5 w-3.5" aria-hidden="true" />
            Inspect &amp; Fix
          </span>
        </div>
      </div>

      {/* AI Claim preview */}
      <div className="mt-3 pl-12 sm:pl-0 sm:ml-12 border-t border-border/50 pt-3">
        {conflict.query && (
          <p className="text-body-xs text-text font-medium mb-1">Query: {conflict.query}</p>
        )}
        <div className="flex items-start gap-3 text-body-xs">
          <span className="flex-shrink-0 w-16 text-text-muted font-medium">AI Claim:</span>
          <p className="text-text-muted flex-1 line-clamp-2">{conflict.aiClaim.value}</p>
          <Badge
            variant={
              conflict.aiClaim.status === 'verified'
                ? 'success'
                : conflict.aiClaim.status === 'fallback' || conflict.aiClaim.status === 'disputed'
                  ? 'warning'
                  : 'outline'
            }
            size="xs"
          >
            {conflict.aiClaim.status || 'pending'}
          </Badge>
        </div>
      </div>
    </button>
  );
}

interface DecisionAuditResult {
  traceId: string;
  conflictId: string;
  outcome: 'ACCEPTED' | 'VETOED' | 'DEMAND_REPLAN_ESCALATED' | 'FALLBACK';
  replanned: boolean;
  verifierPassed: boolean;
  verifierReason?: string;
  adjudicate: {
    conflictType: string;
    severity: number;
    explainer: string;
    status: string;
    modelId: string;
    grounded: boolean;
  };
  draft: {
    artifactKind: string;
    payload: string;
    schemaValidated: boolean;
    status: string;
    modelId: string;
  };
  critique?: {
    verdict: string;
    plannerFamily: number;
    criticFamily: number;
    crossFamilyVerified: boolean;
    summary: string;
    objections: Array<{
      perturbation: string;
      estimatorImpact: string;
      symptom: string;
    }>;
    status: string;
    modelId: string;
  };
}

function modelFamilyName(family: number): string {
  switch (family) {
    case 1:
      return 'ANTHROPIC';
    case 2:
      return 'OPENAI';
    case 3:
      return 'GOOGLE';
    default:
      return 'UNSPECIFIED';
  }
}

function ConflictDetailPanel({
  conflict,
  brandCard,
  onClose,
  onStatusChange,
}: {
  conflict: Conflict;
  brandCard: BrandCardProfile;
  onClose: () => void;
  onStatusChange: (nextStatus: Conflict['status']) => void;
}) {
  const [proposing, setProposing] = React.useState(false);
  const [proposeError, setProposeError] = React.useState<string | null>(null);
  const [proposedId, setProposedId] = React.useState<string | null>(null);
  const [inspectedClaim, setInspectedClaim] = React.useState<string | null>(null);
  const [runningDecision, setRunningDecision] = React.useState(false);
  const [decisionError, setDecisionError] = React.useState<string | null>(null);
  const [decisionAudit, setDecisionAudit] = React.useState<DecisionAuditResult | null>(null);

  React.useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = prevOverflow;
    };
  }, [onClose]);

  React.useEffect(() => {
    setDecisionAudit(null);
    setDecisionError(null);
    let cancelled = false;
    void fetch(`/api/decision?conflictId=${encodeURIComponent(conflict.id)}&limit=1`, {
      cache: 'no-store',
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((json: { decisions?: DecisionAuditResult[] } | null) => {
        if (!cancelled && json?.decisions && json.decisions.length > 0) {
          setDecisionAudit(json.decisions[0]!);
        }
      })
      .catch(() => {
        // Ignore non-fatal background lookup
      });
    return () => {
      cancelled = true;
    };
  }, [conflict.id]);

  const handleRunDecision = async () => {
    setRunningDecision(true);
    setDecisionError(null);
    try {
      const res = await fetch('/api/decision', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          conflictId: conflict.id,
          brandCard,
          idempotencyKey: `ui-decision-${conflict.id}-${Date.now()}`,
        }),
      });
      const json = (await res.json()) as {
        audits?: DecisionAuditResult[];
        error?: string;
      };
      if (!res.ok) {
        throw new Error(json.error ?? 'Decision pipeline failed');
      }
      if (json.audits && json.audits.length > 0) {
        setDecisionAudit(json.audits[0]!);
      }
    } catch (err) {
      setDecisionError(err instanceof Error ? err.message : 'Unable to run Decision pipeline');
    } finally {
      setRunningDecision(false);
    }
  };

  const handlePropose = async () => {
    setProposing(true);
    setProposeError(null);
    try {
      let paramsPayload: Record<string, unknown>;
      if (
        decisionAudit?.outcome === 'ACCEPTED' &&
        decisionAudit.draft.artifactKind === 'schemaJsonLd' &&
        decisionAudit.draft.payload
      ) {
        paramsPayload = { schemaJsonLd: decisionAudit.draft.payload };
      } else if (
        decisionAudit?.outcome === 'ACCEPTED' &&
        decisionAudit.draft.payload
      ) {
        paramsPayload = { contentBrief: decisionAudit.draft.payload };
      } else {
        const brief = [
          `Target: ${conflict.entityName} (${conflict.surfaceName})`,
          `Conflict Type: ${conflict.conflictType}`,
          conflict.query ? `Query: ${conflict.query}` : '',
          `AI Claim: ${conflict.aiClaim.value}`,
          `Brand Truth: ${conflict.evidence.value}`,
          `Proposed Fix: ${conflict.proposal?.value ?? 'Align canonical page metadata and JSON-LD.'}`,
        ]
          .filter(Boolean)
          .join('\n');
        paramsPayload = { contentBrief: brief };
      }

      const res = await fetch('/api/interventions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          conflictId: conflict.id,
          params: paramsPayload,
        }),
      });
      const json = (await res.json()) as {
        proposal?: { id?: string };
        proposalId?: string;
        id?: string;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(json.error ?? 'Failed to propose intervention');
      }
      const proposalId = json.proposal?.id ?? json.proposalId ?? json.id;
      const id = proposalId ?? conflict.id;
      onStatusChange('proposed');
      setProposedId(id);
      window.location.href = proposalId
        ? `/interventions/${encodeURIComponent(proposalId)}`
        : '/interventions';
    } catch (err) {
      setProposeError(err instanceof Error ? err.message : 'Unable to propose intervention');
    } finally {
      setProposing(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Inspect conflict for ${conflict.entityName}`}
      className="fixed inset-0 z-50 flex justify-end"
    >
      <div
        className="fixed inset-0 bg-background/80 backdrop-blur-sm"
        onClick={onClose}
        aria-hidden="true"
      />
      <div className="relative z-10 h-full w-full max-w-3xl overflow-y-auto border-l border-border bg-surface p-4 sm:p-6 shadow-2xl">
        <Panel variant="outlined" className="w-full">
          <PanelSection
            title={
              <div className="flex items-start justify-between">
                <div className="flex items-center gap-3">
                  {conflict.entityAvatar && (
                    <span className="h-10 w-10 rounded-full bg-brand/10 flex items-center justify-center text-xl">
                      {conflict.entityAvatar}
                    </span>
                  )}
                  <div>
                    <h3 className="text-heading-md font-semibold text-text">{conflict.entityName}</h3>
                    <p className="text-body-sm text-text-muted">
                      {conflict.entityType} • {conflict.surfaceName} • {conflict.conflictType}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={onClose}
                  className="p-2 text-text-muted hover:text-text hover:bg-surface-muted rounded-lg transition-colors"
                  aria-label="Close panel"
                >
                  <XCircle className="h-5 w-5" />
                </button>
              </div>
            }
          >
            {/* Panel 1 — Perceived Query & Evidence Context */}
            <div className="mb-4 rounded-md border border-border bg-surface-muted/40 p-3 space-y-1.5 text-body-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-text">
                  Panel 1–3 · Perceived Answer vs. Brand Truth
                </span>
                <span className="font-mono text-text-muted">
                  {conflict.surfaceName}
                  {conflict.modelId ? ` · ${conflict.modelId}` : ''}
                  {conflict.probeId ? ` · probe ${conflict.probeId}` : ''}
                </span>
              </div>
              {conflict.query && (
                <p className="text-text">
                  <strong className="text-text-muted">Buyer Query:</strong> {conflict.query}
                </p>
              )}
              <p className="text-text-muted">
                <strong className="text-text">Diagnosis ({conflict.conflictType}):</strong>{' '}
                {CONFLICT_TYPE_HINTS[conflict.conflictType]}
              </p>
            </div>

            {/* Conflict Trio */}
          <ConflictTrio
            aiClaim={conflict.aiClaim}
            evidence={conflict.evidence}
            proposal={conflict.proposal ?? { value: '', status: 'pending', integrity: 'unknown' }}
            entity={{ name: conflict.entityName, type: conflict.entityType, avatar: conflict.entityAvatar ?? '' }}
            onViewEvidence={(claim) => setInspectedClaim(JSON.stringify(claim, null, 2))}
          />

          {inspectedClaim && (
            <div className="mt-3 rounded-md border border-border bg-surface-muted p-3">
              <div className="flex items-center justify-between mb-1.5">
                <span className="text-body-xs font-semibold text-text">Raw Claim Evidence</span>
                <button
                  type="button"
                  onClick={() => setInspectedClaim(null)}
                  className="text-body-xs text-text-muted hover:text-text"
                >
                  Hide
                </button>
              </div>
              <pre className="text-body-xs font-mono text-text-muted overflow-x-auto whitespace-pre-wrap">
                {inspectedClaim}
              </pre>
            </div>
          )}

          {/* Candor Assessment */}
          {conflict.candorLevel && (
            <>
              <PanelDivider className="my-4" />
              <CandorStat
                label="Candor Assessment"
                value={conflict.candorLevel}
                honesty={conflict.candorLevel}
                honestyDetail={conflict.candorDetail ?? []}
              />
            </>
          )}

          {/* Provenance */}
          <>
            <PanelDivider className="my-4" />
            <div className="space-y-2">
              <p className="font-medium text-text">Provenance Chain</p>
              <ProvenanceStrip
                entries={[
                  {
                    id: '1',
                    sourceId: `perception:${conflict.surface}`,
                    claim: `Captured via ${conflict.modelId || conflict.probeMode || 'probe'} (probe ${conflict.probeId})`,
                    status: conflict.probeMode === 'local_fallback' ? 'fallback' : 'verified',
                    confidence: conflict.aiClaim.confidence ?? 0.5,
                    evidence: conflict.aiClaim.sources ?? [conflict.surfaceName],
                    timestamp: new Date(conflict.detectedAt),
                    integrity: conflict.aiClaim.integrity ?? 'intact',
                  },
                  {
                    id: '2',
                    sourceId: 'reconcile:brand-card',
                    claim: `Adjudicated as ${conflict.conflictType} against Brand Card`,
                    status: 'verified',
                    confidence: conflict.evidence.confidence ?? 0.95,
                    evidence: conflict.evidence.sources ?? ['Brand Card'],
                    timestamp: new Date(conflict.updatedAt),
                    integrity: 'intact',
                  },
                ]}
                showIntegrity
                density="compact"
                onEntryClick={(entry) => setInspectedClaim(JSON.stringify(entry, null, 2))}
              />
            </div>
          </>

          {decisionError && (
            <div className="mt-3 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-body-xs text-warning">
              {decisionError}
            </div>
          )}

          {decisionAudit && (
            <>
              <PanelDivider className="my-4" />
              <div className="space-y-3 rounded-md border border-border bg-surface-muted/40 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-body-sm font-semibold text-text">
                    Step 2 — Decision Audit (Adjudicate → Draft → Critique)
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge
                      variant={decisionAudit.outcome === 'ACCEPTED' ? 'success' : 'critical'}
                      size="xs"
                    >
                      {decisionAudit.outcome}
                    </Badge>
                    <Badge
                      variant={decisionAudit.verifierPassed ? 'success' : 'warning'}
                      size="xs"
                    >
                      libs/verifier {decisionAudit.verifierPassed ? '✓' : 'Blocked'}
                    </Badge>
                    {decisionAudit.replanned && (
                      <Badge variant="outline" size="xs">
                        1-Shot Replanned
                      </Badge>
                    )}
                  </div>
                </div>

                {decisionAudit.verifierReason && !decisionAudit.verifierPassed && (
                  <p className="text-body-xs text-warning">{decisionAudit.verifierReason}</p>
                )}

                <div className="grid grid-cols-1 gap-2 text-body-xs">
                  <div className="rounded border border-border bg-surface p-2 space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-text">1. Seam 3 · Adjudicate</span>
                      <Badge variant="outline" size="xs">
                        {decisionAudit.adjudicate.modelId}
                      </Badge>
                    </div>
                    <p className="text-text-muted">
                      Type: <strong className="text-text">{decisionAudit.adjudicate.conflictType}</strong> ·
                      Severity: {(decisionAudit.adjudicate.severity * 100).toFixed(0)}%
                    </p>
                    <p className="text-text-muted">{decisionAudit.adjudicate.explainer}</p>
                  </div>

                  <div className="rounded border border-border bg-surface p-2 space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-text">
                        2. Seam 2 · Draft ({decisionAudit.draft.artifactKind})
                      </span>
                      <Badge variant={decisionAudit.draft.schemaValidated ? 'success' : 'warning'} size="xs">
                        {decisionAudit.draft.modelId}
                      </Badge>
                    </div>
                    <pre className="text-[11px] font-mono text-text-muted overflow-x-auto whitespace-pre-wrap max-h-32">
                      {decisionAudit.draft.payload || '(no draft payload)'}
                    </pre>
                  </div>

                  {decisionAudit.critique && (
                    <div className="rounded border border-border bg-surface p-2 space-y-1">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-semibold text-text">
                          3. Seam 6 · Cross-Family Critique ({decisionAudit.critique.verdict})
                        </span>
                        <Badge
                          variant={decisionAudit.critique.crossFamilyVerified ? 'success' : 'critical'}
                          size="xs"
                        >
                          {modelFamilyName(decisionAudit.critique.plannerFamily)} ≠{' '}
                          {modelFamilyName(decisionAudit.critique.criticFamily)} · {decisionAudit.critique.modelId}
                        </Badge>
                      </div>
                      {decisionAudit.critique.summary && (
                        <p className="text-text-muted">{decisionAudit.critique.summary}</p>
                      )}
                      {decisionAudit.critique.objections.length > 0 && (
                        <ul className="list-disc list-inside text-text-muted space-y-0.5">
                          {decisionAudit.critique.objections.map((obj) => (
                            <li key={`${obj.perturbation}-${obj.symptom}`}>
                              <span className="font-mono text-text">{obj.perturbation}</span> (
                              {obj.estimatorImpact}): {obj.symptom}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </>
          )}

          {proposeError && (
            <div className="mt-3 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-body-xs text-warning">
              {proposeError}
            </div>
          )}
          {proposedId && !proposeError && (
            <div className="mt-3 rounded-md border border-success/30 bg-success/10 px-3 py-2 text-body-xs text-success">
              Intervention linked ({proposedId}).{' '}
              <a href="/interventions" className="underline font-medium">
                View in Interventions
              </a>
            </div>
          )}

          <div className="mt-4 flex flex-wrap items-center justify-between gap-2 pt-4 border-t border-border">
            <div className="flex flex-wrap items-center gap-2">
              {conflict.status !== 'triaged' && conflict.status !== 'resolved' && (
                <Button variant="secondary" size="sm" onClick={() => onStatusChange('triaged')}>
                  Mark Triaged
                </Button>
              )}
              {conflict.status !== 'resolved' ? (
                <Button variant="secondary" size="sm" onClick={() => onStatusChange('resolved')}>
                  Mark Resolved
                </Button>
              ) : (
                <Button variant="secondary" size="sm" onClick={() => onStatusChange('open')}>
                  Reopen
                </Button>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 text-body-sm border border-border text-text hover:bg-surface-muted rounded-md transition-colors"
              >
                Close
              </button>
              <Button
                data-testid="open-intervention-detail"
                variant="secondary"
                size="sm"
                onClick={() => {
                  window.location.href = `/interventions/${encodeURIComponent(proposedId || 'prop_1')}`;
                }}
              >
                Inspect Proposal →
              </Button>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  window.location.href = `/interventions?conflictId=${encodeURIComponent(conflict.id)}`;
                }}
              >
                View Related Interventions →
              </Button>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void handleRunDecision()}
                disabled={runningDecision}
              >
                {runningDecision ? 'Running 3 Seams...' : 'Run Decision (3 Seams)'}
              </Button>
              <Button variant="primary" size="sm" onClick={() => void handlePropose()} disabled={proposing}>
                {proposing
                  ? 'Proposing...'
                  : decisionAudit?.outcome === 'ACCEPTED'
                    ? 'Stage Verified PR'
                    : 'Propose Intervention'}
              </Button>
            </div>
          </div>
          </PanelSection>
        </Panel>
      </div>
    </div>
  );
}

const PanelDivider = ({ className }: React.HTMLAttributes<HTMLHRElement>) => <hr className={clsx('border-border', className)} />;

export default function ConflictsPage() {
  return (
    <Suspense fallback={<div className="h-64 animate-pulse bg-surface-muted/50 rounded-lg" />}>
      <ConflictsContent />
    </Suspense>
  );
}
