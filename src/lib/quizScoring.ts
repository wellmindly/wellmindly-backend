import { bandForAnswers, bandLabelForResult } from './wellbeing';

/**
 * Server-side scoring for the Discover quizzes the student app offers.
 *
 * POST /api/quizzes/submit used to store whatever title, score and label the
 * client sent. It now accepts only the quizzes listed here and works the score,
 * label and stored answers out itself from the student's answers.
 *
 * Everything below is a deliberate port of frontend-student
 * `components/discover/types.ts` (scoreProfile, pickArchetype, TESTS),
 * `components/discover/rank.ts` (rankProfile, scoreValues) and
 * `lib/checkinCopy.ts` (emotionalLabelFor). It cannot be imported across the
 * process boundary: if you change a rule there, change it here and regenerate
 * the fixtures in src/tests/fixtures/quizScoring.json.
 */

export type QuizKind = 'wellbeing' | 'emotional' | 'mood' | 'strengths' | 'bigfive' | 'values' | 'type';

export interface KnownQuiz {
  kind: QuizKind;
  /** Title of the Quiz row new results attach to (created from this table, never from client input). */
  title: string;
  /** Older titles the app has sent for the same instrument (lower case). */
  aliases: string[];
  category: string;
  description: string;
  /** Maximum of the overall score the app shows (the five unscored quizzes use a fixed 100). */
  maxScore: number;
  totalQuestions: number;
}

export const KNOWN_QUIZZES: Record<QuizKind, KnownQuiz> = {
  wellbeing: { kind: 'wellbeing', title: 'Wellbeing check-in', aliases: ['phq-9 screening'], category: 'Self-check', description: 'Five questions on how the last two weeks have felt.', maxScore: 15, totalQuestions: 5 },
  emotional: { kind: 'emotional', title: 'Emotional check-in', aliases: [], category: 'Wellbeing', description: 'A two-minute snapshot of how you are doing.', maxScore: 30, totalQuestions: 6 },
  mood: { kind: 'mood', title: 'Mood snapshot', aliases: [], category: 'Quick', description: 'A one-tap picture check.', maxScore: 100, totalQuestions: 1 },
  strengths: { kind: 'strengths', title: 'Signature strengths', aliases: [], category: 'Strengths', description: 'Your top five character strengths.', maxScore: 100, totalQuestions: 12 },
  bigfive: { kind: 'bigfive', title: 'Personality profile', aliases: [], category: 'Identity', description: 'Five core traits that add up to an archetype.', maxScore: 100, totalQuestions: 10 },
  values: { kind: 'values', title: 'What matters most', aliases: [], category: 'Values', description: 'A quick this-or-that about your values.', maxScore: 100, totalQuestions: 9 },
  type: { kind: 'type', title: 'Strength & shadow', aliases: [], category: 'Insight', description: 'Your greatest strength and its flip side.', maxScore: 100, totalQuestions: 8 },
};

/** The known quiz for a title the client sent (exact, case-insensitive, trimmed), or null. */
export function knownQuizForTitle(title: unknown): KnownQuiz | null {
  if (typeof title !== 'string') return null;
  const t = title.trim().toLowerCase();
  for (const q of Object.values(KNOWN_QUIZZES)) {
    if (q.title.toLowerCase() === t || q.aliases.includes(t)) return q;
  }
  return null;
}

/**
 * The maximum a stored Emotional check-in result is scored out of. Since #57 the server scores
 * it (scoreEmotional: six questions, 1-5 each), so its scale is KNOWN_QUIZZES.emotional (30),
 * whatever the Quiz row says: the seed's row says 35 (it seeds seven questions). Every other
 * quiz keeps its row's maximum (older wellbeing rows, e.g. "PHQ-9 Screening", may be on another
 * scale). Reads only; no stored data changes.
 */
export function storedMaxScore(quiz: { title: string; maxScore: number }): number {
  return knownQuizForTitle(quiz.title)?.kind === 'emotional' ? KNOWN_QUIZZES.emotional.maxScore : quiz.maxScore;
}

/**
 * The severity band a university sees for one result, or null when the quiz has no severity
 * scale with a known direction (such results are counted, never banded). Only the two check-ins
 * qualify:
 *  - Wellbeing check-in (and its older title "PHQ-9 Screening"): higher is heavier, banded as
 *    before by bandLabelForResult (the 0-15 bands, or the share of the row's maximum for an older
 *    row on another scale).
 *  - Emotional check-in: higher is better (30 = feeling steady), so it takes the label the student
 *    was shown (emotionalLabelFor).
 * Left out on purpose: the five self-reflection quizzes the server scores 100 or a mood tone
 * (Mood snapshot, Signature strengths, Personality profile, What matters most, Strength & shadow),
 * the older seed-only quizzes (Mental load, Headspace, Your circle, Running on empty: agree-scales
 * where higher is better, with no bands; Your season: this-or-that, no direction) and any title
 * this module does not know.
 */
export function severityBandForResult(quiz: { title: string; category: string; maxScore: number }, overallScore: number): string | null {
  const kind = knownQuizForTitle(quiz.title)?.kind;
  if (kind === 'emotional') return emotionalLabelFor(overallScore);
  if (kind === 'wellbeing') return bandLabelForResult(quiz, overallScore);
  return null;
}

/* ------------------------------------------------------------ definitions */

interface ProfileDef {
  /** Dimension of each question, in question order. */
  dims: string[];
  /** Answer range; the app's default scale is 1-5. */
  min: number;
  max: number;
  /** An unanswered question counts as this (scoreProfile's fallback). */
  fallback: number;
}

const PROFILES: Partial<Record<QuizKind, ProfileDef>> = {
  wellbeing: { dims: ['Interest', 'Mood', 'Sleep', 'Energy', 'Appetite'], min: 0, max: 3, fallback: 0 },
  emotional: { dims: ['Good spirits', 'Calm', 'Energy', 'Rested', 'Engaged', 'Connection'], min: 1, max: 5, fallback: 3 },
  strengths: {
    dims: ['Curiosity', 'Creativity', 'Perseverance', 'Kindness', 'Leadership', 'Fairness', 'Humour', 'Bravery', 'Love of learning', 'Gratitude', 'Teamwork', 'Hope'],
    min: 1, max: 5, fallback: 3,
  },
  bigfive: {
    dims: ['Openness', 'Openness', 'Conscientiousness', 'Conscientiousness', 'Extraversion', 'Extraversion', 'Warmth', 'Warmth', 'Steadiness', 'Steadiness'],
    min: 1, max: 5, fallback: 3,
  },
  type: {
    dims: ['The Empath', 'The Empath', 'The Achiever', 'The Achiever', 'The Free Spirit', 'The Free Spirit', 'The Peacemaker', 'The Peacemaker'],
    min: 1, max: 5, fallback: 3,
  },
};

const STRENGTHS_TOP_N = 5;

/** The nine this-or-that pairs of "What matters most", as the two values on offer. */
const VALUE_PAIRS: [string, string][] = [
  ['Adventure', 'Security'],
  ['Connection', 'Achievement'],
  ['Freedom', 'Growth'],
  ['Adventure', 'Connection'],
  ['Achievement', 'Security'],
  ['Connection', 'Growth'],
  ['Freedom', 'Security'],
  ['Growth', 'Achievement'],
  ['Freedom', 'Adventure'],
];

const MOOD_OPTIONS: { label: string; tone: number }[] = [
  { label: 'Bright', tone: 88 },
  { label: 'Steady', tone: 64 },
  { label: 'Tangled', tone: 40 },
  { label: 'Heavy', tone: 20 },
  { label: 'Tender', tone: 48 },
  { label: 'Wired', tone: 55 },
];

const ARCHETYPES = [
  { when: ['Openness', 'Extraversion'], name: 'The Explorer', desc: 'Curious and outgoing, chasing new experiences and bringing people along.' },
  { when: ['Conscientiousness', 'Steadiness'], name: 'The Anchor', desc: 'Reliable and calm, the steady one others lean on.' },
  { when: ['Warmth', 'Extraversion'], name: 'The Connector', desc: 'Warm and social, building bridges and bringing energy to a room.' },
  { when: ['Openness', 'Conscientiousness'], name: 'The Architect', desc: 'Imaginative and disciplined, turning big ideas into real things.' },
  { when: ['Warmth', 'Steadiness'], name: 'The Harmoniser', desc: 'Caring and even-keeled, keeping things calm and kind.' },
  { when: ['Openness', 'Steadiness'], name: 'The Seeker', desc: 'Curious and unhurried: ideas are your playground, and you explore them from a calm place.' },
  { when: ['Openness', 'Warmth'], name: 'The Storyteller', desc: "Imaginative and warm, drawn to people's stories and the ideas behind them." },
  { when: ['Conscientiousness', 'Extraversion'], name: 'The Driver', desc: 'Organised and outgoing, getting things moving and bringing people with you.' },
  { when: ['Conscientiousness', 'Warmth'], name: 'The Caretaker', desc: 'Dependable and kind, the one who remembers and follows through for others.' },
  { when: ['Extraversion', 'Steadiness'], name: 'The Spark', desc: 'Outgoing and hard to rattle, bringing energy that stays steady under pressure.' },
];

const EMOTIONAL_BANDS: { minPct: number; label: string }[] = [
  { minPct: 70, label: 'Feeling steady' },
  { minPct: 50, label: 'Mostly okay' },
  { minPct: 30, label: 'Running a bit low' },
  { minPct: 0, label: 'A heavy stretch' },
];

/* --------------------------------------------------------------- scoring */

/** Per-dimension 0-100 average of the answers (frontend scoreProfile). */
export function scoreProfile(def: ProfileDef, resp: (number | null | undefined)[]): Record<string, number> {
  const sum: Record<string, number> = {};
  const count: Record<string, number> = {};
  const range = def.max - def.min || 1;
  def.dims.forEach((d, i) => {
    const r = resp[i];
    const v = typeof r === 'number' ? r : def.fallback;
    sum[d] = (sum[d] || 0) + v;
    count[d] = (count[d] || 0) + 1;
  });
  const out: Record<string, number> = {};
  for (const d of Object.keys(sum)) out[d] = Math.round(((sum[d] / count[d] - def.min) / range) * 100);
  return out;
}

/** Highest score first; equal scores keep the order the dimensions were asked in (frontend rankProfile). */
export function rankDims(scores: Record<string, number>): { name: string; score: number }[] {
  return Object.entries(scores)
    .filter(([, v]) => typeof v === 'number' && Number.isFinite(v))
    .map(([name, score], i) => ({ name, score, i }))
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .map(({ name, score }) => ({ name, score }));
}

export function pickArchetype(scores: Record<string, number>): { name: string; desc: string; when?: string[] } {
  const r = rankDims(scores);
  // Every trait the same: nothing leads, so do not invent a leader.
  if (r.length > 1 && r.every((x) => x.score === r[0].score)) {
    return { name: 'The All-rounder', desc: 'Your five traits sit level, so none of them leads. You can flex to whatever the day needs.' };
  }
  const top = [r[0]?.name, r[1]?.name];
  for (const a of ARCHETYPES) {
    if (a.when.every((w) => top.includes(w))) return a;
  }
  return { name: 'Your own mix', desc: 'You lead with ' + top.filter(Boolean).map((t) => t.toLowerCase()).join(' and ') + '.' };
}

/** Frontend scoreValues: % of its pairs each value was chosen in, head-to-head tie-break, groups still level. */
export function scoreValues(responses: (string | null | undefined)[]): { scores: Record<string, number>; order: string[]; levels: string[][] } {
  const appeared: Record<string, number> = {};
  const chosen: Record<string, number> = {};
  const first: string[] = [];
  for (const p of VALUE_PAIRS) {
    for (const v of p) {
      if (!(v in appeared)) {
        appeared[v] = 0;
        chosen[v] = 0;
        first.push(v);
      }
      appeared[v] += 1;
    }
  }
  for (const v of responses) if (typeof v === 'string' && v in chosen) chosen[v] += 1;

  const h2h: Record<string, number> = Object.fromEntries(first.map((v) => [v, 0]));
  VALUE_PAIRS.forEach((p, i) => {
    const pick = responses[i];
    const other = p.find((o) => o !== pick);
    if (!pick || !other || !(pick in chosen)) return;
    if (chosen[pick] === chosen[other]) h2h[pick] += 1;
  });

  const order = [...first].sort((a, b) => chosen[b] - chosen[a] || h2h[b] - h2h[a] || first.indexOf(a) - first.indexOf(b));
  const levels: string[][] = [];
  order.forEach((v, i) => {
    const prev = order[i - 1];
    if (prev && chosen[prev] === chosen[v] && h2h[prev] === h2h[v]) {
      const g = levels[levels.length - 1];
      if (g && g.includes(prev)) g.push(v);
      else levels.push([prev, v]);
    }
  });
  const scores: Record<string, number> = {};
  order.forEach((v) => {
    scores[v] = appeared[v] ? Math.round((chosen[v] / appeared[v]) * 100) : 0;
  });
  return { scores, order, levels };
}

export function emotionalPct(total: number, itemCount = 6): number {
  const min = itemCount;
  const max = itemCount * 5;
  return Math.round(Math.max(0, Math.min(1, (total - min) / (max - min))) * 100);
}

export function emotionalLabelFor(total: number): string {
  const pct = emotionalPct(total);
  return (EMOTIONAL_BANDS.find((b) => pct >= b.minPct) ?? EMOTIONAL_BANDS[EMOTIONAL_BANDS.length - 1]).label;
}

/* ------------------------------------------------------- derive a result */

export type Derived =
  | { ok: true; overallScore: number; classification: string; answers: Record<string, unknown> }
  | { ok: false; error: string };

const fail = (error: string): Derived => ({ ok: false, error });

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Rating a stored per-dimension percent stands for (what the app's guest sync does). */
const ratingFromPercent = (p: number, def: ProfileDef) => Math.round((p / 100) * (def.max - def.min)) + def.min;

function readResponses(def: ProfileDef, raw: unknown): { ok: true; resp: (number | null)[] } | { ok: false; error: string } {
  if (!Array.isArray(raw) || raw.length !== def.dims.length) return { ok: false, error: `answers.responses must list ${def.dims.length} answers` };
  const resp: (number | null)[] = [];
  for (const r of raw) {
    if (r === null || r === undefined) resp.push(null);
    else if (typeof r === 'number' && Number.isInteger(r) && r >= def.min && r <= def.max) resp.push(r);
    else return { ok: false, error: `Each answer must be a whole number from ${def.min} to ${def.max}` };
  }
  return { ok: true, resp };
}

/** Scores sent without the raw answers (the app's guest-result sync): every dimension, 0-100. */
function readScores(names: string[], raw: unknown): { ok: true; scores: Record<string, number> } | { ok: false; error: string } {
  if (!isRecord(raw)) return { ok: false, error: 'answers.responses or answers.scores is required' };
  for (const n of names) {
    const v = raw[n];
    if (typeof v !== 'number' || !Number.isFinite(v)) return { ok: false, error: 'answers.scores is missing a dimension' };
  }
  // Keep the order the client sent: for values it is the resolved order, for the
  // rest it is the question order the ranking tie rule uses.
  const scores: Record<string, number> = {};
  for (const n of Object.keys(raw)) {
    if (names.includes(n)) scores[n] = Math.round(Math.max(0, Math.min(100, raw[n] as number)));
  }
  return { ok: true, scores };
}

/**
 * Works the overall score, label and the answers to store out of what the
 * student answered. Nothing the client says about its own score, label,
 * category or max reaches the result.
 */
export function deriveResult(quiz: KnownQuiz, body: Record<string, unknown>): Derived {
  const a = isRecord(body.answers) ? body.answers : {};

  if (quiz.kind === 'mood') {
    const labelIn = [a.label, body.classification, a.summary].find((x) => typeof x === 'string' && MOOD_OPTIONS.some((o) => o.label === x));
    const toneIn = [a.tone, body.overallScore].find((x) => typeof x === 'number' && MOOD_OPTIONS.some((o) => o.tone === x));
    const opt = MOOD_OPTIONS.find((o) => o.label === labelIn) ?? MOOD_OPTIONS.find((o) => o.tone === toneIn);
    if (!opt) return fail('Unknown mood option');
    return { ok: true, overallScore: opt.tone, classification: opt.label, answers: { tone: opt.tone, label: opt.label, summary: opt.label } };
  }

  if (quiz.kind === 'values') {
    const names = Array.from(new Set(VALUE_PAIRS.flat()));
    let result: ReturnType<typeof scoreValues>;
    let responses: (string | null)[] | undefined;
    if (a.responses !== undefined) {
      if (!Array.isArray(a.responses) || a.responses.length !== VALUE_PAIRS.length) return fail(`answers.responses must list ${VALUE_PAIRS.length} choices`);
      responses = [];
      for (let i = 0; i < VALUE_PAIRS.length; i++) {
        const r = a.responses[i];
        if (r === null || r === undefined) responses.push(null);
        else if (typeof r === 'string' && VALUE_PAIRS[i].includes(r)) responses.push(r);
        else return fail('Each choice must be one of the two values offered');
      }
      result = scoreValues(responses);
    } else {
      // Guest sync: the resolved order is the key order of the saved scores.
      const s = readScores(names, a.scores);
      if (!s.ok) return fail(s.error);
      const order = Object.entries(s.scores).map(([n, v], i) => ({ n, v, i })).sort((x, y) => y.v - x.v || x.i - y.i).map((x) => x.n);
      const ordered: Record<string, number> = {};
      order.forEach((n) => (ordered[n] = s.scores[n]));
      const levels: string[][] = [];
      order.forEach((n, i) => {
        const prev = order[i - 1];
        if (prev && s.scores[prev] === s.scores[n]) {
          const g = levels[levels.length - 1];
          if (g && g.includes(prev)) g.push(n);
          else levels.push([prev, n]);
        }
      });
      result = { scores: ordered, order, levels };
    }
    const top = result.order.slice(0, 2);
    const summary = top.join(' + ');
    const answers: Record<string, unknown> = { top, summary, scores: result.scores, levels: result.levels };
    if (responses) answers.responses = responses;
    return { ok: true, overallScore: 100, classification: summary, answers };
  }

  const def = PROFILES[quiz.kind]!;
  const names = Array.from(new Set(def.dims));
  let scores: Record<string, number>;
  let responses: (number | null)[] | undefined;
  let sumFromScores = 0;
  if (a.responses !== undefined) {
    const r = readResponses(def, a.responses);
    if (!r.ok) return fail(r.error);
    responses = r.resp;
    scores = scoreProfile(def, r.resp);
  } else {
    const s = readScores(names, a.scores);
    if (!s.ok) return fail(s.error);
    scores = s.scores;
    sumFromScores = names.reduce((t, n) => t + ratingFromPercent(scores[n], def), 0);
  }
  const ranked = rankDims(scores);

  if (quiz.kind === 'strengths') {
    const top = ranked.slice(0, STRENGTHS_TOP_N).map((x) => x.name);
    const summary = top.join(', ');
    const answers: Record<string, unknown> = { scores, top, summary };
    if (responses) answers.responses = responses;
    return { ok: true, overallScore: 100, classification: summary, answers };
  }
  if (quiz.kind === 'type') {
    const top = ranked[0].name;
    const answers: Record<string, unknown> = { scores, top: [top], summary: top };
    if (responses) answers.responses = responses;
    return { ok: true, overallScore: 100, classification: top, answers };
  }
  if (quiz.kind === 'bigfive') {
    const archetype = pickArchetype(scores);
    const answers: Record<string, unknown> = { scores, archetype };
    if (responses) answers.responses = responses;
    return { ok: true, overallScore: 100, classification: archetype.name, answers };
  }

  // The two check-ins: a real total, and a band label worked out from it.
  const sum = responses ? responses.reduce<number>((t, r) => t + (r ?? def.fallback), 0) : sumFromScores;
  const classification = quiz.kind === 'wellbeing' ? bandForAnswers(sum, scores).label : emotionalLabelFor(sum);
  const answers: Record<string, unknown> = { scores, summary: classification };
  if (responses) answers.responses = responses;
  return { ok: true, overallScore: sum, classification, answers };
}
