import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

export interface Hotline {
  id: string;
  name: string;
  description: string;
  phone: string;
  website: string;
  category: string;
  country: string;
}

// prisma/ sits at the repo root and is shipped in the deploy zip. This file is
// src/lib/ under ts-node and dist/lib/ once compiled, so both are two levels
// below the root.
export const HOTLINES_PATH = path.resolve(__dirname, '../../prisma/data/hotlines.json');

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/**
 * Reads, validates and orders the hotline corpus. Throws if the file is
 * missing, is not a JSON array, or holds no usable entry.
 * Defaults match prisma/seed-hotlines.ts.
 */
export function loadHotlines(file: string = HOTLINES_PATH): Hotline[] {
  const raw: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(raw)) throw new Error('hotlines file is not a JSON array');

  const seen = new Set<string>();
  const out: Hotline[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const h = item as Record<string, unknown>;
    const name = str(h.name);
    const country = str(h.country);
    if (!name || !country) continue;

    const phone = str(h.phone) || 'Online Support';
    // Stable id: hash of the identifying fields, so it survives reordering.
    const base = crypto
      .createHash('sha1')
      .update(`${country}|${name}|${phone}`)
      .digest('hex')
      .slice(0, 12);
    let id = `h_${base}`;
    for (let n = 2; seen.has(id); n++) id = `h_${base}_${n}`;
    seen.add(id);

    out.push({
      id,
      name,
      description: str(h.description),
      phone,
      website: str(h.website),
      category: str(h.category) || 'Crisis & Suicide Support',
      country,
    });
  }
  if (out.length === 0) throw new Error('hotlines file has no valid entries');

  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return out.sort((a, b) => cmp(a.category, b.category) || cmp(a.name, b.name));
}

let cached: Hotline[] | null = null;
try {
  cached = loadHotlines();
} catch (error) {
  console.error('Failed to load hotlines from', HOTLINES_PATH, error);
}

/** Hotlines loaded once at startup, or null if the file could not be loaded. */
export const fileHotlines = cached;
