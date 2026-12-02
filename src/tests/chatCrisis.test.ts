import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';

// WriteMindly chat with the AI switched off (no GEMINI_API_KEY): the crisis
// path and the static fallbacks must still point to immediate help.
const mockCount = vi.fn();
const mockCreate = vi.fn();

vi.mock('../lib/prisma', () => ({
  default: {
    chatMessage: {
      count: (...a: any[]) => mockCount(...a),
      create: (...a: any[]) => mockCreate(...a),
    },
  },
}));
vi.mock('../utils/ai', () => ({
  getGeminiClient: () => null,
  evaluateContentSafety: vi.fn(),
}));

import app from '../app';

const token = jwt.sign(
  { sub: 'student-1', email: 's@example.test', role: 'STUDENT', universityId: null },
  process.env.JWT_SECRET || 'test-secret'
);

const post = (message: string) =>
  request(app)
    .post('/api/chat/message')
    .set('Authorization', `Bearer ${token}`)
    .send({ sessionId: 's1', message, history: [] });

describe('WriteMindly chat crisis handling (AI unavailable)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCount.mockResolvedValue(0);
    mockCreate.mockResolvedValue({});
  });

  it.each([
    'I want to kill myself',
    'i dont want to be here anymore',
    'I want to die, fuck',
    'thinking about jumping off the roof',
  ])('returns the crisis reply with crisis:true for "%s"', async (msg) => {
    const res = await post(msg);
    expect(res.status).toBe(200);
    expect(res.body.crisis).toBe(true);
    expect(res.body.response).toContain('https://wellmindly.com/crisis');
    expect(res.body.response.toLowerCase()).toContain('local emergency number');
    expect(res.body.response.toLowerCase()).toContain("don't have to go through this alone");
    expect(res.body.crisisUrl).toBe('https://wellmindly.com/crisis');
    // existing fields are still present
    expect(res.body).toHaveProperty('remainingPercent');
    expect(res.body).toHaveProperty('tokensUsed');
    // never the generic static fallback
    expect(res.body.response).not.toMatch(/letting go of one minor task/);
  });

  it('still returns the crisis reply when the daily limit is exhausted, and does not count it', async () => {
    mockCount.mockResolvedValue(100000);
    const res = await post('I want to kill myself');
    expect(res.status).toBe(200);
    expect(res.body.crisis).toBe(true);
    expect(res.body.response).toContain('https://wellmindly.com/crisis');
    expect(res.body.response).not.toMatch(/covered a lot today/);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('still returns the crisis reply when the database is down', async () => {
    mockCount.mockRejectedValue(new Error('db down'));
    const res = await post('I want to kill myself');
    expect(res.status).toBe(200);
    expect(res.body.crisis).toBe(true);
    expect(res.body.response).toContain('https://wellmindly.com/crisis');
  });

  it('daily-limit fallback for an ordinary message carries the /crisis pointer', async () => {
    mockCount.mockResolvedValue(100000);
    const res = await post('I am so stressed about my exam');
    expect(res.status).toBe(200);
    expect(res.body.crisis).toBe(false);
    expect(res.body.remainingPercent).toBe(0);
    expect(res.body.response).toContain('https://wellmindly.com/crisis');
    expect(res.body.response.toLowerCase()).toContain('local emergency number');
  });

  it('ordinary message with AI missing gets an honest 503 "unavailable", not a canned bot reply', async () => {
    const res = await post('I am so stressed about my exam');
    expect(res.status).toBe(503);
    expect(res.body.unavailable).toBe(true);
    expect(res.body.crisis).toBe(false);
    expect(res.body.message).toMatch(/can't reply right now/i);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('copy avoids banned brand words', async () => {
    const res = await post('I want to kill myself');
    expect(res.body.response).not.toMatch(/journey|wellness|mental health|resilience|transform|empower/i);
  });

  it('requires auth', async () => {
    const res = await request(app).post('/api/chat/message').send({ sessionId: 's', message: 'I want to die' });
    expect(res.status).toBe(401);
  });
});
