import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';

// One student cannot hammer the summary endpoint: 20 uncached generations an
// hour, then 429. Cached views do not count.
const mockGenerate = vi.fn();
vi.mock('../lib/prisma', () => ({
  default: {
    quizResult: {
      findFirst: vi.fn(async ({ where }: any) => ({
        id: where.id,
        userId: where.userId,
        overallScore: 100,
        classification: JSON.stringify({
          classification: 'x',
          answers: { scores: { Curiosity: 90, Kindness: 70, Hope: 40, Humour: 20 } },
        }),
        quiz: { title: 'Signature strengths', maxScore: 100 },
      })),
    },
  },
}));
vi.mock('../utils/ai', async (importOriginal) => {
  const real = await importOriginal<typeof import('../utils/ai')>();
  return { ...real, generateResultInsight: (...a: any[]) => mockGenerate(...a), getGeminiClient: () => ({}) };
});

import app from '../app';
import { clearInsightCache, clearInsightCacheForUser, consumeInsightBudget, INSIGHT_BUDGET_PER_HOUR } from '../services/resultInsight';

const secret = process.env.JWT_SECRET || 'test-secret';
const tokenFor = (sub: string) =>
  jwt.sign({ sub, email: `${sub}@example.test`, role: 'STUDENT', universityId: null }, secret);
const hit = (sub: string, id: string) =>
  request(app).post(`/api/quizzes/${id}/insight`).set('Authorization', `Bearer ${tokenFor(sub)}`);

const GOOD = { summary: 'word '.repeat(60).trim(), noticing: [] };

describe('summary limit', () => {
  beforeEach(() => {
    clearInsightCache();
    mockGenerate.mockReset().mockResolvedValue(GOOD);
  });

  it('limits uncached generations per student, not per IP', async () => {
    for (let i = 0; i < 20; i++) expect((await hit('limited', `r${i}`)).status).toBe(200);
    expect((await hit('limited', 'r-new')).status).toBe(429);
    expect(mockGenerate).toHaveBeenCalledTimes(20);
    expect((await hit('another-student', 'r-new')).status).toBe(200);
  });

  it('cached views do not count against the limit', async () => {
    for (let i = 0; i < 30; i++) expect((await hit('viewer', 'same-result')).status).toBe(200);
    expect(mockGenerate).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 19; i++) expect((await hit('viewer', `other${i}`)).status).toBe(200);
    expect((await hit('viewer', 'same-result')).status).toBe(200);
  });

  it('the budget window expires', () => {
    const t0 = 5_000_000;
    for (let i = 0; i < INSIGHT_BUDGET_PER_HOUR; i++) expect(consumeInsightBudget('w', t0)).toBe(true);
    expect(consumeInsightBudget('w', t0 + 1000)).toBe(false);
    expect(consumeInsightBudget('w', t0 + 61 * 60 * 1000)).toBe(true);
  });

  it('account deletion clears that student\'s cached summaries and budget', async () => {
    await hit('leaver', 'a');
    await hit('stayer', 'a');
    clearInsightCacheForUser('leaver');
    await hit('leaver', 'a');
    await hit('stayer', 'a');
    // leaver regenerated, stayer stayed cached
    expect(mockGenerate).toHaveBeenCalledTimes(3);
  });
});
