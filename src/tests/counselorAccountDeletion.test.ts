import { describe, it, expect, vi, afterAll } from 'vitest';
import request from 'supertest';

vi.mock('../utils/mailer', async (orig) => ({
  ...(await orig<typeof import('../utils/mailer')>()),
  sendEmail: vi.fn().mockResolvedValue(undefined),
}));

import app from '../app';
import prisma from '../lib/prisma';
import { signToken } from '../lib/jwt';

// Runs against the real local test database: counselor deletion used to fail
// with a foreign key error (sessions, notes and feedback reference the profile).
describe('DELETE /api/auth/account for a counselor', () => {
  const tag = `${Date.now()}`;
  const counselorEmail = `del.counselor.${tag}@example.test`;
  const studentEmail = `del.student.${tag}@example.test`;
  const ids: { counselorUser?: string; student?: string; profile?: string; session?: string; future?: string } = {};

  afterAll(async () => {
    const profile = ids.profile;
    if (profile) {
      await prisma.counselorSession.deleteMany({ where: { counselorId: profile } });
    }
    await prisma.user.deleteMany({ where: { id: { in: [ids.counselorUser, ids.student].filter(Boolean) as string[] } } });
  });

  it('anonymises the counselor, keeps the student session history, and frees the email', async () => {
    const student = await prisma.user.create({
      data: { email: studentEmail, firstName: 'Stu', lastName: 'Dent', role: 'STUDENT' },
    });
    const user = await prisma.user.create({
      data: { email: counselorEmail, firstName: 'Cora', lastName: 'Counselor', role: 'COUNSELOR', passwordHash: 'x', googleId: `g-${tag}` },
    });
    const profile = await prisma.counselorProfile.create({
      data: {
        userId: user.id, credentials: 'PhD', bio: 'private bio', phone: '999', avatarUrl: '/a.png',
        specializations: ['anxiety'], status: 'ACTIVE',
        availabilities: { create: [{ dayOfWeek: 1, startTime: '09:00', endTime: '12:00' }] },
        exceptions: { create: [{ startDate: new Date(), endDate: new Date() }] },
      },
    });
    const past = new Date(Date.now() - 3 * 86400_000);
    const future = new Date(Date.now() + 3 * 86400_000);
    const done = await prisma.counselorSession.create({
      data: { counselorId: profile.id, studentId: student.id, startTime: past, endTime: new Date(+past + 3600_000), status: 'COMPLETED', meetingLink: 'https://x' },
    });
    const upcoming = await prisma.counselorSession.create({
      data: { counselorId: profile.id, studentId: student.id, startTime: future, endTime: new Date(+future + 3600_000), status: 'CONFIRMED', meetingLink: 'https://x' },
    });
    await prisma.sessionNote.create({
      data: { sessionId: done.id, counselorId: profile.id, studentId: student.id, title: 't', content: 'c' },
    });
    await prisma.studentFeedback.create({
      data: { sessionId: done.id, counselorId: profile.id, studentId: student.id, rating: 5 },
    });
    Object.assign(ids, { counselorUser: user.id, student: student.id, profile: profile.id, session: done.id, future: upcoming.id });

    const token = signToken({ sub: user.id, email: counselorEmail, role: 'COUNSELOR', universityId: null });
    const res = await request(app).delete('/api/auth/account').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);

    // Personal data is gone
    const after = await prisma.user.findUnique({ where: { id: user.id }, include: { counselorProfile: true } });
    expect(after).not.toBeNull();
    expect(after!.deletedAt).not.toBeNull();
    expect(after!.email).not.toBe(counselorEmail);
    expect(after!.firstName).toBe('Deleted');
    expect(after!.passwordHash).toBeNull();
    expect(after!.googleId).toBeNull();
    expect(after!.counselorProfile!.bio).toBeNull();
    expect(after!.counselorProfile!.phone).toBeNull();
    expect(after!.counselorProfile!.avatarUrl).toBeNull();
    expect(after!.counselorProfile!.deletedAt).not.toBeNull();
    expect(after!.counselorProfile!.status).toBe('INACTIVE');
    expect(await prisma.counselorAvailability.count({ where: { counselorId: profile.id } })).toBe(0);
    expect(await prisma.counselorAvailabilityException.count({ where: { counselorId: profile.id } })).toBe(0);

    // Records other users rely on are retained; the upcoming booking is cancelled
    expect((await prisma.counselorSession.findUnique({ where: { id: done.id } }))!.status).toBe('COMPLETED');
    expect((await prisma.counselorSession.findUnique({ where: { id: upcoming.id } }))!.status).toBe('CANCELLED_BY_COUNSELOR');
    expect(await prisma.studentFeedback.count({ where: { sessionId: done.id } })).toBe(1);

    // The email can be registered again
    expect(await prisma.user.findUnique({ where: { email: counselorEmail } })).toBeNull();

    // Not listed publicly
    const coaches = await request(app).get('/api/contacts/coaches');
    expect(coaches.body.coaches.find((c: any) => c.id === profile.id)).toBeUndefined();
  });
});
