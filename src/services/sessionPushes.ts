import prisma from '../lib/prisma';
import { sendPush, type PushKind } from './pushSender';

/**
 * Session push notifications (BACKLOG N-03), built on sendPush (N-02).
 *
 * Students only: counselors and admins are never pushed. Every call is wrapped so a push problem
 * can never fail or slow down a booking, a cancel or the reminder emails; callers do not await it
 * (`void pushSession...`). With FCM unset, sendPush only writes the in-app Notification row.
 *
 * dedupeKeys, one per session and event. A key includes the start time where the same event can
 * happen again for a moved session (reminders, moves); the claim lives in the Notification table.
 */
export const sessionDedupeKey = {
  booked: (sessionId: string) => `session_booked:${sessionId}`,
  cancelled: (sessionId: string) => `session_changed:${sessionId}:cancelled`,
  // updatedAt makes each move its own event, so moving A -> B -> A pushes twice.
  moved: (sessionId: string, newStart: Date, counselorId: string, updatedAt: Date) =>
    `session_changed:${sessionId}:moved:${newStart.getTime()}:${counselorId}:${updatedAt.getTime()}`,
  // claimedAt (the scheduler tick that won the reminder claim) keeps a reminder re-armed by a move
  // distinct even when the session comes back to the same start time.
  reminder: (kind: '1h' | '10m', sessionId: string, start: Date, claimedAt: Date) =>
    `session_${kind}:${sessionId}:${start.getTime()}:${claimedAt.getTime()}`,
  feedback: (sessionId: string) => `session_feedback:${sessionId}`,
};

/**
 * Push to one student (students only; deleted accounts skipped). Never throws. `now` lets the
 * scheduler use its tick time; `minIntervalMs` batches (see sendPush). Returns the push status,
 * or null when nothing was attempted or it failed.
 */
export async function pushToStudent(
  studentId: string,
  kind: PushKind,
  dedupeKey: string,
  now?: Date,
  minIntervalMs?: number
): Promise<string | null> {
  try {
    const user = await prisma.user.findUnique({ where: { id: studentId }, select: { role: true, deletedAt: true } });
    if (!user || user.deletedAt || user.role !== 'STUDENT') return null;
    return (await sendPush({ userId: studentId, kind, dedupeKey, now, minIntervalMs })).status;
  } catch (e: any) {
    console.error(`push ${kind} failed:`, e?.code || e?.name);
    return null;
  }
}

/** Push one session event to one student. Never throws. */
export async function pushSessionToStudent(studentId: string, kind: PushKind, dedupeKey: string, now?: Date): Promise<void> {
  await pushToStudent(studentId, kind, dedupeKey, now);
}

/** Push to several students one at a time (e.g. every booking of a deleted counselor). Never throws. */
export async function pushSessionsToStudents(items: { studentId: string; kind: PushKind; dedupeKey: string }[]): Promise<void> {
  for (const it of items) {
    await pushSessionToStudent(it.studentId, it.kind, it.dedupeKey);
  }
}
