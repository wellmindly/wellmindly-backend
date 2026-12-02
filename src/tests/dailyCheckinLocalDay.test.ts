import { describe, it, expect, afterAll, vi, beforeAll, afterEach } from 'vitest';
import request from 'supertest';
import app from '../app';
import prisma from '../lib/prisma';
import { signToken } from '../lib/jwt';

describe('daily check-in uses the student local day', () => {
  const tag = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const ids: string[] = [];
  const mk = async (timezone: string) => {
    const u = await prisma.user.create({
      data: { email: `ci.${timezone.replace('/', '-')}.${tag}@example.test`, firstName: 'C', lastName: 'I', role: 'STUDENT', timezone },
    });
    ids.push(u.id);
    return { u, token: signToken({ sub: u.id, email: u.email, role: 'STUDENT' } as any) };
  };
  afterEach(() => vi.useRealTimers());
  afterAll(async () => {
    await prisma.dailyCheckin.deleteMany({ where: { userId: { in: ids } } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
  });

  const post = (token: string, body: object) =>
    request(app).post('/api/students/me/daily-checkin').set('Authorization', `Bearer ${token}`).send(body);
  const get = (token: string, q = '') =>
    request(app).get(`/api/students/me/daily-checkin${q}`).set('Authorization', `Bearer ${token}`);

  it('IST student: 23:30 and 00:30 local are different days; same-day re-post updates', async () => {
    const { u, token } = await mk('Asia/Kolkata');
    // fake only Date so network/db timers keep working
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-03-10T18:00:00Z')); // 23:30 IST Mar 10
    expect((await post(token, { rating: 3 })).status).toBe(200);
    vi.setSystemTime(new Date('2026-03-10T18:20:00Z')); // 23:50 IST, same local day
    expect((await post(token, { rating: 4 })).status).toBe(200);
    expect(await prisma.dailyCheckin.count({ where: { userId: u.id } })).toBe(1);
    expect((await get(token)).body.checkin).toBe(4);
    vi.setSystemTime(new Date('2026-03-10T19:00:00Z')); // 00:30 IST Mar 11
    expect((await get(token)).body.checkin).toBeNull();
    expect((await post(token, { rating: 2 })).status).toBe(200);
    expect(await prisma.dailyCheckin.count({ where: { userId: u.id } })).toBe(2);
    expect((await get(token)).body.checkin).toBe(2);
  });

  it('default UTC user with a valid client timezone hint uses the hint; invalid hint falls back to UTC', async () => {
    const { u, token } = await mk('UTC');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-03-10T18:00:00Z'));
    await post(token, { rating: 3, timezone: 'Asia/Kolkata' });
    vi.setSystemTime(new Date('2026-03-10T19:00:00Z')); // next day in IST, same day in UTC
    expect((await get(token, '?timezone=Asia/Kolkata')).body.checkin).toBeNull();
    expect((await get(token, '?timezone=bogus')).body.checkin).toBe(3); // UTC: still Mar 10
    await post(token, { rating: 5, timezone: 'bogus' }); // UTC day: updates the existing row
    expect(await prisma.dailyCheckin.count({ where: { userId: u.id } })).toBe(1);
  });

  it('US Pacific student: UTC midnight does not start a new day', async () => {
    const { u, token } = await mk('America/Los_Angeles');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-15T23:00:00Z')); // 15:00 PST
    await post(token, { rating: 3 });
    vi.setSystemTime(new Date('2026-01-16T03:00:00Z')); // 19:00 PST, UTC date changed
    expect((await get(token)).body.checkin).toBe(3);
    await post(token, { rating: 4 });
    expect(await prisma.dailyCheckin.count({ where: { userId: u.id } })).toBe(1);
  });
});
