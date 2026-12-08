import { sendEmail, EmailOptions } from './mailer';

/** Delays before each retry: 5 s, 30 s, 2 min. */
export const SAFETY_EMAIL_RETRY_DELAYS_MS = [5_000, 30_000, 120_000];

/**
 * Retries a safety notice (crisis or risk flag) that failed to send, in the
 * background. sendEmail reports failure by returning false, not by throwing,
 * so a single failed attempt used to be final. Never throws; timers are
 * unref'd so they never keep the process alive. Calls onResult once, with
 * whether any retry was delivered.
 */
export function retrySafetyEmail(
  options: EmailOptions,
  label: string,
  onResult?: (delivered: boolean) => void,
  delays: number[] = SAFETY_EMAIL_RETRY_DELAYS_MS,
): void {
  const attempt = (i: number) => {
    if (i >= delays.length) {
      console.error(`[safetyEmail] ${label}: not delivered after ${delays.length} retries`);
      onResult?.(false);
      return;
    }
    const timer = setTimeout(async () => {
      let ok = false;
      try {
        ok = await sendEmail(options);
      } catch {
        ok = false;
      }
      if (ok) {
        console.info(`[safetyEmail] ${label}: delivered on retry ${i + 1}`);
        onResult?.(true);
      } else {
        attempt(i + 1);
      }
    }, delays[i]);
    timer.unref?.();
  };
  attempt(0);
}
