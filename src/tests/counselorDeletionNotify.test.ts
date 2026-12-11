import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';

const mockSendEmail = vi.fn();
const mockSessionFindMany = vi.fn();
const mockSessionUpdateMany = vi.fn();

vi.mock('../utils/mailer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/mailer')>();
  return { ...actual, sendEmail: (a: any) => mockSendEmail(a) };
});

vi.mock('../lib/prisma', () => {
  const p: any = {
    user: {
      findFirst: vi.fn().mockResolvedValue({ id: 'c-user', email: 'cora@example.test', firstName: 'Cora', role: 'COUNSELOR' }),
      findUnique: vi.fn().mockResolvedValue({ id: 'c-user', email: 'cora@example.test', counselorProfile: { id: 'profile-1' } }),
      update: vi.fn().mockResolvedValue({}),
    },
    counselorSession: {
      deleteMany: vi.fn().mockResolvedValue({}),
      findMany: (a: any) => mockSessionFindMany(a),
      updateMany: (a: any) => mockSessionUpdateMany(a),
    },
    counselorAvailability: { deleteMany: vi.fn().mockResolvedValue({}) },
    counselorAvailabilityException: { deleteMany: vi.fn().mockResolvedValue({}) },
    counselorProfile: { update: vi.fn().mockResolvedValue({}) },
    notification: { deleteMany: vi.fn().mockResolvedValue({}) },
    deviceToken: { deleteMany: vi.fn().mockResolvedValue({}) },
    notificationPreference: { deleteMany: vi.fn().mockResolvedValue({}) },
    counselorInvitation: { deleteMany: vi.fn().mockResolvedValue({}) },
    auditLog: { updateMany: vi.fn().mockResolvedValue({}) },
  };
  p.$transaction = vi.fn(async (ops: any[]) => Promise.all(ops));
  return { default: p };
});

import app from '../app';
import { signToken } from '../lib/jwt';

const token = signToken({ sub: 'c-user', email: 'cora@example.test', role: 'COUNSELOR', universityId: null });
const del = () => request(app).delete('/api/auth/account').set('Authorization', `Bearer ${token}`);

const session = (id: string, email: string, startTime: Date, extra: any = {}) => ({
  id, startTime, student: { email, firstName: 'Stu', deletedAt: null, ...extra },
});

beforeEach(() => {
  vi.clearAllMocks();
  mockSendEmail.mockResolvedValue(true);
  mockSessionUpdateMany.mockResolvedValue({ count: 2 });
});

describe('counselor account deletion tells affected students', () => {
  it('emails each student with the UTC time and the sessions link', async () => {
    mockSessionFindMany.mockResolvedValue([
      session('s1', 'a@example.test', new Date('2026-12-10T09:30:00Z')),
      session('s2', 'b@example.test', new Date('2026-12-11T14:00:00Z')),
    ]);
    const res = await del();
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(mockSendEmail.mock.calls.filter((c) => c[0].to !== 'cora@example.test')).toHaveLength(2));

    const mails = mockSendEmail.mock.calls.map((c) => c[0]).filter((m) => m.subject.includes('cancelled'));
    expect(mails.map((m) => m.to).sort()).toEqual(['a@example.test', 'b@example.test']);
    const first = mails.find((m) => m.to === 'a@example.test');
    expect(first.html).toContain('Thu, 10 Dec 2026 09:30:00 UTC');
    expect(first.html).toContain('was cancelled because your counselor is no longer available');
    expect(first.html).toContain('https://wellmindly.com/dashboard?tab=sessionbooking');
    expect(first.html).not.toMatch(/journey|wellness|mental health|resilience|transform|empower/i);
  });

  it('looks up only upcoming PENDING/CONFIRMED sessions of that counselor, the same ones it cancels', async () => {
    mockSessionFindMany.mockResolvedValue([]);
    await del();
    const where = mockSessionFindMany.mock.calls[0][0].where;
    expect(where.counselorId).toBe('profile-1');
    expect(where.status).toEqual({ in: ['PENDING', 'CONFIRMED'] });
    expect(where.startTime.gt).toBeInstanceOf(Date);
    expect(mockSessionUpdateMany.mock.calls[0][0].where).toEqual(where);
    expect(mockSendEmail.mock.calls.filter((c) => c[0].subject.includes('cancelled'))).toHaveLength(0);
  });

  it('a failing send does not block deletion, and the log has a masked address only', async () => {
    mockSessionFindMany.mockResolvedValue([session('s1', 'student.name@example.test', new Date('2026-12-10T09:30:00Z'))]);
    mockSendEmail.mockRejectedValue(new Error('smtp down'));
    const logs: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...a) => { logs.push(a.join(' ')); });
    const res = await del();
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(logs.some((l) => l.includes('cancellation email failed'))).toBe(true));
    expect(logs.join('\n')).not.toContain('student.name@example.test');
    expect(logs.join('\n')).toContain('s***@example.test');
    spy.mockRestore();
  });

  it('an undelivered send (provider fell back) is logged masked and deletion still succeeds', async () => {
    mockSessionFindMany.mockResolvedValue([session('s1', 'student.name@example.test', new Date('2026-12-10T09:30:00Z'))]);
    mockSendEmail.mockResolvedValue(false);
    const warns: string[] = [];
    const spy = vi.spyOn(console, 'warn').mockImplementation((...a) => { warns.push(a.join(' ')); });
    const res = await del();
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(warns.some((l) => l.includes('not delivered'))).toBe(true));
    expect(warns.join('\n')).not.toContain('student.name@example.test');
    spy.mockRestore();
  });

  it('skips students who have already deleted their account', async () => {
    mockSessionFindMany.mockResolvedValue([
      session('s1', 'deleted-x@deleted.invalid', new Date('2026-12-10T09:30:00Z')),
      session('s2', 'gone@example.test', new Date('2026-12-10T09:30:00Z'), { deletedAt: new Date() }),
    ]);
    const res = await del();
    expect(res.status).toBe(200);
    await new Promise((r) => setTimeout(r, 20));
    expect(mockSendEmail.mock.calls.filter((c) => c[0].subject.includes('cancelled'))).toHaveLength(0);
  });
});
