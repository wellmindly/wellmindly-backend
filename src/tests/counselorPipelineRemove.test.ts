import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import request from 'supertest';
import app from '../app';
import { signToken } from '../lib/jwt';
import prisma from '../lib/prisma';

// Admin "Counselor Applications": Delete / Revoke / Invite must work on whatever
// production data looks like (duplicate applications, an application plus an
// invitation, an email that already belongs to a student).
describe('Counselor Applications: remove and act on any row', () => {
  const stamp = Date.now();
  const dupEmail = `dup.${stamp}@example.test`;
  const invEmail = `inv.${stamp}@example.test`;
  const studentEmail = `student.${stamp}@example.test`;
  const adminEmail = `pipeline-admin.${stamp}@example.test`;
  const auth: Record<string, string> = {};
  const emails = [dupEmail, invEmail, studentEmail];

  beforeAll(async () => {
    // A real admin row: audit logs reference the actor by foreign key.
    const admin = await prisma.user.create({ data: { email: adminEmail, firstName: 'QA', lastName: 'Admin', role: 'ADMIN' } });
    auth.Authorization = `Bearer ${signToken({ sub: admin.id, email: adminEmail, role: 'ADMIN', universityId: null })}`;
  });

  const rowsFor = async (email: string) => {
    const res = await request(app).get('/api/contacts/counselor?page=1&limit=500').set(auth);
    expect(res.status).toBe(200);
    return (res.body.requests as { id: string; email: string; source: string; conflictRole: string | null }[]).filter(
      (r) => r.email === email
    );
  };

  // Strictly increasing createdAt: rows created in the same millisecond tied, and
  // "newest" (createdAt desc) then picked either one.
  let applied = 0;
  const apply = (email: string, name = 'Dup Licate') =>
    prisma.counselorOnboarding.create({
      data: { name, email, credentials: 'M.A.', experience: 'x', message: 'y', createdAt: new Date(Date.now() + applied++ * 1000) },
    });

  afterAll(async () => {
    await prisma.counselorOnboarding.deleteMany({ where: { email: { in: emails, mode: 'insensitive' } } });
    await prisma.counselorInvitation.deleteMany({ where: { email: { in: emails } } });
    await prisma.user.deleteMany({ where: { email: { in: emails } } });
    await prisma.auditLog.deleteMany({ where: { actor: { email: adminEmail } } });
    await prisma.user.deleteMany({ where: { email: adminEmail } });
  });

  it('deleting one row removes every duplicate application and the open invitation', async () => {
    await apply(dupEmail);
    await apply(dupEmail.toUpperCase());
    const newest = await apply(dupEmail);
    await prisma.counselorInvitation.create({
      data: { email: dupEmail, firstName: 'Dup', lastName: 'Licate', token: `t-${stamp}-dup`, expiresAt: new Date(Date.now() + 86400000) },
    });

    const before = await rowsFor(dupEmail);
    expect(before).toHaveLength(1);
    expect(before[0].id).toBe(newest.id);

    const del = await request(app).delete(`/api/contacts/counselor/${newest.id}`).set(auth);
    expect(del.status).toBe(200);
    expect(del.body.removed).toEqual({ applications: 3, invitations: 1 });
    expect(await rowsFor(dupEmail)).toHaveLength(0);

    const again = await request(app).delete(`/api/contacts/counselor/${newest.id}`).set(auth);
    expect(again.status).toBe(404);
  });

  it('accepts an invitation id on the application routes', async () => {
    const invite = await request(app)
      .post('/api/v1/admin/counselors/invite')
      .set(auth)
      .send({ email: invEmail, firstName: 'Inv', lastName: 'Ited' });
    expect(invite.status).toBe(201);
    const invitationId = invite.body.data.invitation.id;

    const docs = await request(app).post(`/api/contacts/counselor/${invitationId}/request-docs`).set(auth);
    expect(docs.status).toBe(200);

    const approve = await request(app).post(`/api/contacts/counselor/${invitationId}/approve-onboard`).set(auth);
    expect(approve.status).toBe(200);
    expect(approve.body.setupUrl).toContain('/setup-profile?token=');

    const del = await request(app).delete(`/api/contacts/counselor/${invitationId}`).set(auth);
    expect(del.status).toBe(200);
    expect(await rowsFor(invEmail)).toHaveLength(0);
    expect(await prisma.counselorInvitation.count({ where: { email: invEmail } })).toBe(0);
  });

  it('flags a student email, refuses to invite it, and still lets the admin remove it', async () => {
    await prisma.user.create({ data: { email: studentEmail, firstName: 'Stu', lastName: 'Dent', role: 'STUDENT' } });
    const app1 = await apply(studentEmail, 'Stu Dent');

    const rows = await rowsFor(studentEmail);
    expect(rows).toHaveLength(1);
    expect(rows[0].conflictRole).toBe('STUDENT');

    const approve = await request(app).post(`/api/contacts/counselor/${app1.id}/approve-onboard`).set(auth);
    expect(approve.status).toBe(409);
    expect(approve.body.error).toContain('student login');

    const invite = await request(app)
      .post('/api/v1/admin/counselors/invite')
      .set(auth)
      .send({ email: studentEmail, firstName: 'Stu', lastName: 'Dent' });
    expect(invite.status).toBe(409);

    const del = await request(app).delete(`/api/contacts/counselor/${app1.id}`).set(auth);
    expect(del.status).toBe(200);
    expect(await rowsFor(studentEmail)).toHaveLength(0);
    // The student's own account is never touched.
    expect(await prisma.user.count({ where: { email: studentEmail, role: 'STUDENT' } })).toBe(1);
  });
});
