import { describe, it, expect, vi, beforeEach } from 'vitest';

// Pins how src/utils/mailer.ts uses nodemailer (createTransport with SMTP
// options, then sendMail with from/to/bcc/subject/html). The SMTP options are
// captured and the real transporter is swapped for nodemailer's jsonTransport,
// so a nodemailer upgrade that changes message building is caught without a
// network connection.
const captured = vi.hoisted(() => ({ opts: undefined as any }));

vi.hoisted(() => {
  process.env.SMTP_HOST = 'smtp.example.test';
  process.env.SMTP_PORT = '465';
  process.env.SMTP_USER = 'smtp-user';
  process.env.SMTP_PASS = 'smtp-pass';
  process.env.SMTP_FROM = 'info@wellmindly.test';
  delete process.env.RESEND_API_KEY;
});

vi.mock('nodemailer', async () => {
  const actual: any = await vi.importActual('nodemailer');
  const real = actual.default ?? actual;
  const createTransport = (opts: any) => {
    captured.opts = opts;
    return real.createTransport({ jsonTransport: true });
  };
  return { default: { ...real, createTransport }, createTransport };
});

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

describe('mailer SMTP transport (nodemailer)', () => {
  it('builds the transport from SMTP env and delivers a message', async () => {
    const { sendEmail } = await import('../utils/mailer');
    expect(captured.opts).toEqual({
      host: 'smtp.example.test',
      port: 465,
      secure: true,
      auth: { user: 'smtp-user', pass: 'smtp-pass' },
    });
    await expect(
      sendEmail({ to: 'student@example.test', subject: 'Hello', html: '<p>Hi</p>' }),
    ).resolves.toBe(true);
  });

  it('serialises from/to/bcc/subject/html through a json transport', async () => {
    const nodemailer: any = await import('nodemailer');
    const transport = (nodemailer.default ?? nodemailer).createTransport({ jsonTransport: true });
    const info = await transport.sendMail({
      from: 'WellMindly <info@wellmindly.test>',
      to: 'student@example.test',
      bcc: 'a@example.test,b@example.test',
      subject: 'Hello',
      html: '<p>Hi</p>',
    });
    const msg = JSON.parse(info.message);
    expect(msg.subject).toBe('Hello');
    expect(msg.html).toBe('<p>Hi</p>');
    expect(msg.from.address).toBe('info@wellmindly.test');
    expect(msg.to).toEqual([{ address: 'student@example.test', name: '' }]);
    expect(msg.bcc.map((a: any) => a.address)).toEqual(['a@example.test', 'b@example.test']);
  });
});
