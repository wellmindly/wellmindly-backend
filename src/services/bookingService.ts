import crypto from 'crypto';
import prisma from '../lib/prisma';
import { generateBookableSlots } from './slotGenerator';
import { queueEmail } from '../utils/emailQueue';
import { logAuditEvent } from '../utils/auditLogger';
import { escapeHtml } from '../utils/escapeHtml';
import { buildJitsiMeetingLink } from '../utils/jitsi';
import { formatEmailTime, recipientTimeZones } from '../lib/emailTime';

export interface BookSessionParams {
  studentId: string;
  counselorId: string;
  startTimeUtc: Date;
  endTimeUtc: Date;
  ipAddress?: string;
}

export async function bookSessionTransaction(params: BookSessionParams) {
  const { studentId, counselorId, startTimeUtc, endTimeUtc, ipAddress } = params;

  const { session, student, counselor, meetingLink } = await prisma.$transaction(async (tx) => {
    // 1. Verify counselor status is ACTIVE
    const counselor = await tx.counselorProfile.findUnique({
      where: { id: counselorId },
      include: { user: true },
    });

    if (!counselor || counselor.status !== 'ACTIVE' || counselor.deletedAt) {
      throw new Error('COUNSELOR_NOT_AVAILABLE');
    }

    // 1b. The requested window has to make sense on its own terms. Without this,
    // a reversed or zero-length interval is accepted and stored, and the overlap
    // check below can never match it again.
    if (
      Number.isNaN(startTimeUtc.getTime()) ||
      Number.isNaN(endTimeUtc.getTime()) ||
      endTimeUtc <= startTimeUtc
    ) {
      throw new Error('INVALID_TIME_RANGE');
    }

    if (startTimeUtc.getTime() <= Date.now()) {
      throw new Error('SLOT_IN_THE_PAST');
    }

    // 1c. The window must be one the slot generator actually offers. The client
    // posts back a slot it was given, so an exact match is the right test; it
    // rejects unaligned starts, arbitrary durations, hours outside the
    // counselor's availability and hours the counselor has blocked out - none of
    // which were checked server-side before.
    const dayStart = new Date(
      Date.UTC(startTimeUtc.getUTCFullYear(), startTimeUtc.getUTCMonth(), startTimeUtc.getUTCDate(), 0, 0, 0)
    );
    const dayEnd = new Date(
      Date.UTC(startTimeUtc.getUTCFullYear(), startTimeUtc.getUTCMonth(), startTimeUtc.getUTCDate(), 23, 59, 59)
    );
    const slots = await generateBookableSlots(counselorId, dayStart, dayEnd);
    const match = slots.find(
      (s) =>
        new Date(s.startTime).getTime() === startTimeUtc.getTime() &&
        new Date(s.endTime).getTime() === endTimeUtc.getTime()
    );

    if (!match) {
      throw new Error('SLOT_NOT_OFFERED');
    }
    if (!match.isAvailable) {
      throw new Error(match.reason === 'BLOCKED_BY_COUNSELOR' ? 'SLOT_BLOCKED' : 'SLOT_ALREADY_BOOKED');
    }

    // 2. Serialise bookings per counselor, then check for overlaps. The overlap
    // check is a plain read under READ COMMITTED, so two concurrent requests
    // for the same slot could both see it free and both insert. A
    // transaction-scoped advisory lock keyed on the counselor makes the second
    // request wait here until the first commits; it then sees the new session
    // and is refused. Released automatically at commit or rollback. Taken only
    // after slot generation, which uses the global client (another pool
    // connection): taking it earlier lets lock waiters hold every connection
    // the lock holder needs, and all bookings time out.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${counselorId}))`;

    const conflictingSession = await tx.counselorSession.findFirst({
      where: {
        counselorId,
        status: { notIn: ['CANCELLED_BY_STUDENT', 'CANCELLED_BY_COUNSELOR', 'EXPIRED'] },
        startTime: { lt: endTimeUtc },
        endTime: { gt: startTimeUtc },
      },
    });

    if (conflictingSession) {
      throw new Error('SLOT_ALREADY_BOOKED');
    }

    // 3. Fetch student details
    const student = await tx.user.findUnique({
      where: { id: studentId },
    });

    if (!student) {
      throw new Error('STUDENT_NOT_FOUND');
    }

    // 4. Generate obfuscated UUID meeting link for Jitsi
    const domain = process.env.JITSI_DOMAIN || 'meet.jit.si';
    const meetingRoomUuid = crypto.randomUUID();
    const meetingRoomName = `wellmindly-counseling-${meetingRoomUuid}`;
    const meetingLink = `https://${domain}/${meetingRoomName}`;

    // 5. Create CounselorSession record
    const session = await tx.counselorSession.create({
      data: {
        counselorId,
        studentId,
        startTime: startTimeUtc,
        endTime: endTimeUtc,
        status: 'CONFIRMED',
        meetingLink,
      },
      include: {
        counselor: {
          include: { user: true },
        },
        student: true,
      },
    });

    // 6. Log audit event asynchronously
    logAuditEvent({
      actorId: studentId,
      action: 'BOOK_COUNSELING_SESSION',
      targetEntity: 'CounselorSession',
      targetId: session.id,
      ipAddress: ipAddress || null,
      details: { counselorId, startTime: startTimeUtc, endTime: endTimeUtc },
    });

    return { session, student, counselor, meetingLink };
  }, {
    // Concurrent bookings for one counselor queue on the advisory lock above;
    // give queued requests time to finish instead of failing at the 5 s default.
    maxWait: 10000,
    timeout: 20000,
  });

  // 7. Queue the confirmation emails once the booking has committed. Outside the transaction on
  // purpose: a failed read inside it (e.g. the preference lookup) aborts the Postgres transaction
  // even when JS catches the error, so the booking would roll back; it would also run under the
  // counselor's advisory lock. A failure here is logged and never undoes the booking.
  try {
    const zoneOf = await recipientTimeZones([student, counselor.user]);
    const studentTime = formatEmailTime(startTimeUtc, zoneOf(student));
    const counselorTime = formatEmailTime(startTimeUtc, zoneOf(counselor.user));

    const studentMeetingLink = buildJitsiMeetingLink({
      baseLink: meetingLink,
      user: student,
      isModerator: false,
    });

    const counselorMeetingLink = buildJitsiMeetingLink({
      baseLink: meetingLink,
      user: counselor.user,
      isModerator: true,
    });

    // Confirmation to Student
    queueEmail({
      to: student.email,
      subject: `Confirmed: Counseling Session on ${studentTime}`,
      html: `
        <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #1e293b;">
          <h2 style="color: #4f46e5;">Session Booking Confirmed</h2>
          <p>Hello <strong>${escapeHtml(student.firstName)}</strong>,</p>
          <p>Your session with <strong>${escapeHtml(counselor.user.firstName)} ${escapeHtml(counselor.user.lastName)}</strong> has been successfully booked.</p>
          <div style="background-color: #f8fafc; padding: 16px; border-radius: 8px; border-left: 4px solid #4f46e5; margin: 20px 0;">
            <p style="margin: 4px 0;"><strong>Date & Time:</strong> ${studentTime}</p>
            <p style="margin: 4px 0;"><strong>Counselor:</strong> ${escapeHtml(counselor.user.firstName)} ${escapeHtml(counselor.user.lastName)} (${escapeHtml(counselor.credentials)})</p>
          </div>
          <p>
            ${
              studentMeetingLink
                ? `<a href="${studentMeetingLink}" style="background-color: #4f46e5; color: white; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: bold; display: inline-block;">Join Video Meeting</a>`
                : 'Your video link will appear in the app before the session.'
            }
          </p>
        </div>
      `,
    });

    // Notification to Counselor
    queueEmail({
      to: counselor.user.email,
      subject: `New Session Booked by ${student.firstName} ${student.lastName}`,
      html: `
        <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #1e293b;">
          <h2 style="color: #4f46e5;">New Session Scheduled</h2>
          <p>Hello <strong>${escapeHtml(counselor.user.firstName)}</strong>,</p>
          <p>Student <strong>${escapeHtml(student.firstName)} ${escapeHtml(student.lastName)}</strong> has booked a counseling session with you.</p>
          <p><strong>Scheduled Time:</strong> ${counselorTime}</p>
          ${
            counselorMeetingLink
              ? `<p><a href="${counselorMeetingLink}" style="background-color: #4f46e5; color: white; padding: 10px 20px; text-decoration: none; border-radius: 6px; display: inline-block;">Open Video Meeting Room</a></p>`
              : '<p>The video link will appear in the portal before the session.</p>'
          }
        </div>
      `,
    });
  } catch (e: any) {
    console.error('Booking confirmation emails failed:', e?.code || e?.name);
  }

  return session;
}
