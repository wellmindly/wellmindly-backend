/**
 * Counselor expertise as a fixed list (C-24). Stored in CounselorProfile.specializations as keys.
 *
 * Rows saved before this list existed hold free text. They are not rewritten: on read,
 * expertiseFromStored maps the known live values to keys (LEGACY_EXPERTISE) and drops anything
 * else from what students see. A row is stored as keys the next time its counselor saves.
 *
 * Writes (setup-profile, PUT /me/profile) accept keys only: 1 to MAX_EXPERTISE, no duplicates.
 */

/** Stable keys and the labels students see, in the order the pickers show them. */
export const EXPERTISE_AREAS = [
  { key: 'academic_stress', label: 'Academic stress' },
  { key: 'exam_anxiety', label: 'Exam anxiety' },
  { key: 'anxiety', label: 'Anxiety' },
  { key: 'low_mood', label: 'Low mood & depression' },
  { key: 'burnout', label: 'Burnout' },
  { key: 'procrastination', label: 'Procrastination & focus' },
  { key: 'sleep', label: 'Sleep' },
  { key: 'self_esteem', label: 'Self-esteem & confidence' },
  { key: 'relationships', label: 'Relationships' },
  { key: 'family', label: 'Family issues' },
  { key: 'loneliness', label: 'Loneliness & homesickness' },
  { key: 'career', label: 'Career & direction' },
  { key: 'grief', label: 'Grief & loss' },
  { key: 'trauma', label: 'Trauma' },
  { key: 'self_harm', label: 'Self-harm & suicidal thoughts' },
  { key: 'lgbtq', label: 'LGBTQ+ affirmative' },
  { key: 'gender_identity', label: 'Gender & identity' },
  { key: 'mens_issues', label: "Men's issues" },
] as const;

export type ExpertiseKey = (typeof EXPERTISE_AREAS)[number]['key'];
export type Expertise = { key: ExpertiseKey; label: string };

/** Most areas a counselor lists (and that any response carries). */
export const MAX_EXPERTISE = 6;

const LABELS = new Map<string, string>(EXPERTISE_AREAS.map((a) => [a.key, a.label]));
export const isExpertiseKey = (v: unknown): v is ExpertiseKey => typeof v === 'string' && LABELS.has(v);

/** Case- and whitespace-insensitive form used to match legacy free text. */
const normalise = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * The free-text values live before C-24, mapped to keys. Matched after `normalise`, so case and
 * spacing do not matter. One entry is two phrases that were saved without a separator.
 */
const LEGACY_SOURCE: [string, ExpertiseKey[]][] = [
  ['Academic Stress', ['academic_stress']],
  ['Academic Stress & Burnout Management', ['academic_stress', 'burnout']],
  ['Direction & Purpose Alignment', ['career']],
  ['Chronic Stress & Nervous System RegulationExam & Performance Anxiety Reduction', ['anxiety', 'exam_anxiety']],
  ['Procrastination & Anxiety Management', ['procrastination', 'anxiety']],
  ['Anxiety', ['anxiety']],
  ['Anxiety & Stress Management', ['anxiety']],
  ['Depression', ['low_mood']],
  ['Self-harm', ['self_harm']],
  ['Suicide', ['self_harm']],
  ['Gender-related', ['gender_identity']],
  ['Queer-affirmative', ['lgbtq']],
  ['Mens mental health', ['mens_issues']],
  ['Relationship Challenges', ['relationships']],
  ['Self-Esteem & Confidence Building', ['self_esteem']],
];
export const LEGACY_EXPERTISE: ReadonlyMap<string, readonly ExpertiseKey[]> = new Map(
  LEGACY_SOURCE.map(([text, keys]) => [normalise(text), keys])
);

/**
 * Keys for a stored list, in the counselor's own order: keys stay, known legacy text becomes its
 * keys, anything else is dropped. Deduplicated but not capped: a legacy row can map to more than
 * MAX_EXPERTISE areas and none is hidden (the limit applies on write). `dropped` counts the
 * entries that matched nothing.
 */
export function expertiseKeysFromStored(stored: unknown): { keys: ExpertiseKey[]; dropped: number } {
  const keys: ExpertiseKey[] = [];
  let dropped = 0;
  for (const item of Array.isArray(stored) ? stored : []) {
    if (typeof item !== 'string') {
      dropped++;
      continue;
    }
    const mapped: readonly ExpertiseKey[] | undefined = isExpertiseKey(item) ? [item] : LEGACY_EXPERTISE.get(normalise(item));
    if (!mapped) {
      dropped++;
      continue;
    }
    for (const k of mapped) if (!keys.includes(k)) keys.push(k);
  }
  return { keys, dropped };
}

let lastDropLog = 0;
/** At most one line a minute, and only a count: stored free text may be personal. */
function logDropped(count: number, now = Date.now()) {
  if (count <= 0 || now - lastDropLog < 60_000) return;
  lastDropLog = now;
  console.warn(`[expertise] ${count} stored value(s) matched no expertise area and were left out`);
}

/** `[{ key, label }]` for a stored list (see expertiseKeysFromStored). */
export function expertiseFromStored(stored: unknown): Expertise[] {
  const { keys, dropped } = expertiseKeysFromStored(stored);
  logDropped(dropped);
  return keys.map((key) => ({ key, label: LABELS.get(key)! }));
}

/**
 * The read shape every response uses: `expertise` (keys and labels) plus the old
 * `specializations` field, now filled with the labels for clients that only show text.
 */
export function expertiseFields(stored: unknown): { expertise: Expertise[]; specializations: string[] } {
  const expertise = expertiseFromStored(stored);
  return { expertise, specializations: expertise.map((e) => e.label) };
}

type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };

/** Write validation: a list of 1 to MAX_EXPERTISE known keys, no duplicates. */
export function parseExpertiseInput(input: unknown): Parsed<ExpertiseKey[]> {
  if (!Array.isArray(input)) return { ok: false, message: 'Choose your areas of expertise from the list' };
  if (input.length < 1) return { ok: false, message: 'Choose at least one area of expertise' };
  if (input.length > MAX_EXPERTISE) return { ok: false, message: `Choose at most ${MAX_EXPERTISE} areas of expertise` };
  const out: ExpertiseKey[] = [];
  for (const item of input) {
    if (!isExpertiseKey(item)) return { ok: false, message: 'Choose your areas of expertise from the list' };
    if (out.includes(item)) return { ok: false, message: 'Each area of expertise can be chosen once' };
    out.push(item);
  }
  return { ok: true, value: out };
}

const KEY_OR_LABEL = new Map<string, ExpertiseKey>(
  EXPERTISE_AREAS.flatMap((a) => [[normalise(a.key), a.key], [normalise(a.label), a.key]] as [string, ExpertiseKey][])
);

/**
 * TRANSITION (C-24): the lenient write for the older field name `specializations` only, so the
 * portal released before the picker keeps working: a bio-only save sends back the labels it was
 * given, and its setup form sends free text. Keys, labels (any case) and LEGACY_EXPERTISE text are
 * accepted; anything else is dropped. Deduplicated, capped at MAX_EXPERTISE, and refused only when
 * nothing maps. `expertise` stays strict (parseExpertiseInput).
 * Remove this (and route `specializations` to parseExpertiseInput) once the portal picker has
 * been live for a release.
 */
export function parseLegacySpecializationsInput(input: unknown): Parsed<ExpertiseKey[]> {
  if (!Array.isArray(input)) return { ok: false, message: 'Choose your areas of expertise from the list' };
  const out: ExpertiseKey[] = [];
  for (const item of input) {
    if (typeof item !== 'string') continue;
    const text = normalise(item);
    const direct = KEY_OR_LABEL.get(text);
    const mapped: readonly ExpertiseKey[] = direct ? [direct] : LEGACY_EXPERTISE.get(text) ?? [];
    for (const k of mapped) if (!out.includes(k)) out.push(k);
  }
  if (out.length === 0) return { ok: false, message: 'Choose your areas of expertise from the list' };
  return { ok: true, value: out.slice(0, MAX_EXPERTISE) };
}

/** Test helper: lets the next drop be logged straight away. */
export function resetExpertiseLogThrottleForTests() {
  lastDropLog = 0;
}
