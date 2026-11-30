import { describe, it, expect, vi } from 'vitest';
import request from 'supertest';

vi.mock('../lib/prisma', () => ({ default: { user: { findUnique: vi.fn() } } }));

import app from '../app';

describe('Apple sign-in callback rate limiting', () => {
  it('apple callback is behind the strict auth limiter', async () => {
    // Same strict limiter as login/register/google (AUTH_RATE_LIMIT_MAX per minute per IP).
    let limited = false;
    for (let i = 0; i < 40 && !limited; i++) {
      const r = await request(app).post('/api/auth/apple/callback').send({});
      if (r.status === 429) limited = true;
    }
    expect(limited).toBe(true);
  });
});
