import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { env } from '../config/env';

export interface JwtPayload {
  sub: string;       // user id
  email: string;
  role: string;
  universityId: string | null;
  /**
   * Password fingerprint (see passwordFingerprint). Absent on tokens issued
   * before it existed; those stay valid until they expire.
   */
  pv?: string;
}

/**
 * A short, keyed fingerprint of the account's current password hash. It goes
 * into every issued token so that changing or resetting the password ends the
 * old sessions: the auth re-check (lib/authState.ts) compares it with the
 * fingerprint of the hash in the database. HMAC with the JWT secret, so the
 * claim reveals nothing about the hash. An account with no password (Google or
 * Apple sign-in only) fingerprints the empty string.
 */
export function passwordFingerprint(passwordHash: string | null | undefined): string {
  return crypto.createHmac('sha256', env.JWT_SECRET).update(passwordHash ?? '').digest('hex').slice(0, 16);
}

/** Only HS256 is ever issued, so only HS256 is accepted. */
const ALGORITHMS: jwt.Algorithm[] = ['HS256'];

/**
 * Signs a structured JWT token valid for 7 days.
 */
export function signToken(payload: JwtPayload): string {
  return jwt.sign(payload, env.JWT_SECRET, { expiresIn: '7d', algorithm: 'HS256' });
}

/**
 * Verifies and decodes a JWT token.
 */
export function verifyToken(token: string): JwtPayload {
  return jwt.verify(token, env.JWT_SECRET, { algorithms: ALGORITHMS }) as JwtPayload;
}
