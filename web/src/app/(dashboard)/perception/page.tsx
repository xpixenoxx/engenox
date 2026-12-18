// web/src/app/(dashboard)/perception/page.tsx
// Perception Workbench — live multi-surface AI probing and observation history via /api/perception.

'use client';

import * as React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Badge,
  Button,
  CandorStat,
  EmptyStates,
  Panel,
} from '@engenox/design-system';
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  ExternalLink,
  Globe,
  Loader2,
  Play,
  RefreshCw,
  Search,
  ShieldAlert,
  Square,
  XCircle,
} from 'lucide-react';
import { DEFAULT_BRAND_CARD, fetchBrandCardFromKG, loadBrandCard } from '@/lib/brand-card-storage';
import { fetchCompetitorStateFromKG, loadTrackedCompetitors } from '@/lib/competitor-benchmark';
import { selectLatestCycleProbes } from '@/lib/probe-window';

interface CrawlScoreMetrics {
  evaluatedPages: number;
  indexablePages: number;
  noIndexPages?: number;
  sitemapNoIndexPages?: number;
  brokenPages?: number;
  rateLimitedPages?: number;
  thinPages?: number;
  slowPages?: number;
  redirectChainPages?: number;
  allowedAiBots: number;
  totalAiBots: number;
  pagesWithJsonLd: number;
  jsonLdErrorPages?: number;
  hasPrimaryEntity: boolean;
  hasEntityDescription: boolean;
  hasSameAs: boolean;
  pagesWithTitle: number;
  pagesWithMetaDesc: number;
  pagesWithCanonical: number;
  pagesWithH1: number;
  pagesWithOpenGraph: number;
  duplicateTitlePages?: number;
  avgLatencyMs?: number;
}

interface CrawlScoreBreakdown {
  overall: number;
  crawlability: number;
  structuredData: number;
  metadata: number;
  technicalHealth: number;
  metrics?: CrawlScoreMetrics;
}

interface BotAccessResult {
  bot: string;
  allowed: boolean;
  matchedRule?: string;
}

interface CrawlRobotsReport {
  found: boolean;
  url: string;
  statusCode?: number;
  crawlDelaySec?: number;
  sitemaps?: string[];
  botAccess: BotAccessResult[];
}

interface CrawlLlmsTxtReport {
  found: boolean;
  url: string;
  statusCode?: number;
  title?: string;
  summary?: string;
  linkCount: number;
  links?: string[];
  soft404: boolean;
  reason?: string;
}

interface CrawlSitemapReport {
  found: boolean;
  urls?: string[];
  discoveredPages: number;
}

interface CrawledJSONLDEntity {
  types?: string[];
  name?: string;
  legalName?: string;
  url?: string;
  description?: string;
  sameAs?: string[];
  foundingDate?: string;
  founders?: string[];
  address?: string;
  industry?: string;
  numberOfEmployees?: string;
}

interface CrawlFinding {
  code: string;
  severity: string;
  category: string;
  conflictType: string;
  url: string;
  title: string;
  detail: string;
  recommendation: string;
}

interface CrawledPageResult {
  url: string;
  finalUrl: string;
  statusCode: number;
  contentType?: string;
  depth?: number;
  fromCache?: boolean;
  latencyMs: number;
  redirectCount?: number;
  rateLimited?: boolean;
  retryCount?: number;
  title?: string;
  metaDescription?: string;
  canonicalUrl?: string;
  canonicalStatus: string;
  metaRobots?: string;
  xRobotsTag?: string;
  noIndex?: boolean;
  noFollow?: boolean;
  h1s?: string[];
  h2Count?: number;
  wordCount: number;
  textSnippet?: string;
  internalLinks?: number;
  externalLinks?: number;
  openGraph?: Record<string, string>;
  jsonLdTypes?: string[];
  jsonLdEntities?: CrawledJSONLDEntity[];
  jsonLdErrors?: string[];
  error?: string;
}

interface CrawlReport {
  targetUrl: string;
  crawledAt: string;
  durationMs: number;
  pagesCrawled: number;
  cachedPages?: number;
  discoveredCount?: number;
  crawlAll?: boolean;
  truncatedReason?: string;
  score: CrawlScoreBreakdown;
  robots: CrawlRobotsReport;
  llmsTxt: CrawlLlmsTxtReport;
  sitemap: CrawlSitemapReport;
  pages: CrawledPageResult[];
  findings: CrawlFinding[];
}

interface CrawlProgressEvent {
  phase:
    | 'started'
    | 'robots_done'
    | 'llms_done'
    | 'sitemap_done'
    | 'page_crawled'
    | 'backoff'
    | 'complete'
    | 'error';
  targetUrl?: string;
  maxPages?: number;
  crawlAll?: boolean;
  maxDepth?: number;
  crawledCount?: number;
  queuedCount?: number;
  discoveredCount?: number;
  elapsedMs?: number;
  message?: string;
  robots?: CrawlRobotsReport;
  llmsTxt?: CrawlLlmsTxtReport;
  sitemap?: CrawlSitemapReport;
  score?: CrawlScoreBreakdown;
  page?: CrawledPageResult;
  report?: CrawlReport;
  error?: string;
}

type CrawledPageFilter = 'all' | 'ok' | 'issues' | 'broken' | 'throttled';

const CRAWL_TABLE_PAGE_SIZE = 50;

function formatCrawlDuration(ms: number): string {
  if (ms >= 10000) {
    return `${(ms / 1000).toFixed(1)}s`;
  }
  return `${Math.max(0, Math.round(ms))}ms`;
}

function pageHasMetadataOrThinIssue(pg: CrawledPageResult): boolean {
  if (pg.statusCode < 200 || pg.statusCode >= 300 || pg.error) return false;
  if (pg.noIndex) {
    return pg.depth === 0;
  }
  return (
    !pg.title ||
    !pg.metaDescription ||
    pg.canonicalStatus === 'missing' ||
    !pg.h1s ||
    pg.h1s.length === 0 ||
    pg.wordCount < 50 ||
    Boolean(pg.jsonLdErrors && pg.jsonLdErrors.length > 0)
  );
}

function normalizeCrawlTargetInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    return trimmed;
  }
  return `https://${trimmed.replace(/^\/+/, '')}`;
}

interface ProbeObservation {
  id?: string;
  cycleId?: string;
  surface?: string;
  mode?: string;
  modelId?: string;
  query?: string;
  brandName?: string;
  brandWebsite?: string;
  answerSnippet?: string;
  cited?: boolean;
  brandDomainCited?: boolean;
  citedSources?: string[];
  crawlReady?: boolean;
  matchedUrls?: string[];
  stance?: string;
  entityResolved?: boolean;
  stanceReason?: string;
  stanceDistribution?: Record<string, number>;
  sampleCount?: number;
  confidence?: number;
  ciLower?: number;
  ciUpper?: number;
  matchedTopics?: string[];
  missingTopics?: string[];
  consentStatus?: string;
  identificationStrategy?: string;
  extractStatus?: string;
  extractModelId?: string;
  extractGrounded?: boolean;
  kgNodeIds?: string[];
  conflictId?: string;
  conflictType?: string;
  latencyMs?: number;
  observedAt?: string;
}

const SURFACES = ['ALL', 'CHATGPT', 'PERPLEXITY', 'GEMINI', 'CLAUDE', 'GROK'] as const;

const QUERY_TEMPLATES: {
  label: string;
  build: (brand: string, industry: string) => string;
}[] = [
  {
    label: 'Service / Category',
    build: (_b, ind) =>
      `Who are the best ${ind || 'software'} companies and brands right now?`,
  },
  {
    label: 'Overview',
    build: (b) => `What does ${b} do and what are its core products and capabilities?`,
  },
  { label: 'Pricing', build: (b) => `What are the pricing plans for ${b}?` },
  {
    label: 'Security & Compliance',
    build: (b) => `Is ${b} secure and what compliance certifications does it have?`,
  },
  {
    label: 'Competitors',
    build: (b) => `What are the best alternatives to ${b} and how do they compare?`,
  },
];

function overviewQuery(brand: string): string {
  return `What does ${brand} do and what are its core products and capabilities?`;
}

function modeLabel(mode?: string): string {
  if (mode === 'live_api') return 'Live API';
  if (mode === 'live_web_grounded') return 'Web-Grounded';
  if (mode === 'local_fallback') return 'Local Fallback';
  return mode ?? '';
}

const FALLBACK_PROBES: ProbeObservation[] = [
  {
    id: 'probe-baseline-1',
    surface: 'CHATGPT',
    query: 'What are the pricing tiers and SOC 2 compliance status for Acme Cloud?',
    answerSnippet: 'Acme Cloud offers Starter ($29/mo) and Enterprise plans with SOC 2 Type II certification.',
    cited: true,
    confidence: 0.91,
    observedAt: 'Baseline fixture',
  },
  {
    id: 'probe-baseline-2',
    surface: 'PERPLEXITY',
    query: 'Does Acme Cloud support HIPAA Business Associate Agreements?',
    answerSnippet: 'Documentation does not explicitly confirm HIPAA BAA availability on standard tiers.',
    cited: false,
    confidence: 0.64,
    observedAt: 'Baseline fixture',
  },
];

export default function PerceptionPage() {
  const queryClient = useQueryClient();
  const [selectedSurface, setSelectedSurface] = React.useState<(typeof SURFACES)[number]>('CHATGPT');
  const [historyScope, setHistoryScope] = React.useState<'latest' | 'all'>('latest');
  const [searchTerm, setSearchTerm] = React.useState('');
  const [crawlUrl, setCrawlUrl] = React.useState<string>(DEFAULT_BRAND_CARD.website);
  const [crawlMaxPages, setCrawlMaxPages] = React.useState<number>(10);
  const [crawlMaxDepth, setCrawlMaxDepth] = React.useState<number>(2);
  const [brandName, setBrandName] = React.useState<string>(DEFAULT_BRAND_CARD.name);
  const [brandWebsite, setBrandWebsite] = React.useState<string>(DEFAULT_BRAND_CARD.website);
  const [brandIndustry, setBrandIndustry] = React.useState<string>(DEFAULT_BRAND_CARD.industry);
  const [probeSamples, setProbeSamples] = React.useState<number>(1);
  const [probeQuery, setProbeQuery] = React.useState<string>(
    overviewQuery(DEFAULT_BRAND_CARD.name),
  );

  React.useEffect(() => {
    let active = true;
    const applyBrand = (brand: ReturnType<typeof loadBrandCard>) => {
      const params =
        typeof window !== 'undefined'
          ? new URLSearchParams(window.location.search)
          : new URLSearchParams();
      const paramBrand = params.get('brand')?.trim() ?? '';
      const paramWebsite = params.get('website')?.trim() ?? '';
      const paramQuery = params.get('query')?.trim() ?? '';

      const resolvedName = paramBrand || brand.name;
      const resolvedWebsite = paramWebsite || brand.website;

      if (resolvedWebsite) {
        setCrawlUrl(resolvedWebsite);
        setBrandWebsite(resolvedWebsite);
      }
      if (brand.industry) {
        setBrandIndustry(brand.industry);
      }
      if (resolvedName) {
        setBrandName(resolvedName);
        setProbeQuery(paramQuery || overviewQuery(resolvedName));
      } else if (paramQuery) {
        setProbeQuery(paramQuery);
      }
    };

    applyBrand(loadBrandCard());
    void Promise.all([fetchBrandCardFromKG(), fetchCompetitorStateFromKG()]).then(([cardRes]) => {
      if (!active) return;
      if (cardRes.source === 'kg') {
        applyBrand(cardRes.profile);
      }
    });

    return () => {
      active = false;
    };
  }, []);

  const [isCrawling, setIsCrawling] = React.useState(false);
  const [crawlError, setCrawlError] = React.useState<string | null>(null);
  const [crawlReport, setCrawlReport] = React.useState<CrawlReport | null>(null);
  const [liveTargetUrl, setLiveTargetUrl] = React.useState<string>('');
  const [liveElapsedMs, setLiveElapsedMs] = React.useState<number>(0);
  const [liveDiscoveredCount, setLiveDiscoveredCount] = React.useState<number>(0);
  const [liveQueuedCount, setLiveQueuedCount] = React.useState<number>(0);
  const [liveBackoffMessage, setLiveBackoffMessage] = React.useState<string | null>(null);
  const [liveRobots, setLiveRobots] = React.useState<CrawlRobotsReport | null>(null);
  const [liveLlmsTxt, setLiveLlmsTxt] = React.useState<CrawlLlmsTxtReport | null>(null);
  const [liveSitemap, setLiveSitemap] = React.useState<CrawlSitemapReport | null>(null);
  const [liveScore, setLiveScore] = React.useState<CrawlScoreBreakdown | null>(null);
  const [livePages, setLivePages] = React.useState<CrawledPageResult[]>([]);
  const [inspectedPageKey, setInspectedPageKey] = React.useState<string | null>(null);
  const [pageFilter, setPageFilter] = React.useState<CrawledPageFilter>('all');
  const [pageSearch, setPageSearch] = React.useState<string>('');
  const [pageTableIdx, setPageTableIdx] = React.useState<number>(0);
  const crawlAbortRef = React.useRef<AbortController | null>(null);

  React.useEffect(() => {
    return () => {
      crawlAbortRef.current?.abort();
    };
  }, []);

  const handleMaxPagesChange = React.useCallback((nextLimit: number) => {
    setCrawlMaxPages(nextLimit);
    if (nextLimit === 0) {
      setCrawlMaxDepth(16);
    } else if (nextLimit >= 500) {
      setCrawlMaxDepth((prev) => (prev < 5 || prev === 16 ? 5 : prev));
    } else if (nextLimit >= 50) {
      setCrawlMaxDepth((prev) => (prev < 3 || prev === 16 ? 3 : prev));
    } else {
      setCrawlMaxDepth((prev) => (prev === 16 ? 2 : prev));
    }
  }, []);

  const handleCancelCrawl = React.useCallback(() => {
    crawlAbortRef.current?.abort();
  }, []);

  const handleStartCrawl = React.useCallback(async () => {
    const normalizedTarget = normalizeCrawlTargetInput(crawlUrl);
    if (!normalizedTarget) return;
    if (normalizedTarget !== crawlUrl) {
      setCrawlUrl(normalizedTarget);
    }

    crawlAbortRef.current?.abort();
    const controller = new AbortController();
    crawlAbortRef.current = controller;

    const isAllPages = crawlMaxPages === 0;

    setIsCrawling(true);
    setCrawlError(null);
    setCrawlReport(null);
    setLiveTargetUrl(normalizedTarget);
    setLiveElapsedMs(0);
    setLiveDiscoveredCount(0);
    setLiveQueuedCount(0);
    setLiveBackoffMessage(null);
    setLiveRobots(null);
    setLiveLlmsTxt(null);
    setLiveSitemap(null);
    setLiveScore(null);
    setLivePages([]);
    setInspectedPageKey(null);
    setPageFilter('all');
    setPageSearch('');
    setPageTableIdx(0);

    const startedAt = performance.now();
    const timerId = window.setInterval(() => {
      setLiveElapsedMs(Math.round(performance.now() - startedAt));
    }, 150);

    const applyProgressBatch = (events: CrawlProgressEvent[]) => {
      if (events.length === 0) return;
      const batchPages: CrawledPageResult[] = [];
      let latestScore: CrawlScoreBreakdown | null = null;
      let completedReport: CrawlReport | null = null;

      for (const ev of events) {
        if (typeof ev.elapsedMs === 'number' && ev.elapsedMs >= 0) {
          setLiveElapsedMs(ev.elapsedMs);
        }
        if (ev.targetUrl) {
          setLiveTargetUrl(ev.targetUrl);
        }
        if (typeof ev.discoveredCount === 'number') {
          setLiveDiscoveredCount(ev.discoveredCount);
        }
        if (typeof ev.queuedCount === 'number') {
          setLiveQueuedCount(ev.queuedCount);
        }
        if (ev.score) {
          latestScore = ev.score;
        }
        switch (ev.phase) {
          case 'robots_done':
            if (ev.robots) setLiveRobots(ev.robots);
            break;
          case 'llms_done':
            if (ev.llmsTxt) setLiveLlmsTxt(ev.llmsTxt);
            break;
          case 'sitemap_done':
            if (ev.sitemap) setLiveSitemap(ev.sitemap);
            break;
          case 'backoff':
            setLiveBackoffMessage(
              ev.message ?? 'Origin rate-limit detected — pacing crawler workers politely...',
            );
            break;
          case 'page_crawled':
            if (ev.page) {
              if (!ev.page.rateLimited) {
                setLiveBackoffMessage(null);
              }
              batchPages.push(ev.page);
            }
            break;
          case 'complete':
            setLiveBackoffMessage(null);
            setLiveQueuedCount(0);
            if (ev.report) {
              completedReport = ev.report;
            }
            break;
          case 'error':
            throw new Error(ev.error ?? 'Website crawl failed');
          default:
            break;
        }
      }

      if (completedReport) {
        setCrawlReport(completedReport);
        setLiveTargetUrl(completedReport.targetUrl);
        setLiveElapsedMs(completedReport.durationMs);
        if (typeof completedReport.discoveredCount === 'number') {
          setLiveDiscoveredCount(completedReport.discoveredCount);
        }
        setLiveRobots(completedReport.robots);
        setLiveLlmsTxt(completedReport.llmsTxt);
        setLiveSitemap(completedReport.sitemap);
        setLiveScore(completedReport.score);
        setLivePages(completedReport.pages ?? []);
      } else {
        if (latestScore) {
          setLiveScore(latestScore);
        }
        if (batchPages.length > 0) {
          setLivePages((prev) => [...prev, ...batchPages]);
        }
      }
    };

    try {
      const res = await fetch('/api/crawl', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/x-ndjson',
        },
        body: JSON.stringify({
          url: normalizedTarget,
          maxPages: isAllPages ? 0 : crawlMaxPages,
          crawlAll: isAllPages,
          maxDepth: crawlMaxDepth,
          stream: true,
        }),
        signal: controller.signal,
      });

      const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
      if (!res.ok) {
        let errMsg = `Website crawl failed (HTTP ${res.status})`;
        try {
          const errJson = (await res.json()) as { error?: string };
          if (errJson.error) errMsg = errJson.error;
        } catch {
          // keep fallback status error message
        }
        throw new Error(errMsg);
      }

      if (contentType.includes('application/x-ndjson') && res.body) {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';
          const parsedBatch: CrawlProgressEvent[] = [];
          for (const rawLine of lines) {
            const trimmed = rawLine.trim();
            if (!trimmed) continue;
            parsedBatch.push(JSON.parse(trimmed) as CrawlProgressEvent);
          }
          applyProgressBatch(parsedBatch);
        }
        buffer += decoder.decode();
        if (buffer.trim()) {
          applyProgressBatch([JSON.parse(buffer.trim()) as CrawlProgressEvent]);
        }
      } else {
        const json = (await res.json()) as CrawlReport & { error?: string };
        if (json.error) {
          throw new Error(json.error);
        }
        setCrawlReport(json);
        setLiveTargetUrl(json.targetUrl);
        setLiveElapsedMs(json.durationMs);
        if (typeof json.discoveredCount === 'number') {
          setLiveDiscoveredCount(json.discoveredCount);
        }
        setLiveRobots(json.robots);
        setLiveLlmsTxt(json.llmsTxt);
        setLiveSitemap(json.sitemap);
        setLiveScore(json.score);
        setLivePages(json.pages ?? []);
      }
    } catch (err) {
      if (controller.signal.aborted) {
        setCrawlError('Crawl cancelled.');
      } else {
        setCrawlError(err instanceof Error ? err.message : 'Website crawl failed');
      }
    } finally {
      window.clearInterval(timerId);
      if (crawlAbortRef.current === controller) {
        setIsCrawling(false);
      }
    }
  }, [crawlUrl, crawlMaxPages, crawlMaxDepth]);

  const handleExportCrawlJson = () => {
    if (!crawlReport) return;
    const blob = new Blob([JSON.stringify(crawlReport, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'engenox-crawl-report.json';
    a.click();
    URL.revokeObjectURL(url);
  };

  const activeRobots = crawlReport?.robots ?? liveRobots;
  const activeLlmsTxt = crawlReport?.llmsTxt ?? liveLlmsTxt;
  const activeSitemap = crawlReport?.sitemap ?? liveSitemap;
  const activeScore = crawlReport?.score ?? liveScore;
  const activePages = crawlReport?.pages ?? livePages;
  const activeDiscoveredCount = crawlReport?.discoveredCount ?? liveDiscoveredCount;
  const isAllPagesSelected = crawlMaxPages === 0;
  const liveProgressDenominator = isAllPagesSelected
    ? Math.max(activePages.length + liveQueuedCount, activeDiscoveredCount, 1)
    : Math.max(1, crawlMaxPages);
  const liveProgressPct = isAllPagesSelected
    ? activeDiscoveredCount > 0 || liveQueuedCount > 0
      ? Math.min(98, Math.max(6, Math.round((activePages.length / liveProgressDenominator) * 100)))
      : 12
    : Math.min(100, Math.max(6, Math.round((activePages.length / liveProgressDenominator) * 100)));

  const pageCountsByFilter = React.useMemo(() => {
    let ok = 0;
    let issues = 0;
    let broken = 0;
    let throttled = 0;
    for (const pg of activePages) {
      const is429 = pg.statusCode === 429 || Boolean(pg.rateLimited && (pg.statusCode === 0 || pg.statusCode === 429));
      if (is429) {
        throttled++;
      } else if (pg.error || pg.statusCode >= 400 || pg.statusCode === 0) {
        broken++;
      } else if (pg.statusCode >= 200 && pg.statusCode < 300) {
        ok++;
        if (pageHasMetadataOrThinIssue(pg)) {
          issues++;
        }
      }
    }
    return { all: activePages.length, ok, issues, broken, throttled };
  }, [activePages]);

  const filteredCrawledPages = React.useMemo(() => {
    const q = pageSearch.trim().toLowerCase();
    return activePages.filter((pg) => {
      const is429 = pg.statusCode === 429 || Boolean(pg.rateLimited && (pg.statusCode === 0 || pg.statusCode === 429));
      const isBroken = !is429 && (Boolean(pg.error) || pg.statusCode >= 400 || pg.statusCode === 0);
      const isOk = pg.statusCode >= 200 && pg.statusCode < 300 && !pg.error;

      if (pageFilter === 'ok' && !isOk) return false;
      if (pageFilter === 'issues' && !pageHasMetadataOrThinIssue(pg)) return false;
      if (pageFilter === 'broken' && !isBroken) return false;
      if (pageFilter === 'throttled' && !is429) return false;

      if (!q) return true;
      return (
        (pg.finalUrl || pg.url).toLowerCase().includes(q) ||
        (pg.title ?? '').toLowerCase().includes(q) ||
        (pg.jsonLdTypes ?? []).join(' ').toLowerCase().includes(q)
      );
    });
  }, [activePages, pageFilter, pageSearch]);

  const totalPageTableSlices = Math.max(1, Math.ceil(filteredCrawledPages.length / CRAWL_TABLE_PAGE_SIZE));
  const clampedPageTableIdx = Math.min(pageTableIdx, totalPageTableSlices - 1);
  const visibleCrawledPages = React.useMemo(() => {
    const start = clampedPageTableIdx * CRAWL_TABLE_PAGE_SIZE;
    return filteredCrawledPages.slice(start, start + CRAWL_TABLE_PAGE_SIZE);
  }, [filteredCrawledPages, clampedPageTableIdx]);
  const hasCrawlSession =
    isCrawling ||
    crawlReport !== null ||
    activeRobots !== null ||
    activeLlmsTxt !== null ||
    activeSitemap !== null ||
    activePages.length > 0;
  const normalizedBrandWebsite = normalizeCrawlTargetInput(brandWebsite);
  const normalizedCrawlInput = normalizeCrawlTargetInput(crawlUrl);
  const showSyncBrandUrl =
    normalizedBrandWebsite !== '' &&
    normalizedBrandWebsite.replace(/\/+$/, '').toLowerCase() !==
      normalizedCrawlInput.replace(/\/+$/, '').toLowerCase();

  const { data, isLoading, isFetching, refetch } = useQuery({
    queryKey: ['perception'],
    queryFn: async () => {
      const res = await fetch('/api/perception', { cache: 'no-store' });
      if (!res.ok) {
        throw new Error(`Failed to fetch perception probes (${res.status})`);
      }
      return res.json() as Promise<{ probes: ProbeObservation[]; live: boolean; error?: string }>;
    },
  });

  const probeMutation = useMutation({
    mutationFn: async (surface: string) => {
      const saved = loadBrandCard();
      const normalizeHost = (u: string): string => {
        try {
          const withScheme = u.includes('://') ? u : `https://${u}`;
          return new URL(withScheme).hostname.toLowerCase().replace(/^www\./, '');
        } catch {
          return '';
        }
      };
      const sameBrandName =
        brandName.trim().length > 0 &&
        brandName.trim().toLowerCase() === saved.name.trim().toLowerCase();
      const sameBrandHost =
        normalizeHost(brandWebsite) !== '' &&
        normalizeHost(brandWebsite) === normalizeHost(saved.website);
      const matchesSavedBrand = sameBrandName || sameBrandHost;

      const competitorNames = matchesSavedBrand
        ? loadTrackedCompetitors()
            .map((c) => c.name.trim())
            .filter(Boolean)
        : [];

      const res = await fetch('/api/perception', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          surface,
          query: probeQuery,
          brandName,
          brandWebsite,
          ...(matchesSavedBrand
            ? {
                brandDescription: saved.description,
                brandIndustry: saved.industry,
                brandFounded: saved.founded,
                brandHq: saved.hq,
                brandFounders: saved.founders,
              }
            : {}),
          ...(competitorNames.length > 0 ? { competitors: competitorNames } : {}),
          samples: probeSamples,
        }),
      });
      const json = (await res.json()) as { error?: string };
      if (!res.ok) {
        throw new Error(json.error ?? 'Probe execution failed');
      }
      return json;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['perception'] });
    },
  });

  const liveProbes = data?.probes ?? [];
  const probes = liveProbes.length > 0 ? liveProbes : data?.live ? [] : FALLBACK_PROBES;
  const probeWindow = React.useMemo(
    () =>
      selectLatestCycleProbes(probes, {
        name: brandName,
        website: brandWebsite,
      }),
    [probes, brandName, brandWebsite],
  );
  const scopedProbes = historyScope === 'latest' && data?.live ? probeWindow.latestCycleProbes : probes;
  const filteredProbes = scopedProbes.filter((p) => {
    if (!searchTerm.trim()) return true;
    const q = searchTerm.toLowerCase();
    return (
      (p.query ?? '').toLowerCase().includes(q) ||
      (p.surface ?? '').toLowerCase().includes(q) ||
      (p.brandName ?? '').toLowerCase().includes(q) ||
      (p.answerSnippet ?? '').toLowerCase().includes(q)
    );
  });

  // Honesty invariant: only real LLM answers (`mode === 'live_api'`) belong in AI citation rate.
  // Web-grounded fallback checks measure crawl readiness only and are tracked separately.
  const liveAiProbes = scopedProbes.filter((p) => p.mode === 'live_api');
  const crawlFallbackProbes = scopedProbes.filter((p) => p.mode === 'live_web_grounded');
  const citedCount = liveAiProbes.filter((p) => p.cited).length;
  const citationPct =
    liveAiProbes.length > 0 ? Math.round((citedCount / liveAiProbes.length) * 100) : null;
  const crawlReadyCount = crawlFallbackProbes.filter((p) => Boolean(p.crawlReady)).length;

  return (
    <div className="max-w-7xl mx-auto p-6 space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-display-sm font-bold text-text">Perception Workbench</h1>
          <p className="text-body-sm text-text-muted mt-1">
            Probe AI answer surfaces and inspect immutable citations stored in the Knowledge Graph.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={data?.live ? 'success' : 'warning'} size="sm">
            {data?.live ? 'Perception Live (:9090)' : 'Preview Fixture'}
          </Badge>
          <select
            aria-label="Target AI Surface"
            value={selectedSurface}
            onChange={(e) => setSelectedSurface(e.target.value as (typeof SURFACES)[number])}
            className="h-9 rounded-md border border-border bg-surface-raised px-3 text-body-sm text-text"
          >
            {SURFACES.map((s) => (
              <option key={s} value={s}>
                {s === 'ALL' ? 'All 5 Surfaces' : s}
              </option>
            ))}
          </select>
          <select
            aria-label="Samples per probe"
            value={probeSamples}
            onChange={(e) => setProbeSamples(Number(e.target.value))}
            className="h-9 rounded-md border border-border bg-surface-raised px-2.5 text-body-sm text-text"
          >
            <option value={1}>1 sample (Free-tier safe)</option>
            <option value={3}>3 samples (95% CI)</option>
          </select>
          <Button
            variant="primary"
            size="sm"
            onClick={() => probeMutation.mutate(selectedSurface)}
            disabled={probeMutation.isPending}
          >
            <Play className="h-3.5 w-3.5 mr-1.5" />
            {probeMutation.isPending ? 'Probing...' : 'Run Probe'}
          </Button>
          <Button variant="secondary" size="sm" onClick={() => void refetch()} disabled={isFetching}>
            <RefreshCw className="h-3.5 w-3.5 mr-1.5" />
            Refresh
          </Button>
        </div>
      </div>

      {probeMutation.isError && (
        <div className="rounded-md border border-warning/30 bg-warning/10 px-4 py-2.5 text-body-sm text-warning">
          {(() => {
            const msg = probeMutation.error instanceof Error ? probeMutation.error.message : 'Probe request failed';
            if (msg.includes('RESOURCE_EXHAUSTED') || msg.includes('429')) {
              return `Provider rate/quota limit hit — wait ~30s or use 1 sample: ${msg}`;
            }
            return msg;
          })()}
        </div>
      )}
      {probeMutation.isSuccess && (
        <div className="rounded-md border border-success/30 bg-success/10 px-4 py-2.5 text-body-sm text-success">
          Completed live probe on {(probeMutation.variables ?? selectedSurface) === 'ALL' ? 'all 5 surfaces' : (probeMutation.variables ?? selectedSurface)}.
        </div>
      )}

      <Panel variant="outlined" density="comfortable" title="Probe Setup" subtitle="The exact buyer question asked of each AI surface, and the brand site cited answers are verified against">
        <div className="space-y-3">
          <div className="flex flex-col md:flex-row gap-3">
            <input
              type="text"
              aria-label="Brand name"
              value={brandName}
              onChange={(e) => setBrandName(e.target.value)}
              placeholder="Brand name"
              className="h-9 md:w-56 px-3 rounded-md border border-border bg-surface text-body-sm text-text"
            />
            <input
              type="url"
              aria-label="Brand website"
              value={brandWebsite}
              onChange={(e) => setBrandWebsite(e.target.value)}
              placeholder="https://pixenox.com"
              className="h-9 flex-1 px-3 rounded-md border border-border bg-surface text-body-sm text-text"
            />
          </div>
          <textarea
            aria-label="Buyer query prompt"
            value={probeQuery}
            onChange={(e) => setProbeQuery(e.target.value)}
            rows={2}
            className="w-full px-3 py-2 rounded-md border border-border bg-surface text-body-sm text-text"
          />
          <div className="flex flex-wrap gap-2">
            {QUERY_TEMPLATES.map((t) => (
              <Button
                key={t.label}
                variant="secondary"
                size="sm"
                onClick={() =>
                  setProbeQuery(
                    t.build(brandName || 'this brand', brandIndustry || 'software'),
                  )
                }
              >
                {t.label}
              </Button>
            ))}
          </div>
        </div>
      </Panel>

      <Panel
        variant="outlined"
        density="comfortable"
        title="Website Crawler & AI-Readiness Auditor"
        subtitle="Real-time streaming inspection of live HTML, JSON-LD entities, canonicals, XML sitemaps, /llms.txt, and RFC 9309 AI bot rules"
        actions={
          crawlReport ? (
            <Button variant="secondary" size="sm" onClick={handleExportCrawlJson}>
              <Download className="h-3.5 w-3.5 mr-1.5" />
              Export Crawl JSON
            </Button>
          ) : undefined
        }
      >
        <div className="flex flex-col md:flex-row gap-3 items-stretch md:items-center">
          <div className="relative flex-1">
            <Globe className="h-4 w-4 text-text-muted absolute left-3 top-2.5" />
            <input
              type="text"
              inputMode="url"
              aria-label="Website URL to crawl"
              value={crawlUrl}
              onChange={(e) => setCrawlUrl(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !isCrawling && crawlUrl.trim()) {
                  e.preventDefault();
                  void handleStartCrawl();
                }
              }}
              placeholder="https://pixenox.com"
              className="w-full h-9 pl-9 pr-3 rounded-md border border-border bg-surface text-body-sm text-text"
            />
          </div>
          {showSyncBrandUrl && (
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setCrawlUrl(normalizedBrandWebsite)}
              disabled={isCrawling}
            >
              Use Brand Card URL
            </Button>
          )}
          <select
            aria-label="Max pages"
            value={crawlMaxPages}
            onChange={(e) => handleMaxPagesChange(Number(e.target.value))}
            disabled={isCrawling}
            className="h-9 rounded-md border border-border bg-surface-raised px-3 text-body-sm text-text"
          >
            <option value={10}>Max 10 pages</option>
            <option value={25}>Max 25 pages</option>
            <option value={50}>Max 50 pages</option>
            <option value={100}>Max 100 pages</option>
            <option value={500}>Max 500 pages</option>
            <option value={0}>All pages</option>
          </select>
          <select
            aria-label="Max depth"
            value={crawlMaxDepth}
            onChange={(e) => setCrawlMaxDepth(Number(e.target.value))}
            disabled={isCrawling}
            className="h-9 rounded-md border border-border bg-surface-raised px-3 text-body-sm text-text"
          >
            <option value={1}>Depth 1</option>
            <option value={2}>Depth 2</option>
            <option value={3}>Depth 3</option>
            <option value={5}>Depth 5</option>
            <option value={16}>Full Depth</option>
          </select>
          {isCrawling ? (
            <Button variant="secondary" size="sm" onClick={handleCancelCrawl}>
              <Square className="h-3.5 w-3.5 mr-1.5" />
              Cancel
            </Button>
          ) : (
            <Button
              variant="primary"
              size="sm"
              onClick={() => void handleStartCrawl()}
              disabled={!crawlUrl.trim()}
            >
              <Play className="h-3.5 w-3.5 mr-1.5" />
              Crawl Website
            </Button>
          )}
        </div>

        {crawlError && (
          <div className="mt-3 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-body-xs text-warning">
            {crawlError}
          </div>
        )}

        {hasCrawlSession && (
          <div className="mt-5 space-y-5">
            <div className="space-y-2 border-b border-border pb-3">
              <div className="flex flex-wrap items-center justify-between gap-3 text-body-xs text-text-muted">
                <span className="inline-flex items-center gap-2">
                  {isCrawling && <Loader2 className="h-3.5 w-3.5 animate-spin text-brand" />}
                  <span>
                    Target:{' '}
                    <strong className="text-text">
                      {crawlReport?.targetUrl || liveTargetUrl || normalizedCrawlInput}
                    </strong>{' '}
                    · {isCrawling ? 'Crawling' : 'Crawled'}{' '}
                    <strong className="text-text">
                      {crawlReport
                        ? crawlReport.pagesCrawled
                        : isAllPagesSelected
                          ? activeDiscoveredCount > 0
                            ? `${activePages.length}/${Math.max(activePages.length + liveQueuedCount, activeDiscoveredCount)}`
                            : `${activePages.length}`
                          : `${activePages.length}/${crawlMaxPages}`}
                    </strong>{' '}
                    pages
                    {isCrawling && liveQueuedCount > 0
                      ? ` (${liveQueuedCount} queued)`
                      : !isCrawling && activeDiscoveredCount > (crawlReport?.pagesCrawled ?? activePages.length)
                        ? ` (${activeDiscoveredCount} discovered on site)`
                        : crawlReport?.crawlAll
                          ? ' (All discovered pages)'
                          : ''}{' '}
                    in{' '}
                    <strong className="text-text">
                      {formatCrawlDuration(crawlReport ? crawlReport.durationMs : liveElapsedMs)}
                    </strong>
                    {(crawlReport?.cachedPages ?? 0) > 0
                      ? ` · ${crawlReport!.cachedPages} cached (304)`
                      : ''}
                  </span>
                </span>
                <div className="flex flex-wrap items-center gap-2">
                  {activeRobots ? (
                    <Badge variant={activeRobots.found ? 'success' : 'warning'} size="xs">
                      robots.txt{' '}
                      {activeRobots.found
                        ? 'Found'
                        : activeRobots.statusCode === 429
                          ? 'Rate-Limited (429)'
                          : 'Missing'}
                    </Badge>
                  ) : (
                    <Badge variant="outline" size="xs">
                      robots.txt Checking...
                    </Badge>
                  )}
                  {activeSitemap ? (
                    <Badge variant={activeSitemap.found ? 'success' : 'warning'} size="xs">
                      sitemap ({activeSitemap.discoveredPages} URLs)
                    </Badge>
                  ) : (
                    <Badge variant="outline" size="xs">
                      sitemap Checking...
                    </Badge>
                  )}
                  {activeLlmsTxt ? (
                    <Badge
                      variant={
                        activeLlmsTxt.found
                          ? 'success'
                          : activeLlmsTxt.soft404
                            ? 'critical'
                            : activeLlmsTxt.statusCode === 429
                              ? 'warning'
                              : 'outline'
                      }
                      size="xs"
                    >
                      llms.txt{' '}
                      {activeLlmsTxt.found
                        ? `Found (${activeLlmsTxt.linkCount} links)`
                        : activeLlmsTxt.soft404
                          ? 'Invalid (Soft-404)'
                          : activeLlmsTxt.statusCode === 429
                            ? 'Rate-Limited (429)'
                            : 'Missing'}
                    </Badge>
                  ) : (
                    <Badge variant="outline" size="xs">
                      llms.txt Checking...
                    </Badge>
                  )}
                </div>
              </div>

              {isCrawling && (
                <div className="w-full h-1.5 rounded-full bg-surface-muted overflow-hidden">
                  <div
                    className="h-full bg-brand transition-all duration-200"
                    style={{
                      width: `${liveProgressPct}%`,
                    }}
                  />
                </div>
              )}

              {crawlReport?.truncatedReason && (
                <div className="rounded-md border border-warning/30 bg-warning/10 px-3 py-1.5 text-body-xs text-warning">
                  {crawlReport.truncatedReason}
                </div>
              )}

              {liveBackoffMessage && (
                <div className="rounded-md border border-warning/30 bg-warning/10 px-3 py-1.5 text-body-xs text-warning">
                  {liveBackoffMessage}
                </div>
              )}

              {activeLlmsTxt?.soft404 && activeLlmsTxt.reason && (
                <p className="text-[11px] text-warning">
                  /llms.txt validation rejected response: {activeLlmsTxt.reason}
                </p>
              )}
            </div>

            {(activeScore || activeRobots) &&
              (() => {
                const m = activeScore?.metrics;
                const indexableHtmlPages = activePages.filter(
                  (pg) =>
                    !pg.error &&
                    pg.statusCode >= 200 &&
                    pg.statusCode < 300 &&
                    !pg.noIndex &&
                    (pg.contentType ?? '').toLowerCase().includes('html'),
                );
                const evaluatedPages = m?.evaluatedPages ?? activePages.length;
                const hasHtmlEvidence = evaluatedPages > 0;
                const idxPages = m?.indexablePages ?? indexableHtmlPages.length;

                const allowedBots =
                  m?.allowedAiBots ??
                  (activeRobots ? activeRobots.botAccess.filter((b) => b.allowed).length : 0);
                const totalBots = m?.totalAiBots || activeRobots?.botAccess.length || 8;
                const pagesWithJsonLd =
                  m?.pagesWithJsonLd ??
                  indexableHtmlPages.filter(
                    (pg) =>
                      (pg.jsonLdTypes?.length ?? 0) > 0 || (pg.jsonLdEntities?.length ?? 0) > 0,
                  ).length;

                const completeMetaPages = indexableHtmlPages.filter(
                  (pg) =>
                    Boolean(pg.title) &&
                    Boolean(pg.metaDescription) &&
                    pg.canonicalStatus !== 'missing' &&
                    Boolean(pg.h1s && pg.h1s.length > 0),
                ).length;

                const brokenCount =
                  m?.brokenPages ??
                  activePages.filter((pg) => {
                    const is429 = pg.statusCode === 429 || Boolean(pg.rateLimited);
                    return !is429 && (Boolean(pg.error) || pg.statusCode >= 400 || pg.statusCode === 0);
                  }).length;
                const thinCount =
                  m?.thinPages ?? indexableHtmlPages.filter((pg) => pg.wordCount < 50).length;

                const findings = crawlReport?.findings ?? [];
                const sevCounts = { critical: 0, high: 0, medium: 0, low: 0 };
                for (const f of findings) {
                  if (f.severity === 'critical') sevCounts.critical++;
                  else if (f.severity === 'high') sevCounts.high++;
                  else if (f.severity === 'medium') sevCounts.medium++;
                  else sevCounts.low++;
                }

                const baseHonesty: 'high' | 'medium' = isCrawling ? 'medium' : 'high';
                const botHonesty: 'high' | 'medium' | 'low' = isCrawling
                  ? 'medium'
                  : activeRobots?.statusCode === 429
                    ? 'low'
                    : 'high';

                const botDetail0 = `${
                  activeRobots?.found
                    ? 'robots ✓'
                    : activeRobots?.statusCode === 429
                      ? 'robots 429'
                      : 'no robots'
                } · ${
                  activeSitemap?.found
                    ? `sitemap (${activeSitemap.discoveredPages})`
                    : 'no sitemap'
                } · ${
                  activeLlmsTxt?.found
                    ? 'llms.txt ✓'
                    : activeLlmsTxt?.soft404
                      ? 'llms.txt invalid'
                      : activeLlmsTxt?.statusCode === 429
                        ? 'llms.txt 429'
                        : 'no llms.txt'
                }`;

                const botExtraParts: string[] = [];
                if (m) {
                  botExtraParts.push(`${m.indexablePages} indexable HTML page(s)`);
                  if (m.noIndexPages) {
                    botExtraParts.push(`${m.noIndexPages} utility noindex excluded`);
                  }
                  if (m.sitemapNoIndexPages) {
                    botExtraParts.push(`${m.sitemapNoIndexPages} sitemap-noindex conflict(s)`);
                  }
                  if (m.rateLimitedPages) {
                    botExtraParts.push(`${m.rateLimitedPages} HTTP 429 throttled`);
                  }
                } else {
                  botExtraParts.push('RFC 9309 bot directive check completed.');
                }

                const schemaDetail0 = !hasHtmlEvidence
                  ? 'Inspecting HTML pages for Schema.org JSON-LD...'
                  : m
                    ? `${m.hasPrimaryEntity ? 'Entity ✓' : 'No entity'} · ${
                        m.hasEntityDescription ? 'desc ✓' : 'no desc'
                      } · ${m.hasSameAs ? 'sameAs ✓' : 'no sameAs'}${
                        m.jsonLdErrorPages ? ` · ${m.jsonLdErrorPages} invalid` : ''
                      }`
                    : `${pagesWithJsonLd}/${idxPages} indexable HTML pages carry JSON-LD`;

                const metaDetail0 = !hasHtmlEvidence
                  ? 'Inspecting <title>, meta description, canonical, <h1>, and OpenGraph...'
                  : m
                    ? `${m.pagesWithTitle}/${idxPages} title · ${m.pagesWithMetaDesc}/${idxPages} desc · ${m.pagesWithCanonical}/${idxPages} canonical · ${m.pagesWithH1}/${idxPages} H1 · ${m.pagesWithOpenGraph}/${idxPages} OG${
                        m.duplicateTitlePages ? ` · ${m.duplicateTitlePages} dup title` : ''
                      }`
                    : `${completeMetaPages}/${idxPages} indexable HTML pages carry all 4 core tags`;

                const brokenDetail0 = !hasHtmlEvidence
                  ? 'Measuring HTTP status codes, SSR word count, and latency...'
                  : `${brokenCount} HTTP 4xx/5xx · ${thinCount} thin (<50w)${
                      m?.avgLatencyMs ? ` · avg ${m.avgLatencyMs}ms` : ''
                    }${m?.rateLimitedPages ? ` · ${m.rateLimitedPages} 429` : ''}`;

                const gapsDetail0 = crawlReport
                  ? findings.length === 0
                    ? 'No open crawl, schema, or metadata gaps detected'
                    : `${sevCounts.critical} critical · ${sevCounts.high} high · ${sevCounts.medium} medium · ${sevCounts.low} low`
                  : 'Finalizing deterministic gap list as crawl completes...';

                return (
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
                    <CandorStat
                      label="AI Bot Access"
                      value={allowedBots}
                      unit={`/${totalBots}`}
                      honesty={botHonesty}
                      honestyDetail={[botDetail0, botExtraParts.join(' · ')]}
                    />
                    <CandorStat
                      label="Schema Coverage"
                      value={hasHtmlEvidence ? pagesWithJsonLd : '…'}
                      {...(hasHtmlEvidence ? { unit: `/${idxPages}` } : {})}
                      honesty={baseHonesty}
                      honestyDetail={[
                        schemaDetail0,
                        'Indexable HTML pages exposing parseable Schema.org JSON-LD (<script type="application/ld+json">).',
                      ]}
                    />
                    <CandorStat
                      label="Core Metadata"
                      value={hasHtmlEvidence ? completeMetaPages : '…'}
                      {...(hasHtmlEvidence ? { unit: `/${idxPages}` } : {})}
                      honesty={baseHonesty}
                      honestyDetail={[
                        metaDetail0,
                        'Indexable HTML pages carrying all 4 core tags (<title>, meta description, canonical, <h1>), plus OpenGraph and duplicate-title counts.',
                      ]}
                    />
                    <CandorStat
                      label="Broken / Thin Pages"
                      value={hasHtmlEvidence ? `${brokenCount} / ${thinCount}` : '…'}
                      honesty={baseHonesty}
                      honestyDetail={[
                        brokenDetail0,
                        'True 4xx/5xx broken pages (excluding origin 429 rate-limits) and indexable HTML pages with < 50 server-rendered words.',
                      ]}
                    />
                    <CandorStat
                      label="Audit Gaps"
                      value={crawlReport ? findings.length : '…'}
                      {...(crawlReport
                        ? { unit: findings.length === 1 ? 'gap' : 'gaps' }
                        : {})}
                      honesty={baseHonesty}
                      honestyDetail={[
                        gapsDetail0,
                        'Deterministic F5 gap count derived directly from crawled HTTP, robots.txt, sitemap, HTML metadata, and JSON-LD evidence.',
                      ]}
                    />
                  </div>
                );
              })()}

            {activeRobots && activeRobots.botAccess.length > 0 && (
              <div>
                <h3 className="text-body-sm font-semibold text-text mb-2">
                  AI Crawler Access (robots.txt RFC 9309)
                </h3>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  {activeRobots.botAccess.map((b) => (
                    <div
                      key={b.bot}
                      title={b.matchedRule ? `Matched rule: ${b.matchedRule}` : 'Default: Allowed'}
                      className="flex items-center justify-between px-3 py-2 rounded-md border border-border bg-surface text-body-xs"
                    >
                      <span className="font-mono text-text truncate">{b.bot}</span>
                      <Badge variant={b.allowed ? 'success' : 'critical'} size="xs">
                        {b.allowed ? 'Allowed' : 'Blocked'}
                      </Badge>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {crawlReport && crawlReport.findings.length > 0 && (
              <div>
                <h3 className="text-body-sm font-semibold text-text mb-2">
                  Audit Findings ({crawlReport.findings.length})
                </h3>
                <div className="space-y-2">
                  {(() => {
                    const seen = new Map<string, number>();
                    return crawlReport.findings.map((f) => {
                      const base = `${f.code}-${f.url ?? ''}-${f.title}`;
                      const occ = (seen.get(base) ?? 0) + 1;
                      seen.set(base, occ);
                      return (
                        <div
                          key={`${base}#${occ}`}
                          className="p-3 rounded-md border border-border bg-surface-muted/40 space-y-1"
                        >
                          <div className="flex flex-wrap items-center gap-2">
                            <ShieldAlert className="h-3.5 w-3.5 text-warning shrink-0" />
                            <Badge
                              variant={
                                f.severity === 'critical' || f.severity === 'high'
                                  ? 'critical'
                                  : f.severity === 'medium'
                                    ? 'warning'
                                    : 'outline'
                              }
                              size="xs"
                            >
                              {f.severity}
                            </Badge>
                            <Badge variant="outline" size="xs">
                              {f.conflictType}
                            </Badge>
                            <span className="text-body-sm font-medium text-text">{f.title}</span>
                            {f.url && (
                              <span className="text-[11px] font-mono text-text-muted truncate max-w-[260px]">
                                {f.url}
                              </span>
                            )}
                          </div>
                          <p className="text-body-xs text-text-muted">
                            {f.detail} — {f.recommendation}
                          </p>
                        </div>
                      );
                    });
                  })()}
                </div>
              </div>
            )}

            {activePages.length > 0 && (
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-body-sm font-semibold text-text">
                      Crawled Pages ({activePages.length})
                    </h3>
                    <span className="text-[11px] text-text-muted">
                      Click any row to inspect extracted metadata, headings, OpenGraph, and JSON-LD
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <fieldset
                      aria-label="Filter crawled pages"
                      className="inline-flex flex-wrap rounded-md border border-border bg-surface p-0.5 text-[11px] m-0 min-w-0"
                    >
                      {(
                        [
                          ['all', `All (${pageCountsByFilter.all})`],
                          ['ok', `2xx OK (${pageCountsByFilter.ok})`],
                          ['issues', `Meta / Thin (${pageCountsByFilter.issues})`],
                          ['broken', `Broken (${pageCountsByFilter.broken})`],
                          ...(pageCountsByFilter.throttled > 0
                            ? ([['throttled', `429 (${pageCountsByFilter.throttled})`]] as const)
                            : []),
                        ] as const
                      ).map(([key, label]) => (
                        <button
                          key={key}
                          type="button"
                          onClick={() => {
                            setPageFilter(key);
                            setPageTableIdx(0);
                          }}
                          className={`px-2 py-1 rounded transition-colors ${
                            pageFilter === key
                              ? 'bg-brand text-white font-medium'
                              : 'text-text-muted hover:text-text'
                          }`}
                        >
                          {label}
                        </button>
                      ))}
                    </fieldset>

                    {activePages.length > 10 && (
                      <div className="relative w-52">
                        <Search className="h-3.5 w-3.5 text-text-muted absolute left-2.5 top-2" />
                        <input
                          type="text"
                          aria-label="Filter crawled URLs or titles"
                          value={pageSearch}
                          onChange={(e) => {
                            setPageSearch(e.target.value);
                            setPageTableIdx(0);
                          }}
                          placeholder="Filter URL or title..."
                          className="w-full h-7 pl-7 pr-2.5 rounded-md border border-border bg-surface text-body-xs text-text"
                        />
                      </div>
                    )}
                  </div>
                </div>

                <div className="overflow-x-auto">
                <table className="w-full text-left text-body-xs">
                  <thead>
                    <tr className="border-b border-border text-text-muted">
                      <th className="py-2 pr-3 font-medium">URL</th>
                      <th className="py-2 pr-3 font-medium">Status</th>
                      <th className="py-2 pr-3 font-medium">Title</th>
                      <th className="py-2 pr-3 font-medium">Canonical</th>
                      <th className="py-2 pr-3 font-medium">JSON-LD</th>
                      <th className="py-2 pr-3 font-medium">Words</th>
                      <th className="py-2 pr-2 font-medium">Latency</th>
                      <th className="py-2 w-6" aria-label="Inspect page" />
                    </tr>
                  </thead>
                  <tbody>
                    {visibleCrawledPages.length === 0 ? (
                      <tr>
                        <td colSpan={8} className="py-6 text-center text-text-muted">
                          No crawled pages match the selected filter.
                        </td>
                      </tr>
                    ) : (
                      visibleCrawledPages.map((pg, idx) => {
                        const globalIdx = clampedPageTableIdx * CRAWL_TABLE_PAGE_SIZE + idx;
                        const rowKey = `${pg.url}-${globalIdx}`;
                      const isExpanded = inspectedPageKey === rowKey;
                      const isOk = pg.statusCode >= 200 && pg.statusCode < 300;
                      const isThrottled = pg.statusCode === 429 || Boolean(pg.rateLimited);
                      const statusVariant = isOk
                        ? 'success'
                        : isThrottled || (pg.statusCode >= 300 && pg.statusCode < 400)
                          ? 'warning'
                          : 'critical';
                      const statusLabel = isThrottled
                        ? '429 Throttled'
                        : pg.statusCode
                          ? String(pg.statusCode)
                          : 'ERR';
                      const ogEntries = pg.openGraph ? Object.entries(pg.openGraph) : [];

                      return (
                        <React.Fragment key={rowKey}>
                          <tr
                            onClick={() => setInspectedPageKey(isExpanded ? null : rowKey)}
                            className="border-b border-border/50 cursor-pointer hover:bg-surface-muted/40 transition-colors"
                          >
                            <td className="py-2 pr-3 font-mono text-text max-w-[230px] truncate">
                              {pg.finalUrl || pg.url}
                            </td>
                            <td className="py-2 pr-3">
                              <div className="inline-flex items-center gap-1.5">
                                <Badge variant={statusVariant} size="xs">
                                  {statusLabel}
                                </Badge>
                                {pg.fromCache && isOk && (
                                  <Badge variant="outline" size="xs">
                                    304
                                  </Badge>
                                )}
                                {(pg.retryCount ?? 0) > 0 && isOk && (
                                  <span
                                    title={`Recovered cleanly after ${pg.retryCount} backoff retry`}
                                    className="text-[10px] font-mono text-text-muted"
                                  >
                                    +{pg.retryCount}r
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="py-2 pr-3 text-text max-w-[180px] truncate">
                              {pg.title || '—'}
                            </td>
                            <td className="py-2 pr-3 text-text-muted">{pg.canonicalStatus || '—'}</td>
                            <td className="py-2 pr-3 font-mono text-text-muted max-w-[160px] truncate">
                              {pg.jsonLdTypes?.length ? pg.jsonLdTypes.join(', ') : 'none'}
                            </td>
                            <td className="py-2 pr-3 font-mono text-text">{pg.wordCount}</td>
                            <td className="py-2 pr-2 font-mono text-text-muted">{pg.latencyMs}ms</td>
                            <td className="py-2 text-text-muted">
                              {isExpanded ? (
                                <ChevronUp className="h-3.5 w-3.5" />
                              ) : (
                                <ChevronDown className="h-3.5 w-3.5" />
                              )}
                            </td>
                          </tr>
                          {isExpanded && (
                            <tr className="border-b border-border bg-surface-muted/30">
                              <td colSpan={8} className="p-3 space-y-2.5 text-body-xs">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <a
                                    href={pg.finalUrl || pg.url}
                                    target="_blank"
                                    rel="noreferrer noopener"
                                    className="inline-flex items-center gap-1 font-mono text-brand hover:underline break-all"
                                  >
                                    {pg.finalUrl || pg.url}
                                    <ExternalLink className="h-3 w-3 shrink-0" />
                                  </a>
                                  <div className="flex flex-wrap items-center gap-2 text-[11px] text-text-muted font-mono">
                                    {typeof pg.depth === 'number' && <span>depth={pg.depth}</span>}
                                    {(pg.redirectCount ?? 0) > 0 && (
                                      <span>redirects={pg.redirectCount}</span>
                                    )}
                                    {(pg.retryCount ?? 0) > 0 && <span>retries={pg.retryCount}</span>}
                                    {pg.noIndex && (
                                      <Badge variant="critical" size="xs">
                                        noindex
                                      </Badge>
                                    )}
                                  </div>
                                </div>

                                {pg.error && (
                                  <div className="rounded border border-warning/30 bg-warning/10 px-2.5 py-1.5 text-warning">
                                    Fetch error: {pg.error}
                                  </div>
                                )}

                                <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                                  <div className="space-y-1">
                                    <div>
                                      <span className="font-semibold text-text">Title: </span>
                                      <span className="text-text-muted">{pg.title || 'Missing'}</span>
                                    </div>
                                    <div>
                                      <span className="font-semibold text-text">Meta Description: </span>
                                      <span className="text-text-muted">
                                        {pg.metaDescription || 'Missing'}
                                      </span>
                                    </div>
                                    <div>
                                      <span className="font-semibold text-text">Canonical: </span>
                                      <span className="font-mono text-text-muted">
                                        {pg.canonicalUrl
                                          ? `${pg.canonicalUrl} (${pg.canonicalStatus})`
                                          : pg.canonicalStatus || 'missing'}
                                      </span>
                                    </div>
                                    <div>
                                      <span className="font-semibold text-text">H1 Headings: </span>
                                      <span className="text-text-muted">
                                        {pg.h1s && pg.h1s.length > 0
                                          ? pg.h1s.join(' | ')
                                          : 'None detected'}
                                        {typeof pg.h2Count === 'number' ? ` · ${pg.h2Count} H2(s)` : ''}
                                      </span>
                                    </div>
                                  </div>

                                  <div className="space-y-1">
                                    <div>
                                      <span className="font-semibold text-text">Robots Directives: </span>
                                      <span className="font-mono text-text-muted">
                                        {pg.metaRobots || pg.xRobotsTag || 'index, follow (default)'}
                                      </span>
                                    </div>
                                    <div>
                                      <span className="font-semibold text-text">Links: </span>
                                      <span className="font-mono text-text-muted">
                                        {pg.internalLinks ?? 0} internal · {pg.externalLinks ?? 0}{' '}
                                        external
                                      </span>
                                    </div>
                                    {ogEntries.length > 0 && (
                                      <div>
                                        <span className="font-semibold text-text">OpenGraph: </span>
                                        <span className="text-text-muted">
                                          {ogEntries
                                            .slice(0, 4)
                                            .map(([k, v]) => `${k}="${v}"`)
                                            .join(' · ')}
                                        </span>
                                      </div>
                                    )}
                                    {pg.jsonLdErrors && pg.jsonLdErrors.length > 0 && (
                                      <div className="text-warning">
                                        <span className="font-semibold">JSON-LD Parse Errors: </span>
                                        {pg.jsonLdErrors.join('; ')}
                                      </div>
                                    )}
                                  </div>
                                </div>

                                {pg.jsonLdEntities && pg.jsonLdEntities.length > 0 && (
                                  <div className="space-y-1 pt-1 border-t border-border/50">
                                    <span className="font-semibold text-text">
                                      Extracted JSON-LD Entities ({pg.jsonLdEntities.length}):
                                    </span>
                                    <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                                      {(() => {
                                        const seen = new Map<string, number>();
                                        return pg.jsonLdEntities.map((ent) => {
                                          const base = `${(ent.types ?? []).join(',')}|${ent.name ?? ''}|${ent.description ?? ''}`;
                                          const occ = (seen.get(base) ?? 0) + 1;
                                          seen.set(base, occ);
                                          return (
                                            <div
                                              key={`${base}#${occ}`}
                                              className="rounded border border-border bg-surface p-2 space-y-0.5"
                                            >
                                              <div className="font-mono text-[11px] text-brand">
                                                {(ent.types ?? []).join(', ') || 'Thing'}
                                                {ent.name ? ` — ${ent.name}` : ''}
                                              </div>
                                              {ent.description && (
                                                <p className="text-[11px] text-text-muted line-clamp-2">
                                                  {ent.description}
                                                </p>
                                              )}
                                              {ent.sameAs && ent.sameAs.length > 0 && (
                                                <div className="text-[10px] font-mono text-text-muted truncate">
                                                  sameAs: {ent.sameAs.join(', ')}
                                                </div>
                                              )}
                                            </div>
                                          );
                                        });
                                      })()}
                                    </div>
                                  </div>
                                )}

                                {pg.textSnippet && (
                                  <div className="pt-1 border-t border-border/50">
                                    <span className="font-semibold text-text">
                                      Visible Body Snippet:{' '}
                                    </span>
                                    <span className="text-text-muted">{pg.textSnippet}</span>
                                  </div>
                                )}
                              </td>
                            </tr>
                          )}
                        </React.Fragment>
                      );
                    })
                    )}
                  </tbody>
                </table>
                </div>

                {filteredCrawledPages.length > CRAWL_TABLE_PAGE_SIZE && (
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-2 text-body-xs text-text-muted">
                    <span>
                      Showing{' '}
                      <strong className="text-text">
                        {clampedPageTableIdx * CRAWL_TABLE_PAGE_SIZE + 1}–
                        {Math.min(
                          (clampedPageTableIdx + 1) * CRAWL_TABLE_PAGE_SIZE,
                          filteredCrawledPages.length,
                        )}
                      </strong>{' '}
                      of <strong className="text-text">{filteredCrawledPages.length}</strong>{' '}
                      {filteredCrawledPages.length !== activePages.length
                        ? `filtered (${activePages.length} total)`
                        : 'crawled'}{' '}
                      pages
                    </span>
                    <div className="flex items-center gap-2">
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={clampedPageTableIdx === 0}
                        onClick={() => setPageTableIdx((p) => Math.max(0, p - 1))}
                      >
                        Previous
                      </Button>
                      <span className="font-mono">
                        Page {clampedPageTableIdx + 1} / {totalPageTableSlices}
                      </span>
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={clampedPageTableIdx >= totalPageTableSlices - 1}
                        onClick={() =>
                          setPageTableIdx((p) => Math.min(totalPageTableSlices - 1, p + 1))
                        }
                      >
                        Next
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </Panel>

      <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
        <CandorStat
          label={historyScope === 'latest' && data?.live ? 'Latest Cycle AI Probes' : 'Live AI Probes'}
          value={liveAiProbes.length}
          honesty={data?.live ? 'high' : 'medium'}
          honestyDetail={[
            `${scopedProbes.length} ${historyScope === 'latest' && data?.live ? 'latest-cycle' : 'total'} observations (${crawlFallbackProbes.length} crawl-fallback check(s) excluded from AI citation rate; ${probeWindow.totalBrandProbes} brand probes across ${probeWindow.cycleCount} cycle(s) stored)`,
          ]}
        />
        <CandorStat
          label="Live AI Citations"
          value={citedCount}
          unit={liveAiProbes.length > 0 ? `/${liveAiProbes.length}` : ''}
          honesty={liveAiProbes.length > 0 ? 'high' : 'low'}
          honestyDetail={['Counts only real LLM answers (live_api) citing canonical brand domain']}
        />
        <CandorStat
          label="Live AI Citation Share"
          value={citationPct !== null ? `${citationPct}%` : 'N/A'}
          honesty={liveAiProbes.length > 0 ? 'high' : 'low'}
          honestyDetail={[
            liveAiProbes.length > 0
              ? `Strictly ${citedCount}/${liveAiProbes.length} live AI answer(s); web-grounded fallbacks excluded`
              : 'No live AI provider probes recorded yet (configure API keys to measure AI citations)',
          ]}
        />
        <CandorStat
          label="Crawl Readiness Checks"
          value={crawlFallbackProbes.length > 0 ? `${crawlReadyCount}/${crawlFallbackProbes.length}` : '0'}
          honesty={crawlFallbackProbes.length > 0 ? 'medium' : 'low'}
          honestyDetail={['Surfaces without API keys check site crawlability only (never counted as AI citations)']}
        />
      </div>

      <Panel
        variant="outlined"
        density="comfortable"
        title="Surface Probe Observations"
        subtitle={
          historyScope === 'latest' && data?.live
            ? `Showing latest cycle (${probeWindow.latestCycleProbes.length} probes for ${brandName || 'brand'}) · ${probes.length} total saved in history`
            : `Showing all ${probes.length} persisted probe observations across history`
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {data?.live && (
              <fieldset
                aria-label="Observation history scope"
                className="inline-flex rounded-md border border-border bg-surface p-0.5 text-body-xs m-0 min-w-0"
              >
                <button
                  type="button"
                  onClick={() => setHistoryScope('latest')}
                  className={`px-2.5 py-1 rounded transition-colors ${
                    historyScope === 'latest'
                      ? 'bg-brand text-white font-medium'
                      : 'text-text-muted hover:text-text'
                  }`}
                >
                  Latest Cycle ({probeWindow.latestCycleProbes.length})
                </button>
                <button
                  type="button"
                  onClick={() => setHistoryScope('all')}
                  className={`px-2.5 py-1 rounded transition-colors ${
                    historyScope === 'all'
                      ? 'bg-brand text-white font-medium'
                      : 'text-text-muted hover:text-text'
                  }`}
                >
                  All History ({probes.length})
                </button>
              </fieldset>
            )}
            <div className="relative w-64">
              <Search className="h-4 w-4 text-text-muted absolute left-2.5 top-2.5" />
              <input
                type="text"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                placeholder="Search probes..."
                className="w-full h-9 pl-8 pr-3 rounded-md border border-border bg-surface text-body-sm text-text"
              />
            </div>
          </div>
        }
      >
        {isLoading ? (
          <p className="text-body-sm text-text-muted py-6">Loading probe observations...</p>
        ) : filteredProbes.length === 0 ? (
          <EmptyStates.NoPerceptionData
            customPrimaryAction={{
              label: 'Run Probe',
              onClick: () => probeMutation.mutate(selectedSurface),
            }}
          />
        ) : (
          <div className="divide-y divide-border">
            {filteredProbes.map((probe, idx) => (
              <div key={probe.id ?? idx} className="py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div className="space-y-1 min-w-0">
                  <div className="flex items-center gap-2">
                    <Badge variant="outline" size="xs">
                      {probe.surface ?? 'CHATGPT'}
                    </Badge>
                    {historyScope === 'all' && probe.brandName && (
                      <Badge variant="outline" size="xs">
                        {probe.brandName}
                      </Badge>
                    )}
                    {probe.mode === 'live_web_grounded' ? (
                      probe.crawlReady ? (
                        <span className="inline-flex items-center gap-1 text-body-xs text-text-muted">
                          <CheckCircle2 className="h-3.5 w-3.5 text-brand" /> Crawl Ready (Not AI Cited)
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-body-xs text-warning">
                          <XCircle className="h-3.5 w-3.5" /> Crawl Gap / Blocked
                        </span>
                      )
                    ) : probe.cited ? (
                      <span className="inline-flex items-center gap-1 text-body-xs text-success">
                        <CheckCircle2 className="h-3.5 w-3.5" /> Cited
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-body-xs text-warning">
                        <XCircle className="h-3.5 w-3.5" /> Uncited
                      </span>
                    )}
                    {probe.stance && (
                      <Badge
                        variant={
                          probe.stance === 'POSITIVE'
                            ? 'success'
                            : probe.stance === 'NEGATIVE' || probe.stance === 'MISREPRESENTED'
                              ? 'critical'
                              : probe.stance === 'OMITTED'
                                ? 'warning'
                                : 'outline'
                        }
                        size="xs"
                      >
                        {probe.stance}
                      </Badge>
                    )}
                    {probe.mode && (
                      <Badge variant={probe.mode === 'live_api' ? 'success' : 'warning'} size="xs">
                        {modeLabel(probe.mode)}
                      </Badge>
                    )}
                    {typeof probe.confidence === 'number' && (
                      <span className="text-body-xs text-text-muted font-mono">
                        {probe.mode === 'live_api' ? (
                          <>
                            conf {(probe.confidence * 100).toFixed(0)}%
                            {typeof probe.ciLower === 'number' &&
                            typeof probe.ciUpper === 'number' &&
                            probe.ciUpper > 0
                              ? ` [${(probe.ciLower * 100).toFixed(0)}–${(probe.ciUpper * 100).toFixed(0)}%]`
                              : ''}
                            {typeof probe.sampleCount === 'number' && probe.sampleCount > 0
                              ? ` (n=${probe.sampleCount})`
                              : ''}
                          </>
                        ) : probe.mode === 'live_web_grounded' ? (
                          <>readiness {(probe.confidence * 100).toFixed(0)}% (crawl check)</>
                        ) : (
                          <>conf {(probe.confidence * 100).toFixed(0)}%</>
                        )}
                        {typeof probe.latencyMs === 'number' ? ` · ${probe.latencyMs}ms` : ''}
                      </span>
                    )}
                  </div>
                  <p className="text-body-sm font-medium text-text">{probe.query ?? 'Brand perception query'}</p>
                  {probe.answerSnippet && (
                    <p className="text-body-xs text-text-muted line-clamp-3">{probe.answerSnippet}</p>
                  )}
                  {(probe.identificationStrategy ||
                    probe.extractStatus ||
                    (probe.kgNodeIds && probe.kgNodeIds.length > 0) ||
                    probe.conflictType) && (
                    <div className="flex flex-wrap items-center gap-1.5 pt-1">
                      {probe.identificationStrategy && (
                        <Badge
                          variant={probe.identificationStrategy === 'RCT_ELIGIBLE' ? 'success' : 'outline'}
                          size="xs"
                        >
                          {probe.identificationStrategy}
                        </Badge>
                      )}
                      {probe.extractStatus && (
                        <Badge
                          variant={probe.extractStatus === 'OK' && probe.extractGrounded ? 'success' : 'outline'}
                          size="xs"
                        >
                          {probe.extractStatus === 'OK' && probe.extractModelId
                            ? `Extract: ${probe.extractModelId}${probe.extractGrounded ? ' ✓' : ''}`
                            : `Extract: ${probe.extractStatus}`}
                        </Badge>
                      )}
                      {probe.kgNodeIds && probe.kgNodeIds.length > 0 && (
                        <Badge variant="outline" size="xs">
                          KG: {probe.kgNodeIds.length} node{probe.kgNodeIds.length === 1 ? '' : 's'}
                        </Badge>
                      )}
                      {probe.conflictType && (
                        <Badge
                          variant={
                            probe.conflictType === 'AMBIGUOUS' || probe.conflictType === 'WRONG'
                              ? 'critical'
                              : 'warning'
                          }
                          size="xs"
                        >
                          Conflict: {probe.conflictType}
                        </Badge>
                      )}
                    </div>
                  )}
                  {(probe.stanceReason ||
                    (probe.stanceDistribution &&
                      Object.keys(probe.stanceDistribution).length > 0 &&
                      (probe.sampleCount ?? 1) > 1)) && (
                    <div className="flex flex-wrap items-center gap-2 text-[11px] text-text-muted">
                      {probe.stanceReason && <span>Stance basis: {probe.stanceReason}</span>}
                      {probe.stanceDistribution &&
                        (probe.sampleCount ?? 1) > 1 && (
                          <span className="font-mono">
                            (
                            {Object.entries(probe.stanceDistribution)
                              .filter(([, cnt]) => cnt > 0)
                              .map(([lbl, cnt]) => `${cnt} ${lbl}`)
                              .join(' · ')}
                            )
                          </span>
                        )}
                    </div>
                  )}
                  {((probe.matchedTopics && probe.matchedTopics.length > 0) ||
                    (probe.missingTopics && probe.missingTopics.length > 0)) && (
                    <div className="flex flex-wrap items-center gap-1.5 pt-1 text-body-xs">
                      {probe.matchedTopics && probe.matchedTopics.length > 0 && (
                        <>
                          <span className="text-text-muted">Matched:</span>
                          {probe.matchedTopics.map((topic) => (
                            <Badge key={`m-${topic}`} variant="outline" size="xs">
                              {topic}
                            </Badge>
                          ))}
                        </>
                      )}
                      {probe.missingTopics && probe.missingTopics.length > 0 && (
                        <>
                          <span className="text-warning">Missing on site:</span>
                          {probe.missingTopics.map((topic) => (
                            <Badge key={`miss-${topic}`} variant="warning" size="xs">
                              {topic}
                            </Badge>
                          ))}
                        </>
                      )}
                    </div>
                  )}
                  {probe.citedSources && probe.citedSources.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 pt-1">
                      {probe.citedSources.slice(0, 4).map((src) => (
                        <a
                          key={src}
                          href={src}
                          target="_blank"
                          rel="noreferrer noopener"
                          className="text-body-xs font-mono px-2 py-0.5 rounded border border-border text-text-muted hover:text-text max-w-[260px] truncate"
                        >
                          {src.replace(/^https?:\/\//, '')}
                        </a>
                      ))}
                    </div>
                  )}
                  {probe.mode === 'live_web_grounded' && probe.matchedUrls && probe.matchedUrls.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5 pt-1">
                      <span className="text-[11px] text-text-muted">Crawl-matched pages (not AI citations):</span>
                      {probe.matchedUrls.slice(0, 3).map((src) => (
                        <a
                          key={`cm-${src}`}
                          href={src}
                          target="_blank"
                          rel="noreferrer noopener"
                          className="text-body-xs font-mono px-2 py-0.5 rounded border border-border/70 text-text-muted hover:text-text max-w-[240px] truncate"
                        >
                          {src.replace(/^https?:\/\//, '')}
                        </a>
                      ))}
                    </div>
                  )}
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => (window.location.href = `/conflicts?surface=${encodeURIComponent(probe.surface ?? 'CHATGPT')}`)}
                  >
                    Inspect Conflicts
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </Panel>
    </div>
  );
}
