import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import app from '../app';
import prisma from '../lib/prisma';
import { signToken } from '../lib/jwt';
import bcrypt from 'bcrypt';
import {
  EXPERTISE_AREAS,
  MAX_EXPERTISE,
  expertiseFields,
  expertiseFromStored,
  expertiseKeysFromStored,
  parseExpertiseInput,
  parseLegacySpecializationsInput,
  resetExpertiseLogThrottleForTests,
} from '../lib/expertiseAreas';

const BANNED = /journey|wellness|mental health|resilience|transform|empower|coach/i;

describe('the fixed list', () => {
  it('has the 18 areas, in order, with stable keys and labels', () => {
    expect(EXPERTISE_AREAS.map((a) => [a.key, a.label])).toEqual([
      ['academic_stress', 'Academic stress'],
      ['exam_anxiety', 'Exam anxiety'],
      ['anxiety', 'Anxiety'],
      ['low_mood', 'Low mood & depression'],
      ['burnout', 'Burnout'],
      ['procrastination', 'Procrastination & focus'],
      ['sleep', 'Sleep'],
      ['self_esteem', 'Self-esteem & confidence'],
      ['relationships', 'Relationships'],
      ['family', 'Family issues'],
      ['loneliness', 'Loneliness & homesickness'],
      ['career', 'Career & direction'],
      ['grief', 'Grief & loss'],
      ['trauma', 'Trauma'],
      ['self_harm', 'Self-harm & suicidal thoughts'],
      ['lgbtq', 'LGBTQ+ affirmative'],
      ['gender_identity', 'Gender & identity'],
      ['mens_issues', "Men's issues"],
    ]);
    for (const a of EXPERTISE_AREAS) expect(a.label).not.toMatch(BANNED);
  });
});

describe('legacy free text (the live values before C-24)', () => {
  it.each([
    ['Academic Stress', ['academic_stress']],
    ['Academic Stress & Burnout Management', ['academic_stress', 'burnout']],
    ['Direction & Purpose Alignment', ['career']],
    ['Chronic Stress & Nervous System RegulationExam & Performance Anxiety Reduction', ['anxiety', 'exam_anxiety']],
    ['Procrastination & Anxiety Management', ['procrastination', 'anxiety']],
    ['Anxiety', ['anxiety']],
    ['Anxiety & Stress Management', ['anxiety']],
    ['Depression', ['low_mood']],
    ['Self-harm', ['self_harm']],
    ['Suicide', ['self_harm']],
    ['Gender-related', ['gender_identity']],
    ['Queer-affirmative', ['lgbtq']],
    ['Mens mental health', ['mens_issues']],
    ['Relationship Challenges', ['relationships']],
    ['Self-Esteem & Confidence Building', ['self_esteem']],
  ])('%j maps to %j', (text, keys) => {
    expect(expertiseKeysFromStored([text])).toEqual({ keys, dropped: 0 });
  });

  it('ignores case and extra whitespace', () => {
    expect(expertiseKeysFromStored(['  academic   STRESS  & burnout management '])).toEqual({ keys: ['academic_stress', 'burnout'], dropped: 0 });
    expect(expertiseKeysFromStored(['SELF-HARM', 'suicide'])).toEqual({ keys: ['self_harm'], dropped: 0 });
  });

  it('keeps the counselor order, deduplicates across entries, and hides none of a legacy row past 6', () => {
    const stored = [
      'Procrastination & Anxiety Management', // procrastination, anxiety
      'Anxiety & Stress Management', // anxiety again
      'Depression',
      'Self-harm',
      'Suicide', // self_harm again
      'Relationship Challenges',
      'Queer-affirmative',
      'Gender-related', // 7th distinct area: still shown (the limit of 6 is for writes)
    ];
    expect(expertiseKeysFromStored(stored).keys).toEqual(['procrastination', 'anxiety', 'low_mood', 'self_harm', 'relationships', 'lgbtq', 'gender_identity']);
  });

  it('keys already stored pass through; mixed rows work', () => {
    expect(expertiseKeysFromStored(['sleep', 'Depression', 'sleep'])).toEqual({ keys: ['sleep', 'low_mood'], dropped: 0 });
  });

  it('drops unknown text and non-strings, counting them', () => {
    expect(expertiseKeysFromStored(['Something new', 'Anxiety', 42, null])).toEqual({ keys: ['anxiety'], dropped: 3 });
    expect(expertiseKeysFromStored(undefined)).toEqual({ keys: [], dropped: 0 });
    expect(expertiseKeysFromStored('Anxiety')).toEqual({ keys: [], dropped: 0 });
  });

  it('logs only a count of dropped values, never the text, at most once a minute', () => {
    resetExpertiseLogThrottleForTests();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(expertiseFromStored(['Private note about a student', 'Anxiety'])).toEqual([{ key: 'anxiety', label: 'Anxiety' }]);
      expertiseFromStored(['Another private note']);
      expect(warn).toHaveBeenCalledTimes(1);
      const line = warn.mock.calls[0].join(' ');
      expect(line).toContain('1 stored value(s)');
      expect(line).not.toContain('Private note');
    } finally {
      warn.mockRestore();
    }
  });

  it('expertiseFields gives keys with labels, and labels in the old field', () => {
    expect(expertiseFields(['Mens mental health', 'Direction & Purpose Alignment'])).toEqual({
      expertise: [
        { key: 'mens_issues', label: "Men's issues" },
        { key: 'career', label: 'Career & direction' },
      ],
      specializations: ["Men's issues", 'Career & direction'],
    });
  });
});

describe('parseLegacySpecializationsInput (transition, older `specializations` field)', () => {
  it('accepts keys, labels in any case and legacy text, in order, deduplicated', () => {
    expect(parseLegacySpecializationsInput(['Low mood & depression', 'ANXIETY', 'sleep', 'Depression', 'Academic Stress & Burnout Management'])).toEqual({
      ok: true,
      value: ['low_mood', 'anxiety', 'sleep', 'academic_stress', 'burnout'],
    });
  });

  it('drops what does not map and caps at 6', () => {
    expect(parseLegacySpecializationsInput(['CBT', 'Anxiety', 3, null, 'Stress Management'])).toEqual({ ok: true, value: ['anxiety'] });
    const seven = EXPERTISE_AREAS.slice(0, 7).map((a) => a.label);
    expect(parseLegacySpecializationsInput(seven)).toEqual({ ok: true, value: EXPERTISE_AREAS.slice(0, 6).map((a) => a.key) });
  });

  it.each([[[]], [['CBT', 'Stress Management']], ['Anxiety'], [null], [{ 0: 'anxiety' }]])('refuses %j (nothing maps)', (input) => {
    expect(parseLegacySpecializationsInput(input).ok).toBe(false);
  });
});

describe('write validation', () => {
  it('accepts 1 to 6 known keys', () => {
    expect(parseExpertiseInput(['trauma'])).toEqual({ ok: true, value: ['trauma'] });
    const six = EXPERTISE_AREAS.slice(0, MAX_EXPERTISE).map((a) => a.key);
    expect(parseExpertiseInput(six)).toEqual({ ok: true, value: six });
  });
  it.each([[[]], [['nope']], [['Anxiety']], [['anxiety', 'anxiety']], [EXPERTISE_AREAS.slice(0, 7).map((a) => a.key)], ['anxiety'], [null]])(
    'rejects %j',
    (input) => {
      const r = parseExpertiseInput(input);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.message).not.toMatch(BANNED);
    }
  );
});

// Real database: the read shape on every endpoint that lists counselors.
describe('response shapes', () => {
  const tag = `exp${Date.now()}${Math.floor(Math.random() * 1e6)}`;
  const ids: string[] = [];
  let profileId = '';
  let adminAuth = '';
  let studentAuth = '';
  const LEGACY = ['Academic Stress & Burnout Management', 'Suicide', 'Self-harm', 'A private free-text entry', 'Depression'];
  const EXPECTED = [
    { key: 'academic_stress', label: 'Academic stress' },
    { key: 'burnout', label: 'Burnout' },
    { key: 'self_harm', label: 'Self-harm & suicidal thoughts' },
    { key: 'low_mood', label: 'Low mood & depression' },
  ];

  beforeAll(async () => {
    const counselor = await prisma.user.create({ data: { email: `${tag}-c@example.test`, firstName: 'QA', lastName: 'Expertise', role: 'COUNSELOR' } });
    const admin = await prisma.user.create({ data: { email: `${tag}-a@example.test`, firstName: 'QA', lastName: 'Admin', role: 'ADMIN' } });
    const student = await prisma.user.create({ data: { email: `${tag}-s@example.test`, firstName: 'QA', lastName: 'Student', role: 'STUDENT' } });
    ids.push(counselor.id, admin.id, student.id);
    // A row saved before C-24: free text, not rewritten.
    profileId = (await prisma.counselorProfile.create({ data: { userId: counselor.id, credentials: 'M.A.', specializations: LEGACY, status: 'ACTIVE' } })).id;
    adminAuth = `Bearer ${signToken({ sub: admin.id, email: admin.email, role: 'ADMIN', universityId: null })}`;
    studentAuth = `Bearer ${signToken({ sub: student.id, email: student.email, role: 'STUDENT', universityId: null })}`;
  });
  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { actorId: { in: ids } } });
    await prisma.counselorProfile.deleteMany({ where: { id: profileId } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
  });
  beforeEach(() => resetExpertiseLogThrottleForTests());

  const noFreeText = (body: unknown) => expect(JSON.stringify(body)).not.toContain('A private free-text entry');

  it('GET /api/v1/counselors/expertise-areas is public and lists every area', async () => {
    const res = await request(app).get('/api/v1/counselors/expertise-areas');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, data: EXPERTISE_AREAS.map(({ key, label }) => ({ key, label })), meta: { max: 6 } });
  });

  it('public /api/contacts/coaches', async () => {
    const res = await request(app).get('/api/contacts/coaches');
    const c = res.body.coaches.find((x: { id: string }) => x.id === profileId);
    expect(c.expertise).toEqual(EXPECTED);
    expect(c.specializations).toEqual(EXPECTED.map((e) => e.label));
    expect(c.specs).toEqual(EXPECTED.slice(0, 3).map((e) => e.label));
    noFreeText(res.body);
  });

  it('student booking lists: /students/counselors and /students/counselors/slots', async () => {
    const list = await request(app).get('/api/v1/students/counselors').set('Authorization', studentAuth);
    const c = list.body.data.find((x: { id: string }) => x.id === profileId);
    expect(c.expertise).toEqual(EXPECTED);
    expect(c.specializations).toEqual(EXPECTED.map((e) => e.label));
    noFreeText(list.body);

    const slots = await request(app).get('/api/v1/students/counselors/slots?date=2033-01-05').set('Authorization', studentAuth);
    const s = slots.body.data.find((x: { counselorId: string }) => x.counselorId === profileId);
    expect(s.expertise).toEqual(EXPECTED);
    expect(s.specializations).toEqual(EXPECTED.map((e) => e.label));
    noFreeText(slots.body);
  });

  it('admin counselor directory', async () => {
    const res = await request(app).get('/api/v1/admin/counselors?limit=100').set('Authorization', adminAuth);
    expect(res.status).toBe(200);
    const c = res.body.data.find((x: { id: string }) => x.id === profileId);
    expect(c.expertise).toEqual(EXPECTED);
    expect(c.specializations).toEqual(EXPECTED.map((e) => e.label));
  });

  it('counselor login returns the profile with expertise, never the raw stored text', async () => {
    const counselor = await prisma.user.findFirst({ where: { counselorProfile: { id: profileId } } });
    await prisma.user.update({ where: { id: counselor!.id }, data: { passwordHash: await bcrypt.hash('LoginPass123!', 4) } });
    const res = await request(app).post('/api/v1/counselors/login').send({ email: counselor!.email, password: 'LoginPass123!' });
    expect(res.status).toBe(200);
    expect(res.body.data.user.counselorProfile.expertise).toEqual(EXPECTED);
    expect(res.body.data.user.counselorProfile.specializations).toEqual(EXPECTED.map((e) => e.label));
    noFreeText(res.body);
  });

  it('the stored row is not rewritten by reads', async () => {
    const row = await prisma.counselorProfile.findUnique({ where: { id: profileId } });
    expect(row!.specializations).toEqual(LEGACY);
  });
});
