import prisma from '../lib/prisma';
import { queueEmail } from './emailQueue';
import { escapeHtml } from './escapeHtml';
import { buildJitsiMeetingLink } from './jitsi';
import { formatEmailTime } from '../lib/emailTime';

const TICK_MS = 5 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

/** Each reminder fires once, for sessions whose startTime is `offsetMs` ahead of the tick window. */
const REMINDERS = [
  { kind: '24h', text: '24 hours', offsetMs: 24 * 60 * MINUTE_MS },
  { kind: '1h', text: '1 hour', offsetMs: 60 * MINUTE_MS },
  { kind: '10m', text: '10 minutes', offsetMs: 10 * MINUTE_MS },
] as const;

// Second guard against duplicates (restart-free process, overlapping ticks, retries).
// Bounded: oldest keys are dropped first (Map keeps insertion order).
const SENT_MAX = 5000;
const sent = new Map<string, true>();
let lastTickAt: Date | null = null;

function markSent(key: string): boolean {
  if (sent.has(key)) return false;
  sent.set(key, true);
  while (sent.size > SENT_MAX) {
    const oldest = sent.keys().next().value;
    if (oldest === undefined) break;
    sent.delete(oldest);
  }
  return true;
}

/** Test helper. */
export function resetReminderState(): void {
  sent.clear();
  lastTickAt = null;
}

export function startReminderScheduler(): void {
  // Check reminders every 5 minutes
  setInterval(async () => {
    try {
      await checkAndSendReminders();
    } catch (err) {
      console.error('[ReminderScheduler Error]:', err);
    }
  }, TICK_MS);
}

/**
 * Windows are contiguous and non-overlapping: tick N covers [prevTick, now), and a reminder
 * with offset X fires for sessions starting in [prevTick + X, now + X). Because the window
 * is measured from the previous actual tick, interval drift cannot create gaps or overlaps.
 * Only CONFIRMED sessions are reminded: bookings are created CONFIRMED and nothing in the
 * product creates PENDING sessions, so PENDING is deliberately left out.
 */
export async function checkAndSendReminders(now: Date = new Date()): Promise<void> {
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
        if (markSent(`${session.id}:${r.kind}`)) sendSessionReminder(session, r.text);
      }
    }
  }
}

function sendSessionReminder(session: any, windowText: string): void {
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
        <p style="margin: 4px 0;"><strong>Time:</strong> ${formatEmailTime(session.startTime, session.student.timezone)}</p>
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
        <p style="margin: 4px 0;"><strong>Time:</strong> ${formatEmailTime(session.startTime, session.counselor.user.timezone)}</p>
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

  // 3. Create In-App Notification record for student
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
