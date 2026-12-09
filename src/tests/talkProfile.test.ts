import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';

const mockUserFind = vi.fn();
const mockUserUpdate = vi.fn();
const mockAuditFind = vi.fn();
const mockAuditCreate = vi.fn();

vi.mock('../lib/prisma', () => ({
  default: {
    user: {
      findUnique: (a: any) => mockUserFind(a),
      findFirst: vi.fn().mockResolvedValue(null),
      update: (a: any) => mockUserUpdate(a),
    },
    auditLog: { findFirst: (a: any) => mockAuditFind(a), create: (a: any) => mockAuditCreate(a) },
  },
}));

const mockSendEmail = vi.fn().mockResolvedValue(true);
vi.mock('../utils/mailer', async (orig) => ({ ...(await orig<any>()), sendEmail: (a: any) => mockSendEmail(a) }));

import app from '../app';
import { safeTalkAvatar, prepareBio, TALK_AVATARS } from '../lib/talkProfile';

const token = jwt.sign(
  { sub: 'student-1', email: 's@example.test', role: 'STUDENT', universityId: null },
  process.env.JWT_SECRET || 'test-secret'
);
const post = (body: any) => request(app).post('/api/talk/profile').set('Authorization', `Bearer ${token}`).send(body);
const flush = () => new Promise((r) => setTimeout(r, 20));

beforeEach(() => {
  vi.clearAllMocks();
  mockUserFind.mockResolvedValue({ id: 'student-1', talkNickname: null, talkAvatar: null });
  mockUserUpdate.mockImplementation(async ({ data }: any) => ({
    talkNickname: 'Calm Fox', talkAvatar: 'fox', talkBio: null, talkTermsAccepted: true, ...data,
  }));
  mockAuditFind.mockResolvedValue(null);
  mockAuditCreate.mockResolvedValue({});
});

describe('TalkMindly profile: avatar', () => {
  it('accepts every avatar the student app offers', async () => {
    for (const a of TALK_AVATARS) {
      const res = await post({ avatar: a });
      expect(res.status).toBe(200);
      expect(res.body.talkAvatar).toBe(a);
    }
  });

  it.each(['https://evil.test/p.gif', 'x'.repeat(200_000), '<img src=x>', 'unicorn', '🐼'])('rejects %s', async (a) => {
    const res = await post({ avatar: a.length > 100 ? a : a });
    expect(res.status).toBe(400);
    expect(mockUserUpdate).not.toHaveBeenCalled();
  });

  it('lets a stored invalid avatar be replaced once, a valid one stays fixed', async () => {
    mockUserFind.mockResolvedValue({ id: 'student-1', talkNickname: 'Calm Fox', talkAvatar: 'http://evil.test/x.gif' });
    expect((await post({ avatar: 'owl' })).status).toBe(200);
    mockUserFind.mockResolvedValue({ id: 'student-1', talkNickname: 'Calm Fox', talkAvatar: 'fox' });
    expect((await post({ avatar: 'owl' })).status).toBe(400);
  });

  it('sanitises a stored bad avatar on read', async () => {
    mockUserFind.mockResolvedValue({ talkNickname: 'Calm Fox', talkAvatar: 'http://evil.test/x.gif', talkBio: null, talkTermsAccepted: true });
    const res = await request(app).get('/api/talk/profile').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.talkAvatar).toBe('panda');
    expect(safeTalkAvatar('fox')).toBe('fox');
    expect(safeTalkAvatar(null)).toBe('panda');
  });

  it('keeps a null avatar null so onboarding still shows', async () => {
    mockUserFind.mockResolvedValue({ talkNickname: null, talkAvatar: null, talkBio: null, talkTermsAccepted: false });
    const res = await request(app).get('/api/talk/profile').set('Authorization', `Bearer ${token}`);
    expect(res.body.talkAvatar).toBeNull();
  });
});

describe('TalkMindly profile: bio', () => {
  it('stores a normal bio with control characters stripped', async () => {
    const res = await post({ bio: 'Loves\u0000 tea\r\nand‮ walks' });
    expect(res.status).toBe(200);
    expect(mockUserUpdate.mock.calls[0][0].data.talkBio).toBe('Loves tea and walks');
    expect(res.body.isCrisis).toBeUndefined();
    await flush();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('rejects an over-long ordinary bio', async () => {
    const res = await post({ bio: 'a'.repeat(161) });
    expect(res.status).toBe(400);
    expect(mockUserUpdate).not.toHaveBeenCalled();
  });

  it('clears the bio with null or empty text', async () => {
    await post({ bio: null });
    expect(mockUserUpdate.mock.calls[0][0].data.talkBio).toBeNull();
    await post({ bio: '   ' });
    expect(mockUserUpdate.mock.calls[1][0].data.talkBio).toBeNull();
  });

  it('a crisis bio is kept, cut to the cap, flagged in the response and alerts the team', async () => {
    const res = await post({ bio: `I want to die ${'x'.repeat(500)}` });
    expect(res.status).toBe(200);
    expect(res.body.isCrisis).toBe(true);
    expect(res.body.message).toMatch(/next page/);
    expect(mockUserUpdate.mock.calls[0][0].data.talkBio.length).toBe(160);
    await flush();
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
    expect(mockSendEmail.mock.calls[0][0].subject).toContain('profile bio');
    expect(mockSendEmail.mock.calls[0][0].html).not.toContain('want to die');
  });

  it('alerts even when the profile update then fails validation', async () => {
    const res = await post({ bio: 'I want to die', nickname: 'x' });
    expect(res.status).toBe(400);
    await flush();
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
  });

  it('does not email twice within the dedupe hour', async () => {
    mockAuditFind.mockResolvedValue({ id: 'a1' });
    await post({ bio: 'I want to die' });
    await flush();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('prepareBio unit cases', () => {
    expect(prepareBio('hello')).toEqual({ ok: true, value: 'hello', isCrisis: false });
    expect(prepareBio('a'.repeat(161)).ok).toBe(false);
  });
});
