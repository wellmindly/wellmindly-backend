import prisma from '../lib/prisma';

/**
 * TalkMindly blocks (Apple guideline 1.2, Google Play user-generated content policy).
 *
 * A block hides the blocked student's notes and replies from the blocker, and stops reply pushes
 * from them. It never changes what anyone else sees, and never touches moderation: the blocked
 * student's posts still reach the admin queue and the crisis flow.
 *
 * Clients never receive user ids (posts carry a nickname and avatar only), so a block is made
 * from a note or reply the student can see, and resolved to its author here.
 */

/** Ids of the students this user has blocked (empty for no blocks or a failed read). */
export async function blockedAuthorIds(userId: string | undefined | null): Promise<string[]> {
  if (!userId) return [];
  try {
    const rows = await prisma.talkBlock.findMany({ where: { blockerId: userId }, select: { blockedId: true } });
    return rows.map((r) => r.blockedId);
  } catch (e: any) {
    // A failed read must not take the feed down; it shows unfiltered rather than erroring.
    console.error('Talk block lookup failed:', e?.code || e?.name);
    return [];
  }
}

/** Whether `blockerId` has blocked `blockedId`. Errors count as not blocked (the push goes out). */
export async function hasBlocked(blockerId: string, blockedId: string): Promise<boolean> {
  try {
    const row = await prisma.talkBlock.findUnique({
      where: { blockerId_blockedId: { blockerId, blockedId } },
      select: { id: true },
    });
    return Boolean(row);
  } catch (e: any) {
    console.error('Talk block lookup failed:', e?.code || e?.name);
    return false;
  }
}

/** What a client sees of a block: its own id, and the nickname and avatar the blocked post showed. */
export type BlockView = { id: string; nickname: string; avatar: string | null; createdAt: Date };
