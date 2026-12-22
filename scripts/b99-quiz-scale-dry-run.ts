/**
 * B-99 dry run: what prisma/migrations/20261222300000_b99_quiz_scoring_scale would change.
 *
 *   npx ts-node scripts/b99-quiz-scale-dry-run.ts          # table
 *   npx ts-node scripts/b99-quiz-scale-dry-run.ts --json   # machine-readable
 *
 * READ ONLY: it runs inside a READ ONLY transaction, so the database refuses any write. It prints
 * counts per quiz only (rows, how many would change, how many cannot be recomputed and stay as
 * they are, min/max before and after). Never ids, answers, users or any other row data, and never
 * the connection string. Uses DATABASE_URL like the app.
 */
import prisma from '../src/lib/prisma';
import { b99DryRun } from '../src/services/quizScaleRecompute';

async function main() {
  const summary = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
      return b99DryRun(tx as any);
    },
    { timeout: 120000, maxWait: 10000 }
  );
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }
  const fmt = (r: { min: number | null; max: number | null }) => (r.min === null ? '-' : `${r.min}..${r.max}`);
  console.log('quiz        quiz rows  maxScore now -> new  results  change  already  left-as-is  before    after     >new max after');
  for (const s of summary) {
    console.log(
      [
        s.quiz.padEnd(11),
        String(s.quizRows).padStart(9),
        `${(s.maxScoresNow.join(',') || '-').padStart(12)} -> ${String(s.maxScoreNew).padEnd(3)}`,
        String(s.results).padStart(7),
        String(s.wouldChange).padStart(7),
        String(s.alreadyRight).padStart(8),
        String(s.leftAsIs).padStart(11),
        fmt(s.before).padEnd(9),
        fmt(s.after).padEnd(9),
        String(s.aboveNewMaxAfter).padStart(14),
      ].join('  ')
    );
  }
}

main()
  .catch((e) => {
    // The message only: Prisma errors can carry the host.
    console.error('Dry run failed:', e?.code || e?.name || 'error');
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
