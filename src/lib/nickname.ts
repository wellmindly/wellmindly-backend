import { containsProfanity } from './profanity';

/**
 * TalkMindly nicknames are shown to every peer on every note and reply, so they
 * must not carry anything that identifies a student: an email, a phone number,
 * a link or social handle. Real names cannot be detected, so the rules below
 * only keep the obvious identifiers and rude words out.
 */
export const NICKNAME_MIN = 2;
export const NICKNAME_MAX = 24;

export type NicknameResult = { ok: true; value: string } | { ok: false; error: string };

const ALLOWED = /^[\p{L}\p{N} ._-]+$/u;
const URL_LIKE = /(https?:|:\/\/|www\.)/i;
const TLD_LIKE = /\.(com|net|org|edu|gov|info|io|in|co|me|app|xyz|ly|gg|dev|biz)(?![a-z])/i;

export function validateNickname(raw: unknown): NicknameResult {
  if (typeof raw !== 'string') return { ok: false, error: 'Nickname must be text' };
  const value = raw.trim().replace(/\s+/g, ' ');

  if (value.length < NICKNAME_MIN || value.length > NICKNAME_MAX) {
    return { ok: false, error: `Nickname must be ${NICKNAME_MIN} to ${NICKNAME_MAX} characters` };
  }
  if (value.includes('@')) {
    return { ok: false, error: 'Nickname cannot be an email address or a handle. Pick a name that is not yours.' };
  }
  if (URL_LIKE.test(value) || TLD_LIKE.test(value)) {
    return { ok: false, error: 'Nickname cannot contain a link or website. Pick a name that is not yours.' };
  }
  if ((value.match(/\p{N}/gu) || []).length >= 7) {
    return { ok: false, error: 'Nickname cannot contain a phone number' };
  }
  if (!ALLOWED.test(value)) {
    return { ok: false, error: 'Nickname can only use letters, numbers, spaces, dots, dashes and underscores' };
  }
  if (!/\p{L}/u.test(value)) {
    return { ok: false, error: 'Nickname needs at least one letter' };
  }
  if (containsProfanity(value)) {
    return { ok: false, error: 'Please pick a friendly nickname. Strong language is not allowed.' };
  }
  return { ok: true, value };
}
