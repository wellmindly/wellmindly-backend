import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import request from 'supertest';

vi.mock('../utils/mailer', async (orig) => ({
  ...(await orig<typeof import('../utils/mailer')>()),
  sendEmail: vi.fn().mockResolvedValue(true),
}));

import app from '../app';
import prisma from '../lib/prisma';
import { signToken } from '../lib/jwt';
import { anonymiseCounselor } from '../routes/auth';
import { MAX_DEVICES_PER_USER, PREFERENCE_DEFAULTS } from '../routes/notifications';

// Real database (needs the 20261212000000_device_tokens_notification_prefs migration).
const tag = `ntf${Date.now()}${Math.floor(Math.random() * 1e6)}`;
const ids: Record<string, string> = {};
const tok: Record<string, string> = {};
const fcm = (n: string) => `${tag}:APA91b-${n}-${'x'.repeat(40)}`;

const mkUser = async (k: string, role: 'STUDENT' | 'COUNSELOR' | 'ADMIN' = 'STUDENT') => {
  const u = await prisma.user.create({
    data: { email: `${tag}-${k}@example.test`, firstName: 'QA', lastName: k, role },
  });
  ids[k] = u.id;
  tok[k] = signToken({ sub: u.id, email: u.email, role, universityId: null } as any);
  return u;
};

beforeAll(async () => {
  await mkUser('alice');
  await mkUser('bob');
  await mkUser('carol');
  await mkUser('dora');
  await mkUser('erin');
  for (const role of ['COUNSELOR', 'UNIVERSITY']) {
    tok[role] = signToken({ sub: `${tag}-${role}`, email: `${tag}-${role}@example.test`, role, universityId: null } as any);
  }
});

afterAll(async () => {
  await prisma.deviceToken.deleteMany({ where: { token: { startsWith: tag } } });
  await prisma.user.deleteMany({ where: { email: { startsWith: tag } } });
});

const as = (who: string) => ({ Authorization: `Bearer ${tok[who]}` });
const register = (who: string, body: object) => request(app).put('/api/notifications/devices').set(as(who)).send(body);

describe('auth', () => {
  const calls = [
    () => request(app).put('/api/notifications/devices').send({ token: fcm('auth'), platform: 'android' }),
    () => request(app).post('/api/notifications/devices/remove').send({ token: fcm('auth') }),
    () => request(app).delete('/api/notifications/devices'),
    () => request(app).get('/api/notifications/preferences'),
    () => request(app).patch('/api/notifications/preferences').send({ talkReplies: false }),
  ];

  it('401 without a token', async () => {
    for (const c of calls) expect((await c()).status).toBe(401);
  });

  it('401 with a bad token', async () => {
    for (const c of calls) expect((await c().set({ Authorization: 'Bearer nope' })).status).toBe(401);
  });

  it.each(['COUNSELOR', 'UNIVERSITY'])('403 for %s and nothing is written', async (role) => {
    for (const c of calls) expect((await c().set(as(role))).status).toBe(403);
    expect(await prisma.deviceToken.count({ where: { token: fcm('auth') } })).toBe(0);
  });
});

describe('PUT /devices', () => {
  it('registers a token for the caller', async () => {
    const res = await register('alice', { token: fcm('a1'), platform: 'android', appVersion: '1.0.10' });
    expect(res.status).toBe(200);
    expect(res.body.device).toMatchObject({ platform: 'android', appVersion: '1.0.10' });
    expect(res.body.device.token).toBeUndefined();
    const row = await prisma.deviceToken.findUnique({ where: { token: fcm('a1') } });
    expect(row?.userId).toBe(ids.alice);
  });

  it('refreshing the same token updates it in place (no duplicate row)', async () => {
    const before = await prisma.deviceToken.findUnique({ where: { token: fcm('a1') } });
    await new Promise((r) => setTimeout(r, 5));
    const res = await register('alice', { token: fcm('a1'), platform: 'android', appVersion: '1.0.11' });
    expect(res.status).toBe(200);
    expect(res.body.device.id).toBe(before!.id);
    const rows = await prisma.deviceToken.findMany({ where: { token: fcm('a1') } });
    expect(rows).toHaveLength(1);
    expect(rows[0].appVersion).toBe('1.0.11');
    expect(rows[0].lastSeenAt.getTime()).toBeGreaterThan(before!.lastSeenAt.getTime());
  });

  it('a token registered from another account moves to that account', async () => {
    const res = await register('bob', { token: fcm('a1'), platform: 'ios' });
    expect(res.status).toBe(200);
    const rows = await prisma.deviceToken.findMany({ where: { token: fcm('a1') } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ userId: ids.bob, platform: 'ios', appVersion: null });
    expect(await prisma.deviceToken.count({ where: { userId: ids.alice } })).toBe(0);
  });

  it('the database refuses a second row with the same token', async () => {
    await expect(
      prisma.deviceToken.create({ data: { userId: ids.carol, token: fcm('a1'), platform: 'web' } })
    ).rejects.toMatchObject({ code: 'P2002' });
    expect((await prisma.deviceToken.findUnique({ where: { token: fcm('a1') } }))?.userId).toBe(ids.bob);
  });

  it('concurrent first registrations of one token leave one row', async () => {
    const results = await Promise.all([
      register('carol', { token: fcm('race'), platform: 'android' }),
      register('carol', { token: fcm('race'), platform: 'android' }),
      register('carol', { token: fcm('race'), platform: 'android' }),
    ]);
    for (const r of results) expect(r.status).toBe(200);
    expect(await prisma.deviceToken.count({ where: { token: fcm('race') } })).toBe(1);
  });

  it.each([
    [{}],
    [{ token: fcm('v'), platform: 'windows' }],
    [{ token: 'short', platform: 'android' }],
    [{ token: `${fcm('v')} <script>`, platform: 'android' }],
    [{ token: fcm('v'), platform: 'android', appVersion: 'x'.repeat(33) }],
    [{ token: fcm('v'), platform: 'android', userId: 'someone-else' }],
    [{ token: 12345678901234567890, platform: 'android' }],
  ])('400 for invalid body %j', async (body) => {
    const res = await register('carol', body);
    expect(res.status).toBe(400);
    expect(await prisma.deviceToken.count({ where: { token: fcm('v') } })).toBe(0);
  });

  it(`keeps at most ${MAX_DEVICES_PER_USER} installs per user, dropping the least recently seen`, async () => {
    for (let i = 0; i < MAX_DEVICES_PER_USER + 2; i++) {
      expect((await register('dora', { token: fcm(`cap${i}`), platform: 'android' })).status).toBe(200);
    }
    const rows = await prisma.deviceToken.findMany({ where: { userId: ids.dora } });
    expect(rows).toHaveLength(MAX_DEVICES_PER_USER);
    const kept = rows.map((r) => r.token);
    expect(kept).not.toContain(fcm('cap0'));
    expect(kept).not.toContain(fcm('cap1'));
    expect(kept).toContain(fcm(`cap${MAX_DEVICES_PER_USER + 1}`));
  });
});

describe('PUT /devices with the device timezone (N-05a)', () => {
  const pref = (who: string) => prisma.notificationPreference.findUnique({ where: { userId: ids[who] } });

  it('stores the zone when the student has none, creating the preference row with defaults', async () => {
    await mkUser('tz1');
    const res = await register('tz1', { token: fcm('tz1'), platform: 'android', timezone: 'Asia/Kolkata' });
    expect(res.status).toBe(200);
    expect(res.body.timezoneSaved).toBe(true);
    expect(res.body.device.token).toBeUndefined();
    const row = await pref('tz1');
    expect(row).toMatchObject({
      timezone: 'Asia/Kolkata',
      sessionReminders: PREFERENCE_DEFAULTS.sessionReminders,
      talkReplies: PREFERENCE_DEFAULTS.talkReplies,
      dailyCheckIn: PREFERENCE_DEFAULTS.dailyCheckIn,
      quizNudges: PREFERENCE_DEFAULTS.quizNudges,
      dailyReminderTime: PREFERENCE_DEFAULTS.dailyReminderTime,
      quietHoursStart: PREFERENCE_DEFAULTS.quietHoursStart,
      quietHoursEnd: PREFERENCE_DEFAULTS.quietHoursEnd,
    });
    // GET /preferences reflects it.
    const got = await request(app).get('/api/notifications/preferences').set(as('tz1'));
    expect(got.body.preferences.timezone).toBe('Asia/Kolkata');
  });

  it('fills in an existing row whose zone is unset, keeping its other switches', async () => {
    await mkUser('tz2');
    await prisma.notificationPreference.create({ data: { userId: ids.tz2, quizNudges: true, quietHoursStart: '23:00', quietHoursEnd: '07:00' } });
    const res = await register('tz2', { token: fcm('tz2'), platform: 'ios', timezone: 'America/New_York' });
    expect(res.body.timezoneSaved).toBe(true);
    expect(await pref('tz2')).toMatchObject({ timezone: 'America/New_York', quizNudges: true, quietHoursStart: '23:00', quietHoursEnd: '07:00' });
  });

  it('never overwrites a zone the student chose, nor one already filled in', async () => {
    await mkUser('tz3');
    expect((await request(app).patch('/api/notifications/preferences').set(as('tz3')).send({ timezone: 'Europe/London' })).status).toBe(200);
    const res = await register('tz3', { token: fcm('tz3'), platform: 'android', timezone: 'Asia/Tokyo' });
    expect(res.status).toBe(200);
    expect(res.body.timezoneSaved).toBe(false);
    expect((await pref('tz3'))!.timezone).toBe('Europe/London');

    // The first device zone sticks too: a later device in another zone does not move it.
    await mkUser('tz4');
    await register('tz4', { token: fcm('tz4a'), platform: 'android', timezone: 'Asia/Kolkata' });
    const second = await register('tz4', { token: fcm('tz4b'), platform: 'web', timezone: 'Europe/Berlin' });
    expect(second.body.timezoneSaved).toBe(false);
    expect((await pref('tz4'))!.timezone).toBe('Asia/Kolkata');
  });

  it('after the student clears their zone (null), the device fills it in again', async () => {
    await mkUser('tz5');
    await request(app).patch('/api/notifications/preferences').set(as('tz5')).send({ timezone: 'Europe/London' });
    await request(app).patch('/api/notifications/preferences').set(as('tz5')).send({ timezone: null });
    const res = await register('tz5', { token: fcm('tz5'), platform: 'android', timezone: 'Asia/Kolkata' });
    expect(res.body.timezoneSaved).toBe(true);
    expect((await pref('tz5'))!.timezone).toBe('Asia/Kolkata');
  });

  it.each([['Mars/Olympus_Mons'], [''], ['x'.repeat(65)], [42], [{ zone: 'UTC' }]])(
    'an unusable zone (%j) is ignored: the token is still registered and nothing is stored',
    async (timezone) => {
      const k = `tzbad${Math.random().toString(36).slice(2, 8)}`;
      await mkUser(k);
      const res = await register(k, { token: fcm(k), platform: 'android', timezone });
      expect(res.status).toBe(200);
      expect(res.body.timezoneSaved).toBe(false);
      expect(await prisma.deviceToken.count({ where: { token: fcm(k) } })).toBe(1);
      expect(await pref(k)).toBeNull();
    }
  );

  it.each([['UTC'], ['Etc/UTC'], ['GMT'], ['Etc/GMT'], ['utc'], ['Etc/Zulu'], ['Universal']])(
    'a UTC alias from the device (%s) is not stored, and a later real zone is',
    async (utc) => {
      const k = `tzutc${Math.random().toString(36).slice(2, 8)}`;
      await mkUser(k);
      const first = await register(k, { token: fcm(`${k}a`), platform: 'android', timezone: utc });
      expect(first.status).toBe(200);
      expect(first.body.timezoneSaved).toBe(false);
      expect(await pref(k)).toBeNull();
      const second = await register(k, { token: fcm(`${k}b`), platform: 'android', timezone: 'Asia/Kolkata' });
      expect(second.body.timezoneSaved).toBe(true);
      expect((await pref(k))!.timezone).toBe('Asia/Kolkata');
    }
  );

  it('a real zone at UTC+0 (Europe/London, Africa/Abidjan) is still stored', async () => {
    for (const zone of ['Europe/London', 'Africa/Abidjan']) {
      const k = `tz0${Math.random().toString(36).slice(2, 8)}`;
      await mkUser(k);
      const res = await register(k, { token: fcm(k), platform: 'android', timezone: zone });
      expect(res.body.timezoneSaved).toBe(true);
      expect((await pref(k))!.timezone).toBe(zone);
    }
  });

  it('a UTC alias leaves an existing unset row unset', async () => {
    await mkUser('tz9');
    await prisma.notificationPreference.create({ data: { userId: ids.tz9 } });
    const res = await register('tz9', { token: fcm('tz9'), platform: 'web', timezone: 'Etc/UTC' });
    expect(res.body.timezoneSaved).toBe(false);
    expect((await pref('tz9'))!.timezone).toBeNull();
  });

  it('without a timezone (older apps) the response and the preferences are unchanged', async () => {
    await mkUser('tz6');
    for (const body of [{ token: fcm('tz6'), platform: 'android' }, { token: fcm('tz6'), platform: 'android', timezone: null }]) {
      const res = await register('tz6', body);
      expect(res.status).toBe(200);
      expect(Object.keys(res.body)).toEqual(['device']);
    }
    expect(await pref('tz6')).toBeNull();
  });

  it('two first registrations at once store the zone once and both succeed', async () => {
    await mkUser('tz7');
    const [a, b] = await Promise.all([
      register('tz7', { token: fcm('tz7a'), platform: 'android', timezone: 'Asia/Kolkata' }),
      register('tz7', { token: fcm('tz7b'), platform: 'ios', timezone: 'Asia/Kolkata' }),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect([a.body.timezoneSaved, b.body.timezoneSaved].filter(Boolean)).toHaveLength(1);
    expect((await pref('tz7'))!.timezone).toBe('Asia/Kolkata');
  });

  it('a failed timezone write does not fail the registration', async () => {
    await mkUser('tz8');
    const spy = vi.spyOn(prisma.notificationPreference, 'create').mockRejectedValueOnce(Object.assign(new Error('db down'), { code: 'P1001' }));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await register('tz8', { token: fcm('tz8'), platform: 'android', timezone: 'Asia/Kolkata' });
      expect(res.status).toBe(200);
      expect(res.body.timezoneSaved).toBe(false);
      expect(await prisma.deviceToken.count({ where: { token: fcm('tz8') } })).toBe(1);
    } finally {
      spy.mockRestore();
      err.mockRestore();
    }
  });

  it('pushes are then judged in the stored zone', async () => {
    const { pushTimeZone } = await import('../services/pushSender');
    const row = await pref('tz1');
    const user = await prisma.user.findUnique({ where: { id: ids.tz1 } });
    expect(user!.timezone).toBe('UTC'); // the account default, never set by a student flow
    expect(pushTimeZone(row!.timezone, user!.timezone)).toBe('Asia/Kolkata');
  });
});

describe('removing tokens', () => {
  it("a user cannot remove someone else's token", async () => {
    await register('carol', { token: fcm('c1'), platform: 'android' });
    const res = await request(app).post('/api/notifications/devices/remove').set(as('alice')).send({ token: fcm('c1') });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ removed: false });
    expect((await prisma.deviceToken.findUnique({ where: { token: fcm('c1') } }))?.userId).toBe(ids.carol);
  });

  it('unknown and foreign tokens get the same answer', async () => {
    const res = await request(app).post('/api/notifications/devices/remove').set(as('alice')).send({ token: fcm('never') });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ removed: false });
  });

  it('the owner removes their own token (logout)', async () => {
    const res = await request(app).post('/api/notifications/devices/remove').set(as('carol')).send({ token: fcm('c1') });
    expect(res.body).toEqual({ removed: true });
    expect(await prisma.deviceToken.count({ where: { token: fcm('c1') } })).toBe(0);
  });

  it('400 for a bad body', async () => {
    const res = await request(app).post('/api/notifications/devices/remove').set(as('carol')).send({ token: 'bad token!' });
    expect(res.status).toBe(400);
  });

  it("DELETE /devices removes only the caller's tokens", async () => {
    await register('carol', { token: fcm('c2'), platform: 'android' });
    await register('carol', { token: fcm('c3'), platform: 'web' });
    const bobBefore = await prisma.deviceToken.count({ where: { userId: ids.bob } });
    expect(bobBefore).toBeGreaterThan(0);
    const res = await request(app).delete('/api/notifications/devices').set(as('carol'));
    expect(res.status).toBe(200);
    expect(res.body.removed).toBeGreaterThanOrEqual(2);
    expect(await prisma.deviceToken.count({ where: { userId: ids.carol } })).toBe(0);
    expect(await prisma.deviceToken.count({ where: { userId: ids.bob } })).toBe(bobBefore);
  });
});

describe('preferences', () => {
  const get = (who: string) => request(app).get('/api/notifications/preferences').set(as(who));
  const patch = (who: string, body: unknown) => request(app).patch('/api/notifications/preferences').set(as(who)).send(body as object);

  it('returns the defaults when nothing was saved, without creating a row', async () => {
    const res = await get('erin');
    expect(res.status).toBe(200);
    expect(res.body.preferences).toEqual({ ...PREFERENCE_DEFAULTS, updatedAt: null });
    expect(res.body.preferences).toMatchObject({
      sessionReminders: true, talkReplies: true, dailyCheckIn: false, quizNudges: false,
      dailyReminderTime: '20:00', quietHoursStart: '22:00', quietHoursEnd: '08:00', timezone: null,
    });
    expect(await prisma.notificationPreference.count({ where: { userId: ids.erin } })).toBe(0);
  });

  it('saves a partial update and keeps the other defaults', async () => {
    const res = await patch('erin', { talkReplies: false, dailyCheckIn: true, dailyReminderTime: '21:30', timezone: 'Asia/Kolkata' });
    expect(res.status).toBe(200);
    expect(res.body.preferences).toMatchObject({
      sessionReminders: true, talkReplies: false, dailyCheckIn: true, quizNudges: false,
      dailyReminderTime: '21:30', timezone: 'Asia/Kolkata', quietHoursStart: '22:00', quietHoursEnd: '08:00',
    });
    expect(typeof res.body.preferences.updatedAt).toBe('string');
    const again = await get('erin');
    expect(again.body.preferences).toEqual(res.body.preferences);
  });

  it('a second update changes only what is sent; timezone can be cleared', async () => {
    const res = await patch('erin', { quietHoursStart: '23:00', quietHoursEnd: '07:00', timezone: null });
    expect(res.status).toBe(200);
    expect(res.body.preferences).toMatchObject({ talkReplies: false, dailyReminderTime: '21:30', quietHoursStart: '23:00', quietHoursEnd: '07:00', timezone: null });
  });

  it("one user's preferences never touch another's", async () => {
    const res = await get('alice');
    expect(res.body.preferences).toEqual({ ...PREFERENCE_DEFAULTS, updatedAt: null });
  });

  it.each([
    [{}],
    [{ dailyReminderTime: '24:00' }],
    [{ dailyReminderTime: '8:00' }],
    [{ dailyReminderTime: '20:00:00' }],
    [{ dailyReminderTime: '20:60' }],
    [{ quietHoursStart: ' 22:00' }],
    [{ timezone: 'Mars/Olympus_Mons' }],
    [{ timezone: '' }],
    [{ timezone: 'x'.repeat(65) }],
    [{ talkReplies: 'false' }],
    [{ sessionReminders: 1 }],
    [{ talkReplies: false, userId: 'someone-else' }],
    [{ quietHoursStart: '07:00' }], // now equal to the saved end (07:00)
    [[]],
  ])('400 for %j and nothing changes', async (body) => {
    const before = (await get('erin')).body.preferences;
    const res = await patch('erin', body);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Invalid request');
    expect((await get('erin')).body.preferences).toEqual(before);
  });
});

describe('account deletion', () => {
  it('DELETE /api/auth/account removes the student\'s tokens and preferences', async () => {
    const u = await mkUser('leaver');
    await register('leaver', { token: fcm('l1'), platform: 'android' });
    await register('leaver', { token: fcm('l2'), platform: 'ios' });
    await request(app).patch('/api/notifications/preferences').set(as('leaver')).send({ talkReplies: false });
    expect(await prisma.deviceToken.count({ where: { userId: u.id } })).toBe(2);
    expect(await prisma.notificationPreference.count({ where: { userId: u.id } })).toBe(1);

    const res = await request(app).delete('/api/auth/account').set(as('leaver'));
    expect(res.status).toBe(200);
    expect(await prisma.user.count({ where: { id: u.id } })).toBe(0);
    expect(await prisma.deviceToken.count({ where: { userId: u.id } })).toBe(0);
    expect(await prisma.deviceToken.count({ where: { token: { in: [fcm('l1'), fcm('l2')] } } })).toBe(0);
    expect(await prisma.notificationPreference.count({ where: { userId: u.id } })).toBe(0);
  });

  it('the foreign keys cascade when a user row is deleted directly', async () => {
    const u = await mkUser('cascade');
    await prisma.deviceToken.create({ data: { userId: u.id, token: fcm('k1'), platform: 'web' } });
    await prisma.notificationPreference.create({ data: { userId: u.id, quizNudges: true } });
    await prisma.user.delete({ where: { id: u.id } });
    expect(await prisma.deviceToken.count({ where: { token: fcm('k1') } })).toBe(0);
    expect(await prisma.notificationPreference.count({ where: { userId: u.id } })).toBe(0);
  });

  it('counselor anonymisation (the User row stays) also removes both', async () => {
    const u = await mkUser('counsel', 'COUNSELOR');
    const profile = await prisma.counselorProfile.create({ data: { userId: u.id, credentials: 'x', status: 'ACTIVE' } });
    await prisma.deviceToken.create({ data: { userId: u.id, token: fcm('co1'), platform: 'android' } });
    await prisma.notificationPreference.create({ data: { userId: u.id } });
    await anonymiseCounselor({ id: u.id, email: u.email }, profile.id);
    expect(await prisma.user.count({ where: { id: u.id } })).toBe(1);
    expect(await prisma.deviceToken.count({ where: { userId: u.id } })).toBe(0);
    expect(await prisma.notificationPreference.count({ where: { userId: u.id } })).toBe(0);
    await prisma.counselorProfile.delete({ where: { id: profile.id } });
    await prisma.user.delete({ where: { id: u.id } }); // email was anonymised, so afterAll would miss it
  });

  it('a token for an account that no longer exists is refused, not stored', async () => {
    const ghost = signToken({ sub: `${tag}-ghost`, email: `${tag}-ghost@example.test`, role: 'STUDENT', universityId: null } as any);
    const res = await request(app).put('/api/notifications/devices').set({ Authorization: `Bearer ${ghost}` }).send({ token: fcm('g1'), platform: 'android' });
    expect(res.status).toBe(401);
    expect(await prisma.deviceToken.count({ where: { token: fcm('g1') } })).toBe(0);
  });
});
