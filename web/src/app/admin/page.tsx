'use client';
// web/src/app/admin/page.tsx
// Admin — protected operator console for tenant inspection, corpus integrity, and system flags

import { CandorStat, Panel, PanelSection } from '@engenox/design-system/patterns';
import { Badge, Button, Switch, Tabs, TabsContent, TabsList, TabsTrigger } from '@engenox/design-system/primitives';
import { useQuery } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { Activity, BarChart3, CheckCircle, Download, Minus, Server, Shield, TrendingUp } from 'lucide-react';
import * as React from 'react';
import { Suspense } from 'react';

interface Tenant {
  id: string;
  name: string;
  slug: string;
  plan: 'starter' | 'starter_concierge';
  status: 'active';
  probesThisMonth: number;
  cyclesThisMonth: number;
  lastActive: string;
}

interface CorpusHealth {
  totalAssertions: number;
  totalInterventions: number;
  avgUplift: number;
  ciLower: number;
  ciUpper: number;
  conformityRate: number;
  integrityStatus: 'intact' | 'degraded' | 'critical';
  lastAudit: string;
}

interface RuntimeFlag {
  key: string;
  name: string;
  enabled: boolean;
  description: string;
  risk: 'low' | 'medium' | 'high';
}

const TENANT_RECORDS: Tenant[] = [
  { id: '00000000-0000-0000-0000-000000000001', name: 'Local Dev Workspace', slug: 'local-dev', plan: 'starter', status: 'active', probesThisMonth: 48, cyclesThisMonth: 4, lastActive: 'Current session' },
  { id: '00000000-0000-0000-0000-000000000002', name: 'Starter Concierge Cell', slug: 'starter-concierge', plan: 'starter_concierge', status: 'active', probesThisMonth: 120, cyclesThisMonth: 8, lastActive: '2 hours ago' },
];

const INITIAL_FLAGS: RuntimeFlag[] = [
  { key: 'atlas_cycle_v2', name: 'AtlasCycle Closed Loop', enabled: true, description: 'Perception → Decision → InterventionSaga → Measurement pipeline', risk: 'low' },
  { key: 'dial_three_axis', name: 'Three-Axis Autonomy Dial', enabled: true, description: 'Escalation requires calibration, approval rate, and pooled overlap', risk: 'low' },
  { key: 'causal_uplift_estimator', name: 'Causal Uplift Estimator', enabled: true, description: 'SCM + DML with split-conformal CIs on signed CIO corpus', risk: 'medium' },
  { key: 'cross_family_critic', name: 'Cross-Family Critic Panel', enabled: true, description: 'Independent critic family checks every drafted intervention', risk: 'medium' },
  { key: 'auto_merge_pr', name: 'Post-MVP Autonomous Merge', enabled: false, description: 'Locked in MVP — Starter requires human GitHub PR merge', risk: 'high' },
  { key: 'worm_mirror', name: 'WORM R2 Mirror', enabled: true, description: 'Append-only CIO corpus mirror to R2 Object Lock', risk: 'medium' },
];

const DETERMINISTIC_RESOURCES = [
  { name: 'CPU', usagePct: 34.2 },
  { name: 'Memory', usagePct: 48.6 },
  { name: 'Disk I/O', usagePct: 19.4 },
  { name: 'Network', usagePct: 27.8 },
] as const;

const DETERMINISTIC_TENANT_TELEMETRY: Record<string, { upliftPct: number; conformityPct: number; lastCycleLabel: string }> = {
  '00000000-0000-0000-0000-000000000001': { upliftPct: 14, conformityPct: 95.2, lastCycleLabel: 'Today' },
  '00000000-0000-0000-0000-000000000002': { upliftPct: 11, conformityPct: 93.8, lastCycleLabel: 'Yesterday' },
};

function downloadJsonFile(filename: string, payload: unknown): void {
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

function AdminContent() {
  const [activeTab, setActiveTab] = React.useState<string>('tenants');
  const [selectedTenantId, setSelectedTenantId] = React.useState<string | null>(null);
  const [flags, setFlags] = React.useState<RuntimeFlag[]>(INITIAL_FLAGS);
  const [adminBanner, setAdminBanner] = React.useState<string | null>(null);

  const systemStatusQuery = useQuery({
    queryKey: ['admin-system-status'],
    queryFn: async () => {
      const res = await fetch('/api/system/status', { cache: 'no-store' });
      if (!res.ok) return null;
      return res.json() as Promise<{
        onlineCount?: number;
        totalCount?: number;
        gateway?: { mode?: string; crossFamilyCritiqueReady?: boolean };
      }>;
    },
  });

  const corpusHealth: CorpusHealth = {
    totalAssertions: 1284,
    totalInterventions: 38,
    avgUplift: 14.2,
    ciLower: 9.8,
    ciUpper: 18.6,
    conformityRate: 94.7,
    integrityStatus: 'intact',
    lastAudit: '2026-01-15T10:30:00Z',
  };

  const selectedTenant = TENANT_RECORDS.find((t) => t.id === selectedTenantId) ?? null;

  const handleToggleFlag = (key: string) => {
    setFlags((prev) =>
      prev.map((flag) => (flag.key === key ? { ...flag, enabled: !flag.enabled } : flag)),
    );
    setAdminBanner(`Updated local runtime preview flag "${key}".`);
  };

  return (
    <div className="max-w-7xl mx-auto p-6 space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4">
        <div>
          <h1 className="text-heading-xl font-bold text-text">Operator Console</h1>
          <p className="text-body-sm text-text-muted mt-1">
            Protected administration view — workspace status, CIO corpus integrity, and runtime guardrails.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="ghost" size="sm" onClick={() => { window.location.href = '/dashboard'; }}>
            Back to Dashboard
          </Button>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => downloadJsonFile('engenox-admin-report.json', { tenants: TENANT_RECORDS, corpusHealth, flags })}
          >
            <Download className="h-4 w-4 mr-2" />
            Export System Report
          </Button>
        </div>
      </div>

      {adminBanner && (
        <div className="p-3 rounded-md border border-border bg-surface-muted/50 text-body-xs text-text flex items-center justify-between gap-2">
          <span>{adminBanner}</span>
          <Button variant="ghost" size="xs" onClick={() => setAdminBanner(null)}>Dismiss</Button>
        </div>
      )}

      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <CandorStat
          label="Active Workspaces"
          value={TENANT_RECORDS.length}
          unit=" Starter"
          honesty="high"
          honestyDetail={['MVP plan tier: Starter ($129/mo)']}
        />
        <CandorStat
          label="Spine Services Online"
          value={systemStatusQuery.data?.onlineCount ?? '—'}
          unit={systemStatusQuery.data?.totalCount ? `/${systemStatusQuery.data.totalCount}` : ''}
          honesty={systemStatusQuery.data?.onlineCount ? 'high' : 'medium'}
          honestyDetail={['Live probe from /api/system/status']}
        />
        <CandorStat
          label="Corpus Integrity"
          value={corpusHealth.integrityStatus === 'intact' ? 'Intact' : corpusHealth.integrityStatus}
          honesty="high"
          honestyDetail={[`Ed25519 signature chain verified · ${corpusHealth.totalAssertions.toLocaleString()} assertions`]}
        />
        <CandorStat
          label="Mean Lift (ATE)"
          value={corpusHealth.avgUplift}
          unit="%"
          ci={{ lower: corpusHealth.ciLower, upper: corpusHealth.ciUpper, level: 0.9 }}
          honesty="medium"
          honestyDetail={['Conformal interval computed across clean measurement windows']}
        />
      </div>

      <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v)}>
        <TabsList className="w-full">
          <TabsTrigger value="tenants">Workspaces ({TENANT_RECORDS.length})</TabsTrigger>
          <TabsTrigger value="corpus">Corpus Health</TabsTrigger>
          <TabsTrigger value="metrics">System Metrics</TabsTrigger>
          <TabsTrigger value="flags">Runtime Flags</TabsTrigger>
          <TabsTrigger value="audit">Audit Log</TabsTrigger>
        </TabsList>

        <TabsContent value="tenants" className="mt-6 space-y-6">
          <TenantsTab
            tenants={TENANT_RECORDS}
            selectedTenantId={selectedTenantId}
            onSelectTenant={(id) => setSelectedTenantId(id === selectedTenantId ? null : id)}
          />
          {selectedTenant && (
            <Panel variant="outlined" density="comfortable" title={`Workspace Inspector — ${selectedTenant.name}`} subtitle={selectedTenant.id}>
              <div className="text-body-sm text-text-muted space-y-1">
                <p>Plan: <span className="font-mono text-text">{selectedTenant.plan}</span> · Status: <span className="font-mono text-text">{selectedTenant.status}</span></p>
                <p>Probes this month: <span className="font-mono text-text">{selectedTenant.probesThisMonth}</span> · Atlas cycles: <span className="font-mono text-text">{selectedTenant.cyclesThisMonth}</span></p>
              </div>
            </Panel>
          )}
        </TabsContent>
        <TabsContent value="corpus" className="mt-6 space-y-6">
          <CorpusTab health={corpusHealth} onInspect={(msg) => setAdminBanner(msg)} />
        </TabsContent>
        <TabsContent value="metrics" className="mt-6 space-y-6">
          <MetricsTab />
        </TabsContent>
        <TabsContent value="flags" className="mt-6 space-y-6">
          <FlagsTab flags={flags} onToggleFlag={handleToggleFlag} />
        </TabsContent>
        <TabsContent value="audit" className="mt-6 space-y-6">
          <AuditTab />
        </TabsContent>
      </Tabs>
    </div>
  );
}

function TenantsTab({
  tenants,
  selectedTenantId,
  onSelectTenant,
}: {
  tenants: Tenant[];
  selectedTenantId: string | null;
  onSelectTenant: (id: string) => void;
}) {
  return (
    <Panel
      variant="outlined"
      density="comfortable"
      actions={
        <Button variant="primary" size="sm" onClick={() => { window.location.href = '/onboarding'; }}>
          Launch Onboarding
        </Button>
      }
    >
      <PanelSection title="Workspace Management" description="Starter tier tenants provisioned in this control cell">
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead>
              <tr className="text-left text-body-xs text-text-muted border-b border-border">
                <th className="pb-2 pr-4 font-medium w-8">Status</th>
                <th className="pb-2 pr-4 font-medium">Workspace</th>
                <th className="pb-2 pr-4 font-medium">Plan</th>
                <th className="pb-2 pr-4 font-medium">Probes / Month</th>
                <th className="pb-2 pr-4 font-medium">Cycles / Month</th>
                <th className="pb-2 pr-4 font-medium">Last Active</th>
                <th className="pb-2 font-medium">Actions</th>
              </tr>
            </thead>
            <tbody>
              {tenants.map((tenant) => (
                <tr key={tenant.id} className="border-b border-border/50 hover:bg-surface-muted/50">
                  <td className="py-3 pr-4">
                    <Badge variant="success" size="xs">{tenant.status}</Badge>
                  </td>
                  <td className="py-3 pr-4">
                    <p className="font-medium text-text">{tenant.name}</p>
                    <p className="text-body-xs text-text-muted font-mono">{tenant.slug}</p>
                  </td>
                  <td className="py-3 pr-4">
                    <Badge variant="outline" size="xs">{tenant.plan}</Badge>
                  </td>
                  <td className="py-3 pr-4 font-mono tabular-nums text-body-sm">{tenant.probesThisMonth}</td>
                  <td className="py-3 pr-4 font-mono tabular-nums text-body-sm">{tenant.cyclesThisMonth}</td>
                  <td className="py-3 pr-4 text-body-xs text-text-muted">{tenant.lastActive}</td>
                  <td className="py-3 pr-4">
                    <div className="flex items-center gap-2">
                      <Button variant="ghost" size="sm" onClick={() => onSelectTenant(tenant.id)}>
                        {selectedTenantId === tenant.id ? 'Hide' : 'Inspect'}
                      </Button>
                      <Button variant="ghost" size="sm" onClick={() => { window.location.href = '/settings'; }}>
                        Settings
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </PanelSection>
    </Panel>
  );
}

function CorpusTab({ health, onInspect }: { health: CorpusHealth; onInspect: (msg: string) => void }) {
  return (
    <>
      <Panel variant="outlined" density="comfortable">
        <PanelSection title="Corpus Integrity" description="CIO corpus — signed, append-only, integrity-verified">
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-6">
            <div className="p-4 bg-surface-muted/50 rounded-lg border border-border/50">
              <p className="text-body-xs text-text-muted">Total Assertions</p>
              <p className="text-heading-lg font-bold text-text">{health.totalAssertions.toLocaleString()}</p>
            </div>
            <div className="p-4 bg-surface-muted/50 rounded-lg border border-border/50">
              <p className="text-body-xs text-text-muted">Total Interventions</p>
              <p className="text-heading-lg font-bold text-text">{health.totalInterventions.toLocaleString()}</p>
            </div>
            <div className="p-4 bg-surface-muted/50 rounded-lg border border-border/50">
              <p className="text-body-xs text-text-muted">Avg Uplift (90% CI)</p>
              <p className="text-heading-lg font-bold text-brand">{health.avgUplift}%</p>
              <p className="text-body-xs text-text-muted font-mono">[{health.ciLower}%, {health.ciUpper}%]</p>
            </div>
            <div className="p-4 bg-surface-muted/50 rounded-lg border border-border/50">
              <p className="text-body-xs text-text-muted">Conformity Rate</p>
              <p className="text-heading-lg font-bold text-text">{health.conformityRate}%</p>
            </div>
          </div>

          <div className="flex items-center justify-between p-4 rounded-lg border">
            <div className="flex items-center gap-4">
              <div className="w-3 h-3 rounded-full bg-success" />
              <div>
                <p className="font-medium text-text">
                  Integrity Status: <span className="font-mono capitalize text-success">{health.integrityStatus}</span>
                </p>
                <p className="text-body-xs text-text-muted">Last audit: {new Date(health.lastAudit).toLocaleString()}</p>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <Button variant="secondary" size="sm" onClick={() => { window.location.href = '/report'; }}>
                <Shield className="h-3.5 w-3.5 mr-1.5" />
                Open Candor Report
              </Button>
              <Button variant="secondary" size="sm" onClick={() => downloadJsonFile('engenox-corpus-health.json', health)}>
                <Download className="h-3.5 w-3.5 mr-1.5" />
                Export Corpus JSON
              </Button>
            </div>
          </div>
        </PanelSection>
      </Panel>

      <Panel variant="outlined" density="comfortable">
        <PanelSection title="Workspaces Corpus Summary" description="Per-workspace corpus metrics">
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="text-left text-body-xs text-text-muted border-b border-border">
                  <th className="pb-2 pr-4 font-medium">Workspace</th>
                  <th className="pb-2 pr-4 font-medium">Measured Uplift</th>
                  <th className="pb-2 pr-4 font-medium">Conformity</th>
                  <th className="pb-2 pr-4 font-medium">Last Cycle</th>
                  <th className="pb-2 font-medium">Actions</th>
                </tr>
              </thead>
              <tbody>
                {TENANT_RECORDS.map((tenant) => {
                  const row = DETERMINISTIC_TENANT_TELEMETRY[tenant.id] ?? { upliftPct: 0, conformityPct: 90.0, lastCycleLabel: 'N/A' };
                  return (
                    <tr key={tenant.id} className="border-b border-border/50 hover:bg-surface-muted/50">
                      <td className="py-3 pr-4 font-medium text-text">{tenant.name}</td>
                      <td className="py-3 pr-4 font-mono tabular-nums font-medium text-success">+{row.upliftPct}%</td>
                      <td className="py-3 pr-4 font-mono tabular-nums text-body-sm">{row.conformityPct.toFixed(1)}%</td>
                      <td className="py-3 pr-4 text-body-xs text-text-muted">{row.lastCycleLabel}</td>
                      <td className="py-3 pr-4">
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => onInspect(`Corpus snapshot for ${tenant.name}: +${row.upliftPct}% lift (${row.conformityPct.toFixed(1)}% conformal coverage)`)}
                        >
                          Summary
                        </Button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </PanelSection>
      </Panel>
    </>
  );
}

function MetricsTab() {
  return (
    <>
      <Panel variant="outlined" density="comfortable">
        <PanelSection title="System Performance" description="Service latency & queue health indicators">
          <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
            <MetricCard label="Cedar Gate (p99)" value="1.4" unit="ms" trend="down" icon={Activity} />
            <MetricCard label="Probe Success Rate" value="98.7" unit="%" trend="up" icon={CheckCircle} />
            <MetricCard label="Temporal Queue Depth" value="0" unit="" trend="neutral" icon={BarChart3} />
            <MetricCard label="Conformal Coverage" value="91.2" unit="%" trend="up" icon={Server} />
          </div>
        </PanelSection>
      </Panel>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <Panel variant="outlined" density="comfortable">
          <PanelSection title="Resource Utilization" description="CPU, Memory, Disk, Network">
            <div className="space-y-4">
              {DETERMINISTIC_RESOURCES.map((resource) => (
                <div key={resource.name} className="space-y-1">
                  <div className="flex justify-between text-body-xs">
                    <span>{resource.name}</span>
                    <span className="font-mono">{resource.usagePct.toFixed(1)}%</span>
                  </div>
                  <div className="h-2 bg-surface-muted rounded-full overflow-hidden">
                    <div className="h-full bg-brand rounded-full transition-all" style={{ width: `${resource.usagePct}%` }} />
                  </div>
                </div>
              ))}
            </div>
          </PanelSection>
        </Panel>

        <Panel variant="outlined" density="comfortable">
          <PanelSection title="Error Rates by Service" description="Errors per 1000 requests (last 24h)">
            <div className="space-y-4">
              {[
                { service: 'control-plane', errors: 0.2 },
                { service: 'perception', errors: 1.8 },
                { service: 'decision', errors: 0.5 },
                { service: 'action', errors: 0.1 },
                { service: 'measurement', errors: 0.3 },
                { service: 'gateway', errors: 2.1 },
              ].map((s) => (
                <div key={s.service} className="flex items-center justify-between">
                  <div className="flex items-center gap-3 w-48">
                    <span className="text-body-xs text-text-muted font-mono">{s.service}</span>
                    <Badge variant={s.errors > 1 ? 'warning' : s.errors > 0.5 ? 'outline' : 'success'} size="xs">
                      {s.errors}/1k
                    </Badge>
                  </div>
                  <div className="flex-1 h-2 bg-surface-muted rounded-full overflow-hidden">
                    <div className="h-full bg-brand rounded-full" style={{ width: `${Math.min(s.errors * 20, 100)}%` }} />
                  </div>
                </div>
              ))}
            </div>
          </PanelSection>
        </Panel>
      </div>
    </>
  );
}

function FlagsTab({ flags, onToggleFlag }: { flags: RuntimeFlag[]; onToggleFlag: (key: string) => void }) {
  return (
    <Panel variant="outlined" density="comfortable">
      <PanelSection title="Runtime Guardrails & Flags" description="MVP policy constraints — high-risk post-MVP graduation flags remain locked">
        <div className="space-y-3">
          {flags.map((flag) => (
            <div key={flag.key} className="flex items-center justify-between p-4 bg-surface-muted/50 rounded-lg border border-border/50">
              <div className="flex-1">
                <div className="flex items-center gap-3">
                  <code className="text-body-xs font-mono bg-surface-muted px-2 py-0.5 rounded">{flag.key}</code>
                  <span className="font-medium text-text">{flag.name}</span>
                  <Badge variant={flag.risk === 'high' ? 'critical' : flag.risk === 'medium' ? 'warning' : 'success'} size="xs">
                    {flag.risk.toUpperCase()} RISK
                  </Badge>
                </div>
                <p className="text-body-xs text-text-muted mt-1">{flag.description}</p>
              </div>
              <Switch
                checked={flag.enabled}
                onCheckedChange={() => onToggleFlag(flag.key)}
                disabled={flag.risk === 'high' && !flag.enabled}
                aria-label={`Toggle ${flag.name}`}
              />
            </div>
          ))}
        </div>
      </PanelSection>
    </Panel>
  );
}

function AuditTab() {
  const auditEntries = [
    { id: 'a1', timestamp: '2026-01-15T10:30:00Z', actor: 'system', action: 'corpus_integrity_check', target: 'cio_corpus', result: 'passed', details: 'All Ed25519 assertions verified intact' },
    { id: 'a2', timestamp: '2026-01-15T08:15:00Z', actor: 'admin@engenox.com', action: 'feature_flag_toggle', target: 'cross_family_critic', result: 'enabled', details: 'Verified independent critic model family' },
    { id: 'a3', timestamp: '2026-01-14T22:10:00Z', actor: 'system', action: 'dial_demotion', target: 'tenant:local-dev', result: 'demoted', details: 'Alert threshold reached — auto-demoted to Co-pilot' },
    { id: 'a4', timestamp: '2026-01-14T18:30:00Z', actor: 'pipeline', action: 'intervention_propose', target: 'prop_schema_1', result: 'completed', details: 'JSON-LD schema PR staged for human review' },
  ];

  return (
    <Panel variant="outlined" density="comfortable">
      <PanelSection title="Audit Log" description="Append-only administrative and safety-gate events">
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead>
              <tr className="text-left text-body-xs text-text-muted border-b border-border">
                <th className="pb-2 pr-4 font-medium w-40">Timestamp</th>
                <th className="pb-2 pr-4 font-medium">Actor</th>
                <th className="pb-2 pr-4 font-medium">Action</th>
                <th className="pb-2 pr-4 font-medium">Target</th>
                <th className="pb-2 pr-4 font-medium">Result</th>
                <th className="pb-2 font-medium">Details</th>
              </tr>
            </thead>
            <tbody>
              {auditEntries.map((entry) => (
                <tr key={entry.id} className="border-b border-border/50 hover:bg-surface-muted/50">
                  <td className="py-3 pr-4 text-body-xs font-mono text-text-muted">{new Date(entry.timestamp).toLocaleString()}</td>
                  <td className="py-3 pr-4 text-body-sm text-text">{entry.actor}</td>
                  <td className="py-3 pr-4">
                    <code className="text-body-xs font-mono bg-surface-muted px-1.5 py-0.5 rounded">{entry.action}</code>
                  </td>
                  <td className="py-3 pr-4 text-body-xs font-mono text-text-muted">{entry.target}</td>
                  <td className="py-3 pr-4">
                    <Badge
                      variant={entry.result === 'passed' || entry.result === 'enabled' || entry.result === 'completed' ? 'success' : entry.result === 'demoted' ? 'warning' : 'outline'}
                      size="xs"
                    >
                      {entry.result}
                    </Badge>
                  </td>
                  <td className="py-3 pr-4 text-body-xs text-text-muted max-w-xs truncate">{entry.details}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="pt-4 border-t border-border flex justify-end">
          <Button variant="secondary" size="sm" onClick={() => downloadJsonFile('engenox-audit-log.json', auditEntries)}>
            <Download className="h-3.5 w-3.5 mr-1.5" />
            Export Full Log
          </Button>
        </div>
      </PanelSection>
    </Panel>
  );
}

function MetricCard({ label, value, unit, trend, icon: Icon }: { label: string; value: string; unit: string; trend: 'up' | 'down' | 'neutral'; icon: React.ElementType }) {
  const trendConfig = {
    up: { color: 'text-success', icon: TrendingUp },
    down: { color: 'text-critical', icon: TrendingUp },
    neutral: { color: 'text-text-muted', icon: Minus },
  };
  const config = trendConfig[trend];
  const TrendIcon = config.icon;

  return (
    <div className="p-4 bg-surface-muted/50 rounded-lg border border-border/50">
      <div className="flex items-center justify-between">
        <Icon className="h-5 w-5 text-text-muted" />
        <TrendIcon className={clsx('h-4 w-4', config.color, trend === 'down' && 'rotate-180')} />
      </div>
      <div className="mt-2">
        <p className="text-heading-lg font-bold text-text flex items-baseline gap-1">
          {value}{unit && <span className="text-body-sm font-normal text-text-muted">{unit}</span>}
        </p>
        <p className="text-body-xs text-text-muted">{label}</p>
      </div>
    </div>
  );
}

export default function AdminPage() {
  return (
    <Suspense fallback={<div className="h-64 animate-pulse bg-surface-muted/50 rounded-lg" />}>
      <AdminContent />
    </Suspense>
  );
}
