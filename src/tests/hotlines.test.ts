import { describe, it, expect, vi, afterEach } from 'vitest';
import request from 'supertest';
import app from '../app';

type H = {
  id: string;
  name: string;
  description: string;
  phone: string;
  website: string;
  category: string;
  country: string;
};

describe('GET /api/students/hotlines (served from prisma/data/hotlines.json)', () => {
  it('returns the file-backed corpus with stable, unique ids', async () => {
    const res = await request(app).get('/api/students/hotlines');
    expect(res.status).toBe(200);
    const list: H[] = res.body.hotlines;
    expect(list.length).toBeGreaterThan(100);

    for (const h of list) {
      expect(h.id).toBeTruthy();
      expect(h.name).toBeTruthy();
      expect(h.country).toBeTruthy();
      expect(typeof h.phone).toBe('string');
      expect(typeof h.website).toBe('string');
      expect(typeof h.category).toBe('string');
      expect(typeof h.description).toBe('string');
    }
    expect(new Set(list.map((h) => h.id)).size).toBe(list.length);

    // Ids do not change between requests.
    const again = await request(app).get('/api/students/hotlines');
    expect(again.body.hotlines.map((h: H) => h.id)).toEqual(list.map((h) => h.id));
  });

  it('is ordered by category then name', async () => {
    const res = await request(app).get('/api/students/hotlines');
    const list: H[] = res.body.hotlines;
    for (let i = 1; i < list.length; i++) {
      const a = list[i - 1];
      const b = list[i];
      const ok = a.category < b.category || (a.category === b.category && a.name <= b.name);
      expect(ok).toBe(true);
    }
  });

  it('has no stale content', async () => {
    const res = await request(app).get('/api/students/hotlines');
    const text = JSON.stringify(res.body.hotlines);
    expect(text).not.toContain('2022');
    expect(text).not.toContain('273-TALK');
    for (const h of res.body.hotlines as H[]) {
      expect(h.name).not.toMatch(/https?:\/\/|^www\./i);
    }
  });

  it('lists 988 for the United States and Tele-MANAS 14416 for India', async () => {
    const res = await request(app).get('/api/students/hotlines');
    const list: H[] = res.body.hotlines;
    expect(list.some((h) => h.country === 'United States' && h.phone === '988')).toBe(true);
    expect(
      list.some((h) => h.country === 'India' && /tele-manas/i.test(h.name) && h.phone === '14416')
    ).toBe(true);
  });
});

describe('GET /api/students/hotlines fallback', () => {
  afterEach(() => {
    vi.doUnmock('fs');
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it('falls back to the database when the file cannot be read', async () => {
    vi.resetModules();
    vi.doMock('fs', async (importOriginal) => {
      const actual = await importOriginal<typeof import('fs')>();
      const readFileSync = ((p: any, ...rest: any[]) => {
        if (String(p).endsWith('hotlines.json')) throw new Error('ENOENT (simulated)');
        return (actual.readFileSync as any)(p, ...rest);
      }) as typeof actual.readFileSync;
      return { ...actual, default: { ...actual, readFileSync }, readFileSync };
    });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const { default: freshApp } = await import('../app');
    const { default: freshPrisma } = await import('../lib/prisma');
    const dbRows = [
      { id: 'db-1', name: 'DB Line', description: 'd', phone: '1', website: '', category: 'Crisis & Suicide Support', country: 'Testland' },
    ];
    const spy = vi.spyOn(freshPrisma.crisisHotline, 'findMany').mockResolvedValue(dbRows as any);

    const res = await request(freshApp).get('/api/students/hotlines');
    expect(res.status).toBe(200);
    expect(res.body.hotlines).toEqual(dbRows);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(errSpy).toHaveBeenCalled();
  });
});
