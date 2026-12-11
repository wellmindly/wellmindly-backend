import { describe, it, expect, afterAll } from 'vitest';
import prisma from '../lib/prisma';
import { canonicalEmail, emailEqualsExact, equalsIgnoreCase, sameEmail } from '../lib/emailMatch';

describe('emailMatch helpers', () => {
  it('canonicalises and compares', () => {
    expect(canonicalEmail('  A_B@Example.TEST ')).toBe('a_b@example.test');
    expect(emailEqualsExact(' X%Y@Example.test')).toEqual({ in: ['x%y@example.test'], mode: 'insensitive' });
    expect(sameEmail('A_b@x.test', 'a_B@X.test ')).toBe(true);
    expect(sameEmail('a_b@x.test', 'axb@x.test')).toBe(false);
    expect(sameEmail(null, 'a@x.test')).toBe(false);
    expect(equalsIgnoreCase('A_b.edu')).toEqual({ in: ['A_b.edu'], mode: 'insensitive' });
  });
});

// Real DB: pins Prisma's SQL for the filter. If this fails after a Prisma upgrade,
// emailEqualsExact no longer gives an exact match and every caller is affected.
describe('emailEqualsExact against PostgreSQL', () => {
  const stamp = Date.now();
  const rows = [`a_b.${stamp}@match.test`, `axb.${stamp}@match.test`, `a%b.${stamp}@match.test`, `azzzb.${stamp}@match.test`];

  afterAll(async () => {
    await prisma.counselorOnboarding.deleteMany({ where: { email: { endsWith: `.${stamp}@match.test` } } });
  });

  it('treats _ and % literally and ignores case', async () => {
    for (const email of rows) {
      await prisma.counselorOnboarding.create({ data: { name: 'QA Match', email, credentials: 'c', experience: 'e', message: 'm' } });
    }
    const find = async (email: string) =>
      (await prisma.counselorOnboarding.findMany({ where: { email: emailEqualsExact(email) }, select: { email: true } }))
        .map((r) => r.email)
        .sort();

    expect(await find(`A_B.${stamp}@MATCH.test`)).toEqual([`a_b.${stamp}@match.test`]);
    expect(await find(`a%b.${stamp}@match.test`)).toEqual([`a%b.${stamp}@match.test`]);
    expect(await find(`a_${stamp}@match.test`)).toEqual([]);
    expect(await find(`a%.${stamp}@match.test`)).toEqual([]);

    // The pattern this replaces really is a wildcard match (documents the bug).
    const ilike = await prisma.counselorOnboarding.findMany({
      where: { email: { equals: `a_b.${stamp}@match.test`, mode: 'insensitive' } },
    });
    expect(ilike.length).toBeGreaterThan(1);
  });
});
