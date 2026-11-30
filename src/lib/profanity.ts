/**
 * TalkMindly profanity filter. Matches whole words only (with a few plain
 * suffixes), so "document", "Scunthorpe", "assessment" and "sexual assault"
 * pass while "fuck", "fucking" and "bitches" are caught.
 *
 * Crisis detection must always run BEFORE this filter: a student in crisis who
 * swears must be flagged and supported, never scolded.
 */
export const BANNED_WORDS = [
  'fuck', 'shit', 'bitch', 'asshole', 'bastard', 'cunt', 'nigger', 'retard', 'faggot',
  'suck', 'dick', 'cock', 'pussy', 'sex', 'boobs', 'penis', 'vagina', 'cum', 'horny',
  'blowjob', 'whore', 'slut',
];

const SUFFIX = '(?:s|es|ed|ing|er|ers|y|ty|ies)?';
const PROFANITY_RE = new RegExp(
  `(?<![a-z])(?:${BANNED_WORDS.join('|')})${SUFFIX}(?![a-z])`,
  'i'
);

export function containsProfanity(text: unknown): boolean {
  if (typeof text !== 'string' || !text) return false;
  return PROFANITY_RE.test(text);
}
