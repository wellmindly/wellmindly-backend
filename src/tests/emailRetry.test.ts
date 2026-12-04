import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockSendEmail = vi.fn();
vi.mock('../utils/mailer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/mailer')>();
  return { ...actual, sendEmail: (a: any) => mockSendEmail(a) };
});

import { retrySafetyEmail } from '../utils/emailRetry';

const email = { to: 'team@example.test', subject: 's', html: 'h' };

describe('retrySafetyEmail', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockSendEmail.mockReset();
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('retries until a send succeeds, then stops', async () => {
    mockSendEmail.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const onResult = vi.fn();
    retrySafetyEmail(email, 'test', onResult, [10, 20, 30]);
    expect(mockSendEmail).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10);
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(20);
    expect(mockSendEmail).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(mockSendEmail).toHaveBeenCalledTimes(2);
    expect(onResult).toHaveBeenCalledWith(true);
  });

  it('treats a throw like a failure and gives up after the last delay', async () => {
    mockSendEmail.mockRejectedValueOnce(new Error('smtp down')).mockResolvedValue(false);
    const onResult = vi.fn();
    retrySafetyEmail(email, 'test', onResult, [10, 20]);
    await vi.advanceTimersByTimeAsync(100);
    expect(mockSendEmail).toHaveBeenCalledTimes(2);
    expect(onResult).toHaveBeenCalledWith(false);
  });
});
