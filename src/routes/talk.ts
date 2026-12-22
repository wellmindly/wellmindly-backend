import { Router, Request, Response } from 'express';
import { authenticateJWT, authorizeRoles } from '../utils/jwt';
import { evaluateContentSafety } from '../utils/ai';
import { detectCrisis } from '../lib/crisisDetection';
import { containsProfanity } from '../lib/profanity';
import prisma from '../lib/prisma';
import { pushTalkReply } from '../services/talkPushes';
import { equalsIgnoreCase } from '../lib/emailMatch';
import { TalkStatus, ReactionType } from '../generated/prisma/enums';
import { notifyAutoCrisisFlag, notifyUnsavedCrisis, notifyProfileCrisis } from '../services/talkEscalation';
import { validateNickname } from '../lib/nickname';
import { isValidTalkAvatar, safeTalkAvatar, prepareBio } from '../lib/talkProfile';
import {
  isSafetyReason,
  isCrisisFlagged,
  crisisFlaggedIds,
  parseOutreachNote,
  crisisApprovalAudit,
  OUTREACH_NOTE_REQUIRED_ERROR,
  AUTHOR_DELETED_APPROVE_ERROR,
} from '../services/talkModeration';
import { TALK_CRISIS_AUTHOR_DELETED_ACTION, AUTHOR_DELETED_CRISIS_RETENTION_DAYS } from '../services/talkRetention';
import { blockedAuthorIds, type BlockView } from '../services/talkBlocks';

const router = Router();

const isAdminRole = (role?: string) => role === 'ADMIN' || role === 'SUPER_ADMIN';

export const NOTE_MAX_CHARS = 280;
export const REPLY_MAX_CHARS = 500;
// A crisis note is kept (flagged, visible to nobody else) even when it is over
// the normal cap, so the team reads what the student wrote. Beyond this it is cut.
const CRISIS_STORE_MAX_CHARS = 4000;
const REPORT_HIDE_THRESHOLD = 2;

type PreparedContent = { ok: true; content: string } | { ok: false; error: string };

// Crisis detection runs BEFORE the profanity filter and the size cap. A student
// who swears, or writes a long message, while saying they want to die must reach
// the crisis path (flag + support message), never a "keep it friendly" or a
// "too long" rejection.
function prepareContent(raw: unknown, max: number, tooLongMessage: string): PreparedContent {
  if (typeof raw !== 'string' || raw.trim().length === 0) return { ok: false, error: 'Content cannot be empty' };
  if (detectCrisis(raw).isCrisis) return { ok: true, content: raw.slice(0, CRISIS_STORE_MAX_CHARS) };
  if (containsProfanity(raw)) {
    return { ok: false, error: 'Please keep your message friendly and supportive. Profanity or explicit content is not allowed.' };
  }
  if (raw.length > max) return { ok: false, error: tooLongMessage };
  return { ok: true, content: raw };
}

// Error responses for a post that could not be saved still carry the crisis
// signal when the text was a crisis, so the student sees the helplines modal
// (TalkMindlyTab reads err.response.data.isCrisis and .reason) instead of only
// "set up your profile" or "failed to post".
const CRISIS_ERROR_REASON =
  "It sounds like you're going through something really hard. Your message wasn't posted, but you don't have to wait for the board: the people on the next page can talk to you today.";
function sendTalkError(res: Response, status: number, error: string, raw: unknown, userId?: string): void {
  const body: { error: string; isCrisis?: true; reason?: string; message?: string } = { error };
  if (detectCrisis(crisisProbe(raw)).isCrisis) {
    body.isCrisis = true;
    body.reason = CRISIS_ERROR_REASON;
    body.message = CRISIS_ERROR_REASON;
    // Nothing was saved, so there is no post id: alert the team that a crisis
    // submission was lost (once per student per hour, no post text in the email).
    if (userId) void notifyUnsavedCrisis({ userId });
  }
  res.status(status).json(body);
}
// A body like {"content": ["I want to die"]} is not a valid post, but the words
// are still a student asking for help: probe the text of non-string values too.
// Recall wins: no depth or item-count cap (the 256kb body limit already bounds
// the work), only a total character budget. Iterative, so depth cannot overflow
// the stack; a seen-set guards against cycles.
const CRISIS_PROBE_MAX_CHARS = 300_000;
function crisisProbe(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  const parts: string[] = [];
  const seen = new Set<object>();
  const stack: unknown[] = [raw];
  let budget = CRISIS_PROBE_MAX_CHARS;
  while (stack.length > 0 && budget > 0) {
    const v = stack.pop();
    if (typeof v === 'string') {
      const piece = v.length > budget ? v.slice(0, budget) : v;
      parts.push(piece);
      budget -= piece.length + 1;
    } else if (v && typeof v === 'object') {
      if (seen.has(v as object)) continue;
      seen.add(v as object);
      const children = Array.isArray(v) ? v : Object.values(v as object);
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
    }
  }
  return parts.join(' ');
}

function cleanReason(raw: unknown): string | null {
  return typeof raw === 'string' && raw.trim() ? raw.trim().slice(0, 500) : null;
}

// Nickname changes: User has no "nickname changed at" column and updatedAt moves
// on every unrelated update, so a hard once-a-week rule is not enforceable
// without a migration. This per-instance limiter caps changes instead.
const NICKNAME_CHANGES_PER_DAY = 3;
const nicknameChanges = new Map<string, number[]>();
function nicknameChangeAllowed(userId: string, now = Date.now()): boolean {
  const recent = (nicknameChanges.get(userId) || []).filter((t) => now - t < 24 * 3600_000);
  nicknameChanges.set(userId, recent);
  return recent.length < NICKNAME_CHANGES_PER_DAY;
}
function recordNicknameChange(userId: string, now = Date.now()) {
  nicknameChanges.set(userId, [...(nicknameChanges.get(userId) || []), now]);
}
export function _resetNicknameChangesForTests() {
  nicknameChanges.clear();
}

// TalkMindly is a student peer-support space. Every route needs a token, and
// only students (plus admins, who moderate) may use it: a counselor or a
// university account could otherwise read every peer post and reply.
// Admin-only routes below still apply their own ADMIN check on top of this.
router.use(authenticateJWT, authorizeRoles('STUDENT', 'ADMIN', 'SUPER_ADMIN'));

async function moderateBeforeCreate(content: string): Promise<{
  status: TalkStatus;
  moderationReason: string | null;
  isCrisis: boolean;
  inputTokens: number;
  outputTokens: number;
}> {
  try {
    const safety = await evaluateContentSafety(content);
    if (safety.isCrisis) {
      return {
        status: TalkStatus.FLAGGED,
        moderationReason: safety.reason || 'Safety alert: Crisis content detected. Pending clinical team review.',
        isCrisis: true,
        inputTokens: safety.inputTokens,
        outputTokens: safety.outputTokens,
      };
    }
    if (safety.aiUnavailable) {
      // Fail safe: the semantic safety check did not run, so do not publish unreviewed.
      // Held as PENDING, which the admin moderation queue already lists.
      return {
        status: TalkStatus.PENDING,
        moderationReason: 'Automated safety review was unavailable. Held for manual review.',
        isCrisis: false,
        inputTokens: safety.inputTokens,
        outputTokens: safety.outputTokens,
      };
    }
    if (!safety.isSafe) {
      return {
        status: TalkStatus.REJECTED,
        moderationReason: safety.reason || 'Content violates community safety guidelines.',
        isCrisis: false,
        inputTokens: safety.inputTokens,
        outputTokens: safety.outputTokens,
      };
    }
    return {
      status: TalkStatus.APPROVED,
      moderationReason: null,
      isCrisis: false,
      inputTokens: safety.inputTokens,
      outputTokens: safety.outputTokens,
    };
  } catch (err) {
    console.error('[moderateBeforeCreate] error:', err);
    // Fail safe, never open: the deterministic detector stands on its own,
    // and anything else is held for a human instead of being published.
    if (detectCrisis(content).isCrisis) {
      return {
        status: TalkStatus.FLAGGED,
        moderationReason: 'Safety alert: Crisis content detected. Pending clinical team review.',
        isCrisis: true,
        inputTokens: 0,
        outputTokens: 0,
      };
    }
    return {
      status: TalkStatus.PENDING,
      moderationReason: 'Automated safety review failed. Held for manual review.',
      isCrisis: false,
      inputTokens: 0,
      outputTokens: 0,
    };
  }
}

// ==========================================
// 1. TalkRooms Management
// ==========================================

// GET /rooms - Fetch all active rooms
router.get('/rooms', authenticateJWT, async (req: Request, res: Response) => {
  try {
    const rooms = await prisma.talkRoom.findMany({
      where: { isActive: true },
      orderBy: { name: 'asc' },
    });
    res.status(200).json(rooms);
  } catch (err) {
    console.error('Error fetching rooms:', err);
    res.status(500).json({ error: 'Failed to fetch rooms' });
  }
});

// POST /rooms - Create a new TalkRoom (Admin only)
router.post('/rooms', authenticateJWT, authorizeRoles('ADMIN'), async (req: Request, res: Response) => {
  try {
    const { name, description } = req.body as { name?: string; description?: string };
    if (!name || name.trim().length === 0) {
      res.status(400).json({ error: 'Room name is required' });
      return;
    }

    const room = await prisma.talkRoom.create({
      data: {
        name: name.trim(),
        description: description?.trim() || null,
        isActive: true,
      },
    });

    res.status(201).json({ success: true, room });
  } catch (err) {
    console.error('Error creating room:', err);
    res.status(500).json({ error: 'Failed to create room' });
  }
});

// DELETE /rooms/:id - Delete / Deactivate a TalkRoom (Admin only)
router.delete('/rooms/:id', authenticateJWT, authorizeRoles('ADMIN'), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    await prisma.talkRoom.delete({
      where: { id: id as string },
    });
    res.status(200).json({ success: true });
  } catch (err: any) {
    if (err?.code === 'P2025') {
      res.status(404).json({ error: 'Room not found' });
      return;
    }
    console.error('Error deleting room:', err);
    res.status(500).json({ error: 'Failed to delete room' });
  }
});

// GET /profile - Fetch current user's TalkMindly profile state
router.get('/profile', authenticateJWT, async (req: Request, res: Response) => {
  try {
    const userId = req.user?.sub;
    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        talkNickname: true,
        talkAvatar: true,
        talkBio: true,
        talkTermsAccepted: true,
      },
    });

    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    res.status(200).json({ ...user, talkAvatar: user.talkAvatar === null ? null : safeTalkAvatar(user.talkAvatar) });
  } catch (err) {
    console.error('Error fetching Talk profile:', err);
    res.status(500).json({ error: 'Failed to fetch profile' });
  }
});

// POST /profile - Set up or update TalkMindly profile
router.post('/profile', authenticateJWT, async (req: Request, res: Response) => {
  try {
    const userId = req.user?.sub;
    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const { nickname, avatar, bio, acceptTerms } = req.body as {
      nickname?: string;
      avatar?: string;
      bio?: string;
      acceptTerms?: boolean;
    };

    if (
      (nickname !== undefined && typeof nickname !== 'string') ||
      (avatar !== undefined && typeof avatar !== 'string') ||
      (bio !== undefined && bio !== null && typeof bio !== 'string') ||
      (acceptTerms !== undefined && typeof acceptTerms !== 'boolean')
    ) {
      res.status(400).json({ error: 'Invalid profile fields' });
      return;
    }

    if (avatar && !isValidTalkAvatar(avatar)) {
      res.status(400).json({ error: 'Invalid avatar' });
      return;
    }
    let preparedBio: ReturnType<typeof prepareBio> | undefined;
    if (bio !== undefined) {
      preparedBio = prepareBio(bio);
      if (!preparedBio.ok) {
        res.status(400).json({ error: preparedBio.error });
        return;
      }
      // Alert as soon as the text is read, so a later 400/404 cannot swallow it.
      if (preparedBio.isCrisis) void notifyProfileCrisis({ userId });
    }

    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    let newNickname: string | null = null;
    if (nickname) {
      const checked = validateNickname(nickname);
      if (!checked.ok) {
        res.status(400).json({ error: checked.error });
        return;
      }
      if (checked.value !== user.talkNickname) {
        const existing = await prisma.user.findFirst({
          where: { talkNickname: equalsIgnoreCase(checked.value), NOT: { id: userId } },
          select: { id: true },
        });
        if (existing) {
          res.status(400).json({ error: 'This nickname is already taken by another peer' });
          return;
        }
        if (user.talkNickname && !nicknameChangeAllowed(userId)) {
          res.status(429).json({ error: 'You have changed your nickname a few times today. Try again tomorrow.' });
          return;
        }
        newNickname = checked.value;
      }
    }

    const updateData: any = {};
    if (acceptTerms !== undefined) updateData.talkTermsAccepted = acceptTerms;
    if (preparedBio && preparedBio.ok) updateData.talkBio = preparedBio.value;
    if (newNickname) updateData.talkNickname = newNickname;

    if (avatar) {
      // A stored avatar that is not on the allow-list (written before validation) may be replaced once.
      if (user.talkAvatar && isValidTalkAvatar(user.talkAvatar) && !isAdminRole(req.user?.role)) {
        res.status(400).json({ error: 'Avatar can only be set once' });
        return;
      }
      updateData.talkAvatar = avatar;
    }

    const userSelect = {
      talkNickname: true,
      talkAvatar: true,
      talkBio: true,
      talkTermsAccepted: true,
    } as const;
    let updatedUser;
    if (newNickname && user.talkNickname) {
      // A changed nickname also replaces the old one on this student's existing
      // notes and replies: the point of changing it is to stop showing the old one.
      const [u] = await prisma.$transaction([
        prisma.user.update({ where: { id: userId }, data: updateData, select: userSelect }),
        prisma.talkNote.updateMany({ where: { userId }, data: { nickname: newNickname } }),
        prisma.talkReply.updateMany({ where: { userId }, data: { nickname: newNickname } }),
      ]);
      updatedUser = u;
      recordNicknameChange(userId);
    } else {
      updatedUser = await prisma.user.update({ where: { id: userId }, data: updateData, select: userSelect });
    }

    const bioCrisis = preparedBio && preparedBio.ok && preparedBio.isCrisis;
    const shaped = { ...updatedUser, talkAvatar: updatedUser.talkAvatar === null ? null : safeTalkAvatar(updatedUser.talkAvatar) };
    res.status(200).json(
      bioCrisis
        ? {
            ...shaped,
            isCrisis: true,
            message:
              "It sounds like you're going through something really hard. Someone on our team will look at this, but that review is not instant, and we are not an emergency service. If you need help sooner, the people on the next page can talk to you today.",
          }
        : shaped
    );
  } catch (err) {
    console.error('Error updating Talk profile:', err);
    res.status(500).json({ error: 'Failed to update profile' });
  }
});

// POST /rooms (Admin Only) - Create a room
router.post(
  '/rooms',
  authenticateJWT,
  authorizeRoles('ADMIN'),
  async (req: Request, res: Response) => {
    try {
      const { name, description } = req.body as { name: string; description?: string };
      if (!name) {
        res.status(400).json({ error: 'Room name is required' });
        return;
      }

      const existing = await prisma.talkRoom.findUnique({ where: { name } });
      if (existing) {
        res.status(400).json({ error: 'Room with this name already exists' });
        return;
      }

      const room = await prisma.talkRoom.create({
        data: { name, description, isActive: true },
      });
      res.status(201).json(room);
    } catch (err) {
      console.error('Error creating room:', err);
      res.status(500).json({ error: 'Failed to create room' });
    }
  }
);

// PUT /rooms/:roomId (Admin Only) - Toggle/update a room
router.put(
  '/rooms/:roomId',
  authenticateJWT,
  authorizeRoles('ADMIN'),
  async (req: Request, res: Response) => {
    try {
      const { name, description, isActive } = req.body as {
        name?: string;
        description?: string;
        isActive?: boolean;
      };

      const room = await prisma.talkRoom.update({
        where: { id: req.params.roomId as string },
        data: { name, description, isActive },
      });
      res.status(200).json(room);
    } catch (err) {
      console.error('Error updating room:', err);
      res.status(500).json({ error: 'Failed to update room' });
    }
  }
);

// DELETE /rooms/:roomId (Admin Only) - Delete a room
router.delete(
  '/rooms/:roomId',
  authenticateJWT,
  authorizeRoles('ADMIN'),
  async (req: Request, res: Response) => {
    try {
      await prisma.talkRoom.delete({
        where: { id: req.params.roomId as string },
      });
      res.status(200).json({ success: true });
    } catch (err) {
      console.error('Error deleting room:', err);
      res.status(500).json({ error: 'Failed to delete room' });
    }
  }
);

// ==========================================
// 2. TalkNotes & Replies Board
// ==========================================

// GET /me/activity?since=<ISO> - Quiet "someone replied" signal for the caller's own notes.
// Read-only and anonymous: it returns counts and a timestamp per note, never who replied
// (no user id, email, nickname or avatar of any replier). Only APPROVED replies by other
// people on the caller's APPROVED notes count. Queries use the (userId, createdAt) index on
// TalkNote and the (noteId, status, createdAt) index on TalkReply.
const ACTIVITY_NOTE_WINDOW = 100; // most recent own notes considered
const ACTIVITY_MAX_NOTES = 20; // notes returned
const ACTIVITY_PREVIEW_CHARS = 80;
const ACTIVITY_MAX_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;

router.get('/me/activity', authenticateJWT, async (req: Request, res: Response) => {
  try {
    const userId = req.user?.sub;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const floor = new Date(Date.now() - ACTIVITY_MAX_LOOKBACK_MS);
    let since = floor;
    if (req.query.since !== undefined) {
      const raw = typeof req.query.since === 'string' ? req.query.since : '';
      const parsed = new Date(raw);
      if (!raw || Number.isNaN(parsed.getTime())) {
        return res.status(400).json({ error: 'since must be an ISO date' });
      }
      since = parsed < floor ? floor : parsed;
    }

    const notes = await prisma.talkNote.findMany({
      where: { userId, status: TalkStatus.APPROVED, authorDeletedAt: null },
      orderBy: { createdAt: 'desc' },
      take: ACTIVITY_NOTE_WINDOW,
      select: { id: true, roomId: true, content: true, room: { select: { name: true } } },
    });
    if (notes.length === 0) return res.status(200).json({ items: [], total: 0 });

    const blocked = await blockedAuthorIds(userId);
    const grouped = await prisma.talkReply.groupBy({
      by: ['noteId'],
      where: {
        noteId: { in: notes.map((n) => n.id) },
        status: TalkStatus.APPROVED,
        // Not the viewer's own replies, and not those of students they blocked.
        userId: blocked.length > 0 ? { notIn: [userId, ...blocked] } : { not: userId },
        createdAt: { gt: since },
      },
      _count: { _all: true },
      _max: { createdAt: true },
    });
    const byNote = new Map(grouped.map((g) => [g.noteId, g]));

    const items = notes
      .filter((n) => byNote.has(n.id))
      .map((n) => {
        const g = byNote.get(n.id)!;
        return {
          noteId: n.id,
          roomId: n.roomId,
          roomName: n.room.name,
          notePreview: Array.from(n.content).slice(0, ACTIVITY_PREVIEW_CHARS).join(''),
          newReplies: g._count._all,
          lastReplyAt: g._max.createdAt,
        };
      })
      .sort((a, b) => new Date(b.lastReplyAt as Date).getTime() - new Date(a.lastReplyAt as Date).getTime())
      .slice(0, ACTIVITY_MAX_NOTES);

    res.status(200).json({ items, total: items.reduce((sum, i) => sum + i.newReplies, 0) });
  } catch (err) {
    console.error('Error fetching talk activity:', err);
    res.status(500).json({ error: 'Failed to fetch activity' });
  }
});

// GET /rooms/:roomId/notes - Fetch paginated room notes
router.get('/rooms/:roomId/notes', authenticateJWT, async (req: Request, res: Response) => {
  try {
    // Clamped: limit=100000 used to pull every note, reply and reaction in the
    // room in one query, and a non-numeric page produced NaN and a 500.
    const page = Math.max(1, parseInt(req.query.page as string || '1', 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string || '30', 10) || 30));
    const skip = (page - 1) * limit;
    const userId = req.user?.sub;
    const sort = req.query.sort as string || 'recent';

    const orderBy: any = {};
    if (sort === 'interactive') {
      orderBy.meTooCount = 'desc';
    } else {
      orderBy.createdAt = 'desc';
    }

    // Students the viewer blocked: their notes and replies are left out for the viewer only.
    const blocked = await blockedAuthorIds(userId);

    const notes = await prisma.talkNote.findMany({
      where: {
        roomId: req.params.roomId as string,
        // A crisis note its author deleted is kept for the team only.
        authorDeletedAt: null,
        // A note the viewer reported is hidden for them straight away.
        reports: { none: { userId } },
        ...(blocked.length > 0 ? { userId: { notIn: blocked } } : {}),
        OR: [
          { status: TalkStatus.APPROVED },
          { userId: userId }, // Author can see their own flagged/pending notes
        ],
      },
      orderBy,
      skip,
      take: limit,
      select: {
        id: true,
        userId: true,
        nickname: true,
        avatar: true,
        content: true,
        status: true,
        moderationReason: true,
        meTooCount: true,
        createdAt: true,
        replies: {
          where: {
            reports: { none: { userId } },
            ...(blocked.length > 0 ? { userId: { notIn: blocked } } : {}),
            OR: [
              { status: TalkStatus.APPROVED },
              { userId: userId },
            ],
          },
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            userId: true,
            nickname: true,
            avatar: true,
            content: true,
            status: true,
            moderationReason: true,
            createdAt: true,
          },
        },
        reactions: { select: { id: true, userId: true, type: true } },
      },
    });

    const shaped = notes.map((n) => ({
      id: n.id,
      nickname: n.nickname,
      avatar: safeTalkAvatar(n.avatar),
      content: n.content,
      status: n.status,
      moderationReason: n.moderationReason,
      meTooCount: n.meTooCount,
      createdAt: n.createdAt,
      isMine: n.userId === userId,
      replies: n.replies.map((r) => ({
        id: r.id,
        nickname: r.nickname,
        avatar: safeTalkAvatar(r.avatar),
        content: r.content,
        status: r.status,
        moderationReason: r.moderationReason,
        createdAt: r.createdAt,
        isMine: r.userId === userId,
      })),
      reactions: n.reactions.map((x) => ({
        id: x.id,
        type: x.type,
        isMine: x.userId === userId,
      })),
    }));

    res.status(200).json(shaped);
  } catch (err) {
    console.error('Error fetching notes:', err);
    res.status(500).json({ error: 'Failed to fetch notes' });
  }
});

// POST /rooms/:roomId/notes - Submit a new note
router.post('/rooms/:roomId/notes', authenticateJWT, async (req: Request, res: Response) => {
  try {
    const userId = req.user?.sub;
    if (!userId) {
      res.status(401).json({ error: 'User ID missing' });
      return;
    }

    const prepared = prepareContent(
      (req.body as { content?: unknown })?.content,
      NOTE_MAX_CHARS,
      `Content exceeds ${NOTE_MAX_CHARS} characters limit`,
    );
    if (!prepared.ok) {
      sendTalkError(res, 400, prepared.error, (req.body as { content?: unknown })?.content, userId);
      return;
    }
    const content = prepared.content;

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        talkTermsAccepted: true,
        talkNickname: true,
        talkAvatar: true,
      }
    });

    if (!user || !user.talkTermsAccepted || !user.talkNickname) {
      sendTalkError(res, 400, 'You must accept the terms and set up your peer profile before posting', content, userId);
      return;
    }

    // Checked before moderation (which is a paid AI call) and before the
    // insert, where an unknown room used to surface as a 500 from the FK.
    const room = await prisma.talkRoom.findUnique({ where: { id: req.params.roomId as string } });
    if (!room || !room.isActive) {
      sendTalkError(res, 404, 'Room not found', content, userId);
      return;
    }

    // Moderate before create
    const moderation = await moderateBeforeCreate(content);

    const note = await prisma.talkNote.create({
      data: {
        roomId: req.params.roomId as string,
        userId,
        nickname: user.talkNickname,
        avatar: safeTalkAvatar(user.talkAvatar),
        content,
        status: moderation.status,
        moderationReason: moderation.moderationReason,
        isReported: moderation.isCrisis,
        inputTokens: moderation.inputTokens,
        outputTokens: moderation.outputTokens,
      },
      select: {
        id: true,
        userId: true,
        nickname: true,
        avatar: true,
        content: true,
        status: true,
        moderationReason: true,
        meTooCount: true,
        createdAt: true,
        replies: {
          select: {
            id: true,
            userId: true,
            nickname: true,
            avatar: true,
            content: true,
            status: true,
            moderationReason: true,
            createdAt: true,
          },
        },
        reactions: { select: { id: true, userId: true, type: true } },
      },
    });

    // Email the team once, so a crisis post is seen without anyone watching the
    // console. Not awaited: it never throws and must not slow the student down.
    if (moderation.isCrisis) void notifyAutoCrisisFlag({ entity: 'TalkNote', postId: note.id, flaggedAt: note.createdAt });

    const shapedNote = {
      id: note.id,
      nickname: note.nickname,
      avatar: safeTalkAvatar(note.avatar),
      content: note.content,
      status: note.status,
      moderationReason: note.moderationReason,
      meTooCount: note.meTooCount,
      createdAt: note.createdAt,
      isMine: note.userId === userId,
      replies: note.replies.map((r) => ({
        id: r.id,
        nickname: r.nickname,
        avatar: safeTalkAvatar(r.avatar),
        content: r.content,
        status: r.status,
        moderationReason: r.moderationReason,
        createdAt: r.createdAt,
        isMine: r.userId === userId,
      })),
      reactions: note.reactions.map((x) => ({
        id: x.id,
        type: x.type,
        isMine: x.userId === userId,
      })),
    };

    const message = moderation.isCrisis
      ? "What you wrote has been kept off the board for now, and someone on our team will read it. That review is not instant, and we are not an emergency service - so if you need help sooner, the people on the next page can talk to you today."
      : moderation.status === TalkStatus.REJECTED
        ? "That one hasn't gone up on the board. It's on your screen with a note about why, and nobody else can see it."
        : moderation.status === TalkStatus.PENDING
          ? "Your note is saved and waiting for a quick review before it goes up on the board."
          : "Note dropped on the wall successfully.";

    res.status(201).json({
      note: shapedNote,
      isCrisis: moderation.isCrisis,
      message,
    });
  } catch (err) {
    console.error('Error creating note:', err);
    sendTalkError(res, 500, 'Failed to drop note', (req.body as { content?: unknown })?.content, req.user?.sub);
  }
});

// POST /notes/:noteId/replies - Submit threaded reply
router.post('/notes/:noteId/replies', authenticateJWT, async (req: Request, res: Response) => {
  try {
    const userId = req.user?.sub;
    if (!userId) {
      res.status(401).json({ error: 'User ID missing' });
      return;
    }

    const prepared = prepareContent(
      (req.body as { content?: unknown })?.content,
      REPLY_MAX_CHARS,
      `Reply exceeds ${REPLY_MAX_CHARS} characters limit`,
    );
    if (!prepared.ok) {
      sendTalkError(res, 400, prepared.error, (req.body as { content?: unknown })?.content, userId);
      return;
    }
    const content = prepared.content;

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        talkTermsAccepted: true,
        talkNickname: true,
        talkAvatar: true,
      }
    });

    if (!user || !user.talkTermsAccepted || !user.talkNickname) {
      sendTalkError(res, 400, 'You must accept the terms and set up your peer profile before replying', content, userId);
      return;
    }

    // Only a visible note can be replied to: an approved one, or the replier's
    // own pending/flagged note. Unknown ids used to 500 on the FK.
    const parentNote = await prisma.talkNote.findUnique({ where: { id: req.params.noteId as string } });
    if (!parentNote || parentNote.authorDeletedAt || (parentNote.status !== TalkStatus.APPROVED && parentNote.userId !== userId)) {
      sendTalkError(res, 404, 'Note not found', content, userId);
      return;
    }

    // Moderate before create
    const moderation = await moderateBeforeCreate(content);

    const reply = await prisma.talkReply.create({
      data: {
        noteId: req.params.noteId as string,
        userId,
        nickname: user.talkNickname,
        avatar: safeTalkAvatar(user.talkAvatar),
        content,
        status: moderation.status,
        moderationReason: moderation.moderationReason,
        inputTokens: moderation.inputTokens,
        outputTokens: moderation.outputTokens,
      },
      select: {
        id: true,
        userId: true,
        nickname: true,
        avatar: true,
        content: true,
        status: true,
        moderationReason: true,
        createdAt: true,
      },
    });

    if (moderation.isCrisis) {
      await prisma.talkNote.update({
        where: { id: req.params.noteId as string },
        data: { isReported: true },
      });
    }

    if (moderation.isCrisis) void notifyAutoCrisisFlag({ entity: 'TalkReply', postId: reply.id, flaggedAt: reply.createdAt });
    // Published straight away: tell the note's author (batched, never for crisis threads, never throws).
    else if (reply.status === TalkStatus.APPROVED) void pushTalkReply(reply.id);

    const shapedReply = {
      id: reply.id,
      nickname: reply.nickname,
      avatar: safeTalkAvatar(reply.avatar),
      content: reply.content,
      status: reply.status,
      moderationReason: reply.moderationReason,
      createdAt: reply.createdAt,
      isMine: reply.userId === userId,
    };

    const message = moderation.isCrisis
      ? "What you wrote has been kept off the board for now, and someone on our team will read it. That review is not instant, and we are not an emergency service - so if you need help sooner, the people on the next page can talk to you today."
      : moderation.status === TalkStatus.REJECTED
        ? "That one hasn't gone up on the board. It's on your screen with a note about why, and nobody else can see it."
        : moderation.status === TalkStatus.PENDING
          ? "Your reply is saved and waiting for a quick review before it goes up."
          : "Reply added.";

    res.status(201).json({
      reply: shapedReply,
      isCrisis: moderation.isCrisis,
      message,
    });
  } catch (err) {
    console.error('Error creating reply:', err);
    sendTalkError(res, 500, 'Failed to add reply', (req.body as { content?: unknown })?.content, req.user?.sub);
  }
});

// POST /notes/:noteId/react - Toggle reaction
router.post('/notes/:noteId/react', authenticateJWT, async (req: Request, res: Response) => {
  try {
    const userId = req.user?.sub;
    if (!userId) {
      res.status(401).json({ error: 'User ID missing' });
      return;
    }

    const { type } = req.body as { type: string };
    if (!type || !Object.values(ReactionType).includes(type as ReactionType)) {
      res.status(400).json({ error: 'Invalid reaction type' });
      return;
    }

    const reactionType = type as ReactionType;

    const targetNote = await prisma.talkNote.findUnique({ where: { id: req.params.noteId as string } });
    if (!targetNote || targetNote.authorDeletedAt || (targetNote.status !== TalkStatus.APPROVED && targetNote.userId !== userId)) {
      res.status(404).json({ error: 'Note not found' });
      return;
    }

    // Check if user already reacted with this type
    const existing = await prisma.talkReaction.findUnique({
      where: {
        noteId_userId_type: {
          noteId: req.params.noteId as string,
          userId,
          type: reactionType,
        },
      },
    });

    if (existing) {
      // Toggle off - Delete reaction
      await prisma.talkReaction.delete({
        where: { id: existing.id },
      });
      if (reactionType === ReactionType.METOO) {
        await prisma.talkNote.update({
          where: { id: req.params.noteId as string },
          data: { meTooCount: { decrement: 1 } },
        });
      }
      res.status(200).json({ status: 'removed' });
    } else {
      // Toggle on - Create reaction
      await prisma.talkReaction.create({
        data: {
          noteId: req.params.noteId as string,
          userId,
          type: reactionType,
        },
      });
      if (reactionType === ReactionType.METOO) {
        await prisma.talkNote.update({
          where: { id: req.params.noteId as string },
          data: { meTooCount: { increment: 1 } },
        });
      }
      res.status(201).json({ status: 'added' });
    }
  } catch (err) {
    console.error('Error toggling reaction:', err);
    res.status(500).json({ error: 'Failed to update reaction' });
  }
});

// POST /notes/:noteId/report - Flag a note
router.post('/notes/:noteId/report', authenticateJWT, async (req: Request, res: Response) => {
  try {
    const userId = req.user?.sub;
    if (!userId) {
      res.status(401).json({ error: 'User ID missing' });
      return;
    }

    const reason = cleanReason((req.body || {}).reason);

    // Only a note the reporter can see can be reported: an approved one.
    const note = await prisma.talkNote.findUnique({
      where: { id: req.params.noteId as string },
    });

    if (!note || note.status !== TalkStatus.APPROVED || note.authorDeletedAt) {
      res.status(404).json({ error: 'Note not found' });
      return;
    }
    if (note.userId === userId) {
      res.status(400).json({ error: "You can't report your own note. You can delete it instead." });
      return;
    }

    // One report per student per note. Best effort: the table has no unique
    // key on (note, user), so two simultaneous taps could both get through.
    const already = await prisma.talkReport.findFirst({
      where: { noteId: note.id, userId },
      select: { id: true },
    });
    if (!already) {
      await prisma.talkReport.create({ data: { noteId: note.id, userId, reason } });
    }

    const reporters = await prisma.talkReport.findMany({
      where: { noteId: note.id },
      select: { userId: true },
      distinct: ['userId'],
    });
    const hideForAll = reporters.length >= REPORT_HIDE_THRESHOLD || isSafetyReason(reason);

    // Pending review for everyone only at 2 distinct reporters or a safety
    // reason. Otherwise the note stays up for others and is hidden for the reporter.
    await prisma.talkNote.updateMany({
      where: { id: note.id, status: TalkStatus.APPROVED },
      data: hideForAll
        ? { isReported: true, status: TalkStatus.FLAGGED }
        : { isReported: true },
    });

    res.status(200).json({ success: true, hiddenForYou: true });
  } catch (err) {
    console.error('Error reporting note:', err);
    res.status(500).json({ error: 'Failed to report note' });
  }
});

// POST /replies/:replyId/report - Flag a reply
router.post('/replies/:replyId/report', authenticateJWT, async (req: Request, res: Response) => {
  try {
    const userId = req.user?.sub;
    if (!userId) {
      res.status(401).json({ error: 'User ID missing' });
      return;
    }

    const reason = cleanReason((req.body || {}).reason);

    const reply = await prisma.talkReply.findUnique({
      where: { id: req.params.replyId as string },
      include: { note: { select: { status: true, userId: true } } },
    });

    // Only a reply the reporter can see: approved, under a note they can see.
    const noteVisible = reply && (reply.note.status === TalkStatus.APPROVED || reply.note.userId === userId);
    if (!reply || !noteVisible || reply.status !== TalkStatus.APPROVED) {
      res.status(404).json({ error: 'Reply not found' });
      return;
    }
    if (reply.userId === userId) {
      res.status(400).json({ error: "You can't report your own reply. You can delete it instead." });
      return;
    }

    const already = await prisma.talkReport.findFirst({
      where: { replyId: reply.id, userId },
      select: { id: true },
    });
    if (!already) {
      await prisma.talkReport.create({ data: { replyId: reply.id, userId, reason } });
    }

    // Replies have no isReported flag, so a reported reply can only reach the admin
    // queue once flagged. Flag on the first report (as before) so admins see it.
    await prisma.talkReply.updateMany({
      where: { id: reply.id, status: TalkStatus.APPROVED },
      data: { status: TalkStatus.FLAGGED }, // Hide reply for everyone pending review
    });

    res.status(200).json({ success: true, hiddenForYou: true });
  } catch (err) {
    console.error('Error reporting reply:', err);
    res.status(500).json({ error: 'Failed to report reply' });
  }
});

// DELETE /notes/:noteId - Delete user's own note
// ==========================================
// Blocking (Apple guideline 1.2, Google Play UGC policy)
// ==========================================
// Clients never get user ids, so a block is made from a note or reply the student can see and
// resolved to its author here. A block hides that student's notes and replies from the blocker
// only and stops reply pushes from them; moderation and the crisis flow are unaffected.

const blockView = (b: { id: string; nickname: string; avatar: string | null; createdAt: Date }): BlockView => ({
  id: b.id,
  nickname: b.nickname,
  avatar: b.avatar === null ? null : safeTalkAvatar(b.avatar),
  createdAt: b.createdAt,
});

// POST /blocks - Block the author of a note or reply. Body: { noteId } or { replyId }.
router.post('/blocks', authorizeRoles('STUDENT'), async (req: Request, res: Response) => {
  try {
    const userId = req.user?.sub;
    if (!userId) {
      res.status(401).json({ error: 'User ID missing' });
      return;
    }
    const body = (req.body || {}) as { noteId?: unknown; replyId?: unknown };
    const noteId = typeof body.noteId === 'string' && body.noteId ? body.noteId : null;
    const replyId = typeof body.replyId === 'string' && body.replyId ? body.replyId : null;
    if ((noteId ? 1 : 0) + (replyId ? 1 : 0) !== 1) {
      res.status(400).json({ error: 'Send noteId or replyId' });
      return;
    }

    // Only a post the student can see: approved, not withdrawn by its author, under a visible note.
    // Anything else is "not found", so the route cannot be used to probe hidden posts.
    let author: { userId: string; nickname: string; avatar: string | null } | null = null;
    if (noteId) {
      const note = await prisma.talkNote.findUnique({
        where: { id: noteId },
        select: { userId: true, nickname: true, avatar: true, status: true, authorDeletedAt: true },
      });
      if (note && note.status === TalkStatus.APPROVED && !note.authorDeletedAt) author = note;
      else if (note && note.userId === userId) author = note;
    } else if (replyId) {
      const reply = await prisma.talkReply.findUnique({
        where: { id: replyId },
        select: { userId: true, nickname: true, avatar: true, status: true, note: { select: { status: true, authorDeletedAt: true, userId: true } } },
      });
      const noteVisible = reply?.note && !reply.note.authorDeletedAt && (reply.note.status === TalkStatus.APPROVED || reply.note.userId === userId);
      if (reply && noteVisible && reply.status === TalkStatus.APPROVED) author = reply;
      else if (reply && reply.userId === userId) author = reply;
    }
    if (!author) {
      res.status(404).json({ error: noteId ? 'Note not found' : 'Reply not found' });
      return;
    }
    if (author.userId === userId) {
      res.status(400).json({ error: "You can't block yourself." });
      return;
    }

    // Idempotent: blocking someone already blocked returns the existing block (200).
    const existing = await prisma.talkBlock.findUnique({
      where: { blockerId_blockedId: { blockerId: userId, blockedId: author.userId } },
    });
    if (existing) {
      res.status(200).json({ block: blockView(existing) });
      return;
    }
    try {
      const created = await prisma.talkBlock.create({
        data: { blockerId: userId, blockedId: author.userId, nickname: author.nickname, avatar: author.avatar },
      });
      res.status(201).json({ block: blockView(created) });
    } catch (e: any) {
      // Two taps at once: the unique pair makes the second one find the first.
      if (e?.code !== 'P2002') throw e;
      const row = await prisma.talkBlock.findUnique({
        where: { blockerId_blockedId: { blockerId: userId, blockedId: author.userId } },
      });
      res.status(200).json({ block: blockView(row!) });
    }
  } catch (err: any) {
    console.error('Error blocking:', err?.code || err?.name);
    res.status(500).json({ error: 'Failed to block' });
  }
});

// GET /blocks - The student's own blocks, newest first.
router.get('/blocks', authorizeRoles('STUDENT'), async (req: Request, res: Response) => {
  try {
    const userId = req.user?.sub;
    if (!userId) {
      res.status(401).json({ error: 'User ID missing' });
      return;
    }
    const rows = await prisma.talkBlock.findMany({
      where: { blockerId: userId },
      orderBy: { createdAt: 'desc' },
      select: { id: true, nickname: true, avatar: true, createdAt: true },
    });
    res.status(200).json({ blocks: rows.map(blockView) });
  } catch (err: any) {
    console.error('Error listing blocks:', err?.code || err?.name);
    res.status(500).json({ error: 'Failed to load blocks' });
  }
});

// DELETE /blocks/:blockId - Unblock. Idempotent: an unknown or someone else's id changes nothing.
router.delete('/blocks/:blockId', authorizeRoles('STUDENT'), async (req: Request, res: Response) => {
  try {
    const userId = req.user?.sub;
    if (!userId) {
      res.status(401).json({ error: 'User ID missing' });
      return;
    }
    const { count } = await prisma.talkBlock.deleteMany({ where: { id: req.params.blockId as string, blockerId: userId } });
    res.status(200).json({ success: true, removed: count > 0 });
  } catch (err: any) {
    console.error('Error unblocking:', err?.code || err?.name);
    res.status(500).json({ error: 'Failed to unblock' });
  }
});

router.delete('/notes/:noteId', authenticateJWT, async (req: Request, res: Response) => {
  try {
    const userId = req.user?.sub;
    const userRole = req.user?.role;
    if (!userId) {
      res.status(401).json({ error: 'User ID missing' });
      return;
    }

    const note = await prisma.talkNote.findUnique({
      where: { id: req.params.noteId as string },
    });

    if (!note) {
      res.status(404).json({ error: 'Note not found' });
      return;
    }

    if (note.userId !== userId && !isAdminRole(userRole)) {
      res.status(403).json({ error: 'Unauthorized to delete this note' });
      return;
    }

    // Already deleted by its author (kept for the team): gone as far as the author knows.
    if (note.authorDeletedAt && !isAdminRole(userRole)) {
      res.status(404).json({ error: 'Note not found' });
      return;
    }

    // A student deleting their own crisis-flagged note: hide it from everyone
    // (them included) but keep it for the team, who may still be reaching out,
    // then purge it after the retention period. The student sees it as deleted.
    if (note.userId === userId && !isAdminRole(userRole) && (await isCrisisFlagged('TalkNote', note.id))) {
      await prisma.$transaction([
        prisma.talkNote.update({
          where: { id: note.id },
          data: { authorDeletedAt: new Date(), status: TalkStatus.FLAGGED },
        }),
        prisma.auditLog.create({
          data: {
            actorId: userId,
            action: TALK_CRISIS_AUTHOR_DELETED_ACTION,
            targetEntity: 'TalkNote',
            targetId: note.id,
            details: { retentionDays: AUTHOR_DELETED_CRISIS_RETENTION_DAYS },
          },
        }),
      ]);
      res.status(200).json({ success: true });
      return;
    }

    await prisma.talkNote.delete({
      where: { id: req.params.noteId as string },
    });

    res.status(200).json({ success: true });
  } catch (err) {
    console.error('Error deleting note:', err);
    res.status(500).json({ error: 'Failed to delete note' });
  }
});

// DELETE /replies/:replyId - Delete user's own reply
router.delete('/replies/:replyId', authenticateJWT, async (req: Request, res: Response) => {
  try {
    const userId = req.user?.sub;
    const userRole = req.user?.role;
    if (!userId) {
      res.status(401).json({ error: 'User ID missing' });
      return;
    }

    const reply = await prisma.talkReply.findUnique({
      where: { id: req.params.replyId as string },
    });

    if (!reply) {
      res.status(404).json({ error: 'Reply not found' });
      return;
    }

    if (reply.userId !== userId && !isAdminRole(userRole)) {
      res.status(403).json({ error: 'Unauthorized to delete this reply' });
      return;
    }

    await prisma.talkReply.delete({
      where: { id: req.params.replyId as string },
    });

    res.status(200).json({ success: true });
  } catch (err) {
    console.error('Error deleting reply:', err);
    res.status(500).json({ error: 'Failed to delete reply' });
  }
});

// ==========================================
// 3. Admin Moderation Controllers
// ==========================================

// GET /moderation - Retrieve reported/pending items (Admin Only)
router.get(
  '/moderation',
  authenticateJWT,
  authorizeRoles('ADMIN'),
  async (req: Request, res: Response) => {
    try {
      const flaggedNotes = await prisma.talkNote.findMany({
        where: {
          OR: [
            { isReported: true },
            { status: TalkStatus.FLAGGED },
            { status: TalkStatus.PENDING },
            { status: TalkStatus.REJECTED },
          ],
        },
        orderBy: { createdAt: 'desc' },
        include: {
          reports: true,
          room: true,
        },
      });

      const flaggedReplies = await prisma.talkReply.findMany({
        where: {
          OR: [
            { status: TalkStatus.FLAGGED },
            { status: TalkStatus.PENDING },
            { status: TalkStatus.REJECTED },
          ],
        },
        orderBy: { createdAt: 'desc' },
        include: {
          reports: true,
          note: {
            include: { room: true },
          },
        },
      });

      const [crisisNotes, crisisReplies] = await Promise.all([
        crisisFlaggedIds('TalkNote', flaggedNotes),
        crisisFlaggedIds('TalkReply', flaggedReplies),
      ]);

      res.status(200).json({
        notes: flaggedNotes.map((n) => ({ ...n, isCrisis: crisisNotes.has(n.id) })),
        replies: flaggedReplies.map((r) => ({ ...r, isCrisis: crisisReplies.has(r.id) })),
      });
    } catch (err) {
      console.error('Error fetching moderation items:', err);
      res.status(500).json({ error: 'Failed to fetch moderation items' });
    }
  }
);

// POST /moderation/:type/:itemId/resolve (Admin Only) - Approve / Reject reported item
router.post(
  '/moderation/:type/:itemId/resolve',
  authenticateJWT,
  authorizeRoles('ADMIN'),
  async (req: Request, res: Response) => {
    try {
      const { type, itemId } = req.params;
      const { action, outreachNote } = (req.body || {}) as { action: 'approve' | 'reject'; outreachNote?: unknown };

      if (action !== 'approve' && action !== 'reject') {
        res.status(400).json({ error: 'Invalid moderation action' });
        return;
      }
      if (type !== 'note' && type !== 'reply') {
        res.status(400).json({ error: 'Invalid moderation type' });
        return;
      }
      const entity = type === 'note' ? 'TalkNote' : 'TalkReply';
      const id = itemId as string;

      // A crisis note its author deleted must never go back on the board.
      if (action === 'approve' && type === 'note') {
        const n = await prisma.talkNote.findUnique({ where: { id }, select: { authorDeletedAt: true } });
        if (n?.authorDeletedAt) {
          res.status(409).json({ error: AUTHOR_DELETED_APPROVE_ERROR, code: 'AUTHOR_DELETED' });
          return;
        }
      }

      // Approving a crisis-flagged post needs the admin's note of the outreach done.
      let audit: ReturnType<typeof crisisApprovalAudit> | null = null;
      if (action === 'approve' && (await isCrisisFlagged(entity, id))) {
        const note = parseOutreachNote(outreachNote);
        if (!note) {
          res.status(400).json({ error: OUTREACH_NOTE_REQUIRED_ERROR, code: 'OUTREACH_NOTE_REQUIRED' });
          return;
        }
        audit = crisisApprovalAudit({ actorId: req.user!.sub, entity, id, outreachNote: note, ipAddress: req.ip, via: 'talk/moderation' });
      }

      const status = action === 'approve' ? TalkStatus.APPROVED : TalkStatus.REJECTED;
      const wasPublished = type === 'reply' && action === 'approve'
        ? (await prisma.talkReply.findUnique({ where: { id }, select: { status: true } }))?.status === TalkStatus.APPROVED
        : true;
      const update = type === 'note'
        // Only an approval clears isReported. On a rejection it stays: for a note with no student
        // report behind it, it is the crisis signal (crisisFlaggedIds) that makes a later approval
        // need an outreach note.
        ? prisma.talkNote.update({ where: { id }, data: action === 'approve' ? { status, isReported: false } : { status } })
        : prisma.talkReply.update({ where: { id }, data: { status } });
      if (audit) await prisma.$transaction([update, audit]);
      else await update;
      // A held reply that just went up notifies the note's author. Crisis-flagged replies (audit set)
      // never do; pushTalkReply re-checks every rule anyway.
      if (!wasPublished && !audit) void pushTalkReply(id);

      res.status(200).json({ success: true });
    } catch (err) {
      console.error('Error resolving moderation item:', err);
      res.status(500).json({ error: 'Failed to resolve moderation item' });
    }
  }
);

export default router;
