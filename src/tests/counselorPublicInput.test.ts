import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';

const db = vi.hoisted(() => ({
  counselorInvitation: { findUnique: vi.fn().mockResolvedValue(null) },
}));
vi.mock('../lib/prisma', () => ({ default: db }));

import app from '../app';

describe('public counselor routes: bad input is a 4xx, not a 500', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each(['%25', '%25E0%25A4%25A', 'a%25zz.jpg'])('asset name %s', async (name) => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await request(app).get(`/api/v1/counselors/assets/avatars/${name}`);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    err.mockRestore();
  });

  it.each([{ token: { contains: 'a' } }, { token: ['a'] }, { token: 123 }])('setup-profile token %j', async (body) => {
    const res = await request(app)
      .post('/api/v1/counselors/setup-profile')
      .send({ ...body, password: 'long-enough-pw', credentials: 'x' });
    expect(res.status).toBe(400);
    expect(db.counselorInvitation.findUnique).not.toHaveBeenCalled();
  });

  it.each([{ token: { contains: 'a' } }, { token: ['a'] }])('setup-upload token %j', async (body) => {
    const res = await request(app).post('/api/v1/counselors/setup-upload').send(body);
    expect(res.status).toBe(400);
    expect(db.counselorInvitation.findUnique).not.toHaveBeenCalled();
  });
});
