import { NextResponse } from 'next/server';

export async function GET() {
    return NextResponse.json(
        { error: 'Use the authenticated Stash API directly.', code: 'STASH_PROXY_DISABLED' },
        { status: 410 }
    );
}
