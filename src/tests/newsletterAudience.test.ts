import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import app from '../app';
import prisma from '../lib/prisma';
import { signToken } from '../lib/jwt';
import { buildGeneralContactsWhere } from '../services/contactFilters';
import { NEWSLETTER_AUDIENCES, audienceOf, audienceWhere } from '../services/newsletterAudience';

// Real test database. Rows use a unique id prefix so parallel test files are unaffected.
const P = `nla-${Date.now()}-`;
const hour = 60 * 60 * 1000;
const now = Date.now();

const rows = [
  // clicked the link
  { id: `${P}confirmed`, status: 'VERIFIED', verifiedAt: new Date(now - hour), verificationExpiresAt: new Date(now + 23 * hour) },
  // clicked long ago: the expiry date passing does not undo the confirmation
  { id: `${P}confirmed-old`, status: 'VERIFIED', verifiedAt: new Date(now - 90 * 24 * hour), verificationExpiresAt: new Date(now - 89 * 24 * hour) },
  { id: `${P}awaiting`, status: 'PENDING', verifiedAt: null, verificationExpiresAt: new Date(now + hour) },
  { id: `${P}expired`, status: 'PENDING', verifiedAt: null, verificationExpiresAt: new Date(now - hour) },
  { id: `${P}expired-no-date`, status: 'PENDING', verifiedAt: null, verificationExpiresAt: null },
  // before double opt-in: VERIFIED by column default, nothing else set
  { id: `${P}legacy`, status: 'VERIFIED', verifiedAt: null, verificationExpiresAt: null },
  // created while double opt-in was switched off: verifiedAt set at signup, no link ever sent
  { id: `${P}legacy-no-doi`, status: 'VERIFIED', verifiedAt: new Date(now - hour), verificationExpiresAt: null },
];

const expected: Record<string, string> = {
  confirmed: 'confirmed',
  'confirmed-old': 'confirmed',
  awaiting: 'awaiting',
  expired: 'expired',
  'expired-no-date': 'expired',
  legacy: 'legacy',
  'legacy-no-doi': 'legacy',
};

const prefix = { id: { startsWith: P } };
const adminEmail = `nla-admin.${Date.now()}@example.test`;
const auth: Record<string, string> = {};

describe('newsletter audiences (who may be emailed)', () => {
  beforeAll(async () => {
    for (const r of rows) {
      await prisma.contactRequest.create({
        data: {
          ...r,
          name: 'Newsletter Subscriber',
          email: `${r.id}@example.test`,
          normalizedEmail: `${r.id}@example.test`,
          subject: 'Waitlist: Human Counselling for All Students',
          message: 'm',
        },
      });
    }
    // An inquiry must never show up in a newsletter audience.
    await prisma.contactRequest.create({
      data: { id: `${P}inquiry`, name: 'Asha', email: `${P}inquiry@example.test`, subject: 'Question', message: 'm', status: 'VERIFIED', verifiedAt: new Date(), verificationExpiresAt: new Date() },
    });
    const admin = await prisma.user.create({ data: { email: adminEmail, firstName: 'QA', lastName: 'Admin', role: 'ADMIN' } });
    auth.Authorization = `Bearer ${signToken({ sub: admin.id, email: adminEmail, role: 'ADMIN', universityId: null })}`;
  });

  afterAll(async () => {
    await prisma.contactRequest.deleteMany({ where: prefix });
    await prisma.user.deleteMany({ where: { email: adminEmail } });
  });

  it('labels each row as expected', () => {
    for (const r of rows) {
      expect(audienceOf(r, new Date(now))).toBe(expected[r.id.slice(P.length)]);
    }
  });

  it.each(NEWSLETTER_AUDIENCES)('the database filter for "%s" matches the row labels', async (audience) => {
    const found = await prisma.contactRequest.findMany({
      where: { AND: [prefix, buildGeneralContactsWhere('newsletter', ''), audienceWhere(audience, new Date(now))] },
    });
    const want = rows.filter((r) => expected[r.id.slice(P.length)] === audience).map((r) => r.id).sort();
    expect(found.map((r) => r.id).sort()).toEqual(want);
  });

  it('every newsletter row falls in exactly one audience', async () => {
    const counts = await Promise.all(
      NEWSLETTER_AUDIENCES.map((a) =>
        prisma.contactRequest.count({ where: { AND: [prefix, buildGeneralContactsWhere('newsletter', ''), audienceWhere(a, new Date(now))] } })
      )
    );
    expect(counts.reduce((a, b) => a + b, 0)).toBe(rows.length);
  });

  it('the admin list returns only confirmed subscribers for audience=confirmed, with a label', async () => {
    const res = await request(app).get('/api/contacts/general?type=newsletter&audience=confirmed&limit=10000').set(auth);
    expect(res.status).toBe(200);
    const mine = (res.body.contacts as any[]).filter((c) => c.id.startsWith(P));
    expect(mine.map((c) => c.id).sort()).toEqual([`${P}confirmed`, `${P}confirmed-old`]);
    expect(mine.every((c) => c.audience === 'confirmed')).toBe(true);
  });

  it('ignores an unknown audience value instead of filtering everything out', async () => {
    const res = await request(app).get('/api/contacts/general?type=newsletter&audience=bogus&limit=10000').set(auth);
    expect(res.status).toBe(200);
    expect((res.body.contacts as any[]).filter((c) => c.id.startsWith(P))).toHaveLength(rows.length);
  });

  it('summary counts each audience', async () => {
    const res = await request(app).get('/api/contacts/general/newsletter/summary').set(auth);
    expect(res.status).toBe(200);
    for (const a of NEWSLETTER_AUDIENCES) expect(res.body.counts[a]).toBeGreaterThanOrEqual(1);
    expect(Object.values(res.body.counts as Record<string, number>).reduce((x, y) => x + y, 0)).toBe(res.body.total);
  });

  it('summary and audience filters are admin only', async () => {
    expect((await request(app).get('/api/contacts/general/newsletter/summary')).status).toBe(401);
    expect((await request(app).post('/api/contacts/general/newsletter/archive-unconfirmed').send({ scope: 'expired' })).status).toBe(401);
  });

  it('rejects an archive scope other than expired or legacy', async () => {
    const res = await request(app).post('/api/contacts/general/newsletter/archive-unconfirmed').set(auth).send({ scope: 'confirmed' });
    expect(res.status).toBe(400);
  });
});
