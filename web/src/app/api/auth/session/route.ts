// web/src/app/api/auth/session/route.ts
// Returns the verified session (signature + expiry checked), never raw cookie contents.

import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth/session';

export async function GET() {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ user: null, session: null });
  }
  return NextResponse.json({
    user: {
      id: session.sub,
      email: session.email ?? '',
      name: session.name,
      organizationId: session.tenantId,
    },
    session: { expiresAt: session.exp ? new Date(session.exp * 1000).toISOString() : null },
  });
}
