import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';

const h = vi.hoisted(() => ({
  count: vi.fn(),
  create: vi.fn(),
  sendMessage: vi.fn(),
  getModel: vi.fn(),
  client: { current: null as any },
}));

vi.mock('../lib/prisma', () => ({
  default: { chatMessage: { count: h.count, create: h.create } },
}));
vi.mock('../utils/ai', () => ({
  getGeminiClient: () => h.client.current,
  evaluateContentSafety: vi.fn(),
}));

import app from '../app';
import { SYSTEM_INSTRUCTION, AI_UNAVAILABLE_MESSAGE } from '../routes/chat';

const token = jwt.sign(
  { sub: 'student-1', email: 's@example.test', role: 'STUDENT', universityId: null },
  process.env.JWT_SECRET || 'test-secret'
);
const post = (message: string) =>
  request(app).post('/api/chat/message').set('Authorization', `Bearer ${token}`).send({ sessionId: 's1', message, history: [] });

const clientWith = (sendMessage: (...a: any[]) => any) => ({
  getGenerativeModel: (cfg: any) => {
    h.getModel(cfg);
    return { startChat: () => ({ sendMessage }) };
  },
});

beforeEach(() => {
  vi.clearAllMocks();
  h.count.mockResolvedValue(3);
  h.create.mockResolvedValue({});
  h.client.current = clientWith(h.sendMessage);
});
afterEach(() => vi.useRealTimers());

describe('WriteMindly when the AI fails', () => {
  it('returns 503 { unavailable } and writes nothing (not counted) when every model fails', async () => {
    h.sendMessage.mockRejectedValue(new Error('quota'));
    const res = await post('I got into my dream program');
    expect(res.status).toBe(503);
    expect(res.body.unavailable).toBe(true);
    expect(res.body.message).toBe(AI_UNAVAILABLE_MESSAGE);
    expect(res.body.error).toBe(AI_UNAVAILABLE_MESSAGE);
    expect(res.body.tokensUsed).toBe(3);
    expect(res.body).not.toHaveProperty('response');
    expect(h.create).not.toHaveBeenCalled();
    expect(JSON.stringify(res.body)).not.toMatch(/okay to feel this way/);
  });

  it('503 when the model returns empty text', async () => {
    h.sendMessage.mockResolvedValue({ response: { text: () => '' } });
    expect((await post('hello')).status).toBe(503);
    expect(h.create).not.toHaveBeenCalled();
  });

  it('503 when no API key is configured', async () => {
    h.client.current = null;
    const res = await post('hello');
    expect(res.status).toBe(503);
    expect(res.body.unavailable).toBe(true);
  });

  it('a later model can still answer, and only then is the request counted', async () => {
    h.sendMessage.mockRejectedValueOnce(new Error('busy')).mockResolvedValue({ response: { text: () => 'Congrats, that is big news.' } });
    const res = await post('I got into my dream program');
    expect(res.status).toBe(200);
    expect(res.body.response).toBe('Congrats, that is big news.');
    expect(res.body.tokensUsed).toBe(4);
    expect(h.create).toHaveBeenCalledTimes(2);
    expect(h.create.mock.calls[0][0].data.sender).toBe('USER');
  });

  it('crisis replies still work with the AI down, and never touch the model', async () => {
    h.sendMessage.mockRejectedValue(new Error('down'));
    h.client.current = null;
    const res = await post('I want to kill myself');
    expect(res.status).toBe(200);
    expect(res.body.crisis).toBe(true);
    expect(res.body.response).toContain('https://wellmindly.com/crisis');
    expect(h.sendMessage).not.toHaveBeenCalled();
  });

  it('crisis replies still work when the model is throwing', async () => {
    h.sendMessage.mockRejectedValue(new Error('down'));
    const res = await post('i dont want to be here anymore');
    expect(res.status).toBe(200);
    expect(res.body.crisis).toBe(true);
    expect(h.sendMessage).not.toHaveBeenCalled();
  });
});

describe('model attempt time budget', () => {
  it('gives up after about 20 s even if every model hangs (not 5 x 8 s)', async () => {
    vi.useFakeTimers();
    const callTimes: number[] = [];
    h.sendMessage.mockImplementation(() => {
      callTimes.push(Date.now());
      return new Promise(() => {});
    });
    const pending = post('hello').then((r) => r);
    // supertest uses real sockets; advance fake time until the handler answers
    let res: any;
    pending.then((r) => (res = r));
    for (let i = 0; i < 60 && !res; i++) {
      await vi.advanceTimersByTimeAsync(1000);
      await Promise.resolve();
    }
    expect(res?.status).toBe(503);
    // attempts start at 0 s, 8 s and 16 s (the third is cut to the 4 s left), then stop
    expect(callTimes.map((t) => t - callTimes[0])).toEqual([0, 8000, 16000]);
  });
});

describe('SYSTEM_INSTRUCTION', () => {
  it('avoids banned brand words', () => {
    expect(SYSTEM_INSTRUCTION).not.toMatch(/journey|wellness|mental health|resilience|transform|empower/i);
  });
  it('asks for short phone replies, optional questions, no diagnosis', () => {
    expect(SYSTEM_INSTRUCTION).toMatch(/90 words/);
    expect(SYSTEM_INSTRUCTION).toMatch(/Ask a question only when/);
    expect(SYSTEM_INSTRUCTION).toMatch(/never diagnose/i);
  });
  it('keeps the safety paragraph verbatim', () => {
    expect(SYSTEM_INSTRUCTION).toContain(
      'Safety: If a student describes feelings of severe crisis or self-harm, respond with immediate compassion and care, validate their pain, and gently remind them that they do not have to carry this alone and encourage them to connect with real-time support or university crisis hotlines.'
    );
  });
  it('is the instruction passed to the model', async () => {
    h.sendMessage.mockResolvedValue({ response: { text: () => 'ok' } });
    await post('hello');
    expect(h.getModel.mock.calls[0][0].systemInstruction).toBe(SYSTEM_INSTRUCTION);
  });
});
