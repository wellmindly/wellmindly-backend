import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import request from 'supertest';
import app from '../app';
import { signToken } from '../lib/jwt';
import prisma from '../lib/prisma';

describe('Admin removes a counselor from the Directory', () => {
  const stamp = Date.now();
  const email = `dir.remove.${stamp}@example.test`;
  const adminEmail = `dir-admin.${stamp}@example.test`;
  const auth: Record<string, string> = {};
  let profileId = '';
  let userId = '';

  beforeAll(async () => {
    const admin = await prisma.user.create({ data: { email: adminEmail, firstName: 'QA', lastName: 'Admin', role: 'ADMIN' } });
    auth.Authorization = `Bearer ${signToken({ sub: admin.id, email: adminEmail, role: 'ADMIN', universityId: null })}`;
    const u = await prisma.user.create({
      data: { email, firstName: 'Dir', lastName: 'Ectory', role: 'COUNSELOR', counselorProfile: { create: { credentials: 'M.A.', specializations: [], status: 'ACTIVE' } } },
      include: { counselorProfile: true },
    });
    userId = u.id;
    await prisma.counselorOnboarding.create({ data: { name: 'Dir Ectory', email, phone: '123', credentials: 'M.A.', experience: 'x', message: 'y' } });
    profileId = u.counselorProfile!.id;
  });

  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { actor: { email: adminEmail } } });
    await prisma.counselorProfile.deleteMany({ where: { userId } });
    await prisma.user.deleteMany({ where: { id: { in: [userId] } } });
    await prisma.user.deleteMany({ where: { email: adminEmail } });
  });

  const inDirectory = async () => {
    const res = await request(app).get('/api/v1/admin/counselors?limit=100').set(auth);
    return (res.body.data as { id: string }[]).some((c) => c.id === profileId);
  };

  it('removes, frees the email, and answers 404 the second time', async () => {
    expect(await inDirectory()).toBe(true);
    const del = await request(app).delete(`/api/v1/admin/counselors/${profileId}`).set(auth);
    expect(del.status).toBe(200);
    expect(await inDirectory()).toBe(false);
    expect(await prisma.user.count({ where: { email } })).toBe(0);
    expect(await prisma.counselorOnboarding.count({ where: { email } })).toBe(0);

    const again = await request(app).delete(`/api/v1/admin/counselors/${profileId}`).set(auth);
    expect(again.status).toBe(404);

    // The address can be invited again.
    const invite = await request(app).post('/api/v1/admin/counselors/invite').set(auth).send({ email, firstName: 'Dir', lastName: 'Ectory' });
    expect(invite.status).toBe(201);
    await prisma.counselorInvitation.deleteMany({ where: { email } });
  });

  it('is admin-only', async () => {
    const t = signToken({ sub: userId, email: 'x@example.test', role: 'STUDENT', universityId: null });
    const res = await request(app).delete(`/api/v1/admin/counselors/${profileId}`).set({ Authorization: `Bearer ${t}` });
    expect([401, 403]).toContain(res.status);
  });
});
