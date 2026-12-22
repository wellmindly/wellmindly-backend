import { describe, it, expect, vi, afterEach } from 'vitest';
import crypto from 'crypto';
import { env } from '../config/env';
import { appleTokenKey, encryptAppleToken, decryptAppleToken } from '../lib/appleTokenCrypto';
import { missingAppleRevokeSettings, logAppleRevokeNotConfigured } from '../lib/appleRevoke';

// Made-up keys and tokens only.
const saved = { ...env };
afterEach(() => {
  env.APPLE_TOKEN_KEY = saved.APPLE_TOKEN_KEY;
  env.APPLE_TEAM_ID = saved.APPLE_TEAM_ID;
  env.APPLE_KEY_ID = saved.APPLE_KEY_ID;
  env.APPLE_PRIVATE_KEY = saved.APPLE_PRIVATE_KEY;
  vi.restoreAllMocks();
});
const b64Key = () => crypto.randomBytes(32).toString('base64');

describe('Apple refresh token encryption (B-101)', () => {
  it('stores nothing without a key', () => {
    env.APPLE_TOKEN_KEY = undefined;
    expect(appleTokenKey()).toBeNull();
    expect(encryptAppleToken('rt-1', 'u1')).toBeNull();
  });

  it('round-trips with a base64 key and with a hex key; the stored value does not contain the token', () => {
    for (const k of [b64Key(), crypto.randomBytes(32).toString('hex')]) {
      env.APPLE_TOKEN_KEY = k;
      const sealed = encryptAppleToken('rt-abc.def-123', 'u1')!;
      expect(sealed).toMatch(/^v1:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$/);
      expect(sealed).not.toContain('rt-abc');
      expect(decryptAppleToken(sealed, 'u1')).toBe('rt-abc.def-123');
    }
  });

  it('a fresh IV each time, so two encryptions of one token differ', () => {
    env.APPLE_TOKEN_KEY = b64Key();
    expect(encryptAppleToken('rt', 'u1')).not.toBe(encryptAppleToken('rt', 'u1'));
  });

  it('does not decrypt for another user, under another key, without a key, or when damaged', () => {
    env.APPLE_TOKEN_KEY = b64Key();
    const sealed = encryptAppleToken('rt-1', 'u1')!;
    expect(decryptAppleToken(sealed, 'u2')).toBeNull();
    const [, iv, tag, ct] = sealed.split(':');
    const flipped = `v1:${iv}:${tag}:${ct.slice(0, -2)}${ct.endsWith('AA') ? 'BB' : 'AA'}`;
    expect(decryptAppleToken(flipped, 'u1')).toBeNull();
    expect(decryptAppleToken('v1:bad', 'u1')).toBeNull();
    env.APPLE_TOKEN_KEY = b64Key();
    expect(decryptAppleToken(sealed, 'u1')).toBeNull();
    env.APPLE_TOKEN_KEY = undefined;
    expect(decryptAppleToken(sealed, 'u1')).toBeNull();
  });

  it('reads an older plaintext value as it is, with or without a key', () => {
    env.APPLE_TOKEN_KEY = undefined;
    expect(decryptAppleToken('legacy-plain-token', 'u1')).toBe('legacy-plain-token');
    env.APPLE_TOKEN_KEY = b64Key();
    expect(decryptAppleToken('legacy-plain-token', 'u1')).toBe('legacy-plain-token');
  });

  it('a key of the wrong length counts as unset, with a warning that does not print it', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const bad = crypto.randomBytes(16).toString('base64');
    env.APPLE_TOKEN_KEY = bad;
    expect(appleTokenKey()).toBeNull();
    expect(encryptAppleToken('rt', 'u1')).toBeNull();
    const text = warn.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(text).not.toContain(bad);
  });
});

describe('when revocation is not configured', () => {
  it('names exactly what is missing, values never', () => {
    env.APPLE_TEAM_ID = undefined;
    env.APPLE_KEY_ID = 'KEYID-test';
    env.APPLE_PRIVATE_KEY = undefined;
    env.APPLE_TOKEN_KEY = undefined;
    expect(missingAppleRevokeSettings()).toEqual(['APPLE_TEAM_ID', 'APPLE_PRIVATE_KEY', 'APPLE_TOKEN_KEY']);
    env.APPLE_TEAM_ID = 'TEAM-test';
    env.APPLE_PRIVATE_KEY = 'pem-test';
    env.APPLE_TOKEN_KEY = b64Key();
    expect(missingAppleRevokeSettings()).toEqual([]);
  });

  it('logs one clear line per situation', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    logAppleRevokeNotConfigured('test situation', ['APPLE_TEAM_ID', 'APPLE_TOKEN_KEY']);
    logAppleRevokeNotConfigured('test situation', ['APPLE_TEAM_ID', 'APPLE_TOKEN_KEY']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toBe('[appleRevoke] Apple token revocation is not configured (missing APPLE_TEAM_ID, APPLE_TOKEN_KEY): test situation');
  });
});
