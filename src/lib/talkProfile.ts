import { detectCrisis } from './crisisDetection';

// The avatar keys the student app offers (components/talk/types.ts AVATARS).
export const TALK_AVATARS = ['panda', 'fox', 'owl', 'koala', 'rabbit', 'tiger', 'bear', 'lion', 'cat', 'frog'] as const;
export const DEFAULT_TALK_AVATAR = 'panda';
export const TALK_BIO_MAX_CHARS = 160;

const AVATAR_SET = new Set<string>(TALK_AVATARS);

export const isValidTalkAvatar = (v: unknown): v is string => typeof v === 'string' && AVATAR_SET.has(v);

/** Output-side guard: rows written before validation may hold any string. */
export const safeTalkAvatar = (v: unknown): string => (isValidTalkAvatar(v) ? v : DEFAULT_TALK_AVATAR);

// C0/C1 controls (keeps nothing that can break lines or terminals), plus bidi and zero-width marks.
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001F\u007F-\u009F​-‏‪-‮⁦-⁩﻿]/g;

export type PreparedBio =
  | { ok: true; value: string | null; isCrisis: boolean }
  | { ok: false; error: string };

/**
 * Validates a bio. Crisis detection runs on the raw text first: a crisis bio is
 * never rejected for length, it is kept (cut to the cap) and reported so the
 * team is alerted. Recall wins.
 */
export function prepareBio(raw: string | null): PreparedBio {
  if (raw === null) return { ok: true, value: null, isCrisis: false };
  const isCrisis = detectCrisis(raw).isCrisis;
  const cleaned = raw.replace(/[\r\n\t]+/g, ' ').replace(CONTROL_RE, '').trim();
  if (cleaned.length > TALK_BIO_MAX_CHARS && !isCrisis) {
    return { ok: false, error: `Bio must be ${TALK_BIO_MAX_CHARS} characters or fewer` };
  }
  const value = cleaned.slice(0, TALK_BIO_MAX_CHARS);
  return { ok: true, value: value.length ? value : null, isCrisis };
}
