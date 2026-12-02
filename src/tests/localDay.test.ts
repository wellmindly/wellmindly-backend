import { describe, it, expect } from 'vitest';
import { resolveTimeZone, localDateKey, localDayBounds } from '../lib/localDay';

const IST = 'Asia/Kolkata';
const PT = 'America/Los_Angeles';

describe('resolveTimeZone', () => {
  it('prefers a stored non-default zone, then the hint, then UTC', () => {
    expect(resolveTimeZone(IST, PT)).toBe(IST);
    expect(resolveTimeZone('UTC', IST)).toBe(IST);
    expect(resolveTimeZone(null, IST)).toBe(IST);
    expect(resolveTimeZone(undefined, undefined)).toBe('UTC');
    expect(resolveTimeZone('Not/AZone', 'also bad')).toBe('UTC');
    expect(resolveTimeZone('Not/AZone', IST)).toBe(IST);
    expect(resolveTimeZone('', 42)).toBe('UTC');
  });
});

describe('IST student', () => {
  it('00:30 local is the new day, 05:30 UTC boundary no longer applies', () => {
    const now = new Date('2026-03-10T19:00:00Z'); // 00:30 IST on Mar 11
    const b = localDayBounds(now, IST);
    expect(b.key).toBe('2026-03-11');
    expect(b.start.toISOString()).toBe('2026-03-10T18:30:00.000Z');
    expect(b.end.toISOString()).toBe('2026-03-11T18:30:00.000Z');
    // A check-in at 23:30 IST the evening before is a different day.
    expect(localDateKey(new Date('2026-03-10T18:00:00Z'), IST)).toBe('2026-03-10');
  });
  it('23:30 local is still the same day', () => {
    const now = new Date('2026-03-11T18:00:00Z'); // 23:30 IST on Mar 11
    const b = localDayBounds(now, IST);
    expect(b.key).toBe('2026-03-11');
    expect(now >= b.start && now < b.end).toBe(true);
  });
});

describe('US Pacific', () => {
  it('buckets by local day (UTC date is already tomorrow)', () => {
    const now = new Date('2026-01-16T03:00:00Z'); // 19:00 PST on Jan 15
    const b = localDayBounds(now, PT);
    expect(b.key).toBe('2026-01-15');
    expect(b.start.toISOString()).toBe('2026-01-15T08:00:00.000Z');
    expect(b.end.toISOString()).toBe('2026-01-16T08:00:00.000Z');
  });
});

describe('DST boundaries', () => {
  it('spring-forward day is 23 hours long', () => {
    const b = localDayBounds(new Date('2026-03-08T20:00:00Z'), PT);
    expect(b.key).toBe('2026-03-08');
    expect(b.start.toISOString()).toBe('2026-03-08T08:00:00.000Z'); // PST
    expect(b.end.toISOString()).toBe('2026-03-09T07:00:00.000Z'); // PDT
  });
  it('fall-back day is 25 hours long', () => {
    const b = localDayBounds(new Date('2026-11-01T12:00:00Z'), PT);
    expect(b.key).toBe('2026-11-01');
    expect(b.start.toISOString()).toBe('2026-11-01T07:00:00.000Z'); // PDT
    expect(b.end.toISOString()).toBe('2026-11-02T08:00:00.000Z'); // PST
  });
  it('a zone whose midnight is skipped starts the day at the first valid instant', () => {
    // America/Sao_Paulo (pre-2019) skipped 00:00 on its spring-forward day.
    const b = localDayBounds(new Date('2018-11-04T12:00:00Z'), 'America/Sao_Paulo');
    expect(b.key).toBe('2018-11-04');
    expect(b.start.toISOString()).toBe('2018-11-04T03:00:00.000Z'); // 01:00 -02
    expect(b.end.toISOString()).toBe('2018-11-05T02:00:00.000Z');
  });
});

describe('UTC fallback', () => {
  it('uses the UTC day', () => {
    const b = localDayBounds(new Date('2026-05-05T23:59:59Z'), 'UTC');
    expect(b.start.toISOString()).toBe('2026-05-05T00:00:00.000Z');
    expect(b.end.toISOString()).toBe('2026-05-06T00:00:00.000Z');
  });
});
