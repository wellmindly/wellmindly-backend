/**
 * TalkMindly profanity filter. Matches whole words only (with a few plain
 * suffixes), so "document", "Scunthorpe", "assessment" and "sexual assault"
 * pass while "fuck", "fucking" and "bitches" are caught. Light obfuscation is
 * undone first: leetspeak (sh1t, $hit), repeated letters (fuuuck), and letters
 * spaced or dotted out ("f u c k", "f.u.c.k").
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
const collapseAll = (w: string) => w.replace(/([a-z])\1+/g, '$1');
const build = (words: string[]) =>
  new RegExp(`(?<![a-z])(?:${words.join('|')})${SUFFIX}(?![a-z])`);

const PROFANITY_RE = build(BANNED_WORDS);
// "Niger" the country collapses from "nigger", so that word is excluded from the fully-collapsed check.
const COLLAPSED_RE = build(BANNED_WORDS.filter((w) => w !== 'nigger').map(collapseAll));

const LEET: Record<string, string> = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '@': 'a', '$': 's' };

function normalize(input: string): string {
  let t = input.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  t = t.replace(/[\u200b-\u200f\u2060\ufeff]/g, '');
  // leetspeak only inside tokens that already contain letters
  t = t
    .split(/(\s+)/)
    .map((tok) => (/[a-z]/.test(tok) ? tok.replace(/[01345@$]|(?<=[a-z])!(?=[a-z])/g, (c) => LEET[c] ?? (c === '!' ? 'i' : c)) : tok))
    .join('');
  // join runs of 3+ single letters separated by spaces or dots: "f u c k" -> "fuck"
  t = t.replace(/(?<![a-z])(?:[a-z][\s.\-_]+){2,}[a-z](?![a-z])/g, (m) => m.replace(/[\s.\-_]+/g, ''));
  return t;
}

export function containsProfanity(text: unknown): boolean {
  if (typeof text !== 'string' || !text) return false;
  const t = normalize(text.length > 20000 ? text.slice(0, 20000) : text);
  if (PROFANITY_RE.test(t)) return true;
  if (PROFANITY_RE.test(t.replace(/([a-z])\1{2,}/g, '$1'))) return true;
  if (PROFANITY_RE.test(t.replace(/([a-z])\1{2,}/g, '$1$1'))) return true;
  return COLLAPSED_RE.test(t.replace(/([a-z])\1+/g, '$1'));
}
