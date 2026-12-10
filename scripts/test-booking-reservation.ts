import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { PrismaClient } from '@prisma/client';
import { reserveBooking } from '../src/lib/booking-reservation';
import { isSlotBusy } from '../src/lib/utils';

test('a multiday calendar block covers intermediate dates', () => {
  assert.equal(isSlotBusy('11:00', '11:15', '2030-05-03', [
    { start: '2030-05-01T09:00:00Z', end: '2030-05-06T11:00:00Z' },
  ], 'America/New_York'), true);
});

test('concurrent claims reserve one booking and allow the same claim to resume', {
  skip: !process.env.BOOKING_TEST_DATABASE_URL,
}, async () => {
  const db = new PrismaClient({ datasources: { db: { url: process.env.BOOKING_TEST_DATABASE_URL } } });
  const user = await db.user.create({ data: {} });
  try {
    const slot = { userId: user.id, date: '2030-05-03', startTime: '11:00', endTime: '11:15',
      visitorName: 'Fixture', visitorEmail: 'fixture@example.invalid' };
    const attempts = await Promise.all([
      reserveBooking(db, { ...slot, id: randomUUID() }),
      reserveBooking(db, { ...slot, startTime: '11:05', endTime: '11:20', id: randomUUID() }),
    ]);
    const winners = attempts.filter(x => x !== null);
    assert.equal(winners.length, 1);
    const winner = winners[0]!;
    assert.equal(winner.status, 'pending_calendar');
    const replay = await reserveBooking(db, winner);
    assert.equal(replay?.id, winner.id);
    assert.equal(await db.booking.count({ where: { userId: user.id } }), 1);
    const next = await reserveBooking(db, { ...slot, startTime: '11:20', endTime: '11:35', id: randomUUID() });
    assert.ok(next);
  } finally {
    await db.booking.deleteMany({ where: { userId: user.id } });
    await db.user.delete({ where: { id: user.id } });
    await db.$disconnect();
  }
});
