import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcrypt';

const db = vi.hoisted(() => ({
  user: { findUnique: vi.fn(), update: vi.fn() },
  auditLog: { create: vi.fn().mockResolvedValue({}) },
}));
vi.mock('../lib/prisma', () => ({ default: db }));

import app from '../app';
import { signToken } from '../lib/jwt';

const token = signToken({ sub: 'c-user', email: 'cora@example.test', role: 'COUNSELOR', universityId: null });
const put = (body: object) =>
  request(app).put('/api/v1/counselors/me/account').set('Authorization', `Bearer ${token}`).send(body);

const hash = bcrypt.hashSync('right-password', 4);
const account = { id: 'c-user', email: 'cora@example.test', role: 'COUNSELOR', passwordHash: hash };

describe('PUT /api/v1/counselors/me/account', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.user.findUnique.mockImplementation(({ where }: any) =>
      Promise.resolve(where.id === 'c-user' ? account : null)
    );
    db.user.update.mockImplementation(({ data }: any) => Promise.resolve({ ...account, ...data }));
  });

  it('refuses an email change without the current password', async () => {
    const res = await put({ email: 'attacker@example.test' });
    expect(res.status).toBe(400);
    expect(db.user.update).not.toHaveBeenCalled();
  });

  it('refuses an email change with a wrong current password', async () => {
    const res = await put({ email: 'attacker@example.test', currentPassword: 'wrong' });
    expect(res.status).toBe(400);
    expect(db.user.update).not.toHaveBeenCalled();
  });

  it('changes the email with the right current password', async () => {
    const res = await put({ email: 'New@Example.test', currentPassword: 'right-password' });
    expect(res.status).toBe(200);
    expect(db.user.update.mock.calls[0][0].data).toEqual({ email: 'new@example.test' });
  });

  it('refuses a password change on an account with no password', async () => {
    db.user.findUnique.mockResolvedValue({ ...account, passwordHash: null });
    const res = await put({ currentPassword: 'anything', newPassword: 'brand-new-pw' });
    expect(res.status).toBe(400);
    expect(db.user.update).not.toHaveBeenCalled();
  });

  it('refuses a password change without the current password', async () => {
    const res = await put({ newPassword: 'brand-new-pw' });
    expect(res.status).toBe(400);
    expect(db.user.update).not.toHaveBeenCalled();
  });

  it('changes the password with the right current password', async () => {
    const res = await put({ currentPassword: 'right-password', newPassword: 'brand-new-pw' });
    expect(res.status).toBe(200);
    expect(Object.keys(db.user.update.mock.calls[0][0].data)).toEqual(['passwordHash']);
  });

  it('does not ask for the password when the email is unchanged', async () => {
    const res = await put({ email: 'CORA@example.test' });
    expect(res.status).toBe(400);
    expect(res.body.error?.code ?? res.body.code).toBe('INVALID_INPUT');
    expect(JSON.stringify(res.body)).toContain('No account fields were changed');
  });
});
