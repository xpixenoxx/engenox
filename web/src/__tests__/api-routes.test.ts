// web/src/__tests__/api-routes.test.ts
// Unit tests for Next.js BFF API routes verifying auth enforcement, tenant header forwarding, and offline fallbacks.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/session', () => ({
  getSession: vi.fn(),
  mintServiceToken: vi.fn(),
}));

import { getSession, mintServiceToken } from '@/lib/auth/session';
import { GET as getCycles, POST as postCycles } from '@/app/api/cycles/route';
import { GET as getInterventions, POST as postInterventions } from '@/app/api/interventions/route';
import { GET as getPerception, POST as postPerception } from '@/app/api/perception/route';
import { GET as getConflicts, POST as postConflicts } from '@/app/api/conflicts/route';
import { POST as postCrawl } from '@/app/api/crawl/route';
import {
  GET as getCompetitorHealth,
  POST as postCompetitorBenchmark,
} from '@/app/api/competitors/benchmark/route';
import { GET as getDecision, POST as postDecision } from '@/app/api/decision/route';
import {
  GET as getInterventionById,
  POST as postInterventionAction,
} from '@/app/api/interventions/[id]/route';
import { GET as getDial, POST as postDial } from '@/app/api/dial/route';
import { GET as getReport, POST as postReport } from '@/app/api/report/route';
import { GET as getConsent, POST as postConsent } from '@/app/api/consent/route';
import { GET as getSettings, POST as postSettings } from '@/app/api/settings/route';
import { GET as getSystemStatus } from '@/app/api/system/status/route';
import { DELETE as deleteGitHub, GET as getGitHub, POST as postGitHub } from '@/app/api/github/route';
import { GET as getBrandCard, PUT as putBrandCard } from '@/app/api/brand-card/route';
import { GET as getCompetitors, PUT as putCompetitors } from '@/app/api/competitors/route';
import { GET as getPixel, POST as postPixel } from '@/app/api/pixel/route';
import { GET as getPixelScript } from '@/app/api/pixel/script/route';
import { OPTIONS as optionsPixelCollect, POST as postPixelCollect } from '@/app/api/pixel/collect/route';
import { GET as getEventsStream } from '@/app/api/events/stream/route';

const MOCK_SESSION = {
  sub: 'dev-user-1',
  tenantId: '00000000-0000-0000-0000-000000000001',
  email: 'dev@engenox.local',
};

describe('BFF API routes', () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    vi.mocked(getSession).mockReset();
    vi.mocked(mintServiceToken).mockReset();
    fetchMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns 401 across protected endpoints when session is absent', async () => {
    vi.mocked(getSession).mockResolvedValue(null);

    const cyclesPost = await postCycles(new Request('http://localhost/api/cycles', { method: 'POST' }));
    const cyclesGet = await getCycles(new Request('http://localhost/api/cycles?workflowId=wf-1'));
    const perceptionGet = await getPerception();
    const interventionsGet = await getInterventions();
    const reportGet = await getReport();

    expect(cyclesPost.status).toBe(401);
    expect(cyclesGet.status).toBe(401);
    expect(perceptionGet.status).toBe(401);
    expect(interventionsGet.status).toBe(401);
    expect(reportGet.status).toBe(401);
  });

  it('forwards authenticated StartAtlasCycle with minted Bearer token', async () => {
    vi.mocked(getSession).mockResolvedValue(MOCK_SESSION);
    vi.mocked(mintServiceToken).mockResolvedValue('service-jwt-token');
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ workflowId: 'wf-123', runId: 'run-456' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const res = await postCycles(
      new Request('http://localhost/api/cycles', {
        method: 'POST',
        body: JSON.stringify({ surfaceIds: ['CHATGPT'] }),
      }),
    );
    const json = (await res.json()) as { workflowId?: string; live?: boolean };

    expect(res.status).toBe(200);
    expect(json.live).toBe(true);
    expect(json.workflowId).toBe('wf-123');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toContain('/engenox.service.v1.ControlPlaneService/StartAtlasCycle');
    const headers = new Headers(init?.headers);
    expect(headers.get('Authorization')).toBe('Bearer service-jwt-token');
  });

  it('forwards X-Tenant-Id on Perception, Interventions, and Report requests', async () => {
    vi.mocked(getSession).mockResolvedValue(MOCK_SESSION);
    fetchMock.mockImplementation(async () =>
      new Response(JSON.stringify({ probes: [], proposals: [], outcomes: [{ visibilityScore: 88 }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const pRes = await postPerception(
      new Request('http://localhost/api/perception', {
        method: 'POST',
        body: JSON.stringify({ surface: 'PERPLEXITY', fastPartial: true }),
      }),
    );
    expect(pRes.status).toBe(200);

    const iRes = await postInterventions(
      new Request('http://localhost/api/interventions', {
        method: 'POST',
        body: JSON.stringify({ conflictId: 'conf_1' }),
      }),
    );
    expect(iRes.status).toBe(200);

    const rRes = await getReport();
    const rJson = (await rRes.json()) as { live?: boolean; outcomes?: unknown[] };
    expect(rRes.status).toBe(200);
    expect(rJson.live).toBe(true);
    expect(rJson.outcomes).toHaveLength(1);
    expect(String(fetchMock.mock.calls[0]![0])).toContain('/FastPartialProbe');
    expect(String(fetchMock.mock.calls[1]![0])).toContain('/ProposeIntervention');
  });

  it('preserves brand context on fastPartial probe by routing to /v1/probes with samples=1', async () => {
    vi.mocked(getSession).mockResolvedValue(MOCK_SESSION);
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          observations: [{ surface: 'GEMINI', cited: true, brandMentioned: true, confidence: 0.9 }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const res = await postPerception(
      new Request('http://localhost/api/perception', {
        method: 'POST',
        body: JSON.stringify({
          fastPartial: true,
          surface: 'GEMINI',
          brandName: 'Giva',
          brandWebsite: 'https://web.giva.co',
          query: 'What does Giva do?',
          competitors: ['CaratLane'],
        }),
      }),
    );
    const json = (await res.json()) as { hasPresence?: boolean; presence?: string; confidence?: number };
    expect(res.status).toBe(200);
    expect(json.hasPresence).toBe(true);
    expect(json.presence).toBe('cited');
    expect(json.confidence).toBe(0.9);
    expect(String(fetchMock.mock.calls[0]![0])).toContain('/v1/probes');
    const sentBody = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body)) as Record<string, unknown>;
    expect(sentBody.brandName).toBe('Giva');
    expect(sentBody.brandWebsite).toBe('https://web.giva.co');
    expect(sentBody.samples).toBe(1);
  });

  it('proxies POST/GET /api/perception to /v1/probes with tenant header and brand context', async () => {
    vi.mocked(getSession).mockResolvedValue(MOCK_SESSION);
    fetchMock.mockImplementation(async () =>
      new Response(JSON.stringify({ observations: [{ surface: 'PERPLEXITY', cited: true }], probes: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const res = await postPerception(
      new Request('http://localhost/api/perception', {
        method: 'POST',
        body: JSON.stringify({
          surface: 'ALL',
          query: 'What does Pixenox do?',
          brandName: 'Pixenox',
          brandWebsite: 'https://pixenox.com',
          samples: 3,
        }),
      }),
    );
    expect(res.status).toBe(200);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toContain('/v1/probes');
    expect(new Headers(init?.headers).get('X-Tenant-Id')).toBe(MOCK_SESSION.tenantId);
    expect(JSON.parse(String(init?.body))).toMatchObject({
      surface: 'ALL',
      query: 'What does Pixenox do?',
      brandName: 'Pixenox',
      brandWebsite: 'https://pixenox.com',
    });

    const listRes = await getPerception();
    expect(String(fetchMock.mock.calls[1]![0])).toContain('/v1/probes');
    expect(await listRes.json()).toMatchObject({ live: true });
  });

  it('gracefully degrades GET endpoints to live: false when upstreams are unreachable', async () => {
    vi.mocked(getSession).mockResolvedValue(MOCK_SESSION);
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));

    const pRes = await getPerception();
    const iRes = await getInterventions();
    const rRes = await getReport();

    expect((await pRes.json()) as { live: boolean }).toMatchObject({ live: false, probes: [] });
    expect((await iRes.json()) as { live: boolean }).toMatchObject({ live: false, proposals: [] });
    expect((await rRes.json()) as { live: boolean }).toMatchObject({ live: false, outcomes: [] });
  });

  it('enforces auth, validates URLs, and proxies POST /api/crawl with X-Tenant-Id', async () => {
    vi.mocked(getSession).mockResolvedValueOnce(null);
    const unauth = await postCrawl(
      new Request('http://localhost/api/crawl', {
        method: 'POST',
        body: JSON.stringify({ url: 'https://pixenox.com' }),
      }),
    );
    expect(unauth.status).toBe(401);

    vi.mocked(getSession).mockResolvedValue(MOCK_SESSION);
    const badUrl = await postCrawl(
      new Request('http://localhost/api/crawl', {
        method: 'POST',
        body: JSON.stringify({ url: 'ftp://bad.local' }),
      }),
    );
    expect(badUrl.status).toBe(400);

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ targetUrl: 'https://pixenox.com/', pagesCrawled: 3, score: { overall: 85 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const okRes = await postCrawl(
      new Request('http://localhost/api/crawl', {
        method: 'POST',
        body: JSON.stringify({ url: 'https://pixenox.com', maxPages: 10, maxDepth: 2 }),
      }),
    );
    expect(okRes.status).toBe(200);
    expect((await okRes.json()) as { live: boolean; pagesCrawled: number }).toMatchObject({
      live: true,
      pagesCrawled: 3,
    });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toContain('/v1/crawl');
    expect(new Headers(init?.headers).get('X-Tenant-Id')).toBe(MOCK_SESSION.tenantId);

    fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const offline = await postCrawl(
      new Request('http://localhost/api/crawl', {
        method: 'POST',
        body: JSON.stringify({ url: 'https://pixenox.com' }),
      }),
    );
    expect(offline.status).toBe(503);
  });

  it('diagnoses live conflicts on GET/POST /api/conflicts, enforces 401, and degrades offline', async () => {
    vi.mocked(getSession).mockResolvedValueOnce(null);
    const unauth = await getConflicts(new Request('http://localhost/api/conflicts'));
    expect(unauth.status).toBe(401);

    vi.mocked(getSession).mockResolvedValue(MOCK_SESSION);
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            probes: [
              {
                id: 'prb-gemini-confusion',
                surface: 'GEMINI',
                mode: 'live_api',
                modelId: 'gemini-3.8-flash',
                query: 'What does Pixenox do?',
                answerSnippet: 'There is no widely recognized tech company named "Pixenox", might be a slight misspelling: 1. Pixeon',
                cited: false,
                brandDomainCited: false,
                citedSources: [],
                stance: 'MISREPRESENTED',
                observedAt: '2026-12-13T06:30:00Z',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ status: 'ok' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

    const liveRes = await postConflicts(
      new Request('http://localhost/api/conflicts', {
        method: 'POST',
        body: JSON.stringify({
          brandCard: { name: 'Pixenox', website: 'https://pixenox.com' },
        }),
      }),
    );
    expect(liveRes.status).toBe(200);
    const liveJson = (await liveRes.json()) as {
      live: boolean;
      decisionLive: boolean;
      conflicts: { conflictType: string; surface: string; severity: string }[];
    };
    expect(liveJson.live).toBe(true);
    expect(liveJson.decisionLive).toBe(true);
    expect(liveJson.conflicts).toHaveLength(1);
    expect(liveJson.conflicts[0]).toMatchObject({
      conflictType: 'AMBIGUOUS',
      surface: 'gemini',
      severity: 'critical',
    });
    expect(new Headers(fetchMock.mock.calls[0]![1]?.headers).get('X-Tenant-Id')).toBe(MOCK_SESSION.tenantId);

    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    const offlineRes = await getConflicts(new Request('http://localhost/api/conflicts'));
    expect((await offlineRes.json()) as { live: boolean; conflicts: unknown[] }).toMatchObject({
      live: false,
      conflicts: [],
    });
  });

  it('enforces auth, URL validation, and X-Tenant-Id forwarding on /api/competitors/benchmark', async () => {
    vi.mocked(getSession).mockResolvedValue(null);
    const unauth = await postCompetitorBenchmark(
      new Request('http://localhost/api/competitors/benchmark', { method: 'POST' }),
    );
    expect(unauth.status).toBe(401);
    const unauthHealth = await getCompetitorHealth();
    expect(unauthHealth.status).toBe(401);

    vi.mocked(getSession).mockResolvedValue(MOCK_SESSION);
    const badUrl = await postCompetitorBenchmark(
      new Request('http://localhost/api/competitors/benchmark', {
        method: 'POST',
        body: JSON.stringify({ name: 'Rival', website: 'bad url' }),
      }),
    );
    expect(badUrl.status).toBe(400);

    fetchMock
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ observations: [{ surface: 'CHATGPT', cited: true }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ pagesCrawled: 2, score: { overall: 82 } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

    const okRes = await postCompetitorBenchmark(
      new Request('http://localhost/api/competitors/benchmark', {
        method: 'POST',
        body: JSON.stringify({
          name: 'CaratLane',
          website: 'https://www.caratlane.com',
          industry: 'Jewellery',
        }),
      }),
    );
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as { live: boolean; probes: unknown[]; crawl: Record<string, unknown> };
    expect(okJson.live).toBe(true);
    expect(okJson.probes).toHaveLength(1);
    expect(okJson.crawl).toMatchObject({ pagesCrawled: 2 });
    expect(String(fetchMock.mock.calls[0]![0])).toContain('/v1/probes');
    expect(String(fetchMock.mock.calls[1]![0])).toContain('/v1/crawl');
    expect(new Headers(fetchMock.mock.calls[0]![1]?.headers).get('X-Tenant-Id')).toBe(MOCK_SESSION.tenantId);
    expect(new Headers(fetchMock.mock.calls[1]![1]?.headers).get('X-Tenant-Id')).toBe(MOCK_SESSION.tenantId);

    fetchMock.mockReset();
    const missingQueryRes = await postCompetitorBenchmark(
      new Request('http://localhost/api/competitors/benchmark', {
        method: 'POST',
        body: JSON.stringify({
          mode: 'head_to_head',
          brand: { name: 'Giva', website: 'https://web.giva.co' },
        }),
      }),
    );
    expect(missingQueryRes.status).toBe(400);

    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          observations: [
            {
              surface: 'GEMINI',
              mode: 'live_api',
              answerSnippet: 'Giva and CaratLane are leading jewellery brands.',
              citedSources: ['https://web.giva.co/'],
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const h2hRes = await postCompetitorBenchmark(
      new Request('http://localhost/api/competitors/benchmark', {
        method: 'POST',
        body: JSON.stringify({
          mode: 'head_to_head',
          query: 'Who are the best jewellery brands in India?',
          brand: { name: 'Giva', website: 'https://web.giva.co', industry: 'Jewellery' },
          samples: 1,
        }),
      }),
    );
    expect(h2hRes.status).toBe(200);
    const h2hJson = (await h2hRes.json()) as {
      live: boolean;
      mode: string;
      query: string;
      probes: unknown[];
    };
    expect(h2hJson.live).toBe(true);
    expect(h2hJson.mode).toBe('head_to_head');
    expect(h2hJson.query).toBe('Who are the best jewellery brands in India?');
    expect(h2hJson.probes).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]![0])).toContain('/v1/probes');
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toMatchObject({
      surface: 'ALL',
      query: 'Who are the best jewellery brands in India?',
      brandName: 'Giva',
      brandWebsite: 'https://web.giva.co',
    });
  });

  it('enforces session auth on /api/decision and forwards X-Tenant-Id + BrandCard to DecisionService', async () => {
    vi.mocked(getSession).mockResolvedValue(null);
    const unauthGet = await getDecision(new Request('http://localhost/api/decision'));
    const unauthPost = await postDecision(
      new Request('http://localhost/api/decision', { method: 'POST', body: '{}' }),
    );
    expect(unauthGet.status).toBe(401);
    expect(unauthPost.status).toBe(401);

    vi.mocked(getSession).mockResolvedValue(MOCK_SESSION);
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          traceId: 'web-decision-1',
          acceptedCount: 1,
          audits: [{ conflictId: 'conf-1', outcome: 'ACCEPTED', verifierPassed: true }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const res = await postDecision(
      new Request('http://localhost/api/decision', {
        method: 'POST',
        body: JSON.stringify({
          conflictId: 'conf-1',
          brandCard: { name: 'Nike', website: 'https://www.nike.in', industry: 'Sportswear' },
        }),
      }),
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as { live: boolean; acceptedCount: number };
    expect(json.live).toBe(true);
    expect(json.acceptedCount).toBe(1);
    expect(String(fetchMock.mock.calls[0]![0])).toContain('/v1/decisions/propose');
    expect(new Headers(fetchMock.mock.calls[0]![1]?.headers).get('X-Tenant-Id')).toBe(MOCK_SESSION.tenantId);
  });

  it('enforces auth, validates actions, and proxies /api/interventions/[id] GET & POST lifecycle', async () => {
    vi.mocked(getSession).mockResolvedValueOnce(null);
    const unauthGet = await getInterventionById(
      new Request('http://localhost/api/interventions/prop-1'),
      { params: Promise.resolve({ id: 'prop-1' }) },
    );
    expect(unauthGet.status).toBe(401);

    vi.mocked(getSession).mockResolvedValue(MOCK_SESSION);
    const badAction = await postInterventionAction(
      new Request('http://localhost/api/interventions/prop-1', {
        method: 'POST',
        body: JSON.stringify({ action: 'delete-everything' }),
      }),
      { params: Promise.resolve({ id: 'prop-1' }) },
    );
    expect(badAction.status).toBe(400);

    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            proposal: {
              proposalId: 'prop-1',
              state: 'PROPOSAL_STATE_OPEN',
              manifest: { signatureVerified: true, rollbackHash: 'abc123' },
            },
            mode: 'local-staged-pr',
            llmCount: 0,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            proposal: { proposalId: 'prop-1', state: 'PROPOSAL_STATE_MERGED', mergeCommitSha: 'local-merge-1' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            proposal: { proposalId: 'prop-1', state: 'PROPOSAL_STATE_ROLLED_BACK' },
            rollbackHashApplied: 'abc123',
            dialDemoted: true,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

    const getRes = await getInterventionById(
      new Request('http://localhost/api/interventions/prop-1'),
      { params: Promise.resolve({ id: 'prop-1' }) },
    );
    expect(getRes.status).toBe(200);
    expect((await getRes.json()) as { live: boolean; llmCount: number }).toMatchObject({
      live: true,
      llmCount: 0,
    });
    expect(String(fetchMock.mock.calls[0]![0])).toContain('/v1/proposals/prop-1');
    expect(new Headers(fetchMock.mock.calls[0]![1]?.headers).get('X-Tenant-Id')).toBe(
      MOCK_SESSION.tenantId,
    );

    const mergeRes = await postInterventionAction(
      new Request('http://localhost/api/interventions/prop-1', {
        method: 'POST',
        body: JSON.stringify({ action: 'merge' }),
      }),
      { params: Promise.resolve({ id: 'prop-1' }) },
    );
    expect(mergeRes.status).toBe(200);
    expect(String(fetchMock.mock.calls[1]![0])).toContain('/v1/proposals/prop-1/merge');

    const rbRes = await postInterventionAction(
      new Request('http://localhost/api/interventions/prop-1', {
        method: 'POST',
        body: JSON.stringify({ action: 'rollback', reason: 'test revert' }),
      }),
      { params: Promise.resolve({ id: 'prop-1' }) },
    );
    expect(rbRes.status).toBe(200);
    expect(String(fetchMock.mock.calls[2]![0])).toContain('/v1/proposals/prop-1/rollback');
  });

  it('enforces auth, proxies /api/dial GET & POST (escalate/demote/regret), and degrades offline', async () => {
    vi.mocked(getSession).mockResolvedValueOnce(null);
    const unauthDial = await getDial();
    expect(unauthDial.status).toBe(401);

    vi.mocked(getSession).mockResolvedValue(MOCK_SESSION);
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            currentDialLevel: 'propose',
            currentDialPosition: 1,
            threeAxis: { axesCleared: 0 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            decision: 'deny',
            reasons: ['escalation denied: only 0/3 axes cleared'],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            recorded: 'regret',
            dial: { currentDialLevel: 'read', currentDialPosition: 0 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

    const getRes = await getDial();
    expect(getRes.status).toBe(200);
    expect((await getRes.json()) as { live: boolean; currentDialLevel: string }).toMatchObject({
      live: true,
      currentDialLevel: 'propose',
    });

    const escRes = await postDial(
      new Request('http://localhost/api/dial', {
        method: 'POST',
        body: JSON.stringify({ action: 'escalate', dialLevel: 'execute_with_approval' }),
      }),
    );
    expect(escRes.status).toBe(200);
    expect((await escRes.json()) as { decision: string }).toMatchObject({ decision: 'deny' });
    expect(String(fetchMock.mock.calls[1]![0])).toContain('/v1/dial/evaluate');

    const regretRes = await postDial(
      new Request('http://localhost/api/dial', {
        method: 'POST',
        body: JSON.stringify({ action: 'regret' }),
      }),
    );
    expect(regretRes.status).toBe(200);
    expect(String(fetchMock.mock.calls[2]![0])).toContain('/v1/dial/alert');

    fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const offlineDial = await getDial();
    expect((await offlineDial.json()) as { live: boolean }).toMatchObject({ live: false });
  });

  it('enforces auth, validates actions, and proxies POST /api/report for causal pipeline & quarantine review', async () => {
    vi.mocked(getSession).mockResolvedValueOnce(null);
    const unauthPost = await postReport(
      new Request('http://localhost/api/report', {
        method: 'POST',
        body: JSON.stringify({ action: 'run_pipeline' }),
      }),
    );
    expect(unauthPost.status).toBe(401);

    vi.mocked(getSession).mockResolvedValue(MOCK_SESSION);
    const badAction = await postReport(
      new Request('http://localhost/api/report', {
        method: 'POST',
        body: JSON.stringify({ action: 'invalid_action' }),
      }),
    );
    expect(badAction.status).toBe(400);

    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            outcome_id: 'out-pipe-1',
            corpus_written: true,
            signature_verified: true,
            contrarian_block: ['Preliminary calibration in flight'],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status: 'overridden',
            corpus_written: true,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

    const pipeRes = await postReport(
      new Request('http://localhost/api/report', {
        method: 'POST',
        body: JSON.stringify({
          action: 'run_pipeline',
          scenario: 'clean',
          interventionId: 'int-test-1',
        }),
      }),
    );
    expect(pipeRes.status).toBe(200);
    expect((await pipeRes.json()) as { live: boolean; corpus_written: boolean }).toMatchObject({
      live: true,
      corpus_written: true,
    });
    expect(String(fetchMock.mock.calls[0]![0])).toContain('/v1/measurements/pipeline');
    const pipeHeaders = new Headers(fetchMock.mock.calls[0]![1]?.headers);
    expect(pipeHeaders.get('X-Tenant-ID')).toBe(MOCK_SESSION.tenantId);
    expect(pipeHeaders.get('Idempotency-Key')).toBeTruthy();

    const revRes = await postReport(
      new Request('http://localhost/api/report', {
        method: 'POST',
        body: JSON.stringify({
          action: 'review_quarantine',
          outcomeId: 'out-q-1',
          override: true,
          justification: 'Verified attribution',
        }),
      }),
    );
    expect(revRes.status).toBe(200);
    expect(String(fetchMock.mock.calls[1]![0])).toContain('/v1/corpus/quarantine/out-q-1/review');
    expect(new Headers(fetchMock.mock.calls[1]![1]?.headers).get('X-Tenant-ID')).toBe(
      MOCK_SESSION.tenantId,
    );
  });

  it('enforces auth, validates inputs, and proxies /api/consent & /api/system/status', async () => {
    vi.mocked(getSession).mockResolvedValueOnce(null);
    expect((await getConsent()).status).toBe(401);

    vi.mocked(getSession).mockResolvedValueOnce(null);
    expect((await getSystemStatus()).status).toBe(401);

    vi.mocked(getSession).mockResolvedValue(MOCK_SESSION);
    const badConsent = await postConsent(
      new Request('http://localhost/api/consent', {
        method: 'POST',
        body: JSON.stringify({ surface: 'UNKNOWN', action: 'revoke' }),
      }),
    );
    expect(badConsent.status).toBe(400);

    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            tenantId: MOCK_SESSION.tenantId,
            surfaces: [{ surface: 'CHATGPT', status: 'GRANTED', strategy: 'RCT_ELIGIBLE' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            tenantId: MOCK_SESSION.tenantId,
            surface: { surface: 'GEMINI', status: 'REVOKED', strategy: 'OBSERVATIONAL' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

    const consentGet = await getConsent();
    expect(consentGet.status).toBe(200);
    expect((await consentGet.json()) as { live: boolean }).toMatchObject({ live: true });
    expect(String(fetchMock.mock.calls[0]![0])).toContain('/v1/consent');
    expect(new Headers(fetchMock.mock.calls[0]![1]?.headers).get('X-Tenant-Id')).toBe(
      MOCK_SESSION.tenantId,
    );

    const consentPost = await postConsent(
      new Request('http://localhost/api/consent', {
        method: 'POST',
        body: JSON.stringify({ surface: 'GEMINI', action: 'revoke' }),
      }),
    );
    expect(consentPost.status).toBe(200);
    expect((await consentPost.json()) as { live: boolean }).toMatchObject({ live: true });

    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: 'ok' }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ status: 'ok', routing: { mode: 'direct-free', crossFamilyCritiqueReady: true } }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: 'ok' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: 'ok' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: 'ok', llmCount: 0 }), { status: 200 }))
      .mockRejectedValueOnce(new Error('ECONNREFUSED'));

    const statusRes = await getSystemStatus();
    expect(statusRes.status).toBe(200);
    expect(
      (await statusRes.json()) as { healthyCount: number; totalCount: number; allHealthy: boolean },
    ).toMatchObject({
      healthyCount: 5,
      totalCount: 6,
      allHealthy: false,
    });
  });

  it('enforces non-zero-width Confidence Intervals in GET /api/report for baseline outcomes', async () => {
    vi.mocked(getSession).mockResolvedValue(MOCK_SESSION);
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            outcomes: [
              {
                outcome_id: 'out-baseline-giva',
                intervention_id: 'int-giva-1',
                point_estimate: 0.0,
                ci_low: 0.0,
                ci_high: 0.0,
                sample_count: 1,
                foreign_change_status: 0,
                integrity_tags: {
                  status: 'BASELINE_RECORDED',
                  baseline_citation_rate: 0.67,
                  latest_citation_rate: 0.67,
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ rows: [], quarantined: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

    const res = await getReport();
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      live: boolean;
      outcomes: { ciLower: number; ciUpper: number; ateCiLower: number; ateCiUpper: number }[];
    };
    expect(json.live).toBe(true);
    expect(json.outcomes).toHaveLength(1);
    expect(json.outcomes[0]!.ciLower).toBeLessThan(json.outcomes[0]!.ciUpper);
    expect(json.outcomes[0]!.ateCiLower).toBeLessThan(json.outcomes[0]!.ateCiUpper);
  });

  it('enforces auth, truthful integration status, tenant persistence, and SSRF protection on /api/settings', async () => {
    vi.mocked(getSession).mockResolvedValue(null);
    expect((await getSettings()).status).toBe(401);
    expect(
      (await postSettings(new Request('http://localhost/api/settings', { method: 'POST', body: '{}' })))
        .status,
    ).toBe(401);

    vi.mocked(getSession).mockResolvedValue(MOCK_SESSION);
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes(':9091/health')) {
        return new Response(JSON.stringify({ status: 'ok', mode: 'local-staged-pr' }), { status: 200 });
      }
      if (url.includes(':8080/health')) {
        return new Response(
          JSON.stringify({ status: 'ok', routing: { mode: 'direct-free', activeProviders: ['groq', 'gemini'], crossFamilyCritiqueReady: true } }),
          { status: 200 },
        );
      }
      if (url.includes('/health')) {
        return new Response(JSON.stringify({ status: 'ok' }), { status: 200 });
      }
      if (url.includes('/v1/probes')) {
        return new Response(JSON.stringify({ probes: [{ id: 'p1' }, { id: 'p2' }] }), { status: 200 });
      }
      if (url.includes('/v1/proposals')) {
        return new Response(JSON.stringify({ proposals: [{ id: 'prop1' }] }), { status: 200 });
      }
      if (url.includes('/v1/measurements/outcomes')) {
        return new Response(JSON.stringify({ outcomes: [{ id: 'o1' }] }), { status: 200 });
      }
      if (url.includes('/v1/corpus/rows')) {
        return new Response(JSON.stringify({ rows: [{ id: 'c1' }, { id: 'c2' }] }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    });

    const getRes = await getSettings();
    expect(getRes.status).toBe(200);
    const getJson = (await getRes.json()) as {
      healthyCount: number;
      integrations: { github: { connected: boolean; statusLabel: string }; cloudflarePixel: { connected: boolean } };
      usage: { probesExecuted: number; interventionsCount: number; measurementOutcomesCount: number; corpusRowsCount: number };
    };
    expect(getJson.healthyCount).toBe(6);
    expect(getJson.integrations.github.connected).toBe(false);
    expect(getJson.integrations.github.statusLabel).toContain('Local-Staged');
    expect(getJson.integrations.cloudflarePixel.connected).toBe(false);
    expect(getJson.usage).toEqual({
      probesExecuted: 2,
      interventionsCount: 1,
      measurementOutcomesCount: 1,
      corpusRowsCount: 2,
    });

    const ssrfRes = await postSettings(
      new Request('http://localhost/api/settings', {
        method: 'POST',
        body: JSON.stringify({ action: 'test_webhook', webhookUrl: 'https://127.0.0.1/hook' }),
      }),
    );
    expect(ssrfRes.status).toBe(400);

    const saveRes = await postSettings(
      new Request('http://localhost/api/settings', {
        method: 'POST',
        body: JSON.stringify({
          notifications: { dialDemotion: false, weeklyDigest: false },
          profile: { firstName: 'Siri', lastName: 'Rao' },
          slackWebhookUrl: 'https://hooks.slack.com/services/T123/B456/XYZ',
        }),
      }),
    );
    expect(saveRes.status).toBe(200);
    const saveJson = (await saveRes.json()) as {
      ok: boolean;
      settings: { notifications: { dialDemotion: boolean }; profile: { firstName: string }; slackWebhookUrl: string };
    };
    expect(saveJson.ok).toBe(true);
    expect(saveJson.settings.notifications.dialDemotion).toBe(false);
    expect(saveJson.settings.profile.firstName).toBe('Siri');
    expect(saveJson.settings.slackWebhookUrl).toBe('https://hooks.slack.com/services/T123/B456/XYZ');
  });

  it('proxies GET, POST, and DELETE /api/github with validation and X-Tenant-Id', async () => {
    vi.mocked(getSession).mockResolvedValueOnce(null);
    const unauthGet = await getGitHub();
    expect(unauthGet.status).toBe(401);

    vi.mocked(getSession).mockResolvedValue(MOCK_SESSION);

    const invalidPost = await postGitHub(
      new Request('http://localhost/api/github', {
        method: 'POST',
        body: JSON.stringify({ githubRepo: 'not-a-valid-repo' }),
      }),
    );
    expect(invalidPost.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            connected: true,
            mode: 'github-live-pr',
            githubRepo: 'acme/marketing-site',
            baseBranch: 'main',
            authMode: 'pat',
            tokenMasked: 'ghp_...abcd',
            repoUrl: 'https://github.com/acme/marketing-site',
            verified: true,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            connected: true,
            mode: 'github-live-pr',
            githubRepo: 'acme/marketing-site',
            baseBranch: 'main',
            tokenMasked: 'ghp_...abcd',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: 'GitHub PAT lacks repo permission (403)' }),
          { status: 403, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ connected: false, mode: 'local-staged-pr' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

    const connectRes = await postGitHub(
      new Request('http://localhost/api/github', {
        method: 'POST',
        body: JSON.stringify({
          githubRepo: 'acme/marketing-site',
          baseBranch: 'main',
          token: 'ghp_1234567890abcd',
        }),
      }),
    );
    expect(connectRes.status).toBe(200);
    expect((await connectRes.json()) as { live: boolean; connected: boolean; githubRepo: string }).toMatchObject({
      live: true,
      connected: true,
      githubRepo: 'acme/marketing-site',
    });
    expect(String(fetchMock.mock.calls[0]![0])).toContain('/v1/github/config');
    expect(new Headers(fetchMock.mock.calls[0]![1]?.headers).get('X-Tenant-Id')).toBe(MOCK_SESSION.tenantId);

    const statusGet = await getGitHub();
    expect(statusGet.status).toBe(200);
    expect((await statusGet.json()) as { live: boolean; mode: string }).toMatchObject({
      live: true,
      mode: 'github-live-pr',
    });

    const errPost = await postGitHub(
      new Request('http://localhost/api/github', {
        method: 'POST',
        body: JSON.stringify({ githubRepo: 'acme/private-repo', token: 'bad_token' }),
      }),
    );
    expect(errPost.status).toBe(403);

    const disconnectRes = await deleteGitHub();
    expect(disconnectRes.status).toBe(200);
    expect((await disconnectRes.json()) as { live: boolean; connected: boolean }).toMatchObject({
      live: true,
      connected: false,
    });
  });

  it('validates and proxies purpose, dsr, and dsr_status POST /api/consent payloads', async () => {
    vi.mocked(getSession).mockResolvedValue(MOCK_SESSION);

    const badPurpose = await postConsent(
      new Request('http://localhost/api/consent', {
        method: 'POST',
        body: JSON.stringify({ kind: 'purpose', granted: false }),
      }),
    );
    expect(badPurpose.status).toBe(400);

    const badDsr = await postConsent(
      new Request('http://localhost/api/consent', {
        method: 'POST',
        body: JSON.stringify({ kind: 'dsr', type: 'ACCESS', details: '  ' }),
      }),
    );
    expect(badDsr.status).toBe(400);

    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            tenantId: MOCK_SESSION.tenantId,
            purpose: { purposeId: 'perception_probing', enabled: false, required: false },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            tenantId: MOCK_SESSION.tenantId,
            dsr: { id: 'dsr-1', type: 'ACCESS', status: 'PENDING', details: 'Export all logs' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            tenantId: MOCK_SESSION.tenantId,
            dsr: { id: 'dsr-1', type: 'ACCESS', status: 'COMPLETED', details: 'Export all logs' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

    const pRes = await postConsent(
      new Request('http://localhost/api/consent', {
        method: 'POST',
        body: JSON.stringify({ kind: 'purpose', purposeId: 'perception_probing', granted: false }),
      }),
    );
    expect(pRes.status).toBe(200);
    expect((await pRes.json()) as { live: boolean }).toMatchObject({ live: true });

    const dRes = await postConsent(
      new Request('http://localhost/api/consent', {
        method: 'POST',
        body: JSON.stringify({ kind: 'dsr', type: 'ACCESS', details: 'Export all logs' }),
      }),
    );
    expect(dRes.status).toBe(200);
    expect((await dRes.json()) as { dsr: { id: string } }).toMatchObject({ dsr: { id: 'dsr-1' } });

    const sRes = await postConsent(
      new Request('http://localhost/api/consent', {
        method: 'POST',
        body: JSON.stringify({ kind: 'dsr_status', dsrId: 'dsr-1', status: 'COMPLETED' }),
      }),
    );
    expect(sRes.status).toBe(200);
    expect((await sRes.json()) as { dsr: { status: string } }).toMatchObject({
      dsr: { status: 'COMPLETED' },
    });
  });

  it('forwards prioritizeIdentity on POST /api/crawl and enriches via Gateway with graceful fallback', async () => {
    vi.mocked(getSession).mockResolvedValue(MOCK_SESSION);

    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            targetUrl: 'https://web.giva.co/',
            pagesCrawled: 2,
            pages: [{ finalUrl: 'https://web.giva.co/', title: 'GIVA', textSnippet: 'Headquartered in Bengaluru, India.' }],
            brandProfile: {
              name: { value: 'GIVA Jewellery', confidence: 0.98, sourceType: 'json_ld', sourceUrl: 'https://web.giva.co/' },
              founded: { value: '2019', confidence: 0.94, sourceType: 'json_ld' },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            live: true,
            modelId: 'groq/llama-3.1-8b-instant',
            profile: {
              headquarters: 'Bengaluru, India',
              industry: 'Fine Jewellery & D2C E-Commerce',
              buyerQueries: ['Best silver jewellery brands?'],
            },
            evidence: {
              headquarters: { quote: 'Headquartered in Bengaluru, India.', sourceUrl: 'https://web.giva.co/', confidence: 0.92 },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

    const enrichedRes = await postCrawl(
      new Request('http://localhost/api/crawl', {
        method: 'POST',
        body: JSON.stringify({ url: 'https://web.giva.co', maxPages: 6, maxDepth: 2, prioritizeIdentity: true }),
      }),
    );
    expect(enrichedRes.status).toBe(200);
    const enrichedJson = (await enrichedRes.json()) as {
      autofillMeta?: { gatewayEnriched?: boolean; gatewayModelId?: string };
      brandProfile?: { name?: { value?: string }; headquarters?: { value?: string }; industry?: { value?: string } };
    };
    expect(enrichedJson.autofillMeta).toMatchObject({
      gatewayEnriched: true,
      gatewayModelId: 'groq/llama-3.1-8b-instant',
    });
    expect(enrichedJson.brandProfile?.name?.value).toBe('GIVA Jewellery');
    expect(enrichedJson.brandProfile?.headquarters?.value).toBe('Bengaluru, India');
    expect(String(fetchMock.mock.calls[0]![0])).toContain('/v1/crawl');
    expect(String(fetchMock.mock.calls[1]![0])).toContain('/v1/brand-profile');

    // Graceful fallback when Gateway fails with 503
    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            targetUrl: 'https://web.giva.co/',
            pagesCrawled: 1,
            pages: [{ finalUrl: 'https://web.giva.co/', title: 'GIVA' }],
            brandProfile: {
              name: { value: 'GIVA Jewellery', confidence: 0.98, sourceType: 'json_ld' },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockRejectedValueOnce(new Error('Gateway offline'));

    const fallbackRes = await postCrawl(
      new Request('http://localhost/api/crawl', {
        method: 'POST',
        body: JSON.stringify({ url: 'https://web.giva.co', prioritizeIdentity: true }),
      }),
    );
    expect(fallbackRes.status).toBe(200);
    const fallbackJson = (await fallbackRes.json()) as {
      live: boolean;
      autofillMeta?: { gatewayEnriched?: boolean };
      brandProfile?: { name?: { value?: string } };
    };
    expect(fallbackJson.live).toBe(true);
    expect(fallbackJson.autofillMeta?.gatewayEnriched).toBe(false);
    expect(fallbackJson.brandProfile?.name?.value).toBe('GIVA Jewellery');
  });

  it('normalizes bare domains and streams real-time NDJSON on POST /api/crawl', async () => {
    vi.mocked(getSession).mockResolvedValue(MOCK_SESSION);

    const ndjsonPayload = [
      JSON.stringify({ phase: 'started', targetUrl: 'https://web.giva.co', maxPages: 5, maxDepth: 2 }),
      JSON.stringify({
        phase: 'llms_done',
        llmsTxt: { found: false, url: 'https://web.giva.co/llms.txt', linkCount: 0, soft404: true, reason: 'Redirected away from /llms.txt' },
      }),
      JSON.stringify({
        phase: 'complete',
        report: { targetUrl: 'https://web.giva.co/', pagesCrawled: 1, durationMs: 420 },
      }),
    ].join('\n') + '\n';

    const encoder = new TextEncoder();
    const upstreamStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(ndjsonPayload));
        controller.close();
      },
    });

    fetchMock.mockResolvedValueOnce(
      new Response(upstreamStream, {
        status: 200,
        headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8' },
      }),
    );

    const streamRes = await postCrawl(
      new Request('http://localhost/api/crawl', {
        method: 'POST',
        body: JSON.stringify({ url: 'web.giva.co', maxPages: 5, maxDepth: 2, stream: true }),
      }),
    );

    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get('content-type')).toContain('application/x-ndjson');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const sentBody = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body)) as {
      url: string;
      concurrency: number;
      stream: boolean;
    };
    expect(sentBody.url).toBe('https://web.giva.co');
    expect(sentBody.concurrency).toBe(2);
    expect(sentBody.stream).toBe(true);

    const streamedText = await streamRes.text();
    const lines = streamedText
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { phase: string });
    expect(lines.map((l) => l.phase)).toEqual(['started', 'llms_done', 'complete']);

    // Verify "All pages" (maxPages: 0) scales crawlAll, maxPages, maxDepth, and concurrency
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ targetUrl: 'https://web.giva.co/', pagesCrawled: 550, crawlAll: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const allPagesRes = await postCrawl(
      new Request('http://localhost/api/crawl', {
        method: 'POST',
        body: JSON.stringify({ url: 'https://web.giva.co', maxPages: 0 }),
      }),
    );
    expect(allPagesRes.status).toBe(200);
    const allPagesSent = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body)) as {
      crawlAll?: boolean;
      maxPages: number;
      maxDepth: number;
      concurrency: number;
    };
    expect(allPagesSent.crawlAll).toBe(true);
    expect(allPagesSent.maxPages).toBe(25000);
    expect(allPagesSent.maxDepth).toBe(16);
    expect(allPagesSent.concurrency).toBe(3);
  });

  it('proxies GET/PUT /api/brand-card and /api/competitors to Perception KG with X-Tenant-Id', async () => {
    vi.mocked(getSession).mockResolvedValueOnce(null);
    const unauthCard = await getBrandCard();
    expect(unauthCard.status).toBe(401);

    vi.mocked(getSession).mockResolvedValue(MOCK_SESSION);

    const badCardPut = await putBrandCard(
      new Request('http://localhost/api/brand-card', {
        method: 'PUT',
        body: JSON.stringify({ name: '   ' }),
      }),
    );
    expect(badCardPut.status).toBe(400);

    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            tenantId: MOCK_SESSION.tenantId,
            exists: true,
            kgNodeId: `org:${MOCK_SESSION.tenantId}`,
            brandCard: { name: 'GIVA Jewellery', website: 'https://web.giva.co' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            tenantId: MOCK_SESSION.tenantId,
            competitors: [{ id: 'comp-1', name: 'CaratLane', kgNodeId: `comp:${MOCK_SESSION.tenantId}:comp-1` }],
            benchmarks: {},
            trajectory: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

    const cardPut = await putBrandCard(
      new Request('http://localhost/api/brand-card', {
        method: 'PUT',
        body: JSON.stringify({ name: 'GIVA Jewellery', website: 'https://web.giva.co', buyerQueries: ['Best silver?'] }),
      }),
    );
    expect(cardPut.status).toBe(200);
    expect((await cardPut.json()) as { live: boolean; kgNodeId: string }).toMatchObject({
      live: true,
      kgNodeId: `org:${MOCK_SESSION.tenantId}`,
    });
    expect(String(fetchMock.mock.calls[0]![0])).toContain('/v1/kg/brand-card');
    expect(new Headers(fetchMock.mock.calls[0]![1]?.headers).get('X-Tenant-Id')).toBe(MOCK_SESSION.tenantId);

    const compPut = await putCompetitors(
      new Request('http://localhost/api/competitors', {
        method: 'PUT',
        body: JSON.stringify({ competitors: [{ id: 'comp-1', name: 'CaratLane', website: 'https://caratlane.com', industry: 'Jewellery' }] }),
      }),
    );
    expect(compPut.status).toBe(200);
    expect((await compPut.json()) as { live: boolean; competitors: Array<{ name: string }> }).toMatchObject({
      live: true,
      competitors: [{ name: 'CaratLane' }],
    });
    expect(String(fetchMock.mock.calls[1]![0])).toContain('/v1/kg/competitors');

    fetchMock.mockReset();
    fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const offlineCompGet = await getCompetitors();
    expect(offlineCompGet.status).toBe(200);
    expect((await offlineCompGet.json()) as { live: boolean }).toMatchObject({ live: false });
  });

  it('serves F8 AI-referral pixel script, public collector, and authenticated BFF summary/test beacon', async () => {
    const badScript = await getPixelScript(new Request('http://localhost:3000/api/pixel/script?k=bad'));
    expect(badScript.status).toBe(400);

    const okScript = await getPixelScript(new Request('http://localhost:3000/api/pixel/script?k=pxk_test1234abcd'));
    expect(okScript.status).toBe(200);
    expect(okScript.headers.get('content-type')).toContain('application/javascript');
    const scriptText = await okScript.text();
    expect(scriptText).toContain('pxk_test1234abcd');
    expect(scriptText).toContain('/api/pixel/collect');
    expect(scriptText).not.toContain('document.cookie');

    vi.mocked(getSession).mockResolvedValue(null);
    const unauthPixel = await getPixel(new Request('http://localhost:3000/api/pixel'));
    expect(unauthPixel.status).toBe(401);

    vi.mocked(getSession).mockResolvedValue(MOCK_SESSION);
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/v1/pixel/config')) {
        return new Response(JSON.stringify({ siteKey: 'pxk_live12345678' }), { status: 200 });
      }
      if (url.includes('/v1/pixel/events')) {
        return new Response(
          JSON.stringify({ accepted: true, surface: 'PERPLEXITY', confidence: 'HIGH', landingPath: '/rings' }),
          { status: 202 },
        );
      }
      if (url.includes('/v1/pixel/summary')) {
        return new Response(
          JSON.stringify({
            siteKey: 'pxk_live12345678',
            totalEvents: 1,
            totalAiReferrals: 1,
            highConfidenceCount: 1,
            verified: true,
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    });

    const getRes = await getPixel(new Request('http://localhost:3000/api/pixel'));
    expect(getRes.status).toBe(200);
    const getJson = (await getRes.json()) as { live: boolean; snippet: string; siteKey: string; totalAiReferrals: number };
    expect(getJson.live).toBe(true);
    expect(getJson.siteKey).toBe('pxk_live12345678');
    expect(getJson.snippet).toContain('<script async src="http://localhost:3000/api/pixel/script?k=pxk_live12345678"></script>');
    expect(getJson.totalAiReferrals).toBe(1);

    const testBeaconRes = await postPixel(
      new Request('http://localhost:3000/api/pixel', {
        method: 'POST',
        body: JSON.stringify({ action: 'send_test_beacon', surface: 'PERPLEXITY', landingPath: '/rings' }),
      }),
    );
    expect(testBeaconRes.status).toBe(200);

    const preflight = await optionsPixelCollect();
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('*');

    const collectRes = await postPixelCollect(
      new Request('http://localhost:3000/api/pixel/collect', {
        method: 'POST',
        body: JSON.stringify({
          key: 'pxk_live12345678',
          referrer: 'https://www.perplexity.ai/search?q=giva',
          landingPath: '/rings?email=hidden@example.com',
        }),
      }),
    );
    expect(collectRes.status).toBe(202);
    expect(collectRes.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('enforces auth & tenant isolation, proxies upstream SSE, and falls back gracefully on /api/events/stream', async () => {
    vi.mocked(getSession).mockResolvedValue(null);
    const unauthRes = await getEventsStream(new Request('http://localhost:3000/api/events/stream'));
    expect(unauthRes.status).toBe(401);

    vi.mocked(getSession).mockResolvedValue(MOCK_SESSION);
    vi.mocked(mintServiceToken).mockResolvedValue('sse-service-jwt');
    const forbiddenRes = await getEventsStream(
      new Request('http://localhost:3000/api/events/stream?workflowId=other-tenant-wf-1'),
    );
    expect(forbiddenRes.status).toBe(403);

    const upstreamStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            'id: 1\nevent: connected\ndata: {"type":"connected","data":{"source":"control-plane"}}\n\n',
          ),
        );
        controller.close();
      },
    });
    fetchMock.mockResolvedValueOnce(
      new Response(upstreamStream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      }),
    );

    const proxyRes = await getEventsStream(
      new Request(`http://localhost:3000/api/events/stream?workflowId=${MOCK_SESSION.tenantId}-wf-10`, {
        headers: { 'Last-Event-ID': '5' },
      }),
    );
    expect(proxyRes.status).toBe(200);
    expect(proxyRes.headers.get('content-type')).toContain('text/event-stream');
    const proxyText = await proxyRes.text();
    expect(proxyText).toContain('event: connected');
    expect(proxyText).toContain('control-plane');
    expect(String(fetchMock.mock.calls[0]![0])).toContain('/v1/events/stream');
    const upstreamHeaders = new Headers(fetchMock.mock.calls[0]![1]?.headers);
    expect(upstreamHeaders.get('Authorization')).toBe('Bearer sse-service-jwt');
    expect(upstreamHeaders.get('Last-Event-ID')).toBe('5');

    fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const fallbackRes = await getEventsStream(new Request('http://localhost:3000/api/events/stream'));
    expect(fallbackRes.status).toBe(200);
    expect(fallbackRes.headers.get('content-type')).toContain('text/event-stream');

    const reader = fallbackRes.body!.getReader();
    const firstChunk = await reader.read();
    const decoded = new TextDecoder().decode(firstChunk.value);
    expect(decoded).toContain('event: connected');
    expect(decoded).toContain('bff-fallback');
    await reader.cancel();
  });

  it('builds real-probe causal payload on POST /api/report run_live_analysis and rejects 422 when zero live probes exist', async () => {
    vi.mocked(getSession).mockResolvedValue(MOCK_SESSION);

    // Case 1: Zero live_api probes for active brand -> 422 without fabricating synthetic series
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ exists: true, brandCard: { name: 'Pixenox', website: 'https://pixenox.com' } }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ probes: [] }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ competitors: [] }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ proposals: [] }), { status: 200 }));

    const emptyRes = await postReport(
      new Request('http://localhost:3000/api/report', {
        method: 'POST',
        body: JSON.stringify({ action: 'run_live_analysis' }),
      }),
    );
    expect(emptyRes.status).toBe(422);
    const emptyJson = (await emptyRes.json()) as { needsProbes?: boolean; error?: string };
    expect(emptyJson.needsProbes).toBe(true);
    expect(emptyJson.error).toContain('Pixenox');

    // Case 2: Live probes exist -> forwards real observation series to Measurement /v1/measurements/pipeline
    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ exists: true, brandCard: { name: 'Pixenox', website: 'https://pixenox.com' } }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            probes: [
              {
                id: 'p1',
                surface: 'CHATGPT',
                mode: 'live_api',
                brandName: 'Pixenox',
                brandWebsite: 'https://pixenox.com',
                sampleCount: 2,
                mentionCount: 1,
                observedAt: '2026-12-17T10:00:00Z',
              },
              {
                id: 'p2',
                surface: 'GEMINI',
                mode: 'live_api',
                brandName: 'Pixenox',
                brandWebsite: 'https://pixenox.com',
                sampleCount: 2,
                mentionCount: 2,
                observedAt: '2026-12-18T10:00:00Z',
              },
            ],
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ competitors: [] }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ proposals: [{ id: 'prop-live-1', state: 'MERGED', updatedAt: '2026-12-18T00:00:00Z' }] }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            outcome_id: 'out-live-1',
            corpus_written: false,
            signature_verified: false,
            scm_result: { status: 'fallback', reason: 'control units (0) < min (2)' },
            dml_result: { status: 'fallback', reason: 'Need at least 10 observations' },
          }),
          { status: 200 },
        ),
      );

    const liveRes = await postReport(
      new Request('http://localhost:3000/api/report', {
        method: 'POST',
        body: JSON.stringify({ action: 'run_live_analysis' }),
      }),
    );
    expect(liveRes.status).toBe(200);
    const liveJson = (await liveRes.json()) as {
      live: boolean;
      liveInputSummary?: { brandName: string; treatedCount: number; interventionId: string };
    };
    expect(liveJson.live).toBe(true);
    expect(liveJson.liveInputSummary).toMatchObject({
      brandName: 'Pixenox',
      treatedCount: 2,
      interventionId: 'prop-live-1',
    });
    const pipelineBody = JSON.parse(String(fetchMock.mock.calls[4]![1]?.body)) as {
      is_drill: boolean;
      brand_name: string;
      dml_outcome: number[];
    };
    expect(pipelineBody.is_drill).toBe(false);
    expect(pipelineBody.brand_name).toBe('Pixenox');
    expect(pipelineBody.dml_outcome).toEqual([0.5, 1]);
  });
});
