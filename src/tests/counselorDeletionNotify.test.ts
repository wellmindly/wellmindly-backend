import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';

const mockSendEmail = vi.fn();
const mockQueueEmail = vi.fn();
const mockCancelRaw = vi.fn(); // the UPDATE ... RETURNING that cancels the upcoming sessions
const mockStudentFindMany = vi.fn();
const mockPush = vi.fn();

vi.mock('../utils/mailer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/mailer')>();
  return { ...actual, sendEmail: (a: any) => mockSendEmail(a) };
});
vi.mock('../utils/emailQueue', () => ({ queueEmail: (a: any) => mockQueueEmail(a) }));
vi.mock('../services/sessionPushes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/sessionPushes')>();
  return { ...actual, pushSessionsToStudents: (a: any) => mockPush(a) };
});

vi.mock('../lib/prisma', () => {
  const p: any = {
    user: {
      findFirst: vi.fn().mockResolvedValue({ id: 'c-user', email: 'cora@example.test', firstName: 'Cora', role: 'COUNSELOR' }),
      findUnique: vi.fn().mockResolvedValue({ id: 'c-user', email: 'cora@example.test', counselorProfile: { id: 'profile-1' } }),
      update: vi.fn().mockResolvedValue({}),
      findMany: (a: any) => mockStudentFindMany(a),
    },
    counselorSession: {
      deleteMany: vi.fn().mockResolvedValue({}),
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
  p.$queryRaw = (strings: TemplateStringsArray, ...values: any[]) => mockCancelRaw(strings.join('?'), values);
  p.$transaction = vi.fn(async (ops: any[]) => Promise.all(ops));
  return { default: p };
});

import app from '../app';
import { signToken } from '../lib/jwt';

const token = signToken({ sub: 'c-user', email: 'cora@example.test', role: 'COUNSELOR', universityId: null });
const del = () => request(app).delete('/api/auth/account').set('Authorization', `Bearer ${token}`);

/** Cancelled rows the UPDATE returns, and the students they belong to. */
function given(rows: { id: string; email: string; startTime: Date; student?: any }[]) {
  mockCancelRaw.mockResolvedValue(rows.map((r) => ({ id: r.id, studentId: `stu-${r.id}`, startTime: r.startTime })));
  mockStudentFindMany.mockResolvedValue(
    rows.map((r) => ({ id: `stu-${r.id}`, email: r.email, firstName: 'Stu', timezone: 'UTC', deletedAt: null, role: 'STUDENT', ...r.student }))
  );
}
const cancelMails = () => mockQueueEmail.mock.calls.map((c) => c[0]).filter((m) => m.subject.includes('cancelled'));

beforeEach(() => {
  vi.clearAllMocks();
  mockSendEmail.mockResolvedValue(true);
  mockPush.mockResolvedValue(undefined);
  given([]);
});

describe('counselor account deletion tells affected students', () => {
  it('queues one email per cancelled session with the time, the copy and the booking link', async () => {
    given([
      { id: 's1', email: 'a@example.test', startTime: new Date('2026-12-10T09:30:00Z') },
      { id: 's2', email: 'b@example.test', startTime: new Date('2026-12-11T14:00:00Z') },
    ]);
    const res = await del();
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(cancelMails()).toHaveLength(2));

    const mails = cancelMails();
    expect(mails.map((m) => m.to).sort()).toEqual(['a@example.test', 'b@example.test']);
    const first = mails.find((m) => m.to === 'a@example.test');
    expect(first.subject).toBe('Your session has been cancelled');
    expect(first.html).toContain('Thu, 10 Dec 2026, 09:30 UTC');
    expect(first.html).toContain(
      'has been cancelled because the counselor is no longer available. You can book another counselor in Wellmindly.'
    );
    expect(first.html).toContain('https://wellmindly.com/dashboard?tab=sessionbooking');
    expect(first.html).not.toMatch(/journey|wellness|mental health|resilience|transform|empower|counseling|Cora/i);
    // Sent through the retrying queue, never directly.
    expect(mockSendEmail.mock.calls.filter((c) => c[0].subject.includes('cancelled'))).toHaveLength(0);
    // The neutral session-cancelled push for each one.
    await vi.waitFor(() => expect(mockPush).toHaveBeenCalledTimes(1));
    expect(mockPush.mock.calls[0][0]).toEqual([
      { studentId: 'stu-s1', kind: 'session_changed', dedupeKey: 'session_changed:s1:cancelled' },
      { studentId: 'stu-s2', kind: 'session_changed', dedupeKey: 'session_changed:s2:cancelled' },
    ]);
  });

  it('cancels only upcoming PENDING/CONFIRMED sessions of that counselor, and notifies exactly the rows cancelled', async () => {
    await del();
    const [sql, values] = mockCancelRaw.mock.calls[0];
    expect(sql).toMatch(/UPDATE "CounselorSession"/);
    expect(sql).toMatch(/"status" IN \('PENDING', 'CONFIRMED'\)/);
    expect(sql).toMatch(/"startTime" > \?/);
    expect(sql).toMatch(/RETURNING "id", "studentId", "startTime"/);
    expect(values).toContain('profile-1');
    // Nothing came back, so nobody is told.
    await new Promise((r) => setTimeout(r, 20));
    expect(cancelMails()).toHaveLength(0);
    expect(mockPush).not.toHaveBeenCalled();
    expect(mockStudentFindMany).not.toHaveBeenCalled();
  });

  it('a throwing mail queue does not block deletion or the push, and the log has no address', async () => {
    given([{ id: 's1', email: 'student.name@example.test', startTime: new Date('2026-12-10T09:30:00Z') }]);
    mockQueueEmail.mockImplementation(() => { throw new Error('queue down'); });
    const logs: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...a) => { logs.push(a.join(' ')); });
    const res = await del();
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(logs.some((l) => l.includes('cancellation email not queued'))).toBe(true));
    await vi.waitFor(() => expect(mockPush).toHaveBeenCalledTimes(1));
    expect(logs.join('\n')).not.toContain('student.name');
    expect(logs.join('\n')).not.toContain('queue down');
    spy.mockRestore();
    mockQueueEmail.mockReset();
  });

  it('a failing student lookup does not block deletion', async () => {
    given([{ id: 's1', email: 'a@example.test', startTime: new Date('2026-12-10T09:30:00Z') }]);
    mockStudentFindMany.mockRejectedValue(Object.assign(new Error('db down'), { code: 'P1001' }));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await del();
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(mockPush).toHaveBeenCalledTimes(1));
    expect(cancelMails()).toHaveLength(0);
    spy.mockRestore();
  });

  it('skips students who have already deleted their account', async () => {
    given([
      { id: 's1', email: 'deleted-x@deleted.invalid', startTime: new Date('2026-12-10T09:30:00Z') },
      { id: 's2', email: 'gone@example.test', startTime: new Date('2026-12-10T09:30:00Z'), student: { deletedAt: new Date() } },
    ]);
    const res = await del();
    expect(res.status).toBe(200);
    await new Promise((r) => setTimeout(r, 20));
    expect(cancelMails()).toHaveLength(0);
  });
});
