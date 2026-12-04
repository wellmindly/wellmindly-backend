/**
 * Who on the newsletter/waitlist list may actually be emailed.
 *
 * Bots fill the signup form with real people's addresses (gmx.de, web.de,
 * aol.com and so on: "subscription bombing"). Those addresses look normal, so
 * no pattern check can separate them from real signups. The one reliable signal
 * is whether the owner of the mailbox clicked the confirmation link.
 *
 *   confirmed  clicked the link (status VERIFIED, verifiedAt set, and a
 *              verification token was issued). The only group to send to.
 *   awaiting   signed up, link sent, link still valid (24 hours).
 *   expired    signed up, never clicked, link has expired.
 *   legacy     marked VERIFIED without ever clicking a link: rows from before
 *              double opt-in, rows created while it was switched off, and rows
 *              the old "Archive Bot Signups" action promoted to VERIFIED.
 *              Their consent is unknown.
 */

export type NewsletterAudience = 'confirmed' | 'awaiting' | 'expired' | 'legacy';

export const NEWSLETTER_AUDIENCES: NewsletterAudience[] = ['confirmed', 'awaiting', 'expired', 'legacy'];

export function parseAudience(value: unknown): NewsletterAudience | null {
  const v = typeof value === 'string' ? value.toLowerCase().trim() : '';
  return (NEWSLETTER_AUDIENCES as string[]).includes(v) ? (v as NewsletterAudience) : null;
}

interface AudienceFields {
  status?: string | null;
  verifiedAt?: Date | string | null;
  verificationExpiresAt?: Date | string | null;
}

export function audienceOf(r: AudienceFields, now: Date = new Date()): NewsletterAudience {
  if (r.status === 'PENDING') {
    const expiresAt = r.verificationExpiresAt ? new Date(r.verificationExpiresAt) : null;
    return expiresAt && expiresAt > now ? 'awaiting' : 'expired';
  }
  if (r.verifiedAt && r.verificationExpiresAt) return 'confirmed';
  return 'legacy';
}

/** Prisma `where` fragment for one audience. Combine with the newsletter type filter. */
export function audienceWhere(audience: NewsletterAudience, now: Date = new Date()): any {
  switch (audience) {
    case 'confirmed':
      return { status: 'VERIFIED', verifiedAt: { not: null }, verificationExpiresAt: { not: null } };
    case 'awaiting':
      return { status: 'PENDING', verificationExpiresAt: { gt: now } };
    case 'expired':
      return {
        status: 'PENDING',
        OR: [{ verificationExpiresAt: null }, { verificationExpiresAt: { lte: now } }],
      };
    case 'legacy':
      return {
        status: { not: 'PENDING' },
        OR: [{ verifiedAt: null }, { verificationExpiresAt: null }],
      };
  }
}
