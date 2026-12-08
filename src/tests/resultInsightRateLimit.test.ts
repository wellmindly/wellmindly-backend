import { describe, it, expect, vi } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';

// One student cannot hammer the summary endpoint: 20 calls an hour, then 429.
// Separate file so the limiter's counter starts from zero.
vi.mock('../lib/prisma', () => ({
  default: { quizResult: { findFirst: vi.fn().mockResolvedValue(null) } },
}));

import app from '../app';

const secret = process.env.JWT_SECRET || 'test-secret';
const tokenFor = (sub: string) =>
  jwt.sign({ sub, email: `${sub}@example.test`, role: 'STUDENT', universityId: null }, secret);

describe('summary rate limit', () => {
  it('limits per student, not per IP', async () => {
    const hit = (sub: string) =>
      request(app).post('/api/quizzes/r1/insight').set('Authorization', `Bearer ${tokenFor(sub)}`);
    for (let i = 0; i < 20; i++) expect((await hit('limited-student')).status).toBe(404);
    expect((await hit('limited-student')).status).toBe(429);
    expect((await hit('another-student')).status).toBe(404);
  });
});
