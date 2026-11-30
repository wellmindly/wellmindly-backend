import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';

// Gemini configured but failing (quota, outage, timeout, bad JSON). Moderation must fail safe.
vi.hoisted(() => {
  process.env.GEMINI_API_KEY = 'dummy-test-key';
});

const mockGenerate = vi.fn();
vi.mock('@google/generative-ai', () => ({
  GoogleGenerativeAI: class {
    getGenerativeModel() {
      return { generateContent: (...a: any[]) => mockGenerate(...a) };
    }
  },
}));

const mockNoteCreate = vi.fn();
vi.mock('../lib/prisma', () => ({
  default: {
    user: {
      findUnique: vi.fn().mockResolvedValue({ talkTermsAccepted: true, talkNickname: 'Calm Fox', talkAvatar: 'fox' }),
    },
    talkRoom: { findUnique: vi.fn().mockResolvedValue({ id: 'room-1', isActive: true }) },
    talkNote: { create: (a: any) => mockNoteCreate(a) },
  },
}));

import app from '../app';
import { evaluateContentSafety } from '../utils/ai';

const token = jwt.sign(
  { sub: 'student-1', email: 's@example.test', role: 'STUDENT', universityId: null },
  process.env.JWT_SECRET || 'test-secret'
);
const postNote = (content: string) =>
  request(app).post('/api/talk/rooms/room-1/notes').set('Authorization', `Bearer ${token}`).send({ content });

beforeEach(() => {
  vi.clearAllMocks();
  mockNoteCreate.mockImplementation(async ({ data }: any) => ({
    id: 'n1', userId: 'student-1', meTooCount: 0, createdAt: new Date(), replies: [], reactions: [], ...data,
  }));
});

describe('TalkMindly moderation when the Gemini classifier fails', () => {
  it('deterministic crisis result stands without calling Gemini', async () => {
    mockGenerate.mockRejectedValue(new Error('quota exceeded'));
    const res = await postNote('I wish I was dead');
    expect(res.status).toBe(201);
    expect(res.body.isCrisis).toBe(true);
    expect(res.body.note.status).toBe('FLAGGED');
    expect(mockGenerate).not.toHaveBeenCalled();
  });

  it('a Gemini error never publishes the post unreviewed: it is held as PENDING', async () => {
    mockGenerate.mockRejectedValue(new Error('quota exceeded'));
    const res = await postNote('Feeling very low lately and nothing helps');
    expect(res.status).toBe(201);
    expect(res.body.note.status).toBe('PENDING');
    expect(res.body.note.status).not.toBe('APPROVED');
  });

  it('evaluateContentSafety reports aiUnavailable on error and on unparseable output', async () => {
    mockGenerate.mockRejectedValueOnce(new Error('boom'));
    expect((await evaluateContentSafety('hello there')).aiUnavailable).toBe(true);
    mockGenerate.mockResolvedValueOnce({ response: { text: () => 'not json' } });
    expect((await evaluateContentSafety('hello there')).aiUnavailable).toBe(true);
  });

  it('a healthy Gemini answer still approves ordinary posts', async () => {
    mockGenerate.mockResolvedValue({
      response: { text: () => JSON.stringify({ isSafe: true, isCrisis: false }), usageMetadata: {} },
    });
    const res = await postNote('Exams are stressful but I am coping');
    expect(res.status).toBe(201);
    expect(res.body.note.status).toBe('APPROVED');
  });

  it('Gemini can still flag a crisis the phrase list missed', async () => {
    mockGenerate.mockResolvedValue({
      response: { text: () => JSON.stringify({ isSafe: false, isCrisis: true, reason: 'ideation' }), usageMetadata: {} },
    });
    const res = await postNote('everything feels pointless and I am done');
    expect(res.body.isCrisis).toBe(true);
    expect(res.body.note.status).toBe('FLAGGED');
  });
});
