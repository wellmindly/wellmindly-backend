import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import express from 'express';

vi.unmock('../lib/authState');

const mockFindUnique = vi.fn();
vi.mock('../lib/prisma', () => ({
  default: { user: { findUnique: (a: any) => mockFindUnique(a) } },
}));

import { signToken } from '../lib/jwt';
import { clearAuthStateCache, AUTH_STATE_MAX_ENTRIES } from '../lib/authState';
import { authenticateJWT as rbacAuth, requireRoles } from '../middleware/rbac';
import { authenticateJWT as legacyAuth, authorizeRoles } from '../utils/jwt';

const rbacApp = express();
rbacApp.get('/x', rbacAuth, requireRoles(['COUNSELOR' as any]), (req: any, res) => res.json({ ok: true, sub: req.user.sub }));
const legacyApp = express();
legacyApp.get('/x', legacyAuth, authorizeRoles('COUNSELOR'), (req: any, res) => res.json({ ok: true }));

const tok = (sub = 'u1', role = 'COUNSELOR') => signToken({ sub, email: 'a@b.c', role, universityId: null });
const dbUser = (over: any = {}) => ({
  role: 'COUNSELOR',
  deletedAt: null,
  counselorProfile: { status: 'ACTIVE', deletedAt: null },
  ...over,
});
const get = (app: any, t: string) => request(app).get('/x').set('Authorization', `Bearer ${t}`);

describe.each([['rbac', rbacApp], ['legacy', legacyApp]])('token re-check (%s middleware)', (_n, app) => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearAuthStateCache();
  });

  it('allows an active user', async () => {
    mockFindUnique.mockResolvedValue(dbUser());
    expect((await get(app, tok())).status).toBe(200);
  });

  it('rejects a suspended counselor with 401', async () => {
    mockFindUnique.mockResolvedValue(dbUser({ counselorProfile: { status: 'SUSPENDED', deletedAt: null } }));
    expect((await get(app, tok())).status).toBe(401);
  });

  it('rejects an inactive counselor with 401', async () => {
    mockFindUnique.mockResolvedValue(dbUser({ counselorProfile: { status: 'INACTIVE', deletedAt: null } }));
    expect((await get(app, tok())).status).toBe(401);
  });

  it('rejects a user that no longer exists', async () => {
    mockFindUnique.mockResolvedValue(null);
    expect((await get(app, tok())).status).toBe(401);
  });

  it('rejects a soft-deleted user', async () => {
    mockFindUnique.mockResolvedValue(dbUser({ deletedAt: new Date() }));
    expect((await get(app, tok())).status).toBe(401);
  });

  it('rejects when the role changed since the token was issued', async () => {
    mockFindUnique.mockResolvedValue(dbUser({ role: 'STUDENT', counselorProfile: null }));
    expect((await get(app, tok())).status).toBe(401);
  });

  it('answers 503 (not 401) when the database is unavailable', async () => {
    mockFindUnique.mockRejectedValue(new Error('db down'));
    expect((await get(app, tok())).status).toBe(503);
  });

  it('uses the cache: one DB lookup for repeated requests', async () => {
    mockFindUnique.mockResolvedValue(dbUser());
    await get(app, tok());
    await get(app, tok());
    await get(app, tok());
    expect(mockFindUnique).toHaveBeenCalledTimes(1);
  });

  it('re-reads after the TTL expires and picks up a suspension', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      mockFindUnique.mockResolvedValue(dbUser());
      expect((await get(app, tok())).status).toBe(200);
      mockFindUnique.mockResolvedValue(dbUser({ counselorProfile: { status: 'SUSPENDED', deletedAt: null } }));
      expect((await get(app, tok())).status).toBe(200); // still cached
      vi.setSystemTime(Date.now() + 31_000);
      expect((await get(app, tok())).status).toBe(401);
      expect(mockFindUnique).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the cache bounded', async () => {
    mockFindUnique.mockResolvedValue(dbUser());
    // Exercise eviction directly through the module without thousands of HTTP calls.
    const { isTokenStillValid } = await import('../lib/authState');
    for (let i = 0; i < AUTH_STATE_MAX_ENTRIES + 10; i++) {
      await isTokenStillValid({ sub: `user-${i}`, email: 'a@b.c', role: 'COUNSELOR', universityId: null });
    }
    mockFindUnique.mockClear();
    // Oldest entries were evicted (re-fetched); newest still cached.
    await isTokenStillValid({ sub: 'user-0', email: 'a@b.c', role: 'COUNSELOR', universityId: null });
    expect(mockFindUnique).toHaveBeenCalledTimes(1);
    mockFindUnique.mockClear();
    await isTokenStillValid({ sub: `user-${AUTH_STATE_MAX_ENTRIES + 9}`, email: 'a@b.c', role: 'COUNSELOR', universityId: null });
    expect(mockFindUnique).not.toHaveBeenCalled();
  });
});
