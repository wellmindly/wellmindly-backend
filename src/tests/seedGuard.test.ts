import { describe, it, expect } from 'vitest';
import { seedTargetAllowed } from '../lib/seedGuard';

// prisma/seed.ts writes demo logins whose passwords are in this public repo and
// resets every listed counselor's password: it must never reach a remote database.
describe('seedTargetAllowed', () => {
  it.each([
    'postgresql://postgres@localhost:5432/wellmindly_test',
    'postgresql://postgres:postgres@localhost:5432/wellmindly_test',
    'postgresql://u:p@127.0.0.1/db',
    'postgresql://u:p@[::1]:5432/db',
    'postgresql://u:p@LOCALHOST/db?sslmode=disable',
  ])('allows a local database: %s', (url) => {
    expect(seedTargetAllowed(url, undefined)).toBe(true);
  });

  it.each([
    undefined,
    '',
    'not a url',
    'postgresql://u:p@wellmindly-db.abc123.ap-south-1.rds.amazonaws.com:5432/wellmindly',
    'postgresql://u:p@db.example.com/db',
    'postgresql://u:p@localhost.attacker.test/db',
    'postgresql://u:p@10.0.0.5/db',
  ])('refuses anything else: %s', (url) => {
    expect(seedTargetAllowed(url, undefined)).toBe(false);
  });

  it('SEED_ALLOW_HOST allows one exact, dot-free container host name only', () => {
    expect(seedTargetAllowed('postgresql://u:p@db:5432/x', 'db')).toBe(true);
    expect(seedTargetAllowed('postgresql://u:p@db2:5432/x', 'db')).toBe(false);
    const rds = 'wellmindly-db.abc123.ap-south-1.rds.amazonaws.com';
    expect(seedTargetAllowed(`postgresql://u:p@${rds}/x`, rds)).toBe(false);
  });
});
