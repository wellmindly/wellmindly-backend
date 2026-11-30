import prisma from './prisma';
import type { JwtPayload } from './jwt';

/**
 * Re-validates a verified JWT against the database so that deleted, suspended
 * or demoted accounts lose access immediately instead of at token expiry (7d).
 *
 * To avoid one DB query per request the account snapshot is cached in process
 * memory. MAX STALENESS: AUTH_STATE_TTL_MS (30 s). A suspension, deletion or
 * role change therefore takes effect within 30 seconds on each instance.
 * The cache is per-process (fine for the single-instance deployment; with
 * several instances each one converges independently within the same bound).
 */
export const AUTH_STATE_TTL_MS = 30_000;
export const AUTH_STATE_MAX_ENTRIES = 5_000;

interface Snapshot {
  exists: boolean;
  role: string;
  deleted: boolean;
  counselorBlocked: boolean;
}

const cache = new Map<string, { snap: Snapshot; expires: number }>();

export function clearAuthStateCache(userId?: string): void {
  if (userId) cache.delete(userId);
  else cache.clear();
}

async function loadSnapshot(userId: string): Promise<Snapshot> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      role: true,
      deletedAt: true,
      counselorProfile: { select: { status: true, deletedAt: true } },
    },
  });
  if (!user) return { exists: false, role: '', deleted: true, counselorBlocked: false };
  const profile = user.counselorProfile;
  const counselorBlocked =
    user.role === 'COUNSELOR' &&
    !!profile &&
    (profile.status === 'SUSPENDED' || profile.status === 'INACTIVE' || !!profile.deletedAt);
  return { exists: true, role: user.role, deleted: !!user.deletedAt, counselorBlocked };
}

async function getSnapshot(userId: string): Promise<Snapshot> {
  const now = Date.now();
  const hit = cache.get(userId);
  if (hit && hit.expires > now) return hit.snap;

  const snap = await loadSnapshot(userId);
  if (cache.size >= AUTH_STATE_MAX_ENTRIES) {
    // Drop expired entries first; if still full, evict the oldest insertion.
    for (const [k, v] of cache) if (v.expires <= now) cache.delete(k);
    if (cache.size >= AUTH_STATE_MAX_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
  }
  cache.set(userId, { snap, expires: now + AUTH_STATE_TTL_MS });
  return snap;
}

/**
 * Returns true when the token still corresponds to an active account with the
 * same role. Throws if the database cannot be reached (callers answer 503).
 */
export async function isTokenStillValid(payload: JwtPayload): Promise<boolean> {
  if (!payload?.sub) return false;
  const snap = await getSnapshot(payload.sub);
  return snap.exists && !snap.deleted && !snap.counselorBlocked && snap.role === payload.role;
}
