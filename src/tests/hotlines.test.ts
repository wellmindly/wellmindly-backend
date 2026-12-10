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

describe('GET /api/students/hotlines verified corrections', () => {
  const find = (list: H[], country: string, re: RegExp) =>
    list.find((h) => h.country === country && re.test(h.name));

  it('has the full national numbers for Spain (717 003 717 and 024)', async () => {
    const list: H[] = (await request(app).get('/api/students/hotlines')).body.hotlines;
    const esperanza = find(list, 'Spain', /Esperanza/i);
    expect(esperanza?.phone).toBe('717003717');
    expect(esperanza?.description).toContain('717 003 717');
    expect(esperanza?.description).not.toContain('003 717 717');
    expect(find(list, 'Spain', /024/)?.phone).toBe('024');
  });

  it('has complete 116 numbers for Slovenia', async () => {
    const list: H[] = (await request(app).get('/api/students/hotlines')).body.hotlines;
    expect(find(list, 'Slovenia', /Samarijan/i)?.phone).toBe('116123');
    expect(find(list, 'Slovenia', /^TOM/)?.phone).toBe('116111');
    expect(find(list, 'Slovenia', /Ženska/)?.phone).toBe('+38631233211');
    for (const h of list.filter((x) => x.country === 'Slovenia')) {
      expect(h.phone).not.toBe('116');
      expect(h.phone).not.toBe('+386');
    }
  });

  it('does not link Samaritans Mumbai to a domain that no longer belongs to it', async () => {
    const list: H[] = (await request(app).get('/api/students/hotlines')).body.hotlines;
    const h = find(list, 'India', /Samaritans Mumbai/);
    expect(h?.phone).toBe('+918422984528');
    expect(h?.website).toBe('');
  });

  it('lists 988 for Canada', async () => {
    const list: H[] = (await request(app).get('/api/students/hotlines')).body.hotlines;
    expect(list.some((h) => h.country === 'Canada' && h.phone === '988')).toBe(true);
  });

  it('lists the MSP emotional support line 171 (option 6) for Ecuador, and nothing else there', async () => {
    const list: H[] = (await request(app).get('/api/students/hotlines')).body.hotlines;
    const ec = list.filter((h) => h.country === 'Ecuador');
    expect(ec).toHaveLength(1);
    expect(ec[0].name).toBe('Línea de Apoyo Emocional (MSP)');
    expect(ec[0].phone).toBe('171');
    expect(ec[0].description).toMatch(/option 6/);
    expect(ec[0].description).toMatch(/Ministerio de Salud Pública/);
    // Hours are not verified, so the entry must not claim round-the-clock cover.
    expect(ec[0].description).not.toMatch(/24\s*(\/|hours|h\b)|24-hour|round the clock|always available/i);
  });
});

describe('GET /api/students/hotlines text lines', () => {
  it('lists Shout (text 85258, no call button) for the UK and the Crisis Text Line keyword for the US', async () => {
    const list: H[] = (await request(app).get('/api/students/hotlines')).body.hotlines;
    const shout = list.filter((h) => h.country === 'England' && h.name === 'Shout');
    expect(shout).toHaveLength(1);
    expect(shout[0].phone).toBe('Online Support'); // text-only: no Call button
    expect(shout[0].website).toBe('https://giveusashout.org');
    expect(shout[0].description).toContain('Text SHOUT to 85258');
    const ctl = list.find((h) => h.country === 'United States' && h.name === 'Crisis Text Line');
    expect(ctl?.description).toContain('Text HOME to 741741');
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
