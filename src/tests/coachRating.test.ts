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

  it('labels a counselor without credentials "Counselor", never "Coach"', async () => {
    const cu = await prisma.user.create({ data: { email: `nocred.${tag}@example.test`, firstName: 'No', lastName: 'Cred', role: 'COUNSELOR' } });
    userIds.push(cu.id);
    const profile = await prisma.counselorProfile.create({ data: { userId: cu.id, credentials: '', specializations: [], status: 'ACTIVE' } });
    const res = await request(app).get('/api/contacts/coaches');
    expect(res.body.coaches.find((c: any) => c.id === profile.id).role).toBe('Counselor');
  });
});

describe('user-facing copy says "counselor", not "coach"', () => {
  it('no seeded text or API message uses the word coach', async () => {
    const { readFileSync } = await import('fs');
    const { join } = await import('path');
    const root = join(__dirname, '..', '..');
    // String literals only (comments, identifiers and the /coaches path are not copy).
    const literals = (file: string) =>
      (readFileSync(join(root, file), 'utf8').match(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`[^`]*`/g) || [])
        .filter((l) => !/^['"`]\/coaches['"`]$/.test(l) && !/@wellmindly\.com|demo-invitation-token/.test(l));
    const files = ['prisma/seed.ts', 'src/routes/contacts.ts', 'src/utils/mailer.ts', 'src/services/counselorPipeline.ts', 'src/routes/v1/students.ts', 'src/routes/v1/counselors.ts'];
    const hits = files.flatMap((f) => literals(f).filter((l) => /\bcoach(es|ing)?\b/i.test(l)).map((l) => `${f}: ${l.slice(0, 80)}`));
    expect(hits).toEqual([]);
  });
});
