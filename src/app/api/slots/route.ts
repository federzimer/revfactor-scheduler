import { NextRequest, NextResponse } from 'next/server';
import { listSlots } from '@/lib/available-slots';

export async function GET(req: NextRequest) {
  const date = req.nextUrl.searchParams.get('date');
  if (!date) return NextResponse.json({ error: 'Date parameter required' }, { status: 400 });
  const timezone = req.nextUrl.searchParams.get('tz') || 'America/New_York';
  const userId = req.nextUrl.searchParams.get('userId') || undefined;
  return NextResponse.json(await listSlots(date, timezone, userId));
}
