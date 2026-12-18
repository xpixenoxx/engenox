// web/src/app/api/settings/route.ts
// Authenticated BFF aggregator & persistence for /settings:
//   - Live health probes across all 6 Spine services + LLM Gateway routing
//   - Real live usage counts (Perception probes, Action proposals, Measurement outcomes & CIO corpus)
//   - Honest integration status (never fakes "Connected")
//   - Per-tenant preferences, panelists, team invites, profile, and SSRF-guarded webhook testing

import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth/session';

type AuthenticatedSession = NonNullable<Awaited<ReturnType<typeof getSession>>>;
import {
  ACTION_URL,
  CONTROL_PLANE_URL,
  DECISION_URL,
  GATEWAY_URL,
  MEASUREMENT_URL,
  PERCEPTION_URL,
} from '@/lib/connect/connect-client';

export interface NotificationSettingsState {
  dialDemotion: boolean;
  conflictDetected: boolean;
  proposalReady: boolean;
  interventionComplete: boolean;
  measurementFinished: boolean;
  panelEvalReady: boolean;
  weeklyDigest: boolean;
}

export interface ConsentConfigState {
  requireConsent: boolean;
  allowSelfSelection: boolean;
  blindMode: boolean;
  minPanelists: number;
  deadlineDays: number;
  calibrationMethod: 'conformal' | 'bootstrap' | 'bayesian';
}

export interface PanelistEntry {
  id: string;
  name: string;
  role: string;
  email: string;
  status: 'active' | 'pending';
  consented: boolean;
}

export interface TeamInviteEntry {
  id: string;
  name: string;
  email: string;
  role: 'Admin' | 'Member' | 'Viewer';
  status: 'pending';
}

export interface TenantSettingsState {
  notifications: NotificationSettingsState;
  consentConfig: ConsentConfigState;
  panelists: PanelistEntry[];
  teamInvites: TeamInviteEntry[];
  slackWebhookUrl: string;
  profile: {
    firstName: string;
    lastName: string;
  };
  updatedAt: string;
}

interface ServiceHealthOutcome {
  key: string;
  name: string;
  url: string;
  healthy: boolean;
  details: Record<string, unknown> | null;
  error?: string;
}

const tenantSettingsStore = new Map<string, TenantSettingsState>();

function deriveDefaultProfile(session: AuthenticatedSession): { firstName: string; lastName: string } {
  const fullName = (session.name ?? '').trim();
  if (fullName) {
    const parts = fullName.split(/\s+/);
    return {
      firstName: parts[0] ?? 'Workspace',
      lastName: parts.slice(1).join(' '),
    };
  }
  const emailLocal = (session.email ?? '').split('@')[0] ?? 'Workspace';
  return { firstName: emailLocal || 'Workspace', lastName: '' };
}

function getOrInitTenantSettings(session: AuthenticatedSession): TenantSettingsState {
  const existing = tenantSettingsStore.get(session.tenantId);
  if (existing) {
    return existing;
  }
  const initial: TenantSettingsState = {
    notifications: {
      dialDemotion: true,
      conflictDetected: true,
      proposalReady: true,
      interventionComplete: true,
      measurementFinished: true,
      panelEvalReady: false,
      weeklyDigest: true,
    },
    consentConfig: {
      requireConsent: true,
      allowSelfSelection: false,
      blindMode: true,
      minPanelists: 3,
      deadlineDays: 7,
      calibrationMethod: 'conformal',
    },
    panelists: [],
    teamInvites: [],
    slackWebhookUrl: '',
    profile: deriveDefaultProfile(session),
    updatedAt: '',
  };
  tenantSettingsStore.set(session.tenantId, initial);
  return initial;
}

function isDisallowedWebhookHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !lower ||
    lower === 'localhost' ||
    lower === '::1' ||
    lower === '0.0.0.0' ||
    lower.endsWith('.localhost') ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal')
  ) {
    return true;
  }
  if (
    /^127\./.test(lower) ||
    /^10\./.test(lower) ||
    /^192\.168\./.test(lower) ||
    /^169\.254\./.test(lower)
  ) {
    return true;
  }
  const m172 = /^172\.(\d+)\./.exec(lower);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) {
    return true;
  }
  return false;
}

function validateHttpsWebhookUrl(rawUrl: string): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, error: 'Webhook URL is required.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Webhook URL must be a valid URL.' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'Webhook URL must use https://.' };
  }
  if (isDisallowedWebhookHost(parsed.hostname)) {
    return { ok: false, error: 'Webhook URL cannot target localhost or private network hosts.' };
  }
  return { ok: true, url: parsed.toString() };
}

async function probeServiceHealth(
  key: string,
  name: string,
  baseUrl: string,
): Promise<ServiceHealthOutcome> {
  const cleanUrl = baseUrl.replace(/\/$/, '');
  try {
    const res = await fetch(`${cleanUrl}/health`, {
      method: 'GET',
      cache: 'no-store',
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) {
      return {
        key,
        name,
        url: cleanUrl,
        healthy: false,
        details: null,
        error: `HTTP ${res.status}`,
      };
    }
    const details = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return {
      key,
      name,
      url: cleanUrl,
      healthy: true,
      details,
    };
  } catch (err) {
    return {
      key,
      name,
      url: cleanUrl,
      healthy: false,
      details: null,
      error: err instanceof Error ? err.message : 'Unreachable',
    };
  }
}

async function fetchJsonSafe(url: string, tenantId: string): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { 'X-Tenant-Id': tenantId },
      cache: 'no-store',
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return null;
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export async function GET() {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const tenantSettings = getOrInitTenantSettings(session);
  const perceptionBase = PERCEPTION_URL.replace(/\/$/, '');
  const actionBase = ACTION_URL.replace(/\/$/, '');
  const measurementBase = MEASUREMENT_URL.replace(/\/$/, '');

  const [serviceResults, probesJson, proposalsJson, outcomesJson, corpusJson, githubJson, pixelJson, connectorsJson] = await Promise.all([
    Promise.all([
      probeServiceHealth('controlPlane', 'Control Plane (:8081)', CONTROL_PLANE_URL),
      probeServiceHealth('gateway', 'LLM Gateway (:8080)', GATEWAY_URL),
      probeServiceHealth('perception', 'Perception (:9090)', PERCEPTION_URL),
      probeServiceHealth('decision', 'Decision (:8082)', DECISION_URL),
      probeServiceHealth('action', 'Action (:9091 · 0 LLMs)', ACTION_URL),
      probeServiceHealth('measurement', 'Measurement (:8083)', MEASUREMENT_URL),
    ]),
    fetchJsonSafe(`${perceptionBase}/v1/probes`, session.tenantId),
    fetchJsonSafe(`${actionBase}/v1/proposals`, session.tenantId),
    fetchJsonSafe(`${measurementBase}/v1/measurements/outcomes`, session.tenantId),
    fetchJsonSafe(`${measurementBase}/v1/corpus/rows`, session.tenantId),
    fetchJsonSafe(`${actionBase}/v1/github/config`, session.tenantId),
    fetchJsonSafe(`${perceptionBase}/v1/pixel/summary`, session.tenantId),
    fetchJsonSafe(`${perceptionBase}/v1/connectors`, session.tenantId),
  ]);

  const services: Record<string, ServiceHealthOutcome> = {};
  let healthyCount = 0;
  for (const item of serviceResults) {
    services[item.key] = item;
    if (item.healthy) {
      healthyCount += 1;
    }
  }

  const actionOutcome = services.action;
  const controlOutcome = services.controlPlane;
  const gatewayOutcome = services.gateway;

  const actionMode = String(actionOutcome?.details?.mode ?? 'offline');
  const tenantRepoConnected = Boolean(githubJson?.connected);
  const tenantRepoName = typeof githubJson?.githubRepo === 'string' ? githubJson.githubRepo : '';
  const tenantRepoBranch = typeof githubJson?.baseBranch === 'string' ? githubJson.baseBranch : 'main';
  const tenantRepoUrl = typeof githubJson?.repoUrl === 'string' ? githubJson.repoUrl : '';
  const tenantTokenMasked = typeof githubJson?.tokenMasked === 'string' ? githubJson.tokenMasked : '';
  const githubConnected = Boolean(
    tenantRepoConnected || (actionOutcome?.healthy && actionMode === 'github-app'),
  );
  const temporalConnected = Boolean(controlOutcome?.healthy);
  const gatewayConnected = Boolean(gatewayOutcome?.healthy);
  const gatewayRouting =
    (gatewayOutcome?.details?.routing as Record<string, unknown> | undefined) ?? null;
  const gatewayMode =
    typeof gatewayRouting?.mode === 'string' ? gatewayRouting.mode : 'offline';
  const perceptionHealthy = Boolean(services.perception?.healthy);
  const cloudflareConnected = Boolean(process.env.CLOUDFLARE_PIXEL_URL?.trim());
  const pixelTotalReferrals = typeof pixelJson?.totalAiReferrals === 'number' ? pixelJson.totalAiReferrals : 0;
  const pixelUnattributed = typeof pixelJson?.unattributedCount === 'number' ? pixelJson.unattributedCount : 0;
  const pixelVerified = pixelTotalReferrals > 0;
  const pixelConnected = Boolean(cloudflareConnected || pixelVerified);
  const slackConfigured = Boolean(
    tenantSettings.slackWebhookUrl || process.env.SLACK_WEBHOOK_URL?.trim(),
  );
  const stripeConnected = Boolean(process.env.STRIPE_SECRET_KEY?.trim());
  const workosConnected = Boolean(process.env.WORKOS_API_KEY?.trim());

  const probesList = Array.isArray(probesJson?.probes)
    ? probesJson.probes
    : Array.isArray(probesJson?.observations)
      ? probesJson.observations
      : [];
  const proposalsList = Array.isArray(proposalsJson?.proposals) ? proposalsJson.proposals : [];
  const outcomesList = Array.isArray(outcomesJson?.outcomes) ? outcomesJson.outcomes : [];
  const corpusList = Array.isArray(corpusJson?.rows) ? corpusJson.rows : [];

  return NextResponse.json({
    live: true,
    checkedAt: new Date().toISOString(),
    tenantId: session.tenantId,
    email: session.email ?? '',
    healthyCount,
    totalCount: serviceResults.length,
    settings: tenantSettings,
    services,
    integrations: {
      github: {
        connected: githubConnected,
        mode: actionMode,
        appInstallConfigured: Boolean(githubJson?.appInstallConfigured),
        oauthConfigured: Boolean(githubJson?.oauthConfigured),
        ...(typeof githubJson?.appSlug === 'string' && githubJson.appSlug
          ? { appSlug: githubJson.appSlug }
          : {}),
        ...(typeof githubJson?.installationId === 'number' && githubJson.installationId > 0
          ? { installationId: githubJson.installationId }
          : {}),
        ...(typeof githubJson?.authMode === 'string' && githubJson.authMode
          ? { authMode: githubJson.authMode }
          : {}),
        ...(tenantRepoName ? { githubRepo: tenantRepoName } : {}),
        ...(tenantRepoConnected ? { baseBranch: tenantRepoBranch } : {}),
        ...(tenantRepoUrl ? { repoUrl: tenantRepoUrl } : {}),
        ...(tenantTokenMasked ? { tokenMasked: tenantTokenMasked } : {}),
        statusLabel: tenantRepoConnected
          ? `Connected (${tenantRepoName})`
          : githubConnected
            ? 'Connected (GitHub App)'
            : actionOutcome?.healthy
              ? 'Local-Staged Mode (Not Connected)'
              : 'Action Service Offline',
      },
      connectors: Array.isArray(connectorsJson?.connectors) ? connectorsJson.connectors : [],
      temporal: {
        connected: temporalConnected,
        statusLabel: temporalConnected
          ? 'Connected (via Control Plane :8081)'
          : 'Offline',
      },
      gateway: {
        connected: gatewayConnected,
        mode: gatewayMode,
        routing: gatewayRouting,
        statusLabel: gatewayConnected ? `Live (${gatewayMode})` : 'Offline',
      },
      cloudflarePixel: {
        connected: pixelConnected,
        totalAiReferrals: pixelTotalReferrals,
        unattributedCount: pixelUnattributed,
        statusLabel: cloudflareConnected
          ? 'Configured (Cloudflare Edge)'
          : pixelVerified
            ? `Active (${pixelTotalReferrals} AI referral${pixelTotalReferrals === 1 ? '' : 's'})`
            : perceptionHealthy
              ? 'Ready to Install (Snippet Available)'
              : 'Not Deployed (Pending)',
      },
      slack: {
        connected: slackConfigured,
        statusLabel: slackConfigured ? 'Webhook Configured' : 'Not Connected',
      },
      stripe: {
        connected: stripeConnected,
        statusLabel: stripeConnected ? 'Live' : 'Local Dev Mode (Not Connected)',
      },
      workos: {
        connected: workosConnected,
        statusLabel: workosConnected ? 'Connected' : 'Local Dev Session',
      },
    },
    usage: {
      probesExecuted: probesList.length,
      interventionsCount: proposalsList.length,
      measurementOutcomesCount: outcomesList.length,
      corpusRowsCount: corpusList.length,
    },
  });
}

export async function POST(request: Request) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    body = {};
  }

  const current = getOrInitTenantSettings(session);

  if (body.action === 'test_webhook') {
    const rawWebhook =
      typeof body.webhookUrl === 'string' && body.webhookUrl.trim()
        ? body.webhookUrl.trim()
        : current.slackWebhookUrl;
    const validated = validateHttpsWebhookUrl(rawWebhook);
    if (!validated.ok) {
      return NextResponse.json({ error: validated.error }, { status: 400 });
    }

    try {
      const res = await fetch(validated.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: `[Engenox] Test alert verified for tenant ${session.tenantId}.`,
        }),
        signal: AbortSignal.timeout(4000),
      });
      return NextResponse.json({
        ok: res.ok,
        status: res.status,
        message: res.ok
          ? `Test alert delivered (HTTP ${res.status}).`
          : `Webhook responded with HTTP ${res.status}.`,
      });
    } catch (err) {
      return NextResponse.json(
        {
          ok: false,
          error: err instanceof Error ? err.message : 'Webhook delivery failed',
        },
        { status: 502 },
      );
    }
  }

  let nextSlackWebhookUrl = current.slackWebhookUrl;
  if (typeof body.slackWebhookUrl === 'string') {
    const cleaned = body.slackWebhookUrl.trim();
    if (cleaned === '') {
      nextSlackWebhookUrl = '';
    } else {
      const validated = validateHttpsWebhookUrl(cleaned);
      if (!validated.ok) {
        return NextResponse.json({ error: validated.error }, { status: 400 });
      }
      nextSlackWebhookUrl = validated.url;
    }
  }

  const rawNotif =
    body.notifications && typeof body.notifications === 'object'
      ? (body.notifications as Partial<NotificationSettingsState>)
      : {};
  const nextNotifications: NotificationSettingsState = {
    dialDemotion:
      typeof rawNotif.dialDemotion === 'boolean'
        ? rawNotif.dialDemotion
        : current.notifications.dialDemotion,
    conflictDetected:
      typeof rawNotif.conflictDetected === 'boolean'
        ? rawNotif.conflictDetected
        : current.notifications.conflictDetected,
    proposalReady:
      typeof rawNotif.proposalReady === 'boolean'
        ? rawNotif.proposalReady
        : current.notifications.proposalReady,
    interventionComplete:
      typeof rawNotif.interventionComplete === 'boolean'
        ? rawNotif.interventionComplete
        : current.notifications.interventionComplete,
    measurementFinished:
      typeof rawNotif.measurementFinished === 'boolean'
        ? rawNotif.measurementFinished
        : current.notifications.measurementFinished,
    panelEvalReady:
      typeof rawNotif.panelEvalReady === 'boolean'
        ? rawNotif.panelEvalReady
        : current.notifications.panelEvalReady,
    weeklyDigest:
      typeof rawNotif.weeklyDigest === 'boolean'
        ? rawNotif.weeklyDigest
        : current.notifications.weeklyDigest,
  };

  const rawConsent =
    body.consentConfig && typeof body.consentConfig === 'object'
      ? (body.consentConfig as Partial<ConsentConfigState>)
      : {};
  const nextMethod =
    rawConsent.calibrationMethod === 'conformal' ||
    rawConsent.calibrationMethod === 'bootstrap' ||
    rawConsent.calibrationMethod === 'bayesian'
      ? rawConsent.calibrationMethod
      : current.consentConfig.calibrationMethod;
  const nextConsentConfig: ConsentConfigState = {
    requireConsent:
      typeof rawConsent.requireConsent === 'boolean'
        ? rawConsent.requireConsent
        : current.consentConfig.requireConsent,
    allowSelfSelection:
      typeof rawConsent.allowSelfSelection === 'boolean'
        ? rawConsent.allowSelfSelection
        : current.consentConfig.allowSelfSelection,
    blindMode:
      typeof rawConsent.blindMode === 'boolean'
        ? rawConsent.blindMode
        : current.consentConfig.blindMode,
    minPanelists:
      typeof rawConsent.minPanelists === 'number' &&
      Number.isFinite(rawConsent.minPanelists) &&
      rawConsent.minPanelists >= 1
        ? Math.min(50, Math.round(rawConsent.minPanelists))
        : current.consentConfig.minPanelists,
    deadlineDays:
      typeof rawConsent.deadlineDays === 'number' &&
      Number.isFinite(rawConsent.deadlineDays) &&
      rawConsent.deadlineDays >= 1
        ? Math.min(90, Math.round(rawConsent.deadlineDays))
        : current.consentConfig.deadlineDays,
    calibrationMethod: nextMethod,
  };

  const nextPanelists: PanelistEntry[] = Array.isArray(body.panelists)
    ? body.panelists
        .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === 'object'))
        .map((p, idx) => ({
          id: typeof p.id === 'string' && p.id.trim() ? p.id.trim() : `pan-${Date.now()}-${idx}`,
          name: String(p.name ?? '').trim(),
          role: String(p.role ?? '').trim() || 'Evaluator',
          email: String(p.email ?? '').trim(),
          status: (p.consented ? 'active' : 'pending') as 'active' | 'pending',
          consented: Boolean(p.consented),
        }))
        .filter((p) => p.name.length > 0 && p.email.length > 0)
    : current.panelists;

  const nextTeamInvites: TeamInviteEntry[] = Array.isArray(body.teamInvites)
    ? body.teamInvites
        .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === 'object'))
        .map((m, idx) => {
          const role: TeamInviteEntry['role'] =
            m.role === 'Admin' || m.role === 'Member' || m.role === 'Viewer' ? m.role : 'Member';
          return {
            id:
              typeof m.id === 'string' && m.id.trim() ? m.id.trim() : `inv-${Date.now()}-${idx}`,
            name: String(m.name ?? '').trim(),
            email: String(m.email ?? '').trim(),
            role,
            status: 'pending' as const,
          };
        })
        .filter((m) => m.name.length > 0 && m.email.length > 0)
    : current.teamInvites;

  const rawProfile =
    body.profile && typeof body.profile === 'object'
      ? (body.profile as { firstName?: unknown; lastName?: unknown })
      : {};
  const nextProfile = {
    firstName:
      typeof rawProfile.firstName === 'string'
        ? rawProfile.firstName.trim()
        : current.profile.firstName,
    lastName:
      typeof rawProfile.lastName === 'string'
        ? rawProfile.lastName.trim()
        : current.profile.lastName,
  };

  const savedAt = new Date().toISOString();
  const updated: TenantSettingsState = {
    notifications: nextNotifications,
    consentConfig: nextConsentConfig,
    panelists: nextPanelists,
    teamInvites: nextTeamInvites,
    slackWebhookUrl: nextSlackWebhookUrl,
    profile: nextProfile,
    updatedAt: savedAt,
  };
  tenantSettingsStore.set(session.tenantId, updated);

  return NextResponse.json({
    ok: true,
    settings: updated,
    savedAt,
  });
}
