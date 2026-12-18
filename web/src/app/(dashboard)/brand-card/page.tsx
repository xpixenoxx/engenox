'use client';
// web/src/app/(dashboard)/brand-card/page.tsx
// Brand Card — entity editor with live website crawl auto-fill, real provenance, and editable Buyer Queries.

import { Panel, PanelSection } from '@engenox/design-system/patterns';
import { Badge, Button, Input } from '@engenox/design-system/primitives';
import { clsx } from 'clsx';
import {
  AlertTriangle,
  CheckCircle,
  Globe,
  Loader2,
  Plus,
  RotateCcw,
  Save,
  Shield,
  Sparkles,
  Trash2,
} from 'lucide-react';
import * as React from 'react';
import { Suspense } from 'react';
import {
  DEFAULT_BRAND_CARD,
  buildDefaultBuyerQueries,
  fetchBrandCardFromKG,
  loadBrandCard,
  saveBrandCardToKG,
  type BrandCardProfile,
} from '@/lib/brand-card-storage';
import {
  applyBrandProfileToForm,
  type BrandFieldEvidence,
  type ExtractedBrandProfile,
} from '@/lib/brand-card-autofill';
import { fetchCompetitorStateFromKG, loadTrackedCompetitors } from '@/lib/competitor-benchmark';

interface LiveCrawlSnapshot {
  crawledAt: string;
  pagesCrawled: number;
  scoreOverall: number;
  llmsTxtFound: boolean;
  jsonLdTypes: string[];
  gatewayEnriched: boolean;
  gatewayModelId?: string;
  brandProfile?: ExtractedBrandProfile;
  jsonLdName?: string;
  jsonLdDescription?: string;
  title?: string;
  metaDescription?: string;
}

interface EntityAttribute {
  key: string;
  label: string;
  value: string;
  confidence: number;
  status: 'verified' | 'pending';
  evidence: string[];
  provenance: { sourceId: string; claim: string; confidence: number }[];
}

function classifyQueryIntent(query: string, brandName: string): {
  label: string;
  variant: 'brand' | 'warning' | 'outline';
} {
  const lower = query.toLowerCase();
  const cleanBrand = brandName.trim().toLowerCase();
  if (/compare|\bvs\b|alternative|competitor/i.test(lower)) {
    return { label: 'Competitor Comparison', variant: 'warning' };
  }
  if (!cleanBrand || !lower.includes(cleanBrand)) {
    return { label: 'Unbranded Service Discovery', variant: 'brand' };
  }
  return { label: 'Branded Query', variant: 'outline' };
}

function buildRealAttributes(
  profile: BrandCardProfile,
  crawlSnapshot: LiveCrawlSnapshot | null,
): EntityAttribute[] {
  const websiteSource = profile.website.trim() || 'brand-card-declared';
  const bp = crawlSnapshot?.brandProfile;

  const makeAttr = (
    key: string,
    label: string,
    rawVal: string,
    fieldEvidence: BrandFieldEvidence | undefined,
    fallbackCorroborated: boolean,
  ): EntityAttribute => {
    const val = rawVal.trim();
    if (!val) {
      return {
        key,
        label,
        value: 'Not yet declared',
        confidence: 0,
        status: 'pending',
        evidence: [
          crawlSnapshot
            ? 'Not published on crawled pages'
            : 'Not yet declared',
        ],
        provenance: [
          {
            sourceId: crawlSnapshot ? websiteSource : 'brand-card-declared',
            claim: crawlSnapshot
              ? `${label} was not found in crawled JSON-LD, meta, /llms.txt, or page copy — enter manually above if needed.`
              : `${label} has not been declared yet — fill above and click Save Changes.`,
            confidence: 0,
          },
        ],
      };
    }

    const evValue = fieldEvidence?.value?.trim() ?? '';
    const matchesCrawl =
      Boolean(crawlSnapshot) &&
      ((evValue.length > 0 && evValue.toLowerCase() === val.toLowerCase()) ||
        fallbackCorroborated);

    const sourceTypeLabel = fieldEvidence?.sourceType
      ? fieldEvidence.sourceType.replace(/_/g, ' ').toUpperCase()
      : 'LIVE CRAWL';
    const evidence: string[] = ['Declared in Brand Card'];
    if (matchesCrawl && crawlSnapshot) {
      evidence.push(`Extracted via ${sourceTypeLabel}`);
    }

    const sourceId =
      matchesCrawl && fieldEvidence?.sourceUrl
        ? fieldEvidence.sourceUrl
        : matchesCrawl && crawlSnapshot
          ? websiteSource
          : 'brand-card-declared';

    const confidence =
      matchesCrawl && fieldEvidence && fieldEvidence.confidence > 0
        ? fieldEvidence.confidence
        : matchesCrawl
          ? 0.96
          : 0.95;

    const quoteSuffix =
      matchesCrawl && fieldEvidence?.quote
        ? ` — Evidence: "${fieldEvidence.quote}"`
        : '';

    return {
      key,
      label,
      value: val,
      confidence,
      status: 'verified',
      evidence,
      provenance: [
        {
          sourceId,
          claim: matchesCrawl
            ? `${label} "${val}" verified from ${sourceTypeLabel} (${crawlSnapshot?.crawledAt ?? ''})${quoteSuffix}`
            : `${label} "${val}" declared by tenant in Brand Card`,
          confidence,
        },
      ],
    };
  };

  return [
    makeAttr(
      'name',
      'Legal / Brand Name',
      profile.name,
      bp?.name,
      Boolean(crawlSnapshot?.jsonLdName || crawlSnapshot?.title),
    ),
    makeAttr('website', 'Canonical Website', profile.website, bp?.website, Boolean(crawlSnapshot)),
    makeAttr(
      'description',
      'Core Description',
      profile.description,
      bp?.description,
      Boolean(crawlSnapshot?.jsonLdDescription || crawlSnapshot?.metaDescription),
    ),
    makeAttr('industry', 'Industry / Category', profile.industry, bp?.industry, false),
    makeAttr('founded', 'Founding Date', profile.founded, bp?.founded, false),
    makeAttr('founders', 'Founders', profile.founders.join(', '), bp?.foundersMeta, false),
    makeAttr('hq', 'Headquarters', profile.hq, bp?.headquarters, false),
    makeAttr('employees', 'Team Size', profile.employees, bp?.employees, false),
  ];
}

function ConfidenceBar({ value }: { value: number }) {
  const color = value >= 0.8 ? 'bg-success' : value >= 0.5 ? 'bg-warning' : 'bg-critical';
  return (
    <div className="h-1.5 w-20 bg-surface-muted rounded-full overflow-hidden">
      <div
        className={clsx('h-full rounded-full transition-all duration-normal', color)}
        style={{ width: `${Math.round(value * 100)}%` }}
      />
    </div>
  );
}

function EntityBadge({ status }: { status: EntityAttribute['status'] }) {
  const Icon = status === 'verified' ? CheckCircle : AlertTriangle;
  const color =
    status === 'verified'
      ? 'text-success bg-success/10 border-success/20'
      : 'text-warning bg-warning/10 border-warning/20';
  return (
    <Badge variant="outline" size="xs" className={color}>
      <Icon className="h-2.5 w-2.5 mr-1" aria-hidden="true" />
      {status}
    </Badge>
  );
}

function BrandCardContent() {
  const [form, setForm] = React.useState<BrandCardProfile>(DEFAULT_BRAND_CARD);
  const [foundersText, setFoundersText] = React.useState<string>(
    DEFAULT_BRAND_CARD.founders.join(', '),
  );
  const [competitorNames, setCompetitorNames] = React.useState<string[]>([]);
  const [newQueryInput, setNewQueryInput] = React.useState<string>('');
  const [crawlSnapshot, setCrawlSnapshot] = React.useState<LiveCrawlSnapshot | null>(null);
  const [crawling, setCrawling] = React.useState<boolean>(false);
  const [crawlError, setCrawlError] = React.useState<string | null>(null);
  const [selectedAttrKey, setSelectedAttrKey] = React.useState<string>('name');
  const [savedNotice, setSavedNotice] = React.useState<string | null>(null);
  const [saveError, setSaveError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState<boolean>(false);
  const [kgMeta, setKgMeta] = React.useState<{ synced: boolean; nodeId?: string }>({ synced: false });

  React.useEffect(() => {
    let active = true;
    const stored = loadBrandCard();
    setForm(stored);
    setFoundersText(stored.founders.join(', '));
    setCompetitorNames(loadTrackedCompetitors().map((c) => c.name));

    void (async () => {
      const [cardRes, compRes] = await Promise.all([
        fetchBrandCardFromKG(),
        fetchCompetitorStateFromKG(),
      ]);
      if (!active) return;
      if (cardRes.source === 'kg') {
        setForm(cardRes.profile);
        setFoundersText(cardRes.profile.founders.join(', '));
        setKgMeta({ synced: true, ...(cardRes.kgNodeId ? { nodeId: cardRes.kgNodeId } : {}) });
      }
      if (compRes.competitors.length > 0) {
        setCompetitorNames(compRes.competitors.map((c) => c.name));
      }
    })();

    return () => {
      active = false;
    };
  }, []);

  const attributes = React.useMemo(
    () => buildRealAttributes(form, crawlSnapshot),
    [form, crawlSnapshot],
  );
  const selectedAttribute =
    attributes.find((a) => a.key === selectedAttrKey) ?? attributes[0];

  const handleSave = async () => {
    const cleanQueries = form.buyerQueries.map((q) => q.trim()).filter(Boolean);
    const updated: BrandCardProfile = {
      ...form,
      founders: foundersText
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      buyerQueries:
        cleanQueries.length > 0
          ? cleanQueries
          : buildDefaultBuyerQueries(form, competitorNames),
    };
    setForm(updated);
    setSaving(true);
    setSavedNotice(null);
    setSaveError(null);
    try {
      const res = await saveBrandCardToKG(updated);
      if (res.ok && res.live) {
        setKgMeta({ synced: true, ...(res.kgNodeId ? { nodeId: res.kgNodeId } : {}) });
        setSaveError(null);
        setSavedNotice(
          `Saved Brand Card (${res.kgNodeId ?? 'Knowledge Graph'}) & ${updated.buyerQueries.length} Buyer Queries for ${updated.name} (${updated.website}) to libs/kg.`,
        );
      } else {
        setKgMeta({ synced: false });
        setSavedNotice(null);
        setSaveError(
          `Could not save Brand Card to Knowledge Graph (${res.error ?? 'Perception KG :9090 unreachable'}). Changes are only cached in this browser and may be overwritten until KG save succeeds.`,
        );
      }
    } finally {
      setSaving(false);
    }
  };

  const handleAutoFillFromCrawl = async () => {
    const url = form.website.trim();
    if (!/^https?:\/\/.+/i.test(url)) {
      setCrawlError('Enter a valid http:// or https:// Website URL before auto-filling.');
      return;
    }
    setCrawling(true);
    setCrawlError(null);
    setSavedNotice(null);
    setSaveError(null);

    try {
      const res = await fetch('/api/crawl', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url,
          maxPages: 6,
          maxDepth: 2,
          prioritizeIdentity: true,
        }),
      });
      const data = (await res.json()) as {
        error?: string;
        crawledAt?: string;
        pagesCrawled?: number;
        score?: { overall?: number };
        llmsTxt?: { found?: boolean; soft404?: boolean };
        brandProfile?: ExtractedBrandProfile;
        autofillMeta?: { gatewayEnriched?: boolean; gatewayModelId?: string };
        pages?: Array<{
          title?: string;
          metaDescription?: string;
          jsonLdTypes?: string[];
          jsonLdEntities?: Array<{ name?: string; description?: string }>;
        }>;
      };
      if (!res.ok) {
        throw new Error(data.error ?? `Crawler returned ${res.status}`);
      }

      const pages = Array.isArray(data.pages) ? data.pages : [];
      const firstPage = pages[0];
      const jsonLdTypes = Array.from(
        new Set(pages.flatMap((p) => p.jsonLdTypes ?? []).filter(Boolean)),
      );
      const firstOrg = firstPage?.jsonLdEntities?.find((e) => e.name || e.description);

      const fallbackProfile: ExtractedBrandProfile | undefined =
        data.brandProfile ??
        (firstOrg?.name || firstOrg?.description || firstPage?.metaDescription
          ? {
              website: { value: url, confidence: 1, sourceType: 'html_meta', sourceUrl: url },
              ...(firstOrg?.name
                ? { name: { value: firstOrg.name, confidence: 0.98, sourceType: 'json_ld' } }
                : {}),
              ...(firstOrg?.description || firstPage?.metaDescription
                ? {
                    description: {
                      value: (firstOrg?.description || firstPage?.metaDescription || '').trim(),
                      confidence: firstOrg?.description ? 0.96 : 0.85,
                      sourceType: firstOrg?.description ? 'json_ld' : 'html_meta',
                    },
                  }
                : {}),
            }
          : undefined);

      const gatewayEnriched = Boolean(data.autofillMeta?.gatewayEnriched);
      const gatewayModelId = data.autofillMeta?.gatewayModelId;
      const snapshot: LiveCrawlSnapshot = {
        crawledAt: data.crawledAt ? new Date(data.crawledAt).toLocaleString() : new Date().toLocaleString(),
        pagesCrawled: Number(data.pagesCrawled ?? pages.length),
        scoreOverall: Number(data.score?.overall ?? 0),
        llmsTxtFound: Boolean(data.llmsTxt?.found) && !Boolean(data.llmsTxt?.soft404),
        jsonLdTypes,
        gatewayEnriched,
        ...(gatewayModelId ? { gatewayModelId } : {}),
        ...(fallbackProfile ? { brandProfile: fallbackProfile } : {}),
        ...(firstOrg?.name ? { jsonLdName: firstOrg.name } : {}),
        ...(firstOrg?.description ? { jsonLdDescription: firstOrg.description } : {}),
        ...(firstPage?.title ? { title: firstPage.title } : {}),
        ...(firstPage?.metaDescription ? { metaDescription: firstPage.metaDescription } : {}),
      };
      setCrawlSnapshot(snapshot);

      const applied = applyBrandProfileToForm(form, fallbackProfile, competitorNames);
      setForm(applied.nextProfile);
      setFoundersText(applied.nextProfile.founders.join(', '));

      const populatedSummary =
        applied.populatedFields.length > 0
          ? `Populated ${applied.populatedFields.join(', ')}`
          : 'Updated crawl provenance';
      const missingSummary =
        applied.missingFields.length > 0
          ? ` · Not published on crawled pages: ${applied.missingFields.join(', ')} (enter manually if needed)`
          : '';

      setSavedNotice(
        `${populatedSummary} from ${snapshot.pagesCrawled} crawled page(s) (Readiness ${snapshot.scoreOverall}/100 · ${gatewayEnriched ? 'JSON-LD + Grounded LLM' : 'Deterministic Crawl'}). Review fields and click Save Changes.${missingSummary}`,
      );
    } catch (err) {
      setCrawlError(
        err instanceof Error
          ? err.message
          : 'Unable to reach Perception crawler (:9090).',
      );
    } finally {
      setCrawling(false);
    }
  };

  const handleResetDefaultQueries = () => {
    setSavedNotice(null);
    setSaveError(null);
    setForm((prev) => ({
      ...prev,
      buyerQueries: buildDefaultBuyerQueries(prev, competitorNames),
    }));
  };

  const handleAddQuery = () => {
    const clean = newQueryInput.trim();
    if (!clean) return;
    setSavedNotice(null);
    setSaveError(null);
    setForm((prev) => ({
      ...prev,
      buyerQueries: [...prev.buyerQueries, clean],
    }));
    setNewQueryInput('');
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="text-heading-xl font-bold text-text">Brand Card</h1>
            <Badge variant={kgMeta.synced ? 'success' : 'warning'} size="xs">
              {kgMeta.synced
                ? `KG Persisted${kgMeta.nodeId ? ` (${kgMeta.nodeId})` : ''}`
                : 'Local Cache (Syncs to KG)'}
            </Badge>
          </div>
          <p className="text-body-sm text-text-muted mt-1">
            Authoritative Brand-Truth source of truth, website crawl provenance, and Buyer Queries for Atlas Cycle.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <Button
            variant="secondary"
            size="md"
            onClick={() => void handleAutoFillFromCrawl()}
            disabled={crawling}
          >
            {crawling ? (
              <Loader2 className="h-4 w-4 mr-2 animate-spin" />
            ) : (
              <Globe className="h-4 w-4 mr-2" />
            )}
            {crawling ? 'Crawling Website...' : 'Auto-Fill from Website Crawl'}
          </Button>
          <Button variant="primary" size="md" onClick={() => void handleSave()} disabled={saving}>
            {saving ? (
              <Loader2 className="h-4 w-4 mr-2 animate-spin" />
            ) : (
              <Save className="h-4 w-4 mr-2" />
            )}
            {saving ? 'Saving to KG...' : 'Save Changes'}
          </Button>
        </div>
      </div>

      {savedNotice && (
        <div className="rounded-md border border-success/30 bg-success/10 px-4 py-2.5 text-body-sm text-success flex flex-wrap items-center justify-between gap-2">
          <span>{savedNotice}</span>
          <a href="/dashboard" className="underline font-medium">
            Go to Dashboard →
          </a>
        </div>
      )}

      {saveError && (
        <div className="rounded-md border border-warning/30 bg-warning/10 px-4 py-2.5 text-body-sm text-warning">
          {saveError}
        </div>
      )}

      {crawlError && (
        <div className="rounded-md border border-warning/30 bg-warning/10 px-4 py-2.5 text-body-sm text-warning">
          {crawlError}
        </div>
      )}

      {crawlSnapshot && (
        <div className="rounded-md border border-border bg-surface-muted/40 px-4 py-2.5 text-body-xs text-text-muted flex flex-wrap items-center gap-3">
          <strong className="text-text">Live Crawl Readiness:</strong>
          <span>{crawlSnapshot.scoreOverall}/100</span>
          <span>
            Pages Crawled: <strong className="text-text">{crawlSnapshot.pagesCrawled}</strong>
          </span>
          <span>
            JSON-LD:{' '}
            <strong className="text-text">
              {crawlSnapshot.jsonLdTypes.join(', ') || 'None detected'}
            </strong>
          </span>
          <span>
            /llms.txt:{' '}
            <strong className="text-text">
              {crawlSnapshot.llmsTxtFound ? 'Present' : 'Missing'}
            </strong>
          </span>
          <Badge variant={crawlSnapshot.gatewayEnriched ? 'success' : 'outline'} size="xs">
            {crawlSnapshot.gatewayEnriched ? 'JSON-LD + Grounded LLM' : 'Deterministic Crawl'}
          </Badge>
          <span>Crawled: {crawlSnapshot.crawledAt}</span>
        </div>
      )}

      {/* Core identity */}
      <Panel variant="outlined" density="comfortable">
        <PanelSection
          title="Core Identity"
          description="Primary entity attributes — used across all perception probes and schema.org JSON-LD generation"
        >
          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            <div className="space-y-4">
              <div className="grid grid-cols-2 gap-4">
                <Input
                  label="Entity Name"
                  value={form.name}
                  onChange={(e) => {
                    setSavedNotice(null);
                    setSaveError(null);
                    setForm((prev) => ({ ...prev, name: e.target.value }));
                  }}
                  helperText="Primary display name across all surfaces"
                />
                <div className="space-y-1">
                  <label htmlFor="brand-entity-type" className="block text-body-xs font-medium text-text">
                    Entity Type
                  </label>
                  <select
                    id="brand-entity-type"
                    aria-label="Entity Type"
                    value={form.type}
                    onChange={(e) => {
                      setSavedNotice(null);
                      setSaveError(null);
                      setForm((prev) => ({ ...prev, type: e.target.value }));
                    }}
                    className="h-9 w-full rounded-md border border-border bg-surface-raised px-3 text-body-sm text-text"
                  >
                    <option value="Organization">Organization</option>
                    <option value="Product">Product</option>
                    <option value="Person">Person</option>
                    <option value="Brand">Brand</option>
                  </select>
                </div>
              </div>
              <Input
                label="Website"
                type="url"
                value={form.website}
                onChange={(e) => {
                  setSavedNotice(null);
                  setSaveError(null);
                  setForm((prev) => ({ ...prev, website: e.target.value }));
                }}
                helperText="Canonical URL for provenance linking & crawling"
              />
              <Input
                label="Description"
                value={form.description}
                onChange={(e) => {
                  setSavedNotice(null);
                  setSaveError(null);
                  setForm((prev) => ({ ...prev, description: e.target.value }));
                }}
                helperText="One-sentence summary used for entity disambiguation & JSON-LD"
              />
            </div>

            <div className="grid grid-cols-2 gap-4">
              <Input
                label="Founded"
                value={form.founded}
                onChange={(e) => {
                  setSavedNotice(null);
                  setSaveError(null);
                  setForm((prev) => ({ ...prev, founded: e.target.value }));
                }}
                helperText="YYYY or YYYY-MM-DD"
              />
              <Input
                label="Founders"
                value={foundersText}
                onChange={(e) => {
                  setSavedNotice(null);
                  setSaveError(null);
                  setFoundersText(e.target.value);
                }}
                helperText="Comma-separated"
              />
              <Input
                label="Employees"
                value={form.employees}
                onChange={(e) => {
                  setSavedNotice(null);
                  setSaveError(null);
                  setForm((prev) => ({ ...prev, employees: e.target.value }));
                }}
                helperText="Range for public display"
              />
              <Input
                label="Industry"
                value={form.industry}
                onChange={(e) => {
                  setSavedNotice(null);
                  setSaveError(null);
                  setForm((prev) => ({ ...prev, industry: e.target.value }));
                }}
                helperText="Drives unbranded service queries"
              />
              <Input
                label="Headquarters"
                value={form.hq}
                onChange={(e) => {
                  setSavedNotice(null);
                  setSaveError(null);
                  setForm((prev) => ({ ...prev, hq: e.target.value }));
                }}
              />
            </div>
          </div>
        </PanelSection>
      </Panel>

      {/* Buyer Queries (Run automatically by Atlas Cycle) */}
      <Panel
        variant="outlined"
        density="comfortable"
        actions={
          <Button variant="secondary" size="sm" onClick={handleResetDefaultQueries}>
            <RotateCcw className="h-3.5 w-3.5 mr-1.5" />
            Reset Recommended 3 Queries
          </Button>
        }
      >
        <PanelSection
          title="Buyer Queries (Run by Atlas Cycle)"
          description="Questions buyers ask ChatGPT, Perplexity, Gemini, Claude, and Grok — include unbranded service/category questions to test whether your brand shows up at all."
        >
          <div className="space-y-3">
            {form.buyerQueries
              .map((q, idx) => ({ rowKey: `bq-slot-${idx}`, q, idx }))
              .map(({ rowKey, q, idx }) => {
                const intent = classifyQueryIntent(q, form.name);
                return (
                  <div key={rowKey} className="flex flex-col sm:flex-row sm:items-center gap-2">
                  <Badge variant={intent.variant} size="xs" className="shrink-0 w-fit">
                    <Sparkles className="h-3 w-3 mr-1" />
                    {intent.label}
                  </Badge>
                  <Input
                    value={q}
                    onChange={(e) => {
                      const val = e.target.value;
                      setSavedNotice(null);
                      setSaveError(null);
                      setForm((prev) => ({
                        ...prev,
                        buyerQueries: prev.buyerQueries.map((item, i) =>
                          i === idx ? val : item,
                        ),
                      }));
                    }}
                    className="flex-1"
                  />
                  <Button
                    variant="ghost"
                    size="sm"
                    title="Remove query"
                    disabled={form.buyerQueries.length <= 1}
                    onClick={() => {
                      setSavedNotice(null);
                      setSaveError(null);
                      setForm((prev) => ({
                        ...prev,
                        buyerQueries: prev.buyerQueries.filter((_, i) => i !== idx),
                      }));
                    }}
                  >
                    <Trash2 className="h-3.5 w-3.5 text-text-muted" />
                  </Button>
                </div>
                );
              })}

            <div className="flex flex-col sm:flex-row gap-2 pt-2 border-t border-border/60">
              <Input
                value={newQueryInput}
                onChange={(e) => setNewQueryInput(e.target.value)}
                placeholder={`Add another query, e.g., Who are the best ${form.industry || 'software'} providers?`}
                className="flex-1"
              />
              <Button variant="secondary" size="sm" onClick={handleAddQuery}>
                <Plus className="h-3.5 w-3.5 mr-1.5" />
                Add Query
              </Button>
            </div>
          </div>
        </PanelSection>
      </Panel>

      {/* Honest Provenance Attributes table */}
      <Panel variant="outlined" density="comfortable">
        <PanelSection
          title="All Attributes & Live Provenance"
          description="Honest verification status derived from declared Brand Card fields and live website crawls"
        >
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="text-left text-body-xs text-text-muted border-b border-border">
                  <th className="pb-2 pr-4 font-medium w-40">Attribute</th>
                  <th className="pb-2 pr-4 font-medium">Value</th>
                  <th className="pb-2 pr-4 font-medium">Confidence</th>
                  <th className="pb-2 pr-4 font-medium">Status</th>
                  <th className="pb-2 pr-4 font-medium">Evidence</th>
                  <th className="pb-2 font-medium">Inspect</th>
                </tr>
              </thead>
              <tbody>
                {attributes.map((attr) => (
                  <tr
                    key={attr.key}
                    className={clsx(
                      'border-b border-border/50 hover:bg-surface-muted/50 cursor-pointer',
                      selectedAttrKey === attr.key && 'bg-surface-muted/40',
                    )}
                    onClick={() => setSelectedAttrKey(attr.key)}
                  >
                    <td className="py-3 pr-4">
                      <code className="text-body-xs font-mono text-text-muted bg-surface-muted px-1.5 py-0.5 rounded">
                        {attr.key}
                      </code>
                    </td>
                    <td className="py-3 pr-4 text-body-sm text-text max-w-xs truncate">
                      {attr.value}
                    </td>
                    <td className="py-3 pr-4">
                      <div className="flex items-center gap-2">
                        <ConfidenceBar value={attr.confidence} />
                        <span className="text-body-xs font-mono text-text-muted">
                          {Math.round(attr.confidence * 100)}%
                        </span>
                      </div>
                    </td>
                    <td className="py-3 pr-4">
                      <EntityBadge status={attr.status} />
                    </td>
                    <td className="py-3 pr-4 text-body-xs text-text-muted">
                      {attr.evidence.length} source(s)
                    </td>
                    <td className="py-3 pr-4">
                      <Button
                        variant="ghost"
                        size="sm"
                        title="Inspect provenance"
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedAttrKey(attr.key);
                        }}
                      >
                        <Shield className="h-3.5 w-3.5" />
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </PanelSection>
      </Panel>

      {/* Provenance detail */}
      <Panel variant="outlined" density="comfortable">
        <PanelSection
          title={`Provenance Detail — ${selectedAttribute?.label ?? 'Attribute'}`}
          description="Source-level evidence for selected attribute"
        >
          <div className="space-y-4">
            {(() => {
              const seen = new Map<string, number>();
              return selectedAttribute?.provenance.map((prov) => {
                const base = `${prov.sourceId}-${prov.claim}`;
                const occ = (seen.get(base) ?? 0) + 1;
                seen.set(base, occ);
                return (
                  <div
                    key={`${base}#${occ}`}
                    className="p-4 bg-surface-muted/50 rounded-lg border border-border/50"
                  >
                    <div className="flex items-start justify-between gap-4">
                      <div className="flex-1">
                        <div className="flex items-center gap-2 mb-2">
                          <span className="font-mono text-body-xs text-brand">
                            {prov.sourceId}
                          </span>
                          <BadgeVariant confidence={prov.confidence} />
                        </div>
                        <p className="text-body-sm text-text">{prov.claim}</p>
                      </div>
                    </div>
                  </div>
                );
              });
            })()}
          </div>
        </PanelSection>
      </Panel>
    </div>
  );
}

function BadgeVariant({ confidence }: { confidence: number }) {
  const color =
    confidence >= 0.8 ? 'bg-success' : confidence >= 0.5 ? 'bg-warning' : 'bg-critical';
  return (
    <span
      className={clsx('px-2 py-0.5 rounded-full text-body-xs font-medium', color, 'text-white')}
    >
      {Math.round(confidence * 100)}%
    </span>
  );
}

export default function BrandCardPage() {
  return (
    <Suspense fallback={<div className="h-64 animate-pulse bg-surface-muted/50 rounded-lg" />}>
      <BrandCardContent />
    </Suspense>
  );
}
