const NEWSLETTER_NAMES = ['Newsletter Subscriber', 'Newsletter Waitlist'];

/** True when a /contacts/general submission is a newsletter or waitlist signup. */
export function isNewsletterSubmission(name: unknown, subject: unknown): boolean {
  if (typeof name === 'string' && NEWSLETTER_NAMES.includes(name)) return true;
  return typeof subject === 'string' && /waitlist|newsletter/i.test(subject);
}

export type GeneralContactType = 'newsletter' | 'inquiries' | '';

/**
 * Prisma `where` for the admin "general contacts" list.
 *
 * `mode: 'insensitive'` is only valid directly on a string filter. It is not
 * allowed inside `not: { ... }` (that made every query fail validation), so
 * negation is expressed with `NOT: { field: { contains, mode } }` instead.
 */
export function buildGeneralContactsWhere(type: string, status: string): any {
  let where: any = undefined;

  if (type === 'newsletter') {
    where = {
      OR: [
        { name: { in: NEWSLETTER_NAMES } },
        { subject: { contains: 'waitlist', mode: 'insensitive' } },
        { subject: { contains: 'newsletter', mode: 'insensitive' } },
      ],
    };
  } else if (type === 'inquiries') {
    where = {
      AND: [
        { name: { notIn: NEWSLETTER_NAMES } },
        {
          OR: [
            { subject: null },
            {
              AND: [
                { NOT: { subject: { contains: 'waitlist', mode: 'insensitive' } } },
                { NOT: { subject: { contains: 'newsletter', mode: 'insensitive' } } },
              ],
            },
          ],
        },
      ],
    };
  }

  if (status === 'VERIFIED' || status === 'PENDING') {
    where = where ? { AND: [where, { status }] } : { status };
  }
  return where;
}

/** Raw-SQL equivalent of the type filter, used only by the fallback path. */
export function buildGeneralContactsSqlWhere(type: string): string {
  let sqlWhere = 'WHERE 1=1';
  if (type === 'newsletter') {
    sqlWhere += ` AND ("name" IN ('Newsletter Subscriber', 'Newsletter Waitlist') OR "subject" ILIKE '%waitlist%' OR "subject" ILIKE '%newsletter%')`;
  } else if (type === 'inquiries') {
    sqlWhere += ` AND ("name" NOT IN ('Newsletter Subscriber', 'Newsletter Waitlist') AND ("subject" IS NULL OR ("subject" NOT ILIKE '%waitlist%' AND "subject" NOT ILIKE '%newsletter%')))`;
  }
  return sqlWhere;
}
