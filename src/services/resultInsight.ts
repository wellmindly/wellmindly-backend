import { detectCrisis } from '../lib/crisisDetection';
import { bandFor, WELLBEING_MAX_SCORE } from '../lib/wellbeing';
import type { ResultInsight, ResultInsightInput } from '../utils/ai';

/**
 * "Your summary" on a quiz result: which results may get one, what the AI is
 * told, and a small in-memory cache so a result costs one generation, not one
 * per page view. No table, nothing stored.
 *
 * What the AI sees is built here from a fixed list of dimension names, never
 * from client-supplied text: stored answers are whatever the student's app
 * posted, so anything outside the whitelist is dropped before it can reach a
 * prompt. The stored answers of the Discover quizzes hold no free text; the
 * crisis scan below is for the day one does.
 */

export type InsightKind = 'strengths' | 'bigfive' | 'values' | 'type' | 'emotional' | 'wellbeing';

/** Dimension names per quiz, copied from frontend-student `components/discover/types.ts`. */
const DIMENSIONS: Record<InsightKind, readonly string[]> = {
  strengths: [
    'Curiosity', 'Creativity', 'Perseverance', 'Kindness', 'Leadership', 'Fairness',
    'Humour', 'Bravery', 'Love of learning', 'Gratitude', 'Teamwork', 'Hope',
  ],
  bigfive: ['Openness', 'Conscientiousness', 'Extraversion', 'Warmth', 'Steadiness'],
  values: ['Adventure', 'Security', 'Connection', 'Achievement', 'Freedom', 'Growth'],
  type: ['The Empath', 'The Achiever', 'The Free Spirit', 'The Peacemaker'],
  emotional: ['Good spirits', 'Calm', 'Energy', 'Rested', 'Engaged', 'Connection'],
  wellbeing: ['Interest', 'Mood', 'Sleep', 'Energy', 'Appetite'],
};

const SCALE_NOTE: Record<InsightKind, string> = {
  strengths: 'Each dimension is a character strength; higher means it is more like the student.',
  bigfive: 'Each dimension is a personality trait; higher means it is more like the student.',
  values: 'Each dimension is a value; the number is how many of the student\'s this-or-that choices went to it (each value appears in a few of the pairs).',
  type: 'Each dimension is a style of strength; higher means it is more like the student.',
  emotional: 'Each dimension is about the last two weeks; higher means it felt better.',
  wellbeing:
    'Each dimension is about the last two weeks; higher means it came up more often. Keep the tone gentle and plain.',
};

/**
 * Exact quiz titles the app uses for each kind (lower case), including the
 * pre-rename title of the wellbeing check-in. Matching is exact on purpose:
 * POST /quizzes/submit auto-creates a Quiz from whatever title a client sends,
 * so a title such as "phq <anything>" must never count as a known quiz.
 */
const TITLE_TO_KIND: Record<string, InsightKind> = {
  'signature strengths': 'strengths',
  'personality profile': 'bigfive',
  'what matters most': 'values',
  'strength & shadow': 'type',
  'emotional check-in': 'emotional',
  'wellbeing check-in': 'wellbeing',
  'phq-9 screening': 'wellbeing',
};

/** What the AI is told the quiz is called. Fixed here, never taken from the database row. */
const QUIZ_LABEL: Record<InsightKind, string> = {
  strengths: 'Signature strengths',
  bigfive: 'Personality profile',
  values: 'What matters most',
  type: 'Strength & shadow',
  emotional: 'Emotional check-in',
  wellbeing: 'Wellbeing check-in',
};

export function insightKindForTitle(title: string | null | undefined): InsightKind | null {
  const t = (title ?? '').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(TITLE_TO_KIND, t) ? TITLE_TO_KIND[t] : null;
}

export type InsightGate =
  | { ok: true; input: ResultInsightInput }
  | { ok: false; reason: 'unsupported' | 'support' };

function levelWord(percent: number): string {
  if (percent >= 75) return 'high';
  if (percent >= 55) return 'fairly high';
  if (percent >= 35) return 'middle';
  if (percent >= 15) return 'lower';
  return 'low';
}

/** Every string anywhere in a stored answers object (bounded). */
function collectStrings(value: unknown, out: string[] = [], depth = 0): string[] {
  if (out.length > 500 || depth > 6) return out;
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => collectStrings(v, out, depth + 1));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      out.push(k);
      collectStrings(v, out, depth + 1);
    }
  }
  return out;
}

/**
 * Decides whether a stored result may get an AI summary and, if so, builds the
 * only data the AI will see.
 *
 *  - Unknown quizzes (the mood picture, anything new) are unsupported.
 *  - The two check-ins only qualify in their lighter bands. A heavier band
 *    gets no AI text at all: the page shows its fixed copy and the support
 *    block instead (`supportFirst` in frontend-student `lib/checkinCopy.ts`).
 *  - Any stored string that trips the crisis detector ends it as 'support'.
 */
export function buildInsightInput(
  quiz: { title: string; maxScore: number },
  overallScore: number,
  answers: unknown
): InsightGate {
  const kind = insightKindForTitle(quiz.title);
  if (!kind) return { ok: false, reason: 'unsupported' };

  // Recall wins: any hit means no AI text and the support block.
  for (const s of collectStrings(answers)) {
    if (detectCrisis(s).isCrisis) return { ok: false, reason: 'support' };
  }

  if (kind === 'wellbeing') {
    if (quiz.maxScore !== WELLBEING_MAX_SCORE) return { ok: false, reason: 'unsupported' };
    const band = bandFor(overallScore);
    if (band.id === 'demanding' || band.id === 'heavy') return { ok: false, reason: 'support' };
  }
  if (kind === 'emotional') {
    const items = DIMENSIONS.emotional.length;
    const pct = ((overallScore - items) / (items * 5 - items)) * 100;
    if (!Number.isFinite(pct) || pct < 50) return { ok: false, reason: 'support' };
  }

  const a = answers && typeof answers === 'object' ? (answers as Record<string, unknown>) : null;
  if (!a) return { ok: false, reason: 'unsupported' };
  const allowed = new Set(DIMENSIONS[kind]);

  let dims: { name: string; value: number; detail: string }[] = [];
  if (kind === 'values') {
    // Pairs quiz: the stored responses are the value picked on each pair.
    const responses = Array.isArray(a.responses) ? a.responses : [];
    const tally = new Map<string, number>();
    for (const r of responses.slice(0, 40)) {
      if (typeof r === 'string' && allowed.has(r)) tally.set(r, (tally.get(r) ?? 0) + 1);
    }
    const picks = Math.max(1, Math.min(40, responses.length));
    dims = DIMENSIONS.values.map((name) => {
      const n = tally.get(name) ?? 0;
      return { name, value: n, detail: n === 0 ? 'never chosen' : `chosen ${n} of ${picks} choices` };
    });
  } else {
    const scores = a.scores && typeof a.scores === 'object' ? (a.scores as Record<string, unknown>) : {};
    for (const name of DIMENSIONS[kind]) {
      const v = scores[name];
      if (typeof v === 'number' && Number.isFinite(v)) {
        const pct = Math.max(0, Math.min(100, Math.round(v)));
        dims.push({ name, value: pct, detail: `${levelWord(pct)} (${pct} of 100)` });
      }
    }
  }

  // Too little to say anything specific.
  if (dims.length < 3) return { ok: false, reason: 'unsupported' };
  dims.sort((x, y) => y.value - x.value);

  return {
    ok: true,
    input: {
      quizTitle: QUIZ_LABEL[kind],
      scaleNote: SCALE_NOTE[kind],
      dimensions: dims.map((d) => ({ name: d.name, detail: d.detail })),
    },
  };
}

/* ---------------------------------------------------------------- cache */

export const INSIGHT_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
export const INSIGHT_FAILURE_TTL_MS = 60 * 1000;
export const INSIGHT_CACHE_MAX_ENTRIES = 500;

interface CacheEntry {
  expires: number;
  /** Shared by concurrent requests, so one result is generated once. */
  value: Promise<ResultInsight | null>;
}

const cache = new Map<string, CacheEntry>();

export function clearInsightCache(): void {
  cache.clear();
  budget.clear();
}

/** Drops every cached summary of one student (account deletion). */
export function clearInsightCacheForUser(userId: string): void {
  const prefix = `${userId}:`;
  for (const k of cache.keys()) if (k.startsWith(prefix)) cache.delete(k);
  budget.delete(userId);
}

/** True when a summary (or a recent failure) is cached, so no AI call would be made. */
export function hasCachedInsight(key: string, now: number = Date.now()): boolean {
  const hit = cache.get(key);
  return !!hit && hit.expires > now;
}

/* Per-student limit on uncached generations. Cached views are free. */
export const INSIGHT_BUDGET_PER_HOUR = 20;
const BUDGET_WINDOW_MS = 60 * 60 * 1000;
const budget = new Map<string, number[]>();

/** Counts one generation for the student; false when they are over the hourly limit. */
export function consumeInsightBudget(userId: string, now: number = Date.now()): boolean {
  const recent = (budget.get(userId) ?? []).filter((t) => now - t < BUDGET_WINDOW_MS);
  if (recent.length >= INSIGHT_BUDGET_PER_HOUR) {
    budget.set(userId, recent);
    return false;
  }
  recent.push(now);
  budget.set(userId, recent);
  if (budget.size > 5000) {
    for (const [k, v] of budget) if (!v.some((t) => now - t < BUDGET_WINDOW_MS)) budget.delete(k);
  }
  return true;
}

export function insightCacheSize(): number {
  return cache.size;
}

/**
 * Returns the cached summary for a result, or runs `generate` once and caches
 * it. Failures are remembered for a minute so an AI outage does not make every
 * page view wait out the time budget. Bounded: oldest entries go first.
 */
export function getOrGenerateInsight(
  key: string,
  generate: () => Promise<ResultInsight | null>,
  now: number = Date.now()
): Promise<ResultInsight | null> {
  const hit = cache.get(key);
  if (hit && hit.expires > now) return hit.value;
  if (hit) cache.delete(key);

  const entry: CacheEntry = {
    expires: now + INSIGHT_CACHE_TTL_MS,
    value: generate().catch(() => null),
  };
  cache.set(key, entry);
  entry.value.then((v) => {
    if (!v && cache.get(key) === entry) entry.expires = Date.now() + INSIGHT_FAILURE_TTL_MS;
  });

  // Drop expired entries first, then the oldest, to stay bounded.
  if (cache.size > INSIGHT_CACHE_MAX_ENTRIES) {
    for (const [k, e] of cache) {
      if (e.expires <= now) cache.delete(k);
    }
    while (cache.size > INSIGHT_CACHE_MAX_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }
  return entry.value;
}
