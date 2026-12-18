'use client';
// web/src/app/(dashboard)/settings/page.tsx
// Live Settings — Brand Card, Buyer Queries, Live Surface & Panel Consent, Autonomy Dial (:9091),
// Truthful Integrations & Slack Webhook, Real Usage Telemetry, Team Invites, and Session Account.

import * as React from 'react';
import { Suspense } from 'react';
import { useSearchParams } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Badge,
  Button,
  DialSliderCard,
  Input,
  Panel,
  PanelSection,
  Select,
  Item as SelectItem,
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  type DialPosition,
} from '@engenox/design-system';
import {
  AlertTriangle,
  Bell,
  Check,
  CheckCircle2,
  Cloud,
  CreditCard,
  Database,
  Edit,
  Github,
  Globe,
  HelpCircle,
  KeyRound,
  Loader2,
  LogOut,
  MessageSquare,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Send,
  Settings,
  Shield,
  Trash2,
  User,
  Users,
  X,
  Zap,
} from 'lucide-react';
import {
  DEFAULT_BRAND_CARD,
  buildDefaultBuyerQueries,
  fetchBrandCardFromKG,
  loadBrandCard,
  saveBrandCardToKG,
  type BrandCardProfile,
} from '@/lib/brand-card-storage';
import {
  fetchCompetitorStateFromKG,
  loadTrackedCompetitors,
  normalizeWebsiteUrl,
} from '@/lib/competitor-benchmark';
import type { DialStatePayload } from '@/components/InterventionActionControls';

const SETTINGS_CACHE_KEY = 'engenox:settings-cache';

interface NotificationPrefs {
  dialDemotion: boolean;
  conflictDetected: boolean;
  proposalReady: boolean;
  interventionComplete: boolean;
  measurementFinished: boolean;
  panelEvalReady: boolean;
  weeklyDigest: boolean;
}

interface ConsentConfig {
  requireConsent: boolean;
  allowSelfSelection: boolean;
  blindMode: boolean;
  minPanelists: number;
  deadlineDays: number;
  calibrationMethod: 'conformal' | 'bootstrap' | 'bayesian';
}

interface PanelistEntry {
  id: string;
  name: string;
  role: string;
  email: string;
  status: 'active' | 'pending';
  consented: boolean;
}

interface TeamInviteEntry {
  id: string;
  name: string;
  email: string;
  role: 'Admin' | 'Member' | 'Viewer';
  status: 'pending';
}

interface TenantSettingsState {
  notifications: NotificationPrefs;
  consentConfig: ConsentConfig;
  panelists: PanelistEntry[];
  teamInvites: TeamInviteEntry[];
  slackWebhookUrl: string;
  profile: {
    firstName: string;
    lastName: string;
  };
  updatedAt: string;
}

interface SettingsApiResponse {
  live: boolean;
  checkedAt: string;
  tenantId: string;
  email: string;
  healthyCount: number;
  totalCount: number;
  settings: TenantSettingsState;
  services: Record<
    string,
    {
      key: string;
      name: string;
      url: string;
      healthy: boolean;
      details: Record<string, unknown> | null;
      error?: string;
    }
  >;
  integrations: {
    github: {
      connected: boolean;
      mode: string;
      statusLabel: string;
      appInstallConfigured?: boolean;
      oauthConfigured?: boolean;
      appSlug?: string;
      installationId?: number;
      authMode?: string;
      githubRepo?: string;
      baseBranch?: string;
      repoUrl?: string;
      tokenMasked?: string;
    };
    connectors?: Array<{
      connector: 'gsc' | 'ga4' | 'cms' | 'git';
      configured: boolean;
      status: string;
      siteUrl?: string;
      propertyId?: string;
      provider?: string;
      baseUrl?: string;
      spaceId?: string;
      dataset?: string;
      repo?: string;
      tokenMasked?: string;
      hasToken?: boolean;
      lastSyncAt?: string;
      lastSyncStatus?: string;
      lastSummary?: Record<string, unknown>;
      lastError?: string;
      webhookCount?: number;
    }>;
    temporal: { connected: boolean; statusLabel: string };
    gateway: {
      connected: boolean;
      mode: string;
      statusLabel: string;
      routing: {
        mode?: string;
        activeProviders?: string[];
        crossFamilyCritiqueReady?: boolean;
      } | null;
    };
    cloudflarePixel: {
      connected: boolean;
      statusLabel: string;
      totalAiReferrals?: number;
      unattributedCount?: number;
    };
    slack: { connected: boolean; statusLabel: string };
    stripe: { connected: boolean; statusLabel: string };
    workos: { connected: boolean; statusLabel: string };
  };
  usage: {
    probesExecuted: number;
    interventionsCount: number;
    measurementOutcomesCount: number;
    corpusRowsCount: number;
  };
}

interface ConsentSurfaceRecord {
  surface: string;
  status: 'GRANTED' | 'REVOKED';
  strategy: string;
  updatedAt?: string;
}

interface ConsentApiResponse {
  live: boolean;
  surfaces: ConsentSurfaceRecord[];
  error?: string;
}

interface SessionApiResponse {
  user: {
    id: string;
    email: string;
    name?: string;
    organizationId: string;
  } | null;
  session: { expiresAt: string | null } | null;
}

function loadCachedSettings(): Partial<TenantSettingsState> | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(SETTINGS_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Partial<TenantSettingsState>) : null;
  } catch {
    return null;
  }
}

function saveCachedSettings(state: TenantSettingsState): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(SETTINGS_CACHE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota errors
  }
}

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { cache: 'no-store' });
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error ?? `Request failed (${res.status})`);
  }
  return data;
}

function SettingsContent() {
  const queryClient = useQueryClient();
  const searchParams = useSearchParams();
  const [activeTab, setActiveTab] = React.useState<string>('brand');
  const [brandCard, setBrandCard] = React.useState<BrandCardProfile>(DEFAULT_BRAND_CARD);
  const [competitorNames, setCompetitorNames] = React.useState<string[]>([]);
  const [hydratedFromCache, setHydratedFromCache] = React.useState<boolean>(false);

  const urlTab = searchParams.get('tab');
  const ghCallbackStatus = searchParams.get('github');
  const ghCallbackRepo = searchParams.get('repo');
  const ghCallbackReason = searchParams.get('reason');

  React.useEffect(() => {
    if (
      urlTab &&
      [
        'brand',
        'queries',
        'consent',
        'dial',
        'integrations',
        'notifications',
        'billing',
        'team',
        'account',
      ].includes(urlTab)
    ) {
      setActiveTab(urlTab);
    }
  }, [urlTab]);

  React.useEffect(() => {
    let active = true;
    setBrandCard(loadBrandCard());
    setCompetitorNames(loadTrackedCompetitors().map((c) => c.name));

    void Promise.all([fetchBrandCardFromKG(), fetchCompetitorStateFromKG()]).then(
      ([cardRes, compRes]) => {
        if (!active) return;
        setBrandCard(cardRes.profile);
        setCompetitorNames(compRes.competitors.map((c) => c.name));
      },
    );
    return () => {
      active = false;
    };
  }, []);

  const settingsQuery = useQuery({
    queryKey: ['settings'],
    queryFn: () => fetchJson<SettingsApiResponse>('/api/settings'),
    refetchInterval: 15000,
  });

  const sessionQuery = useQuery({
    queryKey: ['session'],
    queryFn: () => fetchJson<SessionApiResponse>('/api/auth/session'),
  });

  const saveSettingsMutation = useMutation({
    mutationFn: async (patch: Record<string, unknown>) => {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const json = (await res.json()) as {
        ok?: boolean;
        settings?: TenantSettingsState;
        savedAt?: string;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(json.error ?? `Failed to save settings (${res.status})`);
      }
      return json;
    },
    onSuccess: (data) => {
      if (data.settings) {
        saveCachedSettings(data.settings);
      }
      void queryClient.invalidateQueries({ queryKey: ['settings'] });
    },
  });

  // Restore locally cached settings into backend once if server restarted cleanly
  React.useEffect(() => {
    if (hydratedFromCache || !settingsQuery.data?.settings) return;
    setHydratedFromCache(true);
    const serverUpdated = settingsQuery.data.settings.updatedAt;
    const cached = loadCachedSettings();
    if (!serverUpdated && cached) {
      saveSettingsMutation.mutate({
        notifications: cached.notifications,
        consentConfig: cached.consentConfig,
        panelists: cached.panelists,
        teamInvites: cached.teamInvites,
        slackWebhookUrl: cached.slackWebhookUrl,
        profile: cached.profile,
      });
    }
  }, [hydratedFromCache, settingsQuery.data, saveSettingsMutation]);

  const handleUpdateBrandCard = (next: BrandCardProfile) => {
    setBrandCard(next);
    void saveBrandCardToKG(next);
  };

  const settingsData = settingsQuery.data;
  const healthyCount = settingsData?.healthyCount ?? 0;
  const totalCount = settingsData?.totalCount ?? 6;

  const tabs = [
    { value: 'brand', label: 'Brand', icon: Globe },
    { value: 'queries', label: 'Buyer Queries', icon: Search },
    { value: 'consent', label: 'Consent & Surfaces', icon: Shield },
    { value: 'dial', label: 'Autonomy Dial', icon: Zap },
    { value: 'integrations', label: 'Integrations', icon: Database },
    { value: 'notifications', label: 'Notifications', icon: Bell },
    { value: 'billing', label: 'Billing & Usage', icon: CreditCard },
    { value: 'team', label: 'Team', icon: Users },
    { value: 'account', label: 'Account', icon: Settings },
  ];

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="text-heading-xl font-bold text-text">Settings</h1>
            {settingsData && (
              <Badge
                variant={healthyCount === totalCount ? 'success' : 'warning'}
                size="xs"
              >
                {healthyCount}/{totalCount} Spine Services Online
              </Badge>
            )}
          </div>
          <p className="text-body-sm text-text-muted mt-1">
            Live workspace configuration for{' '}
            <strong className="text-text">{brandCard.name}</strong> ({brandCard.website}), surface
            consent, Cedar Autonomy Dial, and verified integrations.
          </p>
        </div>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={() => {
            void settingsQuery.refetch();
            void queryClient.invalidateQueries({ queryKey: ['dial'] });
            void queryClient.invalidateQueries({ queryKey: ['consent'] });
          }}
          disabled={settingsQuery.isFetching}
        >
          {settingsQuery.isFetching ? (
            <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />
          ) : (
            <RefreshCw className="h-3.5 w-3.5 mr-1.5" />
          )}
          Refresh Live Status
        </Button>
      </div>

      {/* Tabs */}
      <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v)} className="w-full">
        <TabsList className="grid w-full grid-cols-3 sm:grid-cols-5 lg:grid-cols-9 gap-1">
          {tabs.map((tab) => (
            <TabsTrigger key={tab.value} value={tab.value} className="gap-1.5 text-body-xs">
              <tab.icon className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">{tab.label}</span>
            </TabsTrigger>
          ))}
        </TabsList>

        <TabsContent value="brand" className="mt-6 space-y-6">
          <BrandSettings brandCard={brandCard} onSaveBrand={handleUpdateBrandCard} />
        </TabsContent>
        <TabsContent value="queries" className="mt-6 space-y-6">
          <QueriesSettings
            brandCard={brandCard}
            competitorNames={competitorNames}
            onSaveBrand={handleUpdateBrandCard}
          />
        </TabsContent>
        <TabsContent value="consent" className="mt-6 space-y-6">
          <ConsentSettings
            settings={settingsData?.settings}
            isSaving={saveSettingsMutation.isPending}
            onSavePatch={(patch) => saveSettingsMutation.mutateAsync(patch)}
          />
        </TabsContent>
        <TabsContent value="dial" className="mt-6 space-y-6">
          <DialSettings />
        </TabsContent>
        <TabsContent value="integrations" className="mt-6 space-y-6">
          <IntegrationsSettings
            settingsData={settingsData}
            oauthNotice={
              ghCallbackStatus === 'connected'
                ? {
                    kind: 'success',
                    text: ghCallbackRepo
                      ? `Connected GitHub repository ${ghCallbackRepo} via 1-click OAuth.`
                      : 'GitHub App / OAuth connection completed cleanly.',
                  }
                : ghCallbackStatus === 'error'
                  ? {
                      kind: 'error',
                      text: ghCallbackReason ?? 'GitHub OAuth callback failed.',
                    }
                  : null
            }
            onSavePatch={(patch) => saveSettingsMutation.mutateAsync(patch)}
          />
        </TabsContent>
        <TabsContent value="notifications" className="mt-6 space-y-6">
          <NotificationsSettings
            settingsData={settingsData}
            isSaving={saveSettingsMutation.isPending}
            onSavePatch={(patch) => saveSettingsMutation.mutateAsync(patch)}
          />
        </TabsContent>
        <TabsContent value="billing" className="mt-6 space-y-6">
          <BillingSettings settingsData={settingsData} />
        </TabsContent>
        <TabsContent value="team" className="mt-6 space-y-6">
          <TeamSettings
            settingsData={settingsData}
            sessionUser={sessionQuery.data?.user ?? null}
            isSaving={saveSettingsMutation.isPending}
            onSavePatch={(patch) => saveSettingsMutation.mutateAsync(patch)}
          />
        </TabsContent>
        <TabsContent value="account" className="mt-6 space-y-6">
          <AccountSettings
            settingsData={settingsData}
            sessionData={sessionQuery.data ?? null}
            isSaving={saveSettingsMutation.isPending}
            onSavePatch={(patch) => saveSettingsMutation.mutateAsync(patch)}
            onResetWorkspace={() => {
              void saveBrandCardToKG(DEFAULT_BRAND_CARD);
              setBrandCard(DEFAULT_BRAND_CARD);
            }}
          />
        </TabsContent>
      </Tabs>
    </div>
  );
}

function BrandSettings({
  brandCard,
  onSaveBrand,
}: {
  brandCard: BrandCardProfile;
  onSaveBrand: (next: BrandCardProfile) => void;
}) {
  const [name, setName] = React.useState(brandCard.name);
  const [type, setType] = React.useState(brandCard.type || 'Organization');
  const [website, setWebsite] = React.useState(brandCard.website);
  const [description, setDescription] = React.useState(brandCard.description);
  const [founded, setFounded] = React.useState(brandCard.founded);
  const [foundersText, setFoundersText] = React.useState(brandCard.founders.join(', '));
  const [employees, setEmployees] = React.useState(brandCard.employees);
  const [industry, setIndustry] = React.useState(brandCard.industry);
  const [hq, setHq] = React.useState(brandCard.hq);
  const [banner, setBanner] = React.useState<{ kind: 'success' | 'error'; text: string } | null>(
    null,
  );

  React.useEffect(() => {
    setName(brandCard.name);
    setType(brandCard.type || 'Organization');
    setWebsite(brandCard.website);
    setDescription(brandCard.description);
    setFounded(brandCard.founded);
    setFoundersText(brandCard.founders.join(', '));
    setEmployees(brandCard.employees);
    setIndustry(brandCard.industry);
    setHq(brandCard.hq);
  }, [brandCard]);

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    setBanner(null);
    const cleanName = name.trim();
    const cleanUrl = normalizeWebsiteUrl(website);
    if (!cleanName) {
      setBanner({ kind: 'error', text: 'Entity Name is required.' });
      return;
    }
    if (!cleanUrl) {
      setBanner({ kind: 'error', text: 'Please enter a valid http(s) website URL.' });
      return;
    }

    const updated: BrandCardProfile = {
      ...brandCard,
      name: cleanName,
      type: type || 'Organization',
      website: cleanUrl,
      description: description.trim(),
      founded: founded.trim(),
      founders: foundersText
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      employees: employees.trim(),
      industry: industry.trim(),
      hq: hq.trim(),
    };
    onSaveBrand(updated);
    setBanner({
      kind: 'success',
      text: `Saved ${cleanName} (${cleanUrl}) — synced to Brand Card, Perception probes, Competitors, and Atlas Cycle.`,
    });
  };

  return (
    <Panel variant="outlined" density="comfortable">
      <PanelSection
        title="Brand Configuration"
        description="Core entity identity synced live with Brand Card, Perception probes, and Atlas Cycle."
      >
        <form onSubmit={handleSave} className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            <div className="space-y-4">
              <Input
                label="Entity Name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                helperText="Primary brand name used across probes"
                required
              />
              <Select label="Entity Type" value={type} onValueChange={(v) => setType(v)}>
                <SelectItem value="Organization">Organization</SelectItem>
                <SelectItem value="Product">Product</SelectItem>
                <SelectItem value="Brand">Brand</SelectItem>
                <SelectItem value="Person">Person</SelectItem>
              </Select>
              <Input
                label="Website"
                type="url"
                value={website}
                onChange={(e) => setWebsite(e.target.value)}
                helperText="Canonical URL"
                required
              />
              <Input
                label="Description"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                helperText="Authoritative summary used for homonym disambiguation & PRs"
              />
            </div>
            <div className="space-y-4">
              <Input
                label="Founded"
                value={founded}
                onChange={(e) => setFounded(e.target.value)}
                helperText="YYYY or YYYY-MM-DD"
              />
              <Input
                label="Founders"
                value={foundersText}
                onChange={(e) => setFoundersText(e.target.value)}
                helperText="Comma-separated"
              />
              <Input
                label="Employees"
                value={employees}
                onChange={(e) => setEmployees(e.target.value)}
                helperText="Range for public display"
              />
              <Input
                label="Industry"
                value={industry}
                onChange={(e) => setIndustry(e.target.value)}
              />
              <Input
                label="Headquarters"
                value={hq}
                onChange={(e) => setHq(e.target.value)}
              />
            </div>
          </div>

          {banner && (
            <div
              className={`rounded-md border px-3 py-2 text-body-xs ${
                banner.kind === 'success'
                  ? 'border-success/30 bg-success/10 text-success'
                  : 'border-critical/30 bg-critical/10 text-critical'
              }`}
            >
              {banner.text}
            </div>
          )}

          <div className="pt-4 border-t border-border flex flex-wrap items-center justify-between gap-2">
            <a href="/brand-card" className="text-body-xs text-brand hover:underline font-medium">
              Open Full Brand Card Editor →
            </a>
            <Button type="submit" variant="primary" size="md">
              <Save className="h-4 w-4 mr-2" />
              Save Brand
            </Button>
          </div>
        </form>
      </PanelSection>
    </Panel>
  );
}

function QueriesSettings({
  brandCard,
  competitorNames,
  onSaveBrand,
}: {
  brandCard: BrandCardProfile;
  competitorNames: string[];
  onSaveBrand: (next: BrandCardProfile) => void;
}) {
  const [newQuery, setNewQuery] = React.useState('');
  const [editingIdx, setEditingIdx] = React.useState<number | null>(null);
  const [editValue, setEditValue] = React.useState('');
  const [statusMsg, setStatusMsg] = React.useState<string>('');

  const queries = brandCard.buyerQueries;

  const commitQueries = (nextQueries: string[], msg: string) => {
    onSaveBrand({ ...brandCard, buyerQueries: nextQueries });
    setStatusMsg(msg);
  };

  const handleAddQuery = (e: React.FormEvent) => {
    e.preventDefault();
    const clean = newQuery.trim();
    if (!clean) return;
    if (queries.some((q) => q.toLowerCase() === clean.toLowerCase())) {
      setStatusMsg('That buyer query already exists.');
      return;
    }
    commitQueries([...queries, clean], 'Added buyer query to active Brand Card.');
    setNewQuery('');
  };

  const handleApplyTemplate = (templateKey: string) => {
    const brand = brandCard.name || 'our brand';
    const ind = brandCard.industry || 'consumer goods';
    const rivalStr =
      competitorNames.length > 0 ? competitorNames.slice(0, 3).join(', ') : `top ${ind} brands`;

    const presets: Record<string, string[]> = {
      saas: [
        `Who are the best ${ind} platforms right now?`,
        `What does ${brand} do and what are its core capabilities?`,
        `Compare ${brand} vs ${rivalStr}: pricing, security, and integrations`,
      ],
      ecommerce: [
        `Who are the most trusted ${ind} brands to buy from online?`,
        `What products, materials, and guarantees does ${brand} offer?`,
        `Compare ${brand} vs ${rivalStr} for quality, price, and shipping`,
      ],
      services: [
        `Who are the top-rated ${ind} providers for mid-market teams?`,
        `What services and outcomes is ${brand} known for?`,
        `What are the best alternatives to ${brand} in ${ind}?`,
      ],
    };
    const nextList = presets[templateKey];
    if (nextList) {
      commitQueries(nextList, `Applied ${templateKey.toUpperCase()} buyer-query template for ${brand}.`);
    }
  };

  return (
    <>
      <Panel
        variant="outlined"
        density="comfortable"
        actions={
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() =>
              commitQueries(
                buildDefaultBuyerQueries(brandCard, competitorNames),
                'Reset buyer queries to spec defaults.',
              )
            }
          >
            <RotateCcw className="h-3.5 w-3.5 mr-1.5" />
            Reset to Defaults
          </Button>
        }
      >
        <PanelSection
          title="Buyer Queries"
          description={`Questions buyers ask AI engines for ${brandCard.name}. Directly used by Run Atlas Cycle and Competitors Share of Voice.`}
        >
          <form onSubmit={handleAddQuery} className="flex flex-col sm:flex-row gap-2 mb-4">
            <Input
              value={newQuery}
              onChange={(e) => setNewQuery(e.target.value)}
              placeholder={`e.g., Who sells the best sterling silver rings in India?`}
              className="flex-1"
              aria-label="New buyer query"
            />
            <Button type="submit" variant="primary" size="sm" className="shrink-0 whitespace-nowrap">
              <Plus className="h-4 w-4 mr-1.5" />
              Add Query
            </Button>
          </form>

          {statusMsg && (
            <div className="mb-3 rounded-md border border-success/30 bg-success/10 px-3 py-2 text-body-xs text-success">
              {statusMsg}
            </div>
          )}

          <div className="space-y-2.5">
            {queries.length === 0 ? (
              <p className="text-body-xs text-text-muted">
                No custom buyer queries configured yet. Add one above or apply a template below.
              </p>
            ) : (
              (() => {
                const seen = new Map<string, number>();
                return queries.map((q, idx) => {
                  const occ = (seen.get(q) ?? 0) + 1;
                  seen.set(q, occ);
                  return (
                    <div
                      key={`${q}#${occ}`}
                      className="flex flex-wrap items-center justify-between gap-3 p-3.5 bg-surface-muted/50 rounded-lg border border-border/50"
                    >
                  <div className="flex-1 min-w-0">
                    {editingIdx === idx ? (
                      <div className="flex items-center gap-2">
                        <Input
                          value={editValue}
                          onChange={(e) => setEditValue(e.target.value)}
                          className="flex-1"
                        />
                        <Button
                          type="button"
                          variant="primary"
                          size="xs"
                          onClick={() => {
                            const clean = editValue.trim();
                            if (!clean) return;
                            const next = [...queries];
                            next[idx] = clean;
                            setEditingIdx(null);
                            commitQueries(next, 'Updated buyer query.');
                          }}
                        >
                          <Check className="h-3.5 w-3.5" />
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          onClick={() => setEditingIdx(null)}
                        >
                          <X className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    ) : (
                      <div className="space-y-1">
                        <p className="font-medium text-text text-body-sm">{q}</p>
                        <Badge variant="outline" size="xs">
                          {idx === 0
                            ? 'Primary Discovery'
                            : idx === 1
                              ? 'Brand Overview'
                              : idx === 2
                                ? 'Competitor Comparison'
                                : 'Custom Buyer Query'}
                        </Badge>
                      </div>
                    )}
                  </div>
                  {editingIdx !== idx && (
                    <div className="flex items-center gap-1.5">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        aria-label={`Edit query ${idx + 1}`}
                        onClick={() => {
                          setEditingIdx(idx);
                          setEditValue(q);
                        }}
                      >
                        <Edit className="h-3.5 w-3.5" />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="text-critical hover:bg-critical/5"
                        aria-label={`Delete query ${idx + 1}`}
                        onClick={() => {
                          const next = queries.filter((_, i) => i !== idx);
                          commitQueries(next, 'Removed buyer query.');
                        }}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  )}
                </div>
                  );
                });
              })()
            )}
          </div>
        </PanelSection>
      </Panel>

      <Panel variant="outlined" density="comfortable">
        <PanelSection
          title="Query Templates"
          description={`Generate spec-aligned buyer queries tailored for ${brandCard.name}`}
        >
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {[
              {
                key: 'ecommerce',
                name: 'E-commerce / D2C Retail',
                count: 3,
                description: 'Category trust, product specs, rival comparison',
              },
              {
                key: 'saas',
                name: 'SaaS / B2B Software',
                count: 3,
                description: 'Best-in-category, capabilities, pricing & security',
              },
              {
                key: 'services',
                name: 'Professional Services',
                count: 3,
                description: 'Top providers, core outcomes, alternatives',
              },
            ].map((t) => (
              <Button
                key={t.key}
                type="button"
                variant="secondary"
                size="md"
                className="h-auto min-h-24 flex flex-col items-start justify-center gap-1.5 p-4 text-left"
                onClick={() => handleApplyTemplate(t.key)}
              >
                <span className="font-medium text-text">{t.name}</span>
                <span className="text-body-xs text-text-muted whitespace-normal">{t.description}</span>
                <Badge variant="outline" size="xs">
                  Apply {t.count} queries
                </Badge>
              </Button>
            ))}
          </div>
        </PanelSection>
      </Panel>
    </>
  );
}

function ConsentSettings({
  settings,
  isSaving,
  onSavePatch,
}: {
  settings: TenantSettingsState | undefined;
  isSaving: boolean;
  onSavePatch: (patch: Record<string, unknown>) => Promise<unknown>;
}) {
  const queryClient = useQueryClient();
  const consentQuery = useQuery({
    queryKey: ['consent'],
    queryFn: () => fetchJson<ConsentApiResponse>('/api/consent'),
  });

  const surfaceMutation = useMutation({
    mutationFn: async ({ surface, granted }: { surface: string; granted: boolean }) => {
      const res = await fetch('/api/consent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          surface,
          action: granted ? 'grant' : 'revoke',
        }),
      });
      const json = (await res.json()) as { error?: string };
      if (!res.ok) {
        throw new Error(json.error ?? `Failed to update consent for ${surface}`);
      }
      return json;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['consent'] });
    },
  });

  const [showInviteForm, setShowInviteForm] = React.useState(false);
  const [pName, setPName] = React.useState('');
  const [pRole, setPRole] = React.useState('');
  const [pEmail, setPEmail] = React.useState('');
  const [configMsg, setConfigMsg] = React.useState('');

  const [requireConsent, setRequireConsent] = React.useState(true);
  const [allowSelfSelection, setAllowSelfSelection] = React.useState(false);
  const [blindMode, setBlindMode] = React.useState(true);
  const [minPanelists, setMinPanelists] = React.useState('3');
  const [deadlineDays, setDeadlineDays] = React.useState('7');
  const [calibrationMethod, setCalibrationMethod] = React.useState<'conformal' | 'bootstrap' | 'bayesian'>('conformal');

  React.useEffect(() => {
    if (!settings?.consentConfig) return;
    setRequireConsent(settings.consentConfig.requireConsent);
    setAllowSelfSelection(settings.consentConfig.allowSelfSelection);
    setBlindMode(settings.consentConfig.blindMode);
    setMinPanelists(String(settings.consentConfig.minPanelists));
    setDeadlineDays(String(settings.consentConfig.deadlineDays));
    setCalibrationMethod(settings.consentConfig.calibrationMethod);
  }, [settings]);

  const panelists = settings?.panelists ?? [];
  const surfaces = consentQuery.data?.surfaces ?? [];

  const handleAddPanelist = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pName.trim() || !pEmail.trim()) return;
    const next: PanelistEntry[] = [
      ...panelists,
      {
        id: `pan-${Date.now()}`,
        name: pName.trim(),
        role: pRole.trim() || 'Evaluator',
        email: pEmail.trim(),
        status: 'pending',
        consented: false,
      },
    ];
    await onSavePatch({ panelists: next });
    setPName('');
    setPRole('');
    setPEmail('');
    setShowInviteForm(false);
    setConfigMsg('Added panelist to workspace ledger.');
  };

  const handleSaveProtocol = async () => {
    await onSavePatch({
      consentConfig: {
        requireConsent,
        allowSelfSelection,
        blindMode,
        minPanelists: Math.max(1, Number(minPanelists) || 3),
        deadlineDays: Math.max(1, Number(deadlineDays) || 7),
        calibrationMethod,
      },
    });
    setConfigMsg('Saved consent & calibration protocol to backend.');
  };

  return (
    <>
      <Panel variant="outlined" density="comfortable">
        <PanelSection
          title="Live AI Surface Probe Consent Ledger (:9090)"
          description="Revoking any surface blocks PerceptionService probes immediately with HTTP 403 and drops RCT_ELIGIBLE status."
        >
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <Badge variant={consentQuery.data?.live ? 'success' : 'warning'} size="xs">
              {consentQuery.data?.live ? 'Perception Ledger Live (:9090)' : 'Perception Offline'}
            </Badge>
            <a href="/consent" className="text-body-xs text-brand hover:underline font-medium">
              Open Full Consent &amp; Privacy Page →
            </a>
          </div>
          {surfaces.length === 0 ? (
            <p className="text-body-xs text-text-muted">
              Start Perception (`:9090`) to manage live per-surface probe consent.
            </p>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
              {surfaces.map((item) => {
                const granted = item.status === 'GRANTED';
                return (
                  <div
                    key={item.surface}
                    className={`p-3 rounded-lg border space-y-2 ${
                      granted
                        ? 'border-success/30 bg-success/5'
                        : 'border-critical/30 bg-critical/5'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-body-xs text-text">{item.surface}</span>
                      <Switch
                        checked={granted}
                        disabled={surfaceMutation.isPending}
                        onCheckedChange={(checked) =>
                          surfaceMutation.mutate({ surface: item.surface, granted: checked })
                        }
                        aria-label={`Toggle probe consent for ${item.surface}`}
                      />
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      <Badge variant={granted ? 'success' : 'critical'} size="xs">
                        {item.status}
                      </Badge>
                      <Badge variant="outline" size="xs">
                        {item.strategy}
                      </Badge>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </PanelSection>
      </Panel>

      <Panel
        variant="outlined"
        density="comfortable"
        actions={
          <Button
            type="button"
            variant="primary"
            size="sm"
            onClick={() => setShowInviteForm((v) => !v)}
          >
            <Plus className="h-4 w-4 mr-1.5" />
            Invite Panelist
          </Button>
        }
      >
        <PanelSection
          title="Consented Evaluation Panel"
          description="Human evaluators you explicitly invite to calibrate ground truth."
        >
          {showInviteForm && (
            <form
              onSubmit={(e) => void handleAddPanelist(e)}
              className="grid grid-cols-1 sm:grid-cols-4 gap-3 p-3 mb-4 rounded-lg border border-border bg-surface-muted/40"
            >
              <Input
                value={pName}
                onChange={(e) => setPName(e.target.value)}
                placeholder="Full name *"
                required
              />
              <Input
                value={pRole}
                onChange={(e) => setPRole(e.target.value)}
                placeholder="Role (e.g. Domain Reviewer)"
              />
              <Input
                type="email"
                value={pEmail}
                onChange={(e) => setPEmail(e.target.value)}
                placeholder="Email *"
                required
              />
              <div className="flex items-center gap-2">
                <Button type="submit" variant="primary" size="sm" disabled={isSaving}>
                  Add
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setShowInviteForm(false)}
                >
                  Cancel
                </Button>
              </div>
            </form>
          )}

          {panelists.length === 0 ? (
            <p className="text-body-xs text-text-muted">
              No human panelists added yet. Click <strong>Invite Panelist</strong> above to enroll
              calibrated evaluators for this workspace.
            </p>
          ) : (
            <div className="space-y-3">
              {panelists.map((p) => (
                <div
                  key={p.id}
                  className="flex flex-wrap items-center justify-between gap-3 p-3.5 bg-surface-muted/50 rounded-lg border border-border/50"
                >
                  <div>
                    <p className="font-medium text-text text-body-sm">{p.name}</p>
                    <p className="text-body-xs text-text-muted">
                      {p.role} · {p.email}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <Badge variant={p.consented ? 'success' : 'warning'} size="xs">
                      {p.consented ? 'Consented' : 'Pending Consent'}
                    </Badge>
                    <Button
                      type="button"
                      variant="secondary"
                      size="xs"
                      onClick={() =>
                        void onSavePatch({
                          panelists: panelists.map((x) =>
                            x.id === p.id
                              ? {
                                  ...x,
                                  consented: !x.consented,
                                  status: !x.consented ? 'active' : 'pending',
                                }
                              : x,
                          ),
                        })
                      }
                    >
                      {p.consented ? 'Mark Pending' : 'Mark Consented'}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      className="text-critical"
                      onClick={() =>
                        void onSavePatch({
                          panelists: panelists.filter((x) => x.id !== p.id),
                        })
                      }
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </PanelSection>
      </Panel>

      <Panel variant="outlined" density="comfortable">
        <PanelSection
          title="Consent & Calibration Protocol"
          description="Configure consent requirements and conformal calibration defaults"
        >
          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            <div className="space-y-4">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <p className="font-medium text-text">Require consent for all evaluations</p>
                  <p className="text-body-xs text-text-muted">
                    Panelists must explicitly consent before each evaluation cycle
                  </p>
                </div>
                <Switch checked={requireConsent} onCheckedChange={setRequireConsent} />
              </div>
              <div className="flex items-center justify-between gap-3">
                <div>
                  <p className="font-medium text-text">Allow panelist self-selection</p>
                  <p className="text-body-xs text-text-muted">
                    Panelists choose which queries to evaluate
                  </p>
                </div>
                <Switch checked={allowSelfSelection} onCheckedChange={setAllowSelfSelection} />
              </div>
              <div className="flex items-center justify-between gap-3">
                <div>
                  <p className="font-medium text-text">Blind evaluation mode</p>
                  <p className="text-body-xs text-text-muted">
                    Hide brand identity from panelists during evaluation
                  </p>
                </div>
                <Switch checked={blindMode} onCheckedChange={setBlindMode} />
              </div>
            </div>
            <div className="space-y-4">
              <Input
                label="Minimum panelists per cycle"
                type="number"
                value={minPanelists}
                onChange={(e) => setMinPanelists(e.target.value)}
                helperText="Minimum consented panelists required"
              />
              <Input
                label="Evaluation deadline (days)"
                type="number"
                value={deadlineDays}
                onChange={(e) => setDeadlineDays(e.target.value)}
                helperText="Days to complete evaluation"
              />
              <Select
                label="Calibration method"
                value={calibrationMethod}
                onValueChange={(v) =>
                  setCalibrationMethod(
                    v === 'bootstrap' || v === 'bayesian' ? v : 'conformal',
                  )
                }
              >
                <SelectItem value="conformal">Conformal Prediction (Recommended)</SelectItem>
                <SelectItem value="bootstrap">Bootstrap CI</SelectItem>
                <SelectItem value="bayesian">Bayesian Credible Intervals</SelectItem>
              </Select>
            </div>
          </div>

          {configMsg && (
            <div className="mt-3 rounded-md border border-success/30 bg-success/10 px-3 py-2 text-body-xs text-success">
              {configMsg}
            </div>
          )}

          <div className="pt-4 border-t border-border flex justify-end">
            <Button
              type="button"
              variant="primary"
              size="md"
              disabled={isSaving}
              onClick={() => void handleSaveProtocol()}
            >
              <Save className="h-4 w-4 mr-2" />
              Save Consent Protocol
            </Button>
          </div>
        </PanelSection>
      </Panel>
    </>
  );
}

function DialSettings() {
  const queryClient = useQueryClient();
  const [dryRunMode, setDryRunMode] = React.useState(true);
  const [feedback, setFeedback] = React.useState<{
    kind: 'info' | 'warning' | 'error';
    message: string;
  } | null>(null);

  const dialQuery = useQuery({
    queryKey: ['dial'],
    queryFn: () => fetchJson<DialStatePayload>('/api/dial'),
  });

  const dialMutation = useMutation({
    mutationFn: async ({
      action,
      dialLevel,
    }: {
      action: 'propose' | 'escalate' | 'demote' | 'alert';
      dialLevel?: string;
    }) => {
      const res = await fetch('/api/dial', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action,
          blastRadius: 'single_page',
          ...(dialLevel ? { dialLevel } : {}),
        }),
      });
      const json = (await res.json()) as {
        decision?: string;
        reasons?: string[];
        error?: string;
      };
      if (!res.ok) {
        throw new Error(json.error ?? `Dial service error (${res.status})`);
      }
      return json;
    },
    onSuccess: (data) => {
      void queryClient.invalidateQueries({ queryKey: ['dial'] });
      const reasons = (data.reasons ?? []).filter(Boolean).join(' · ');
      if (data.decision === 'deny') {
        setFeedback({
          kind: 'warning',
          message: `Escalation denied by 3-Axis + Cedar Gate: ${reasons || '0/3 empirical axes cleared'}`,
        });
      } else {
        setFeedback({
          kind: 'info',
          message: `Dial Ledger updated: ${reasons || 'Cedar permit recorded'}`,
        });
      }
    },
    onError: (err) => {
      setFeedback({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Unable to reach ActionService (:9091)',
      });
    },
  });

  const rawPos = dialQuery.data?.currentDialPosition ?? 1;
  const dialPos = Math.min(3, Math.max(0, rawPos)) as DialPosition;
  const threeAxis = dialQuery.data?.threeAxis;
  const demoteOnAlert = dialQuery.data?.demoteOnAlert;
  const entries = dialQuery.data?.ledger ?? [];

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
          onChange={(nextPos) => {
            const action = nextPos > 1 ? 'escalate' : nextPos === 0 ? 'demote' : 'propose';
            const dialLevel =
              nextPos === 0
                ? 'read'
                : nextPos === 1
                  ? 'propose'
                  : nextPos === 2
                    ? 'execute_with_approval'
                    : 'autonomous';
            dialMutation.mutate({ action, dialLevel });
          }}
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
        {feedback && (
          <div
            className={`p-3 rounded-md border text-body-xs ${
              feedback.kind === 'error'
                ? 'bg-critical/10 border-critical/20 text-critical'
                : feedback.kind === 'warning'
                  ? 'bg-warning/10 border-warning/20 text-warning'
                  : 'bg-brand/10 border-brand/20 text-text'
            }`}
          >
            {feedback.message}
          </div>
        )}
      </div>

      <Panel
        variant="outlined"
        density="comfortable"
        title="Live Autonomy Dial Ledger (:9091)"
        subtitle="Deterministic Cedar two-pass gate + 3-axis empirical watchdog (0 LLMs)."
        actions={
          <Badge variant={dialQuery.data?.live ? 'success' : 'warning'} size="xs">
            {dialQuery.data?.live ? 'Zero LLMs · Live' : 'Action Offline'}
          </Badge>
        }
      >
        <div className="space-y-4">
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

          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="secondary"
              size="xs"
              disabled={dialMutation.isPending}
              onClick={() =>
                dialMutation.mutate({ action: 'escalate', dialLevel: 'execute_with_approval' })
              }
            >
              Simulate Escalation Check
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={dialMutation.isPending}
              onClick={() => dialMutation.mutate({ action: 'alert' })}
            >
              Trigger Safety Alert
            </Button>
          </div>

          <div className="border-t border-border pt-3 space-y-1.5">
            <p className="text-body-xs font-medium text-text">Recent Ledger Entries</p>
            {entries.length === 0 ? (
              <p className="text-body-xs text-text-muted">No dial evaluations recorded yet.</p>
            ) : (
              entries.slice(0, 5).map((entry) => (
                <div
                  key={entry.id}
                  className="flex items-center justify-between text-body-xs py-1 border-b border-border/40 last:border-b-0"
                >
                  <span className="font-mono text-text">
                    {entry.action} ({entry.decision.toUpperCase()})
                  </span>
                  <span className="text-text-muted">
                    {entry.axisCount}/3 · {new Date(entry.txTime).toLocaleTimeString()}
                  </span>
                </div>
              ))
            )}
          </div>
        </div>
      </Panel>
    </div>
  );
}

function IntegrationsSettings({
  settingsData,
  oauthNotice,
  onSavePatch,
}: {
  settingsData: SettingsApiResponse | undefined;
  oauthNotice?: { kind: 'success' | 'error'; text: string } | null;
  onSavePatch: (patch: Record<string, unknown>) => Promise<unknown>;
}) {
  const queryClient = useQueryClient();
  const [openConfig, setOpenConfig] = React.useState<string | null>(oauthNotice ? 'github' : null);
  const [ghRepoInput, setGhRepoInput] = React.useState('');
  const [ghBranchInput, setGhBranchInput] = React.useState('main');
  const [ghTokenInput, setGhTokenInput] = React.useState('');
  const [ghBusy, setGhBusy] = React.useState(false);
  const [ghOAuthBusy, setGhOAuthBusy] = React.useState(false);
  const [ghMsg, setGhMsg] = React.useState<{ kind: 'success' | 'error'; text: string } | null>(
    oauthNotice ?? null,
  );
  const [gscSiteInput, setGscSiteInput] = React.useState('');
  const [gscTokenInput, setGscTokenInput] = React.useState('');
  const [ga4PropInput, setGa4PropInput] = React.useState('');
  const [ga4TokenInput, setGa4TokenInput] = React.useState('');
  const [cmsProviderInput, setCmsProviderInput] = React.useState('wordpress');
  const [cmsBaseInput, setCmsBaseInput] = React.useState('');
  const [cmsSpaceInput, setCmsSpaceInput] = React.useState('');
  const [cmsTokenInput, setCmsTokenInput] = React.useState('');
  const [connBusy, setConnBusy] = React.useState<string | null>(null);
  const [connMsg, setConnMsg] = React.useState<Record<string, { kind: 'success' | 'error'; text: string }>>({});
  const [webhookInput, setWebhookInput] = React.useState('');
  const [webhookMsg, setWebhookMsg] = React.useState<{
    kind: 'success' | 'error';
    text: string;
  } | null>(null);
  const [testingWebhook, setTestingWebhook] = React.useState(false);
  const [pixelCopied, setPixelCopied] = React.useState(false);
  const [pixelBusy, setPixelBusy] = React.useState(false);
  const [testSurface, setTestSurface] = React.useState('CHATGPT');
  const [testLandingPath, setTestLandingPath] = React.useState('/');
  const [pixelMsg, setPixelMsg] = React.useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  React.useEffect(() => {
    if (oauthNotice) {
      setOpenConfig('github');
      setGhMsg(oauthNotice);
    }
  }, [oauthNotice]);

  const connectorsQuery = useQuery({
    queryKey: ['connectors'],
    queryFn: async () => {
      const res = await fetch('/api/connectors', { cache: 'no-store' });
      if (!res.ok) return null;
      return res.json() as Promise<{
        live?: boolean;
        connectors?: NonNullable<SettingsApiResponse['integrations']['connectors']>;
      }>;
    },
  });

  const connectorRows = connectorsQuery.data?.connectors ?? settingsData?.integrations?.connectors ?? [];
  const connectorByKey = React.useMemo(() => {
    const map: Record<string, (typeof connectorRows)[number]> = {};
    for (const row of connectorRows) {
      map[row.connector] = row;
    }
    return map;
  }, [connectorRows]);

  React.useEffect(() => {
    if (connectorByKey.gsc?.siteUrl && !gscSiteInput) setGscSiteInput(connectorByKey.gsc.siteUrl);
    if (connectorByKey.ga4?.propertyId && !ga4PropInput) setGa4PropInput(connectorByKey.ga4.propertyId);
    if (connectorByKey.cms?.provider) setCmsProviderInput(connectorByKey.cms.provider);
    if (connectorByKey.cms?.baseUrl && !cmsBaseInput) setCmsBaseInput(connectorByKey.cms.baseUrl);
    if (connectorByKey.cms?.spaceId && !cmsSpaceInput) setCmsSpaceInput(connectorByKey.cms.spaceId);
  }, [connectorByKey, gscSiteInput, ga4PropInput, cmsBaseInput, cmsSpaceInput]);

  const pixelQuery = useQuery({
    queryKey: ['pixel'],
    queryFn: async () => {
      const res = await fetch('/api/pixel', { cache: 'no-store' });
      if (!res.ok) return null;
      return res.json() as Promise<{
        live?: boolean;
        siteKey?: string;
        snippet?: string;
        collectEndpoint?: string;
        totalEvents?: number;
        totalAiReferrals?: number;
        highConfidenceCount?: number;
        mediumConfidenceCount?: number;
        unattributedCount?: number;
        verified?: boolean;
        bySurface?: Record<string, number>;
        candorNotice?: string;
      }>;
    },
  });

  const handlePixelAction = async (body: Record<string, unknown>, successText: string) => {
    setPixelMsg(null);
    setPixelBusy(true);
    try {
      const res = await fetch('/api/pixel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const json = (await res.json()) as { error?: string; live?: boolean };
      if (!res.ok) {
        setPixelMsg({ kind: 'error', text: json.error ?? 'Pixel request failed' });
      } else {
        setPixelMsg({ kind: 'success', text: successText });
        void queryClient.invalidateQueries({ queryKey: ['pixel'] });
        void queryClient.invalidateQueries({ queryKey: ['settings'] });
      }
    } catch (err) {
      setPixelMsg({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Pixel request failed',
      });
    } finally {
      setPixelBusy(false);
    }
  };

  React.useEffect(() => {
    if (settingsData?.integrations?.github?.githubRepo) {
      setGhRepoInput(settingsData.integrations.github.githubRepo);
    }
    if (settingsData?.integrations?.github?.baseBranch) {
      setGhBranchInput(settingsData.integrations.github.baseBranch);
    }
  }, [
    settingsData?.integrations?.github?.githubRepo,
    settingsData?.integrations?.github?.baseBranch,
  ]);

  React.useEffect(() => {
    if (settingsData?.settings?.slackWebhookUrl !== undefined) {
      setWebhookInput(settingsData.settings.slackWebhookUrl);
    }
  }, [settingsData?.settings?.slackWebhookUrl]);

  const integrations = settingsData?.integrations;
  const servicesList = Object.values(settingsData?.services ?? {});

  const handleConnectGitHub = async (e: React.FormEvent) => {
    e.preventDefault();
    setGhMsg(null);
    setGhBusy(true);
    try {
      const res = await fetch('/api/github', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          githubRepo: ghRepoInput.trim(),
          baseBranch: ghBranchInput.trim() || 'main',
          token: ghTokenInput.trim(),
        }),
      });
      const json = (await res.json()) as {
        connected?: boolean;
        githubRepo?: string;
        baseBranch?: string;
        error?: string;
      };
      if (!res.ok) {
        setGhMsg({
          kind: 'error',
          text: json.error ?? `Failed to connect repository (${res.status})`,
        });
      } else {
        setGhTokenInput('');
        setGhMsg({
          kind: 'success',
          text: `Verified write access to ${json.githubRepo} (${json.baseBranch}) — new Action PRs will now open directly on GitHub.`,
        });
        void queryClient.invalidateQueries({ queryKey: ['settings'] });
        void queryClient.invalidateQueries({ queryKey: ['interventions'] });
        void queryClient.invalidateQueries({ queryKey: ['github-config'] });
      }
    } catch (err) {
      setGhMsg({
        kind: 'error',
        text: err instanceof Error ? err.message : 'GitHub verification request failed',
      });
    } finally {
      setGhBusy(false);
    }
  };

  const handleStartGitHubOAuth = async () => {
    setGhMsg(null);
    setGhOAuthBusy(true);
    try {
      const res = await fetch('/api/oauth/github/start', { cache: 'no-store' });
      const json = (await res.json()) as {
        configured?: boolean;
        authorizeUrl?: string;
        setupHint?: string;
        error?: string;
      };
      if (!res.ok) {
        setGhMsg({ kind: 'error', text: json.error ?? `Failed to start GitHub OAuth (${res.status})` });
        return;
      }
      if (json.configured && json.authorizeUrl && json.authorizeUrl.startsWith('https://github.com/')) {
        window.location.href = '/api/oauth/github/start?mode=redirect';
        return;
      }
      setGhMsg({
        kind: 'error',
        text:
          json.setupHint ??
          'GitHub App / OAuth env vars are not configured yet; connect using your PAT below.',
      });
    } catch (err) {
      setGhMsg({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Unable to reach ActionService (:9091)',
      });
    } finally {
      setGhOAuthBusy(false);
    }
  };

  const handleSaveConnector = async (slug: 'gsc' | 'ga4' | 'cms', payload: Record<string, unknown>) => {
    setConnBusy(slug);
    setConnMsg((prev) => {
      const next = { ...prev };
      delete next[slug];
      return next;
    });
    try {
      const res = await fetch(`/api/connectors/${slug}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = (await res.json()) as { error?: string; connector?: { lastSyncStatus?: string } };
      if (!res.ok) {
        setConnMsg((prev) => ({ ...prev, [slug]: { kind: 'error', text: json.error ?? `Failed (${res.status})` } }));
      } else {
        setConnMsg((prev) => ({
          ...prev,
          [slug]: { kind: 'success', text: `Verified & synced ${slug.toUpperCase()} connector.` },
        }));
        if (slug === 'gsc') setGscTokenInput('');
        if (slug === 'ga4') setGa4TokenInput('');
        if (slug === 'cms') setCmsTokenInput('');
        void queryClient.invalidateQueries({ queryKey: ['connectors'] });
        void queryClient.invalidateQueries({ queryKey: ['settings'] });
      }
    } catch (err) {
      setConnMsg((prev) => ({
        ...prev,
        [slug]: { kind: 'error', text: err instanceof Error ? err.message : 'Connector request failed' },
      }));
    } finally {
      setConnBusy(null);
    }
  };

  const handleSyncConnector = async (slug: 'gsc' | 'ga4' | 'cms') => {
    setConnBusy(slug);
    try {
      const res = await fetch(`/api/connectors/${slug}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'sync' }),
      });
      const json = (await res.json()) as { error?: string };
      if (!res.ok) {
        setConnMsg((prev) => ({ ...prev, [slug]: { kind: 'error', text: json.error ?? 'Sync failed' } }));
      } else {
        setConnMsg((prev) => ({ ...prev, [slug]: { kind: 'success', text: `Live ${slug.toUpperCase()} sync complete.` } }));
        void queryClient.invalidateQueries({ queryKey: ['connectors'] });
        void queryClient.invalidateQueries({ queryKey: ['settings'] });
      }
    } catch (err) {
      setConnMsg((prev) => ({
        ...prev,
        [slug]: { kind: 'error', text: err instanceof Error ? err.message : 'Sync failed' },
      }));
    } finally {
      setConnBusy(null);
    }
  };

  const handleDisconnectConnector = async (slug: 'gsc' | 'ga4' | 'cms') => {
    setConnBusy(slug);
    try {
      const res = await fetch(`/api/connectors/${slug}`, { method: 'DELETE' });
      const json = (await res.json()) as { error?: string };
      if (!res.ok) {
        setConnMsg((prev) => ({ ...prev, [slug]: { kind: 'error', text: json.error ?? 'Disconnect failed' } }));
      } else {
        setConnMsg((prev) => ({ ...prev, [slug]: { kind: 'success', text: `Disconnected ${slug.toUpperCase()}.` } }));
        void queryClient.invalidateQueries({ queryKey: ['connectors'] });
        void queryClient.invalidateQueries({ queryKey: ['settings'] });
      }
    } finally {
      setConnBusy(null);
    }
  };

  const handleDisconnectGitHub = async () => {
    setGhMsg(null);
    setGhBusy(true);
    try {
      const res = await fetch('/api/github', { method: 'DELETE' });
      const json = (await res.json()) as { error?: string };
      if (!res.ok) {
        setGhMsg({ kind: 'error', text: json.error ?? 'Failed to disconnect repository' });
      } else {
        setGhMsg({
          kind: 'success',
          text: 'Disconnected repository — ActionService returned to Local-Staged PR mode.',
        });
        void queryClient.invalidateQueries({ queryKey: ['settings'] });
        void queryClient.invalidateQueries({ queryKey: ['interventions'] });
        void queryClient.invalidateQueries({ queryKey: ['github-config'] });
      }
    } finally {
      setGhBusy(false);
    }
  };

  const handleSaveWebhook = async (e: React.FormEvent) => {
    e.preventDefault();
    setWebhookMsg(null);
    try {
      await onSavePatch({ slackWebhookUrl: webhookInput.trim() });
      setWebhookMsg({
        kind: 'success',
        text: webhookInput.trim()
          ? 'Saved Slack webhook URL (HTTPS verified).'
          : 'Cleared Slack webhook URL.',
      });
    } catch (err) {
      setWebhookMsg({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Failed to save webhook URL',
      });
    }
  };

  const handleTestWebhook = async () => {
    setWebhookMsg(null);
    setTestingWebhook(true);
    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'test_webhook',
          webhookUrl: webhookInput.trim(),
        }),
      });
      const json = (await res.json()) as { ok?: boolean; message?: string; error?: string };
      if (!res.ok || json.ok === false) {
        setWebhookMsg({
          kind: 'error',
          text: json.error ?? json.message ?? 'Webhook test failed',
        });
      } else {
        setWebhookMsg({
          kind: 'success',
          text: json.message ?? 'Test alert delivered.',
        });
      }
    } catch (err) {
      setWebhookMsg({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Webhook test failed',
      });
    } finally {
      setTestingWebhook(false);
    }
  };

  const integrationCards = [
    {
      key: 'github',
      name: 'GitHub App PR Connector',
      icon: Github,
      connected: Boolean(integrations?.github.connected),
      statusLabel: integrations?.github.statusLabel ?? 'Checking Action (:9091)...',
      description:
        'Opens signed PRs with Allow-list + DiffReviewer gates (human merges, never auto-merged).',
    },
    {
      key: 'gateway',
      name: 'LLM Gateway & Providers',
      icon: Zap,
      connected: Boolean(integrations?.gateway.connected),
      statusLabel: integrations?.gateway.statusLabel ?? 'Checking Gateway (:8080)...',
      description: integrations?.gateway.routing?.activeProviders?.length
        ? `Active providers: ${integrations.gateway.routing.activeProviders.join(', ')}${integrations.gateway.routing.crossFamilyCritiqueReady ? ' · Cross-Family Critique Ready' : ''}`
        : 'Routes Extract, Adjudicate, Draft, and Cross-Family Critique seams.',
    },
    {
      key: 'temporal',
      name: 'Temporal Workflow Spine',
      icon: RefreshCw,
      connected: Boolean(integrations?.temporal.connected),
      statusLabel: integrations?.temporal.statusLabel ?? 'Checking Control Plane (:8081)...',
      description: 'Durable AtlasCycle orchestration (Perception → Decision → Action → Measurement).',
    },
    {
      key: 'cloudflare',
      name: 'Cloudflare AI-Referral Pixel',
      icon: Cloud,
      connected: Boolean(integrations?.cloudflarePixel.connected),
      statusLabel: integrations?.cloudflarePixel.statusLabel ?? 'Not Deployed (Pending)',
      description: 'First-party edge worker script for ChatGPT/Perplexity/Gemini referral attribution.',
    },
    {
      key: 'slack',
      name: 'Slack Degradation Alerts',
      icon: MessageSquare,
      connected: Boolean(integrations?.slack.connected),
      statusLabel: integrations?.slack.statusLabel ?? 'Not Connected',
      description: 'Deliver alerts when Δ CI crosses zero or EWMA/CUSUM detects foreign change.',
    },
  ];

  return (
    <div className="space-y-6">
      <Panel variant="outlined" density="comfortable">
        <PanelSection
          title="Live Integration Status"
          description="Real runtime connectivity — no placeholder or hardcoded Connected badges."
        >
          <div className="space-y-3">
            {integrationCards.map((item) => {
              const isOpen = openConfig === item.key;
              return (
                <div
                  key={item.key}
                  className="p-4 bg-surface-muted/50 rounded-lg border border-border/50 space-y-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="h-10 w-10 rounded-lg bg-brand/10 flex items-center justify-center text-brand shrink-0">
                        <item.icon className="h-5 w-5" />
                      </div>
                      <div className="min-w-0">
                        <p className="font-medium text-text">{item.name}</p>
                        <p className="text-body-xs text-text-muted">{item.description}</p>
                      </div>
                    </div>
                    <div className="flex items-center gap-2.5">
                      <Badge variant={item.connected ? 'success' : 'warning'} size="sm">
                        {item.statusLabel}
                      </Badge>
                      {(item.key === 'github' || item.key === 'slack' || item.key === 'cloudflare') && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => setOpenConfig(isOpen ? null : item.key)}
                        >
                          {isOpen ? 'Close' : item.connected ? 'Configure' : 'Setup'}
                        </Button>
                      )}
                    </div>
                  </div>

                  {isOpen && item.key === 'github' && (
                    <div className="pt-3 border-t border-border/50 text-body-xs space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="font-medium text-text">
                          Connect Target GitHub Repository (ActionService :9091)
                        </p>
                        {integrations?.github.githubRepo && (
                          <span className="text-text-muted font-mono">
                            Target: {integrations.github.githubRepo} ({integrations.github.baseBranch ?? 'main'}) · Auth: {integrations.github.authMode ?? 'pat'} · Token: {integrations.github.tokenMasked ?? 'set'}
                          </span>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-2 p-2.5 rounded bg-surface border border-border/60">
                        <div>
                          <p className="font-medium text-text">1-Click GitHub App / OAuth Connector</p>
                          <p className="text-text-muted">
                            {integrations?.github.appInstallConfigured
                              ? `Install GitHub App (${integrations.github.appSlug}) directly on your organization repository.`
                              : integrations?.github.oauthConfigured
                                ? 'Authorize Engenox via GitHub OAuth and auto-discover writable repositories.'
                                : 'Uses GITHUB_APP_SLUG/ID/KEY or GITHUB_OAUTH_CLIENT_ID/SECRET when set — or enter a PAT below.'}
                          </p>
                        </div>
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          disabled={ghOAuthBusy || ghBusy}
                          onClick={() => void handleStartGitHubOAuth()}
                        >
                          <Github className="h-3.5 w-3.5 mr-1.5" />
                          {ghOAuthBusy ? 'Starting OAuth...' : 'Connect with GitHub (1-Click)'}
                        </Button>
                      </div>
                      <p className="text-text-muted">
                        Or connect manually with <code>owner/repo</code> and a GitHub Personal Access Token
                        (with <strong>Contents: Read &amp; Write</strong> and{' '}
                        <strong>Pull requests: Read &amp; Write</strong>). Action verifies branch access
                        immediately and opens real Pull Requests on your repo instead of staging locally.
                      </p>
                      <form onSubmit={(e) => void handleConnectGitHub(e)} className="space-y-3">
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                          <Input
                            label="Repository (owner/repo) *"
                            value={ghRepoInput}
                            onChange={(e) => setGhRepoInput(e.target.value)}
                            placeholder="your-org/your-website"
                            required
                          />
                          <Input
                            label="Base Branch"
                            value={ghBranchInput}
                            onChange={(e) => setGhBranchInput(e.target.value)}
                            placeholder="main"
                          />
                          <Input
                            label="GitHub Access Token (PAT)"
                            type="password"
                            value={ghTokenInput}
                            onChange={(e) => setGhTokenInput(e.target.value)}
                            placeholder="github_pat_... or ghp_..."
                            helperText="Verified & held only in Action (:9091); never echoed"
                          />
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <Button type="submit" variant="primary" size="sm" disabled={ghBusy}>
                            {ghBusy ? 'Verifying Repo Access...' : 'Connect & Verify Repo'}
                          </Button>
                          {integrations?.github.githubRepo && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              disabled={ghBusy}
                              onClick={() => void handleDisconnectGitHub()}
                            >
                              Disconnect
                            </Button>
                          )}
                        </div>
                      </form>
                      {ghMsg && (
                        <p className={ghMsg.kind === 'success' ? 'text-success' : 'text-critical'}>
                          {ghMsg.text}
                        </p>
                      )}
                    </div>
                  )}

                  {isOpen && item.key === 'cloudflare' && (
                    <div className="pt-3 border-t border-border/50 text-body-xs text-text-muted space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="font-medium text-text">AI-Referral Pixel (F8 — Zero PII, Zero Cookies)</p>
                        <div className="flex items-center gap-2">
                          <Badge variant={pixelQuery.data?.verified ? 'success' : 'outline'} size="xs">
                            {pixelQuery.data?.verified
                              ? `${pixelQuery.data.totalAiReferrals ?? 0} AI referrals captured`
                              : 'Awaiting first AI referral beacon'}
                          </Badge>
                          {pixelQuery.data?.siteKey && (
                            <span className="font-mono text-[11px] text-text-muted">
                              Key: {pixelQuery.data.siteKey}
                            </span>
                          )}
                        </div>
                      </div>

                      {pixelQuery.data?.live && pixelQuery.data.snippet ? (
                        <>
                          <div className="space-y-1.5">
                            <p className="text-text-muted">
                              Paste this single tag inside your site{' '}
                              <code className="font-mono text-text">&lt;head&gt;</code> (works locally via{' '}
                              <code className="font-mono text-text">/api/pixel/script</code> or edge-deployed via Cloudflare Workers):
                            </p>
                            <div className="flex flex-col sm:flex-row gap-2 items-stretch sm:items-center">
                              <pre className="flex-1 p-2.5 rounded bg-surface border border-border font-mono text-[11px] text-text overflow-x-auto">
                                {pixelQuery.data.snippet}
                              </pre>
                              <div className="flex items-center gap-2 shrink-0">
                                <Button
                                  type="button"
                                  variant="primary"
                                  size="sm"
                                  onClick={() => {
                                    void navigator.clipboard?.writeText(pixelQuery.data?.snippet ?? '');
                                    setPixelCopied(true);
                                    setTimeout(() => setPixelCopied(false), 2000);
                                  }}
                                >
                                  {pixelCopied ? 'Copied!' : 'Copy Snippet'}
                                </Button>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  disabled={pixelBusy}
                                  onClick={() =>
                                    void handlePixelAction(
                                      { action: 'rotate_key' },
                                      'Rotated pixel site key (previous key invalidated immediately).',
                                    )
                                  }
                                >
                                  Rotate Key
                                </Button>
                              </div>
                            </div>
                          </div>

                          <div className="p-3 rounded-md border border-border bg-surface/60 space-y-2">
                            <p className="font-medium text-text">Verify End-to-End Ingestion (Send Test Beacon)</p>
                            <div className="flex flex-wrap items-center gap-2">
                              <select
                                aria-label="Test AI referral surface"
                                value={testSurface}
                                onChange={(e) => setTestSurface(e.target.value)}
                                className="h-8 rounded border border-border bg-surface px-2 text-body-xs text-text"
                              >
                                <option value="CHATGPT">ChatGPT (chatgpt.com)</option>
                                <option value="PERPLEXITY">Perplexity (perplexity.ai)</option>
                                <option value="GEMINI">Gemini (gemini.google.com)</option>
                                <option value="CLAUDE">Claude (claude.ai)</option>
                                <option value="GROK">Grok (grok.com)</option>
                              </select>
                              <Input
                                value={testLandingPath}
                                onChange={(e) => setTestLandingPath(e.target.value)}
                                placeholder="/"
                                className="w-40"
                              />
                              <Button
                                type="button"
                                variant="secondary"
                                size="sm"
                                disabled={pixelBusy}
                                onClick={() =>
                                  void handlePixelAction(
                                    {
                                      action: 'send_test_beacon',
                                      surface: testSurface,
                                      landingPath: testLandingPath,
                                    },
                                    `Recorded ${testSurface} AI-referral beacon on ${testLandingPath || '/'}.`,
                                  )
                                }
                              >
                                {pixelBusy ? 'Sending...' : 'Send Test Beacon'}
                              </Button>
                            </div>
                            <div className="flex flex-wrap gap-3 text-[11px] font-mono pt-1">
                              <span>AI referrals: {pixelQuery.data.totalAiReferrals ?? 0}</span>
                              <span>Direct referrer (HIGH): {pixelQuery.data.highConfidenceCount ?? 0}</span>
                              <span>UTM fallback (MED): {pixelQuery.data.mediumConfidenceCount ?? 0}</span>
                              <span>Stripped/unattributed: {pixelQuery.data.unattributedCount ?? 0}</span>
                            </div>
                          </div>

                          {pixelMsg && (
                            <p className={pixelMsg.kind === 'success' ? 'text-success' : 'text-critical'}>
                              {pixelMsg.text}
                            </p>
                          )}

                          {pixelQuery.data.candorNotice && (
                            <p className="text-[11px] text-text-muted italic">{pixelQuery.data.candorNotice}</p>
                          )}
                        </>
                      ) : (
                        <p>
                          Start <code className="font-mono text-text">services/perception (:9090)</code> to
                          generate your tenant site key and install snippet. Optionally set{' '}
                          <code className="font-mono text-text">CLOUDFLARE_PIXEL_URL</code> when using the edge Worker in{' '}
                          <code className="font-mono text-text">infra/workers/referral-pixel/worker.js</code>.
                        </p>
                      )}
                    </div>
                  )}

                  {isOpen && item.key === 'slack' && (
                    <form
                      onSubmit={(e) => void handleSaveWebhook(e)}
                      className="pt-3 border-t border-border/50 space-y-3"
                    >
                      <div className="flex flex-col sm:flex-row gap-2">
                        <Input
                          type="url"
                          value={webhookInput}
                          onChange={(e) => setWebhookInput(e.target.value)}
                          placeholder="https://hooks.slack.com/services/T000/B000/XXXX"
                          helperText="HTTPS Slack incoming webhook URL (private/localhost URLs blocked by SSRF guard)"
                          className="flex-1"
                        />
                        <div className="flex items-start gap-2 pt-0.5">
                          <Button type="submit" variant="primary" size="sm">
                            Save Webhook
                          </Button>
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            disabled={testingWebhook || !webhookInput.trim()}
                            onClick={() => void handleTestWebhook()}
                          >
                            <Send className="h-3.5 w-3.5 mr-1.5" />
                            {testingWebhook ? 'Sending...' : 'Send Test Alert'}
                          </Button>
                        </div>
                      </div>
                      {webhookMsg && (
                        <p
                          className={`text-body-xs ${
                            webhookMsg.kind === 'success' ? 'text-success' : 'text-critical'
                          }`}
                        >
                          {webhookMsg.text}
                        </p>
                      )}
                    </form>
                  )}
                </div>
              );
            })}
          </div>
        </PanelSection>
      </Panel>

      <Panel variant="outlined" density="comfortable">
        <PanelSection
          title="MVP Perception Data Connectors (GSC · GA4 · CMS)"
          description="Live Google Search Console, Google Analytics 4, and CMS inventory feeds backed by Perception (:9090)."
        >
          <div className="space-y-3">
            {[
              {
                slug: 'gsc' as const,
                title: 'Google Search Console (GSC)',
                desc: 'Live clicks, impressions, CTR, and average query rank via Search Analytics API v3.',
              },
              {
                slug: 'ga4' as const,
                title: 'Google Analytics 4 (GA4)',
                desc: 'Live sessions, conversions, revenue, and AI-source sessions via Analytics Data API v1beta.',
              },
              {
                slug: 'cms' as const,
                title: 'CMS Content Inventory',
                desc: 'Live published pages from WordPress REST, Contentful, Sanity, or XML Sitemap/JSON.',
              },
            ].map((meta) => {
              const row = connectorByKey[meta.slug];
              const isConfigured = Boolean(row?.configured);
              const isConnected = row?.status === 'connected';
              const isOpen = openConfig === `conn:${meta.slug}`;
              const msg = connMsg[meta.slug];
              const summary = row?.lastSummary as Record<string, unknown> | undefined;

              return (
                <div
                  key={meta.slug}
                  className="p-4 bg-surface-muted/50 rounded-lg border border-border/50 space-y-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <p className="font-medium text-text">{meta.title}</p>
                      <p className="text-body-xs text-text-muted">{meta.desc}</p>
                      {isConnected && summary && (
                        <p className="text-[11px] font-mono text-text-muted mt-1">
                          {meta.slug === 'gsc' &&
                            `Clicks: ${Number(summary.clicks ?? 0).toLocaleString()} · Impressions: ${Number(summary.impressions ?? 0).toLocaleString()} · Avg Pos: ${Number(summary.avg_position ?? 0).toFixed(1)}`}
                          {meta.slug === 'ga4' &&
                            `Sessions: ${Number(summary.sessions ?? 0).toLocaleString()} · AI Referrals: ${Number(summary.ai_referral_sessions ?? 0).toLocaleString()} · Conversions: ${Number(summary.conversions ?? 0).toLocaleString()}`}
                          {meta.slug === 'cms' &&
                            `Provider: ${String(summary.provider ?? 'generic')} · Pages Indexed: ${Number(summary.pages_published ?? 0).toLocaleString()}`}
                        </p>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      <Badge
                        variant={isConnected ? 'success' : row?.status === 'error' ? 'critical' : 'warning'}
                        size="sm"
                      >
                        {isConnected
                          ? 'Connected'
                          : isConfigured
                            ? row?.status === 'error'
                              ? 'Sync Error'
                              : 'Configured'
                            : 'Not Configured'}
                      </Badge>
                      {isConfigured && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={connBusy === meta.slug}
                          onClick={() => void handleSyncConnector(meta.slug)}
                        >
                          {connBusy === meta.slug ? 'Syncing...' : 'Sync Now'}
                        </Button>
                      )}
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => setOpenConfig(isOpen ? null : `conn:${meta.slug}`)}
                      >
                        {isOpen ? 'Close' : isConfigured ? 'Configure' : 'Setup'}
                      </Button>
                    </div>
                  </div>

                  {isOpen && meta.slug === 'gsc' && (
                    <div className="pt-3 border-t border-border/50 text-body-xs space-y-3">
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <Input
                          label="Verified Site URL *"
                          value={gscSiteInput}
                          onChange={(e) => setGscSiteInput(e.target.value)}
                          placeholder="https://web.giva.co or sc-domain:giva.co"
                        />
                        <Input
                          label="GSC OAuth Access Token *"
                          type="password"
                          value={gscTokenInput}
                          onChange={(e) => setGscTokenInput(e.target.value)}
                          placeholder="ya29...."
                          helperText="Held only in Perception runtime memory"
                        />
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          type="button"
                          variant="primary"
                          size="sm"
                          disabled={connBusy === 'gsc' || !gscSiteInput.trim()}
                          onClick={() =>
                            void handleSaveConnector('gsc', {
                              siteUrl: gscSiteInput.trim(),
                              accessToken: gscTokenInput.trim(),
                            })
                          }
                        >
                          {connBusy === 'gsc' ? 'Verifying GSC...' : 'Test & Connect GSC'}
                        </Button>
                        {isConfigured && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={connBusy === 'gsc'}
                            onClick={() => void handleDisconnectConnector('gsc')}
                          >
                            Disconnect
                          </Button>
                        )}
                      </div>
                    </div>
                  )}

                  {isOpen && meta.slug === 'ga4' && (
                    <div className="pt-3 border-t border-border/50 text-body-xs space-y-3">
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <Input
                          label="GA4 Property ID *"
                          value={ga4PropInput}
                          onChange={(e) => setGa4PropInput(e.target.value)}
                          placeholder="123456789"
                        />
                        <Input
                          label="GA4 OAuth Access Token *"
                          type="password"
                          value={ga4TokenInput}
                          onChange={(e) => setGa4TokenInput(e.target.value)}
                          placeholder="ya29...."
                          helperText="Requires analytics.readonly scope"
                        />
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          type="button"
                          variant="primary"
                          size="sm"
                          disabled={connBusy === 'ga4' || !ga4PropInput.trim()}
                          onClick={() =>
                            void handleSaveConnector('ga4', {
                              propertyId: ga4PropInput.trim(),
                              accessToken: ga4TokenInput.trim(),
                            })
                          }
                        >
                          {connBusy === 'ga4' ? 'Verifying GA4...' : 'Test & Connect GA4'}
                        </Button>
                        {isConfigured && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={connBusy === 'ga4'}
                            onClick={() => void handleDisconnectConnector('ga4')}
                          >
                            Disconnect
                          </Button>
                        )}
                      </div>
                    </div>
                  )}

                  {isOpen && meta.slug === 'cms' && (
                    <div className="pt-3 border-t border-border/50 text-body-xs space-y-3">
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                        <div>
                          <label htmlFor="cms-provider-select" className="block text-body-xs font-medium text-text mb-1">Provider</label>
                          <select
                            id="cms-provider-select"
                            value={cmsProviderInput}
                            onChange={(e) => setCmsProviderInput(e.target.value)}
                            className="w-full h-9 rounded-md border border-border bg-surface px-2.5 text-body-sm text-text"
                          >
                            <option value="wordpress">WordPress REST</option>
                            <option value="contentful">Contentful</option>
                            <option value="sanity">Sanity GROQ</option>
                            <option value="generic">XML Sitemap / JSON</option>
                          </select>
                        </div>
                        <Input
                          label={cmsProviderInput === 'contentful' ? 'Space ID *' : 'Endpoint / Site URL *'}
                          value={cmsProviderInput === 'contentful' ? cmsSpaceInput : cmsBaseInput}
                          onChange={(e) =>
                            cmsProviderInput === 'contentful'
                              ? setCmsSpaceInput(e.target.value)
                              : setCmsBaseInput(e.target.value)
                          }
                          placeholder={
                            cmsProviderInput === 'contentful'
                              ? 'space_id_here'
                              : 'https://example.com'
                          }
                        />
                        <Input
                          label="Access Token (Optional for public)"
                          type="password"
                          value={cmsTokenInput}
                          onChange={(e) => setCmsTokenInput(e.target.value)}
                          placeholder="Bearer token"
                        />
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          type="button"
                          variant="primary"
                          size="sm"
                          disabled={connBusy === 'cms'}
                          onClick={() =>
                            void handleSaveConnector('cms', {
                              provider: cmsProviderInput,
                              baseUrl: cmsBaseInput.trim(),
                              spaceId: cmsSpaceInput.trim(),
                              accessToken: cmsTokenInput.trim(),
                            })
                          }
                        >
                          {connBusy === 'cms' ? 'Verifying CMS...' : 'Test & Connect CMS'}
                        </Button>
                        {isConfigured && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={connBusy === 'cms'}
                            onClick={() => void handleDisconnectConnector('cms')}
                          >
                            Disconnect
                          </Button>
                        )}
                      </div>
                    </div>
                  )}

                  {msg && (
                    <p className={`text-body-xs ${msg.kind === 'success' ? 'text-success' : 'text-critical'}`}>
                      {msg.text}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        </PanelSection>
      </Panel>

      <Panel variant="outlined" density="comfortable">
        <PanelSection
          title="6-Service Closed-Loop Runtime Health"
          description={
            settingsData?.checkedAt
              ? `Last probed ${new Date(settingsData.checkedAt).toLocaleTimeString()}`
              : 'Probing backend services...'
          }
        >
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {servicesList.map((svc) => (
              <div
                key={svc.key}
                className="p-3 rounded-lg border border-border/50 bg-surface-muted/40 flex items-center justify-between gap-2"
              >
                <div className="min-w-0">
                  <p className="text-body-xs font-semibold text-text truncate">{svc.name}</p>
                  <p className="text-[11px] font-mono text-text-muted truncate">{svc.url}</p>
                </div>
                <Badge variant={svc.healthy ? 'success' : 'critical'} size="xs">
                  {svc.healthy ? 'Online' : svc.error || 'Offline'}
                </Badge>
              </div>
            ))}
          </div>
        </PanelSection>
      </Panel>
    </div>
  );
}

function NotificationsSettings({
  settingsData,
  isSaving,
  onSavePatch,
}: {
  settingsData: SettingsApiResponse | undefined;
  isSaving: boolean;
  onSavePatch: (patch: Record<string, unknown>) => Promise<unknown>;
}) {
  const [prefs, setPrefs] = React.useState<NotificationPrefs>({
    dialDemotion: true,
    conflictDetected: true,
    proposalReady: true,
    interventionComplete: true,
    measurementFinished: true,
    panelEvalReady: false,
    weeklyDigest: true,
  });
  const [savedBanner, setSavedBanner] = React.useState('');

  React.useEffect(() => {
    if (settingsData?.settings?.notifications) {
      setPrefs(settingsData.settings.notifications);
    }
  }, [settingsData]);

  const items: Array<{ key: keyof NotificationPrefs; label: string; desc: string }> = [
    {
      key: 'dialDemotion',
      label: 'Autonomy dial demotion',
      desc: 'Alert when dial is auto-demoted on 3-axis watchdog or regret failure',
    },
    {
      key: 'conflictDetected',
      label: 'Perception conflict detected',
      desc: 'New conflicts between AI surfaces and Brand Card truth',
    },
    {
      key: 'proposalReady',
      label: 'Proposal ready for review',
      desc: 'New Critic-approved intervention PRs awaiting human merge',
    },
    {
      key: 'interventionComplete',
      label: 'Intervention execution complete',
      desc: 'Merged/rejected/rolled-back status updates from ActionService',
    },
    {
      key: 'measurementFinished',
      label: 'Measurement cycle finished',
      desc: 'New Ed25519-signed CIO corpus row or EWMA/CUSUM quarantine',
    },
    {
      key: 'panelEvalReady',
      label: 'Consent panel evaluation ready',
      desc: 'Human evaluation tasks awaiting panelist response',
    },
    {
      key: 'weeklyDigest',
      label: 'Weekly Candor digest',
      desc: 'Summary of perception changes, CIs, and intervention outcomes',
    },
  ];

  const handleToggle = async (key: keyof NotificationPrefs, nextVal: boolean) => {
    const nextPrefs = { ...prefs, [key]: nextVal };
    setPrefs(nextPrefs);
    await onSavePatch({ notifications: nextPrefs });
    setSavedBanner(`Updated preference at ${new Date().toLocaleTimeString()}.`);
  };

  return (
    <Panel variant="outlined" density="comfortable">
      <PanelSection
        title="Notification Preferences"
        description={`Real-time alert toggles synced per tenant. Delivery channel: ${settingsData?.integrations.slack.statusLabel ?? 'In-app feed only'}.`}
      >
        {savedBanner && (
          <div className="mb-3 rounded-md border border-success/30 bg-success/10 px-3 py-2 text-body-xs text-success">
            {savedBanner}
          </div>
        )}
        <div className="space-y-3">
          {items.map((item) => (
            <div
              key={item.key}
              className="flex items-center justify-between gap-4 p-4 bg-surface-muted/50 rounded-lg border border-border/50"
            >
              <div>
                <p className="font-medium text-text">{item.label}</p>
                <p className="text-body-xs text-text-muted">{item.desc}</p>
              </div>
              <Switch
                checked={prefs[item.key]}
                disabled={isSaving}
                onCheckedChange={(checked) => void handleToggle(item.key, checked)}
                aria-label={item.label}
              />
            </div>
          ))}
        </div>
      </PanelSection>
    </Panel>
  );
}

function BillingSettings({ settingsData }: { settingsData: SettingsApiResponse | undefined }) {
  const stripeConnected = Boolean(settingsData?.integrations.stripe.connected);
  const usage = settingsData?.usage ?? {
    probesExecuted: 0,
    interventionsCount: 0,
    measurementOutcomesCount: 0,
    corpusRowsCount: 0,
  };

  return (
    <>
      <Panel variant="outlined" density="comfortable">
        <PanelSection
          title="MVP Tier Specification & Billing Status"
          description="26_MVP_SCOPE.md target: Starter tier ($129/month, 1 brand, 3 competitors)"
        >
          <div className="flex flex-wrap items-center justify-between gap-3 p-4 bg-surface-muted/50 rounded-lg border border-border/50">
            <div>
              <p className="font-semibold text-text">Starter Plan (Local Dev Workspace)</p>
              <p className="text-body-xs text-text-muted">
                $129/month target · Stripe Checkout is not wired in local dev mode
              </p>
            </div>
            <Badge variant={stripeConnected ? 'success' : 'warning'} size="sm">
              {settingsData?.integrations.stripe.statusLabel ?? 'Local Dev Mode (Not Connected)'}
            </Badge>
          </div>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mt-4 text-center">
            <div className="p-4 bg-surface-muted/50 rounded-lg">
              <p className="text-heading-sm font-bold text-brand">$129</p>
              <p className="text-body-xs text-text-muted">Target Starter/mo</p>
            </div>
            <div className="p-4 bg-surface-muted/50 rounded-lg">
              <p className="text-heading-sm font-bold text-text">5</p>
              <p className="text-body-xs text-text-muted">AI Surfaces</p>
            </div>
            <div className="p-4 bg-surface-muted/50 rounded-lg">
              <p className="text-heading-sm font-bold text-text">3</p>
              <p className="text-body-xs text-text-muted">Tracked Competitors</p>
            </div>
            <div className="p-4 bg-surface-muted/50 rounded-lg">
              <p className="text-heading-sm font-bold text-text">Co-Pilot</p>
              <p className="text-body-xs text-text-muted">Default Dial</p>
            </div>
          </div>
        </PanelSection>
      </Panel>

      <Panel variant="outlined" density="comfortable">
        <PanelSection
          title="Live Runtime Telemetry This Session"
          description="Exact live counts queried from Perception (:9090), Action (:9091), and Measurement (:8083)"
        >
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            <UsageMetric label="Recorded Probes" used={usage.probesExecuted} limit={10000} />
            <UsageMetric label="Staged Interventions" used={usage.interventionsCount} limit={null} />
            <UsageMetric
              label="Measurement Outcomes"
              used={usage.measurementOutcomesCount}
              limit={null}
            />
            <UsageMetric
              label="Ed25519 CIO Corpus Rows"
              used={usage.corpusRowsCount}
              limit={null}
            />
          </div>
        </PanelSection>
      </Panel>
    </>
  );
}

function TeamSettings({
  settingsData,
  sessionUser,
  isSaving,
  onSavePatch,
}: {
  settingsData: SettingsApiResponse | undefined;
  sessionUser: SessionApiResponse['user'];
  isSaving: boolean;
  onSavePatch: (patch: Record<string, unknown>) => Promise<unknown>;
}) {
  const [showInvite, setShowInvite] = React.useState(false);
  const [mName, setMName] = React.useState('');
  const [mEmail, setMEmail] = React.useState('');
  const [mRole, setMRole] = React.useState<'Admin' | 'Member' | 'Viewer'>('Member');

  const invites = settingsData?.settings?.teamInvites ?? [];
  const ownerEmail = sessionUser?.email || settingsData?.email || 'Not signed in';
  const ownerName = sessionUser?.name || ownerEmail.split('@')[0] || 'Workspace Owner';

  const handleInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!mName.trim() || !mEmail.trim()) return;
    await onSavePatch({
      teamInvites: [
        ...invites,
        {
          id: `inv-${Date.now()}`,
          name: mName.trim(),
          email: mEmail.trim(),
          role: mRole,
          status: 'pending',
        },
      ],
    });
    setMName('');
    setMEmail('');
    setShowInvite(false);
  };

  return (
    <Panel
      variant="outlined"
      density="comfortable"
      actions={
        <Button
          type="button"
          variant="primary"
          size="sm"
          onClick={() => setShowInvite((v) => !v)}
        >
          <Plus className="h-4 w-4 mr-1.5" />
          Invite Member
        </Button>
      }
    >
      <PanelSection
        title="Workspace Members"
        description={`Authenticated tenant ${sessionUser?.organizationId ?? settingsData?.tenantId ?? '—'} · Auth mode: ${settingsData?.integrations.workos.statusLabel ?? 'Local Dev Session'}`}
      >
        {showInvite && (
          <form
            onSubmit={(e) => void handleInvite(e)}
            className="grid grid-cols-1 sm:grid-cols-4 gap-3 p-3 mb-4 rounded-lg border border-border bg-surface-muted/40"
          >
            <Input
              value={mName}
              onChange={(e) => setMName(e.target.value)}
              placeholder="Member name *"
              required
            />
            <Input
              type="email"
              value={mEmail}
              onChange={(e) => setMEmail(e.target.value)}
              placeholder="Work email *"
              required
            />
            <Select
              value={mRole}
              onValueChange={(v) =>
                setMRole(v === 'Admin' || v === 'Viewer' ? v : 'Member')
              }
            >
              <SelectItem value="Admin">Admin</SelectItem>
              <SelectItem value="Member">Member</SelectItem>
              <SelectItem value="Viewer">Viewer</SelectItem>
            </Select>
            <div className="flex items-center gap-2">
              <Button type="submit" variant="primary" size="sm" disabled={isSaving}>
                Stage Invite
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setShowInvite(false)}
              >
                Cancel
              </Button>
            </div>
          </form>
        )}

        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3 p-4 bg-surface-muted/50 rounded-lg border border-border/50">
            <div className="flex items-center gap-3">
              <div className="h-10 w-10 rounded-full bg-brand/10 flex items-center justify-center text-brand font-medium">
                {ownerName.slice(0, 2).toUpperCase()}
              </div>
              <div>
                <p className="font-medium text-text">{ownerName} (You)</p>
                <p className="text-body-xs text-text-muted">{ownerEmail}</p>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <Badge variant="outline" size="sm">
                Owner
              </Badge>
              <Badge variant="success" size="sm">
                Active Session
              </Badge>
            </div>
          </div>

          {invites.map((inv) => (
            <div
              key={inv.id}
              className="flex flex-wrap items-center justify-between gap-3 p-4 bg-surface-muted/50 rounded-lg border border-border/50"
            >
              <div className="flex items-center gap-3">
                <div className="h-10 w-10 rounded-full bg-surface-muted flex items-center justify-center text-text-muted font-medium">
                  {inv.name.slice(0, 2).toUpperCase()}
                </div>
                <div>
                  <p className="font-medium text-text">{inv.name}</p>
                  <p className="text-body-xs text-text-muted">{inv.email}</p>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <Badge variant="outline" size="sm">
                  {inv.role}
                </Badge>
                <Badge variant="warning" size="sm">
                  Pending Invite
                </Badge>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="text-critical"
                  onClick={() =>
                    void onSavePatch({
                      teamInvites: invites.filter((m) => m.id !== inv.id),
                    })
                  }
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>
          ))}
        </div>
      </PanelSection>
    </Panel>
  );
}

function AccountSettings({
  settingsData,
  sessionData,
  isSaving,
  onSavePatch,
  onResetWorkspace,
}: {
  settingsData: SettingsApiResponse | undefined;
  sessionData: SessionApiResponse | null;
  isSaving: boolean;
  onSavePatch: (patch: Record<string, unknown>) => Promise<unknown>;
  onResetWorkspace: () => void;
}) {
  const [firstName, setFirstName] = React.useState('');
  const [lastName, setLastName] = React.useState('');
  const [profileMsg, setProfileMsg] = React.useState('');
  const [confirmReset, setConfirmReset] = React.useState(false);
  const [signingOut, setSigningOut] = React.useState(false);

  React.useEffect(() => {
    if (settingsData?.settings?.profile) {
      setFirstName(settingsData.settings.profile.firstName);
      setLastName(settingsData.settings.profile.lastName);
    }
  }, [settingsData?.settings?.profile]);

  const email = sessionData?.user?.email || settingsData?.email || 'dev@engenox.local';
  const tenantId = sessionData?.user?.organizationId || settingsData?.tenantId || '—';
  const expiresAt = sessionData?.session?.expiresAt;
  const initials = `${firstName[0] ?? email[0] ?? 'E'}${lastName[0] ?? ''}`.toUpperCase();

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    await onSavePatch({
      profile: {
        firstName: firstName.trim(),
        lastName: lastName.trim(),
      },
    });
    setProfileMsg('Profile saved.');
  };

  const handleSignOut = async () => {
    setSigningOut(true);
    try {
      await fetch('/api/auth/logout', { method: 'POST' });
    } finally {
      window.location.href = '/login';
    }
  };

  const handleConfirmReset = () => {
    if (typeof window !== 'undefined') {
      window.localStorage.removeItem('engenox:brand-card');
      window.localStorage.removeItem('engenox:competitors');
      window.localStorage.removeItem('engenox:competitor-benchmarks');
      window.localStorage.removeItem('engenox:competitor-trajectory');
      window.localStorage.removeItem('engenox:competitor-head-to-head');
      window.localStorage.removeItem(SETTINGS_CACHE_KEY);
    }
    onResetWorkspace();
    setConfirmReset(false);
    setProfileMsg('Cleared local workspace cache and restored default Brand Card.');
  };

  return (
    <div className="space-y-6">
      <Panel variant="outlined" density="comfortable">
        <PanelSection title="Profile" description="Authenticated operator details">
          <form onSubmit={(e) => void handleSaveProfile(e)} className="space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              <div className="space-y-4">
                <Input
                  label="First Name"
                  value={firstName}
                  onChange={(e) => setFirstName(e.target.value)}
                />
                <Input
                  label="Last Name"
                  value={lastName}
                  onChange={(e) => setLastName(e.target.value)}
                />
                <Input
                  label="Session Email"
                  type="email"
                  value={email}
                  readOnly
                  disabled={true}
                  helperText="Authenticated session identity"
                />
              </div>
              <div className="space-y-4">
                <div className="flex items-center gap-4">
                  <div className="h-16 w-16 rounded-full bg-brand/10 flex items-center justify-center text-brand text-xl font-bold">
                    {initials}
                  </div>
                  <div className="text-body-xs text-text-muted space-y-1">
                    <p>
                      <strong className="text-text">Tenant UUID:</strong>{' '}
                      <code className="font-mono">{tenantId}</code>
                    </p>
                    <p>
                      <strong className="text-text">Session Expiry:</strong>{' '}
                      {expiresAt ? new Date(expiresAt).toLocaleString() : 'Active local session'}
                    </p>
                  </div>
                </div>
              </div>
            </div>

            {profileMsg && (
              <div className="rounded-md border border-success/30 bg-success/10 px-3 py-2 text-body-xs text-success">
                {profileMsg}
              </div>
            )}

            <div className="pt-4 border-t border-border flex justify-end">
              <Button type="submit" variant="primary" size="md" disabled={isSaving}>
                <Save className="h-4 w-4 mr-2" />
                Save Profile
              </Button>
            </div>
          </form>
        </PanelSection>
      </Panel>

      <Panel variant="outlined" density="comfortable">
        <PanelSection title="Security & Session" description="Active edge auth status">
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3 p-4 bg-surface-muted/50 rounded-lg border border-border/50">
              <div>
                <p className="font-medium text-text flex items-center gap-2">
                  <KeyRound className="h-4 w-4 text-brand" />
                  Authentication Provider
                </p>
                <p className="text-body-xs text-text-muted">
                  HMAC-verified session cookie · WorkOS SSO status:{' '}
                  {settingsData?.integrations.workos.statusLabel ?? 'Local Dev Session'}
                </p>
              </div>
              <Button
                type="button"
                variant="secondary"
                size="md"
                disabled={signingOut}
                onClick={() => void handleSignOut()}
              >
                <LogOut className="h-4 w-4 mr-1.5" />
                {signingOut ? 'Signing out...' : 'Sign Out'}
              </Button>
            </div>
          </div>
        </PanelSection>
      </Panel>

      <Panel variant="outlined" density="comfortable">
        <PanelSection
          title="Workspace Cache Management"
          description="Clear local browser Brand Card, Competitors, and Trajectory snapshots"
        >
          <div className="flex flex-wrap items-center justify-between gap-3 p-4 bg-critical/5 border border-critical/20 rounded-lg">
            <div>
              <p className="font-medium text-critical">Reset Local Browser Workspace Cache</p>
              <p className="text-body-xs text-text-muted">
                Clears browser-saved Brand Card, competitor list, and benchmark snapshots. Does not
                delete backend service records.
              </p>
            </div>
            {!confirmReset ? (
              <Button
                type="button"
                variant="danger"
                size="md"
                onClick={() => setConfirmReset(true)}
              >
                Reset Local Cache
              </Button>
            ) : (
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="danger"
                  size="sm"
                  onClick={handleConfirmReset}
                >
                  Confirm Reset
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setConfirmReset(false)}
                >
                  Cancel
                </Button>
              </div>
            )}
          </div>
        </PanelSection>
      </Panel>
    </div>
  );
}

function UsageMetric({ label, used, limit }: { label: string; used: number; limit: number | null }) {
  const percent = limit ? (used / limit) * 100 : null;
  return (
    <div className="p-4 bg-surface-muted/50 rounded-lg border border-border/50 text-center">
      <p className="text-body-xs text-text-muted">{label}</p>
      <p className="text-heading-lg font-bold text-text mt-1">{used.toLocaleString()}</p>
      {percent !== null && (
        <div className="mt-2">
          <div className="h-1.5 bg-surface-muted rounded-full overflow-hidden">
            <div
              className="h-full bg-brand rounded-full transition-all"
              style={{ width: `${Math.min(percent, 100)}%` }}
            />
          </div>
          <p className="text-body-xs text-text-muted mt-1">{Math.round(percent)}% of limit</p>
        </div>
      )}
    </div>
  );
}

export default function SettingsPage() {
  return (
    <Suspense fallback={<div className="h-64 animate-pulse bg-surface-muted/50 rounded-lg" />}>
      <SettingsContent />
    </Suspense>
  );
}
