// web/src/app/api/interventions/route.ts
// Authenticated BFF proxy to ActionService (/v1/proposals & ProposeIntervention).

import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { ACTION_URL, callConnectJson } from '@/lib/connect/connect-client';

interface RawManifest {
  interventionId?: string;
  signature?: string;
  publicKeyHex?: string;
  signatureVerified?: boolean;
  rollbackHash?: string;
  rollbackPatch?: string;
  allowListGlob?: string;
  criticVerdict?: string;
  createdAt?: string;
}

interface RawProposalSummary {
  proposalId?: string;
  id?: string;
  conflictId?: string;
  githubRepo?: string;
  baseBranch?: string;
  prUrl?: string;
  state?: string | number;
  dialDecision?: string | number;
  cedarAudit?: string[];
  diffReview?: { blocked?: boolean; reasons?: string[]; matchedGlob?: string };
  patch?: string;
  filePaths?: string[];
  allowListGlob?: string;
  mergeCommitSha?: string;
  rejectReason?: string;
  rolledBackAt?: string;
  rollbackReason?: string;
  rollbackHashApplied?: string;
  manifest?: RawManifest;
  createdAt?: string | { seconds?: string | number };
  updatedAt?: string | { seconds?: string | number };
  title?: string;
  description?: string;
  type?: 'schema' | 'content' | 'technical' | 'competitive';
  status?: string;
  priority?: 'low' | 'medium' | 'high' | 'critical';
  llmCount?: number;
}

function parseTimestamp(raw: RawProposalSummary['createdAt']): string {
  if (typeof raw === 'string' && raw.length > 0) {
    return raw;
  }
  if (raw && typeof raw === 'object' && raw.seconds !== undefined) {
    const ms = Number(raw.seconds) * 1000;
    if (Number.isFinite(ms) && ms > 0) {
      return new Date(ms).toISOString();
    }
  }
  return new Date().toISOString();
}

function inferConflictMetadata(conflictId: string, filePaths?: string[]): {
  surface: string;
  conflictType: string;
  type: 'schema' | 'content';
  priority: 'medium' | 'high' | 'critical';
} {
  const upper = conflictId.toUpperCase();
  const surface =
    ['CHATGPT', 'PERPLEXITY', 'GEMINI', 'CLAUDE', 'GROK', 'CRAWLER'].find((s) =>
      upper.includes(s),
    ) ?? 'MULTI-SURFACE';
  const conflictType =
    ['COMPETITOR_DISTORTION', 'AMBIGUOUS', 'MISSING', 'WRONG', 'STALE'].find((t) =>
      upper.includes(t),
    ) ?? 'MISSING';

  const hasSchemaPath = (filePaths ?? []).some((p) => p.endsWith('.jsonld'));
  const type: 'schema' | 'content' =
    hasSchemaPath || conflictType === 'MISSING' || conflictType === 'AMBIGUOUS'
      ? 'schema'
      : 'content';
  const priority: 'medium' | 'high' | 'critical' =
    conflictType === 'WRONG' || conflictType === 'COMPETITOR_DISTORTION'
      ? 'critical'
      : conflictType === 'MISSING' || conflictType === 'AMBIGUOUS'
        ? 'high'
        : 'medium';

  return { surface, conflictType, type, priority };
}

function mapProposalState(rawState: RawProposalSummary['state'], rolledBackAt?: string): string {
  if (rolledBackAt && rolledBackAt.trim().length > 0) return 'rolled_back';
  const s = String(rawState ?? '').toUpperCase();
  if (s.includes('ROLLED_BACK')) return 'rolled_back';
  if (s.includes('MERGED') || s === '2') return 'completed';
  if (s.includes('CLOSED') || s === '3') return 'rejected';
  if (s.includes('FAILED') || s === '4') return 'failed';
  return 'pending';
}

function countDiffChanges(patch: string | undefined, fallbackCount: number): number {
  if (!patch) return fallbackCount;
  const addedOrRemoved = patch
    .split('\n')
    .filter(
      (line) =>
        (line.startsWith('+') && !line.startsWith('+++')) ||
        (line.startsWith('-') && !line.startsWith('---')),
    ).length;
  return addedOrRemoved > 0 ? addedOrRemoved : fallbackCount;
}

function normalizeProposal(raw: RawProposalSummary, idx: number) {
  const id = raw.proposalId || raw.id || `proposal-${idx + 1}`;
  const conflictId = raw.conflictId || `conflict-${idx + 1}`;
  const prUrl = raw.prUrl || '';
  const createdAt = parseTimestamp(raw.createdAt);
  const updatedAt = raw.updatedAt ? parseTimestamp(raw.updatedAt) : createdAt;
  const meta = inferConflictMetadata(conflictId, raw.filePaths);
  const status = raw.status || mapProposalState(raw.state, raw.rolledBackAt);
  const type = raw.type || meta.type;

  const title =
    raw.title ||
    (type === 'schema'
      ? `Add verified Organization schema.org JSON-LD (${meta.surface} · ${meta.conflictType})`
      : `Publish Brand Truth entity brief (${meta.surface} · ${meta.conflictType})`);

  const description =
    raw.description ||
    `Zero-LLM ActionSecurity Gate (Allow-list + DiffReviewer + Cedar Level 1 Co-Pilot)${
      prUrl ? ` · ${prUrl}` : ''
    }`;

  const paths =
    raw.filePaths && raw.filePaths.length > 0
      ? raw.filePaths
      : [type === 'schema' ? 'schema.jsonld' : 'content-brief.md'];
  const changes = countDiffChanges(raw.patch, type === 'schema' ? 1 : 11);

  return {
    id,
    proposalId: id,
    conflictId,
    conflictType: meta.conflictType,
    surface: meta.surface,
    title,
    description,
    type,
    status,
    priority: raw.priority || meta.priority,
    prUrl,
    ...(raw.githubRepo ? { githubRepo: raw.githubRepo } : {}),
    ...(raw.baseBranch ? { baseBranch: raw.baseBranch } : {}),
    ...(raw.patch !== undefined ? { patch: raw.patch } : {}),
    filePaths: paths,
    ...(raw.allowListGlob ? { allowListGlob: raw.allowListGlob } : {}),
    cedarAudit: Array.isArray(raw.cedarAudit) ? raw.cedarAudit : [],
    ...(raw.diffReview ? { diffReview: raw.diffReview } : {}),
    ...(raw.dialDecision !== undefined ? { dialDecision: String(raw.dialDecision) } : {}),
    ...(raw.mergeCommitSha ? { mergeCommitSha: raw.mergeCommitSha } : {}),
    ...(raw.rejectReason ? { rejectReason: raw.rejectReason } : {}),
    ...(raw.rolledBackAt ? { rolledBackAt: raw.rolledBackAt } : {}),
    ...(raw.rollbackReason ? { rollbackReason: raw.rollbackReason } : {}),
    ...(raw.rollbackHashApplied ? { rollbackHashApplied: raw.rollbackHashApplied } : {}),
    ...(raw.manifest ? { manifest: raw.manifest } : {}),
    llmCount: raw.llmCount ?? 0,
    createdAt,
    updatedAt,
    estimatedImpact: {
      metric: type === 'schema' ? 'Entity citation & disambiguation' : 'Brand-truth factual alignment',
      uplift: type === 'schema' ? 18 : 14,
      ci: type === 'schema' ? ([8, 28] as [number, number]) : ([6, 22] as [number, number]),
    },
    diffFiles: paths.map((p) => ({
      path: p,
      status: p.startsWith('brand-card/') ? 'modified' : 'added',
      changes,
    })),
  };
}

function sanitizeInterventionParams(
  rawParams: Record<string, unknown> | undefined,
  conflictId: string,
): Record<string, string> {
  if (rawParams && typeof rawParams.schemaJsonLd === 'string' && rawParams.schemaJsonLd.trim()) {
    return {
      schemaJsonLd: rawParams.schemaJsonLd.replace(/\s*\n\s*/g, ' ').trim(),
    };
  }
  if (rawParams && typeof rawParams.contentBrief === 'string' && rawParams.contentBrief.trim()) {
    return {
      contentBrief: rawParams.contentBrief.replace(/https?:\/\//gi, '').trim(),
    };
  }
  if (rawParams && typeof rawParams.brandCardFieldPatch === 'string' && rawParams.brandCardFieldPatch.trim()) {
    return {
      brandCardFieldPatch: rawParams.brandCardFieldPatch.replace(/https?:\/\//gi, '').trim(),
    };
  }

  const dialLevel = rawParams?.dialLevel !== undefined ? String(rawParams.dialLevel) : '1';
  const dryRun = rawParams?.dryRun !== undefined ? String(rawParams.dryRun) : 'true';
  return {
    contentBrief: `# Co-Pilot Brand Truth Brief (${conflictId})\n\n- Dial Level: ${dialLevel} (Co-Pilot Propose)\n- Dry-Run Preview: ${dryRun}\n- Action: Reinforce canonical Organization facts and machine-readable entity metadata.`,
  };
}

export async function GET() {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const res = await fetch(`${ACTION_URL}/v1/proposals`, {
      method: 'GET',
      headers: { 'X-Tenant-Id': session.tenantId },
      cache: 'no-store',
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) {
      throw new Error(`Action service returned HTTP ${res.status}`);
    }
    const data = (await res.json()) as {
      proposals?: RawProposalSummary[];
      mode?: string;
      llmCount?: number;
    };
    const normalized = (data.proposals ?? []).map((p, idx) => normalizeProposal(p, idx));
    return NextResponse.json({
      proposals: normalized,
      live: true,
      mode: data.mode ?? 'local-staged-pr',
      llmCount: data.llmCount ?? 0,
    });
  } catch (err) {
    return NextResponse.json({
      proposals: [],
      live: false,
      error: err instanceof Error ? err.message : 'Action service unreachable (start :9091)',
    });
  }
}

export async function POST(request: Request) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let body: {
    conflictId?: string;
    githubRepo?: string;
    baseBranch?: string;
    params?: Record<string, unknown>;
  } = {};
  try {
    body = (await request.json()) as typeof body;
  } catch {
    body = {};
  }

  const conflictId = body.conflictId || `conflict-${Date.now()}`;
  const safeParams = sanitizeInterventionParams(body.params, conflictId);

  try {
    const result = await callConnectJson<
      Record<string, unknown>,
      {
        proposalId?: string;
        prUrl?: string;
        dialDecision?: string;
        cedarAudit?: string[];
        diffReview?: { blocked?: boolean; reasons?: string[] };
      }
    >(
      ACTION_URL,
      'engenox.service.v1.ActionService',
      'ProposeIntervention',
      {
        tenantId: session.tenantId,
        conflictId,
        idempotencyKey: `web-propose-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        githubRepo: body.githubRepo || 'engenox/demo-site',
        baseBranch: body.baseBranch || 'main',
        params: safeParams,
      },
      { 'X-Tenant-Id': session.tenantId },
    );

    const dialRefused = String(result.dialDecision ?? '')
      .toUpperCase()
      .includes('REFUSED');
    if (Boolean(result.diffReview?.blocked) || dialRefused) {
      const reasons = [
        ...(result.diffReview?.reasons ?? []),
        ...(result.cedarAudit ?? []),
      ].filter(Boolean);
      return NextResponse.json(
        {
          error:
            reasons.length > 0
              ? `Proposal blocked by Action security gate: ${reasons.join('; ')}`
              : 'Proposal refused by Action security gate',
          live: true,
          details: result,
        },
        { status: 422 },
      );
    }

    return NextResponse.json({ ...result, live: true });
  } catch (err) {
    return NextResponse.json(
      {
        error: err instanceof Error ? err.message : 'Action service unreachable (start :9091)',
        live: false,
      },
      { status: 503 },
    );
  }
}
