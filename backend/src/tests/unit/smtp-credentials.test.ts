import './setup-env';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import nodemailer from 'nodemailer';
import { prisma } from '../../config/db';
import { decryptText, isEncryptedValue } from '../../utils/crypto';
import {
  normalizeSmtpPassword,
  isSmtpAuthError,
  toUserFacingSmtpError,
  SMTP_AUTH_FAILED_MESSAGE,
} from '../../modules/smtp/smtp-errors';
import { SmtpService } from '../../modules/smtp/smtp.service';
import { DeliveryService } from '../../modules/delivery/delivery.service';
import { TrackingService } from '../../modules/tracking/tracking.service';

// Fake credentials only — nothing here is a real secret.
const SPACED = 'abcd efgh ijkl mnop';
const PLAIN = 'abcdefghijklmnop';
const GMAIL_535 = Object.assign(
  new Error(
    'Invalid login: 535-5.7.8 Username and Password not accepted. For more information, go to\n535 5.7.8 https://support.google.com/mail/?p=BadCredentials'
  ),
  { code: 'EAUTH', responseCode: 535 }
);

// ─── Stubs ────────────────────────────────────────────────────────────────────
type Row = Record<string, unknown>;
let stored: Row | null = null;
let lastLog: Row | null = null;
let verifiedWith: string[] = [];
let verifyError: Error | null = null;
let sendError: Error | null = null;

function stub(model: string, impl: unknown) {
  Object.defineProperty(prisma, model, { value: impl, configurable: true, writable: true });
}
stub('smtpConfig', {
  findUnique: async () => stored,
  upsert: async ({ create }: { create: Row }) => (stored = { id: 'cfg1', ...create }),
});
stub('lead', {
  findFirst: async () => ({ id: 'L1', email: 'lead@example.com', status: 'NEW' }),
  updateMany: async () => ({ count: 1 }),
});
stub('emailLog', {
  create: async ({ data }: { data: Row }) => (lastLog = { id: 'log1', ...data }),
  update: async ({ data }: { data: Row }) => Object.assign(lastLog as Row, data),
});
stub('emailDraft', { updateMany: async () => ({ count: 0 }) });

(nodemailer as unknown as Record<string, unknown>).createTransport = (opts: {
  auth: { pass: string };
}) => ({
  verify: async () => {
    verifiedWith.push(opts.auth.pass);
    if (verifyError) throw verifyError;
    return true;
  },
  sendMail: async () => {
    if (sendError) throw sendError;
    return { messageId: '<m@test>', accepted: ['lead@example.com'], rejected: [] };
  },
});
const t = TrackingService as unknown as Record<string, unknown>;
t.wrapLinksInHtml = async (h: string) => h;
t.getTrackingPixelHtml = async () => '';
t.getUnsubscribeInfo = async () => ({ url: 'u', html: '', text: '', headers: {} });

beforeEach(() => {
  stored = null;
  lastLog = null;
  verifiedWith = [];
  verifyError = null;
  sendError = null;
});

const gmailInput = (password?: string) => ({
  provider: 'GMAIL',
  host: 'smtp.gmail.com',
  port: 587,
  username: 'sender@example.com',
  password,
  encryption: 'TLS',
  fromName: 'Sender',
  fromEmail: 'sender@example.com',
});

// ─── 1. Gmail App Password spaces ─────────────────────────────────────────────
test('normalize: Gmail App Password spaces removed; other providers untouched', () => {
  assert.equal(normalizeSmtpPassword('smtp.gmail.com', SPACED), PLAIN);
  assert.equal(normalizeSmtpPassword(' SMTP.Gmail.com ', 'abcd\tefgh ijkl mnop'), PLAIN);
  assert.equal(normalizeSmtpPassword('smtp.googlemail.com', SPACED), PLAIN);
  assert.equal(normalizeSmtpPassword('smtp.office365.com', 'pass with spaces'), 'pass with spaces');
});

test('save: spaced Gmail App Password is verified and stored without spaces, still encrypted', async () => {
  await SmtpService.saveConfig('u1', gmailInput(SPACED) as never);
  assert.deepEqual(verifiedWith, [PLAIN], 'Gmail was checked with the 16-char password');
  const pw = stored?.password as string;
  assert.ok(isEncryptedValue(pw), 'stored encrypted (iv:tag:data)');
  assert.ok(!pw.includes(PLAIN) && !pw.includes('abcd'), 'never stored in plain text');
  assert.equal(decryptText(pw), PLAIN);
});

test('save: re-saving with the masked placeholder keeps the existing stored password unchanged', async () => {
  await SmtpService.saveConfig('u1', gmailInput(SPACED) as never);
  const before = stored?.password;
  await SmtpService.saveConfig('u1', gmailInput('••••••••') as never);
  assert.equal(stored?.password, before);
});

test('test connection: spaced Gmail App Password is normalized before verification', async () => {
  await SmtpService.testConnection('u1', gmailInput(SPACED) as never);
  assert.deepEqual(verifiedWith, [PLAIN]);
});

// ─── 2. Friendly 535 messages ─────────────────────────────────────────────────
test('auth errors: 535 / EAUTH map to the friendly message; others keep their first line', () => {
  assert.equal(isSmtpAuthError(GMAIL_535), true);
  assert.equal(isSmtpAuthError({ message: '535 5.7.3 Authentication unsuccessful' }), true);
  assert.equal(isSmtpAuthError(new Error('connect ETIMEDOUT')), false);
  assert.equal(toUserFacingSmtpError(GMAIL_535), SMTP_AUTH_FAILED_MESSAGE);
  assert.equal(toUserFacingSmtpError(new Error('connect ETIMEDOUT\nmore')), 'connect ETIMEDOUT');
  assert.equal(toUserFacingSmtpError(null), 'Email delivery failed');
});

test('save/test: rejected credentials give the friendly message and nothing is saved', async () => {
  verifyError = GMAIL_535;
  await assert.rejects(SmtpService.saveConfig('u1', gmailInput(SPACED) as never), (e: Error) => {
    assert.equal(e.message, SMTP_AUTH_FAILED_MESSAGE);
    return true;
  });
  assert.equal(stored, null);
  await assert.rejects(
    SmtpService.testConnection('u1', gmailInput(SPACED) as never),
    /update your SMTP credentials/
  );
});

test('one-to-one send: Gmail 535 is shown and logged as the friendly message, not the raw text', async () => {
  await SmtpService.saveConfig('u1', gmailInput(PLAIN) as never);
  sendError = GMAIL_535;
  await assert.rejects(
    DeliveryService.sendSingleEmail('u1', { leadId: 'L1', subject: 'Hi', body: 'Hello' }),
    (e: Error) => {
      assert.equal(e.message, `Failed to send email: ${SMTP_AUTH_FAILED_MESSAGE}`);
      assert.doesNotMatch(e.message, /5\.7\.8|BadCredentials/);
      return true;
    }
  );
  assert.equal(lastLog?.status, 'FAILED');
  assert.equal(lastLog?.errorReason, SMTP_AUTH_FAILED_MESSAGE);
});
