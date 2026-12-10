import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';

const sendMail = vi.hoisted(() => vi.fn());
vi.hoisted(() => {
  process.env.SMTP_HOST = 'smtp.example.test';
  process.env.SMTP_PORT = '465';
  process.env.SMTP_USER = 'smtp-user';
  process.env.SMTP_PASS = 'smtp-pass';
  process.env.SMTP_FROM = 'info@wellmindly.test';
  delete process.env.RESEND_API_KEY;
});
vi.mock('nodemailer', () => {
  const createTransport = () => ({ sendMail });
  return { default: { createTransport }, createTransport };
});

beforeEach(() => {
  sendMail.mockReset().mockResolvedValue({ messageId: 'x' });
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

describe('mailer: no archive BCC', () => {
  it('sends ordinary mail with no BCC at all', async () => {
    const { sendEmail } = await import('../utils/mailer');
    await sendEmail({ to: 'student@example.test', subject: 'Hello', html: '<p>Hi</p>' });
    expect(sendMail).toHaveBeenCalledTimes(1);
    const m = sendMail.mock.calls[0][0];
    expect(m.to).toBe('student@example.test');
    expect(m).not.toHaveProperty('bcc');
  });

  it('never BCCs sensitive mail, even when a caller asks', async () => {
    const { sendEmail } = await import('../utils/mailer');
    await sendEmail({ to: 'a@example.test', subject: 'Code', html: '<p>123456</p>', bcc: 'b@example.test', sensitive: true });
    expect(sendMail.mock.calls[0][0]).not.toHaveProperty('bcc');
  });

  it('keeps an explicit caller BCC and adds nothing to it', async () => {
    const { sendEmail } = await import('../utils/mailer');
    await sendEmail({ to: 'a@example.test', subject: 'Hi', html: '<p>Hi</p>', bcc: ['b@example.test', 'b@example.test'] });
    expect(sendMail.mock.calls[0][0].bcc).toBe('b@example.test');
  });

  it('no source file passes a bcc to sendEmail or hardcodes an archive BCC', () => {
    const root = join(__dirname, '..');
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (name === 'generated' || name === 'tests') continue;
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.ts$/.test(name)) {
          const src = readFileSync(p, 'utf8');
          // A bcc property set to a literal address, or a "mandatory" BCC constant.
          if (/\bbcc\s*:\s*['"`]/i.test(src) || /mandatoryBcc/.test(src)) hits.push(p);
        }
      }
    };
    walk(root);
    expect(hits).toEqual([]);
  });
});
