// web/src/app/api/interventions/[id]/route.ts
// Authenticated BFF proxy to ActionService proposal inspection & lifecycle actions (merge, reject, rollback).

import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { ACTION_URL, callConnectJson } from '@/lib/connect/connect-client';

const ALLOWED_ACTIONS = new Set(['merge', 'reject', 'rollback']);

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { id } = await context.params;

  try {
    const res = await fetch(`${ACTION_URL}/v1/proposals/${encodeURIComponent(id)}`, {
      method: 'GET',
      headers: { 'X-Tenant-Id': session.tenantId },
      cache: 'no-store',
      signal: AbortSignal.timeout(3000),
    });

    const contentType = res.headers.get('content-type') ?? '';
    if (res.ok) {
      const data = (await res.json()) as {
        proposal?: Record<string, unknown>;
        mode?: string;
        llmCount?: number;
      };
      return NextResponse.json({
        proposal: data.proposal ?? data,
        live: true,
        mode: data.mode ?? 'local-staged-pr',
        llmCount: data.llmCount ?? 0,
      });
    }

    if (res.status === 404 && contentType.includes('application/json')) {
      const errBody = (await res.json()) as { error?: string };
      return NextResponse.json(
        { error: errBody.error ?? 'Proposal not found', live: true },
        { status: 404 },
      );
    }

    // Legacy fallback to ConnectRPC GetProposalStatus if HTTP detail route is unavailable
    const proposal = await callConnectJson<Record<string, unknown>, Record<string, unknown>>(
      ACTION_URL,
      'engenox.service.v1.ActionService',
      'GetProposalStatus',
      { proposalId: id },
      { 'X-Tenant-Id': session.tenantId },
    );
    return NextResponse.json({ proposal, live: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Action service unreachable';
    const status = msg.includes('(404)') ? 404 : 503;
    return NextResponse.json({ error: msg, live: false }, { status });
  }
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { id } = await context.params;
  let body: { action?: string; reason?: string } = {};
  try {
    body = (await request.json()) as typeof body;
  } catch {
    body = {};
  }

  const action = String(body.action ?? '').trim().toLowerCase();
  if (!ALLOWED_ACTIONS.has(action)) {
    return NextResponse.json(
      { error: 'Invalid action. Expected merge, reject, or rollback.' },
      { status: 400 },
    );
  }

  try {
    const res = await fetch(
      `${ACTION_URL}/v1/proposals/${encodeURIComponent(id)}/${encodeURIComponent(action)}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Tenant-Id': session.tenantId,
        },
        body: JSON.stringify(body.reason ? { reason: body.reason } : {}),
        cache: 'no-store',
        signal: AbortSignal.timeout(3000),
      },
    );

    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      return NextResponse.json(
        {
          error:
            typeof data.error === 'string' && data.error
              ? data.error
              : `Action lifecycle call failed (${res.status})`,
          live: true,
        },
        { status: res.status },
      );
    }

    return NextResponse.json({ ...data, live: true });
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
