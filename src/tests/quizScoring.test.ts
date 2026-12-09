import { describe, it, expect } from 'vitest';
import fixtures from './fixtures/quizScoring.json';
import { deriveResult, knownQuizForTitle, KNOWN_QUIZZES } from '../lib/quizScoring';

/**
 * fixtures/quizScoring.json holds results produced by frontend-student's own
 * scoring code (components/discover/types.ts, rank.ts, lib/checkinCopy.ts,
 * lib/wellbeing.ts at origin/main on 2026-12-09) for seeded random answers and
 * the edge cases (all lowest, all highest, ties, the low-mood support floor),
 * for the direct submit and for the guest-result sync. Regenerate them when the
 * app's scoring changes.
 */
const fx = fixtures as any[];

describe('quiz scoring matches the student app', () => {
  it('has fixtures for every quiz', () => {
    expect(new Set(fx.map((f) => f.id))).toEqual(new Set(['phq9', 'checkin', 'strengths', 'bigfive', 'strengthshadow', 'values', 'mood']));
  });

  it.each(fx.map((f, i) => [`${f.id} #${i}`, f]))('direct submit: %s', (_n, f) => {
    const quiz = knownQuizForTitle(f.title)!;
    expect(quiz).not.toBeNull();
    // The client's own score, label and category are deliberately wrong here.
    const forged = { ...f.direct, overallScore: 99999, classification: '<b>forged</b>', quizCategory: 'x', maxScore: 1 };
    if (f.id === 'mood') {
      // Mood has no answers; the label or tone picks the option.
      const r = deriveResult(quiz, { ...f.direct });
      expect(r).toMatchObject({ ok: true, overallScore: f.direct.overallScore, classification: f.direct.classification });
      return;
    }
    const r = deriveResult(quiz, forged);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.overallScore).toBe(f.direct.overallScore);
    expect(r.classification).toBe(f.direct.classification);
    expect(r.answers).toEqual(f.direct.answers);
  });

  it.each(fx.map((f, i) => [`${f.id} #${i}`, f]))('guest sync (scores only): %s', (_n, f) => {
    const quiz = knownQuizForTitle(f.title)!;
    const r = deriveResult(quiz, { quizTitle: f.title, overallScore: 1, classification: 'x', answers: f.guest.answers });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.overallScore).toBe(f.guest.overallScore);
    if (f.id === 'bigfive') {
      // The app's guest sync sent "<Trait> strongest"; the server stores the archetype, as a direct submit does.
      expect(r.classification).toBe(f.direct.classification);
    } else if (f.id !== 'values') {
      expect(r.classification).toBe(f.direct.classification);
    } else {
      // Values: the saved score order carries the resolved order, so the top two match.
      expect(r.classification).toBe(f.direct.classification);
    }
  });
});

describe('quiz scoring: input rules', () => {
  const wb = KNOWN_QUIZZES.wellbeing;
  it('knows exactly the app quizzes and the old wellbeing title', () => {
    expect(knownQuizForTitle(' wellbeing CHECK-IN ')?.kind).toBe('wellbeing');
    expect(knownQuizForTitle('PHQ-9 screening')?.kind).toBe('wellbeing');
    for (const bad of ['phq anything', 'Wellbeing check-in 2', '', null, 5, 'QA<img onerror>']) expect(knownQuizForTitle(bad)).toBeNull();
  });
  it('rejects the wrong number of answers and out-of-range values', () => {
    expect(deriveResult(wb, { answers: { responses: [1, 1, 1] } }).ok).toBe(false);
    expect(deriveResult(wb, { answers: { responses: [0, 0, 0, 0, 4] } }).ok).toBe(false);
    expect(deriveResult(wb, { answers: { responses: [0, 0, 0, 0, 1.5] } }).ok).toBe(false);
    expect(deriveResult(wb, { answers: { responses: [0, 0, 0, 0, '1'] } }).ok).toBe(false);
    expect(deriveResult(wb, { answers: {} }).ok).toBe(false);
    expect(deriveResult(wb, {}).ok).toBe(false);
  });
  it('rejects a values answer that is not one of the two offered', () => {
    const r = deriveResult(KNOWN_QUIZZES.values, { answers: { responses: ['Freedom', 'Connection', 'Freedom', 'Adventure', 'Achievement', 'Connection', 'Freedom', 'Growth', 'Freedom'] } });
    expect(r.ok).toBe(false);
  });
  it('rejects an unknown mood option', () => {
    expect(deriveResult(KNOWN_QUIZZES.mood, { overallScore: 5000, classification: '<b>x</b>' }).ok).toBe(false);
  });
  it('the low-mood answer lifts a steady total to Some rough patches', () => {
    const r = deriveResult(wb, { answers: { responses: [0, 2, 0, 0, 0] } });
    expect(r).toMatchObject({ ok: true, overallScore: 2, classification: 'Some rough patches' });
  });
  it('ignores unknown keys in the answers and stores no client text', () => {
    const r = deriveResult(wb, { answers: { responses: [3, 3, 3, 3, 3], note: '<script>x</script>', summary: '<b>hi</b>' } });
    expect(r.ok).toBe(true);
    if (r.ok) expect(JSON.stringify(r.answers)).not.toMatch(/script|<b>|note/);
  });
});
