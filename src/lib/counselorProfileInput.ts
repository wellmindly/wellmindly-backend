/**
 * Validation for the counselor-entered profile fields that students see
 * (setup-profile and PUT /me/profile). Nothing here invents a value.
 */

import { parseExpertiseInput, MAX_EXPERTISE, type ExpertiseKey } from './expertiseAreas';

// Credentials match the public application form's limit (contacts.ts), which is what verify-invite prefills.
export const MAX_CREDENTIALS_LENGTH = 1000;
/** Expertise is a fixed list since C-24 (lib/expertiseAreas.ts): at most this many keys. */
export const MAX_SPECIALIZATIONS = MAX_EXPERTISE;

type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };

/**
 * The expertise a counselor saves (setup-profile, PUT /me/profile): 1 to MAX_EXPERTISE keys from
 * EXPERTISE_AREAS, no duplicates, in the counselor's order. Free text is refused (400).
 */
export function parseSpecializations(input: unknown): Parsed<ExpertiseKey[]> {
  return parseExpertiseInput(input);
}

/** A required credentials string: trimmed, not blank, at most MAX_CREDENTIALS_LENGTH characters. */
export function parseCredentials(input: unknown): Parsed<string> {
  if (typeof input !== 'string' || !input.trim()) return { ok: false, message: 'Credentials are required' };
  const trimmed = input.trim();
  if (trimmed.length > MAX_CREDENTIALS_LENGTH) {
    return { ok: false, message: `Credentials must be at most ${MAX_CREDENTIALS_LENGTH} characters` };
  }
  return { ok: true, value: trimmed };
}
