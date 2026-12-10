import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import prisma from '../lib/prisma';
import app from '../app';
import { signToken } from '../lib/jwt';

// Real database (needs the 20261211000000_admin_shared_state migration).
const tag = `shared${Date.now()}${Math.floor(Math.random() * 1e6)}`;
const ids = { admin: '', admin2: '', author: '', room: '' };
const tok: Record<string, string> = {};
const uni = (n: number) => `${tag}-uni-${n}`;
const gen = (n: number) => `${tag}-gen-${n}`;
const POST_TEXT = `SECRET-POST-TEXT-${tag}`;

beforeAll(async () => {
  const mk = async (k: 'admin' | 'admin2' | 'author', role: 'ADMIN' | 'SUPER_ADMIN' | 'STUDENT') => {
    const u = await prisma.user.create({
      data: { email: `${tag}-${k}@example.test`, firstName: 'QA', lastName: k, role, talkTermsAccepted: true, talkNickname: `QA${k}${tag}`.slice(0, 20), talkAvatar: 'fox' },
    });
    ids[k] = u.id;
    tok[k] = signToken({ sub: u.id, email: u.email, role, universityId: null } as any);
  };
  await mk('admin', 'ADMIN');
  await mk('admin2', 'SUPER_ADMIN');
  await mk('author', 'STUDENT');
  ids.room = (await prisma.talkRoom.create({ data: { name: `QA room ${tag}` } })).id;
  for (const role of ['STUDENT', 'COUNSELOR', 'UNIVERSITY']) {
    tok[role] = signToken({ sub: `${tag}-${role}`, email: `${tag}-${role}@example.test`, role, universityId: null } as any);
  }
});

afterAll(async () => {
  // AdminModerationLog is append-only (a trigger blocks DELETE), so its test rows stay; they are tagged by item id.
  await prisma.adminContactStatus.deleteMany({ where: { contactId: { startsWith: tag } } });
  await prisma.adminContactNote.deleteMany({ where: { contactId: { startsWith: tag } } });
  await prisma.talkNote.deleteMany({ where: { roomId: ids.room } });
  await prisma.talkRoom.deleteMany({ where: { id: ids.room } });
  await prisma.auditLog.deleteMany({ where: { actorId: { in: [ids.admin, ids.admin2] } } });
  await prisma.user.deleteMany({ where: { id: { in: [ids.admin, ids.admin2, ids.author] } } });
});

const as = (who: string) => ({ Authorization: `Bearer ${tok[who]}` });

describe('auth: shared admin state is admin-only', () => {
  const calls = [
    () => request(app).get('/api/admin/shared/contact-status?kind=university'),
    () => request(app).put(`/api/admin/shared/contact-status/university/${uni(0)}`).send({ status: 'CONTACTED' }),
    () => request(app).get(`/api/admin/shared/contact-notes/university/${uni(0)}`),
    () => request(app).post(`/api/admin/shared/contact-notes/university/${uni(0)}`).send({ text: 'x' }),
    () => request(app).get('/api/admin/shared/moderation-log'),
    () => request(app).post('/api/admin/shared/import').send({}),
  ];

  it('401 without a token', async () => {
    for (const c of calls) expect((await c()).status).toBe(401);
  });

  it.each(['STUDENT', 'COUNSELOR', 'UNIVERSITY'])('403 for %s and nothing is written', async (role) => {
    for (const c of calls) expect((await c().set(as(role))).status).toBe(403);
    expect(await prisma.adminContactStatus.count({ where: { contactId: uni(0) } })).toBe(0);
    expect(await prisma.adminContactNote.count({ where: { contactId: uni(0) } })).toBe(0);
  });

  it('is not reachable through university or student routes', async () => {
    for (const p of ['/api/university/shared/contact-status?kind=university', '/api/students/shared/moderation-log']) {
      const res = await request(app).get(p).set(as('UNIVERSITY'));
      expect([401, 403, 404]).toContain(res.status);
      expect(JSON.stringify(res.body)).not.toContain('statuses');
    }
  });
});

describe('contact status', () => {
  it('saves, records who and when, and is shared with other admins', async () => {
    const put = await request(app).put(`/api/admin/shared/contact-status/university/${uni(1)}`).set(as('admin')).send({ status: 'CONTACTED' });
    expect(put.status).toBe(200);
    expect(put.body.status).toMatchObject({ kind: 'UNIVERSITY', contactId: uni(1), status: 'CONTACTED', updatedBy: { id: ids.admin, name: 'QA admin' } });

    const list = await request(app).get('/api/admin/shared/contact-status?kind=university').set(as('admin2'));
    expect(list.status).toBe(200);
    expect(list.body.statuses.find((s: any) => s.contactId === uni(1))?.status).toBe('CONTACTED');

    const gen1 = await request(app).put(`/api/admin/shared/contact-status/general/${gen(1)}`).set(as('admin2')).send({ status: 'RESOLVED' });
    expect(gen1.status).toBe(200);
    expect(gen1.body.status.updatedBy.id).toBe(ids.admin2);
  });

  it('rejects unknown statuses, kinds, ids and extra fields', async () => {
    const bad = [
      ['university', uni(2), { status: 'RESOLVED' }],
      ['general', gen(2), { status: 'PARTNERED' }],
      ['counselor', uni(2), { status: 'NEW' }],
      ['university', 'bad id!', { status: 'NEW' }],
      ['university', 'x'.repeat(65), { status: 'NEW' }],
      ['university', uni(2), { status: 'NEW', extra: 1 }],
      ['university', uni(2), {}],
    ] as const;
    for (const [kind, id, body] of bad) {
      const res = await request(app).put(`/api/admin/shared/contact-status/${kind}/${encodeURIComponent(id)}`).set(as('admin')).send(body);
      expect(res.status).toBe(400);
    }
    expect((await request(app).get('/api/admin/shared/contact-status?kind=nope').set(as('admin'))).status).toBe(400);
  });

  it('returns 409 when expectedUpdatedAt is stale', async () => {
    const first = await request(app).put(`/api/admin/shared/contact-status/university/${uni(3)}`).set(as('admin')).send({ status: 'CONTACTED', expectedUpdatedAt: null });
    expect(first.status).toBe(200);
    const seen = first.body.status.updatedAt;
    const second = await request(app).put(`/api/admin/shared/contact-status/university/${uni(3)}`).set(as('admin2')).send({ status: 'DEMO_SCHEDULED', expectedUpdatedAt: seen });
    expect(second.status).toBe(200);
    const stale = await request(app).put(`/api/admin/shared/contact-status/university/${uni(3)}`).set(as('admin')).send({ status: 'PARTNERED', expectedUpdatedAt: seen });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('STALE_STATUS');
    expect(stale.body.current.status).toBe('DEMO_SCHEDULED');
    const createStale = await request(app).put(`/api/admin/shared/contact-status/university/${uni(3)}`).set(as('admin')).send({ status: 'NEW', expectedUpdatedAt: null });
    expect(createStale.status).toBe(409);
  });
});

describe('contact notes', () => {
  it('adds a note with author and time; other admins see it newest first', async () => {
    const a = await request(app).post(`/api/admin/shared/contact-notes/university/${uni(4)}`).set(as('admin')).send({ text: '  First call done  ' });
    expect(a.status).toBe(201);
    expect(a.body.note).toMatchObject({ text: 'First call done', author: { id: ids.admin, name: 'QA admin' }, imported: false });
    await request(app).post(`/api/admin/shared/contact-notes/university/${uni(4)}`).set(as('admin2')).send({ text: 'Demo booked' });
    const list = await request(app).get(`/api/admin/shared/contact-notes/university/${uni(4)}`).set(as('admin2'));
    expect(list.status).toBe(200);
    expect(list.body.notes.map((n: any) => n.text)).toEqual(['Demo booked', 'First call done']);
  });

  it('validates length and shape', async () => {
    const post = (body: any) => request(app).post(`/api/admin/shared/contact-notes/university/${uni(5)}`).set(as('admin')).send(body);
    expect((await post({ text: '' })).status).toBe(400);
    expect((await post({ text: '   ' })).status).toBe(400);
    expect((await post({ text: 'x'.repeat(2001) })).status).toBe(400);
    expect((await post({ text: 5 })).status).toBe(400);
    expect((await post({ text: 'ok', authorId: 'someone-else' })).status).toBe(400);
    expect((await post({ text: 'x'.repeat(2000) })).status).toBe(201);
  });
});

describe('moderation log', () => {
  it('records resolve and escalate actions on the server without the post text', async () => {
    const n = await prisma.talkNote.create({
      data: { roomId: ids.room, userId: ids.author, nickname: 'QA Fox', avatar: 'fox', content: POST_TEXT, status: 'FLAGGED', isReported: true },
    });
    const esc = await request(app).post(`/api/admin/talk/${n.id}/escalate`).set(as('admin')).send({ kind: 'counselor', note: 'Please check in' });
    expect(esc.status).toBe(201);
    const res = await request(app).post(`/api/admin/talk/flagged/note/${n.id}/resolve`).set(as('admin')).send({ action: 'REJECT' });
    expect(res.status).toBe(200);

    const log = await request(app).get('/api/admin/shared/moderation-log?limit=200').set(as('admin2'));
    expect(log.status).toBe(200);
    const mine = log.body.entries.filter((e: any) => e.itemId === n.id);
    expect(mine.map((e: any) => e.action)).toEqual(['REJECT', 'ESCALATE_COUNSELOR']);
    expect(mine[1]).toMatchObject({ itemType: 'NOTE', hasNote: true, actor: { id: ids.admin, name: 'QA admin' }, source: 'SERVER' });
    expect(mine[0].hasNote).toBe(false);
    expect(JSON.stringify(log.body)).not.toContain(POST_TEXT);
  });

  it('never stores admin free text: escalation and crisis outreach notes stay in AuditLog only', async () => {
    const ESC_NOTE = `ESCALATION-NOTE-${tag}`;
    const OUTREACH = `OUTREACH-NOTE-${tag} counselor emailed the student today`;
    const n = await prisma.talkNote.create({
      data: { roomId: ids.room, userId: ids.author, nickname: 'QA Fox', avatar: 'fox', content: 'I want to kill myself tonight', status: 'FLAGGED', isReported: true },
    });
    await prisma.auditLog.create({ data: { action: 'TALK_CRISIS_AUTO_FLAGGED', targetEntity: 'TalkNote', targetId: n.id } });
    expect((await request(app).post(`/api/admin/talk/${n.id}/escalate`).set(as('admin')).send({ kind: 'crisis', note: ESC_NOTE })).status).toBe(201);
    const approve = await request(app).post(`/api/admin/talk/flagged/note/${n.id}/resolve`).set(as('admin')).send({ action: 'APPROVE', outreachNote: OUTREACH });
    expect(approve.status).toBe(200);

    const rows = await prisma.adminModerationLog.findMany({ where: { itemId: n.id }, orderBy: { createdAt: 'asc' } });
    expect(rows.map((r) => [r.action, r.hasNote])).toEqual([['ESCALATE_CRISIS', true], ['APPROVE', true]]);
    const raw = JSON.stringify(rows);
    expect(raw).not.toContain(ESC_NOTE);
    expect(raw).not.toContain('OUTREACH-NOTE');
    expect(rows.every((r) => !('note' in r))).toBe(true);
    const log = await request(app).get('/api/admin/shared/moderation-log?limit=200').set(as('admin'));
    expect(JSON.stringify(log.body)).not.toContain(ESC_NOTE);
    expect(JSON.stringify(log.body)).not.toContain('OUTREACH-NOTE');
    // The notes are still kept where they can be erased.
    const audit = JSON.stringify(await prisma.auditLog.findMany({ where: { targetId: n.id } }));
    expect(audit).toContain(ESC_NOTE);
    expect(audit).toContain('OUTREACH-NOTE');
    await prisma.auditLog.deleteMany({ where: { targetId: n.id } });
  });

  it('is append-only: no edit or delete route, and the database refuses UPDATE and DELETE', async () => {
    const row = await prisma.adminModerationLog.create({ data: { itemType: 'NOTE', itemId: `${tag}-direct`, action: 'APPROVE' } });
    for (const method of ['put', 'patch', 'delete'] as const) {
      const r = await request(app)[method](`/api/admin/shared/moderation-log/${row.id}`).set(as('admin2')).send({ action: 'REJECT' });
      expect(r.status).toBe(404);
    }
    await expect(prisma.adminModerationLog.update({ where: { id: row.id }, data: { action: 'REJECT' } })).rejects.toThrow();
    await expect(prisma.adminModerationLog.delete({ where: { id: row.id } })).rejects.toThrow();
    await expect(prisma.adminModerationLog.deleteMany({ where: { id: row.id } })).rejects.toThrow();
    expect((await prisma.adminModerationLog.findUnique({ where: { id: row.id } }))?.action).toBe('APPROVE');
  });

  it('validates paging', async () => {
    expect((await request(app).get('/api/admin/shared/moderation-log?limit=0').set(as('admin'))).status).toBe(400);
    expect((await request(app).get('/api/admin/shared/moderation-log?limit=201').set(as('admin'))).status).toBe(400);
    expect((await request(app).get('/api/admin/shared/moderation-log?before=yesterday').set(as('admin'))).status).toBe(400);
  });
});

describe('POST /api/admin/shared/import', () => {
  const legacyLog = [
    { id: `aud_1_${tag}`, itemType: 'NOTE', contentExcerpt: `${POST_TEXT} excerpt...`, action: 'Approved (Restored)', note: 'Content verified safe by moderator.', resolvedAt: '2026-11-01T10:00:00.000Z' },
    { id: `aud_2_${tag}`, itemType: 'REPLY', contentExcerpt: `${POST_TEXT} more...`, action: 'Rejected (Muted)', note: 'x', resolvedAt: '2026-11-02T10:00:00.000Z' },
    { id: `aud_3_${tag}`, itemType: 'NOTE', action: 'Something else', resolvedAt: '2026-11-03T10:00:00.000Z' },
  ];
  const body = () => ({
    universityStages: { [uni(10)]: 'DEMO_SCHEDULED', [uni(11)]: 'NEW', [uni(12)]: 'BOGUS', [uni(13)]: 'CONTACTED' },
    generalContactStatus: { [gen(10)]: 'RESOLVED', [gen(11)]: 'PENDING_REPLY' },
    universityNotes: {
      [uni(10)]: [
        { text: 'Spoke to dean', author: 'Admin', timestamp: '2026-11-05T09:00:00.000Z' },
        { text: 'x'.repeat(2001), author: 'Admin', timestamp: '2026-11-05T09:00:00.000Z' },
        { text: 'Future dated', author: 'Admin', timestamp: '2099-01-01T00:00:00.000Z' },
      ],
    },
    counselorStages: { 'c-1': 'DOCS_REQUESTED' },
    moderationAuditLog: legacyLog,
  });

  it('imports once, never overwrites newer server data, and is idempotent', async () => {
    // Another admin already set this one on the server; the import must not change it.
    await request(app).put(`/api/admin/shared/contact-status/university/${uni(13)}`).set(as('admin2')).send({ status: 'PARTNERED' });

    const first = await request(app).post('/api/admin/shared/import').set(as('admin')).send(body());
    expect(first.status).toBe(200);
    expect(first.body.imported).toEqual({ universityStages: 1, generalContactStatus: 1, universityNotes: 2, moderationAuditLog: 2 });
    expect(first.body.skipped).toEqual({ universityStages: 3, generalContactStatus: 1, universityNotes: 1, moderationAuditLog: 1, counselorStages: 1 });

    const s13 = await prisma.adminContactStatus.findUnique({ where: { kind_contactId: { kind: 'UNIVERSITY', contactId: uni(13) } } });
    expect(s13?.status).toBe('PARTNERED');
    expect(s13?.updatedById).toBe(ids.admin2);
    const s10 = await prisma.adminContactStatus.findUnique({ where: { kind_contactId: { kind: 'UNIVERSITY', contactId: uni(10) } } });
    expect(s10).toMatchObject({ status: 'DEMO_SCHEDULED', updatedById: ids.admin });

    const notes = await prisma.adminContactNote.findMany({ where: { contactId: uni(10) }, orderBy: { createdAt: 'asc' } });
    expect(notes.map((n) => n.text)).toEqual(['Spoke to dean', 'Future dated']);
    expect(notes[0].createdAt.toISOString()).toBe('2026-11-05T09:00:00.000Z');
    expect(notes[1].createdAt.getTime()).toBeLessThanOrEqual(Date.now());
    expect(notes[0]).toMatchObject({ importedById: ids.admin, authorId: null });

    // Again, and from a second admin's browser with the same entries: nothing new.
    for (const who of ['admin', 'admin2']) {
      const again = await request(app).post('/api/admin/shared/import').set(as(who)).send(body());
      expect(again.status).toBe(200);
      expect(again.body.imported).toEqual({ universityStages: 0, generalContactStatus: 0, universityNotes: 0, moderationAuditLog: 0 });
    }
    expect(await prisma.adminContactNote.count({ where: { contactId: uni(10) } })).toBe(2);

    // A status changed on the server after the import is not reverted by a later import.
    await request(app).put(`/api/admin/shared/contact-status/university/${uni(10)}`).set(as('admin2')).send({ status: 'PARTNERED' });
    await request(app).post('/api/admin/shared/import').set(as('admin')).send(body());
    expect((await prisma.adminContactStatus.findUnique({ where: { kind_contactId: { kind: 'UNIVERSITY', contactId: uni(10) } } }))?.status).toBe('PARTNERED');
  });

  it('never stores or returns the post excerpt from the browser log', async () => {
    const rows = await prisma.adminModerationLog.findMany({ where: { source: 'IMPORT', importedById: ids.admin } });
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.action).sort()).toEqual(['APPROVE', 'REJECT']);
    expect(JSON.stringify(rows)).not.toContain(POST_TEXT);
    expect(rows.every((r) => r.hasNote === false && r.itemId === null)).toBe(true);
    expect(JSON.stringify(rows)).not.toContain('Content verified safe');
    const log = await request(app).get('/api/admin/shared/moderation-log?limit=200').set(as('admin'));
    expect(JSON.stringify(log.body)).not.toContain(POST_TEXT);
  });

  it('rejects a malformed body and over-long logs', async () => {
    expect((await request(app).post('/api/admin/shared/import').set(as('admin')).send({ universityStages: [] })).status).toBe(400);
    expect((await request(app).post('/api/admin/shared/import').set(as('admin')).send({ moderationAuditLog: {} })).status).toBe(400);
    const tooMany = Array.from({ length: 501 }, (_, i) => ({ id: `a${i}`, itemType: 'NOTE', action: 'Approved', resolvedAt: '2026-11-01T00:00:00Z' }));
    expect((await request(app).post('/api/admin/shared/import').set(as('admin')).send({ moderationAuditLog: tooMany })).status).toBe(400);
  });
});
