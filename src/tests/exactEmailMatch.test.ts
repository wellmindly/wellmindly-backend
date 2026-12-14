import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import request from 'supertest';
import app from '../app';
import { signToken } from '../lib/jwt';
import prisma from '../lib/prisma';
import { closeInvitationFor } from '../services/counselorPipeline';
import { isStudentEligible } from '../services/accessControl';

// Real DB. Each case pairs an address containing `_` or `%` with a near miss that
// an unescaped ILIKE (Prisma's `equals` + `mode: 'insensitive'`) would have matched.
// Every one of these failed before src/lib/emailMatch.ts.
describe('exact email / domain / nickname matching: _ and % are not wildcards', () => {
  const s = Date.now();
  const at = (local: string) => `${local}.${s}@exact.test`;
  const adminEmail = at('qa-admin');
  const auth: Record<string, string> = {};
  const created: string[] = [];
  const invEmails: string[] = [];
  const appEmails: string[] = [];
  const domains: string[] = [];

  const user = async (email: string, role: 'STUDENT' | 'COUNSELOR', extra: Record<string, unknown> = {}) => {
    created.push(email);
    return prisma.user.create({ data: { email, firstName: 'QA', lastName: 'Exact', role, ...extra } });
  };
  const invite = (email: string, token: string) => {
    invEmails.push(email);
    return prisma.counselorInvitation.create({
      data: { email, firstName: 'QA', lastName: 'Exact', token, expiresAt: new Date(Date.now() + 86_400_000) },
    });
  };
  const apply = (email: string) => {
    appEmails.push(email);
    return prisma.counselorOnboarding.create({ data: { name: 'QA Exact', email, credentials: 'M.A.', experience: 'x', message: 'y' } });
  };

  beforeAll(async () => {
    const admin = await prisma.user.create({ data: { email: adminEmail, firstName: 'QA', lastName: 'Admin', role: 'ADMIN' } });
    auth.Authorization = `Bearer ${signToken({ sub: admin.id, email: adminEmail, role: 'ADMIN', universityId: null })}`;
  });

  afterAll(async () => {
    const all = [...created, ...invEmails, ...appEmails];
    await prisma.counselorOnboarding.deleteMany({ where: { email: { in: all } } });
    await prisma.counselorInvitation.deleteMany({ where: { email: { in: all } } });
    await prisma.user.deleteMany({ where: { email: { in: created } } });
    await prisma.university.deleteMany({ where: { domain: { in: domains } } });
    await prisma.auditLog.deleteMany({ where: { actor: { email: adminEmail } } });
    await prisma.user.deleteMany({ where: { email: adminEmail } });
  });

  it('removeFromPipeline deletes only the exact address', async () => {
    const target = await apply(at('rm_a'));
    await invite(at('rm_a'), `t-${s}-rm`);
    // Near misses: `_` matches any one character, `%` any run.
    await apply(at('rmxa'));
    await invite(at('rmya'), `t-${s}-rm-near1`);
    await apply(at('rm%b'));
    await apply(at('rmzzzb'));

    const res = await request(app).delete(`/api/contacts/counselor/${target.id}`).set(auth);
    expect(res.status).toBe(200);
    expect(res.body.removed).toEqual({ applications: 1, invitations: 1 });
    expect(await prisma.counselorOnboarding.count({ where: { email: { in: [at('rmxa'), at('rmzzzb'), at('rm%b')] } } })).toBe(3);
    expect(await prisma.counselorInvitation.count({ where: { email: at('rmya') } })).toBe(1);

    const pct = await prisma.counselorOnboarding.findFirst({ where: { email: at('rm%b') } });
    const res2 = await request(app).delete(`/api/contacts/counselor/${pct!.id}`).set(auth);
    expect(res2.body.removed).toEqual({ applications: 1, invitations: 0 });
    expect(await prisma.counselorOnboarding.count({ where: { email: at('rmzzzb') } })).toBe(1);
  });

  it('closeInvitationFor closes only the exact address', async () => {
    await invite(at('cl_a'), `t-${s}-cl`);
    await invite(at('clxa'), `t-${s}-cl-near`);
    await closeInvitationFor(at('CL_A'));
    expect((await prisma.counselorInvitation.findUnique({ where: { email: at('cl_a') } }))?.used).toBe(true);
    expect((await prisma.counselorInvitation.findUnique({ where: { email: at('clxa') } }))?.used).toBe(false);
  });

  it('setup-profile is not blocked by a near-miss activated counselor', async () => {
    const other = await user(at('su%x'.replace('%', 'zz')), 'COUNSELOR');
    await prisma.counselorProfile.create({ data: { userId: other.id, credentials: 'M.A.', specializations: [], status: 'ACTIVE' } });
    await invite(at('su%x'), `t-${s}-su`);
    const res = await request(app)
      .post('/api/v1/counselors/setup-profile')
      .send({ token: `t-${s}-su`, password: 'ExactPass123!', credentials: 'M.A.', expertise: ['anxiety'] });
    expect(res.status).toBe(201);
    created.push(at('su%x'));
  });

  it('admin invite is not refused because of a near-miss account', async () => {
    await user(at('aixb'), 'STUDENT');
    const res = await request(app).post('/api/v1/admin/counselors/invite').set(auth).send({ email: at('ai_b'), firstName: 'QA', lastName: 'Exact' });
    expect(res.status).toBe(201);
    invEmails.push(at('ai_b'));
  });

  it('approve-onboard is not refused because of a near-miss account', async () => {
    await user(at('apxb'), 'STUDENT');
    const application = await apply(at('ap_b'));
    const res = await request(app).post(`/api/contacts/counselor/${application.id}/approve-onboard`).set(auth);
    expect(res.status).toBe(200);
    expect(res.body.setupUrl).toContain('/setup-profile?token=');
    invEmails.push(at('ap_b'));
  });

  it('a near-miss university domain does not make a student eligible', async () => {
    const real = `uabc${s}.edu`;
    domains.push(real);
    await prisma.university.create({ data: { name: `QA Exact University ${s}`, domain: real, verified: true } });
    expect((await isStudentEligible(`qa@ua_c${s}.edu`)).eligible).toBe(false);
    expect((await isStudentEligible(`qa@u%${s}.edu`)).eligible).toBe(false);
    expect((await isStudentEligible(`qa@UABC${s}.EDU`)).eligible).toBe(true);
  });

  it('a nickname with _ is not "taken" by a near-miss nickname', async () => {
    // Letters only: digits trip the nickname phone-number check.
    const nick = `qa${String(s).slice(-6).replace(/\d/g, (d) => 'abcdefghij'[Number(d)])}`;
    await user(at('nick-a'), 'STUDENT', { talkNickname: `${nick}xk` });
    const me = await user(at('nick-b'), 'STUDENT');
    const token = signToken({ sub: me.id, email: me.email, role: 'STUDENT', universityId: null });
    const res = await request(app)
      .post('/api/talk/profile')
      .set({ Authorization: `Bearer ${token}` })
      .send({ nickname: `${nick}_k`, acceptTerms: true });
    expect(res.body.error).not.toBe('This nickname is already taken by another peer');
    expect(res.status).toBe(200);

    // The exact nickname (any case) is still taken.
    const other = await user(at('nick-c'), 'STUDENT');
    const t2 = signToken({ sub: other.id, email: other.email, role: 'STUDENT', universityId: null });
    const dup = await request(app)
      .post('/api/talk/profile')
      .set({ Authorization: `Bearer ${t2}` })
      .send({ nickname: `${nick.toUpperCase()}_K`, acceptTerms: true });
    expect(dup.status).toBe(400);
    expect(dup.body.error).toBe('This nickname is already taken by another peer');
  });
});
