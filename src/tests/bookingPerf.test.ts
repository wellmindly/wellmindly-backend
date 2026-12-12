import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import prisma from '../lib/prisma';
import app from '../app';
import { signToken } from '../lib/jwt';
import { generateBookableSlots, generateBookableSlotsForCounselors } from '../services/slotGenerator';
import { parsePagination } from '../utils/pagination';

// ---- Reference: the per-counselor implementation as it was before batching (3 queries each),
// minus the old 08:00-18:00 default for weekdays without a rule (removed: no rule = not available) ----

interface TimeSlot {
  startTime: string; // ISO string in UTC
  endTime: string;   // ISO string in UTC
  counselorId: string;
  isAvailable: boolean;
  reason?: string;
}

async function legacyGenerateBookableSlots(
  counselorId: string,
  startDateUtc: Date,
  endDateUtc: Date
): Promise<TimeSlot[]> {
  // 1. Layer 1: Fetch recurring rules; a weekday without a rule has no slots
  const availabilities = await prisma.counselorAvailability.findMany({
    where: { counselorId, isAvailable: true },
  });

  const rulesByDay: Record<number, typeof availabilities> = {};
  for (const rule of availabilities) {
    if (!rulesByDay[rule.dayOfWeek]) rulesByDay[rule.dayOfWeek] = [];
    rulesByDay[rule.dayOfWeek].push(rule);
  }

  const candidateSlots: { start: Date; end: Date }[] = [];
  const curr = new Date(startDateUtc);

  while (curr <= endDateUtc) {
    const dayOfWeek = curr.getUTCDay();
    const dayRules = rulesByDay[dayOfWeek];

    if (dayRules && dayRules.length > 0) {
      for (const rule of dayRules) {
        const [startHour, startMin] = rule.startTime.split(':').map(Number);
        const [endHour, endMin] = rule.endTime.split(':').map(Number);

        let slotStart = new Date(Date.UTC(curr.getUTCFullYear(), curr.getUTCMonth(), curr.getUTCDate(), startHour, startMin));
        const windowEnd = new Date(Date.UTC(curr.getUTCFullYear(), curr.getUTCMonth(), curr.getUTCDate(), endHour, endMin));

        while (slotStart < windowEnd) {
          const slotEnd = new Date(slotStart.getTime() + 60 * 60 * 1000); // Fixed 60 mins (1 hour)
          if (slotEnd <= windowEnd) {
            candidateSlots.push({ start: slotStart, end: slotEnd });
          }
          slotStart = slotEnd;
        }
      }
    }

    curr.setUTCDate(curr.getUTCDate() + 1);
  }

  if (candidateSlots.length === 0) return [];

  // 2. Layer 2: Fetch date-specific exceptions / blocked hours
  const exceptions = await prisma.counselorAvailabilityException.findMany({
    where: {
      counselorId,
      startDate: { lte: endDateUtc },
      endDate: { gte: startDateUtc },
    },
  });

  // 3. Layer 3: Fetch active booked sessions
  const existingSessions = await prisma.counselorSession.findMany({
    where: {
      counselorId,
      status: { notIn: ['CANCELLED_BY_STUDENT', 'CANCELLED_BY_COUNSELOR', 'EXPIRED'] },
      startTime: { lte: endDateUtc },
      endTime: { gte: startDateUtc },
    },
  });

  return candidateSlots.map((slot) => {
    // A slot that has already started is not bookable. Without this the "Today"
    // tab keeps offering this morning's hours all afternoon, and they book.
    const isPast = slot.start.getTime() <= Date.now();

    const isBlocked = exceptions.some(
      (exc) => slot.start < exc.endDate && slot.end > exc.startDate
    );

    const isBooked = existingSessions.some(
      (sess) => slot.start < sess.endTime && slot.end > sess.startTime
    );

    const isAvailable = !isPast && !isBlocked && !isBooked;
    let reason: string | undefined = undefined;
    if (isBooked) reason = 'SLOT_ALREADY_BOOKED';
    else if (isBlocked) reason = 'BLOCKED_BY_COUNSELOR';
    else if (isPast) reason = 'SLOT_IN_THE_PAST';

    return {
      startTime: slot.start.toISOString(),
      endTime: slot.end.toISOString(),
      counselorId,
      isAvailable,
      ...(reason ? { reason } : {}),
    };
  });
}

// ---- end reference ----

const tag = `perf${Date.now()}${Math.floor(Math.random() * 1e6)}`;
const HOUR = 60 * 60 * 1000;
const userIds: string[] = [];
const profileIds: string[] = [];

// A day well in the future so no slot is "in the past".
const day = new Date(Date.UTC(2099, 5, 10));
const dayStart = new Date(Date.UTC(2099, 5, 10, 0, 0, 0));
const dayEnd = new Date(Date.UTC(2099, 5, 10, 23, 59, 59));

async function mkUser(suffix: string, role: 'STUDENT' | 'COUNSELOR') {
  const u = await prisma.user.create({
    data: { email: `${tag}-${suffix}@example.test`, firstName: suffix, lastName: 'T', role },
  });
  userIds.push(u.id);
  return u;
}

beforeAll(async () => {
  const student = await mkUser('student', 'STUDENT');
  for (let i = 0; i < 5; i++) {
    const u = await mkUser(`c${i}`, 'COUNSELOR');
    const p = await prisma.counselorProfile.create({
      data: { userId: u.id, specializations: ['x'], credentials: 'c', status: 'ACTIVE' },
    });
    profileIds.push(p.id);
  }
  const dow = day.getUTCDay();
  // c0: 08-18 rule. c1: custom 09-12 rule. c2: rule on another weekday only. c3: unavailable rule. c4: no rules at all.
  await prisma.counselorAvailability.create({
    data: { counselorId: profileIds[0], dayOfWeek: dow, startTime: '08:00', endTime: '18:00' },
  });
  await prisma.counselorAvailability.create({
    data: { counselorId: profileIds[1], dayOfWeek: dow, startTime: '09:00', endTime: '12:00' },
  });
  await prisma.counselorAvailability.create({
    data: { counselorId: profileIds[2], dayOfWeek: (dow + 1) % 7, startTime: '09:00', endTime: '12:00' },
  });
  await prisma.counselorAvailability.create({
    data: { counselorId: profileIds[3], dayOfWeek: dow, startTime: '09:00', endTime: '12:00', isAvailable: false },
  });
  // Exceptions: c0 blocked 10-11, c1 blocked 09-10
  await prisma.counselorAvailabilityException.create({
    data: { counselorId: profileIds[0], startDate: new Date(Date.UTC(2099, 5, 10, 10)), endDate: new Date(Date.UTC(2099, 5, 10, 11)) },
  });
  await prisma.counselorAvailabilityException.create({
    data: { counselorId: profileIds[1], startDate: new Date(Date.UTC(2099, 5, 10, 9)), endDate: new Date(Date.UTC(2099, 5, 10, 10)) },
  });
  // Sessions: c0 booked 08-09 (active), cancelled 12-13 (ignored); c1 booked 11-12
  const mk = (cid: string, h: number, status: any) =>
    prisma.counselorSession.create({
      data: {
        counselorId: cid,
        studentId: student.id,
        startTime: new Date(Date.UTC(2099, 5, 10, h)),
        endTime: new Date(Date.UTC(2099, 5, 10, h + 1)),
        status,
        meetingLink: 'https://meet.jit.si/x',
      },
    });
  await mk(profileIds[0], 8, 'CONFIRMED');
  await mk(profileIds[0], 12, 'CANCELLED_BY_STUDENT');
  await mk(profileIds[1], 11, 'CONFIRMED');
});

afterAll(async () => {
  await prisma.counselorSession.deleteMany({ where: { counselorId: { in: profileIds } } });
  await prisma.counselorAvailability.deleteMany({ where: { counselorId: { in: profileIds } } });
  await prisma.counselorAvailabilityException.deleteMany({ where: { counselorId: { in: profileIds } } });
  await prisma.counselorProfile.deleteMany({ where: { id: { in: profileIds } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
});

describe('batched slot generation', () => {
  it('returns exactly what the per-counselor implementation returned', async () => {
    const batched = await generateBookableSlotsForCounselors(profileIds, dayStart, dayEnd);
    for (const id of profileIds) {
      const legacy = await legacyGenerateBookableSlots(id, dayStart, dayEnd);
      expect(batched.get(id)).toEqual(legacy);
      expect(await generateBookableSlots(id, dayStart, dayEnd)).toEqual(legacy);
    }
    // sanity: the seeded data exercises blocked, booked and plain slots
    const c0 = batched.get(profileIds[0])!;
    expect(c0.find((s) => s.startTime === new Date(Date.UTC(2099, 5, 10, 8)).toISOString())?.reason).toBe('SLOT_ALREADY_BOOKED');
    expect(c0.find((s) => s.startTime === new Date(Date.UTC(2099, 5, 10, 10)).toISOString())?.reason).toBe('BLOCKED_BY_COUNSELOR');
    expect(c0.find((s) => s.startTime === new Date(Date.UTC(2099, 5, 10, 12)).toISOString())?.isAvailable).toBe(true);
    expect(batched.get(profileIds[1])!.length).toBe(3);
  });

  it('offers no slots on a weekday without an availability rule (no default hours)', async () => {
    const batched = await generateBookableSlotsForCounselors(profileIds, dayStart, dayEnd);
    expect(batched.get(profileIds[0])!.length).toBe(10); // explicit 08-18 rule
    expect(batched.get(profileIds[2])).toEqual([]); // rule only on another weekday
    expect(batched.get(profileIds[3])).toEqual([]); // rule marked unavailable
    expect(batched.get(profileIds[4])).toEqual([]); // no rules at all
    expect(await generateBookableSlots(profileIds[4], dayStart, dayEnd)).toEqual([]);
  });

  it('uses a fixed number of queries regardless of counselor count', async () => {
    const spies = [
      vi.spyOn(prisma.counselorAvailability, 'findMany'),
      vi.spyOn(prisma.counselorAvailabilityException, 'findMany'),
      vi.spyOn(prisma.counselorSession, 'findMany'),
    ];
    await generateBookableSlotsForCounselors(profileIds, dayStart, dayEnd);
    for (const s of spies) expect(s).toHaveBeenCalledTimes(1);
    spies.forEach((s) => s.mockRestore());
  });

  it('handles an empty counselor list without querying', async () => {
    const spy = vi.spyOn(prisma.counselorAvailability, 'findMany');
    expect((await generateBookableSlotsForCounselors([], dayStart, dayEnd)).size).toBe(0);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe('parsePagination', () => {
  const o = { defaultLimit: 50, maxLimit: 100 };
  it('applies defaults and clamps', () => {
    expect(parsePagination({}, o)).toEqual({ page: 1, limit: 50, skip: 0 });
    expect(parsePagination({ page: '3', limit: '20' }, o)).toEqual({ page: 3, limit: 20, skip: 40 });
    expect(parsePagination({ limit: '9999' }, o).limit).toBe(100);
    expect(parsePagination({ limit: '0' }, o).limit).toBe(1);
    expect(parsePagination({ page: '-2', limit: 'abc' }, o)).toEqual({ page: 1, limit: 50, skip: 0 });
  });
});

describe('admin list pagination', () => {
  const adminToken = signToken({ sub: 'admin-1', email: 'a@example.test', role: 'ADMIN', universityId: null });
  const get = (url: string) => request(app).get(url).set('Authorization', `Bearer ${adminToken}`);

  it('GET /api/admin/students: no params still returns the whole list, plus paging fields', async () => {
    const res = await get('/api/admin/students');
    expect(res.status).toBe(200);
    expect(res.body.page).toBe(1);
    expect(res.body.students.some((s: any) => s.email === `${tag}-student@example.test`)).toBe(true);
    // Length vs total on the whole table raced other files adding students; scoped
    // to this file's rows, no paging params still means no cut.
    const mine = await get(`/api/admin/students?search=${tag}`);
    expect(mine.body.students.length).toBe(mine.body.total);
    expect(mine.body.total).toBeGreaterThanOrEqual(1);
  });

  it('GET /api/admin/students: page and limit slice the same ordered list', async () => {
    // Scoped to this file's rows: the whole list changes while other files run.
    const all = (await get(`/api/admin/students?search=${tag}`)).body.students.map((s: any) => s.id);
    expect(all.length).toBeGreaterThanOrEqual(1);
    const p1 = await get(`/api/admin/students?search=${tag}&limit=1&page=1`);
    expect(p1.body.students.map((s: any) => s.id)).toEqual(all.slice(0, 1));
    expect(p1.body.limit).toBe(1);
    expect(p1.body.total).toBe(all.length);
  });

  it('GET /api/admin/quiz-results: keeps shape and honours limit', async () => {
    const res = await get('/api/admin/quiz-results?limit=1');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.quizResults)).toBe(true);
    expect(res.body.quizResults.length).toBeLessThanOrEqual(1);
    expect(typeof res.body.total).toBe('number');
  });

  it('GET /api/v1/admin/calendar: bare array, X-Total-Count header, limit honoured', async () => {
    const full = await get(`/api/v1/admin/calendar?counselorId=${profileIds[0]}`);
    expect(full.status).toBe(200);
    const rows = full.body.data ?? full.body;
    expect(Array.isArray(rows)).toBe(true);
    expect(rows.length).toBe(2);
    expect(full.headers['x-total-count']).toBe('2');
    const one = await get(`/api/v1/admin/calendar?counselorId=${profileIds[0]}&limit=1`);
    expect((one.body.data ?? one.body).length).toBe(1);
  });
});
