import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import prisma from '../lib/prisma';
import { bookSessionTransaction } from '../services/bookingService';
import { generateBookableSlots } from '../services/slotGenerator';

// Real database. Emails are queued, not sent.
vi.mock('../utils/emailQueue', () => ({ queueEmail: vi.fn() }));

describe('bookSessionTransaction: concurrent requests for one slot', () => {
  const sfx = `race-${Date.now()}`;
  let counselorId = '';
  const studentIds: string[] = [];
  const userIds: string[] = [];

  beforeAll(async () => {
    const cu = await prisma.user.create({
      data: { email: `c-${sfx}@example.test`, firstName: 'Race', lastName: 'Counselor', role: 'COUNSELOR' },
    });
    userIds.push(cu.id);
    const cp = await prisma.counselorProfile.create({
      data: { userId: cu.id, credentials: 'x', specializations: [], status: 'ACTIVE' },
    });
    counselorId = cp.id;
    for (let d = 0; d < 7; d++) {
      await prisma.counselorAvailability.create({
        data: { counselorId, dayOfWeek: d, startTime: '00:00', endTime: '23:00', slotDurationMins: 60 },
      });
    }
    for (let i = 0; i < 6; i++) {
      const s = await prisma.user.create({
        data: { email: `s${i}-${sfx}@example.test`, firstName: 'Race', lastName: `Student${i}` },
      });
      studentIds.push(s.id);
      userIds.push(s.id);
    }
  });

  afterAll(async () => {
    await prisma.counselorSession.deleteMany({ where: { counselorId } });
    await prisma.counselorAvailability.deleteMany({ where: { counselorId } });
    await prisma.counselorProfile.deleteMany({ where: { id: counselorId } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });

  it('books the slot once and refuses the rest', async () => {
    const target = new Date(Date.now() + 3 * 86400000);
    const day = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth(), target.getUTCDate()));
    const slots = await generateBookableSlots(counselorId, day, new Date(day.getTime() + 86399000));
    const slot = slots.find((s) => s.isAvailable);
    expect(slot).toBeDefined();

    const results = await Promise.allSettled(
      studentIds.map((studentId) =>
        bookSessionTransaction({
          studentId,
          counselorId,
          startTimeUtc: new Date(slot!.startTime),
          endTimeUtc: new Date(slot!.endTime),
        })
      )
    );

    const booked = results.filter((r) => r.status === 'fulfilled');
    const refused = results.filter(
      (r) => r.status === 'rejected' && (r.reason as Error).message === 'SLOT_ALREADY_BOOKED'
    );
    expect(booked).toHaveLength(1);
    expect(refused).toHaveLength(5);

    const stored = await prisma.counselorSession.count({
      where: { counselorId, startTime: new Date(slot!.startTime) },
    });
    expect(stored).toBe(1);
  }, 60000);
});
