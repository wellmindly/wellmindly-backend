import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';

// Real database. Emails are queued (mocked) so their text can be read. Found in the pilot
// rehearsal: a student in India got "Confirmed: Counseling Session on Tue, 15 Dec 2026, 05:30 UTC"
// for an 11:00 IST session, and admin reschedule emails used toUTCString().
const queued = vi.hoisted(() => vi.fn());
vi.mock('../utils/emailQueue', () => ({ queueEmail: queued }));
// Registration needs a verified code; every code is accepted here.
vi.mock('../lib/otpStore', async (orig) => {
  const real = await orig<typeof import('../lib/otpStore')>();
  class AcceptingOtpStore extends real.OtpStore {
    async consume(): Promise<'OK'> {
      return 'OK';
    }
  }
  return { ...real, OtpStore: AcceptingOtpStore };
});

import prisma from '../lib/prisma';
import app from '../app';
import { signToken } from '../lib/jwt';
import { emailTimeZone, formatEmailTime, recipientTimeZones } from '../lib/emailTime';
import { adoptAccountTimeZone } from '../services/accountTimeZone';

const tag = `emailtz${Date.now()}${Math.floor(Math.random() * 1e6)}`;
const PASSWORD = 'QaPilot!2026';
const ids = { admin: '', student: '', counselorUser: '', counselor: '' };
const tok = { admin: '', student: '' };
const created: string[] = [];

// 05:30 UTC = 11:00 IST = 00:30 New York (EST).
const START = new Date(Date.UTC(2031, 0, 15, 5, 30));
const HOUR = 60 * 60 * 1000;

beforeAll(async () => {
  const bcrypt = require('bcrypt');
  const passwordHash = await bcrypt.hash(PASSWORD, 4);
  const admin = await prisma.user.create({ data: { email: `${tag}-admin@example.test`, firstName: 'QA', lastName: 'Admin', role: 'ADMIN' } });
  // The pilot case: account zone left at the "UTC" default, preference set by the device.
  const student = await prisma.user.create({
    data: { email: `${tag}-student@example.test`, firstName: 'QA', lastName: 'Student', role: 'STUDENT', passwordHash, timezone: 'UTC' },
  });
  await prisma.notificationPreference.create({ data: { userId: student.id, timezone: 'Asia/Kolkata' } });
  const counselorUser = await prisma.user.create({
    data: { email: `${tag}-counselor@example.test`, firstName: 'QA', lastName: 'Counselor', role: 'COUNSELOR', passwordHash, timezone: 'America/New_York' },
  });
  const counselor = await prisma.counselorProfile.create({
    data: { userId: counselorUser.id, specializations: ['anxiety'], credentials: 'MA (QA)', status: 'ACTIVE' },
  });
  ids.admin = admin.id;
  ids.student = student.id;
  ids.counselorUser = counselorUser.id;
  ids.counselor = counselor.id;
  created.push(admin.id, student.id, counselorUser.id);
  tok.admin = signToken({ sub: admin.id, email: admin.email, role: 'ADMIN', universityId: null } as any);
  tok.student = signToken({ sub: student.id, email: student.email, role: 'STUDENT', universityId: null } as any);
});

afterAll(async () => {
  await prisma.counselorSession.deleteMany({ where: { counselorId: ids.counselor } });
  await prisma.counselorProfile.deleteMany({ where: { id: ids.counselor } });
  await prisma.auditLog.deleteMany({ where: { actorId: { in: created } } });
  await prisma.user.deleteMany({ where: { id: { in: created } } });
});

beforeEach(() => queued.mockClear());

const mkSession = (start = START) =>
  prisma.counselorSession.create({
    data: {
      counselorId: ids.counselor,
      studentId: ids.student,
      startTime: start,
      endTime: new Date(start.getTime() + HOUR),
      status: 'CONFIRMED',
      meetingLink: `https://meet.jit.si/wellmindly-counseling-${tag}-${start.getTime()}`,
    },
  });
const emailTo = (suffix: string) => {
  const call = queued.mock.calls.find((c) => String(c[0].to).endsWith(suffix));
  expect(call, `an email to *${suffix}`).toBeDefined();
  return `${call![0].subject}\n${call![0].html}` as string;
};

describe('emailTimeZone', () => {
  it('prefers the notification preference, then a real account zone, then UTC', () => {
    expect(emailTimeZone('Asia/Kolkata', 'UTC')).toBe('Asia/Kolkata');
    expect(emailTimeZone('Asia/Kolkata', 'Europe/Berlin')).toBe('Asia/Kolkata');
    expect(emailTimeZone(null, 'Europe/Berlin')).toBe('Europe/Berlin');
    expect(emailTimeZone(null, 'UTC')).toBe('UTC');
    expect(emailTimeZone(undefined, 'Etc/UTC')).toBe('UTC');
    expect(emailTimeZone('Not/AZone', 'Asia/Dubai')).toBe('Asia/Dubai');
    expect(emailTimeZone(null, 'Not/AZone')).toBe('UTC');
    expect(emailTimeZone(null, null)).toBe('UTC');
  });

  it('labels a UTC alias as plain UTC', () => {
    const d = new Date(Date.UTC(2031, 0, 15, 5, 30));
    expect(formatEmailTime(d, 'Etc/UTC')).toBe(formatEmailTime(d, 'UTC'));
    expect(formatEmailTime(d, 'UTC')).toContain('UTC');
    expect(formatEmailTime(d, 'UTC')).not.toContain('(');
    expect(formatEmailTime(d, 'Asia/Kolkata')).toContain('11:00');
    expect(formatEmailTime(d, 'Asia/Kolkata')).toContain('(Asia/Kolkata)');
  });
});

describe('recipientTimeZones', () => {
  it('reads the preference from the database', async () => {
    const zoneOf = await recipientTimeZones([{ id: ids.student, timezone: 'UTC' }, { id: ids.counselorUser, timezone: 'America/New_York' }]);
    expect(zoneOf({ id: ids.student, timezone: 'UTC' })).toBe('Asia/Kolkata');
    expect(zoneOf({ id: ids.counselorUser, timezone: 'America/New_York' })).toBe('America/New_York');
  });

  it('falls back to the account zone when the preferences cannot be read', async () => {
    const broken = { notificationPreference: { findMany: vi.fn().mockRejectedValue(new Error('db down')) } } as any;
    const zoneOf = await recipientTimeZones([{ id: 'x', timezone: 'Europe/Berlin' }], broken);
    expect(zoneOf({ id: 'x', timezone: 'Europe/Berlin' })).toBe('Europe/Berlin');
    expect(zoneOf({ id: 'y', timezone: 'UTC' })).toBe('UTC');
  });
});

describe('session emails use each recipient zone', () => {
  it('student cancel: student in IST (from the preference), counselor in New York', async () => {
    const s = await mkSession();
    const res = await request(app).post(`/api/v1/students/sessions/${s.id}/cancel`).set('Authorization', `Bearer ${tok.student}`).send({});
    expect(res.status).toBe(200);
    const student = emailTo(`${tag}-student@example.test`);
    expect(student).toContain('11:00');
    expect(student).toContain('(Asia/Kolkata)');
    expect(student).not.toContain('05:30');
    const counselor = emailTo(`${tag}-counselor@example.test`);
    expect(counselor).toContain('00:30');
    expect(counselor).toContain('(America/New_York)');
  });

  it('admin cancel: no toUTCString, each side in its own zone', async () => {
    const s = await mkSession(new Date(START.getTime() + 24 * HOUR));
    const res = await request(app).put(`/api/v1/admin/sessions/${s.id}/cancel`).set('Authorization', `Bearer ${tok.admin}`).send({});
    expect(res.status).toBe(200);
    const student = emailTo(`${tag}-student@example.test`);
    expect(student).toContain('11:00');
    expect(student).toContain('(Asia/Kolkata)');
    expect(student).not.toMatch(/\d\d:\d\d:\d\d GMT/);
    const counselor = emailTo(`${tag}-counselor@example.test`);
    expect(counselor).toContain('00:30');
    expect(counselor).toContain('(America/New_York)');
  });

  it('admin reschedule: previous and new time in each recipient zone', async () => {
    const s = await mkSession(new Date(START.getTime() + 48 * HOUR));
    const newStart = new Date(START.getTime() + 49 * HOUR); // 06:30 UTC = 12:00 IST = 01:30 New York
    const res = await request(app)
      .put(`/api/v1/admin/sessions/${s.id}/reschedule`)
      .set('Authorization', `Bearer ${tok.admin}`)
      .send({ startTime: newStart.toISOString(), endTime: new Date(newStart.getTime() + HOUR).toISOString() });
    expect(res.status).toBe(200);
    const student = emailTo(`${tag}-student@example.test`);
    expect(student).toMatch(/Previous time:<\/strong> [^<]*11:00[^<]*\(Asia\/Kolkata\)/);
    expect(student).toMatch(/New time:<\/strong> [^<]*12:00[^<]*\(Asia\/Kolkata\)/);
    expect(student).not.toMatch(/\d\d:\d\d:\d\d GMT/);
    const counselor = emailTo(`${tag}-counselor@example.test`);
    expect(counselor).toMatch(/Previous time:<\/strong> [^<]*00:30[^<]*\(America\/New_York\)/);
    expect(counselor).toMatch(/New time:<\/strong> [^<]*01:30[^<]*\(America\/New_York\)/);
    // The response shape is unchanged: no time zone fields were added to it.
    expect(Object.keys(res.body.data.student).sort()).toEqual(['email', 'firstName', 'lastName']);
  });
});

describe('the account zone from the device (optional, only fills the UTC default)', () => {
  const login = (email: string, timezone?: unknown) =>
    request(app).post('/api/auth/login').send({ email, password: PASSWORD, ...(timezone !== undefined ? { timezone } : {}) });
  const zone = async (id: string) => (await prisma.user.findUnique({ where: { id }, select: { timezone: true } }))!.timezone;

  it('login ignores invalid values and UTC aliases, fills the default once, never overwrites', async () => {
    const email = `${tag}-student@example.test`;
    for (const bad of ['Not/AZone', '', 42, 'Etc/UTC', 'GMT', 'UTC']) {
      expect((await login(email, bad)).status).toBe(200);
      expect(await zone(ids.student)).toBe('UTC');
    }
    expect((await login(email)).status).toBe(200);
    expect(await zone(ids.student)).toBe('UTC');
    expect((await login(email, 'Asia/Kolkata')).status).toBe(200);
    expect(await zone(ids.student)).toBe('Asia/Kolkata');
    expect((await login(email, 'Europe/London')).status).toBe(200);
    expect(await zone(ids.student)).toBe('Asia/Kolkata');
  });

  it('login never changes a counselor zone (theirs is chosen, and UTC can be deliberate)', async () => {
    await prisma.user.update({ where: { id: ids.counselorUser }, data: { timezone: 'UTC' } });
    try {
      expect((await login(`${tag}-counselor@example.test`, 'Asia/Kolkata')).status).toBe(200);
      expect(await zone(ids.counselorUser)).toBe('UTC');
    } finally {
      await prisma.user.update({ where: { id: ids.counselorUser }, data: { timezone: 'America/New_York' } });
    }
  });

  it('GET /auth/me?timezone= fills the default for a student', async () => {
    const u = await prisma.user.create({ data: { email: `${tag}-me@example.test`, firstName: 'QA', lastName: 'Me', role: 'STUDENT' } });
    created.push(u.id);
    const t = signToken({ sub: u.id, email: u.email, role: 'STUDENT', universityId: null } as any);
    expect((await request(app).get('/api/auth/me?timezone=Not%2FAZone').set('Authorization', `Bearer ${t}`)).status).toBe(200);
    expect(await zone(u.id)).toBe('UTC');
    expect((await request(app).get('/api/auth/me?timezone=Asia%2FDubai').set('Authorization', `Bearer ${t}`)).status).toBe(200);
    expect(await zone(u.id)).toBe('Asia/Dubai');
    expect((await request(app).get('/api/auth/me?timezone=Asia%2FKolkata').set('Authorization', `Bearer ${t}`)).status).toBe(200);
    expect(await zone(u.id)).toBe('Asia/Dubai');
  });

  it('register stores a valid zone and ignores an invalid or UTC one', async () => {
    const reg = (suffix: string, timezone?: unknown) =>
      request(app).post('/api/auth/register').send({
        email: `${tag}-${suffix}@example.test`, password: PASSWORD, firstName: 'QA', lastName: 'Reg', otp: '123456',
        ...(timezone !== undefined ? { timezone } : {}),
      });
    const cases: [string, unknown, string][] = [['reg1', 'Asia/Kolkata', 'Asia/Kolkata'], ['reg2', 'Not/AZone', 'UTC'], ['reg3', 'Etc/UTC', 'UTC'], ['reg4', undefined, 'UTC']];
    for (const [suffix, sent, stored] of cases) {
      const res = await reg(suffix, sent);
      expect(res.status).toBe(201);
      created.push(res.body.user.id);
      expect(await zone(res.body.user.id)).toBe(stored);
    }
  });

  it('adoptAccountTimeZone never throws', async () => {
    expect(await adoptAccountTimeZone('no-such-user', 'UTC', 'Asia/Kolkata')).toBe(false);
  });

  it('adoptAccountTimeZone writes nothing without the value it read (never overwrites a real zone)', async () => {
    const u = await prisma.user.create({
      data: { email: `${tag}-guard@example.test`, firstName: 'QA', lastName: 'Guard', role: 'STUDENT', timezone: 'Europe/Berlin' },
    });
    created.push(u.id);
    // Before the fix, `timezone: undefined` dropped the filter and this replaced Europe/Berlin.
    expect(await adoptAccountTimeZone(u.id, undefined, 'Asia/Kolkata')).toBe(false);
    expect(await adoptAccountTimeZone(u.id, null, 'Asia/Kolkata')).toBe(false);
    expect(await zone(u.id)).toBe('Europe/Berlin');
    // A stale read does not overwrite either: the row no longer holds "UTC".
    expect(await adoptAccountTimeZone(u.id, 'UTC', 'Asia/Kolkata')).toBe(false);
    expect(await zone(u.id)).toBe('Europe/Berlin');
  });
});
