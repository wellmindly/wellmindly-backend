import prisma from '../lib/prisma';

export interface TimeSlot {
  startTime: string; // ISO string in UTC
  endTime: string;   // ISO string in UTC
  counselorId: string;
  isAvailable: boolean;
  reason?: string;
}

type Availability = Awaited<ReturnType<typeof prisma.counselorAvailability.findMany>>;
type AvailabilityException = Awaited<ReturnType<typeof prisma.counselorAvailabilityException.findMany>>;
type BookedSession = Awaited<ReturnType<typeof prisma.counselorSession.findMany>>;

/**
 * Pure slot computation for one counselor from already-loaded rows.
 * Layer 1: recurring rules (or default 08:00 - 18:00 UTC), Layer 2: exceptions,
 * Layer 3: active booked sessions.
 */
function computeSlots(
  counselorId: string,
  startDateUtc: Date,
  endDateUtc: Date,
  availabilities: Availability,
  exceptions: AvailabilityException,
  existingSessions: BookedSession
): TimeSlot[] {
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
    } else {
      // Default working hours: 08:00 to 18:00 UTC with fixed 1-hour slots
      let slotStart = new Date(Date.UTC(curr.getUTCFullYear(), curr.getUTCMonth(), curr.getUTCDate(), 8, 0));
      const windowEnd = new Date(Date.UTC(curr.getUTCFullYear(), curr.getUTCMonth(), curr.getUTCDate(), 18, 0));

      while (slotStart < windowEnd) {
        const slotEnd = new Date(slotStart.getTime() + 60 * 60 * 1000); // 1 hour
        if (slotEnd <= windowEnd) {
          candidateSlots.push({ start: slotStart, end: slotEnd });
        }
        slotStart = slotEnd;
      }
    }

    curr.setUTCDate(curr.getUTCDate() + 1);
  }

  if (candidateSlots.length === 0) return [];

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

function groupByCounselor<T extends { counselorId: string }>(rows: T[]): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const row of rows) {
    const list = out.get(row.counselorId);
    if (list) list.push(row);
    else out.set(row.counselorId, [row]);
  }
  return out;
}

/**
 * Slots for many counselors with a fixed number of queries (3), instead of 3 per
 * counselor. Result for each counselor is identical to generateBookableSlots.
 */
export async function generateBookableSlotsForCounselors(
  counselorIds: string[],
  startDateUtc: Date,
  endDateUtc: Date
): Promise<Map<string, TimeSlot[]>> {
  const result = new Map<string, TimeSlot[]>();
  if (counselorIds.length === 0) return result;

  const [availabilities, exceptions, sessions] = await Promise.all([
    prisma.counselorAvailability.findMany({
      where: { counselorId: { in: counselorIds }, isAvailable: true },
    }),
    prisma.counselorAvailabilityException.findMany({
      where: {
        counselorId: { in: counselorIds },
        startDate: { lte: endDateUtc },
        endDate: { gte: startDateUtc },
      },
    }),
    prisma.counselorSession.findMany({
      where: {
        counselorId: { in: counselorIds },
        status: { notIn: ['CANCELLED_BY_STUDENT', 'CANCELLED_BY_COUNSELOR', 'EXPIRED'] },
        startTime: { lte: endDateUtc },
        endTime: { gte: startDateUtc },
      },
    }),
  ]);

  const availByC = groupByCounselor(availabilities);
  const excByC = groupByCounselor(exceptions);
  const sessByC = groupByCounselor(sessions);

  for (const id of counselorIds) {
    result.set(
      id,
      computeSlots(id, startDateUtc, endDateUtc, availByC.get(id) ?? [], excByC.get(id) ?? [], sessByC.get(id) ?? [])
    );
  }
  return result;
}

export async function generateBookableSlots(
  counselorId: string,
  startDateUtc: Date,
  endDateUtc: Date
): Promise<TimeSlot[]> {
  const map = await generateBookableSlotsForCounselors([counselorId], startDateUtc, endDateUtc);
  return map.get(counselorId) ?? [];
}
