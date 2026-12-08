import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockSendEmail = vi.fn();
vi.mock('../utils/mailer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/mailer')>();
  return { ...actual, sendEmail: (a: any) => mockSendEmail(a) };
});

import { queueEmail, EMAIL_RETRY_DELAYS_MS } from '../utils/emailQueue';

const email = { to: 'student@example.test', subject: 'Session confirmed', html: 'h' };

describe('emailQueue retries', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockSendEmail.mockReset();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('retries when sendEmail returns false, and stops once it succeeds', async () => {
    mockSendEmail.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    queueEmail(email);
    await vi.advanceTimersByTimeAsync(0);
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(EMAIL_RETRY_DELAYS_MS[0]);
    expect(mockSendEmail).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(EMAIL_RETRY_DELAYS_MS[1] + EMAIL_RETRY_DELAYS_MS[2]);
    expect(mockSendEmail).toHaveBeenCalledTimes(2);
  });

  it('retries a throw, and gives up after the last delay', async () => {
    mockSendEmail.mockRejectedValueOnce(new Error('down')).mockResolvedValue(false);
    queueEmail(email);
    const total = EMAIL_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0);
    await vi.advanceTimersByTimeAsync(total + 1000);
    expect(mockSendEmail).toHaveBeenCalledTimes(1 + EMAIL_RETRY_DELAYS_MS.length);
    await vi.advanceTimersByTimeAsync(10 * total);
    expect(mockSendEmail).toHaveBeenCalledTimes(1 + EMAIL_RETRY_DELAYS_MS.length);
  });

  it('sends once when the first attempt succeeds', async () => {
    mockSendEmail.mockResolvedValue(true);
    queueEmail(email);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
  });
});
