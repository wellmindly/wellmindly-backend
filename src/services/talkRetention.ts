import prisma from '../lib/prisma';

/** How long a crisis-flagged note the author deleted is kept for the team before it is purged. */
export const AUTHOR_DELETED_CRISIS_RETENTION_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;
const PURGE_EVERY_MS = 6 * 60 * 60 * 1000;

export const TALK_CRISIS_AUTHOR_DELETED_ACTION = 'TALK_CRISIS_NOTE_AUTHOR_DELETED';
export const TALK_CRISIS_PURGED_ACTION = 'TALK_CRISIS_NOTE_PURGED';

/**
 * Deletes author-deleted crisis notes older than the retention period and audits each one.
 * Only rows with authorDeletedAt set are ever touched; that column is set only when a student
 * deletes their own crisis-flagged note. Each note is deleted and audited in one transaction,
 * and the delete re-checks the condition, so two instances running at once audit a note once.
 * Returns how many notes were purged.
 */
export async function purgeAuthorDeletedCrisisNotes(now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - AUTHOR_DELETED_CRISIS_RETENTION_DAYS * DAY_MS);
  const expired = await prisma.talkNote.findMany({
    where: { authorDeletedAt: { not: null, lt: cutoff } },
    select: { id: true },
    take: 500,
  });
  let purged = 0;
  for (const { id } of expired) {
    const done = await prisma.$transaction(async (tx) => {
      const { count } = await tx.talkNote.deleteMany({ where: { id, authorDeletedAt: { not: null, lt: cutoff } } });
      if (count === 0) return false;
      await tx.auditLog.create({
        data: {
          action: TALK_CRISIS_PURGED_ACTION,
          targetEntity: 'TalkNote',
          targetId: id,
          details: { retentionDays: AUTHOR_DELETED_CRISIS_RETENTION_DAYS },
        },
      });
      return true;
    });
    if (done) purged += 1;
  }
  return purged;
}

export function startTalkRetentionScheduler(): void {
  const run = () =>
    purgeAuthorDeletedCrisisNotes()
      .then((n) => { if (n > 0) console.log(`[TalkRetention] purged ${n} author-deleted crisis note(s)`); })
      .catch((err) => console.error('[TalkRetention] purge failed:', err instanceof Error ? err.message : 'unknown error'));
  setTimeout(run, 60_000).unref();
  setInterval(run, PURGE_EVERY_MS).unref();
}
