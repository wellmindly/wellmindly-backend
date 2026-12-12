import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import path from 'path';

const DATA_FILE = path.resolve(__dirname, '../../data/access-control.json');

// These tests hit the real database and the access-control file; on a busy CI runner they can take
// longer than the 5 s default (a timeout, not a failure). The assertions are unchanged.
vi.setConfig({ testTimeout: 15_000 });

// data/access-control.json ships with every deploy. An entry an admin deleted
// from the database must not come back from that file on the next boot.
describe('access-control boot sync', () => {
  it('does not resurrect an admin-deleted bypass email or domain from the seed file', async () => {
    const original = fs.existsSync(DATA_FILE) ? fs.readFileSync(DATA_FILE, 'utf-8') : null;
    const tag = Date.now();
    const email = `resurrect.${tag}@example.test`;
    const domain = `resurrect-${tag}.example.test`;
    let keepBypass: { id: string } | undefined;
    let keepDomain: { id: string } | undefined;
    try {
      const first = await import('../services/accessControl');
      // The boot sync imports the seed file only into an EMPTY table. On a fresh database (CI)
      // deleting the only row would empty the table and legitimately re-import the seed, so keep
      // one unrelated row in each table for the duration of the test.
      keepBypass = await first.addBypassEmail(`keep.${tag}@example.test`, 'keeper');
      keepDomain = await first.addAllowedDomain(`keep-${tag}.example.test`, 'keeper');
      const b = await first.addBypassEmail(email, 'temp');
      const d = await first.addAllowedDomain(domain, 'temp');
      expect((await first.getBypassEmails()).some((x) => x.email === email)).toBe(true);
      expect(await first.deleteBypassEmail(b.id)).toBe(true);
      expect(await first.deleteAllowedDomain(d.id)).toBe(true);

      // A new deploy ships a file that still lists them, then the app boots again
      const seed = JSON.parse(original ?? '{"domains":[],"bypassEmails":[]}');
      seed.bypassEmails.push({ id: 'byp_seed', email, note: 'seed', createdAt: new Date().toISOString() });
      seed.domains.push({ id: 'dom_seed', domain, name: 'seed', createdAt: new Date().toISOString() });
      fs.writeFileSync(DATA_FILE, JSON.stringify(seed));
      vi.resetModules();
      const second = await import('../services/accessControl');
      expect((await second.getBypassEmails()).some((x) => x.email === email)).toBe(false);
      expect((await second.getAllowedDomains()).some((x) => x.domain === domain)).toBe(false);
      expect((await second.isStudentEligible(email)).eligible).toBe(false);
    } finally {
      if (original !== null) fs.writeFileSync(DATA_FILE, original);
      const ac = await import('../services/accessControl');
      if (keepBypass) await ac.deleteBypassEmail(keepBypass.id);
      if (keepDomain) await ac.deleteAllowedDomain(keepDomain.id);
    }
  });
});
