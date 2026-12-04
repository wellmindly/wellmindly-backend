import { sendEmail, EmailOptions, redactEmail } from './mailer';

interface QueuedEmail {
  id: string;
  options: EmailOptions;
  attempts: number;
  createdAt: Date;
}

const emailQueue: QueuedEmail[] = [];
let isProcessing = false;

export function queueEmail(options: EmailOptions): void {
  const item: QueuedEmail = {
    id: Math.random().toString(36).substring(2, 11),
    options,
    attempts: 0,
    createdAt: new Date(),
  };
  emailQueue.push(item);
  processQueue();
}

/** Wait before retry n (1-based): 10 s, 60 s, 5 min. */
export const EMAIL_RETRY_DELAYS_MS = [10_000, 60_000, 300_000];

function scheduleRetry(item: QueuedEmail): void {
  if (item.attempts >= EMAIL_RETRY_DELAYS_MS.length) {
    console.error(`[EmailQueue Error] Gave up on '${item.options.subject}' to ${redactEmail(item.options.to)} after ${item.attempts + 1} attempts`);
    return;
  }
  const delay = EMAIL_RETRY_DELAYS_MS[item.attempts];
  item.attempts += 1;
  const timer = setTimeout(() => {
    emailQueue.push(item);
    processQueue();
  }, delay);
  timer.unref?.();
}

async function processQueue(): Promise<void> {
  if (isProcessing || emailQueue.length === 0) return;
  isProcessing = true;

  while (emailQueue.length > 0) {
    const item = emailQueue.shift();
    if (!item) break;

    // sendEmail reports failure by returning false (it only throws on
    // unexpected errors), so both count as a failed attempt. Before, only a
    // throw was retried, so a failed booking confirmation was never resent.
    let sent = false;
    try {
      sent = await sendEmail(item.options);
    } catch (err) {
      console.error(`[EmailQueue Error] Delivery failed for ${redactEmail(item.options.to)}:`, err);
    }
    if (sent) {
      console.log(`[EmailQueue] Sent email '${item.options.subject}' to ${redactEmail(item.options.to)}`);
    } else {
      scheduleRetry(item);
    }
  }

  isProcessing = false;
}
