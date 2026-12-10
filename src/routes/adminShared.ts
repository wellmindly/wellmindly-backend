import { Router, Request, Response } from 'express';
import { z } from 'zod';
import prisma from '../lib/prisma';
import { authenticateJWT, authorizeRoles } from '../utils/jwt';
import {
  CONTACT_KINDS,
  CONTACT_STATUSES,
  contactIdSchema,
  kindParamSchema,
  statusBodySchema,
  noteBodySchema,
  importBodySchema,
  importLocalState,
  resolveActor,
  toStatusDto,
  toNoteDto,
  toModerationDto,
} from '../services/adminSharedState';

/**
 * Admin console state shared by all admins (mounted under /api/admin/shared).
 * ADMIN and SUPER_ADMIN only. See services/adminSharedState.ts.
 */
const router = Router();
const adminOnly = [authenticateJWT, authorizeRoles('ADMIN', 'SUPER_ADMIN')];

const parseTarget = (req: Request) => {
  const kind = kindParamSchema.safeParse(req.params.kind);
  const contactId = contactIdSchema.safeParse(req.params.contactId);
  if (!kind.success || !contactId.success) return null;
  return { kind: CONTACT_KINDS[kind.data], contactId: contactId.data };
};

/** GET /api/admin/shared/contact-status?kind=university|general */
router.get('/contact-status', ...adminOnly, async (req: Request, res: Response) => {
  const kind = kindParamSchema.safeParse(req.query.kind);
  if (!kind.success) {
    res.status(400).json({ error: 'kind must be "university" or "general"' });
    return;
  }
  try {
    const rows = await prisma.adminContactStatus.findMany({
      where: { kind: CONTACT_KINDS[kind.data] },
      orderBy: { updatedAt: 'desc' },
      take: 5000,
    });
    res.status(200).json({ statuses: rows.map(toStatusDto) });
  } catch (error) {
    console.error('Error fetching contact statuses:', (error as Error)?.message);
    res.status(500).json({ error: 'Failed to fetch contact statuses' });
  }
});

/** PUT /api/admin/shared/contact-status/:kind/:contactId  { status, expectedUpdatedAt? } */
router.put('/contact-status/:kind/:contactId', ...adminOnly, async (req: Request, res: Response) => {
  const target = parseTarget(req);
  const body = statusBodySchema.safeParse(req.body || {});
  if (!target || !body.success || !CONTACT_STATUSES[target.kind].includes(body.data.status)) {
    res.status(400).json({
      error: 'Invalid status update',
      allowed: target ? CONTACT_STATUSES[target.kind] : undefined,
    });
    return;
  }
  try {
    const where = { kind_contactId: { kind: target.kind, contactId: target.contactId } };
    if (body.data.expectedUpdatedAt !== undefined) {
      const current = await prisma.adminContactStatus.findUnique({ where });
      const seen = body.data.expectedUpdatedAt ? new Date(body.data.expectedUpdatedAt).getTime() : null;
      const actual = current ? current.updatedAt.getTime() : null;
      if (seen !== actual) {
        res.status(409).json({
          error: 'Another admin changed this status. Reload to see the latest.',
          code: 'STALE_STATUS',
          current: current ? toStatusDto(current) : null,
        });
        return;
      }
    }
    const actor = await resolveActor(req.user!.sub);
    const now = new Date();
    const row = await prisma.adminContactStatus.upsert({
      where,
      create: { ...target, status: body.data.status, updatedById: actor.id, updatedByName: actor.name, updatedAt: now },
      update: { status: body.data.status, updatedById: actor.id, updatedByName: actor.name, updatedAt: now },
    });
    res.status(200).json({ status: toStatusDto(row) });
  } catch (error) {
    console.error('Error saving contact status:', (error as Error)?.message);
    res.status(500).json({ error: 'Failed to save contact status' });
  }
});

/** GET /api/admin/shared/contact-notes/:kind/:contactId  (newest first) */
router.get('/contact-notes/:kind/:contactId', ...adminOnly, async (req: Request, res: Response) => {
  const target = parseTarget(req);
  if (!target) {
    res.status(400).json({ error: 'Invalid contact' });
    return;
  }
  try {
    const rows = await prisma.adminContactNote.findMany({
      where: target,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 200,
    });
    res.status(200).json({ notes: rows.map(toNoteDto) });
  } catch (error) {
    console.error('Error fetching contact notes:', (error as Error)?.message);
    res.status(500).json({ error: 'Failed to fetch notes' });
  }
});

/** POST /api/admin/shared/contact-notes/:kind/:contactId  { text } */
router.post('/contact-notes/:kind/:contactId', ...adminOnly, async (req: Request, res: Response) => {
  const target = parseTarget(req);
  const body = noteBodySchema.safeParse(req.body || {});
  if (!target || !body.success) {
    res.status(400).json({ error: body.success ? 'Invalid contact' : body.error.issues[0]?.message || 'Invalid note' });
    return;
  }
  try {
    const actor = await resolveActor(req.user!.sub);
    const row = await prisma.adminContactNote.create({
      data: { ...target, text: body.data.text, authorId: actor.id, authorName: actor.name },
    });
    res.status(201).json({ note: toNoteDto(row) });
  } catch (error) {
    console.error('Error saving contact note:', (error as Error)?.message);
    res.status(500).json({ error: 'Failed to save note' });
  }
});

const moderationQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  before: z.string().datetime().optional(),
});

/** GET /api/admin/shared/moderation-log?limit=50&before=<ISO> (newest first; append-only, no edit or delete routes) */
router.get('/moderation-log', ...adminOnly, async (req: Request, res: Response) => {
  const q = moderationQuerySchema.safeParse(req.query);
  if (!q.success) {
    res.status(400).json({ error: 'limit must be 1-200 and before an ISO date' });
    return;
  }
  try {
    const rows = await prisma.adminModerationLog.findMany({
      where: q.data.before ? { createdAt: { lt: new Date(q.data.before) } } : undefined,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: q.data.limit,
    });
    res.status(200).json({
      entries: rows.map(toModerationDto),
      nextBefore: rows.length === q.data.limit ? rows[rows.length - 1].createdAt : null,
    });
  } catch (error) {
    console.error('Error fetching moderation log:', (error as Error)?.message);
    res.status(500).json({ error: 'Failed to fetch moderation log' });
  }
});

/**
 * POST /api/admin/shared/import
 * One-time upload of a browser's localStorage state. Idempotent; never
 * overwrites server data. Body uses the localStorage shapes as they are.
 */
router.post('/import', ...adminOnly, async (req: Request, res: Response) => {
  const body = importBodySchema.safeParse(req.body || {});
  if (!body.success) {
    res.status(400).json({ error: 'Invalid import: expected the admin console localStorage objects' });
    return;
  }
  try {
    const result = await importLocalState(body.data, req.user!.sub);
    res.status(200).json({ success: true, ...result });
  } catch (error) {
    console.error('Error importing admin local state:', (error as Error)?.message);
    res.status(500).json({ error: 'Failed to import' });
  }
});

export default router;
