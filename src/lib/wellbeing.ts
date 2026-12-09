/**
 * Wellbeing check-in bands - server-side mirror.
 *
 * The canonical table and the full reasoning live in
 * `frontend-student/src/lib/wellbeing.ts`. It cannot be imported across the
 * process boundary, so this is a deliberate duplicate. **If you change a
 * boundary or a label here, change it there too.**
 *
 * Short version of why this file exists: the Discover instrument is five
 * questions on a 0-3 frequency scale (total 0-15). It was branded "PHQ-9" and
 * this route assigned it diagnosis-shaped labels - `'Severe Depression'` at a
 * score of 13, `'Moderate Stress'` at 9, mixing two vocabularies in one ladder.
 * The real PHQ-9 has nine items, a max of 27 and published bands of
 * 0-4 / 5-9 / 10-14 / 15-19 / 20-27, and the four items this instrument omits
 * include the suicidal-ideation item. A five-item subset with invented bands is
 * not a validated instrument, and this service is not in a position to return a
 * diagnosis.
 *
 * The cut points are unchanged from what this route already used
 * (>= 13 / >= 9 / >= 5 / else), so no stored QuizResult changes band. Only the
 * label strings change.
 */

export const WELLBEING_MAX_SCORE = 15;

export interface WellbeingBand {
  id: 'steady' | 'patchy' | 'demanding' | 'heavy';
  min: number;
  max: number;
  label: string;
}

export const WELLBEING_BANDS: readonly WellbeingBand[] = [
  { id: 'steady', min: 0, max: 4, label: 'A steady couple of weeks' },
  { id: 'patchy', min: 5, max: 8, label: 'Some rough patches' },
  { id: 'demanding', min: 9, max: 12, label: 'A demanding stretch' },
  { id: 'heavy', min: 13, max: WELLBEING_MAX_SCORE, label: 'A heavy couple of weeks' },
];

/** Band for a raw 0-15 total. Clamps rather than throwing. */
export function bandFor(score: number): WellbeingBand {
  const s = Number.isFinite(score) ? score : 0;
  if (s <= WELLBEING_BANDS[0].max) return WELLBEING_BANDS[0];
  const hit = WELLBEING_BANDS.find((b) => s >= b.min && s <= b.max);
  return hit ?? WELLBEING_BANDS[WELLBEING_BANDS.length - 1];
}

/**
 * Non-diagnostic bands for any other quiz, by percentage of its own max.
 * Replaces the old 'Severe Stress' / 'Moderate Stress' / … ladder. These quizzes
 * are self-reflection modules (strengths, values, personality); "Severe" was
 * never a claim they could support either.
 */
export function bandForPercent(pct: number): string {
  if (pct >= 80) return 'A heavy couple of weeks';
  if (pct >= 50) return 'A demanding stretch';
  if (pct >= 20) return 'Some rough patches';
  return 'A steady couple of weeks';
}

/**
 * Band label for a stored result, derived only from the score and the quiz's own
 * metadata. Mirrors the rule POST /api/quizzes/submit applies when the client sends
 * no label. Used by the university report so that text a client put in the
 * `classification` field can never reach a university dashboard.
 */
export function bandLabelForResult(
  quiz: { title: string; category: string; maxScore: number },
  overallScore: number
): string {
  const title = quiz.title.toLowerCase();
  const category = quiz.category.toLowerCase();
  const isWellbeingCheckin =
    title.includes('phq-9') ||
    title.includes('wellbeing check-in') ||
    category.includes('clinical') ||
    category.includes('self-check');
  if (isWellbeingCheckin && quiz.maxScore === WELLBEING_MAX_SCORE) {
    return bandFor(overallScore).label;
  }
  const pct = quiz.maxScore > 0 ? (overallScore / quiz.maxScore) * 100 : 0;
  return bandForPercent(pct);
}

/**
 * Dimensions where one frequent answer outranks the total. Mirror of
 * SUPPORT_FLOOR_DIMENSIONS in frontend-student `lib/wellbeing.ts`: a student
 * who says they feel down or hopeless on more than half the days is never
 * told it was "a steady couple of weeks", whatever the other four answers add up to.
 */
export const SUPPORT_FLOOR_DIMENSIONS: readonly string[] = ['Mood'];

/** Per-dimension percent (0-100) to a 0-3 frequency step. */
export function frequencyStep(pct: number): 0 | 1 | 2 | 3 {
  if (pct >= 84) return 3;
  if (pct >= 50) return 2;
  if (pct >= 17) return 1;
  return 0;
}

export function needsSupportFloor(scores?: Record<string, number> | null): boolean {
  if (!scores) return false;
  return SUPPORT_FLOOR_DIMENSIONS.some((d) => {
    const v = scores[d];
    return typeof v === 'number' && Number.isFinite(v) && frequencyStep(v) >= 2;
  });
}

/** The band for a total, lifted to "Some rough patches" when the floor applies. */
export function bandForAnswers(score: number, scores?: Record<string, number> | null): WellbeingBand {
  const band = bandFor(score);
  return band.id === 'steady' && needsSupportFloor(scores) ? WELLBEING_BANDS[1] : band;
}
