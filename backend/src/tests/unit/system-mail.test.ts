import './setup-env';
// Pretend system SMTP is configured (fake values; nothing is ever sent — transport is stubbed).
process.env.SMTP_HOST = 'smtp.test.invalid';
process.env.SMTP_USER = 'sender@test.invalid';
process.env.SMTP_PASSWORD = 'unit-test-not-a-real-password';
process.env.FRONTEND_URL = 'https://localhost:5173';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import nodemailer from 'nodemailer';
import { SystemMailService } from '../../services/system-mail.service';

type Mail = { from: string; to: string; subject: string; text: string; html: string };
let sent: Mail[] = [];
let result: { accepted: string[]; rejected: string[]; messageId: string; response: string };
let verifyError: Error | null = null;
const logs: string[] = [];

(nodemailer as unknown as Record<string, unknown>).createTransport = () => ({
  sendMail: async (m: Mail) => {
    sent.push(m);
    return result;
  },
  verify: async () => {
    if (verifyError) throw verifyError;
    return true;
  },
});
for (const level of ['log', 'warn', 'error'] as const) {
  const orig = console[level];
  console[level] = (...a: unknown[]) => {
    logs.push(a.map(String).join(' '));
    void orig;
  };
}

beforeEach(() => {
  sent = [];
  logs.length = 0;
  verifyError = null;
  result = {
    accepted: ['user@example.com'],
    rejected: [],
    messageId: '<m1@test>',
    response: '250 2.0.0 OK',
  };
});

const TOKEN = 'a'.repeat(64);

test('system mail: reset email goes to the right recipient with a link to the frontend reset page', async () => {
  await SystemMailService.sendPasswordResetEmail('user@example.com', 'Nisha Singh', TOKEN);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'user@example.com');
  assert.match(sent[0].from, /sender@test\.invalid/);
  const link = `https://localhost:5173/reset-password?token=${TOKEN}`;
  assert.ok(sent[0].html.includes(link) && sent[0].text.includes(link));
});

test('system mail: a recipient REJECTED by the SMTP server is a failure, not "sent"', async () => {
  result = {
    accepted: [],
    rejected: ['user@example.com'],
    messageId: '<m2@test>',
    response: '550 5.1.1 user unknown',
  };
  await assert.rejects(
    SystemMailService.sendPasswordResetEmail('user@example.com', 'Nisha', TOKEN),
    /did not accept recipient/
  );
  assert.ok(!logs.some((l) => /ACCEPTED/.test(l)), 'never logged as accepted');
});

test('system mail: logs never contain the reset token, SMTP password or full recipient address', async () => {
  await SystemMailService.sendPasswordResetEmail('user@example.com', 'Nisha', TOKEN);
  const all = logs.join('\n');
  assert.ok(!all.includes(TOKEN));
  assert.ok(!all.includes('unit-test-not-a-real-password'));
  assert.ok(!all.includes('user@example.com'));
  assert.match(all, /ACCEPTED by SMTP server/);
});

test('system mail: connection check reports auth failure without exposing credentials', async () => {
  verifyError = Object.assign(
    new Error('Invalid login: 535-5.7.8 Username and Password not accepted'),
    {
      code: 'EAUTH',
      responseCode: 535,
    }
  );
  const r = await SystemMailService.verifyConnection();
  assert.equal(r.ok, false);
  assert.match(r.detail, /EAUTH 535/);
  assert.ok(!r.detail.includes('unit-test-not-a-real-password'));

  verifyError = null;
  const ok = await SystemMailService.verifyConnection();
  assert.equal(ok.ok, true);
  assert.ok(!ok.detail.includes('sender@test.invalid'), 'username masked');
});
