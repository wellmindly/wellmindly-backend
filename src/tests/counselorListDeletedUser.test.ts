import { describe, it, expect, vi } from 'vitest';
import request from 'supertest';

// Prisma loads the profiles and their users in separate queries, so a counselor
// account deleted between the two comes back with `user: null`. The lists used to
// throw on `c.user.firstName` and answer 500 (seen as flaky tests while other files
// deleted counselors in parallel). Simulated here deterministically.
const live = {
  id: 'p-live',
  userId: 'u-live',
  credentials: 'M.A.',
  specializations: [],
  bio: null,
  avatarUrl: null,
  user: { id: 'u-live', firstName: 'Asha', lastName: 'Rao', email: 'asha@example.test' },
  receivedFeedback: [],
};
const vanished = { ...live, id: 'p-gone', userId: 'u-gone', user: null };

const db = vi.hoisted(() => ({
  counselorProfile: { findMany: vi.fn() },
}));
vi.mock('../lib/prisma', () => ({ default: db }));

import app from '../app';
import { signToken } from '../lib/jwt';

describe('counselor lists skip a counselor whose user vanished mid-request', () => {
  it('GET /api/v1/students/counselors', async () => {
    db.counselorProfile.findMany.mockResolvedValueOnce([live, vanished]);
    const token = signToken({ sub: 's1', email: 's1@example.test', role: 'STUDENT', universityId: null });
    const res = await request(app).get('/api/v1/students/counselors').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.data.map((c: { id: string }) => c.id)).toEqual(['p-live']);
  });

  it('GET /api/contacts/coaches', async () => {
    db.counselorProfile.findMany.mockResolvedValueOnce([live, vanished]);
    const res = await request(app).get('/api/contacts/coaches');
    expect(res.status).toBe(200);
    expect(res.body.coaches.map((c: { id: string }) => c.id)).toEqual(['p-live']);
  });
});
