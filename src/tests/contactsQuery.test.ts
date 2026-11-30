import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import prisma from '../lib/prisma';
import { buildGeneralContactsWhere, buildGeneralContactsSqlWhere } from '../services/contactFilters';

// Uses the real test database: seeds a few rows under a unique id prefix,
// runs the Prisma query and the raw-SQL fallback, and checks they agree.
const P = `ctq-${Date.now()}-`;
const rows = [
  { id: `${P}1`, name: 'Asha', subject: 'Question about sessions', status: 'VERIFIED' },
  { id: `${P}2`, name: 'Ben', subject: null, status: 'VERIFIED' },
  { id: `${P}3`, name: 'Newsletter Subscriber', subject: 'Hello', status: 'VERIFIED' },
  { id: `${P}4`, name: 'Cara', subject: 'WAITLIST signup', status: 'PENDING' },
  { id: `${P}5`, name: 'Dev', subject: 'Join the Newsletter please', status: 'VERIFIED' },
  { id: `${P}6`, name: 'Newsletter Waitlist', subject: null, status: 'PENDING' },
  { id: `${P}7`, name: 'Eli', subject: 'Feedback', status: 'PENDING' },
];

const prefix = { id: { startsWith: P } };

async function viaPrisma(type: string, status = '') {
  const where = buildGeneralContactsWhere(type, status);
  const found = await prisma.contactRequest.findMany({
    where: where ? { AND: [prefix, where] } : prefix,
    orderBy: { createdAt: 'desc' },
  });
  return found.map((r) => r.id).sort();
}

async function viaRaw(type: string) {
  const sql = buildGeneralContactsSqlWhere(type);
  const out = await prisma.$queryRawUnsafe<any[]>(
    `SELECT "id" FROM "ContactRequest" ${sql} AND "id" LIKE '${P}%'`
  );
  return out.map((r) => r.id).sort();
}

describe('admin general contacts query', () => {
  beforeAll(async () => {
    await prisma.contactRequest.deleteMany({ where: prefix });
    for (const r of rows) {
      await prisma.contactRequest.create({
        data: { ...r, email: `${r.id}@example.test`, message: 'm' },
      });
    }
  });
  afterAll(async () => {
    await prisma.contactRequest.deleteMany({ where: prefix });
  });

  it.each(['', 'newsletter', 'inquiries'])('prisma query matches the raw SQL fallback for type "%s"', async (type) => {
    expect(await viaPrisma(type)).toEqual(await viaRaw(type));
  });

  it('returns the expected rows per type', async () => {
    expect(await viaPrisma('newsletter')).toEqual([`${P}3`, `${P}4`, `${P}5`, `${P}6`]);
    expect(await viaPrisma('inquiries')).toEqual([`${P}1`, `${P}2`, `${P}7`]);
  });

  it('applies the status filter on top of the type filter', async () => {
    expect(await viaPrisma('newsletter', 'PENDING')).toEqual([`${P}4`, `${P}6`]);
    expect(await viaPrisma('inquiries', 'VERIFIED')).toEqual([`${P}1`, `${P}2`]);
    expect(await viaPrisma('', 'PENDING')).toEqual([`${P}4`, `${P}6`, `${P}7`]);
  });

  it('the previous query shape (mode inside not) is rejected by Prisma', async () => {
    const legacy = {
      AND: [
        prefix,
        { subject: { not: { contains: 'waitlist', mode: 'insensitive' } } },
      ],
    };
    await expect(prisma.contactRequest.findMany({ where: legacy as any })).rejects.toThrow();
  });
});
