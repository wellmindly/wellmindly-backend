import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import request from 'supertest';

const sentMail = vi.hoisted(() => [] as { to: string; html: string }[]);
vi.mock('../utils/mailer', async (orig) => ({
  ...(await orig<typeof import('../utils/mailer')>()),
  sendEmail: vi.fn(async (m: { to: string; html: string }) => {
    sentMail.push(m);
    return true;
  }),
}));

import app from '../app';
import prisma from '../lib/prisma';
import { signToken } from '../lib/jwt';
import { isCrisisText } from '../lib/crisisDetection';
import {
  classifyFcmError,
  createFcmClient,
  loadFcmConfig,
  setFcmClientForTests,
  type FcmClient,
  type FcmMessage,
  type FcmSendResult,
} from '../services/fcm';
import { sendPush, inQuietHours, PUSH_TEMPLATES, MAX_PUSHES_PER_DAY, type PushKind } from '../services/pushSender';

// Real database (needs the 20261212100000_push_sender migration). FCM is always a fake here:
// global fetch is replaced so any attempt to reach Google fails the test.
const tag = `push${Date.now()}${Math.floor(Math.random() * 1e6)}`;
const ids: Record<string, string> = {};
const tok = (n: string) => `${tag}:APA91b-${n}-${'y'.repeat(40)}`;

const realFetch = globalThis.fetch;
const netCalls: string[] = [];
beforeAll(() => {
  globalThis.fetch = (async (url: any) => {
    netCalls.push(String(url));
    throw new Error('network is not allowed in tests');
  }) as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

/** A fake FCM client: per-token outcome, records every message. */
function fakeClient(outcome: (m: FcmMessage) => FcmSendResult = () => ({ ok: true, prune: false })) {
  const sent: FcmMessage[] = [];
  const client: FcmClient = {
    projectId: 'test-project',
    send: async (m) => {
      sent.push(m);
      return outcome(m);
    },
  };
  return { client, sent };
}

const mkUser = async (k: string, tz = 'UTC') => {
  const u = await prisma.user.create({ data: { email: `${tag}-${k}@example.test`, firstName: 'QA', lastName: k, role: 'STUDENT', timezone: tz } });
  ids[k] = u.id;
  return u;
};
const addDevice = (userId: string, n: string) => prisma.deviceToken.create({ data: { userId, token: tok(n), platform: 'android' } });

// 12:00 UTC: outside default quiet hours (22:00-08:00) in UTC.
const NOON = new Date('2026-12-14T12:00:00Z');

afterEach(() => setFcmClientForTests(undefined));
afterAll(async () => {
  await prisma.user.deleteMany({ where: { email: { startsWith: tag } } });
  expect(netCalls).toEqual([]);
});

describe('templates', () => {
  it('no template contains crisis wording, scores or counselor names, and none is a crisis kind', () => {
    for (const [kind, t] of Object.entries(PUSH_TEMPLATES)) {
      expect(isCrisisText(`${t.title} ${t.body}`)).toBe(false);
      expect(kind).not.toMatch(/crisis|risk|safety|alert/i);
      expect(`${t.title} ${t.body}`).not.toMatch(/\d+\s*\/\s*\d+|score|mood|crisis|helpline|dr\.|journey|wellness|mental health|resilience|transform|empower|coach/i);
    }
  });

  it('lock-screen text never reveals counseling, therapy, mental health, crisis, mood or scores', () => {
    for (const t of Object.values(PUSH_TEMPLATES)) {
      for (const text of [t.title, t.body]) {
        expect(text).not.toMatch(/counsel|therap|mental|crisis|mood|score/i);
      }
    }
  });

  it('refuses unknown kinds, including anything crisis-like', async () => {
    const u = await mkUser('kinds');
    for (const kind of ['crisis_followup', 'toString', '__proto__', 'custom']) {
      await expect(sendPush({ userId: u.id, kind: kind as PushKind, dedupeKey: `k:${kind}` })).rejects.toThrow('Unknown push kind');
    }
    expect(await prisma.notification.count({ where: { userId: u.id } })).toBe(0);
  });

  it('refuses a bad dedupeKey', async () => {
    await expect(sendPush({ userId: ids.kinds, kind: 'talk_reply', dedupeKey: '' })).rejects.toThrow();
    await expect(sendPush({ userId: ids.kinds, kind: 'talk_reply', dedupeKey: 'x'.repeat(201) })).rejects.toThrow();
  });
});

describe('quiet hours helper', () => {
  it('handles windows that wrap midnight and timezones', () => {
    expect(inQuietHours(new Date('2026-12-14T23:00:00Z'), 'UTC', '22:00', '08:00')).toBe(true);
    expect(inQuietHours(new Date('2026-12-14T07:59:00Z'), 'UTC', '22:00', '08:00')).toBe(true);
    expect(inQuietHours(new Date('2026-12-14T08:00:00Z'), 'UTC', '22:00', '08:00')).toBe(false);
    expect(inQuietHours(new Date('2026-12-14T12:00:00Z'), 'UTC', '13:00', '15:00')).toBe(false);
    expect(inQuietHours(new Date('2026-12-14T13:30:00Z'), 'UTC', '13:00', '15:00')).toBe(true);
    // 17:00 UTC is 22:30 in India.
    expect(inQuietHours(new Date('2026-12-14T17:00:00Z'), 'Asia/Kolkata', '22:00', '08:00')).toBe(true);
    expect(inQuietHours(new Date('2026-12-14T17:00:00Z'), 'UTC', '22:00', '08:00')).toBe(false);
  });
});

describe('sendPush', () => {
  it('not configured: a logged no-op that still records the in-app notification', async () => {
    setFcmClientForTests(null);
    const u = await mkUser('nocfg');
    await addDevice(u.id, 'nocfg');
    const r = await sendPush({ userId: u.id, kind: 'talk_reply', dedupeKey: 'talk:1', now: NOON });
    expect(r.status).toBe('NOT_CONFIGURED');
    const row = await prisma.notification.findUnique({ where: { id: r.notificationId! } });
    expect(row).toMatchObject({ type: 'talk_reply', pushStatus: 'NOT_CONFIGURED', pushedAt: null, dedupeKey: 'talk:1', title: PUSH_TEMPLATES.talk_reply.title });
  });

  it('sends to every device with neutral text, the route and the channel, and records SENT', async () => {
    const { client, sent } = fakeClient();
    setFcmClientForTests(client);
    const u = await mkUser('send');
    await addDevice(u.id, 's1');
    await addDevice(u.id, 's2');
    const r = await sendPush({ userId: u.id, kind: 'session_1h', dedupeKey: 'session_1h:abc', now: NOON });
    expect(r).toMatchObject({ status: 'SENT', delivered: 2, pruned: 0 });
    expect(sent.map((m) => m.token).sort()).toEqual([tok('s1'), tok('s2')].sort());
    expect(sent[0]).toMatchObject({
      title: PUSH_TEMPLATES.session_1h.title,
      body: PUSH_TEMPLATES.session_1h.body,
      channelId: 'sessionReminders',
      data: { kind: 'session_1h', route: '/dashboard?tab=sessionbooking', notificationId: r.notificationId },
    });
    const row = await prisma.notification.findUnique({ where: { id: r.notificationId! } });
    expect(row?.pushStatus).toBe('SENT');
    expect(row?.pushedAt?.toISOString()).toBe(NOON.toISOString());
  });

  it('deduplicates: the same dedupeKey sends once, even concurrently', async () => {
    const { client, sent } = fakeClient();
    setFcmClientForTests(client);
    const u = await mkUser('dedupe');
    await addDevice(u.id, 'd1');
    const results = await Promise.all([1, 2, 3].map(() => sendPush({ userId: u.id, kind: 'session_booked', dedupeKey: 'booked:1', now: NOON })));
    expect(results.filter((r) => r.status === 'SENT')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'DUPLICATE')).toHaveLength(2);
    expect(sent).toHaveLength(1);
    const again = await sendPush({ userId: u.id, kind: 'session_booked', dedupeKey: 'booked:1', now: NOON });
    expect(again.status).toBe('DUPLICATE');
    expect(await prisma.notification.count({ where: { userId: u.id } })).toBe(1);
  });

  it('respects the group switch', async () => {
    const { client, sent } = fakeClient();
    setFcmClientForTests(client);
    const u = await mkUser('pref');
    await addDevice(u.id, 'p1');
    await prisma.notificationPreference.create({ data: { userId: u.id, talkReplies: false } });
    expect((await sendPush({ userId: u.id, kind: 'talk_reply', dedupeKey: 't:1', now: NOON })).status).toBe('SKIPPED_PREFERENCE');
    // Wave 2 groups are off by default.
    expect((await sendPush({ userId: u.id, kind: 'daily_checkin', dedupeKey: 'dc:1', now: NOON })).status).toBe('SKIPPED_PREFERENCE');
    expect((await sendPush({ userId: u.id, kind: 'quiz_nudge', dedupeKey: 'qn:1', now: NOON })).status).toBe('SKIPPED_PREFERENCE');
    // Session reminders are still on.
    expect((await sendPush({ userId: u.id, kind: 'session_10m', dedupeKey: 's:1', now: NOON })).status).toBe('SENT');
    expect(sent).toHaveLength(1);
    const rows = await prisma.notification.findMany({ where: { userId: u.id } });
    expect(rows).toHaveLength(4); // all recorded in-app
  });

  it("checks quiet hours in the user's timezone; session reminders are exempt", async () => {
    const { client, sent } = fakeClient();
    setFcmClientForTests(client);
    const u = await mkUser('quiet', 'Asia/Kolkata');
    await addDevice(u.id, 'q1');
    const lateIndia = new Date('2026-12-14T17:30:00Z'); // 23:00 IST
    expect((await sendPush({ userId: u.id, kind: 'talk_reply', dedupeKey: 'q:t', now: lateIndia })).status).toBe('SKIPPED_QUIET_HOURS');
    expect((await sendPush({ userId: u.id, kind: 'session_feedback', dedupeKey: 'q:f', now: lateIndia })).status).toBe('SKIPPED_QUIET_HOURS');
    expect((await sendPush({ userId: u.id, kind: 'session_10m', dedupeKey: 'q:s', now: lateIndia })).status).toBe('SENT');
    expect(sent).toHaveLength(1);
    // The preference timezone wins over the account timezone.
    await prisma.notificationPreference.create({ data: { userId: u.id, timezone: 'UTC' } });
    expect((await sendPush({ userId: u.id, kind: 'talk_reply', dedupeKey: 'q:t2', now: lateIndia })).status).toBe('SENT');
  });

  it(`caps at ${MAX_PUSHES_PER_DAY} per local day; session reminders take slots first and are never capped`, async () => {
    const { client, sent } = fakeClient();
    setFcmClientForTests(client);
    const u = await mkUser('cap');
    await addDevice(u.id, 'c1');
    const at = (h: number) => new Date(`2026-12-14T${String(h).padStart(2, '0')}:00:00Z`);
    expect((await sendPush({ userId: u.id, kind: 'session_1h', dedupeKey: 'cap:s1', now: at(9) })).status).toBe('SENT');
    expect((await sendPush({ userId: u.id, kind: 'talk_reply', dedupeKey: 'cap:t1', now: at(10) })).status).toBe('SENT');
    expect((await sendPush({ userId: u.id, kind: 'talk_reply', dedupeKey: 'cap:t2', now: at(11) })).status).toBe('SKIPPED_DAILY_CAP');
    expect((await sendPush({ userId: u.id, kind: 'session_10m', dedupeKey: 'cap:s2', now: at(12) })).status).toBe('SENT');
    expect(sent).toHaveLength(3);
    // Next local day: slots are free again.
    expect((await sendPush({ userId: u.id, kind: 'talk_reply', dedupeKey: 'cap:t3', now: new Date('2026-12-15T10:00:00Z') })).status).toBe('SENT');
  });

  it('the cap holds under concurrent sends', async () => {
    const { client } = fakeClient();
    setFcmClientForTests(client);
    const u = await mkUser('capRace');
    await addDevice(u.id, 'cr1');
    const results = await Promise.all([1, 2, 3, 4, 5].map((i) => sendPush({ userId: u.id, kind: 'talk_reply', dedupeKey: `cr:${i}`, now: NOON })));
    expect(results.filter((r) => r.status === 'SENT')).toHaveLength(MAX_PUSHES_PER_DAY);
    expect(results.filter((r) => r.status === 'SKIPPED_DAILY_CAP')).toHaveLength(5 - MAX_PUSHES_PER_DAY);
  });

  it('failed deliveries do not use up a cap slot', async () => {
    const { client } = fakeClient(() => ({ ok: false, prune: false, code: 'UNAVAILABLE' }));
    setFcmClientForTests(client);
    const u = await mkUser('fail');
    await addDevice(u.id, 'f1');
    for (let i = 0; i < 3; i++) {
      const r = await sendPush({ userId: u.id, kind: 'talk_reply', dedupeKey: `f:${i}`, now: NOON });
      expect(r.status).toBe('FAILED');
    }
    expect(await prisma.notification.count({ where: { userId: u.id, pushedAt: { not: null } } })).toBe(0);
    expect(await prisma.deviceToken.count({ where: { userId: u.id } })).toBe(1); // not pruned
  });

  it('records NO_DEVICE when the user has no tokens', async () => {
    setFcmClientForTests(fakeClient().client);
    const u = await mkUser('nodev');
    expect((await sendPush({ userId: u.id, kind: 'talk_reply', dedupeKey: 'nd', now: NOON })).status).toBe('NO_DEVICE');
  });

  it('prunes tokens FCM reports as unregistered or invalid, keeps the rest', async () => {
    const { client } = fakeClient((m) => {
      if (m.token === tok('dead')) return { ok: false, prune: true, code: 'UNREGISTERED' };
      if (m.token === tok('bad')) return { ok: false, prune: true, code: 'INVALID_ARGUMENT' };
      if (m.token === tok('flaky')) return { ok: false, prune: false, code: 'UNAVAILABLE' };
      return { ok: true, prune: false };
    });
    setFcmClientForTests(client);
    const u = await mkUser('prune');
    for (const n of ['dead', 'bad', 'flaky', 'good']) await addDevice(u.id, n);
    const r = await sendPush({ userId: u.id, kind: 'session_booked', dedupeKey: 'pr', now: NOON });
    expect(r).toMatchObject({ status: 'SENT', delivered: 1, pruned: 2 });
    const left = (await prisma.deviceToken.findMany({ where: { userId: u.id } })).map((d) => d.token).sort();
    expect(left).toEqual([tok('flaky'), tok('good')].sort());
  });

  it('does nothing for a missing user', async () => {
    setFcmClientForTests(fakeClient().client);
    expect((await sendPush({ userId: `${tag}-nobody`, kind: 'talk_reply', dedupeKey: 'x', now: NOON })).status).toBe('NO_USER');
  });

  it('never logs a token', async () => {
    const logs: string[] = [];
    const spies = (['log', 'info', 'warn', 'error'] as const).map((k) =>
      vi.spyOn(console, k).mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(' ')); })
    );
    try {
      setFcmClientForTests(fakeClient((m) => ({ ok: false, prune: true, code: 'UNREGISTERED' })).client);
      const u = await mkUser('logs');
      await addDevice(u.id, 'secret-token');
      await sendPush({ userId: u.id, kind: 'talk_reply', dedupeKey: 'lg', now: NOON });
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
    expect(logs.join('\n')).not.toContain(tag);
    expect(logs.length).toBeGreaterThan(0);
  });
});

describe('FCM HTTP v1 client (fetch is faked, never Google)', () => {
  const config = { projectId: 'demo-project', serviceAccount: { client_email: 'svc@example.test', private_key: 'not-a-key' } };
  const message: FcmMessage = { token: 'tok-123', title: 'T', body: 'B', data: { kind: 'talk_reply', route: '/x' }, channelId: 'talkReplies' };
  const respond = (status: number, body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status }));

  it('posts the v1 payload with the bearer token', async () => {
    const fetchMock = respond(200, { name: 'projects/demo-project/messages/1' });
    const c = createFcmClient(config, { fetch: fetchMock as unknown as typeof fetch, getAccessToken: async () => 'ACCESS' });
    expect(await c.send(message)).toEqual({ ok: true, prune: false });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://fcm.googleapis.com/v1/projects/demo-project/messages:send');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer ACCESS');
    expect(JSON.parse(init.body as string)).toEqual({
      message: {
        token: 'tok-123',
        notification: { title: 'T', body: 'B' },
        data: { kind: 'talk_reply', route: '/x' },
        android: { priority: 'HIGH', notification: { channel_id: 'talkReplies', visibility: 'PRIVATE' } },
        apns: { headers: { 'apns-priority': '10' }, payload: { aps: { sound: 'default' } } },
      },
    });
  });

  it('classifies errors: prune only for dead tokens', async () => {
    const unreg = { error: { status: 'NOT_FOUND', message: 'Requested entity was not found.', details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: 'UNREGISTERED' }] } };
    const badToken = { error: { status: 'INVALID_ARGUMENT', message: 'The registration token is not a valid FCM registration token', details: [{ errorCode: 'INVALID_ARGUMENT' }] } };
    const badPayload = { error: { status: 'INVALID_ARGUMENT', message: 'Invalid value at message.data', details: [{ errorCode: 'INVALID_ARGUMENT' }] } };
    expect(classifyFcmError(404, unreg)).toEqual({ ok: false, prune: true, code: 'UNREGISTERED' });
    expect(classifyFcmError(400, badToken)).toEqual({ ok: false, prune: true, code: 'INVALID_ARGUMENT' });
    expect(classifyFcmError(400, badPayload)).toEqual({ ok: false, prune: false, code: 'INVALID_ARGUMENT' });
    const badTokenField = {
      error: {
        status: 'INVALID_ARGUMENT',
        message: 'Request contains an invalid argument.',
        details: [
          { '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: 'INVALID_ARGUMENT' },
          { '@type': 'type.googleapis.com/google.rpc.BadRequest', fieldViolations: [{ field: 'message.token', description: 'Invalid registration token' }] },
        ],
      },
    };
    expect(classifyFcmError(400, badTokenField)).toEqual({ ok: false, prune: true, code: 'INVALID_ARGUMENT' });
    const badDataField = { error: { ...badTokenField.error, details: [badTokenField.error.details[0], { '@type': 'type.googleapis.com/google.rpc.BadRequest', fieldViolations: [{ field: 'message.data[0].value' }] }] } };
    expect(classifyFcmError(400, badDataField)).toEqual({ ok: false, prune: false, code: 'INVALID_ARGUMENT' });
    expect(classifyFcmError(503, { error: { status: 'UNAVAILABLE', details: [{ errorCode: 'UNAVAILABLE' }] } })).toMatchObject({ prune: false, code: 'UNAVAILABLE' });
    expect(classifyFcmError(500, null)).toEqual({ ok: false, prune: false, code: 'HTTP_500' });

    const c = createFcmClient(config, { fetch: respond(404, unreg) as unknown as typeof fetch, getAccessToken: async () => 'A' });
    expect(await c.send(message)).toMatchObject({ prune: true, code: 'UNREGISTERED' });
  });

  it('network errors and auth failures never prune', async () => {
    const down = createFcmClient(config, { fetch: (async () => { throw new TypeError('fetch failed'); }) as typeof fetch, getAccessToken: async () => 'A' });
    expect(await down.send(message)).toEqual({ ok: false, prune: false, code: 'NETWORK' });
    const noAuth = createFcmClient(config, { fetch: respond(200, {}) as unknown as typeof fetch, getAccessToken: async () => { throw new Error('x'); } });
    expect(await noAuth.send(message)).toEqual({ ok: false, prune: false, code: 'AUTH_FAILED' });
  });

  it('config: optional, validated, and never echoes values', () => {
    expect(loadFcmConfig({}).config).toBeNull();
    const bad = loadFcmConfig({ FCM_SERVICE_ACCOUNT_JSON: '{not json SECRETVALUE' });
    expect(bad.config).toBeNull();
    expect(bad.reason).not.toContain('SECRETVALUE');
    expect(loadFcmConfig({ FCM_SERVICE_ACCOUNT_JSON: JSON.stringify({ client_email: 'a@b' }) }).config).toBeNull();
    const sa = JSON.stringify({ client_email: 'a@example.test', private_key: 'k', project_id: 'from-key' });
    expect(loadFcmConfig({ FCM_SERVICE_ACCOUNT_JSON: sa }).config?.projectId).toBe('from-key');
    expect(loadFcmConfig({ FCM_SERVICE_ACCOUNT_JSON: sa, FCM_PROJECT_ID: 'wellmindly-demo' }).config?.projectId).toBe('wellmindly-demo');
    expect(loadFcmConfig({ FCM_SERVICE_ACCOUNT_JSON: sa, FCM_PROJECT_ID: 'Bad Id!' }).config).toBeNull();
  });
});

describe('review follow-ups from #82', () => {
  it('a password reset removes every device token of that user', async () => {
    const u = await mkUser('reset');
    await addDevice(u.id, 'r1');
    await addDevice(u.id, 'r2');
    const other = await mkUser('resetOther');
    await addDevice(other.id, 'ro1');
    sentMail.length = 0;
    expect((await request(app).post('/api/auth/forgot-password').send({ email: u.email })).status).toBe(200);
    const code = sentMail.find((m) => m.to === u.email)?.html.match(/\b(\d{6})\b/)?.[1];
    expect(code).toBeTruthy();
    const res = await request(app).post('/api/auth/reset-password').send({ email: u.email, otp: code, newPassword: 'a-new-password-1' });
    expect(res.status).toBe(200);
    expect(await prisma.deviceToken.count({ where: { userId: u.id } })).toBe(0);
    expect(await prisma.deviceToken.count({ where: { userId: other.id } })).toBe(1);
  });

  it('the database refuses equal quiet hours (race backstop) and the API answers 400', async () => {
    const u = await mkUser('qh');
    await expect(
      prisma.notificationPreference.create({ data: { userId: u.id, quietHoursStart: '07:00', quietHoursEnd: '07:00' } })
    ).rejects.toBeTruthy();
    const auth = { Authorization: `Bearer ${signToken({ sub: u.id, email: u.email, role: 'STUDENT', universityId: null } as any)}` };
    // Two concurrent PATCHes that are each valid alone but together would make start == end.
    await request(app).patch('/api/notifications/preferences').set(auth).send({ quietHoursStart: '21:00', quietHoursEnd: '07:00' });
    const [a, b] = await Promise.all([
      request(app).patch('/api/notifications/preferences').set(auth).send({ quietHoursStart: '08:00' }),
      request(app).patch('/api/notifications/preferences').set(auth).send({ quietHoursEnd: '08:00' }),
    ]);
    expect([a.status, b.status].every((s) => s === 200 || s === 400)).toBe(true);
    const row = await prisma.notificationPreference.findUnique({ where: { userId: u.id } });
    expect(row!.quietHoursStart).not.toBe(row!.quietHoursEnd);
  });

  it('a CHECK violation after a stale read is answered 400, not 500', async () => {
    const u = await mkUser('qh2');
    await prisma.notificationPreference.create({ data: { userId: u.id, quietHoursStart: '21:00', quietHoursEnd: '07:00' } });
    const auth = { Authorization: `Bearer ${signToken({ sub: u.id, email: u.email, role: 'STUDENT', universityId: null } as any)}` };
    // Simulate the race: the route's read sees no row (defaults 22:00-08:00), so its own check passes.
    const spy = vi.spyOn(prisma.notificationPreference, 'findUnique').mockResolvedValueOnce(null);
    try {
      const res = await request(app).patch('/api/notifications/preferences').set(auth).send({ quietHoursEnd: '21:00' });
      expect(res.status).toBe(400);
      expect(res.body.details[0].field).toBe('quietHoursEnd');
    } finally {
      spy.mockRestore();
    }
    const row = await prisma.notificationPreference.findUnique({ where: { userId: u.id } });
    expect(row).toMatchObject({ quietHoursStart: '21:00', quietHoursEnd: '07:00' });
  });
});
