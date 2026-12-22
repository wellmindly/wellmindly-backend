import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import {
  assertPrismaCommandAllowed,
  destructivePrismaCommand,
  productionTunnelReason,
  seedRefusalMessage,
  seedTargetAllowed,
} from '../lib/seedGuard';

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

// The production SSM tunnel answers on localhost:5433 (or the prod-db-tunnel alias), so "local"
// alone is not enough: wellmindly-infra docs/runbooks.md and docs/MIGRATIONS.md use these.
describe('production tunnel is refused even on localhost', () => {
  it.each([
    ['postgresql://postgres:p@localhost:5433/wellmindly?sslmode=require&sslaccept=accept_invalid_certs', /port 5433/],
    ['postgresql://postgres:p@127.0.0.1:5433/wellmindly', /port 5433/],
    ['postgresql://postgres:p@[::1]:5433/wellmindly', /port 5433/],
    ['postgresql://postgres:p@prod-db-tunnel:5433/wellmindly', /port 5433/],
    ['postgresql://postgres:p@prod-db-tunnel/wellmindly', /prod-db-tunnel/],
    ['postgresql://postgres:p@PROD-DB-TUNNEL:5432/wellmindly', /prod-db-tunnel/],
    ['postgresql://postgres:p@localhost:5432/wellmindly?sslaccept=accept_invalid_certs', /sslaccept/],
  ])('%s', (url, why) => {
    expect(productionTunnelReason(url)).toMatch(why);
    expect(seedTargetAllowed(url, undefined)).toBe(false);
    expect(seedRefusalMessage(url)).toMatch(/^Refusing to seed: .*production database tunnel/);
  });

  it('SEED_ALLOW_HOST cannot allow the tunnel alias', () => {
    expect(seedTargetAllowed('postgresql://u:p@prod-db-tunnel:5432/x', 'prod-db-tunnel')).toBe(false);
  });

  it('ordinary local databases are unaffected', () => {
    expect(productionTunnelReason('postgresql://postgres@localhost:5432/wellmindly_test')).toBeNull();
    expect(seedRefusalMessage('postgresql://u:p@db.example.com/x')).toMatch(/not a local database/);
  });
});

describe('destructive Prisma commands (guard loaded by prisma.config.ts)', () => {
  const TUNNEL = 'postgresql://postgres:p@localhost:5433/wellmindly?sslmode=require';
  const LOCAL = 'postgresql://postgres@localhost:5432/wellmindly_test';

  it.each([
    [['migrate', 'reset', '--force'], 'migrate reset'],
    [['migrate', 'dev', '--name', 'x'], 'migrate dev'],
    [['db', 'push', '--accept-data-loss'], 'db push'],
    [['db', 'seed'], 'db seed'],
    [['migrate', 'deploy'], null],
    [['migrate', 'status'], null],
    [['migrate', 'resolve', '--applied', 'x'], null],
    [['generate'], null],
  ])('%j -> %s', (args, expected) => {
    expect(destructivePrismaCommand(args)).toBe(expected);
  });

  it('refuses them on the tunnel and on remote hosts, with a clear message', () => {
    expect(() => assertPrismaCommandAllowed(['migrate', 'reset', '--force'], TUNNEL)).toThrow(
      'Refusing "prisma migrate reset": port 5433 is the production database tunnel'
    );
    expect(() => assertPrismaCommandAllowed(['db', 'push'], 'postgresql://u:p@prod-db-tunnel/x')).toThrow(/prod-db-tunnel/);
    expect(() => assertPrismaCommandAllowed(['migrate', 'dev'], 'postgresql://u:p@wellmindly-db.abc.ap-south-1.rds.amazonaws.com/x')).toThrow(
      /not a local database/
    );
    expect(() => assertPrismaCommandAllowed(['db', 'seed'], undefined)).toThrow(/not a local database/);
  });

  it('allows them locally, allows safe commands anywhere, and never blocks --help', () => {
    expect(() => assertPrismaCommandAllowed(['migrate', 'reset', '--force'], LOCAL)).not.toThrow();
    expect(() => assertPrismaCommandAllowed(['migrate', 'deploy'], TUNNEL)).not.toThrow();
    expect(() => assertPrismaCommandAllowed(['migrate', 'status'], TUNNEL)).not.toThrow();
    expect(() => assertPrismaCommandAllowed(['db', 'push', '--help'], TUNNEL)).not.toThrow();
  });

  it('prisma.config.ts loads the guard for exactly those commands, lazily (the deploy bundle has no src/)', () => {
    const config = fs.readFileSync(path.join(__dirname, '../../prisma.config.ts'), 'utf8');
    expect(config).toContain('require("./src/lib/seedGuard").assertPrismaCommandAllowed(');
    expect(config).not.toMatch(/^import .*seedGuard/m);
    for (const word of ['"reset"', '"dev"', '"push"', '"seed"']) expect(config).toContain(word);
  });
});
