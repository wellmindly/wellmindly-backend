import { Router, Request, Response } from 'express';
import prisma from '../lib/prisma';
import { authenticateJWT, authorizeRoles } from '../utils/jwt';
import type { AuthenticatedRequest } from '../middleware/rbac';
import { parseStoredClassification } from '../utils/ai';
import { TalkStatus } from '../generated/prisma/enums';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { COUNSELOR_RISK_FLAG_ACTION } from '../services/counselorRiskFlag';
import {
  TALK_ESCALATE_ACTIONS,
  TALK_AUTO_FLAG_ACTION,
  sendEscalationEmail,
} from '../services/talkEscalation';
import {
  isCrisisFlagged,
  crisisFlaggedIds,
  parseOutreachNote,
  crisisApprovalAudit,
  OUTREACH_NOTE_REQUIRED_ERROR,
  TALK_CRISIS_APPROVE_ACTION,
  AUTHOR_DELETED_APPROVE_ERROR,
} from '../services/talkModeration';
import { TALK_CRISIS_AUTHOR_DELETED_ACTION } from '../services/talkRetention';
import { uploadToS3 } from '../utils/s3';
import { logAuditEvent } from '../utils/auditLogger';
import { parseImageUpload } from '../utils/imageUpload';
import { parsePagination } from '../utils/pagination';
import { parseSearch, matchAllWords } from '../utils/search';
import {
  getAllowedDomains,
  getBypassEmails,
  addAllowedDomain,
  deleteAllowedDomain,
  addBypassEmail,
  BypassPersistError,
  deleteBypassEmail,
  isStudentEligible,
} from '../services/accessControl';
import adminSharedRouter from './adminShared';
import { appendModerationLog } from '../services/adminSharedState';
import { pushTalkReply } from '../services/talkPushes';

const router = Router();

// Shared admin console state (contact status, partnership notes, moderation log).
router.use('/shared', adminSharedRouter);

/**
 * POST /api/admin/upload
 * Upload an image file to AWS S3 bucket wellmindly-assets (us-east-1)
 */
router.post(
  '/upload',
  authenticateJWT,
  authorizeRoles('ADMIN', 'SUPER_ADMIN'),
  async (req: Request, res: Response) => {
    try {
      const upload = parseImageUpload(req.body);
      if (!upload.ok) {
        res.status(400).json({ error: upload.message });
        return;
      }

      const result = await uploadToS3(upload.buffer, upload.fileName, upload.mimeType, upload.folder);

      res.status(200).json({
        success: true,
        message: 'File uploaded to AWS S3 successfully',
        url: result.url,
        key: result.key,
      });
    } catch (error) {
      console.error('Error uploading file to S3:', error);
      res.status(500).json({ error: 'Failed to upload file to S3' });
    }
  }
);

/**
 * GET /api/admin/metrics
 *
 * Protected by administrative security middleware.
 * Returns structured response data summarizing all rows in the QuizResult collection
 * to output cross-sectional system metrics (total submissions grouped by active classifications).
 */
router.get(
  '/metrics',
  authenticateJWT,
  authorizeRoles('ADMIN'),
  async (_req: Request, res: Response) => {
    try {
      // 1. Total submission count across the entire system
      const totalSubmissions = await prisma.quizResult.count();

      // Fetch all quiz results for in-memory grouping
      const allResultsForMetrics = await prisma.quizResult.findMany({
        select: {
          overallScore: true,
          classification: true,
          quizId: true,
          completedAt: true,
        }
      });

      // 2. Group by classification in-memory after parsing JSON structures
      const classificationMap: Record<string, { count: number; sumScore: number; maxScore: number; minScore: number }> = {};
      
      allResultsForMetrics.forEach(r => {
        const parsed = parseStoredClassification(r.classification);
        const name = parsed.classification || 'Completed';
        
        if (!classificationMap[name]) {
          classificationMap[name] = { count: 0, sumScore: 0, maxScore: r.overallScore, minScore: r.overallScore };
        }
        
        const group = classificationMap[name];
        group.count++;
        group.sumScore += r.overallScore;
        if (r.overallScore > group.maxScore) group.maxScore = r.overallScore;
        if (r.overallScore < group.minScore) group.minScore = r.overallScore;
      });

      const classificationMetrics = Object.entries(classificationMap).map(([name, data]) => ({
        classification: name,
        count: data.count,
        averageScore: Math.round(data.sumScore / data.count),
        maxScore: data.maxScore,
        minScore: data.minScore
      }));

      // 3. Group by quiz: submissions per assessment type
      const quizGroups = await prisma.quizResult.groupBy({
        by: ['quizId'],
        _count: { id: true },
        _avg: { overallScore: true },
      });

      // Fetch quiz titles for display
      const quizIds = quizGroups.map((g) => g.quizId);
      const quizzes = await prisma.quiz.findMany({
        where: { id: { in: quizIds } },
        select: { id: true, title: true, category: true, maxScore: true },
      });
      const quizLookup: Record<string, { title: string; category: string; maxScore: number }> = {};
      for (const q of quizzes) {
        quizLookup[q.id] = { title: q.title, category: q.category, maxScore: q.maxScore };
      }

      const quizMetrics = quizGroups.map((g) => ({
        quizId: g.quizId,
        title: quizLookup[g.quizId]?.title ?? 'Unknown',
        category: quizLookup[g.quizId]?.category ?? 'Unknown',
        maxScore: quizLookup[g.quizId]?.maxScore ?? 0,
        totalSubmissions: g._count.id,
        averageScore: g._avg.overallScore !== null ? Math.round(g._avg.overallScore) : 0,
      }));

      // 4. Submission volume over time: daily counts for trend charts
      const dailyVolume: Record<string, number> = {};
      for (const r of allResultsForMetrics) {
        const dayKey = r.completedAt.toISOString().slice(0, 10); // YYYY-MM-DD
        dailyVolume[dayKey] = (dailyVolume[dayKey] || 0) + 1;
      }
      const submissionTrend = Object.entries(dailyVolume).map(([date, count]) => ({
        date,
        count,
      })).sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());

      // 5. Total unique users who have submitted at least one quiz
      const uniqueUsers = await prisma.quizResult.groupBy({
        by: ['userId'],
      });

      // 6. Daily check-in mood, for the "Avg Daily Mood" tile on the admin overview.
      // The tile previously hardcoded a value because nothing here exposed one.
      // _avg is null when there are no rows, so the client must handle null.
      const mood = await prisma.dailyCheckin.aggregate({
        _avg: { rating: true },
        _count: { id: true },
      });

      res.status(200).json({
        totalSubmissions,
        totalUniqueUsers: uniqueUsers.length,
        classificationMetrics,
        quizMetrics,
        submissionTrend,
        avgDailyMood: mood._avg.rating,
        totalCheckins: mood._count.id,
      });
    } catch (error) {
      console.error('Error fetching admin metrics:', error);
      res.status(500).json({ error: 'Failed to fetch admin metrics' });
    }
  }
);

/**
 * GET /api/admin/students
 * Retrieves all students.
 */
router.get(
  '/students',
  authenticateJWT,
  authorizeRoles('ADMIN'),
  async (req: Request, res: Response) => {
    try {
      const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 2000, maxLimit: 2000 });
      // The v1 analytics endpoint counts students with `deletedAt: null`, so
      // without the same filter here the admin list is longer than the
      // headline figure sitting above it.
      // Optional ?search= (name or email); the total below reflects the filtered set.
      const search = parseSearch(req.query.search);
      const studentWhere = {
        role: 'STUDENT' as const,
        deletedAt: null,
        ...(search
          ? matchAllWords(search, [
              (f) => ({ firstName: f }),
              (f) => ({ lastName: f }),
              (f) => ({ email: f }),
            ])
          : {}),
      };
      const [total, students] = await Promise.all([
        prisma.user.count({ where: studentWhere }),
        prisma.user.findMany({
        where: studentWhere,
        skip,
        take: limit,
        select: {
          id: true,
          email: true,
          firstName: true,
          lastName: true,
          createdAt: true,
          university: {
            select: {
              name: true,
              domain: true,
            },
          },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        }),
      ]);
      res.status(200).json({ students, total, page, limit });
    } catch (error) {
      console.error('Error fetching students:', error);
      res.status(500).json({ error: 'Failed to fetch students' });
    }
  }
);

/**
 * GET /api/admin/students/:id
 * Student profile for the admin view: check-ins and quiz results (labels only).
 * No chat text and no raw quiz answers (see dataExposure.test.ts).
 */
router.get(
  '/students/:id',
  authenticateJWT,
  authorizeRoles('ADMIN'),
  async (req: Request, res: Response) => {
    try {
      const studentId = req.params.id as string;
      const student = await prisma.user.findFirst({
        where: { id: studentId, role: 'STUDENT', deletedAt: null },
        // The admin view has no use for credentials; `include` alone returned
        // passwordHash and googleId with every profile.
        omit: { passwordHash: true, googleId: true },
        include: {
          university: {
            select: {
              name: true,
              domain: true,
              verified: true,
            },
          },
          dailyCheckins: {
            orderBy: { createdAt: 'desc' },
          },
          // No chatMessages: raw WriteMindly text never goes to admin views.
          quizResults: {
            include: {
              quiz: {
                select: {
                  title: true,
                  category: true,
                  maxScore: true,
                },
              },
              // Rating only; the free-text comment is shown on the feedback page.
              feedback: { select: { rating: true, createdAt: true } },
            },
            orderBy: { completedAt: 'desc' },
          },
        },
      });

      if (!student) {
        res.status(404).json({ error: 'Student not found' });
        return;
      }

      // Only the classification label: the stored blob also holds the raw
      // answers and AI feedback, which are served (and access-logged) by
      // GET /quiz-results/:id.
      const safeStudent = {
        ...student,
        quizResults: student.quizResults.map((r) => ({
          ...r,
          classification: parseStoredClassification(r.classification).classification,
        })),
      };

      res.status(200).json({ student: safeStudent });
    } catch (error) {
      console.error('Error fetching student details:', error);
      res.status(500).json({ error: 'Failed to fetch student details' });
    }
  }
);

/**
 * GET /api/admin/quizzes
 * Retrieves all quizzes with questions and options.
 */
router.get(
  '/quizzes',
  authenticateJWT,
  authorizeRoles('ADMIN'),
  async (_req: Request, res: Response) => {
    try {
      const quizzes = await prisma.quiz.findMany({
        include: {
          questions: {
            include: {
              options: true,
            },
            orderBy: { index: 'asc' },
          },
        },
        orderBy: { createdAt: 'asc' },
      });
      res.status(200).json({ quizzes });
    } catch (error) {
      console.error('Error fetching quizzes:', error);
      res.status(500).json({ error: 'Failed to fetch quizzes' });
    }
  }
);

/**
 * GET /api/admin/feedbacks
 * Retrieves all submitted quiz feedbacks.
 */
router.get(
  '/feedbacks',
  authenticateJWT,
  authorizeRoles('ADMIN'),
  async (_req: Request, res: Response) => {
    try {
      const feedbacks = await prisma.quizFeedback.findMany({
        include: {
          result: {
            include: {
              user: {
                select: {
                  id: true,
                  email: true,
                  firstName: true,
                  lastName: true,
                },
              },
              quiz: {
                select: {
                  title: true,
                  category: true,
                  maxScore: true,
                },
              },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
      });
      res.status(200).json({ feedbacks });
    } catch (error) {
      console.error('Error fetching feedbacks:', error);
      res.status(500).json({ error: 'Failed to fetch feedbacks' });
    }
  }
);

/**
 * GET /api/admin/quiz-results
 * Retrieves all quiz results in the system, optionally filtered by quizId.
 */
router.get(
  '/quiz-results',
  authenticateJWT,
  authorizeRoles('ADMIN'),
  async (req: Request, res: Response) => {
    try {
      const quizId = req.query.quizId as string | undefined;
      // Optional ?search= (student name/email or quiz title); total reflects the filtered set.
      const search = parseSearch(req.query.search);
      const where = {
        ...(quizId ? { quizId } : {}),
        ...(search
          ? {
              OR: [
                {
                  user: matchAllWords(search, [
                    (f) => ({ firstName: f }),
                    (f) => ({ lastName: f }),
                    (f) => ({ email: f }),
                  ]),
                },
                { quiz: { title: { contains: search, mode: 'insensitive' as const } } },
              ],
            }
          : {}),
      };

      const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 2000, maxLimit: 2000 });
      const [total, quizResults] = await Promise.all([
        prisma.quizResult.count({ where }),
        prisma.quizResult.findMany({
        where,
        skip,
        take: limit,
        include: {
          user: {
            select: {
              id: true,
              email: true,
              firstName: true,
              lastName: true,
            },
          },
          quiz: {
            select: {
              title: true,
              category: true,
              maxScore: true,
            },
          },
        },
        orderBy: [{ completedAt: 'desc' }, { id: 'asc' }],
        }),
      ]);

      // The stored classification is a JSON blob holding the student's raw answers and AI text.
      // The list only needs the label; full detail is served by GET /quiz-results/:id (access logged).
      const summaries = quizResults.map((r) => ({
        ...r,
        classification: parseStoredClassification(r.classification).classification,
      }));

      res.status(200).json({ quizResults: summaries, total, page, limit });
    } catch (error) {
      console.error('Error fetching quiz results:', error);
      res.status(500).json({ error: 'Failed to fetch quiz results' });
    }
  }
);

/**
 * GET /api/admin/quiz-results/:id
 * Retrieves detailed quiz submission with quiz questions and user info.
 */
router.get(
  '/quiz-results/:id',
  authenticateJWT,
  authorizeRoles('ADMIN'),
  async (req: Request, res: Response) => {
    try {
      const id = req.params.id as string;
      const quizResult = await prisma.quizResult.findUnique({
        where: { id },
        include: {
          user: {
            select: {
              id: true,
              email: true,
              firstName: true,
              lastName: true,
            },
          },
          quiz: {
            include: {
              questions: {
                include: {
                  options: true,
                },
                orderBy: { index: 'asc' },
              },
            },
          },
          feedback: true,
        },
      });

      if (!quizResult) {
        return res.status(404).json({ error: 'Quiz result not found' });
      }

      // Audit trail for access to a student's raw answers: ids only, never the answers.
      logAuditEvent({
        actorId: (req as AuthenticatedRequest).user?.sub ?? null,
        action: 'ADMIN_VIEW_QUIZ_RESULT_ANSWERS',
        targetEntity: 'QuizResult',
        targetId: quizResult.id,
        ipAddress: req.ip || null,
        details: { studentId: quizResult.userId },
      });

      res.status(200).json({ quizResult });
    } catch (error) {
      console.error('Error fetching quiz result details:', error);
      res.status(500).json({ error: 'Failed to fetch quiz result details' });
    }
  }
);

/**
 * The moderation queue: everything that still needs an admin decision.
 *  - FLAGGED (crisis match, AI flag, reported reply) and PENDING (held because the
 *    AI review did not run) notes and replies;
 *  - notes still up after a user report (isReported, APPROVED);
 *  - REJECTED items until an admin has rejected them here. Automatic rejections stay
 *    listed so an admin can restore a false positive; an admin's own REJECT (in the
 *    moderation log) takes the item off the queue.
 * The list and the counter on the console both use this, so they cannot disagree.
 */
async function moderationQueueWhere() {
  const [rejectedNotes, rejectedReplies] = await Promise.all([
    prisma.talkNote.findMany({ where: { status: TalkStatus.REJECTED }, select: { id: true } }),
    prisma.talkReply.findMany({ where: { status: TalkStatus.REJECTED }, select: { id: true } }),
  ]);
  const rejectedIds = [...rejectedNotes, ...rejectedReplies].map((r) => r.id);
  const resolved = rejectedIds.length
    ? await prisma.adminModerationLog.findMany({
        where: { itemId: { in: rejectedIds }, action: 'REJECT' },
        select: { itemId: true },
      })
    : [];
  const resolvedIds = resolved.map((r) => r.itemId).filter((id): id is string => Boolean(id));
  const openStatuses = [TalkStatus.FLAGGED, TalkStatus.PENDING];
  const openRejected = { status: TalkStatus.REJECTED, id: { notIn: resolvedIds } };
  return {
    notes: {
      OR: [
        { status: { in: openStatuses } },
        openRejected,
        // One non-safety report only hides a note for its reporter, so admins must
        // see it before a second report.
        { isReported: true, status: TalkStatus.APPROVED },
      ],
    },
    replies: { OR: [{ status: { in: openStatuses } }, openRejected] },
  };
}

/**
 * GET /api/admin/talk/metrics
 * Calculate AI tokens cost and moderation metrics.
 */
router.get(
  '/talk/metrics',
  authenticateJWT,
  authorizeRoles('ADMIN'),
  async (_req: Request, res: Response) => {
    try {
      const notesTokens = await prisma.talkNote.aggregate({
        _sum: { inputTokens: true, outputTokens: true }
      });
      const repliesTokens = await prisma.talkReply.aggregate({
        _sum: { inputTokens: true, outputTokens: true }
      });

      const totalInput = (notesTokens._sum.inputTokens || 0) + (repliesTokens._sum.inputTokens || 0);
      const totalOutput = (notesTokens._sum.outputTokens || 0) + (repliesTokens._sum.outputTokens || 0);

      // Gemini 2.5 Flash pricing: $0.075 / 1M input, $0.30 / 1M output
      const inputCost = (totalInput / 1000000) * 0.075;
      const outputCost = (totalOutput / 1000000) * 0.30;
      const totalCostUsd = Number((inputCost + outputCost).toFixed(5));

      const totalNotes = await prisma.talkNote.count();
      const totalReplies = await prisma.talkReply.count();
      const queue = await moderationQueueWhere();
      const flaggedNotes = await prisma.talkNote.count({ where: queue.notes });
      const flaggedReplies = await prisma.talkReply.count({ where: queue.replies });
      const totalRooms = await prisma.talkRoom.count();

      res.status(200).json({
        totalCostUsd,
        totalInput,
        totalOutput,
        totalNotes,
        totalReplies,
        flaggedNotes,
        flaggedReplies,
        totalRooms
      });
    } catch (error) {
      console.error('Error fetching talk metrics:', error);
      res.status(500).json({ error: 'Failed to fetch talk metrics' });
    }
  }
);

/**
 * GET /api/admin/talk/rooms
 * List all talk rooms.
 */
router.get(
  '/talk/rooms',
  authenticateJWT,
  authorizeRoles('ADMIN'),
  async (_req: Request, res: Response) => {
    try {
      const rooms = await prisma.talkRoom.findMany({
        include: {
          _count: { select: { notes: true } }
        },
        orderBy: { createdAt: 'desc' }
      });
      res.status(200).json({ rooms });
    } catch (error) {
      console.error('Error fetching talk rooms:', error);
      res.status(500).json({ error: 'Failed to fetch talk rooms' });
    }
  }
);

/**
 * POST /api/admin/talk/rooms
 * Create a new talk room.
 */
router.post(
  '/talk/rooms',
  authenticateJWT,
  authorizeRoles('ADMIN'),
  async (req: Request, res: Response) => {
    try {
      const { name, description } = (req.body || {}) as { name: string; description?: string };
      if (!name || name.trim().length === 0) {
        res.status(400).json({ error: 'Room name is required' });
        return;
      }

      const room = await prisma.talkRoom.create({
        data: {
          name: name.trim(),
          description: description?.trim()
        }
      });
      res.status(201).json({ room });
    } catch (error) {
      console.error('Error creating talk room:', error);
      res.status(500).json({ error: 'Failed to create talk room' });
    }
  }
);

/**
 * PUT /api/admin/talk/rooms/:roomId
 * Toggle isActive state.
 */
router.put(
  '/talk/rooms/:roomId',
  authenticateJWT,
  authorizeRoles('ADMIN'),
  async (req: Request, res: Response) => {
    try {
      const { isActive } = (req.body || {}) as { isActive: boolean };
      const room = await prisma.talkRoom.update({
        where: { id: req.params.roomId as string },
        data: { isActive: !!isActive }
      });
      res.status(200).json({ room });
    } catch (error: any) {
      if (error?.code === 'P2025') {
        res.status(404).json({ error: 'Talk room not found' });
        return;
      }
      console.error('Error updating talk room:', error);
      res.status(500).json({ error: 'Failed to update talk room' });
    }
  }
);

/**
 * DELETE /api/admin/talk/rooms/:roomId
 * Delete a talk room.
 */
router.delete(
  '/talk/rooms/:roomId',
  authenticateJWT,
  authorizeRoles('ADMIN'),
  async (req: Request, res: Response) => {
    try {
      await prisma.talkRoom.delete({
        where: { id: req.params.roomId as string }
      });
      res.status(200).json({ success: true });
    } catch (error: any) {
      if (error?.code === 'P2025') {
        res.status(404).json({ error: 'Talk room not found' });
        return;
      }
      console.error('Error deleting talk room:', error);
      res.status(500).json({ error: 'Failed to delete talk room' });
    }
  }
);

/**
 * GET /api/admin/talk/flagged
 * Retrieve flagged notes and replies.
 */
router.get(
  '/talk/flagged',
  authenticateJWT,
  authorizeRoles('ADMIN'),
  async (_req: Request, res: Response) => {
    try {
      const queue = await moderationQueueWhere();
      const flaggedNotes = await prisma.talkNote.findMany({
        where: queue.notes,
        include: { room: true },
        orderBy: { createdAt: 'desc' }
      });

      const flaggedReplies = await prisma.talkReply.findMany({
        where: queue.replies,
        include: { note: { include: { room: true } } },
        orderBy: { createdAt: 'desc' }
      });

      // isCrisis per item, so the console can mark crisis posts and ask for an
      // outreach note before approving. Same signals as the approval check.
      const [crisisNotes, crisisReplies] = await Promise.all([
        crisisFlaggedIds('TalkNote', flaggedNotes),
        crisisFlaggedIds('TalkReply', flaggedReplies),
      ]);

      res.status(200).json({
        flaggedNotes: flaggedNotes.map((n) => ({ ...n, isCrisis: crisisNotes.has(n.id) })),
        flaggedReplies: flaggedReplies.map((r) => ({ ...r, isCrisis: crisisReplies.has(r.id) })),
      });
    } catch (error) {
      console.error('Error fetching flagged content:', error);
      res.status(500).json({ error: 'Failed to fetch flagged content' });
    }
  }
);

const escalateSchema = z.object({
  kind: z.enum(['crisis', 'counselor']),
  note: z.string().trim().max(1000).optional(),
});

// Each escalation sends an email to the team, so cap how many one admin can
// fire off. Keyed by admin id, falling back to IP.
const escalateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  validate: false,
  keyGenerator: (req) => req.user?.sub || req.ip || 'unknown',
  message: { error: 'Too many escalations, please try again in a few minutes' },
});

/**
 * POST /api/admin/talk/:id/escalate
 * Record that an admin escalated a TalkMindly post (crisis or counselor team),
 * write an audit row and email CONTACT_NOTIFY_TO with the post id, kind and the
 * admin's note. The email never contains the post text or who wrote it.
 */
router.post(
  '/talk/:id/escalate',
  authenticateJWT,
  authorizeRoles('ADMIN', 'SUPER_ADMIN'),
  escalateLimiter,
  async (req: Request, res: Response) => {
    try {
      const parsed = escalateSchema.safeParse(req.body || {});
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid escalation: kind must be "crisis" or "counselor" and note at most 1000 characters' });
        return;
      }
      const { kind, note } = parsed.data;
      const id = req.params.id as string;

      let entity: 'TalkNote' | 'TalkReply' = 'TalkNote';
      const talkNote = await prisma.talkNote.findUnique({ where: { id }, select: { id: true } });
      if (!talkNote) {
        const reply = await prisma.talkReply.findUnique({ where: { id }, select: { id: true } });
        if (!reply) {
          res.status(404).json({ error: 'Post not found' });
          return;
        }
        entity = 'TalkReply';
      }

      const audit = await prisma.auditLog.create({
        data: {
          actorId: req.user!.sub,
          action: TALK_ESCALATE_ACTIONS[kind],
          targetEntity: entity,
          targetId: id,
          ipAddress: req.ip || null,
          details: { kind, note: note || null },
        },
      });

      await appendModerationLog({
        itemType: entity === 'TalkNote' ? 'NOTE' : 'REPLY',
        itemId: id,
        action: kind === 'crisis' ? 'ESCALATE_CRISIS' : 'ESCALATE_COUNSELOR',
        actorId: req.user!.sub,
        hasNote: Boolean(note),
      });

      const emailed = await sendEscalationEmail({ postId: id, kind, note });

      res.status(201).json({ success: true, escalation: { id: audit.id, kind, createdAt: audit.createdAt }, emailed });
    } catch (error) {
      console.error('Error escalating talk post:', error);
      res.status(500).json({ error: 'Failed to escalate post' });
    }
  }
);

/**
 * GET /api/admin/talk/:id/escalations
 * Audit rows for one TalkMindly post: admin escalations and the automatic
 * crisis-flag notification.
 */
router.get(
  '/talk/:id/escalations',
  authenticateJWT,
  authorizeRoles('ADMIN', 'SUPER_ADMIN'),
  async (req: Request, res: Response) => {
    try {
      const rows = await prisma.auditLog.findMany({
        where: {
          targetId: req.params.id as string,
          action: { in: [...Object.values(TALK_ESCALATE_ACTIONS), TALK_AUTO_FLAG_ACTION, TALK_CRISIS_APPROVE_ACTION, TALK_CRISIS_AUTHOR_DELETED_ACTION] },
        },
        orderBy: { createdAt: 'desc' },
        take: 100,
        include: { actor: { select: { firstName: true, lastName: true } } },
      });
      res.status(200).json({
        escalations: rows.map((r) => {
          const d = (r.details || {}) as { kind?: string; note?: string | null; source?: string; outreachNote?: string };
          return {
            id: r.id,
            action: r.action,
            kind: d.kind ?? (r.action === TALK_AUTO_FLAG_ACTION ? 'auto' : r.action === TALK_CRISIS_APPROVE_ACTION ? 'approved' : r.action === TALK_CRISIS_AUTHOR_DELETED_ACTION ? 'author_deleted' : null),
            note: d.note ?? d.outreachNote ?? null,
            actorId: r.actorId,
            actorName: r.actor ? `${r.actor.firstName} ${r.actor.lastName}`.trim() : null,
            createdAt: r.createdAt,
          };
        }),
      });
    } catch (error) {
      console.error('Error fetching talk escalations:', error);
      res.status(500).json({ error: 'Failed to fetch escalations' });
    }
  }
);

/**
 * POST /api/admin/talk/flagged/:type/:id/resolve
 * Resolve action for flagged content.
 */
router.post(
  '/talk/flagged/:type/:id/resolve',
  authenticateJWT,
  authorizeRoles('ADMIN'),
  async (req: Request, res: Response) => {
    try {
      const { type, id } = req.params as { type: 'note' | 'reply'; id: string };
      const { action, outreachNote } = (req.body || {}) as { action: 'APPROVE' | 'REJECT' | 'DELETE'; outreachNote?: unknown };

      if (!['APPROVE', 'REJECT', 'DELETE'].includes(action)) {
        res.status(400).json({ error: 'Invalid resolution action' });
        return;
      }

      // A crisis note its author deleted must never go back on the board.
      if (action === 'APPROVE' && type === 'note') {
        const n = await prisma.talkNote.findUnique({ where: { id }, select: { authorDeletedAt: true } });
        if (n?.authorDeletedAt) {
          res.status(409).json({ error: AUTHOR_DELETED_APPROVE_ERROR, code: 'AUTHOR_DELETED' });
          return;
        }
      }

      // Approving a crisis-flagged post needs the admin's note of the outreach
      // done, stored in the audit log in the same transaction as the approval.
      let crisisAudit: ReturnType<typeof crisisApprovalAudit> | null = null;
      if (action === 'APPROVE' && (type === 'note' || type === 'reply')) {
        const entity = type === 'note' ? 'TalkNote' : 'TalkReply';
        if (await isCrisisFlagged(entity, id)) {
          const note = parseOutreachNote(outreachNote);
          if (!note) {
            res.status(400).json({ error: OUTREACH_NOTE_REQUIRED_ERROR, code: 'OUTREACH_NOTE_REQUIRED' });
            return;
          }
          crisisAudit = crisisApprovalAudit({ actorId: req.user!.sub, entity, id, outreachNote: note, ipAddress: req.ip, via: 'admin/talk/flagged' });
        }
      }

      if (type === 'note') {
        if (action === 'APPROVE') {
          // Clearing isReported is what takes a user-reported note off the queue
          // (same as POST /api/talk/moderation/:type/:itemId/resolve).
          const update = prisma.talkNote.update({
            where: { id },
            data: { status: TalkStatus.APPROVED, moderationReason: null, isReported: false }
          });
          if (crisisAudit) await prisma.$transaction([update, crisisAudit]);
          else await update;
        } else if (action === 'REJECT') {
          await prisma.talkNote.update({
            where: { id },
            data: { status: TalkStatus.REJECTED, isReported: false }
          });
        } else if (action === 'DELETE') {
          await prisma.talkNote.delete({ where: { id } });
        }
      } else if (type === 'reply') {
        if (action === 'APPROVE') {
          const before = await prisma.talkReply.findUnique({ where: { id }, select: { status: true } });
          const update = prisma.talkReply.update({
            where: { id },
            data: { status: TalkStatus.APPROVED, moderationReason: null }
          });
          if (crisisAudit) await prisma.$transaction([update, crisisAudit]);
          else await update;
          // A held reply that just went up notifies the note's author; never a crisis-flagged one.
          if (before && before.status !== TalkStatus.APPROVED && !crisisAudit) void pushTalkReply(id);
        } else if (action === 'REJECT') {
          await prisma.talkReply.update({
            where: { id },
            data: { status: TalkStatus.REJECTED }
          });
        } else if (action === 'DELETE') {
          await prisma.talkReply.delete({ where: { id } });
        }
      } else {
        res.status(400).json({ error: 'Invalid content type' });
        return;
      }

      await appendModerationLog({
        itemType: type === 'note' ? 'NOTE' : 'REPLY',
        itemId: id,
        action,
        actorId: req.user!.sub,
        hasNote: Boolean(crisisAudit),
      });

      res.status(200).json({ success: true });
    } catch (error) {
      console.error('Error resolving flagged content:', error);
      res.status(500).json({ error: 'Failed to resolve flagged content' });
    }
  }
);

/**
 * =========================================================================
 * Access Control Management: Allowed University Domains & Bypass Emails
 * =========================================================================
 */

/**
 * GET /api/admin/access-control
 * Fetches all allowed domains and bypass emails.
 */
router.get(
  '/access-control',
  authenticateJWT,
  authorizeRoles('ADMIN', 'SUPER_ADMIN'),
  async (_req: Request, res: Response) => {
    try {
      const [domains, bypassEmails] = await Promise.all([
        getAllowedDomains(),
        getBypassEmails(),
      ]);
      res.status(200).json({
        success: true,
        domains,
        bypassEmails,
      });
    } catch (error) {
      console.error('Error fetching access control data:', error);
      res.status(500).json({ error: 'Failed to fetch access control data' });
    }
  }
);

/**
 * POST /api/admin/access-control/domains
 * Adds a new allowed university domain (e.g. ves.ac.in).
 */
router.post(
  '/access-control/domains',
  authenticateJWT,
  authorizeRoles('ADMIN', 'SUPER_ADMIN'),
  async (req: Request, res: Response) => {
    try {
      const { domain, name } = req.body || {};
      if (!domain || typeof domain !== 'string') {
        res.status(400).json({ error: 'A valid domain is required' });
        return;
      }
      const item = await addAllowedDomain(domain, name);
      res.status(201).json({
        success: true,
        domain: item,
      });
    } catch (error: any) {
      console.error('Error adding allowed domain:', error);
      res.status(400).json({ error: error?.message || 'Failed to add allowed domain' });
    }
  }
);

/**
 * DELETE /api/admin/access-control/domains/:id
 * Removes an allowed university domain.
 */
router.delete(
  '/access-control/domains/:id',
  authenticateJWT,
  authorizeRoles('ADMIN', 'SUPER_ADMIN'),
  async (req: Request, res: Response) => {
    try {
      const id = String(req.params.id);
      const success = await deleteAllowedDomain(id);
      res.status(200).json({ success });
    } catch (error) {
      console.error('Error deleting allowed domain:', error);
      res.status(500).json({ error: 'Failed to delete allowed domain' });
    }
  }
);

/**
 * POST /api/admin/access-control/bypass-emails
 * Adds a new bypass student email (e.g. user@example.com).
 */
router.post(
  '/access-control/bypass-emails',
  authenticateJWT,
  authorizeRoles('ADMIN', 'SUPER_ADMIN'),
  async (req: Request, res: Response) => {
    try {
      const { email, note } = req.body || {};
      if (!email || typeof email !== 'string') {
        res.status(400).json({ error: 'A valid email is required' });
        return;
      }
      const item = await addBypassEmail(email, note);
      res.status(201).json({
        success: true,
        bypassEmail: item,
      });
    } catch (error: any) {
      console.error('Error adding bypass email:', error?.message || error);
      const status = error instanceof BypassPersistError ? 503 : 400;
      res.status(status).json({ error: error?.message || 'Failed to add bypass email' });
    }
  }
);

/**
 * DELETE /api/admin/access-control/bypass-emails/:id
 * Removes a bypass student email.
 */
router.delete(
  '/access-control/bypass-emails/:id',
  authenticateJWT,
  authorizeRoles('ADMIN', 'SUPER_ADMIN'),
  async (req: Request, res: Response) => {
    try {
      const id = String(req.params.id);
      const success = await deleteBypassEmail(id);
      res.status(200).json({ success });
    } catch (error) {
      console.error('Error deleting bypass email:', error);
      res.status(500).json({ error: 'Failed to delete bypass email' });
    }
  }
);


/**
 * POST /api/admin/access-control/check
 * Diagnostic tool for testing if an email has university eligibility.
 */
router.post(
  '/access-control/check',
  authenticateJWT,
  authorizeRoles('ADMIN', 'SUPER_ADMIN'),
  async (req: Request, res: Response) => {
    try {
      const { email } = req.body || {};
      if (!email || typeof email !== 'string') {
        res.status(400).json({ error: 'An email is required to check' });
        return;
      }
      const result = await isStudentEligible(email);
      res.status(200).json(result);
    } catch (error) {
      console.error('Error checking eligibility:', error);
      res.status(500).json({ error: 'Failed to evaluate eligibility' });
    }
  }
);

/**
 * GET /api/admin/sessions/:id/flags
 * Counselor risk-flag audit rows for one counselor session, newest first.
 */
router.get(
  '/sessions/:id/flags',
  authenticateJWT,
  authorizeRoles('ADMIN', 'SUPER_ADMIN'),
  async (req: Request, res: Response) => {
    try {
      const rows = await prisma.auditLog.findMany({
        where: { targetId: req.params.id as string, action: COUNSELOR_RISK_FLAG_ACTION },
        orderBy: { createdAt: 'desc' },
        take: 100,
        include: { actor: { select: { firstName: true, lastName: true } } },
      });
      res.status(200).json({
        flags: rows.map((r) => ({
          id: r.id,
          action: r.action,
          note: ((r.details || {}) as { note?: string | null }).note ?? null,
          actorId: r.actorId,
          actorName: r.actor ? `${r.actor.firstName} ${r.actor.lastName}`.trim() : null,
          createdAt: r.createdAt,
        })),
      });
    } catch (error) {
      console.error('Error fetching session flags:', error);
      res.status(500).json({ error: 'Failed to fetch flags' });
    }
  }
);

export default router;

