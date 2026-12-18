'use client';
// web/src/app/(dashboard)/competitors/page.tsx
// Competitors — real-time comparative AI visibility & readiness benchmarking against your Brand Card.

import { CandorStat, EmptyStates, Panel, PanelSection } from '@engenox/design-system/patterns';
import {
  Badge,
  Button,
  Input,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@engenox/design-system/primitives';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Download,
  Eye,
  Globe,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Target,
  Trash2,
  TrendingUp,
  Users,
  XCircle,
  BarChart3,
  HelpCircle,
} from 'lucide-react';
import * as React from 'react';
import { Suspense } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  DEFAULT_BRAND_CARD,
  buildDefaultBuyerQueries,
  fetchBrandCardFromKG,
  loadBrandCard,
  type BrandCardProfile,
} from '@/lib/brand-card-storage';
import {
  CANONICAL_SURFACES,
  analyzeHeadToHeadProbes,
  appendCompetitorTrajectoryPoint,
  buildCompetitorsCsv,
  computeMentionRateCi,
  fetchCompetitorStateFromKG,
  loadCompetitorBenchmarks,
  loadCompetitorTrajectory,
  loadLatestHeadToHead,
  loadTrackedCompetitors,
  normalizeWebsiteUrl,
  saveCompetitorBenchmarks,
  saveCompetitorStateToKG,
  saveLatestHeadToHead,
  saveTrackedCompetitors,
  summarizeEntityBenchmark,
  type CompetitorProfile,
  type CompetitorTrajectoryPoint,
  type EntityBenchmarkRecord,
  type HeadToHeadReport,
} from '@/lib/competitor-benchmark';

const BRAND_BENCHMARK_KEY = '__brand__';

interface BenchmarkApiResponse {
  live: boolean;
  probes?: Array<Record<string, unknown>>;
  crawl?: Record<string, unknown> | null;
  warnings?: string[];
  error?: string;
  benchmarkedAt?: string;
}

function stanceBadgeVariant(
  stance: string,
): 'success' | 'critical' | 'warning' | 'outline' {
  const s = stance.toUpperCase();
  if (s === 'POSITIVE') return 'success';
  if (s === 'NEGATIVE' || s === 'MISREPRESENTED') return 'critical';
  if (s === 'OMITTED') return 'warning';
  return 'outline';
}

function CompetitorsContent() {
  const [brandCard, setBrandCard] = React.useState<BrandCardProfile>(DEFAULT_BRAND_CARD);
  const [competitors, setCompetitors] = React.useState<CompetitorProfile[]>([]);
  const [rawResults, setRawResults] = React.useState<
    Record<
      string,
      {
        probes: Array<Record<string, unknown>>;
        crawl: Record<string, unknown> | null;
        warnings?: string[];
        error?: string;
      }
    >
  >({});
  const [cachedSummaries, setCachedSummaries] = React.useState<
    Record<string, EntityBenchmarkRecord>
  >({});
  const [activeTab, setActiveTab] = React.useState<string>('overview');
  const [showAddForm, setShowAddForm] = React.useState<boolean>(false);
  const [newName, setNewName] = React.useState<string>('');
  const [newWebsite, setNewWebsite] = React.useState<string>('');
  const [newIndustry, setNewIndustry] = React.useState<string>('');
  const [newDescription, setNewDescription] = React.useState<string>('');
  const [formError, setFormError] = React.useState<string>('');
  const [runningEntityId, setRunningEntityId] = React.useState<string | null>(null);
  const [runningAll, setRunningAll] = React.useState<boolean>(false);
  const [expandedDetailId, setExpandedDetailId] = React.useState<string | null>(null);
  const [sharedQuery, setSharedQuery] = React.useState<string>('');
  const [headToHeadReport, setHeadToHeadReport] = React.useState<HeadToHeadReport | null>(null);
  const [runningHeadToHead, setRunningHeadToHead] = React.useState<boolean>(false);
  const [trajectory, setTrajectory] = React.useState<CompetitorTrajectoryPoint[]>([]);
  const [showHowItWorks, setShowHowItWorks] = React.useState<boolean>(false);
  const [kgPersisted, setKgPersisted] = React.useState<boolean>(false);
  const [actionBanner, setActionBanner] = React.useState<{
    kind: 'success' | 'warning';
    text: string;
  } | null>(null);

  React.useEffect(() => {
    let active = true;
    const loadedBrand = loadBrandCard();
    const loadedComps = loadTrackedCompetitors();
    setBrandCard(loadedBrand);
    setCompetitors(loadedComps);
    setCachedSummaries(loadCompetitorBenchmarks());
    setHeadToHeadReport(loadLatestHeadToHead());
    setTrajectory(loadCompetitorTrajectory());
    const defaults = buildDefaultBuyerQueries(
      loadedBrand,
      loadedComps.map((c) => c.name),
    );
    setSharedQuery(loadedBrand.buyerQueries[0] || defaults[0] || '');

    void Promise.all([fetchBrandCardFromKG(), fetchCompetitorStateFromKG()]).then(
      ([cardRes, compRes]) => {
        if (!active) return;
        const nextBrand = cardRes.profile;
        const nextComps = compRes.competitors;
        setBrandCard(nextBrand);
        setCompetitors(nextComps);
        setCachedSummaries(compRes.benchmarks);
        if (compRes.headToHead) {
          setHeadToHeadReport(compRes.headToHead);
        }
        setTrajectory(compRes.trajectory);
        setKgPersisted(compRes.live && compRes.source === 'kg');
        const nextDefaults = buildDefaultBuyerQueries(
          nextBrand,
          nextComps.map((c) => c.name),
        );
        setSharedQuery((prev) => prev || nextBrand.buyerQueries[0] || nextDefaults[0] || '');
      },
    );

    return () => {
      active = false;
    };
  }, []);

  const healthQuery = useQuery({
    queryKey: ['competitors-perception-health'],
    queryFn: async () => {
      const res = await fetch('/api/competitors/benchmark', { cache: 'no-store' });
      if (!res.ok) return { live: false };
      return res.json() as Promise<{ live: boolean }>;
    },
    refetchInterval: 15000,
  });

  const isPerceptionLive = Boolean(healthQuery.data?.live);

  const brandSummary = React.useMemo<EntityBenchmarkRecord | null>(() => {
    const raw = rawResults[BRAND_BENCHMARK_KEY];
    if (raw) {
      return summarizeEntityBenchmark(
        {
          id: BRAND_BENCHMARK_KEY,
          name: brandCard.name,
          website: brandCard.website,
          industry: brandCard.industry,
        },
        raw.probes,
        raw.crawl,
        undefined,
        raw.warnings,
      );
    }
    return cachedSummaries[BRAND_BENCHMARK_KEY] ?? null;
  }, [brandCard, rawResults, cachedSummaries]);

  const competitorRecords = React.useMemo<EntityBenchmarkRecord[]>(() => {
    return competitors.map((comp) => {
      const raw = rawResults[comp.id];
      if (raw) {
        const rec = summarizeEntityBenchmark(
          comp,
          raw.probes,
          raw.crawl,
          brandSummary?.crawl,
          raw.warnings,
        );
        if (raw.error && rec.status === 'pending') {
          return { ...rec, status: 'error', error: raw.error };
        }
        return rec;
      }
      const cached = cachedSummaries[comp.id];
      if (cached) {
        // Recompute schema advantages dynamically whenever Brand Card crawl updates
        const advantages: string[] = [];
        if (brandSummary?.crawl && cached.crawl) {
          const brandSchemas = new Set(
            brandSummary.crawl.jsonLdTypes.map((t) => t.toLowerCase()),
          );
          for (const t of cached.crawl.jsonLdTypes) {
            if (!brandSchemas.has(t.toLowerCase())) {
              advantages.push(`${t} schema`);
            }
          }
          if (cached.crawl.llmsTxtFound && !brandSummary.crawl.llmsTxtFound) {
            advantages.push('/llms.txt');
          }
        }
        return { ...cached, schemaAdvantagesOverBrand: advantages };
      }
      return {
        entityId: comp.id,
        name: comp.name,
        website: comp.website,
        industry: comp.industry || 'General',
        status: 'pending',
        lastProbedAt: '',
        visibilityScore: 0,
        mentionRatePct: 0,
        mentionCiLowerPct: 0,
        mentionCiUpperPct: 35,
        avgConfidence: 0,
        citedSurfaceCount: 0,
        totalSurfacesProbed: 0,
        liveAiSurfacesProbed: 0,
        liveAiCitedCount: 0,
        crawlFallbackSurfacesProbed: 0,
        crawlReadySurfaceCount: 0,
        assertionCount: 0,
        conflictCount: 0,
        surfaces: {},
        schemaAdvantagesOverBrand: [],
      };
    });
  }, [competitors, rawResults, cachedSummaries, brandSummary]);

  const runLiveBenchmark = async (target: {
    id: string;
    name: string;
    website: string;
    industry: string;
    description?: string;
    isBrand?: boolean;
  }): Promise<EntityBenchmarkRecord | null> => {
    const key = target.isBrand ? BRAND_BENCHMARK_KEY : target.id;
    setRunningEntityId(key);
    setActionBanner(null);

    try {
      const res = await fetch('/api/competitors/benchmark', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: target.name,
          website: target.website,
          industry: target.industry,
          ...(target.description ? { description: target.description } : {}),
          samples: 1, // Free-tier safe across all 5 surfaces
        }),
      });
      const json = (await res.json()) as BenchmarkApiResponse;
      if (!res.ok) {
        const errMsg = json.error ?? `Benchmark failed (${res.status})`;
        setRawResults((prev) => ({
          ...prev,
          [key]: { probes: [], crawl: null, error: errMsg },
        }));
        setActionBanner({ kind: 'warning', text: `${target.name}: ${errMsg}` });
        return null;
      }

      const probes = Array.isArray(json.probes) ? json.probes : [];
      const crawl = json.crawl ?? null;
      const warnings = Array.isArray(json.warnings) ? json.warnings : [];

      setRawResults((prev) => ({
        ...prev,
        [key]: { probes, crawl, warnings },
      }));

      const nextBrandCrawl =
        key === BRAND_BENCHMARK_KEY
          ? summarizeEntityBenchmark(target, probes, crawl, undefined, warnings).crawl
          : (brandSummary?.crawl ?? cachedSummaries[BRAND_BENCHMARK_KEY]?.crawl);
      const summary = summarizeEntityBenchmark(
        target,
        probes,
        crawl,
        key === BRAND_BENCHMARK_KEY ? undefined : nextBrandCrawl,
        warnings,
      );

      const nextMap = { ...cachedSummaries, [key]: summary };
      setCachedSummaries(nextMap);
      saveCompetitorBenchmarks(nextMap);
      void saveCompetitorStateToKG({ benchmarks: nextMap }).then((kgRes) => {
        if (kgRes.live) setKgPersisted(true);
      });

      setActionBanner({
        kind: 'success',
        text: `Live benchmark completed for ${target.name} (${summary.liveAiSurfacesProbed} live AI surface(s), ${summary.crawlFallbackSurfacesProbed} crawl-fallback check(s) excluded from AI citation % + website crawl).`,
      });
      return summary;
    } catch (err) {
      const errMsg =
        err instanceof Error ? err.message : 'Unable to reach Perception (:9090)';
      setActionBanner({ kind: 'warning', text: `${target.name}: ${errMsg}` });
      return null;
    } finally {
      setRunningEntityId(null);
    }
  };

  const handleBenchmarkAll = async () => {
    setRunningAll(true);
    try {
      let latestBrandRec = brandSummary;
      if (!latestBrandRec) {
        latestBrandRec = await runLiveBenchmark({
          id: BRAND_BENCHMARK_KEY,
          name: brandCard.name,
          website: brandCard.website,
          industry: brandCard.industry,
          description: brandCard.description,
          isBrand: true,
        });
      }
      const latestComps: EntityBenchmarkRecord[] = [];
      for (const comp of competitors) {
        const res = await runLiveBenchmark({
          id: comp.id,
          name: comp.name,
          website: comp.website,
          industry: comp.industry,
          ...(comp.description ? { description: comp.description } : {}),
        });
        if (res) latestComps.push(res);
      }

      if (latestBrandRec || latestComps.length > 0) {
        const bCi = computeMentionRateCi(
          latestBrandRec?.citedSurfaceCount ?? 0,
          latestBrandRec?.totalSurfacesProbed ?? 0,
        );
        const point: CompetitorTrajectoryPoint = {
          id: `traj-${Date.now()}`,
          recordedAt: new Date().toISOString(),
          mode: 'entity_benchmark',
          query: 'Entity Audit (brand + crawl)',
          brandName: brandCard.name,
          brandMentionRatePct: bCi.ratePct,
          brandCiLowerPct: bCi.ciLowerPct,
          brandCiUpperPct: bCi.ciUpperPct,
          competitors: latestComps.map((c) => ({
            entityId: c.entityId,
            name: c.name,
            mentionRatePct: c.mentionRatePct,
            ciLowerPct: c.mentionCiLowerPct,
            ciUpperPct: c.mentionCiUpperPct,
            citedSurfaces: c.citedSurfaceCount,
            totalSurfaces: c.totalSurfacesProbed,
          })),
        };
        setTrajectory(appendCompetitorTrajectoryPoint(point));
        void saveCompetitorStateToKG({ appendTrajectoryPoint: point }).then((kgRes) => {
          if (kgRes.live) setKgPersisted(true);
        });
      }
    } finally {
      setRunningAll(false);
    }
  };

  const handleRunHeadToHead = async () => {
    const cleanQuery = sharedQuery.trim();
    if (!cleanQuery) {
      setActionBanner({
        kind: 'warning',
        text: 'Enter a shared buyer query (e.g. an unbranded category query) to run head-to-head Share of Voice.',
      });
      return;
    }
    setRunningHeadToHead(true);
    setActionBanner(null);

    try {
      const res = await fetch('/api/competitors/benchmark', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'head_to_head',
          query: cleanQuery,
          brand: {
            name: brandCard.name,
            website: brandCard.website,
            industry: brandCard.industry,
            description: brandCard.description,
          },
          samples: 1,
        }),
      });
      const json = (await res.json()) as BenchmarkApiResponse;
      if (!res.ok) {
        setActionBanner({
          kind: 'warning',
          text: json.error ?? `Head-to-head probe failed (${res.status})`,
        });
        return;
      }

      const probes = Array.isArray(json.probes) ? json.probes : [];
      const report = analyzeHeadToHeadProbes(
        cleanQuery,
        probes,
        { name: brandCard.name, website: brandCard.website },
        competitors,
      );
      setHeadToHeadReport(report);
      saveLatestHeadToHead(report);

      const brandEntry = report.entities.find((e) => e.isBrand);
      const compEntries = report.entities.filter((e) => !e.isBrand);
      const point: CompetitorTrajectoryPoint = {
        id: `traj-h2h-${Date.now()}`,
        recordedAt: report.ranAt,
        mode: 'head_to_head',
        query: cleanQuery,
        brandName: brandCard.name,
        brandMentionRatePct: brandEntry?.mentionRatePct ?? 0,
        brandCiLowerPct: brandEntry?.ciLowerPct ?? 0,
        brandCiUpperPct: brandEntry?.ciUpperPct ?? 35,
        competitors: compEntries.map((c) => ({
          entityId: c.entityId,
          name: c.name,
          mentionRatePct: c.mentionRatePct,
          ciLowerPct: c.ciLowerPct,
          ciUpperPct: c.ciUpperPct,
          citedSurfaces: c.mentionedSurfaces,
          totalSurfaces: c.totalSurfaces,
        })),
      };
      setTrajectory(appendCompetitorTrajectoryPoint(point));
      setActiveTab('head-to-head');
      void saveCompetitorStateToKG({ headToHead: report, appendTrajectoryPoint: point }).then(
        (kgRes) => {
          if (kgRes.live) setKgPersisted(true);
        },
      );

      setActionBanner({
        kind: 'success',
        text: `Head-to-head Share of Voice evaluated ${report.evaluatedAiSurfaces} live AI surface(s) (${report.excludedFallbackSurfaces} crawl-fallback excluded · ${report.distortionCount} Competitor Distortion alert(s)).`,
      });
    } catch (err) {
      setActionBanner({
        kind: 'warning',
        text: err instanceof Error ? err.message : 'Unable to reach Perception (:9090)',
      });
    } finally {
      setRunningHeadToHead(false);
    }
  };

  const handleAddCompetitor = async (e: React.FormEvent, runProbeNow: boolean) => {
    e.preventDefault();
    setFormError('');

    const cleanName = newName.trim();
    const normalizedUrl = normalizeWebsiteUrl(newWebsite);
    if (!cleanName) {
      setFormError('Please enter the competitor brand name.');
      return;
    }
    if (!normalizedUrl) {
      setFormError('Please enter a valid website domain or URL (e.g. https://rival.com).');
      return;
    }

    const profile: CompetitorProfile = {
      id: `comp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: cleanName,
      website: normalizedUrl,
      industry: newIndustry.trim() || brandCard.industry || 'General',
      ...(newDescription.trim() ? { description: newDescription.trim() } : {}),
      addedAt: new Date().toISOString(),
    };

    const nextList = [profile, ...competitors];
    setCompetitors(nextList);
    saveTrackedCompetitors(nextList);
    void saveCompetitorStateToKG({ competitors: nextList }).then((kgRes) => {
      if (kgRes.live) setKgPersisted(true);
    });

    setNewName('');
    setNewWebsite('');
    setNewIndustry('');
    setNewDescription('');
    setShowAddForm(false);

    if (runProbeNow) {
      await runLiveBenchmark(profile);
    }
  };

  const handleRemoveCompetitor = (id: string) => {
    const nextList = competitors.filter((c) => c.id !== id);
    const nextBenchmarks = { ...cachedSummaries };
    delete nextBenchmarks[id];
    setCompetitors(nextList);
    setCachedSummaries(nextBenchmarks);
    saveTrackedCompetitors(nextList);
    saveCompetitorBenchmarks(nextBenchmarks);
    void saveCompetitorStateToKG({ competitors: nextList, benchmarks: nextBenchmarks }).then(
      (kgRes) => {
        if (kgRes.live) setKgPersisted(true);
      },
    );
    if (expandedDetailId === id) {
      setExpandedDetailId(null);
    }
  };

  const handleExportCsv = () => {
    const csv = buildCompetitorsCsv(brandSummary, competitorRecords);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'engenox-competitors-benchmark.csv';
    link.click();
    URL.revokeObjectURL(url);
  };

  const trackedBenchmarked = competitorRecords.filter((c) => c.status === 'tracking');
  const h2hCompetitors = headToHeadReport
    ? headToHeadReport.entities.filter((e) => !e.isBrand)
    : [];
  const h2hBrand = headToHeadReport?.entities.find((e) => e.isBrand);

  const totalCompMentions =
    h2hCompetitors.length > 0
      ? h2hCompetitors.reduce((acc, c) => acc + c.mentionedSurfaces, 0)
      : trackedBenchmarked.reduce((acc, c) => acc + c.citedSurfaceCount, 0);
  const totalCompSurfaces =
    h2hCompetitors.length > 0
      ? h2hCompetitors.reduce((acc, c) => acc + c.totalSurfaces, 0)
      : trackedBenchmarked.reduce((acc, c) => acc + c.totalSurfacesProbed, 0);
  const compMentionStats = computeMentionRateCi(totalCompMentions, totalCompSurfaces);

  const brandMentionRate =
    h2hBrand !== undefined
      ? h2hBrand.mentionRatePct
      : brandSummary
        ? brandSummary.mentionRatePct
        : null;
  const totalConflicts = competitorRecords.reduce((acc, c) => acc + c.conflictCount, 0);
  const uniqueAdvantages = Array.from(
    new Set(competitorRecords.flatMap((c) => c.schemaAdvantagesOverBrand)),
  );
  const mentionVsBrandDelta =
    brandMentionRate !== null && totalCompSurfaces > 0
      ? Number((compMentionStats.ratePct - brandMentionRate).toFixed(1))
      : null;

  const quickQueryOptions = React.useMemo(() => {
    const defaults = buildDefaultBuyerQueries(
      brandCard,
      competitors.map((c) => c.name),
    );
    return Array.from(new Set([...brandCard.buyerQueries, ...defaults].map((q) => q.trim()).filter(Boolean))).slice(
      0,
      4,
    );
  }, [brandCard, competitors]);

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="text-heading-xl font-bold text-text">Competitors</h1>
            <Badge variant={isPerceptionLive ? 'success' : 'warning'} size="xs">
              {isPerceptionLive ? 'Perception Live (:9090)' : 'Perception Offline'}
            </Badge>
            <Badge variant={kgPersisted ? 'success' : 'outline'} size="xs">
              {kgPersisted ? 'KG Persisted' : 'Local Cache'}
            </Badge>
            <Badge variant={competitors.length === 3 ? 'success' : 'outline'} size="xs">
              Starter Target: {competitors.length}/3 Competitors
            </Badge>
          </div>
          <p className="text-body-sm text-text-muted mt-1">
            Head-to-head Share of Voice on shared buyer queries, mention-rate trajectories with 90% CIs,
            and Schema/llms.txt readiness gaps against{' '}
            <strong className="text-text">{brandCard.name}</strong>.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setShowHowItWorks((v) => !v)}
          >
            <HelpCircle className="h-4 w-4 mr-1.5" />
            How it works
          </Button>
          <Button
            variant="secondary"
            size="sm"
            onClick={handleExportCsv}
            disabled={!brandSummary && competitorRecords.length === 0}
          >
            <Download className="h-4 w-4 mr-1.5" />
            Export CSV
          </Button>
          {competitors.length > 0 && (
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void handleBenchmarkAll()}
              disabled={runningAll || runningEntityId !== null || runningHeadToHead}
            >
              {runningAll ? (
                <Loader2 className="h-4 w-4 mr-1.5 animate-spin" />
              ) : (
                <RefreshCw className="h-4 w-4 mr-1.5" />
              )}
              {runningAll ? 'Benchmarking...' : 'Benchmark All'}
            </Button>
          )}
          <Button
            variant="primary"
            size="sm"
            onClick={() => {
              setShowAddForm((v) => !v);
              setFormError('');
            }}
          >
            <Plus className="h-4 w-4 mr-1.5" />
            Add Competitor
          </Button>
        </div>
      </div>

      {showHowItWorks && (
        <Panel
          variant="outlined"
          density="compact"
          title="How Competitor Tracking Works (F12 + F5 MVP Spec)"
          subtitle="Quantitative competitive pain: prove where rivals show up on buyer queries and your brand doesn't."
          actions={
            <Button variant="ghost" size="xs" onClick={() => setShowHowItWorks(false)}>
              Dismiss
            </Button>
          }
        >
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-body-xs text-text-muted">
            <div className="space-y-1">
              <div className="font-semibold text-text">1. Track 3 Core Competitors</div>
              <p>
                Declare up to 3 rivals in your Brand Card / Competitors list. These feed directly into
                your Atlas Cycle comparison queries and <code>COMPETITOR_DISTORTION</code> detection.
              </p>
            </div>
            <div className="space-y-1">
              <div className="font-semibold text-text">2. Run Shared Buyer Queries</div>
              <p>
                Ask the exact same unbranded buyer question (e.g. best brands in your category) across
                ChatGPT, Perplexity, Gemini, Claude, and Grok to measure head-to-head Share of Voice and 90% CIs.
              </p>
            </div>
            <div className="space-y-1">
              <div className="font-semibold text-text">3. Compare Readiness & Ship Fixes</div>
              <p>
                Crawl competitor sites for JSON-LD schemas and <code>/llms.txt</code> advantages, inspect
                mention trajectories over runs, and generate verified PR interventions to close the gap.
              </p>
            </div>
          </div>
        </Panel>
      )}

      {actionBanner && (
        <div
          className={`rounded-md border px-3 py-2 text-body-xs ${
            actionBanner.kind === 'success'
              ? 'border-success/30 bg-success/10 text-success'
              : 'border-warning/30 bg-warning/10 text-warning'
          }`}
        >
          {actionBanner.text}
        </div>
      )}

      {/* Inline Add Competitor Form */}
      {showAddForm && (
        <Panel
          variant="outlined"
          density="comfortable"
          title="Add Real Competitor for AI Citation Benchmarking"
          subtitle="Runs Perception multi-surface probes (ChatGPT, Perplexity, Gemini, Claude, Grok) + live website AI-readiness crawl."
        >
          <form onSubmit={(e) => void handleAddCompetitor(e, true)} className="space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div className="space-y-1">
                <label htmlFor="competitor-name" className="text-body-xs font-medium text-text">Competitor Name *</label>
                <Input
                  id="competitor-name"
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="e.g., CaratLane"
                  required
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="competitor-website" className="text-body-xs font-medium text-text">Website URL *</label>
                <Input
                  id="competitor-website"
                  value={newWebsite}
                  onChange={(e) => setNewWebsite(e.target.value)}
                  placeholder="https://www.caratlane.com"
                  required
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="competitor-industry" className="text-body-xs font-medium text-text">Industry / Category</label>
                <Input
                  id="competitor-industry"
                  value={newIndustry}
                  onChange={(e) => setNewIndustry(e.target.value)}
                  placeholder={brandCard.industry || 'e.g., D2C Jewellery'}
                />
              </div>
            </div>
            <div className="space-y-1">
              <label htmlFor="competitor-notes" className="text-body-xs font-medium text-text">
                Notes / Focus (optional)
              </label>
              <Input
                id="competitor-notes"
                value={newDescription}
                onChange={(e) => setNewDescription(e.target.value)}
                placeholder="Primary product focus or positioning for accurate homonym disambiguation"
              />
            </div>
            {formError && <p className="text-body-xs text-critical">{formError}</p>}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="submit"
                variant="primary"
                size="sm"
                disabled={runningEntityId !== null}
              >
                {runningEntityId ? (
                  <Loader2 className="h-4 w-4 mr-1.5 animate-spin" />
                ) : (
                  <Play className="h-4 w-4 mr-1.5" />
                )}
                Save & Run Live Benchmark
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={(e) => void handleAddCompetitor(e, false)}
              >
                Save Only
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setShowAddForm(false)}
              >
                Cancel
              </Button>
            </div>
          </form>
        </Panel>
      )}

      {/* Active Brand Card Baseline Strip */}
      <Panel variant="outlined" density="compact">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="space-y-1 min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="brand" size="xs">
                Your Brand Baseline
              </Badge>
              <strong className="text-body-sm text-text">{brandCard.name}</strong>
              <span className="text-body-xs text-text-muted">{brandCard.website}</span>
              <span className="text-body-xs text-text-muted">· {brandCard.industry}</span>
            </div>
            {brandSummary ? (
              <div className="flex flex-wrap items-center gap-3 text-body-xs text-text-muted">
                <span>
                  Visibility:{' '}
                  <strong className="text-text">{brandSummary.visibilityScore}%</strong>
                </span>
                <span>
                  AI Readiness:{' '}
                  <strong className="text-text">
                    {brandSummary.crawl?.overallScore ?? 0}/100
                  </strong>
                </span>
                <span>
                  Live AI Cited:{' '}
                  <strong className="text-text">
                    {brandSummary.liveAiCitedCount}/{brandSummary.liveAiSurfacesProbed} live
                  </strong>
                  {brandSummary.crawlFallbackSurfacesProbed > 0 && (
                    <span className="text-text-muted">
                      {' '}
                      (Crawl Ready: {brandSummary.crawlReadySurfaceCount}/
                      {brandSummary.crawlFallbackSurfacesProbed})
                    </span>
                  )}
                </span>
                <span>
                  Schemas:{' '}
                  <strong className="text-text">
                    {(brandSummary.crawl?.jsonLdTypes ?? []).join(', ') || 'None detected'}
                  </strong>
                </span>
                <span>
                  /llms.txt:{' '}
                  <strong className="text-text">
                    {brandSummary.crawl?.llmsTxtFound ? 'Present' : 'Missing'}
                  </strong>
                </span>
              </div>
            ) : (
              <p className="text-body-xs text-text-muted">
                Click <strong>Benchmark My Brand</strong> to compare your live scores side-by-side
                with competitors.
              </p>
            )}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Button
              variant="secondary"
              size="sm"
              onClick={() =>
                void runLiveBenchmark({
                  id: BRAND_BENCHMARK_KEY,
                  name: brandCard.name,
                  website: brandCard.website,
                  industry: brandCard.industry,
                  description: brandCard.description,
                  isBrand: true,
                })
              }
              disabled={runningEntityId !== null || runningAll || runningHeadToHead}
            >
              {runningEntityId === BRAND_BENCHMARK_KEY ? (
                <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />
              ) : (
                <Play className="h-3.5 w-3.5 mr-1.5" />
              )}
              {brandSummary ? 'Re-benchmark Brand' : 'Benchmark My Brand'}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => (window.location.href = '/brand-card')}
            >
              Edit Brand Card
            </Button>
          </div>
        </div>
      </Panel>

      {/* Shared Buyer-Query Head-to-Head Runner (F12 Spec) */}
      <Panel
        variant="outlined"
        density="compact"
        title="Shared Buyer-Query Head-to-Head Share of Voice"
        subtitle="Ask the exact same category/buyer query across all 5 AI surfaces and measure who gets recommended first."
      >
        <div className="space-y-3">
          <div className="flex flex-col sm:flex-row gap-2">
            <Input
              value={sharedQuery}
              onChange={(e) => setSharedQuery(e.target.value)}
              placeholder={`Who are the best ${brandCard.industry || 'jewellery'} brands right now?`}
              className="flex-1"
              aria-label="Shared buyer query"
            />
            <Button
              type="button"
              variant="primary"
              size="sm"
              onClick={() => void handleRunHeadToHead()}
              disabled={runningHeadToHead || runningAll || runningEntityId !== null}
              className="shrink-0 whitespace-nowrap"
            >
              {runningHeadToHead ? (
                <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />
              ) : (
                <BarChart3 className="h-3.5 w-3.5 mr-1.5" />
              )}
              {runningHeadToHead ? 'Probing 5 Surfaces...' : 'Run Head-to-Head Query'}
            </Button>
          </div>
          {quickQueryOptions.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 text-body-xs">
              <span className="text-text-muted">Quick buyer queries:</span>
              {quickQueryOptions.map((q) => (
                <Button
                  key={q}
                  type="button"
                  variant={sharedQuery.trim() === q ? 'secondary' : 'ghost'}
                  size="xs"
                  onClick={() => setSharedQuery(q)}
                  className="max-w-xs truncate"
                >
                  {q}
                </Button>
              ))}
            </div>
          )}
        </div>
      </Panel>

      {/* Summary Candor Stats (100% live derived — 90% Wilson CIs, never zero-width) */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <CandorStat
          label="Tracked Competitors"
          value={competitors.length}
          unit={` (${trackedBenchmarked.length} live)`}
          honesty="high"
          honestyDetail={[
            `${trackedBenchmarked.length} of ${competitors.length} competitors have live benchmark telemetry (Starter target: 3).`,
          ]}
        />
        <CandorStat
          label="Competitor Mention Rate"
          value={compMentionStats.ratePct}
          unit="%"
          ci={{
            lower: compMentionStats.ciLowerPct,
            upper: compMentionStats.ciUpperPct,
            level: 0.9,
          }}
          {...(mentionVsBrandDelta !== null && mentionVsBrandDelta !== 0
            ? {
                delta: {
                  value: mentionVsBrandDelta,
                  label: 'vs your brand',
                  trend: mentionVsBrandDelta > 0 ? 'up' : 'down',
                },
              }
            : {})}
          honesty={totalCompSurfaces >= 5 ? 'high' : 'medium'}
          honestyDetail={[
            totalCompSurfaces > 0
              ? `Mentioned in ${totalCompMentions}/${totalCompSurfaces} probed surface slots (90% Wilson CI).`
              : 'Run Head-to-Head or competitor probes to compute real mention share with 90% CI.',
          ]}
        />
        <CandorStat
          label={headToHeadReport ? 'Distortion Surfaces' : 'Surface & Crawl Gaps'}
          value={headToHeadReport ? headToHeadReport.distortionCount : totalConflicts}
          honesty={headToHeadReport || trackedBenchmarked.length > 0 ? 'high' : 'medium'}
          honestyDetail={[
            headToHeadReport
              ? `${headToHeadReport.distortionCount} of ${headToHeadReport.totalSurfaces} surfaces recommended competitors while omitting ${brandCard.name}.`
              : 'Sum of uncited/misrepresented surfaces and high/critical crawl findings across tracked competitors.',
          ]}
        />
        <CandorStat
          label="Schema & Readiness Gaps"
          value={uniqueAdvantages.length}
          honesty={brandSummary ? 'high' : 'medium'}
          honestyDetail={[
            uniqueAdvantages.length > 0
              ? `Competitors ship: ${uniqueAdvantages.join(', ')}`
              : brandSummary
                ? 'No competitor schema or /llms.txt advantages detected over your Brand Card.'
                : 'Benchmark your brand and a competitor to compare Schema.org & /llms.txt.',
          ]}
        />
      </div>

      {/* Tabs */}
      {competitors.length === 0 && !headToHeadReport ? (
        <EmptyStates.NoCompetitors
          customPrimaryAction={{
            label: 'Add First Competitor',
            onClick: () => setShowAddForm(true),
          }}
          customSecondaryAction={{
            label: 'See how competitor tracking works',
            onClick: () => setShowHowItWorks((v) => !v),
          }}
        />
      ) : (
        <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v)}>
          <TabsList className="w-full">
            <TabsTrigger value="overview">Entity Audits ({competitors.length})</TabsTrigger>
            <TabsTrigger value="head-to-head">
              Head-to-Head Share of Voice
              {headToHeadReport ? ` (${headToHeadReport.totalSurfaces})` : ''}
            </TabsTrigger>
            <TabsTrigger value="compare">Compare &amp; Trajectory</TabsTrigger>
          </TabsList>

          <TabsContent value="overview" className="mt-6 space-y-4">
            {competitors.length === 0 ? (
              <EmptyStates.NoCompetitors
                customPrimaryAction={{
                  label: 'Add First Competitor',
                  onClick: () => setShowAddForm(true),
                }}
                customSecondaryAction={{
                  label: 'See how competitor tracking works',
                  onClick: () => setShowHowItWorks((v) => !v),
                }}
              />
            ) : (
              competitorRecords.map((comp) => (
                <CompetitorCard
                  key={comp.entityId}
                  competitor={comp}
                  brandCard={brandCard}
                  isRunning={runningEntityId === comp.entityId}
                  isExpanded={expandedDetailId === comp.entityId}
                  onToggleDetail={() =>
                    setExpandedDetailId((curr) =>
                      curr === comp.entityId ? null : comp.entityId,
                    )
                  }
                  onRunProbe={() =>
                    void runLiveBenchmark({
                      id: comp.entityId,
                      name: comp.name,
                      website: comp.website,
                      industry: comp.industry,
                    })
                  }
                  onRemove={() => handleRemoveCompetitor(comp.entityId)}
                />
              ))
            )}
          </TabsContent>

          <TabsContent value="head-to-head" className="mt-6">
            <HeadToHeadTab
              report={headToHeadReport}
              brandName={brandCard.name}
              competitorCount={competitors.length}
              isRunning={runningHeadToHead}
              onRun={() => void handleRunHeadToHead()}
              onAddCompetitor={() => setShowAddForm(true)}
            />
          </TabsContent>

          <TabsContent value="compare" className="mt-6">
            <CompareView
              brandSummary={brandSummary}
              brandCard={brandCard}
              competitors={competitorRecords}
              trajectory={trajectory}
            />
          </TabsContent>
        </Tabs>
      )}
    </div>
  );
}

function CompetitorCard({
  competitor,
  brandCard,
  isRunning,
  isExpanded,
  onToggleDetail,
  onRunProbe,
  onRemove,
}: {
  competitor: EntityBenchmarkRecord;
  brandCard: BrandCardProfile;
  isRunning: boolean;
  isExpanded: boolean;
  onToggleDetail: () => void;
  onRunProbe: () => void;
  onRemove: () => void;
}) {
  const statusConfig = {
    tracking: {
      label: 'Live Tracked',
      color: 'text-success bg-success/10 border-success/20',
      icon: Users,
    },
    pending: {
      label: 'Not Probed Yet',
      color: 'text-warning bg-warning/10 border-warning/20',
      icon: Clock,
    },
    error: {
      label: 'Probe Error',
      color: 'text-critical bg-critical/10 border-critical/20',
      icon: AlertTriangle,
    },
  };

  const config = statusConfig[competitor.status];
  const Icon = config.icon;
  const compareQuery = `Compare ${brandCard.name} vs ${competitor.name}: what are the key differences, capabilities, and authoritative sources?`;

  return (
    <Panel variant="outlined" density="comfortable">
      <PanelSection
        title={
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="h-10 w-10 rounded-lg bg-brand/10 flex items-center justify-center text-brand">
                <Icon className="h-5 w-5" />
              </div>
              <div>
                <h3 className="font-semibold text-text">{competitor.name}</h3>
                <a
                  href={competitor.website}
                  target="_blank"
                  rel="noreferrer noopener"
                  className="text-body-xs text-text-muted hover:underline"
                >
                  {competitor.website}
                </a>
              </div>
            </div>
            <Badge variant="outline" size="xs" className={config.color}>
              <Icon className="h-3 w-3 mr-1" aria-hidden="true" />
              {config.label}
            </Badge>
          </div>
        }
        description={
          <div className="flex flex-wrap items-center gap-4 text-body-xs text-text-muted">
            <span>Industry: {competitor.industry}</span>
            <span>
              Last probed:{' '}
              {competitor.lastProbedAt
                ? new Date(competitor.lastProbedAt).toLocaleString()
                : 'Never'}
            </span>
          </div>
        }
      >
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          <MetricTile
            label="Visibility Score"
            value={competitor.visibilityScore}
            unit="%"
            icon={Target}
          />
          <MetricTile
            label="AI Readiness"
            value={competitor.crawl?.overallScore ?? 0}
            unit="/100"
            icon={Globe}
          />
          <MetricTile
            label="Live AI Cited"
            value={competitor.liveAiCitedCount}
            unit={
              competitor.liveAiSurfacesProbed > 0
                ? `/${competitor.liveAiSurfacesProbed}`
                : ' (0 keys)'
            }
            icon={TrendingUp}
          />
          <MetricTile
            label="Surface & Crawl Gaps"
            value={competitor.conflictCount}
            icon={AlertTriangle}
          />
        </div>

        {(competitor.crawl || competitor.schemaAdvantagesOverBrand.length > 0) && (
          <div className="flex flex-wrap items-center gap-1.5 pt-2 text-body-xs">
            {competitor.crawl && (
              <>
                <span className="text-text-muted">JSON-LD:</span>
                {competitor.crawl.jsonLdTypes.length > 0 ? (
                  competitor.crawl.jsonLdTypes.map((t) => (
                    <Badge key={t} variant="outline" size="xs">
                      {t}
                    </Badge>
                  ))
                ) : (
                  <Badge variant="warning" size="xs">
                    None
                  </Badge>
                )}
                <Badge
                  variant={competitor.crawl.llmsTxtFound ? 'success' : 'outline'}
                  size="xs"
                >
                  {competitor.crawl.llmsTxtFound ? '/llms.txt present' : 'No /llms.txt'}
                </Badge>
              </>
            )}
            {competitor.schemaAdvantagesOverBrand.map((adv) => (
              <Badge key={`adv-${adv}`} variant="warning" size="xs">
                Gap: Competitor has {adv}
              </Badge>
            ))}
          </div>
        )}

        {competitor.error && (
          <p className="text-body-xs text-critical pt-1">{competitor.error}</p>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-4 border-t border-border">
          <div className="flex flex-wrap gap-2">
            <Button
              variant="primary"
              size="sm"
              onClick={onRunProbe}
              disabled={isRunning}
            >
              {isRunning ? (
                <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />
              ) : (
                <Play className="h-3.5 w-3.5 mr-1.5" />
              )}
              {isRunning ? 'Probing...' : 'Run Live Probe'}
            </Button>
            <Button variant="secondary" size="sm" onClick={onToggleDetail}>
              <Eye className="h-3.5 w-3.5 mr-1.5" />
              Detail
              {isExpanded ? (
                <ChevronUp className="h-3.5 w-3.5 ml-1" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5 ml-1" />
              )}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                window.location.href = `/perception?brand=${encodeURIComponent(brandCard.name)}&website=${encodeURIComponent(brandCard.website)}&query=${encodeURIComponent(compareQuery)}`;
              }}
            >
              <Search className="h-3.5 w-3.5 mr-1.5" />
              Compare Queries
            </Button>
          </div>
          <Button variant="ghost" size="sm" onClick={onRemove}>
            <Trash2 className="h-3.5 w-3.5 mr-1 text-text-muted" />
            Remove
          </Button>
        </div>

        {/* Inline Detail Breakdown (replaces broken /competitors/[id] 404) */}
        {isExpanded && (
          <div className="mt-4 pt-4 border-t border-border space-y-3">
            <h4 className="text-body-sm font-semibold text-text">
              Per-Surface AI Evidence & Crawler Access
            </h4>
            {Object.keys(competitor.surfaces).length === 0 ? (
              <p className="text-body-xs text-text-muted">
                No surface probes recorded yet. Click <strong>Run Live Probe</strong> above to
                query ChatGPT, Perplexity, Gemini, Claude, and Grok.
              </p>
            ) : (
              <div className="divide-y divide-border rounded-md border border-border bg-surface-muted/30">
                {CANONICAL_SURFACES.map((surface) => {
                  const s = competitor.surfaces[surface];
                  if (!s) return null;
                  return (
                    <div key={surface} className="p-3 space-y-1 text-body-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <Badge variant="outline" size="xs">
                            {surface}
                          </Badge>
                          {s.mode !== 'live_api' ? (
                            <Badge variant={s.crawlReady ? 'outline' : 'warning'} size="xs">
                              {s.crawlReady
                                ? 'Crawl Ready (Excluded from AI %)'
                                : 'Crawl Gap / Blocked'}
                            </Badge>
                          ) : s.cited ? (
                            <span className="inline-flex items-center gap-1 text-success">
                              <CheckCircle2 className="h-3.5 w-3.5" /> Cited
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-warning">
                              <XCircle className="h-3.5 w-3.5" /> Uncited
                            </span>
                          )}
                          <Badge variant={stanceBadgeVariant(s.stance)} size="xs">
                            {s.stance}
                          </Badge>
                          <span className="font-mono text-text-muted">
                            {Math.round(s.confidence * 100)}%
                          </span>
                        </div>
                        {typeof s.latencyMs === 'number' && (
                          <span className="font-mono text-text-muted">{s.latencyMs}ms</span>
                        )}
                      </div>
                      {s.answerSnippet && (
                        <p className="text-text-muted line-clamp-2">{s.answerSnippet}</p>
                      )}
                      {s.stanceReason && (
                        <p className="text-[11px] text-text-muted">
                          Stance basis: {s.stanceReason}
                        </p>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
            {competitor.crawl && (
              <div className="text-body-xs text-text-muted flex flex-wrap gap-3">
                <span>
                  Pages crawled: <strong className="text-text">{competitor.crawl.pagesCrawled}</strong>
                </span>
                <span>
                  Allowed bots:{' '}
                  <strong className="text-text">
                    {competitor.crawl.allowedBots.join(', ') || 'None'}
                  </strong>
                </span>
                {competitor.crawl.blockedBots.length > 0 && (
                  <span className="text-warning">
                    Blocked bots: {competitor.crawl.blockedBots.join(', ')}
                  </span>
                )}
              </div>
            )}
          </div>
        )}
      </PanelSection>
    </Panel>
  );
}

function MetricTile({
  label,
  value,
  unit,
  icon: Icon,
}: {
  label: string;
  value: number;
  unit?: string;
  icon: React.ElementType;
}) {
  return (
    <div className="p-4 bg-surface-muted/50 rounded-lg border border-border/50">
      <div className="flex items-center gap-2 mb-2">
        <Icon className="h-4 w-4 text-text-muted" />
        <span className="text-body-xs text-text-muted">{label}</span>
      </div>
      <div className="flex items-baseline gap-1">
        <span className="text-heading-sm font-bold text-text">{value}</span>
        {unit && <span className="text-body-sm text-text-muted">{unit}</span>}
      </div>
    </div>
  );
}

const TRAJECTORY_COLORS = ['#0f766e', '#d97706', '#2563eb', '#dc2626', '#7c3aed'];

function HeadToHeadTab({
  report,
  brandName,
  competitorCount,
  isRunning,
  onRun,
  onAddCompetitor,
}: {
  report: HeadToHeadReport | null;
  brandName: string;
  competitorCount: number;
  isRunning: boolean;
  onRun: () => void;
  onAddCompetitor: () => void;
}) {
  if (!report) {
    return (
      <Panel
        variant="outlined"
        density="comfortable"
        title="Head-to-Head Share of Voice"
        subtitle="Run the shared buyer query bar above to probe all 5 AI surfaces once and score Your Brand vs. Competitors head-to-head."
      >
        <div className="flex flex-wrap items-center gap-3 py-2">
          <Button type="button" variant="primary" size="sm" onClick={onRun} disabled={isRunning}>
            {isRunning ? (
              <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />
            ) : (
              <BarChart3 className="h-3.5 w-3.5 mr-1.5" />
            )}
            Run Head-to-Head Query Now
          </Button>
          {competitorCount === 0 && (
            <Button type="button" variant="secondary" size="sm" onClick={onAddCompetitor}>
              <Plus className="h-3.5 w-3.5 mr-1.5" />
              Add Competitors First
            </Button>
          )}
        </div>
      </Panel>
    );
  }

  return (
    <div className="space-y-6">
      <Panel
        variant="outlined"
        density="comfortable"
        title="Head-to-Head Share of Voice Ranking"
        subtitle={`Query: "${report.query}" · Ran ${new Date(report.ranAt).toLocaleString()} · ${report.evaluatedAiSurfaces} Live AI surface(s) evaluated (${report.excludedFallbackSurfaces} crawl-fallback excluded)`}
        actions={
          <Badge
            variant={report.distortionCount > 0 ? 'warning' : 'success'}
            size="xs"
          >
            {report.distortionCount > 0
              ? `${report.distortionCount} Competitor Distortion Surface(s)`
              : `0 Distortion Alerts`}
          </Badge>
        }
      >
        <div className="overflow-x-auto">
          <table className="w-full text-body-sm">
            <thead>
              <tr className="text-left text-body-xs text-text-muted border-b border-border">
                <th className="pb-2 pr-4 font-medium">Entity</th>
                <th className="pb-2 pr-4 font-medium text-center">Mention Rate</th>
                <th className="pb-2 pr-4 font-medium text-center">90% Wilson CI</th>
                <th className="pb-2 pr-4 font-medium text-center">Surfaces Mentioned</th>
                <th className="pb-2 pr-4 font-medium text-center">Domain Citations</th>
                <th className="pb-2 pr-4 font-medium text-center">Avg Rank</th>
              </tr>
            </thead>
            <tbody>
              {report.entities.map((ent) => (
                <tr key={ent.entityId} className="border-b border-border/50 last:border-b-0">
                  <td className="py-3 pr-4">
                    <div className="flex items-center gap-2">
                      <span className="font-semibold text-text">{ent.name}</span>
                      {ent.isBrand ? (
                        <Badge variant="brand" size="xs">
                          Your Brand
                        </Badge>
                      ) : (
                        <Badge variant="outline" size="xs">
                          Competitor
                        </Badge>
                      )}
                    </div>
                  </td>
                  <td className="py-3 pr-4 text-center font-bold text-text">
                    {ent.mentionRatePct}%
                  </td>
                  <td className="py-3 pr-4 text-center font-mono text-body-xs text-text-muted">
                    [{ent.ciLowerPct}%, {ent.ciUpperPct}%]
                  </td>
                  <td className="py-3 pr-4 text-center text-text">
                    {ent.mentionedSurfaces}/{ent.totalSurfaces}
                  </td>
                  <td className="py-3 pr-4 text-center text-text">
                    {ent.domainCitedSurfaces}/{ent.totalSurfaces}
                  </td>
                  <td className="py-3 pr-4 text-center font-mono text-text-muted">
                    {ent.avgRank !== null ? `#${ent.avgRank}` : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>

      <Panel
        variant="outlined"
        density="comfortable"
        title="Per-Surface Mention Order & Competitor Distortion"
        subtitle={`Shows exact recommendation order per AI engine and flags surfaces where competitors show up without ${brandName}.`}
      >
        <div className="divide-y divide-border rounded-md border border-border">
          {report.surfaces.map((surf) => (
            <div key={surf.surface} className="p-4 space-y-2 text-body-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="outline" size="xs">
                    {surf.surface}
                  </Badge>
                  <Badge
                    variant={surf.mode === 'live_api' ? 'success' : 'warning'}
                    size="xs"
                  >
                    {surf.mode === 'live_api' ? 'Live AI' : 'Web-Grounded Fallback'}
                  </Badge>
                  {surf.excludedFromAiMetrics ? (
                    <Badge variant="outline" size="xs">
                      Crawl Fallback Only — Excluded from AI Share of Voice (add provider API key)
                    </Badge>
                  ) : surf.competitorDistortion ? (
                    <Badge variant="critical" size="xs">
                      COMPETITOR_DISTORTION (Competitor wins, {brandName} omitted)
                    </Badge>
                  ) : surf.brandMentioned ? (
                    <Badge variant="success" size="xs">
                      {brandName} Mentioned
                    </Badge>
                  ) : (
                    <Badge variant="warning" size="xs">
                      Neither Brand Nor Tracked Rivals Mentioned
                    </Badge>
                  )}
                </div>
                {typeof surf.latencyMs === 'number' && (
                  <span className="font-mono text-text-muted">{surf.latencyMs}ms</span>
                )}
              </div>

              {surf.mentionedOrder.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-text-muted">Mention order:</span>
                  {surf.mentionedOrder.map((m) => (
                    <Badge
                      key={`${surf.surface}-${m.entityId}`}
                      variant={m.isBrand ? 'brand' : 'outline'}
                      size="xs"
                    >
                      #{m.rank} {m.name}
                      {m.domainCited ? ' (cited)' : ''}
                    </Badge>
                  ))}
                </div>
              )}

              {surf.answerSnippet && (
                <p className="text-text-muted line-clamp-3">{surf.answerSnippet}</p>
              )}

              {surf.competitorDistortion && (
                <div className="pt-1">
                  <a
                    href="/conflicts"
                    className="text-brand hover:underline font-medium inline-flex items-center gap-1"
                  >
                    Inspect &amp; resolve this Competitor Distortion conflict →
                  </a>
                </div>
              )}
            </div>
          ))}
        </div>
      </Panel>
    </div>
  );
}

function CompareView({
  brandSummary,
  brandCard,
  competitors,
  trajectory,
}: {
  brandSummary: EntityBenchmarkRecord | null;
  brandCard: BrandCardProfile;
  competitors: EntityBenchmarkRecord[];
  trajectory: CompetitorTrajectoryPoint[];
}) {
  const columns: Array<{ role: string; rec: EntityBenchmarkRecord }> = [];
  if (brandSummary) {
    columns.push({ role: 'Your Brand', rec: brandSummary });
  }
  for (const c of competitors) {
    if (c.status === 'tracking') {
      columns.push({ role: 'Competitor', rec: c });
    }
  }

  const allAdvantages = Array.from(
    new Set(competitors.flatMap((c) => c.schemaAdvantagesOverBrand)),
  );

  // Build trajectory series: Your Brand + tracked competitors across saved runs
  const trajectorySeries = React.useMemo(() => {
    if (trajectory.length === 0) return [];
    const seriesList: Array<{
      id: string;
      name: string;
      color: string;
      isBrand: boolean;
      values: Array<number | null>;
    }> = [
      {
        id: '__brand__',
        name: `${brandCard.name} (Your Brand)`,
        color: TRAJECTORY_COLORS[0]!,
        isBrand: true,
        values: trajectory.map((pt) => pt.brandMentionRatePct),
      },
    ];
    competitors.slice(0, 4).forEach((comp, idx) => {
      seriesList.push({
        id: comp.entityId,
        name: comp.name,
        color: TRAJECTORY_COLORS[(idx + 1) % TRAJECTORY_COLORS.length]!,
        isBrand: false,
        values: trajectory.map((pt) => {
          const found = pt.competitors.find(
            (c) =>
              c.entityId === comp.entityId ||
              c.name.toLowerCase() === comp.name.toLowerCase(),
          );
          return found ? found.mentionRatePct : null;
        }),
      });
    });
    return seriesList;
  }, [trajectory, brandCard.name, competitors]);

  return (
    <div className="space-y-6">
      <Panel variant="outlined" density="comfortable">
        <PanelSection
          title="Side-by-Side AI Mention Rate & Crawl Readiness Comparison"
          description={`Real measured comparison between ${brandCard.name} and your benchmarked competitors`}
        >
          {columns.length < 2 ? (
            <EmptyStates.NoCompetitors
              customTitle="Benchmark Your Brand + At Least 1 Competitor"
              customDescription="Run Benchmark My Brand and Run Live Probe on a competitor to view real side-by-side citations, readiness scores, and schema gaps."
            />
          ) : (
            <div className="space-y-6">
              {/* Comparison table */}
              <div className="overflow-x-auto">
                <table className="w-full text-body-sm">
                  <thead>
                    <tr className="text-left text-body-xs text-text-muted border-b border-border">
                      <th className="pb-2 pr-4 font-medium w-48">Metric</th>
                      {columns.map(({ role, rec }) => (
                        <th key={rec.entityId} className="pb-2 pr-4 font-medium text-center">
                          <div className="text-text font-semibold">{rec.name}</div>
                          <div className="text-[11px] text-text-muted">{role}</div>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    <tr className="border-b border-border/50">
                      <td className="py-3 pr-4 font-medium text-text">Mention Rate (90% CI)</td>
                      {columns.map(({ rec }) => (
                        <td key={rec.entityId} className="py-3 pr-4 text-center">
                          <div className="font-bold text-text">{rec.mentionRatePct}%</div>
                          <div className="font-mono text-[11px] text-text-muted">
                            [{rec.mentionCiLowerPct}%, {rec.mentionCiUpperPct}%]
                          </div>
                        </td>
                      ))}
                    </tr>
                    <tr className="border-b border-border/50">
                      <td className="py-3 pr-4 font-medium text-text">AI Readiness (/100)</td>
                      {columns.map(({ rec }) => (
                        <td key={rec.entityId} className="py-3 pr-4 text-center font-bold text-text">
                          {rec.crawl?.overallScore ?? 0}/100
                        </td>
                      ))}
                    </tr>
                    <tr className="border-b border-border/50">
                      <td className="py-3 pr-4 font-medium text-text">Cited AI Surfaces</td>
                      {columns.map(({ rec }) => (
                        <td key={rec.entityId} className="py-3 pr-4 text-center font-semibold text-text">
                          {rec.citedSurfaceCount}/{rec.totalSurfacesProbed || 5}
                        </td>
                      ))}
                    </tr>
                    <tr className="border-b border-border/50">
                      <td className="py-3 pr-4 font-medium text-text">Avg Confidence</td>
                      {columns.map(({ rec }) => (
                        <td key={rec.entityId} className="py-3 pr-4 text-center text-text">
                          {Math.round(rec.avgConfidence * 100)}%
                        </td>
                      ))}
                    </tr>
                    <tr className="border-b border-border/50">
                      <td className="py-3 pr-4 font-medium text-text">JSON-LD Schemas</td>
                      {columns.map(({ rec }) => (
                        <td key={rec.entityId} className="py-3 pr-4 text-center text-body-xs text-text-muted">
                          {(rec.crawl?.jsonLdTypes ?? []).join(', ') || 'None'}
                        </td>
                      ))}
                    </tr>
                    <tr className="border-b border-border/50">
                      <td className="py-3 pr-4 font-medium text-text">/llms.txt Support</td>
                      {columns.map(({ rec }) => (
                        <td key={rec.entityId} className="py-3 pr-4 text-center">
                          <Badge
                            variant={rec.crawl?.llmsTxtFound ? 'success' : 'outline'}
                            size="xs"
                          >
                            {rec.crawl?.llmsTxtFound ? 'Present' : 'Missing'}
                          </Badge>
                        </td>
                      ))}
                    </tr>
                    <tr>
                      <td className="py-3 pr-4 font-medium text-text">Surface &amp; Crawl Gaps</td>
                      {columns.map(({ rec }) => (
                        <td key={rec.entityId} className="py-3 pr-4 text-center font-semibold text-text">
                          {rec.conflictCount}
                        </td>
                      ))}
                    </tr>
                  </tbody>
                </table>
              </div>

              {/* Real per-surface comparison */}
              <div className="pt-4 border-t border-border">
                <h4 className="text-body-sm font-medium text-text mb-4">
                  Measured Per-Surface Comparison
                </h4>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
                  {CANONICAL_SURFACES.map((surface) => (
                    <div
                      key={surface}
                      className="p-3.5 bg-surface-muted/50 rounded-lg border border-border/50 space-y-2"
                    >
                      <div className="text-body-sm font-bold text-brand text-center">
                        {surface}
                      </div>
                      <div className="space-y-2 text-body-xs">
                        {columns.map(({ role, rec }) => {
                          const s = rec.surfaces[surface];
                          return (
                            <div
                              key={`${surface}-${rec.entityId}`}
                              className="border-t border-border/40 pt-1.5 space-y-0.5"
                            >
                              <div className="flex items-center justify-between gap-1">
                                <span className="truncate font-medium text-text">
                                  {rec.name}
                                  {role === 'Your Brand' ? ' ★' : ''}
                                </span>
                                <span className="font-mono text-text-muted">
                                  {s ? `${Math.round(s.confidence * 100)}%` : '—'}
                                </span>
                              </div>
                              {s && (
                                <div className="flex items-center justify-between gap-1">
                                  <span className={s.cited ? 'text-success' : 'text-warning'}>
                                    {s.cited ? 'Cited' : 'Uncited'}
                                  </span>
                                  <Badge variant={stanceBadgeVariant(s.stance)} size="xs">
                                    {s.stance}
                                  </Badge>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {/* F5 AI-Readiness Gap List */}
              {allAdvantages.length > 0 && (
                <div className="rounded-md border border-warning/30 bg-warning/10 p-4 space-y-2">
                  <div className="flex items-center gap-2 text-body-sm font-semibold text-warning">
                    <Sparkles className="h-4 w-4" />
                    Actionable Gaps Detected Against Competitors
                  </div>
                  <p className="text-body-xs text-text-muted">
                    Tracked competitors publish structured metadata missing on{' '}
                    <strong className="text-text">{brandCard.website}</strong>:{' '}
                    <strong className="text-text">{allAdvantages.join(', ')}</strong>. Fix these
                    from Conflicts or run an Atlas Cycle to stage Co-Pilot PRs.
                  </p>
                  <div className="flex flex-wrap gap-2 pt-1">
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => (window.location.href = '/conflicts')}
                    >
                      Inspect Conflicts
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => (window.location.href = '/dashboard')}
                    >
                      Run Atlas Cycle
                    </Button>
                  </div>
                </div>
              )}
            </div>
          )}
        </PanelSection>
      </Panel>

      {/* F12 Mention-Rate Trajectory Over Time */}
      <Panel
        variant="outlined"
        density="comfortable"
        title="Mention-Rate Trajectory Over Runs"
        subtitle="Chronological surface mention-rate checkpoints (with 90% finite-sample CIs) across your Head-to-Head and Benchmark All runs."
      >
        {trajectory.length === 0 ? (
          <p className="text-body-xs text-text-muted">
            No trajectory checkpoints recorded yet. Run a <strong>Head-to-Head Query</strong> or{' '}
            <strong>Benchmark All</strong> to record your first baseline point.
          </p>
        ) : (
          <div className="space-y-4">
            {trajectory.length === 1 && (
              <p className="text-body-xs text-text-muted">
                Preliminary baseline recorded (1 run) — run additional cycles or head-to-head
                queries to trace trajectory slope over time.
              </p>
            )}

            {/* Legend */}
            <div className="flex flex-wrap gap-3 text-body-xs">
              {trajectorySeries.map((s) => (
                <div key={s.id} className="inline-flex items-center gap-1.5">
                  <span
                    className="inline-block h-2.5 w-2.5 rounded-full"
                    style={{ backgroundColor: s.color }}
                  />
                  <span className={s.isBrand ? 'font-semibold text-text' : 'text-text-muted'}>
                    {s.name}
                  </span>
                </div>
              ))}
            </div>

            {/* Responsive SVG trajectory plot */}
            <div className="rounded-md border border-border bg-surface-muted/20 p-3 overflow-x-auto">
              <svg
                viewBox="0 0 640 180"
                className="w-full max-w-2xl h-44"
                role="img"
                aria-label="Competitor mention-rate trajectory chart"
              >
                {[0, 25, 50, 75, 100].map((pct) => {
                  const y = 150 - (pct / 100) * 130;
                  return (
                    <g key={pct}>
                      <line
                        x1={40}
                        y1={y}
                        x2={620}
                        y2={y}
                        stroke="currentColor"
                        strokeOpacity={0.12}
                        strokeDasharray="3 3"
                      />
                      <text
                        x={6}
                        y={y + 4}
                        fontSize="10"
                        fill="currentColor"
                        fillOpacity={0.6}
                      >
                        {pct}%
                      </text>
                    </g>
                  );
                })}
                {trajectorySeries.map((series) => {
                  const coords = series.values
                    .map((v, idx) => {
                      if (v === null) return null;
                      const x =
                        trajectory.length === 1
                          ? 330
                          : 40 + (idx / (trajectory.length - 1)) * 580;
                      const y = 150 - (Math.max(0, Math.min(100, v)) / 100) * 130;
                      return { x, y, v };
                    })
                    .filter((pt): pt is { x: number; y: number; v: number } => pt !== null);

                  const pathData = coords
                    .map((pt, i) => `${i === 0 ? 'M' : 'L'} ${pt.x} ${pt.y}`)
                    .join(' ');

                  return (
                    <g key={series.id}>
                      {coords.length >= 2 && (
                        <path
                          d={pathData}
                          fill="none"
                          stroke={series.color}
                          strokeWidth={series.isBrand ? 2.5 : 1.75}
                        />
                      )}
                      {coords.map((pt) => (
                        <circle
                          key={`${series.id}-pt-${pt.x}-${pt.y}`}
                          cx={pt.x}
                          cy={pt.y}
                          r={series.isBrand ? 4 : 3}
                          fill={series.color}
                        />
                      ))}
                    </g>
                  );
                })}
              </svg>
            </div>

            {/* Run history table */}
            <div className="overflow-x-auto">
              <table className="w-full text-body-xs">
                <thead>
                  <tr className="text-left text-text-muted border-b border-border">
                    <th className="pb-2 pr-3 font-medium">Run Time</th>
                    <th className="pb-2 pr-3 font-medium">Mode / Query</th>
                    <th className="pb-2 pr-3 font-medium text-center">{brandCard.name}</th>
                    {competitors.slice(0, 3).map((c) => (
                      <th key={c.entityId} className="pb-2 pr-3 font-medium text-center">
                        {c.name}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {[...trajectory].reverse().slice(0, 8).map((pt) => (
                    <tr key={pt.id} className="border-b border-border/40 last:border-b-0">
                      <td className="py-2 pr-3 text-text-muted whitespace-nowrap">
                        {new Date(pt.recordedAt).toLocaleString()}
                      </td>
                      <td className="py-2 pr-3 text-text max-w-xs truncate">{pt.query}</td>
                      <td className="py-2 pr-3 text-center font-mono text-text">
                        {pt.brandMentionRatePct}% [{pt.brandCiLowerPct}–{pt.brandCiUpperPct}%]
                      </td>
                      {competitors.slice(0, 3).map((c) => {
                        const match = pt.competitors.find(
                          (pc) =>
                            pc.entityId === c.entityId ||
                            pc.name.toLowerCase() === c.name.toLowerCase(),
                        );
                        return (
                          <td
                            key={`${pt.id}-${c.entityId}`}
                            className="py-2 pr-3 text-center font-mono text-text-muted"
                          >
                            {match
                              ? `${match.mentionRatePct}% [${match.ciLowerPct}–${match.ciUpperPct}%]`
                              : '—'}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </Panel>
    </div>
  );
}

export default function CompetitorsPage() {
  return (
    <Suspense
      fallback={<div className="h-64 animate-pulse bg-surface-muted/50 rounded-lg" />}
    >
      <CompetitorsContent />
    </Suspense>
  );
}
