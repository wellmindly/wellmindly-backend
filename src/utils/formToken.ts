import crypto from 'crypto';
import { env } from '../config/env';

/**
 * Signed, single-use form tokens for the newsletter/waitlist signup.
 *
 * The page fetches a token from GET /api/contacts/form-token when the form
 * mounts and sends it back with the signup. A token is only accepted when:
 *   - its HMAC signature is valid (it was issued by this server),
 *   - it is at least MIN_AGE_MS old (a person needs a few seconds to type an
 *     email; the page waits out the rest itself, so nobody sees a delay),
 *   - it is younger than MAX_AGE_MS,
 *   - it has not been used before.
 *
 * Scripts that POST straight to the API (the source of the gmx.de / web.de /
 * aol.com signups) have no token and are dropped without a record or an email.
 * Unlike the old client-supplied `_t` timestamp, the issue time is signed by the
 * server, so it cannot be faked.
 */

export const FORM_TOKEN_MIN_AGE_MS = 3_000;
export const FORM_TOKEN_MAX_AGE_MS = 2 * 60 * 60 * 1000;

export type FormTokenResult =
  | 'ok'
  | 'missing'
  | 'malformed'
  | 'bad_signature'
  | 'too_fast'
  | 'expired'
  | 'reused';

// nonce -> time after which it can be forgotten (the token has expired by then)
const usedNonces = new Map<string, number>();

setInterval(() => {
  const now = Date.now();
  for (const [nonce, forgetAt] of usedNonces.entries()) {
    if (forgetAt <= now) usedNonces.delete(nonce);
  }
}, 10 * 60 * 1000).unref();

export function resetFormTokensForTesting() {
  usedNonces.clear();
}

function signingKey(): Buffer {
  return crypto.createHash('sha256').update(`wellmindly-form-token:${env.JWT_SECRET}`).digest();
}

function sign(payload: string): string {
  return crypto.createHmac('sha256', signingKey()).update(payload).digest('base64url');
}

export function issueFormToken(now: number = Date.now()): string {
  const nonce = crypto.randomBytes(12).toString('base64url');
  const payload = `${now.toString(36)}.${nonce}`;
  return `${payload}.${sign(payload)}`;
}

/**
 * Checks a token and, when it is valid, marks it used (pass consume=false to
 * only inspect it).
 */
export function checkFormToken(token: unknown, now: number = Date.now(), consume = true): FormTokenResult {
  if (typeof token !== 'string' || token.length === 0) return 'missing';
  if (token.length > 200) return 'malformed';

  const parts = token.split('.');
  if (parts.length !== 3) return 'malformed';
  const [issuedRaw, nonce, signature] = parts;
  const issuedAt = parseInt(issuedRaw, 36);
  if (!Number.isFinite(issuedAt) || !nonce) return 'malformed';

  const expected = Buffer.from(sign(`${issuedRaw}.${nonce}`));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) {
    return 'bad_signature';
  }

  const age = now - issuedAt;
  if (age < FORM_TOKEN_MIN_AGE_MS) return 'too_fast';
  if (age > FORM_TOKEN_MAX_AGE_MS) return 'expired';
  if (usedNonces.has(nonce)) return 'reused';

  if (consume) usedNonces.set(nonce, issuedAt + FORM_TOKEN_MAX_AGE_MS);
  return 'ok';
}
