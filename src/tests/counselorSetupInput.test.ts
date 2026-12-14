import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import request from 'supertest';
import app from '../app';
import { signToken } from '../lib/jwt';
import prisma from '../lib/prisma';
import {
  parseCredentials,
  parseSpecializations,
  MAX_SPECIALIZATIONS,
  MAX_CREDENTIALS_LENGTH,
} from '../lib/counselorProfileInput';
import { EXPERTISE_AREAS } from '../lib/expertiseAreas';

describe('parseSpecializations (expertise keys, C-24)', () => {
  const keys = EXPERTISE_AREAS.map((a) => a.key);

  it('accepts 1 to 6 known keys and keeps their order', () => {
    expect(parseSpecializations(['sleep', 'anxiety'])).toEqual({ ok: true, value: ['sleep', 'anxiety'] });
    expect(parseSpecializations(keys.slice(0, MAX_SPECIALIZATIONS))).toEqual({ ok: true, value: keys.slice(0, 6) });
    expect(MAX_SPECIALIZATIONS).toBe(6);
  });

  it.each([
    ['missing', undefined],
    ['null', null],
    ['an empty list', []],
    ['a string', 'anxiety'],
    ['an object', { 0: 'anxiety' }],
    ['a non-string item', ['anxiety', 3]],
    ['free text', ['Exam stress']],
    ['a label instead of a key', ['Anxiety']],
    ['a key in the wrong case', ['ANXIETY']],
    ['a duplicate', ['anxiety', 'anxiety']],
    ['seven keys', keys.slice(0, 7)],
  ])('rejects %s', (_label, input) => {
    expect(parseSpecializations(input).ok).toBe(false);
  });
});

describe('parseCredentials', () => {
  it('trims', () => {
    expect(parseCredentials('  M.A. Psychology  ')).toEqual({ ok: true, value: 'M.A. Psychology' });
  });
  it.each([undefined, null, '', '   \t\n', 42, ['M.A.'], 'x'.repeat(MAX_CREDENTIALS_LENGTH + 1)])('rejects %j', (input) => {
    expect(parseCredentials(input).ok).toBe(false);
  });
});

// Real DB: invite -> verify-invite -> setup-profile, and the approve path for an
// existing counselor account.
describe('counselor setup: no invented profile data', () => {
  const stamp = Date.now();
  const appliedEmail = `setup.applied.${stamp}@example.test`;
  const directEmail = `setup.direct.${stamp}@example.test`;
  const blankEmail = `setup.blank.${stamp}@example.test`;
  const existingEmail = `setup.existing.${stamp}@example.test`;
  const adminEmail = `setup-admin.${stamp}@example.test`;
  const underscoreEmail = `qa_u.${stamp}@example.test`;
  const percentEmail = `qa%p.${stamp}@example.test`;
  const longEmail = `setup.long.${stamp}@example.test`;
  const legacyEmail = `setup.legacy.${stamp}@example.test`;
  const nearMisses = [`qaxu.${stamp}@example.test`, `qa%p.${stamp}@examplextest`, `qazzp.${stamp}@example.test`, `qa_p.${stamp}@example.test`];
  const emails = [appliedEmail, directEmail, blankEmail, existingEmail, underscoreEmail, percentEmail, longEmail, legacyEmail, ...nearMisses];
  const auth: Record<string, string> = {};
  const future = () => new Date(Date.now() + 86_400_000);

  beforeAll(async () => {
    const admin = await prisma.user.create({ data: { email: adminEmail, firstName: 'QA', lastName: 'Admin', role: 'ADMIN' } });
    auth.Authorization = `Bearer ${signToken({ sub: admin.id, email: adminEmail, role: 'ADMIN', universityId: null })}`;
  });

  afterAll(async () => {
    await prisma.counselorOnboarding.deleteMany({ where: { email: { in: emails, mode: 'insensitive' } } });
    await prisma.counselorInvitation.deleteMany({ where: { email: { in: emails } } });
    await prisma.user.deleteMany({ where: { email: { in: emails } } });
    await prisma.auditLog.deleteMany({ where: { actor: { email: adminEmail } } });
    await prisma.user.deleteMany({ where: { email: adminEmail } });
  });

  const invite = (email: string, token: string) =>
    prisma.counselorInvitation.create({ data: { email, firstName: 'QA', lastName: 'Setup', token, expiresAt: future() } });

  it('verify-invite returns the approved application credentials, trimmed, and nothing else new', async () => {
    await prisma.counselorOnboarding.create({
      data: { name: 'QA Setup', email: appliedEmail, credentials: 'Old entry', experience: 'x', message: 'y', createdAt: new Date(Date.now() - 60_000) },
    });
    await prisma.counselorOnboarding.create({
      data: { name: 'QA Setup', email: appliedEmail.toUpperCase(), credentials: '  M.Phil. Clinical Psychology  ', experience: 'x', message: 'y' },
    });
    const token = `t-${stamp}-applied`;
    await invite(appliedEmail, token);

    const res = await request(app).post('/api/v1/counselors/verify-invite').send({ token });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      email: appliedEmail,
      firstName: 'QA',
      lastName: 'Setup',
      credentials: 'M.Phil. Clinical Psychology',
    });
    expect(JSON.stringify(res.body)).not.toContain(token);
  });

  it('verify-invite returns credentials null for a direct invite', async () => {
    const token = `t-${stamp}-direct`;
    await invite(directEmail, token);
    const res = await request(app).post('/api/v1/counselors/verify-invite').send({ token });
    expect(res.status).toBe(200);
    expect(res.body.data.credentials).toBeNull();
    expect(Object.keys(res.body.data).sort()).toEqual(['credentials', 'email', 'firstName', 'lastName']);
  });

  it('verify-invite matches the application email exactly: _ and % are not wildcards', async () => {
    // Near misses an ILIKE pattern would have matched, newer than the real rows.
    for (const email of nearMisses) {
      await prisma.counselorOnboarding.create({
        data: { name: 'QA Other', email, credentials: `Other applicant ${email}`, experience: 'x', message: 'y' },
      });
    }
    // An invite with a wildcard character and no application of its own.
    await invite(underscoreEmail, `t-${stamp}-underscore`);
    const u = await request(app).post('/api/v1/counselors/verify-invite').send({ token: `t-${stamp}-underscore` });
    expect(u.status).toBe(200);
    expect(u.body.data.credentials).toBeNull();

    // With its own (older) application, that one is returned, not a near miss.
    await prisma.counselorOnboarding.create({
      data: { name: 'QA Percent', email: percentEmail.toUpperCase(), credentials: 'Own credentials', experience: 'x', message: 'y', createdAt: new Date(Date.now() - 3_600_000) },
    });
    await invite(percentEmail, `t-${stamp}-percent`);
    const p = await request(app).post('/api/v1/counselors/verify-invite').send({ token: `t-${stamp}-percent` });
    expect(p.status).toBe(200);
    expect(p.body.data.credentials).toBe('Own credentials');
  });

  it('a prefilled credential at the application limit (1000) is accepted by setup', async () => {
    const long = 'C'.repeat(1000);
    await prisma.counselorOnboarding.create({ data: { name: 'QA Long', email: longEmail, credentials: long, experience: 'x', message: 'y' } });
    await invite(longEmail, `t-${stamp}-long`);
    const verify = await request(app).post('/api/v1/counselors/verify-invite').send({ token: `t-${stamp}-long` });
    expect(verify.body.data.credentials).toBe(long);
    const setup = await request(app)
      .post('/api/v1/counselors/setup-profile')
      .send({ token: `t-${stamp}-long`, password: 'SetupPass123!', credentials: verify.body.data.credentials, expertise: ['anxiety'] });
    expect(setup.status).toBe(201);
  });

  it('setup-profile rejects whitespace-only credentials and bad expertise without using the invite', async () => {
    const token = `t-${stamp}-blank`;
    await invite(blankEmail, token);
    for (const body of [
      { credentials: '   ', expertise: ['anxiety'] },
      { credentials: 'M.A.' }, // expertise is required: at least one area
      { credentials: 'M.A.', expertise: [] },
      { credentials: 'M.A.', specializations: 'anxiety' },
      { credentials: 'M.A.', specializations: [] },
      { credentials: 'M.A.', specializations: ['CBT', 'Stress Management'] }, // nothing maps
      { credentials: 'M.A.', expertise: ['Anxiety'] }, // `expertise` takes keys only
      { credentials: 'M.A.', expertise: ['anxiety', 'anxiety'] },
      { credentials: 'M.A.', expertise: ['academic_stress', 'exam_anxiety', 'anxiety', 'low_mood', 'burnout', 'sleep', 'grief'] },
    ]) {
      const res = await request(app)
        .post('/api/v1/counselors/setup-profile')
        .send({ token, password: 'SetupPass123!', ...body });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_INPUT');
    }
    const inv = await prisma.counselorInvitation.findUnique({ where: { email: blankEmail } });
    expect(inv?.used).toBe(false);
    expect(await prisma.user.findUnique({ where: { email: blankEmail } })).toBeNull();
  });

  it('setup-profile stores the expertise keys in order, and trims credentials', async () => {
    const res = await request(app)
      .post('/api/v1/counselors/setup-profile')
      .send({ token: `t-${stamp}-direct`, password: 'SetupPass123!', credentials: '  M.A. Counseling  ', expertise: ['sleep', 'exam_anxiety'] });
    expect(res.status).toBe(201);
    const user = await prisma.user.findUnique({ where: { email: directEmail }, include: { counselorProfile: true } });
    expect(user?.counselorProfile?.specializations).toEqual(['sleep', 'exam_anxiety']);
    expect(user?.counselorProfile?.credentials).toBe('M.A. Counseling');

    // The student booking list shows keys with labels, and labels in the old field.
    const studentToken = signToken({ sub: 'qa-student', email: 'qa-student@example.test', role: 'STUDENT', universityId: null });
    const list = await request(app).get('/api/v1/students/counselors').set({ Authorization: `Bearer ${studentToken}` });
    expect(list.status).toBe(200);
    const mine = (list.body.data as { id: string; specializations: string[]; expertise: unknown }[]).find((r) => r.id === user?.counselorProfile?.id);
    expect(mine?.expertise).toEqual([{ key: 'sleep', label: 'Sleep' }, { key: 'exam_anxiety', label: 'Exam anxiety' }]);
    expect(mine?.specializations).toEqual(['Sleep', 'Exam anxiety']);
  });

  it('setup-profile also takes the keys under the older name `specializations`', async () => {
    const res = await request(app)
      .post('/api/v1/counselors/setup-profile')
      .send({ token: `t-${stamp}-applied`, password: 'SetupPass123!', credentials: 'M.Phil.', specializations: ['anxiety', 'sleep'] });
    expect(res.status).toBe(201);
    const user = await prisma.user.findUnique({ where: { email: appliedEmail }, include: { counselorProfile: true } });
    expect(user?.counselorProfile?.specializations).toEqual(['anxiety', 'sleep']);
  });

  it('setup-profile from the older portal: free text that maps is stored as keys (transition)', async () => {
    const token = `t-${stamp}-legacy`;
    await invite(legacyEmail, token);
    const res = await request(app)
      .post('/api/v1/counselors/setup-profile')
      .send({ token, password: 'SetupPass123!', credentials: 'M.A.', specializations: ['Depression', 'CBT', ' anxiety '] });
    expect(res.status).toBe(201);
    const user = await prisma.user.findUnique({ where: { email: legacyEmail }, include: { counselorProfile: true } });
    expect(user?.counselorProfile?.specializations).toEqual(['low_mood', 'anxiety']);
  });

  it('PUT /me/profile from the older portal: a bio-only save sending the labels back keeps the areas (transition)', async () => {
    const user = await prisma.user.findUnique({ where: { email: legacyEmail } });
    const counselorAuth = { Authorization: `Bearer ${signToken({ sub: user!.id, email: legacyEmail, role: 'COUNSELOR', universityId: null })}` };
    const me = await request(app).get('/api/v1/counselors/me/profile').set(counselorAuth);
    expect(me.body.data.specializations).toEqual(['Low mood & depression', 'Anxiety']);

    // The older portal sends every field back, specializations as the labels it was given.
    const save = await request(app)
      .put('/api/v1/counselors/me/profile')
      .set(counselorAuth)
      .send({ credentials: me.body.data.credentials, specializations: me.body.data.specializations, bio: 'New bio' });
    expect(save.status).toBe(200);
    expect(save.body.data.bio).toBe('New bio');
    expect(save.body.data.expertise).toEqual([{ key: 'low_mood', label: 'Low mood & depression' }, { key: 'anxiety', label: 'Anxiety' }]);
    const row = await prisma.counselorProfile.findUnique({ where: { userId: user!.id } });
    expect(row?.specializations).toEqual(['low_mood', 'anxiety']);

    // Text that maps to nothing is refused and changes nothing.
    const bad = await request(app).put('/api/v1/counselors/me/profile').set(counselorAuth).send({ specializations: ['CBT'], bio: 'Other' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('INVALID_INPUT');
    const after = await prisma.counselorProfile.findUnique({ where: { userId: user!.id } });
    expect(after?.bio).toBe('New bio');
    expect(after?.specializations).toEqual(['low_mood', 'anxiety']);
  });

  it('PUT /me/profile validates and trims the same way', async () => {
    const user = await prisma.user.findUnique({ where: { email: directEmail } });
    const counselorAuth = { Authorization: `Bearer ${signToken({ sub: user!.id, email: directEmail, role: 'COUNSELOR', universityId: null })}` };

    for (const body of [
      { credentials: '  ' },
      { expertise: [] },
      { expertise: ['anxiety', ''] },
      { specializations: 'anxiety' },
      { specializations: [] },
      { specializations: ['Stress Management'] },
      { expertise: ['Anxiety'] },
      { expertise: ['anxiety', 'anxiety'] },
      { expertise: ['academic_stress', 'exam_anxiety', 'anxiety', 'low_mood', 'burnout', 'sleep', 'grief'] },
    ]) {
      const bad = await request(app).put('/api/v1/counselors/me/profile').set(counselorAuth).send(body);
      expect(bad.status, JSON.stringify(body)).toBe(400);
    }

    const ok = await request(app)
      .put('/api/v1/counselors/me/profile')
      .set(counselorAuth)
      .send({ credentials: ' M.A. ', expertise: ['grief', 'anxiety'] });
    expect(ok.status).toBe(200);
    expect(ok.body.data.credentials).toBe('M.A.');
    expect(ok.body.data.expertise).toEqual([{ key: 'grief', label: 'Grief & loss' }, { key: 'anxiety', label: 'Anxiety' }]);
    expect(ok.body.data.specializations).toEqual(['Grief & loss', 'Anxiety']);

    // Leaving both out changes neither.
    const untouched = await request(app).put('/api/v1/counselors/me/profile').set(counselorAuth).send({ bio: 'Hello' });
    expect(untouched.status).toBe(200);
    expect(untouched.body.data.expertise.map((e: { key: string }) => e.key)).toEqual(['grief', 'anxiety']);
    expect(untouched.body.data.credentials).toBe('M.A.');

    // GET /me/profile has the same shape.
    const me = await request(app).get('/api/v1/counselors/me/profile').set(counselorAuth);
    expect(me.body.data.expertise).toEqual([{ key: 'grief', label: 'Grief & loss' }, { key: 'anxiety', label: 'Anxiety' }]);
    expect(me.body.data.specializations).toEqual(['Grief & loss', 'Anxiety']);
  });

  it('approving an application for an existing counselor account adds no invented specializations', async () => {
    const counselor = await prisma.user.create({ data: { email: existingEmail, firstName: 'QA', lastName: 'Existing', role: 'COUNSELOR' } });
    const application = await prisma.counselorOnboarding.create({
      data: {
        name: 'QA Existing',
        email: existingEmail,
        credentials: 'M.Sc.',
        phone: '+91 98765 43210',
        experience: 'Private note to the team about my experience',
        message: 'Private message to the team',
      },
    });
    const res = await request(app).post(`/api/contacts/counselor/${application.id}/approve-onboard`).set(auth);
    expect(res.status).toBe(200);
    const profile = await prisma.counselorProfile.findUnique({ where: { userId: counselor.id } });
    expect(profile?.specializations).toEqual([]);
    // Experience and message were written to the team: never the public bio.
    expect(profile?.bio).toBe('');
    expect(profile?.credentials).toBe('M.Sc.');

    // Nor anywhere students can read it.
    const studentToken = signToken({ sub: 'qa-student', email: 'qa-student@example.test', role: 'STUDENT', universityId: null });
    const list = await request(app).get('/api/v1/students/counselors').set({ Authorization: `Bearer ${studentToken}` });
    const pub = await request(app).get('/api/contacts/coaches');
    for (const body of [list.body, pub.body]) {
      expect(JSON.stringify(body)).not.toContain('Private note to the team');
      expect(JSON.stringify(body)).not.toContain('Private message to the team');
      expect(JSON.stringify(body)).not.toContain('98765');
    }
  });
});
