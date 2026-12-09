import { describe, it, expect, vi, beforeEach } from 'vitest';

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

describe('mailer: header-bound values carry no line breaks', () => {
  it('strips CR/LF from to, subject, from and bcc', async () => {
    const { sendEmail } = await import('../utils/mailer');
    await sendEmail({
      to: 'a@example.test\r\nBcc: victim@example.test',
      subject: 'Hello\r\nBcc: victim@example.test',
      from: 'WellMindly <x@example.test>\r\nX-Evil: 1',
      bcc: ['b@example.test\nCc: c@example.test'],
      html: '<p>Hi</p>',
    });
    expect(sendMail).toHaveBeenCalledTimes(1);
    const m = sendMail.mock.calls[0][0];
    for (const v of [m.to, m.subject, m.from, ...(Array.isArray(m.bcc) ? m.bcc : [m.bcc])]) {
      expect(String(v)).not.toMatch(/[\r\n]/);
    }
    expect(m.subject).toBe('Hello Bcc: victim@example.test');
    // The body is untouched.
    expect(m.html).toBe('<p>Hi</p>');
  });
});
