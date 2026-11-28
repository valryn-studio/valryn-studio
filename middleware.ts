import { NextRequest, NextResponse } from 'next/server';
import { requestPolicyError } from './src/server/request-policy';

export function middleware(request: NextRequest) {
  try {
    const rejected = requestPolicyError(request);
    return rejected
      ? NextResponse.json({ error: rejected.error }, { status: rejected.status })
      : NextResponse.next();
  } catch {
    return NextResponse.json({ error: 'Invalid request origin.' }, { status: 400 });
  }
}

export const config = { matcher: '/api/((?!projects/[^/]+/(?:audio|videos|assets/reference-upload|assets/[^/]+/images|shots/[^/]+/takes)/?$).*)' };
