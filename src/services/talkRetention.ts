import prisma from '../lib/prisma';

/** How long a crisis-flagged note the author deleted is kept for the team before it is purged. */
export const AUTHOR_DELETED_CRISIS_RETENTION_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;
const PURGE_EVERY_MS = 6 * 60 * 60 * 1000;

export const TALK_CRISIS_AUTHOR_DELETED_ACTION = 'TALK_CRISIS_NOTE_AUTHOR_DELETED';
export const TALK_CRISIS_PURGED_ACTION = 'TALK_CRISIS_NOTE_PURGED';

/** Deletes author-deleted crisis notes older than the retention period. Returns how many went. */
export async function purgeAuthorDeletedCrisisNotes(now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - AUTHOR_DELETED_CRISIS_RETENTION_DAYS * DAY_MS);
  const expired = await prisma.talkNote.findMany({
    where: { authorDeletedAt: { not: null, lt: cutoff } },
    select: { id: true },
  });
  if (expired.length === 0) return 0;
  const ids = expired.map((n) => n.id);
  const { count } = await prisma.talkNote.deleteMany({ where: { id: { in: ids }, authorDeletedAt: { lt: cutoff } } });
  await prisma.auditLog.createMany({
    data: ids.map((id) => ({
      action: TALK_CRISIS_PURGED_ACTION,
      targetEntity: 'TalkNote',
      targetId: id,
      details: { retentionDays: AUTHOR_DELETED_CRISIS_RETENTION_DAYS },
    })),
  });
  return count;
}

export function startTalkRetentionScheduler(): void {
  const run = () =>
    purgeAuthorDeletedCrisisNotes()
      .then((n) => { if (n > 0) console.log(`[TalkRetention] purged ${n} author-deleted crisis note(s)`); })
      .catch((err) => console.error('[TalkRetention] purge failed:', err instanceof Error ? err.message : 'unknown error'));
  setTimeout(run, 60_000).unref();
  setInterval(run, PURGE_EVERY_MS).unref();
}
