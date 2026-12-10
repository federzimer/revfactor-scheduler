import type { Prisma, PrismaClient } from '@prisma/client';

export async function reserveBooking(
  db: PrismaClient,
  data: Prisma.BookingUncheckedCreateInput & { id: string },
) {
  return db.$transaction(async (tx) => {
    // Serialize claims while only local database work is in progress.
    const eligible = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM "User" WHERE id = ${data.userId} AND active AND bookable FOR UPDATE
    `;
    if (!eligible.length) return null;
    const repeated = await tx.booking.findUnique({ where: { id: data.id } });
    if (repeated) return repeated;
    const overlap = await tx.booking.findFirst({
      where: {
        userId: data.userId,
        date: data.date,
        status: { in: ['confirmed', 'pending_calendar'] },
        startTime: { lt: data.endTime },
        endTime: { gt: data.startTime },
      },
      select: { id: true },
    });
    if (overlap) return null;
    return tx.booking.create({ data: { ...data, status: 'pending_calendar' } });
  });
}
