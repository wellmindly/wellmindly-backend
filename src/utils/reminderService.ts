import prisma from '../lib/prisma';
import { queueEmail } from './emailQueue';
import { escapeHtml } from './escapeHtml';
import { buildJitsiMeetingLink } from './jitsi';
import { formatEmailTime, recipientTimeZones } from '../lib/emailTime';
import { pushSessionToStudent, sessionDedupeKey } from '../services/sessionPushes';
import { runQuizNudges } from '../services/quizNudges';

const TICK_MS = 5 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

/** Each reminder fires once, for sessions whose startTime is `offsetMs` ahead of the tick window. */
/** The feedback ask is pushed this long after a session ends (BACKLOG N-03). */
export const FEEDBACK_ASK_DELAY_MS = 60 * MINUTE_MS;

const REMINDERS = [
  { kind: '24h', text: '24 hours', offsetMs: 24 * 60 * MINUTE_MS },
  { kind: '1h', text: '1 hour', offsetMs: 60 * MINUTE_MS },
  { kind: '10m', text: '10 minutes', offsetMs: 10 * MINUTE_MS },
] as const;

type ReminderKind = (typeof REMINDERS)[number]['kind'];

/**
 * Claims one reminder for one session, atomically, in the database. Returns true for exactly
 * one caller: the UPDATE only matches while the column is NULL, and Postgres row locking makes
 * a concurrent second UPDATE (another tick, another instance, a process that just restarted)
 * re-check the condition after the first commits and match nothing. The session must still be
 * CONFIRMED and not deleted at claim time. The claim is made before the emails are queued, so
 * a crash between the two loses that reminder rather than sending it twice (at most once).
 */
export async function claimReminder(sessionId: string, kind: ReminderKind, at: Date = new Date()): Promise<boolean> {
  let rows: Array<{ id: string }>;
  // One fixed statement per column (column names cannot be bound parameters).
  switch (kind) {
    case '24h':
      rows = await prisma.$queryRaw<Array<{ id: string }>>`
        UPDATE "CounselorSession" SET "reminder24hSentAt" = ${at}
        WHERE "id" = ${sessionId} AND "reminder24hSentAt" IS NULL
          AND "status" = 'CONFIRMED' AND "deletedAt" IS NULL
        RETURNING "id"`;
      break;
    case '1h':
      rows = await prisma.$queryRaw<Array<{ id: string }>>`
        UPDATE "CounselorSession" SET "reminder1hSentAt" = ${at}
        WHERE "id" = ${sessionId} AND "reminder1hSentAt" IS NULL
          AND "status" = 'CONFIRMED' AND "deletedAt" IS NULL
        RETURNING "id"`;
      break;
    case '10m':
      rows = await prisma.$queryRaw<Array<{ id: string }>>`
        UPDATE "CounselorSession" SET "reminder10mSentAt" = ${at}
        WHERE "id" = ${sessionId} AND "reminder10mSentAt" IS NULL
          AND "status" = 'CONFIRMED' AND "deletedAt" IS NULL
        RETURNING "id"`;
      break;
    default:
      return false;
  }
  return rows.length === 1;
}

/**
 * One scheduler per process. Only the window bookkeeping (lastTickAt) is per process; whether a
 * reminder was sent lives in the database, so several runners (instances) can tick at once.
 */
export function createReminderRunner() {
  let lastTickAt: Date | null = null;

  /**
   * Windows are contiguous and non-overlapping: tick N covers [prevTick, now), and a reminder
   * with offset X fires for sessions starting in [prevTick + X, now + X). Because the window
   * is measured from the previous actual tick, interval drift cannot create gaps or overlaps.
   * Only CONFIRMED sessions are reminded: bookings are created CONFIRMED and nothing in the
   * product creates PENDING sessions, so PENDING is deliberately left out.
   */
  async function check(now: Date = new Date()): Promise<void> {
    // After a long stall do not replay hours of windows; cap at two ticks.
    const earliest = new Date(now.getTime() - 2 * TICK_MS);
    let from = lastTickAt ?? new Date(now.getTime() - TICK_MS);
    if (from < earliest) from = earliest;
    lastTickAt = now;

    const smallest = Math.min(...REMINDERS.map((r) => r.offsetMs));
    const largest = Math.max(...REMINDERS.map((r) => r.offsetMs));

    const upcomingSessions = await prisma.counselorSession.findMany({
      where: {
        status: 'CONFIRMED',
        deletedAt: null,
        startTime: {
          gte: new Date(from.getTime() + smallest),
          lt: new Date(now.getTime() + largest),
        },
      },
      include: {
        student: true,
        counselor: {
          include: {
            user: true,
          },
        },
      },
    });

    for (const session of upcomingSessions) {
      const start = session.startTime.getTime();
      for (const r of REMINDERS) {
        if (start >= from.getTime() + r.offsetMs && start < now.getTime() + r.offsetMs) {
          let claimed = false;
          try {
            claimed = await claimReminder(session.id, r.kind, now);
          } catch (err) {
            console.error('[ReminderScheduler Error]: could not claim a reminder', err);
          }
          if (claimed) {
            await sendSessionReminder(session, r.text);
            // After the emails are queued; one student at a time and never throws.
            if (r.kind === '1h' || r.kind === '10m') {
              await pushSessionToStudent(
                session.studentId,
                r.kind === '1h' ? 'session_1h' : 'session_10m',
                sessionDedupeKey.reminder(r.kind, session.id, session.startTime, now),
                now
              );
            }
          }
        }
      }
    }

    // Feedback ask, one hour after the session ended. Sessions that were cancelled, missed or
    // expired, deleted ones and those already rated are skipped. The dedupeKey (a unique row in
    // Notification) is the claim, so overlapping windows or a second instance never ask twice.
    try {
      const ended = await prisma.counselorSession.findMany({
        where: {
          status: { in: ['CONFIRMED', 'IN_PROGRESS', 'COMPLETED'] },
          deletedAt: null,
          studentFeedback: { is: null },
          endTime: {
            gte: new Date(from.getTime() - FEEDBACK_ASK_DELAY_MS),
            lt: new Date(now.getTime() - FEEDBACK_ASK_DELAY_MS),
          },
        },
        select: { id: true, studentId: true },
      });
      for (const s of ended) {
        await pushSessionToStudent(s.studentId, 'session_feedback', sessionDedupeKey.feedback(s.id), now);
      }
    } catch (err: any) {
      console.error('[ReminderScheduler Error]: feedback ask', err?.code || err?.name);
    }

    // Opt-in quiz reminder 14 days after a Wellbeing check-in (services/quizNudges.ts). Never throws.
    await runQuizNudges(now);
  }

  return {
    check,
    /** Test helper. */
    reset(): void {
      lastTickAt = null;
    },
  };
}

const defaultRunner = createReminderRunner();

/** Test helper. */
export function resetReminderState(): void {
  defaultRunner.reset();
}

export function startReminderScheduler(): void {
  // Check reminders every 5 minutes
  setInterval(async () => {
    try {
      await defaultRunner.check();
    } catch (err) {
      console.error('[ReminderScheduler Error]:', err);
    }
  }, TICK_MS);
}

export async function checkAndSendReminders(now: Date = new Date()): Promise<void> {
  return defaultRunner.check(now);
}

async function sendSessionReminder(session: any, windowText: string): Promise<void> {
  const zoneOf = await recipientTimeZones([session.student, session.counselor.user]);
  const studentEmail = session.student.email;
  const counselorEmail = session.counselor.user.email;
  const meetingLink = session.meetingLink;

  const studentMeetingLink = buildJitsiMeetingLink({
    baseLink: meetingLink,
    user: session.student,
    isModerator: false,
  });

  const counselorMeetingLink = buildJitsiMeetingLink({
    baseLink: meetingLink,
    user: session.counselor.user,
    isModerator: true,
  });

  // 1. Notify Student
  queueEmail({
    to: studentEmail,
    subject: `Reminder: Counseling session in ${windowText}`,
    html: `
      <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #1e293b;">
        <h2 style="color: #4f46e5;">Upcoming Counseling Session</h2>
        <p>Hello <strong>${escapeHtml(session.student.firstName)}</strong>,</p>
        <p style="margin: 4px 0;"><strong>Time:</strong> ${formatEmailTime(session.startTime, zoneOf(session.student))}</p>
        <p>Your session with <strong>${escapeHtml(session.counselor.user.firstName)} ${escapeHtml(session.counselor.user.lastName)}</strong> starts in <strong>${windowText}</strong>.</p>
        ${
          studentMeetingLink
            ? `<p style="margin: 20px 0;">
          <a href="${studentMeetingLink}" style="background-color: #4f46e5; color: white; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: bold; display: inline-block;">Join Video Call</a>
        </p>
        <p>Meeting URL: <a href="${studentMeetingLink}">${studentMeetingLink}</a></p>`
            : '<p>Your video link will appear in the app before the session.</p>'
        }
      </div>
    `,
  });

  // 2. Notify Counselor
  queueEmail({
    to: counselorEmail,
    subject: `Reminder: Session with ${session.student.firstName} in ${windowText}`,
    html: `
      <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #1e293b;">
        <h2 style="color: #4f46e5;">Upcoming Student Session</h2>
        <p>Hello <strong>${escapeHtml(session.counselor.user.firstName)}</strong>,</p>
        <p style="margin: 4px 0;"><strong>Time:</strong> ${formatEmailTime(session.startTime, zoneOf(session.counselor.user))}</p>
        <p>Your counseling session with <strong>${escapeHtml(session.student.firstName)} ${escapeHtml(session.student.lastName)}</strong> starts in <strong>${windowText}</strong>.</p>
        ${
          counselorMeetingLink
            ? `<p style="margin: 20px 0;">
          <a href="${counselorMeetingLink}" style="background-color: #4f46e5; color: white; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: bold; display: inline-block;">Launch Meeting Room</a>
        </p>`
            : '<p>The video link will appear in the portal before the session.</p>'
        }
      </div>
    `,
  });

  // 3. In-app record for the student. The 1 h and 10 min reminders get theirs from the push
  // (sendPush writes the Notification row), so only the 24 h one is written here.
  if (windowText !== '24 hours') return;
  prisma.notification
    .create({
      data: {
        userId: session.student.id,
        title: `Session Starting in ${windowText}`,
        message: `Your counseling session with ${session.counselor.user.firstName} starts soon. Click to join video call.`,
        type: 'SESSION_REMINDER',
      },
    })
    .catch((err) => console.error('[Notification Error]:', err));
}
