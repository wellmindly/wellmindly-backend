import { createHash } from 'crypto';
import { z } from 'zod';
import prisma from '../lib/prisma';

/**
 * Admin console state shared by all admins. It used to live in each admin's
 * browser (localStorage keys wellmindly_university_stages,
 * wellmindly_university_notes, wellmindly_general_contact_status,
 * wellmindly_moderation_audit_log). Admin-only; never used by student or
 * university routes.
 */

export const CONTACT_KINDS = {
  university: 'UNIVERSITY',
  general: 'GENERAL',
} as const;
export type ContactKindParam = keyof typeof CONTACT_KINDS;
export type ContactKind = (typeof CONTACT_KINDS)[ContactKindParam];

export const CONTACT_STATUSES: Record<ContactKind, readonly string[]> = {
  UNIVERSITY: ['NEW', 'CONTACTED', 'DEMO_SCHEDULED', 'PARTNERED'],
  GENERAL: ['PENDING_REPLY', 'RESOLVED'],
};
/** The value the console shows when no status is stored; not worth importing. */
const DEFAULT_STATUS: Record<ContactKind, string> = { UNIVERSITY: 'NEW', GENERAL: 'PENDING_REPLY' };

export const MODERATION_ACTIONS = ['APPROVE', 'REJECT', 'DELETE', 'ESCALATE_COUNSELOR', 'ESCALATE_CRISIS'] as const;
export type ModerationAction = (typeof MODERATION_ACTIONS)[number];
export const MODERATION_ITEM_TYPES = ['NOTE', 'REPLY'] as const;
export type ModerationItemType = (typeof MODERATION_ITEM_TYPES)[number];

export const NOTE_MAX = 2000;
export const CONTACT_ID_MAX = 64;
export const IMPORT_LIMITS = { statuses: 5000, notes: 5000, moderation: 500 } as const;

// Contact ids are uuids or short generated ids; nothing else gets stored.
export const contactIdSchema = z.string().trim().min(1).max(CONTACT_ID_MAX).regex(/^[A-Za-z0-9_:-]+$/);
export const kindParamSchema = z.enum(['university', 'general']);

export const statusBodySchema = z
  .object({
    status: z.string().trim().min(1).max(32),
    // Optional optimistic concurrency: the updatedAt the admin last saw (null = "no row yet").
    expectedUpdatedAt: z.string().datetime().nullable().optional(),
  })
  .strict();

export const noteBodySchema = z
  .object({ text: z.string().trim().min(1, 'Note is empty').max(NOTE_MAX, `Note is at most ${NOTE_MAX} characters`) })
  .strict();

export interface Actor {
  id: string;
  name: string | null;
}

/** Snapshot of the admin's display name at write time (no FK to User). */
export async function resolveActor(userId: string): Promise<Actor> {
  try {
    const u = await prisma.user.findUnique({ where: { id: userId }, select: { firstName: true, lastName: true } });
    const name = u ? `${u.firstName ?? ''} ${u.lastName ?? ''}`.trim() : '';
    return { id: userId, name: name || null };
  } catch {
    return { id: userId, name: null };
  }
}

export const toStatusDto = (r: {
  kind: string; contactId: string; status: string; updatedById: string | null; updatedByName: string | null; updatedAt: Date;
}) => ({
  kind: r.kind,
  contactId: r.contactId,
  status: r.status,
  updatedAt: r.updatedAt,
  updatedBy: r.updatedById ? { id: r.updatedById, name: r.updatedByName } : null,
});

export const toNoteDto = (r: {
  id: string; kind: string; contactId: string; text: string; authorId: string | null; authorName: string | null;
  importedById: string | null; createdAt: Date;
}) => ({
  id: r.id,
  kind: r.kind,
  contactId: r.contactId,
  text: r.text,
  createdAt: r.createdAt,
  author: r.authorId ? { id: r.authorId, name: r.authorName } : null,
  imported: Boolean(r.importedById),
});

export const toModerationDto = (r: {
  id: string; itemType: string; itemId: string | null; action: string; hasNote: boolean; actorId: string | null;
  actorName: string | null; source: string; createdAt: Date;
}) => ({
  id: r.id,
  itemType: r.itemType,
  itemId: r.itemId,
  action: r.action,
  hasNote: r.hasNote,
  actor: r.actorId ? { id: r.actorId, name: r.actorName } : null,
  source: r.source,
  createdAt: r.createdAt,
});

/**
 * Appends one moderation log row for an action the server just carried out.
 * Never stores post text or the admin's note (rows cannot be deleted): only
 * whether there was one. The note itself is in AuditLog, where it can be
 * erased. Never throws: a failed log write must not undo or
 * fail the moderation action itself.
 */
export async function appendModerationLog(entry: {
  itemType: ModerationItemType;
  itemId: string;
  action: ModerationAction;
  actorId: string;
  hasNote?: boolean;
}): Promise<void> {
  try {
    const actor = await resolveActor(entry.actorId);
    await prisma.adminModerationLog.create({
      data: {
        itemType: entry.itemType,
        itemId: entry.itemId,
        action: entry.action,
        hasNote: Boolean(entry.hasNote),
        actorId: actor.id,
        actorName: actor.name,
        source: 'SERVER',
      },
    });
  } catch (err) {
    console.error('[AdminModerationLog] Failed to append entry:', (err as Error)?.message);
  }
}

// ── One-time import of browser-local state ────────────────────────────────

const hash = (...parts: string[]) => createHash('sha256').update(parts.join('\u0000')).digest('hex');

// Entries are validated one by one so a single bad entry is skipped, not the whole upload.
const legacyNoteSchema = z.object({
  text: z.string().trim().min(1).max(NOTE_MAX),
  timestamp: z.string().datetime({ offset: true }),
});
// Only the action, item type, id and time are read from the browser log:
// contentExcerpt is post text and note is free text, and log rows can never be deleted.
const legacyModerationSchema = z.object({
  id: z.string().min(1).max(100),
  itemType: z.string().max(20),
  action: z.string().max(100),
  resolvedAt: z.string().datetime({ offset: true }),
});

export const importBodySchema = z.object({
  universityStages: z.record(z.string(), z.unknown()).optional(),
  generalContactStatus: z.record(z.string(), z.unknown()).optional(),
  universityNotes: z.record(z.string(), z.unknown()).optional(),
  counselorStages: z.record(z.string(), z.unknown()).optional(),
  moderationAuditLog: z.array(z.unknown()).max(IMPORT_LIMITS.moderation).optional(),
});
export type ImportBody = z.infer<typeof importBodySchema>;

const legacyActionToAction = (label: string): ModerationAction | null => {
  if (label.includes('Approved')) return 'APPROVE';
  if (label.includes('Rejected')) return 'REJECT';
  if (label.includes('Deleted')) return 'DELETE';
  if (label.includes('Counselor')) return 'ESCALATE_COUNSELOR';
  if (label.includes('Crisis')) return 'ESCALATE_CRISIS';
  return null;
};

/** A browser timestamp is kept as the record time, but never in the future. */
const pastDate = (iso: string, now: Date): Date | null => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d > now ? now : d;
};

export interface ImportResult {
  imported: { universityStages: number; generalContactStatus: number; universityNotes: number; moderationAuditLog: number };
  skipped: {
    universityStages: number;
    generalContactStatus: number;
    universityNotes: number;
    moderationAuditLog: number;
    counselorStages: number;
  };
}

/**
 * Imports one browser's localStorage state. Idempotent and never overwrites:
 * - statuses are inserted only where the server has none (server data wins,
 *   since the browser kept no timestamps); default values are skipped;
 * - notes and moderation entries carry a content hash as importKey, so the same
 *   entry uploaded twice (or from two browsers) is stored once;
 * - counselor stages are skipped: the server already derives them from
 *   invitations and the docs-request log (services/counselorPipeline.ts).
 */
export async function importLocalState(body: ImportBody, importerId: string, now = new Date()): Promise<ImportResult> {
  const actor = await resolveActor(importerId);
  const result: ImportResult = {
    imported: { universityStages: 0, generalContactStatus: 0, universityNotes: 0, moderationAuditLog: 0 },
    skipped: { universityStages: 0, generalContactStatus: 0, universityNotes: 0, moderationAuditLog: 0, counselorStages: 0 },
  };

  result.skipped.counselorStages = Object.keys(body.counselorStages || {}).length;

  for (const [field, kind] of [['universityStages', 'UNIVERSITY'], ['generalContactStatus', 'GENERAL']] as const) {
    const entries = Object.entries(body[field] || {});
    const rows: { kind: string; contactId: string; status: string; updatedById: string; updatedByName: string | null; updatedAt: Date }[] = [];
    for (const [contactId, status] of entries.slice(0, IMPORT_LIMITS.statuses)) {
      if (!contactIdSchema.safeParse(contactId).success || typeof status !== 'string'
        || !CONTACT_STATUSES[kind].includes(status) || status === DEFAULT_STATUS[kind]) {
        result.skipped[field]++;
        continue;
      }
      rows.push({ kind, contactId, status, updatedById: actor.id, updatedByName: actor.name, updatedAt: now });
    }
    result.skipped[field] += Math.max(0, entries.length - IMPORT_LIMITS.statuses);
    if (rows.length) {
      const { count } = await prisma.adminContactStatus.createMany({ data: rows, skipDuplicates: true });
      result.imported[field] += count;
      result.skipped[field] += rows.length - count;
    }
  }

  const noteRows: {
    kind: string; contactId: string; text: string; importedById: string; importKey: string; createdAt: Date;
  }[] = [];
  let noteCount = 0;
  for (const [contactId, list] of Object.entries(body.universityNotes || {})) {
    const items = Array.isArray(list) ? list : [];
    for (const raw of items) {
      noteCount++;
      const parsed = legacyNoteSchema.safeParse(raw);
      const createdAt = parsed.success ? pastDate(parsed.data.timestamp, now) : null;
      if (noteCount > IMPORT_LIMITS.notes || !contactIdSchema.safeParse(contactId).success || !parsed.success || !createdAt) {
        result.skipped.universityNotes++;
        continue;
      }
      noteRows.push({
        kind: 'UNIVERSITY',
        contactId,
        text: parsed.data.text,
        importedById: actor.id,
        importKey: hash('note', 'UNIVERSITY', contactId, parsed.data.timestamp, parsed.data.text),
        createdAt,
      });
    }
  }
  if (noteRows.length) {
    const { count } = await prisma.adminContactNote.createMany({ data: noteRows, skipDuplicates: true });
    result.imported.universityNotes = count;
    result.skipped.universityNotes += noteRows.length - count;
  }

  const modRows: {
    itemType: string; action: string; source: string; importedById: string; importKey: string; createdAt: Date;
  }[] = [];
  for (const raw of body.moderationAuditLog || []) {
    const parsed = legacyModerationSchema.safeParse(raw);
    const action = parsed.success ? legacyActionToAction(parsed.data.action) : null;
    const itemType = parsed.success ? parsed.data.itemType.toUpperCase() : '';
    const createdAt = parsed.success ? pastDate(parsed.data.resolvedAt, now) : null;
    if (!parsed.success || !action || !createdAt || !(MODERATION_ITEM_TYPES as readonly string[]).includes(itemType)) {
      result.skipped.moderationAuditLog++;
      continue;
    }
    modRows.push({
      itemType,
      action,
      source: 'IMPORT',
      importedById: actor.id,
      importKey: hash('modlog', parsed.data.id, itemType, action, parsed.data.resolvedAt),
      createdAt,
    });
  }
  if (modRows.length) {
    const { count } = await prisma.adminModerationLog.createMany({ data: modRows, skipDuplicates: true });
    result.imported.moderationAuditLog = count;
    result.skipped.moderationAuditLog += modRows.length - count;
  }

  return result;
}
