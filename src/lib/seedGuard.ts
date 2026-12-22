// Used by prisma/seed.ts and prisma.config.ts.
// This seed writes demo accounts with passwords that are in this public repo, and
// resets the password and profile of every counselor it lists. It is for a local or
// CI database only. Refuse anything else before a connection is opened, whatever
// started it (`npx prisma db seed`, `prisma migrate reset`, `prisma migrate dev`).
// A local container under another host name can be allowed with SEED_ALLOW_HOST set
// to exactly that host name.
//
// The production SSM tunnel (wellmindly-infra docs/runbooks.md) makes production answer on
// localhost:5433, or on the hosts-file alias `prod-db-tunnel`. Those look local, so they are
// refused by name, port and the tunnel-only `sslaccept` URL parameter, even on localhost.
const LOCAL_DB_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** The local port the runbook forwards to production. */
export const PROD_TUNNEL_PORT = '5433';
/** The hosts-file alias the runbook maps to 127.0.0.1 for the tunnel. */
export const PROD_TUNNEL_HOST = 'prod-db-tunnel';

/** Why this URL looks like the production tunnel, or null. */
export function productionTunnelReason(databaseUrl: string | undefined): string | null {
  if (!databaseUrl) return null;
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (url.port === PROD_TUNNEL_PORT) return `port ${PROD_TUNNEL_PORT} is the production database tunnel`;
  if (host === PROD_TUNNEL_HOST || host.includes('prod')) return `host "${host}" is the production database tunnel`;
  if (url.searchParams.has('sslaccept')) return 'the sslaccept parameter is only used for the production database tunnel';
  return null;
}

export function seedTargetAllowed(databaseUrl: string | undefined, allowHost = process.env.SEED_ALLOW_HOST): boolean {
  if (!databaseUrl) return false;
  if (productionTunnelReason(databaseUrl)) return false;
  let host: string;
  try {
    host = new URL(databaseUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (LOCAL_DB_HOSTS.has(host)) return true;
  return Boolean(allowHost) && host === allowHost!.trim().toLowerCase() && !host.includes('.');
}

/** The message prisma/seed.ts prints when it refuses. */
export function seedRefusalMessage(databaseUrl: string | undefined): string {
  const tunnel = productionTunnelReason(databaseUrl);
  return tunnel
    ? `Refusing to seed: ${tunnel}. The seed is for local and CI databases only.`
    : 'Refusing to seed: DATABASE_URL is not a local database. The seed is for local and CI databases only.';
}

/** Prisma CLI commands that wipe, rewrite or seed a database. */
const DESTRUCTIVE_COMMANDS: [string, string][] = [
  ['migrate', 'reset'],
  ['migrate', 'dev'],
  ['db', 'push'],
  ['db', 'seed'],
];

/** "migrate reset" etc. when the Prisma CLI arguments name a destructive command, else null. */
export function destructivePrismaCommand(args: string[]): string | null {
  const words = args.filter((a) => !a.startsWith('-'));
  for (const [a, b] of DESTRUCTIVE_COMMANDS) if (words[0] === a && words[1] === b) return `${a} ${b}`;
  return null;
}

/**
 * Throws before Prisma connects when a destructive command targets anything but a local or CI
 * database (same rule as the seed). Called from prisma.config.ts for those commands only.
 */
export function assertPrismaCommandAllowed(args: string[], databaseUrl: string | undefined): void {
  const command = destructivePrismaCommand(args);
  if (!command || args.includes('--help') || args.includes('-h')) return;
  if (seedTargetAllowed(databaseUrl)) return;
  const why = productionTunnelReason(databaseUrl) ?? 'DATABASE_URL is not a local database';
  throw new Error(`Refusing "prisma ${command}": ${why}. It is for local and CI databases only.`);
}
