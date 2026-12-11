/**
 * Validation for the counselor-entered profile fields that students see
 * (setup-profile and PUT /me/profile). Nothing here invents a value: a missing
 * list is an empty list, and the apps show no tags for it.
 */

export const MAX_SPECIALIZATIONS = 20;
export const MAX_SPECIALIZATION_LENGTH = 80;
export const MAX_CREDENTIALS_LENGTH = 300;

type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };

/**
 * `undefined` or `null` -> []. Otherwise an array of strings, each trimmed and
 * non-empty, at most MAX_SPECIALIZATION_LENGTH characters, at most
 * MAX_SPECIALIZATIONS entries. Case-insensitive duplicates keep the first.
 */
export function parseSpecializations(input: unknown): Parsed<string[]> {
  if (input === undefined || input === null) return { ok: true, value: [] };
  if (!Array.isArray(input)) return { ok: false, message: 'Specializations must be a list of text items' };

  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of input) {
    if (typeof item !== 'string') return { ok: false, message: 'Specializations must be a list of text items' };
    const trimmed = item.trim();
    if (!trimmed) return { ok: false, message: 'Specializations cannot be blank' };
    if (trimmed.length > MAX_SPECIALIZATION_LENGTH) {
      return { ok: false, message: `Each specialization must be at most ${MAX_SPECIALIZATION_LENGTH} characters` };
    }
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  if (out.length > MAX_SPECIALIZATIONS) {
    return { ok: false, message: `Add at most ${MAX_SPECIALIZATIONS} specializations` };
  }
  return { ok: true, value: out };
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
