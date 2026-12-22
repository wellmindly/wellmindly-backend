import crypto from 'crypto';
import { env } from '../config/env';

/**
 * At-rest encryption for User.appleRefreshToken (B-101). The token can revoke a person's Sign in
 * with Apple grant, so it is a credential: it is stored only as AES-256-GCM ciphertext under
 * APPLE_TOKEN_KEY (32 bytes, base64 or hex), bound to the user's id so a value copied to another
 * row does not decrypt. Without a valid key nothing is stored (the feature stays inactive).
 *
 * Stored form: "v1:<iv>:<tag>:<ciphertext>" (base64url). A value without the prefix is an older
 * plaintext token (none should exist: the APPLE_* variables were never set in production) and is
 * read as it is.
 */

const PREFIX = 'v1:';
let cachedKey: { raw: string | undefined; key: Buffer | null } | null = null;
let warnedBadKey = false;

/** The 32-byte key from APPLE_TOKEN_KEY, or null when it is unset or not 32 bytes. Never logs the value. */
export function appleTokenKey(): Buffer | null {
  const raw = env.APPLE_TOKEN_KEY?.trim() || undefined;
  if (cachedKey && cachedKey.raw === raw) return cachedKey.key;
  let key: Buffer | null = null;
  if (raw) {
    const candidate = /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
    if (candidate.length === 32) key = candidate;
    else if (!warnedBadKey) {
      warnedBadKey = true;
      console.warn('[appleToken] APPLE_TOKEN_KEY is set but is not 32 bytes (base64 or 64 hex characters); Apple refresh tokens will not be stored');
    }
  }
  cachedKey = { raw, key };
  return key;
}

/** Ciphertext to store for this user, or null when no key is configured (store nothing). */
export function encryptAppleToken(token: string, userId: string): string | null {
  const key = appleTokenKey();
  if (!key) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`apple-refresh-token:${userId}`));
  const ct = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${iv.toString('base64url')}:${tag.toString('base64url')}:${ct.toString('base64url')}`;
}

/**
 * The token from a stored value, or null when it cannot be read (no key, another key, another
 * user's row, or a damaged value). Older plaintext values are returned as they are.
 */
export function decryptAppleToken(stored: string, userId: string): string | null {
  if (!stored.startsWith(PREFIX)) return stored;
  const key = appleTokenKey();
  if (!key) return null;
  const parts = stored.slice(PREFIX.length).split(':');
  if (parts.length !== 3) return null;
  try {
    const [iv, tag, ct] = parts.map((p) => Buffer.from(p, 'base64url'));
    if (iv.length !== 12 || tag.length !== 16) return null;
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(`apple-refresh-token:${userId}`));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}
