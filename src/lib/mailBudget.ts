/** Sliding-window counter per key, in memory (bounded). */
class SlidingCounter {
  private hits = new Map<string, number[]>();
  constructor(private readonly max: number, private readonly windowMs: number) {}

  private recent(key: string, now: number): number[] {
    const list = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (list.length) this.hits.set(key, list);
    else this.hits.delete(key);
    return list;
  }

  isFull(key: string, now = Date.now()): boolean {
    return this.recent(key, now).length >= this.max;
  }

  record(key: string, now = Date.now()): void {
    if (this.hits.size >= 50_000) {
      for (const k of Array.from(this.hits.keys())) this.recent(k, now);
      if (this.hits.size >= 50_000) {
        const oldest = this.hits.keys().next().value;
        if (oldest !== undefined) this.hits.delete(oldest);
      }
    }
    const list = this.recent(key, now);
    list.push(now);
    this.hits.set(key, list);
  }

  reset(): void {
    this.hits.clear();
  }
}

/**
 * Budgets for mail the public contact forms cause. Those forms are open to
 * anyone, so without limits they send WellMindly-branded mail to any address
 * an attacker types in, and fill the team inbox.
 *
 *  - To a person (acknowledgement, verification link): 3 per recipient per hour
 *    and 20 per client IP per hour. A real person submits once or twice.
 *  - To the team (internal notification): 30 per client IP per hour. The
 *    request itself is still saved and shows in the admin console.
 *
 * In memory: per instance, reset on deploy.
 */
const HOUR_MS = 60 * 60 * 1000;
export const MAIL_PER_RECIPIENT_PER_HOUR = 3;
export const MAIL_PER_IP_PER_HOUR = 20;
export const TEAM_NOTICES_PER_IP_PER_HOUR = 30;

const perRecipient = new SlidingCounter(MAIL_PER_RECIPIENT_PER_HOUR, HOUR_MS);
const perIp = new SlidingCounter(MAIL_PER_IP_PER_HOUR, HOUR_MS);
const teamPerIp = new SlidingCounter(TEAM_NOTICES_PER_IP_PER_HOUR, HOUR_MS);

/** True (and counted) when mail to this recipient may go out for a request from this IP. */
export function allowMailToPerson(ip: string, recipient: string): boolean {
  const to = recipient.toLowerCase().trim();
  if (perRecipient.isFull(to) || perIp.isFull(ip)) return false;
  perRecipient.record(to);
  perIp.record(ip);
  return true;
}

/** True (and counted) when a notification to the team may go out for a request from this IP. */
export function allowTeamNotice(ip: string): boolean {
  if (teamPerIp.isFull(ip)) return false;
  teamPerIp.record(ip);
  return true;
}

export function resetMailBudgetsForTesting(): void {
  perRecipient.reset();
  perIp.reset();
  teamPerIp.reset();
}

/** A user-typed value for the body of an email: one line, no control characters, bounded. */
export function plainForMail(value: string, max = 120): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]+/g, ' ').trim().slice(0, max);
}
