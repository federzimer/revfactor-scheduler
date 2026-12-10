import { NextRequest, NextResponse } from 'next/server';
import { createHash, randomUUID } from 'node:crypto';
import { listSlots } from '@/lib/available-slots';
import { reserveBooking } from '@/lib/booking-reservation';
import { prisma } from '@/lib/prisma';
import { createCalendarEvent } from '@/lib/google-calendar';

const WEBHOOK_TIMEOUT_MS = 5_000;

async function deliverWebhook(
  label: string,
  url: string,
  init: RequestInit,
): Promise<void> {
  try {
    const response = await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });

    if (!response.ok) {
      console.error(`[${label}] forward failed with status ${response.status}`);
    }
  } catch (error) {
    console.error(`[${label}] forward failed:`, error);
  }
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json({ error: 'Invalid booking request' }, { status: 400 });
  }
  const { date, startTime, endTime, userId, visitorName, visitorEmail, visitorPhone, visitorAirbnbLink, visitorAddress, visitorHeardAbout, visitorReferralName, visitorNotes } = body;

  if (!date || !startTime || !endTime || !userId || !visitorName || !visitorEmail) {
    return NextResponse.json({ error: 'Missing required fields' }, { status: 400 });
  }

  // A lead must identify their property: either an Airbnb listing link or a physical address.
  if (!visitorAirbnbLink && !visitorAddress) {
    return NextResponse.json({ error: 'Please provide your Airbnb listing link or property address' }, { status: 400 });
  }
  if (!visitorHeardAbout) {
    return NextResponse.json({ error: 'Please tell us how you heard about us' }, { status: 400 });
  }

  const companyName = process.env.NEXT_PUBLIC_COMPANY_NAME || 'RevFactor';

  const requestedId = req.headers.get('Idempotency-Key');
  if (requestedId && !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(requestedId)) {
    return NextResponse.json({ error: 'Invalid booking reference' }, { status: 400 });
  }
  const day = typeof date === 'string' ? new Date(date + 'T00:00:00Z') : null;
  if (!day || !Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== date ||
      ![startTime, endTime].every(t => typeof t === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(t)) ||
      startTime >= endTime || [userId, visitorName, visitorEmail, visitorHeardAbout].some(v => typeof v !== 'string') ||
      [visitorPhone, visitorAirbnbLink, visitorAddress, visitorReferralName, visitorNotes].some(v => v != null && typeof v !== 'string')) {
    return NextResponse.json({ error: 'Invalid slot' }, { status: 400 });
  }
  const requestId = requestedId || randomUUID();
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) return NextResponse.json({ error: 'Team member not found' }, { status: 404 });

  const conflict = () => NextResponse.json({ error: 'This slot is no longer available' }, { status: 409 });
  const confirmed = (booking: { id: string; date: string; startTime: string; endTime: string; meetLink: string | null }) =>
    NextResponse.json({ booking: { id: booking.id, date: booking.date, startTime: booking.startTime,
      endTime: booking.endTime, meetLink: booking.meetLink, hostName: user.name } });
  let booking = await prisma.booking.findUnique({ where: { id: requestId } });
  if (!booking) {
    const offered = await listSlots(date, user.timezone, user.id);
    if (!offered.slots.some(s => s.availableUsers.some(host => host.hostStart === startTime && host.hostEnd === endTime))) {
      // Another delivery of this same request can win the slot while availability is loading.
      const existing = await prisma.booking.findUnique({ where: { id: requestId } });
      if (!existing) return conflict();
      booking = existing;
    }
    if (!booking) booking = await reserveBooking(prisma, {
      id: requestId, userId, date, startTime, endTime, visitorName, visitorEmail,
      visitorPhone: visitorPhone || null, visitorAirbnbLink: visitorAirbnbLink || null,
      visitorAddress: visitorAddress || null, visitorHeardAbout: visitorHeardAbout || null,
      visitorReferralName: visitorReferralName || null, visitorNotes: visitorNotes || null,
    });
  }
  if (!booking || booking.userId !== userId || booking.date !== date || booking.startTime !== startTime ||
      booking.endTime !== endTime || booking.visitorEmail !== visitorEmail) return conflict();
  if (booking.status === 'confirmed') return confirmed(booking);
  if (booking.status !== 'pending_calendar' || !user.active || !user.bookable) return conflict();

  // Build description with all visitor info
  const descriptionParts = [
    `Discovery call with ${visitorName}`,
    `Email: ${visitorEmail}`,
  ];
  if (visitorPhone) descriptionParts.push(`Phone: ${visitorPhone}`);
  if (visitorAirbnbLink) descriptionParts.push(`Airbnb Listing: ${visitorAirbnbLink}`);
  if (visitorAddress) descriptionParts.push(`Property Address: ${visitorAddress}`);
  if (visitorHeardAbout) {
    const heard = visitorHeardAbout === 'Referral' && visitorReferralName
      ? `Referral (${visitorReferralName})`
      : visitorHeardAbout;
    descriptionParts.push(`Heard about us via: ${heard}`);
  }
  if (visitorNotes) descriptionParts.push(`\nNotes to prepare:\n${visitorNotes}`);
  descriptionParts.push(`\nBooked via ${companyName} Scheduler`);

  // Use the host's per-user timezone
  const hostTimezone = (user as any).timezone || 'America/New_York';

  // Create Google Calendar event with Meet link
  const startDateTime = `${date}T${startTime}:00`;
  const endDateTime = `${date}T${endTime}:00`;

  let calendarEvent = null;
  try {
    calendarEvent = await createCalendarEvent(userId, {
      eventId: createHash('sha256').update('revfactor-booking:' + booking.id).digest('hex'),
      summary: `${companyName} Discovery Call - ${visitorName}`,
      description: descriptionParts.join('\n'),
      startTime: startDateTime,
      endTime: endDateTime,
      attendeeEmail: visitorEmail,
      hostEmail: user.email || '',
      timezone: hostTimezone,
    });
  } catch {
    // The provider may already have created this event. A retry uses the same event ID.
    return NextResponse.json({ error: 'Calendar confirmation is pending. Please retry this booking.' }, { status: 503 });
  }
  if (!calendarEvent) {
    // A previous delivery may already have created the event before access changed.
    return NextResponse.json({ error: 'Calendar confirmation is pending. Please retry this booking.' }, { status: 503 });
  }
  if (!calendarEvent.meetLink) {
    return NextResponse.json({ error: 'The meeting link is pending. Please retry this booking.' }, { status: 503 });
  }
  const saved = await prisma.booking.updateMany({
    where: { id: booking.id, status: 'pending_calendar' },
    data: { status: 'confirmed', calendarEventId: calendarEvent.id, meetLink: calendarEvent.meetLink },
  });
  if (!saved.count) {
    const concurrent = await prisma.booking.findUnique({ where: { id: booking.id } });
    return concurrent?.status === 'confirmed' ? confirmed(concurrent) : conflict();
  }
  booking.meetLink = calendarEvent.meetLink;

  // Keep the function alive until downstream systems accept the booking. Vercel can
  // terminate unawaited requests as soon as the response is returned.
  const webhookDeliveries: Promise<void>[] = [];

  // Forward booking to the hub as a lead.
  const hubUrl = process.env.HUB_WEBHOOK_URL;
  const hubSecret = process.env.HUB_WEBHOOK_SECRET;
  if (hubUrl && hubSecret) {
    webhookDeliveries.push(deliverWebhook('hub webhook', hubUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${hubSecret}`,
      },
      body: JSON.stringify({
        bookingId: booking.id,
        visitorName,
        visitorEmail,
        visitorPhone: visitorPhone || null,
        visitorAirbnbLink: visitorAirbnbLink || null,
        visitorAddress: visitorAddress || null,
        visitorHeardAbout: visitorHeardAbout || null,
        visitorReferralName: visitorReferralName || null,
        visitorNotes: visitorNotes || null,
        date,
        startTime,
        endTime,
        timezone: hostTimezone,
        hostName: user.name,
        hostEmail: user.email,
        meetLink: calendarEvent?.meetLink || null,
      }),
    }));
  }

  // Send booking data to n8n so it can send the confirmation email and
  // schedule reminder emails (e.g. 24h + 1h before) to reduce no-shows. n8n owns the
  // scheduling and delivery; the app just hands over everything it needs. No-op if unset.
  const n8nUrl = process.env.N8N_BOOKING_WEBHOOK_URL;
  if (n8nUrl) {
    webhookDeliveries.push(deliverWebhook('n8n webhook', n8nUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 'booking.confirmed',
        bookingId: booking.id,
        leadName: visitorName,
        leadEmail: visitorEmail,
        leadPhone: visitorPhone || null,
        date,
        startTime,
        endTime,
        startDateTime, // local wall-clock start, pair with `timezone`
        timezone: hostTimezone,
        meetLink: calendarEvent?.meetLink || null,
        hostName: user.name,
        property: visitorAirbnbLink || visitorAddress || null,
        heardAbout: visitorHeardAbout || null,
        companyName,
      }),
    }));
  }

  await Promise.all(webhookDeliveries);

  return confirmed(booking);
}
