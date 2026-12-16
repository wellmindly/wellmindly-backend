import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';

// Real database. Review of #96: the booking read the recipients' email zones inside its
// transaction. A failed statement there aborts the Postgres transaction even though the error
// is caught in JS, so the commit fails (P2039) and the booking and both emails are lost.
const queued = vi.hoisted(() => vi.fn());
vi.mock('../utils/emailQueue', () => ({ queueEmail: queued }));

// The preference lookup fails with a real failed SQL statement, run on whichever client the
// booking hands it (its transaction client, or the global one when it passes none).
const lookup = vi.hoisted(() => ({ clients: [] as string[] }));
vi.mock('../lib/emailTime', async (orig) => {
  const real = await orig<typeof import('../lib/emailTime')>();
  const { default: prisma } = await import('../lib/prisma');
  return {
    ...real,
    recipientTimeZones: async (users: Parameters<typeof real.recipientTimeZones>[0], db?: any) => {
      const client = db ?? prisma;
      lookup.clients.push(client === prisma ? 'global' : 'transaction');
      return real.recipientTimeZones(users, {
        notificationPreference: {
          findMany: (async () => client.$queryRawUnsafe('SELECT * FROM "no_such_table_email_zone_test"')) as any,
        },
      });
    },
  };
});

import prisma from '../lib/prisma';
import { bookSessionTransaction } from '../services/bookingService';
import { generateBookableSlots } from '../services/slotGenerator';

describe('booking when the email zone lookup fails', () => {
  const sfx = `bkzone-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  let counselorId = '';
  let studentId = '';
  const userIds: string[] = [];

  beforeAll(async () => {
    const cu = await prisma.user.create({
      data: { email: `c-${sfx}@example.test`, firstName: 'Zone', lastName: 'Counselor', role: 'COUNSELOR', timezone: 'America/New_York' },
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
    const s = await prisma.user.create({
      data: { email: `s-${sfx}@example.test`, firstName: 'Zone', lastName: 'Student', timezone: 'Asia/Kolkata' },
    });
    studentId = s.id;
    userIds.push(s.id);
  });

  afterAll(async () => {
    await prisma.counselorSession.deleteMany({ where: { counselorId } });
    await prisma.counselorAvailability.deleteMany({ where: { counselorId } });
    await prisma.counselorProfile.deleteMany({ where: { id: counselorId } });
    await prisma.auditLog.deleteMany({ where: { actorId: { in: userIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });

  it('still commits the booking and queues both emails, in the account zones', async () => {
    const target = new Date(Date.now() + 4 * 86400000);
    const day = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth(), target.getUTCDate()));
    const slots = await generateBookableSlots(counselorId, day, new Date(day.getTime() + 86399000));
    const slot = slots.find((x) => x.isAvailable);
    expect(slot).toBeDefined();

    const booking = await bookSessionTransaction({
      studentId,
      counselorId,
      startTimeUtc: new Date(slot!.startTime),
      endTimeUtc: new Date(slot!.endTime),
    }).catch((e: any) => e);

    // Before the fix the commit failed and the booking rolled back.
    expect(booking).not.toBeInstanceOf(Error);
    const stored = await prisma.counselorSession.findMany({ where: { counselorId, studentId } });
    expect(stored.map((x) => x.status)).toEqual(['CONFIRMED']);
    expect(stored[0].id).toBe(booking.id);
    // The lookup ran (and failed) outside the booking transaction.
    expect(lookup.clients).toEqual(['global']);

    const to = queued.mock.calls.map((c) => c[0].to).sort();
    expect(to).toEqual([`c-${sfx}@example.test`, `s-${sfx}@example.test`].sort());
    // With no preferences readable, each side gets its account zone.
    const studentMail = queued.mock.calls.find((c) => c[0].to === `s-${sfx}@example.test`)![0];
    expect(studentMail.subject).toContain('(Asia/Kolkata)');
    const counselorMail = queued.mock.calls.find((c) => c[0].to === `c-${sfx}@example.test`)![0];
    expect(counselorMail.html).toContain('(America/New_York)');
  }, 60000);
});
