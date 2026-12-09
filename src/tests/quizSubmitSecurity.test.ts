import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';

const h = vi.hoisted(() => ({
  quizFindFirst: vi.fn(),
  quizFindUnique: vi.fn(),
  quizCreate: vi.fn(),
  resultFindMany: vi.fn(),
  resultCreate: vi.fn(),
}));

vi.mock('../lib/prisma', () => ({
  default: {
    quiz: { findFirst: h.quizFindFirst, findUnique: h.quizFindUnique, create: h.quizCreate },
    quizResult: { findMany: h.resultFindMany, create: h.resultCreate },
  },
}));
// No AI in these tests.
vi.mock('../utils/ai', async (importOriginal) => ({ ...(await importOriginal<typeof import('../utils/ai')>()), getGeminiClient: () => null }));

import app from '../app';

const token = jwt.sign(
  { sub: 'student-1', email: 's@example.test', role: 'STUDENT', universityId: null },
  process.env.JWT_SECRET || 'test-secret'
);
const submit = (body: any) => request(app).post('/api/quizzes/submit').set('Authorization', `Bearer ${token}`).send(body);
const stored = () => h.resultCreate.mock.calls[0][0].data;

beforeEach(() => {
  vi.clearAllMocks();
  h.quizFindUnique.mockResolvedValue(null);
  h.quizFindFirst.mockResolvedValue(null);
  h.quizCreate.mockImplementation(async ({ data }: any) => ({ id: 'q-new', ...data }));
  h.resultFindMany.mockResolvedValue([]);
  h.resultCreate.mockImplementation(async ({ data }: any) => ({
    id: 'r-new', ...data, completedAt: new Date(), quiz: { title: 't', category: 'c' },
  }));
});

describe('POST /api/quizzes/submit: only known quizzes', () => {
  it.each(['QA<img src=x onerror=alert(1)>', 'Wellbeing check-in 2', 'phq anything', 'Mental load', ''])('refuses the title %j and creates no Quiz row', async (title) => {
    const res = await submit({ quizTitle: title, quizCategory: 'Evil', maxScore: 99999, overallScore: 99999, classification: '<b>forged</b>', answers: { responses: [1, 2, 3] } });
    expect(res.status).toBe(400);
    expect(h.quizCreate).not.toHaveBeenCalled();
    expect(h.resultCreate).not.toHaveBeenCalled();
  });

  it('refuses a submit with no title and no known id (no more "first quiz" fallback)', async () => {
    const res = await submit({ overallScore: 5, answers: { responses: [0, 0, 0, 0, 0] } });
    expect(res.status).toBe(400);
    expect(h.quizFindFirst).not.toHaveBeenCalled();
    expect(h.resultCreate).not.toHaveBeenCalled();
  });

  it('refuses a quizId whose row is not one of the app quizzes', async () => {
    h.quizFindUnique.mockResolvedValue({ id: 'x', title: 'Some admin quiz', category: 'c', maxScore: 10 });
    const res = await submit({ quizId: 'x', answers: { responses: [0, 0, 0, 0, 0] } });
    expect(res.status).toBe(400);
    expect(h.resultCreate).not.toHaveBeenCalled();
  });

  it('accepts a quizId whose row is a known quiz', async () => {
    h.quizFindUnique.mockResolvedValue({ id: 'q-w', title: 'Wellbeing check-in', category: 'Self-check', maxScore: 15 });
    const res = await submit({ quizId: 'q-w', answers: { responses: [0, 0, 0, 0, 0] } });
    expect(res.status).toBe(201);
    expect(stored().quizId).toBe('q-w');
  });

  it('a known title with no row yet creates it from the server table, not from the request', async () => {
    const res = await submit({ quizTitle: 'Wellbeing check-in', quizCategory: 'Evil', totalQuestions: 9999, maxScore: 1, description: '<script>x</script>', answers: { responses: [1, 1, 1, 1, 1] } });
    expect(res.status).toBe(201);
    expect(h.quizCreate).toHaveBeenCalledTimes(1);
    expect(h.quizCreate.mock.calls[0][0].data).toMatchObject({ title: 'Wellbeing check-in', category: 'Self-check', maxScore: 15, totalQuestions: 5 });
    expect(JSON.stringify(h.quizCreate.mock.calls[0][0])).not.toMatch(/Evil|<script|9999/);
  });

  it('keeps using the row an older title already has', async () => {
    h.quizFindFirst.mockImplementation(async ({ where }: any) => (where.title === 'PHQ-9 screening' ? { id: 'q-old', title: 'PHQ-9 screening', category: 'Clinical', maxScore: 15 } : null));
    const res = await submit({ quizTitle: 'PHQ-9 screening', answers: { responses: [0, 0, 0, 0, 0] } });
    expect(res.status).toBe(201);
    expect(stored().quizId).toBe('q-old');
    expect(h.quizCreate).not.toHaveBeenCalled();
  });
});

describe('POST /api/quizzes/submit: the server works the result out', () => {
  beforeEach(() => h.quizFindFirst.mockResolvedValue({ id: 'q-w', title: 'Wellbeing check-in', category: 'Self-check', maxScore: 15 }));

  it('ignores a forged score and label, and stores the real ones', async () => {
    const res = await submit({
      quizTitle: 'Wellbeing check-in', overallScore: 99999, maxScore: 5, classification: '<b>forged</b>',
      answers: { responses: [3, 3, 3, 3, 3], summary: '<b>forged</b>' },
    });
    expect(res.status).toBe(201);
    expect(stored().overallScore).toBe(15);
    expect(res.body.classification).toBe('A heavy couple of weeks');
    expect(stored().classification).not.toContain('forged');
  });

  it('a steady total is lifted when the low-mood answer was frequent (support floor)', async () => {
    const res = await submit({ quizTitle: 'Wellbeing check-in', classification: 'A steady couple of weeks', answers: { responses: [0, 3, 0, 0, 0] } });
    expect(res.body.classification).toBe('Some rough patches');
  });

  it('stores only server-built answers: no client strings or unknown keys', async () => {
    const res = await submit({
      quizTitle: 'Wellbeing check-in',
      answers: { responses: [1, 1, 1, 1, 1], scores: { '<img onerror=x>': 5 }, note: '<script>alert(1)</script>', top: ['<b>x</b>'], extra: { deep: 'y'.repeat(1000) } },
    });
    expect(res.status).toBe(201);
    const s = JSON.parse(stored().classification);
    expect(Object.keys(s.answers).sort()).toEqual(['responses', 'scores', 'summary']);
    expect(stored().classification).not.toMatch(/script|<img|<b>|deep/);
  });

  it('the mood snapshot takes its score from the option, not the client', async () => {
    h.quizFindFirst.mockResolvedValue({ id: 'q-m', title: 'Mood snapshot', category: 'Quick', maxScore: 100 });
    const res = await submit({ quizTitle: 'Mood snapshot', overallScore: 99999, classification: 'Heavy' });
    expect(res.status).toBe(201);
    expect(stored().overallScore).toBe(20);
    expect(res.body.classification).toBe('Heavy');
    const bad = await submit({ quizTitle: 'Mood snapshot', overallScore: 99999, classification: '<b>x</b>' });
    expect(bad.status).toBe(400);
  });

  it.each([
    ['answers is a string', { quizTitle: 'Wellbeing check-in', answers: 'x'.repeat(100) }],
    ['answers is an array', { quizTitle: 'Wellbeing check-in', answers: [1, 2, 3] }],
    ['too many responses', { quizTitle: 'Wellbeing check-in', answers: { responses: Array(41).fill(1) } }],
    ['a very long response string', { quizTitle: 'Wellbeing check-in', answers: { responses: ['x'.repeat(5000)] } }],
    ['title is an object', { quizTitle: { a: 1 }, answers: { responses: [0, 0, 0, 0, 0] } }],
    ['wrong answer count', { quizTitle: 'Wellbeing check-in', answers: { responses: [0, 0, 0] } }],
    ['answer out of range', { quizTitle: 'Wellbeing check-in', answers: { responses: [0, 0, 0, 0, 9] } }],
  ])('400 for %s', async (_n, payload) => {
    const res = await submit(payload);
    expect(res.status).toBe(400);
    expect(h.resultCreate).not.toHaveBeenCalled();
  });

  it('refuses a body over 64 KB before it is stored or sent anywhere', async () => {
    const res = await submit({ quizTitle: 'Wellbeing check-in', answers: { responses: [0, 0, 0, 0, 0], blob: 'x'.repeat(70 * 1024) } });
    expect(res.status).toBe(413);
    expect(h.resultCreate).not.toHaveBeenCalled();
  });

  it('still accepts a normal payload well inside the limit', async () => {
    const res = await submit({ quizTitle: 'Wellbeing check-in', answers: { responses: [0, 0, 0, 0, 0] } });
    expect(res.status).toBe(201);
  });

  it('keeps the response shape the app reads', async () => {
    const res = await submit({ quizTitle: 'Wellbeing check-in', answers: { responses: [2, 2, 2, 2, 2] } });
    expect(res.body).toMatchObject({ id: 'r-new', overallScore: 10, classification: 'A demanding stretch', aiFeedback: { bandSafe: true, insights: [] } });
    expect(res.body.quiz).toBeDefined();
  });
});

describe('POST /api/quizzes/submit: authentication is unchanged', () => {
  it('401 without a token', async () => {
    expect((await request(app).post('/api/quizzes/submit').send({})).status).toBe(401);
  });
});
