import { describe, it, expect, afterAll } from 'vitest';
import request from 'supertest';
import app from '../app';
import prisma from '../lib/prisma';

describe('GET /api/contacts/coaches rating', () => {
  const tag = Date.now();
  const userIds: string[] = [];
  afterAll(async () => {
    await prisma.counselorSession.deleteMany({ where: { counselor: { userId: { in: userIds } } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });

  it('returns null rating with no reviews and the real average once reviewed', async () => {
    const mk = (role: 'COUNSELOR' | 'STUDENT', n: string) =>
      prisma.user.create({ data: { email: `${n}.${tag}@example.test`, firstName: n, lastName: 'T', role } });
    const cu = await mk('COUNSELOR', 'rated');
    const student = await mk('STUDENT', 'rater');
    userIds.push(cu.id, student.id);
    const profile = await prisma.counselorProfile.create({
      data: { userId: cu.id, credentials: 'PhD', specializations: [], status: 'ACTIVE' },
    });
    const find = async () => {
      const res = await request(app).get('/api/contacts/coaches');
      expect(res.status).toBe(200);
      return res.body.coaches.find((c: any) => c.id === profile.id);
    };

    const before = await find();
    expect(before.rating).toBeNull();
    expect(before.totalReviews).toBe(0);

    const t = new Date(Date.now() - 86400_000);
    const sess = await prisma.counselorSession.create({
      data: { counselorId: profile.id, studentId: student.id, startTime: t, endTime: new Date(+t + 3600_000), status: 'COMPLETED', meetingLink: 'https://x' },
    });
    await prisma.studentFeedback.create({ data: { sessionId: sess.id, counselorId: profile.id, studentId: student.id, rating: 3 } });
    const after = await find();
    expect(after.rating).toBe(3);
    expect(after.totalReviews).toBe(1);
  });
});
