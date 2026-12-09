import { vi } from 'vitest';

// The auth middleware re-checks the account in the DB (src/lib/authState.ts).
// Most route tests mock prisma with only the models they need, so by default
// treat tokens as still valid here. authRecheck.test.ts opts back in to the
// real implementation with vi.unmock.
vi.mock('../lib/authState', () => ({
  isTokenStillValid: vi.fn().mockResolvedValue(true),
  clearAuthStateCache: vi.fn(),
  keepSessionAfterPasswordChange: vi.fn(),
  AUTH_STATE_TTL_MS: 30_000,
  AUTH_STATE_MAX_ENTRIES: 5_000,
}));
