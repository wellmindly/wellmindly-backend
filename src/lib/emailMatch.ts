/**
 * Exact, case-insensitive email matching for Prisma `where` clauses.
 *
 * Do NOT use `{ equals: email, mode: 'insensitive' }` for emails: on PostgreSQL
 * Prisma turns it into `ILIKE` without escaping, so `_` and `%` in the address
 * act as wildcards (an invite for `x_b@...` matched an application from
 * `xxb@...`). `{ in: [...], mode: 'insensitive' }` compiles to
 * `LOWER(col) IN (LOWER($1))`, an exact comparison; emailMatch.test.ts pins
 * that against a real database so a Prisma upgrade that changes it fails CI.
 */

/** Trimmed and lower-cased, the form every route stores emails in. */
export function canonicalEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** A Prisma string filter that matches exactly this email, ignoring case. */
export function emailEqualsExact(email: string): { in: string[]; mode: 'insensitive' } {
  return { in: [canonicalEmail(email)], mode: 'insensitive' };
}

/**
 * Exact, case-insensitive match for any other string column (university
 * domains, nicknames), for the same reason: never `equals` + insensitive.
 */
export function equalsIgnoreCase(value: string): { in: string[]; mode: 'insensitive' } {
  return { in: [value], mode: 'insensitive' };
}

/** Same comparison in JavaScript. */
export function sameEmail(a: string | null | undefined, b: string | null | undefined): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  return canonicalEmail(a) === canonicalEmail(b);
}
