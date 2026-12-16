import { describe, it, expect, vi, beforeEach } from 'vitest';

// $queryRaw stands in for the atomic claim (UPDATE ... WHERE "reminder<kind>SentAt" IS NULL
// RETURNING): the first claim of (session, column) returns a row, later ones none.
// The real statement is tested against Postgres in reminderClaim.test.ts.
const db = vi.hoisted(() => {
  const claimed = new Set<string>();
  return {
    claimed,
    counselorSession: { findMany: vi.fn() },
    notificationPreference: { findMany: vi.fn().mockResolvedValue([]) },
    notification: { create: vi.fn().mockResolvedValue({}) },
    $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const column = strings.join('?').match(/SET "(reminder\w+SentAt)"/)![1];
      const key = `${String(values[1])}:${column}`;
      if (claimed.has(key)) return [];
      claimed.add(key);
      return [{ id: values[1] }];
    }),
  };
});
vi.mock('../lib/prisma', () => ({ default: db }));
const queued = vi.hoisted(() => vi.fn());
vi.mock('../utils/emailQueue', () => ({ queueEmail: queued }));

import { checkAndSendReminders, resetReminderState } from '../utils/reminderService';
import { formatEmailTime } from '../lib/emailTime';

const MIN = 60_000;
const T0 = new Date('2026-12-02T10:00:00Z');
const mk = (id: string, startMs: number) => ({
  id,
  startTime: new Date(startMs),
  meetingLink: 'https://meet.jit.si/wellmindly-counseling-x',
  student: { id: 's', email: 's@example.test', firstName: 'Sam', lastName: 'L', timezone: 'Asia/Kolkata' },
  counselor: { user: { id: 'c', email: 'c@example.test', firstName: 'Cy', lastName: 'D', timezone: 'UTC' } },
});

// The fake DB honours the where.startTime window, like the real query.
let all: ReturnType<typeof mk>[] = [];
beforeEach(() => {
  vi.clearAllMocks();
  db.notificationPreference.findMany.mockReset().mockResolvedValue([]);
  resetReminderState();
  db.claimed.clear();
  all = [];
  db.counselorSession.findMany.mockImplementation(async (args: any) =>
    all.filter((s) => s.startTime >= args.where.startTime.gte && s.startTime < args.where.startTime.lt)
  );
});

const run = async (tick: number) => checkAndSendReminders(new Date(+T0 + tick * 5 * MIN));
const subjects = () => queued.mock.calls.map((c) => c[0].subject as string);

describe('reminder scheduler', () => {
  it('sends the 1h reminder exactly once across consecutive ticks', async () => {
    all = [mk('a', +T0 + 60 * MIN + 2 * MIN)]; // starts 62 min after tick 0
    for (let t = 0; t <= 14; t++) await run(t);
    const hour = subjects().filter((s) => s.includes('in 1 hour'));
    expect(hour).toHaveLength(2); // one student, one counselor email
    expect(subjects().filter((s) => s.includes('in 10 minutes'))).toHaveLength(2);
  });

  it('does not repeat when the same tick runs twice (database claim guard)', async () => {
    all = [mk('a', +T0 + 60 * MIN + 2 * MIN)];
    await run(0);
    // A buggy/overlapping query that returns the session again must not re-send.
    db.counselorSession.findMany.mockResolvedValue(all);
    await run(1);
    await run(2);
    expect(subjects().filter((s) => s.includes('in 1 hour'))).toHaveLength(2);
  });

  it('does not miss a 10-minute reminder when a tick drifts', async () => {
    all = [mk('b', +T0 + 15 * MIN + 3 * MIN)]; // 10m mark at T0+8min
    await checkAndSendReminders(T0);
    await checkAndSendReminders(new Date(+T0 + 5 * MIN + 100_000)); // late tick (+6m40s)
    await checkAndSendReminders(new Date(+T0 + 12 * MIN));
    expect(subjects().filter((s) => s.includes('in 10 minutes'))).toHaveLength(2);
  });

  it('does not remind unconfirmed or out-of-window sessions', async () => {
    all = [mk('c', +T0 + 5 * 60 * MIN)];
    await run(0);
    expect(queued).not.toHaveBeenCalled();
    expect(db.counselorSession.findMany.mock.calls[0][0].where.status).toBe('CONFIRMED');
  });

  it('shows the time in each recipient zone', async () => {
    all = [mk('a', +T0 + 57 * MIN)]; // 10:57 UTC = 16:27 IST
    await run(0);
    const student = queued.mock.calls.find((c) => c[0].to === 's@example.test')![0].html as string;
    const counselor = queued.mock.calls.find((c) => c[0].to === 'c@example.test')![0].html as string;
    expect(student).toContain('16:27');
    expect(student).toContain('Asia/Kolkata');
    expect(counselor).toContain('10:57');
    expect(counselor).toContain('UTC');
  });

  it('uses the notification preference zone over an account left at the UTC default', async () => {
    // The pilot case: the account zone is the "UTC" default; the device set the preference.
    all = [{ ...mk('a', +T0 + 57 * MIN), student: { ...mk('a', 0).student, timezone: 'UTC' } }];
    db.notificationPreference.findMany.mockResolvedValue([{ userId: 's', timezone: 'Asia/Kolkata' }]);
    await run(0);
    expect(db.notificationPreference.findMany.mock.calls[0][0].where.userId.in).toEqual(expect.arrayContaining(['s', 'c']));
    const student = queued.mock.calls.find((c) => c[0].to === 's@example.test')![0].html as string;
    const counselor = queued.mock.calls.find((c) => c[0].to === 'c@example.test')![0].html as string;
    expect(student).toContain('16:27');
    expect(student).toContain('(Asia/Kolkata)');
    expect(counselor).toContain('10:57 UTC');
    expect(counselor).not.toContain('(');
  });

  it('still sends in the account zone when the preferences cannot be read', async () => {
    all = [mk('a', +T0 + 57 * MIN)];
    db.notificationPreference.findMany.mockRejectedValue(new Error('db down'));
    await run(0);
    const student = queued.mock.calls.find((c) => c[0].to === 's@example.test')![0].html as string;
    expect(student).toContain('16:27');
    expect(subjects()).toHaveLength(2);
  });

  it('puts the Time line after the greeting', async () => {
    all = [mk('a', +T0 + 57 * MIN)];
    await run(0);
    for (const to of ['s@example.test', 'c@example.test']) {
      const html = queued.mock.calls.find((c) => c[0].to === to)![0].html as string;
      expect(html.indexOf('Hello')).toBeGreaterThan(-1);
      expect(html.indexOf('<strong>Time:</strong>')).toBeGreaterThan(html.indexOf('Hello'));
    }
  });
});

describe('formatEmailTime', () => {
  it('falls back to UTC for missing or invalid zones and labels it', () => {
    const d = new Date('2026-12-02T11:02:00Z');
    expect(formatEmailTime(d, null)).toContain('11:02');
    expect(formatEmailTime(d, 'Not/AZone')).toContain('UTC');
    expect(formatEmailTime(d, 'Asia/Kolkata')).toContain('16:32');
  });
});
