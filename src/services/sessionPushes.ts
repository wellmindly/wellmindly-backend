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
  moved: (sessionId: string, newStart: Date, counselorId: string) =>
    `session_changed:${sessionId}:moved:${newStart.getTime()}:${counselorId}`,
  reminder: (kind: '1h' | '10m', sessionId: string, start: Date) => `session_${kind}:${sessionId}:${start.getTime()}`,
  feedback: (sessionId: string) => `session_feedback:${sessionId}`,
};

/** Push one session event to one student. Never throws. `now` lets the scheduler use its tick time. */
export async function pushSessionToStudent(studentId: string, kind: PushKind, dedupeKey: string, now?: Date): Promise<void> {
  try {
    const user = await prisma.user.findUnique({ where: { id: studentId }, select: { role: true, deletedAt: true } });
    if (!user || user.deletedAt || user.role !== 'STUDENT') return;
    await sendPush({ userId: studentId, kind, dedupeKey, now });
  } catch (e: any) {
    console.error(`push ${kind} failed:`, e?.code || e?.name);
  }
}

/** Push to several students one at a time (e.g. every booking of a deleted counselor). Never throws. */
export async function pushSessionsToStudents(items: { studentId: string; kind: PushKind; dedupeKey: string }[]): Promise<void> {
  for (const it of items) {
    await pushSessionToStudent(it.studentId, it.kind, it.dedupeKey);
  }
}
