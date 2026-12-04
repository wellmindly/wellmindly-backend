import { describe, it, expect, vi, afterEach } from 'vitest';
import prisma from '../lib/prisma';
import { addBypassEmail, getBypassEmails, BypassPersistError } from '../services/accessControl';

// A bypass email that only reached the JSON file was lost on the next deploy,
// while the admin had been told it was saved. The database write must succeed.
describe('Bypass email persistence', () => {
  const email = `bypass.persist.${Date.now()}@example.test`;

  afterEach(() => vi.restoreAllMocks());

  it('fails loudly and keeps nothing when the database write fails', async () => {
    vi.spyOn((prisma as any).bypassEmail, 'upsert').mockRejectedValueOnce(new Error('db down'));
    await expect(addBypassEmail(email)).rejects.toBeInstanceOf(BypassPersistError);
    vi.restoreAllMocks();
    expect((await getBypassEmails()).some((b) => b.email === email)).toBe(false);
  });

  it('saves to the database when it is reachable', async () => {
    await addBypassEmail(email.toUpperCase());
    const row = await (prisma as any).bypassEmail.findUnique({ where: { email } });
    expect(row?.email).toBe(email);
    await (prisma as any).bypassEmail.delete({ where: { email } });
  });
});
