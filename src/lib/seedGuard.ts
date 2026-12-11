// Used by prisma/seed.ts.
// This seed writes demo accounts with passwords that are in this public repo, and
// resets the password and profile of every counselor it lists. It is for a local or
// CI database only. Refuse anything else before a connection is opened, whatever
// started it (`npx prisma db seed`, `prisma migrate reset`, `prisma migrate dev`).
// A local container under another host name can be allowed with SEED_ALLOW_HOST set
// to exactly that host name.
const LOCAL_DB_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
export function seedTargetAllowed(databaseUrl: string | undefined, allowHost = process.env.SEED_ALLOW_HOST): boolean {
  if (!databaseUrl) return false;
  let host: string;
  try {
    host = new URL(databaseUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (LOCAL_DB_HOSTS.has(host)) return true;
  return Boolean(allowHost) && host === allowHost!.trim().toLowerCase() && !host.includes('.');
}
