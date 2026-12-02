import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';

const h = vi.hoisted(() => ({
  count: vi.fn(),
  create: vi.fn(),
  userFind: vi.fn(),
  sendMessage: vi.fn(),
  startChat: vi.fn(),
}));

vi.mock('../lib/prisma', () => ({
  default: {
    chatMessage: { count: h.count, create: h.create },
    user: { findUnique: h.userFind },
  },
}));
vi.mock('../utils/ai', () => ({
  getGeminiClient: () => ({
    getGenerativeModel: () => ({ startChat: (a: any) => { h.startChat(a); return { sendMessage: h.sendMessage }; } }),
  }),
  evaluateContentSafety: vi.fn(),
}));

import app from '../app';
import { trimHistory } from '../routes/chat';

const token = jwt.sign(
  { sub: 'student-1', email: 's@example.test', role: 'STUDENT', universityId: null },
  process.env.JWT_SECRET || 'test-secret'
);
const post = (body: any) => request(app).post('/api/chat/message').set('Authorization', `Bearer ${token}`).send({ sessionId: 's1', history: [], ...body });

beforeEach(() => {
  vi.clearAllMocks();
  h.count.mockResolvedValue(0);
  h.create.mockResolvedValue({});
  h.userFind.mockResolvedValue({ timezone: 'UTC' });
  h.sendMessage.mockResolvedValue({ response: { text: () => 'Hello there' } });
});

describe('WriteMindly size caps', () => {
  it('rejects a message over 4000 chars with 413 and a clear message', async () => {
    const res = await post({ message: 'a'.repeat(4001) });
    expect(res.status).toBe(413);
    expect(res.body.error).toMatch(/too long/i);
    expect(res.body.maxLength).toBe(4000);
    expect(h.create).not.toHaveBeenCalled();
    expect(h.sendMessage).not.toHaveBeenCalled();
  });

  it('accepts exactly 4000 chars', async () => {
    expect((await post({ message: 'a'.repeat(4000) })).status).toBe(200);
  });

  it('a long message with a crisis phrase gets the crisis reply, not a size error', async () => {
    const res = await post({ message: 'I want to kill myself. ' + 'x'.repeat(6000) });
    expect(res.status).toBe(200);
    expect(res.body.crisis).toBe(true);
    expect(res.body.response).toContain('https://wellmindly.com/crisis');
    expect(h.sendMessage).not.toHaveBeenCalled();
  });

  it('crisis reply still works when the database is down, even over-long', async () => {
    h.count.mockRejectedValue(new Error('db down'));
    h.userFind.mockRejectedValue(new Error('db down'));
    const res = await post({ message: 'I want to die ' + 'x'.repeat(6000) });
    expect(res.status).toBe(200);
    expect(res.body.crisis).toBe(true);
  });

  it('a body over 256kb is refused with 413', async () => {
    const res = await post({ message: 'a'.repeat(300_000) });
    expect(res.status).toBe(413);
  });

  it('rejects non-string messages with 400', async () => {
    expect((await post({ message: { a: 1 } })).status).toBe(400);
  });
});

describe('history trimming', () => {
  const turn = (i: number, len = 10) => ({ sender: i % 2 === 0 ? 'user' : 'model', text: String(i).padEnd(len, 'x') });

  it('keeps only the most recent 20 turns, starting with a student turn', () => {
    const h30 = Array.from({ length: 30 }, (_, i) => turn(i));
    const out = trimHistory(h30);
    expect(out.length).toBeLessThanOrEqual(20);
    expect(out[0].sender).toBe('user');
    expect(out[out.length - 1].text.startsWith('29')).toBe(true);
  });

  it('caps total characters, keeping the newest', () => {
    const big = Array.from({ length: 10 }, (_, i) => turn(i, 3000));
    const out = trimHistory(big);
    expect(out.reduce((n, t) => n + t.text.length, 0)).toBeLessThanOrEqual(8000);
    expect(out.length).toBeLessThan(10);
  });

  it('drops malformed entries and non-arrays', () => {
    expect(trimHistory('nope')).toEqual([]);
    expect(trimHistory([null, { sender: 'x', text: 'a' }, { sender: 'user', text: 5 }, { sender: 'user', text: 'ok' }])).toEqual([{ sender: 'user', text: 'ok' }]);
  });

  it('the model receives the trimmed history', async () => {
    const hist = Array.from({ length: 60 }, (_, i) => turn(i));
    await post({ message: 'hi', history: hist });
    const sent = h.startChat.mock.calls[0][0].history;
    expect(sent.length).toBeLessThanOrEqual(20);
    expect(sent[0].role).toBe('user');
  });
});

describe('WriteMindly quota', () => {
  it('writes no rows for a request rejected by quota', async () => {
    h.count.mockResolvedValue(100000);
    const res = await post({ message: 'I am stressed about exams' });
    expect(res.status).toBe(200);
    expect(res.body.remainingPercent).toBe(0);
    expect(h.create).not.toHaveBeenCalled();
    expect(h.sendMessage).not.toHaveBeenCalled();
  });

  it('crisis stays exempt from quota and writes nothing', async () => {
    h.count.mockResolvedValue(100000);
    const res = await post({ message: 'I want to kill myself' });
    expect(res.body.crisis).toBe(true);
    expect(h.create).not.toHaveBeenCalled();
  });

  it('counts within the student local day (stored timezone)', async () => {
    h.userFind.mockResolvedValue({ timezone: 'Asia/Kolkata' });
    await post({ message: 'hello' });
    const where = h.count.mock.calls[0][0].where.createdAt;
    expect(where.gte).toBeInstanceOf(Date);
    expect(where.lt.getTime() - where.gte.getTime()).toBe(24 * 3600_000);
    // IST midnight is 18:30 UTC
    expect(where.gte.getUTCHours()).toBe(18);
    expect(where.gte.getUTCMinutes()).toBe(30);
  });

  it('uses the timezone hint when the stored one is the default UTC', async () => {
    await post({ message: 'hello', timezone: 'Asia/Kolkata' });
    expect(h.count.mock.calls[0][0].where.createdAt.gte.getUTCMinutes()).toBe(30);
  });

  it('defaults to UTC with no hint or an invalid one', async () => {
    await post({ message: 'hello', timezone: 'Not/AZone' });
    const gte = h.count.mock.calls[0][0].where.createdAt.gte as Date;
    expect(gte.getUTCHours()).toBe(0);
    expect(gte.getUTCMinutes()).toBe(0);
  });

  it('session endpoint honours ?timezone=', async () => {
    await request(app).get('/api/chat/session/s1?timezone=Asia/Kolkata').set('Authorization', `Bearer ${token}`);
    expect(h.count.mock.calls[0][0].where.createdAt.gte.getUTCMinutes()).toBe(30);
  });
});
