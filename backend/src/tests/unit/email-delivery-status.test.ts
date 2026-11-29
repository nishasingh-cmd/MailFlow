import './setup-env';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { prisma } from '../../config/db';
import { DeliveryWorker } from '../../modules/delivery/delivery.worker';
import { DeliveryService } from '../../modules/delivery/delivery.service';
import { SmtpService } from '../../modules/smtp/smtp.service';
import { TrackingService } from '../../modules/tracking/tracking.service';
import {
  assertSmtpAccepted,
  isPermanentSmtpError,
  SmtpRecipientRejectedError,
  SMTP_AUTH_FAILED_MESSAGE,
} from '../../modules/smtp/smtp-errors';

// ─── In-memory Prisma ─────────────────────────────────────────────────────────
type Row = Record<string, unknown>;
const db = { queue: [] as Row[], logs: [] as Row[], campaigns: [] as Row[] };
function stub(model: string, impl: unknown) {
  Object.defineProperty(prisma, model, { value: impl, configurable: true, writable: true });
}
const statusMatch = (row: Row, s: unknown) =>
  typeof s === 'string'
    ? row.status === s
    : (s as { in: string[] }).in.includes(row.status as string);
stub('campaign', {
  findMany: async () => db.campaigns,
  update: async ({ data }: { data: Row }) => Object.assign(db.campaigns[0], data),
});
stub('emailQueue', {
  findMany: async () => db.queue.filter((j) => j.status === 'PENDING'),
  updateMany: async ({ where, data }: { where: Row; data: Row }) => {
    const j = db.queue.find((q) => q.id === where.id && q.status === where.status);
    if (j) Object.assign(j, data);
    return { count: j ? 1 : 0 };
  },
  update: async ({ where, data }: { where: Row; data: Row }) =>
    Object.assign(db.queue.find((q) => q.id === where.id) as Row, data),
  count: async ({ where }: { where: Row }) =>
    db.queue.filter((j) => statusMatch(j, where.status)).length,
});
stub('whatsappQueue', { count: async () => 0 });
stub('emailLog', {
  create: async ({ data }: { data: Row }) => {
    const r = { id: `log${db.logs.length + 1}`, ...data };
    db.logs.push(r);
    return r;
  },
  update: async ({ where, data }: { where: Row; data: Row }) =>
    Object.assign(db.logs.find((l) => l.id === where.id) as Row, data),
  delete: async ({ where }: { where: Row }) => {
    db.logs = db.logs.filter((l) => l.id !== where.id);
    return {};
  },
  count: async ({ where }: { where: Row }) =>
    db.logs.filter((l) => statusMatch(l, where.status)).length,
});
stub('lead', {
  findFirst: async () => ({ id: 'L1', email: 'lead@example.com', status: 'NEW' }),
  updateMany: async () => ({ count: 1 }),
});
stub('emailDraft', { updateMany: async () => ({ count: 0 }) });
stub('smtpConfig', { findUnique: async () => ({ provider: 'GMAIL' }) });

// ─── Scripted SMTP server ─────────────────────────────────────────────────────
type Reply = Row | Error;
let replies: Reply[] = [];
let sendCalls = 0;
(SmtpService as unknown as Record<string, unknown>).getTransporterForUser = async () => ({
  transporter: {
    sendMail: async () => {
      sendCalls++;
      const r = replies.shift() ?? ACCEPTED;
      if (r instanceof Error) throw r;
      return r;
    },
  },
  fromName: 'Sender',
  fromEmail: 'sender@example.com',
  provider: 'GMAIL',
});
const tr = TrackingService as unknown as Record<string, unknown>;
tr.wrapLinksInHtml = async (h: string) => h;
tr.getTrackingPixelHtml = async () => '';
tr.getUnsubscribeInfo = async () => ({ url: 'u', html: '', text: '', headers: {} });

const ACCEPTED = {
  messageId: '<m1@example.com>',
  accepted: ['lead@example.com'],
  rejected: [],
  response: '250 2.0.0 OK 1700000000 gsmtp',
};
const REJECTED = {
  messageId: '<m2@example.com>',
  accepted: [],
  rejected: ['lead@example.com'],
  response: '550 5.1.1 <lead@example.com> user unknown',
};
const AUTH_535 = Object.assign(
  new Error('Invalid login: 535-5.7.8 Username and Password not accepted'),
  { code: 'EAUTH', responseCode: 535 }
);
const TIMEOUT = Object.assign(new Error('Connection timeout'), { code: 'ETIMEDOUT' });
const TEMP_421 = Object.assign(new Error('421 4.7.0 Try again later'), {
  code: 'EENVELOPE',
  responseCode: 421,
});

function seedJob(overrides: Row = {}) {
  db.campaigns = [{ id: 'c1', userId: 'u1', sendingSpeed: 'NORMAL', status: 'SENDING' }];
  db.queue = [
    {
      id: 'q1',
      userId: 'u1',
      campaignId: 'c1',
      leadId: 'L1',
      recipientEmail: 'lead@example.com',
      subject: 'Hello',
      htmlBody: 'Body',
      status: 'PENDING',
      attempts: 0,
      maxRetries: 3,
      scheduledAt: new Date(0),
      ...overrides,
    },
  ];
}
const run = () => DeliveryWorker.processQueueBatch();
const job = () => db.queue[0];

beforeEach(() => {
  db.queue = [];
  db.logs = [];
  db.campaigns = [];
  replies = [];
  sendCalls = 0;
});

// ─── Pure rules ───────────────────────────────────────────────────────────────
test('acceptance: all recipients accepted passes; rejected or partly rejected throws', () => {
  assert.doesNotThrow(() => assertSmtpAccepted(ACCEPTED));
  assert.throws(() => assertSmtpAccepted(REJECTED), SmtpRecipientRejectedError);
  assert.throws(
    () =>
      assertSmtpAccepted({
        accepted: ['a@example.com'],
        rejected: ['b@example.com'],
        response: '250',
      }),
    SmtpRecipientRejectedError,
    'partial rejection is a failure'
  );
  assert.throws(
    () => assertSmtpAccepted({ accepted: [], rejected: [] }),
    SmtpRecipientRejectedError
  );
});

test('acceptance: rejection message carries reply codes only, never the address', () => {
  const e = new SmtpRecipientRejectedError(REJECTED.response);
  assert.match(e.message, /550 5\.1\.1/);
  assert.doesNotMatch(e.message, /lead@example\.com/);
});

test('retry policy: auth / rejected / 5xx are permanent; 4xx and timeouts are retried', () => {
  assert.equal(isPermanentSmtpError(AUTH_535), true);
  assert.equal(isPermanentSmtpError(new SmtpRecipientRejectedError('550 5.1.1')), true);
  assert.equal(isPermanentSmtpError(Object.assign(new Error('x'), { responseCode: 552 })), true);
  assert.equal(isPermanentSmtpError(TEMP_421), false);
  assert.equal(isPermanentSmtpError(TIMEOUT), false);
});

// ─── Campaign worker ──────────────────────────────────────────────────────────
test('campaign: SMTP acceptance → queue SENT + one log "SENT" with messageId (never "DELIVERED")', async () => {
  seedJob();
  await run();
  assert.equal(job().status, 'SENT');
  assert.equal(job().messageId, ACCEPTED.messageId);
  assert.equal(db.logs.length, 1);
  assert.equal(db.logs[0].status, 'SENT');
  assert.ok(!db.logs.some((l) => l.status === 'DELIVERED'));
});

test('campaign: rejected recipient → FAILED at once, no retry, no SENT log', async () => {
  seedJob();
  replies = [REJECTED];
  await run();
  assert.equal(job().status, 'FAILED');
  assert.equal(job().attempts, 1);
  assert.equal(sendCalls, 1);
  assert.deepEqual(
    db.logs.map((l) => l.status),
    ['FAILED']
  );
  assert.match(String(job().errorMessage), /rejected by the mail server/);
});

test('campaign: SMTP 535 → FAILED at once with the friendly message (no repeated bad logins)', async () => {
  seedJob();
  replies = [AUTH_535];
  await run();
  assert.equal(job().status, 'FAILED');
  assert.equal(sendCalls, 1);
  assert.equal(job().errorMessage, SMTP_AUTH_FAILED_MESSAGE);
  assert.deepEqual(
    db.logs.map((l) => l.status),
    ['FAILED']
  );
});

test('campaign: temporary failure → rescheduled PENDING, then accepted on retry', async () => {
  seedJob();
  replies = [TIMEOUT];
  await run();
  assert.equal(job().status, 'PENDING');
  assert.equal(job().attempts, 1);
  assert.ok((job().scheduledAt as Date).getTime() > Date.now(), 'backoff scheduled');
  assert.equal(db.logs.length, 0, 'no log row for a failed attempt');

  job().scheduledAt = new Date(0); // fast-forward the backoff
  await run();
  assert.equal(job().status, 'SENT');
  assert.equal(job().attempts, 2);
  assert.deepEqual(
    db.logs.map((l) => l.status),
    ['SENT']
  );
});

test('campaign: temporary failures exhaust maxRetries → FAILED', async () => {
  seedJob({ attempts: 2 });
  replies = [TEMP_421];
  await run();
  assert.equal(job().status, 'FAILED');
  assert.equal(job().attempts, 3);
});

// ─── One-to-one ───────────────────────────────────────────────────────────────
test('one-to-one: acceptance → log SENT; response says accepted, not delivered', async () => {
  const r = await DeliveryService.sendSingleEmail('u1', {
    leadId: 'L1',
    subject: 'Hi',
    body: 'Hello',
  });
  assert.equal(db.logs[0].status, 'SENT');
  assert.equal(db.logs[0].messageId, ACCEPTED.messageId);
  assert.match(r.message, /accepted by your mail server/);
  assert.doesNotMatch(r.message, /delivered/i);
});

test('one-to-one: rejected recipient → error to the user and log FAILED', async () => {
  replies = [REJECTED];
  await assert.rejects(
    DeliveryService.sendSingleEmail('u1', { leadId: 'L1', subject: 'Hi', body: 'Hello' }),
    /rejected by the mail server/
  );
  assert.equal(db.logs[0].status, 'FAILED');
});

// ─── Stats ────────────────────────────────────────────────────────────────────
test('stats: delivered is unknown (null), never assumed from "sent"', async () => {
  db.logs = [{ status: 'SENT' }, { status: 'OPENED' }, { status: 'FAILED' }];
  const s = await DeliveryService.getStats('u1');
  assert.equal(s.totalSent, 2);
  assert.equal(s.accepted, 2);
  assert.equal(s.delivered, null);
  assert.equal(s.deliveryRate, null);
  assert.equal(s.deliveryTracking, 'UNAVAILABLE');
});
