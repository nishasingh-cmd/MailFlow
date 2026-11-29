import './setup-env';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { prisma } from '../../config/db';
import { validatePublicHttpsBaseUrl } from '../../utils/public-url';
import { TrackingService } from '../../modules/tracking/tracking.service';
import { DeliveryWorker } from '../../modules/delivery/delivery.worker';
import { DeliveryService } from '../../modules/delivery/delivery.service';
import { SmtpService } from '../../modules/smtp/smtp.service';

const FROM = 'sender@example.com';
const BODY =
  '<p>Hi Asha, see <a href="https://acme.example/pricing?a=1&amp;b=2">our pricing</a> or https://docs.acme.example/start</p>';

// Anything a recipient could never reach, or that looks like a phishing link.
const assertNoInternalUrls = (s: string) => {
  assert.doesNotMatch(s, /localhost|127\.0\.0\.1|192\.168\.|10\.\d+\.\d+\.\d+|\[::1\]/i);
  assert.doesNotMatch(s, /http:\/\/[^\s"'<>]*\/api\/tracking/i);
};

beforeEach(() => {
  delete process.env.PUBLIC_BACKEND_URL;
});

// ─── Validator ────────────────────────────────────────────────────────────────
test('public URL: missing / http / localhost / private / internal hosts are rejected', () => {
  for (const bad of [
    undefined,
    '',
    'not a url',
    'http://api.example.com',
    'https://localhost:3001',
    'https://app.localhost',
    'https://127.0.0.1',
    'https://10.0.0.5',
    'https://192.168.0.110:3001',
    'https://172.16.4.2',
    'https://[::1]',
    'https://mailflow.local',
    'https://backend.internal',
    'https://myserver',
    'https://user:pass@api.example.com',
  ]) {
    assert.equal(validatePublicHttpsBaseUrl(bad).ok, false, String(bad));
  }
});

test('public URL: public https hosts are accepted and normalized', () => {
  const r = validatePublicHttpsBaseUrl('https://abc-def.trycloudflare.com/');
  assert.deepEqual(r, { ok: true, url: 'https://abc-def.trycloudflare.com' });
  assert.deepEqual(validatePublicHttpsBaseUrl('https://api.example.com/mailflow/'), {
    ok: true,
    url: 'https://api.example.com/mailflow',
  });
});

// ─── Tracking DISABLED (missing / invalid URL) ────────────────────────────────
for (const value of [
  undefined,
  'http://localhost:3001',
  'https://192.168.0.110:3001',
  'http://api.example.com',
]) {
  test(`tracking off (${value ?? 'unset'}): links preserved exactly, no pixel, mailto unsubscribe`, async () => {
    if (value) process.env.PUBLIC_BACKEND_URL = value;
    const email = await TrackingService.decorateOutgoingEmail({
      html: BODY,
      text: 'plain body',
      logId: 'log1',
      leadId: 'lead1',
      fromEmail: FROM,
    });
    assert.equal(email.trackingEnabled, false);
    assert.ok(
      email.html.startsWith(BODY),
      'original HTML untouched (no rewriting, no auto-linking)'
    );
    assert.doesNotMatch(email.html, /<img/i, 'no tracking pixel');
    assert.match(email.html, /reply with "unsubscribe"/);
    assert.match(email.text, /reply with "unsubscribe"/);
    assert.deepEqual(email.headers, { 'List-Unsubscribe': `<mailto:${FROM}?subject=unsubscribe>` });
    assertNoInternalUrls(email.html + email.text + JSON.stringify(email.headers));
  });
}

// ─── Tracking ENABLED (valid public HTTPS URL) ─────────────────────────────────
test('tracking on (https public URL): tracked HTTPS links, pixel and one-click unsubscribe', async () => {
  process.env.PUBLIC_BACKEND_URL = 'https://mail.example.com/';
  const email = await TrackingService.decorateOutgoingEmail({
    html: BODY,
    text: 'plain body',
    logId: 'log1',
    leadId: 'lead1',
    fromEmail: FROM,
  });
  assert.equal(email.trackingEnabled, true);
  const clicks = [
    ...email.html.matchAll(
      /href="(https:\/\/mail\.example\.com\/api\/tracking\/click\/log1\?url=[^"]+&sig=[0-9a-f]{64})"/g
    ),
  ];
  assert.equal(clicks.length, 2, 'both links (incl. the bare URL) tracked via HTTPS');
  assert.match(
    email.html,
    /<img src="https:\/\/mail\.example\.com\/api\/tracking\/open\/log1\.png"/
  );
  assert.match(
    email.headers['List-Unsubscribe'],
    /^<https:\/\/mail\.example\.com\/api\/tracking\/unsubscribe\/lead1\?sig=[0-9a-f]{64}>$/
  );
  assert.equal(email.headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
  assertNoInternalUrls(email.html + email.text + JSON.stringify(email.headers));
});

test('tracking status: reported for the startup warning / UI notice', () => {
  assert.deepEqual(TrackingService.getEmailTrackingStatus(), {
    enabled: false,
    reason: 'PUBLIC_BACKEND_URL is not set',
  });
  process.env.PUBLIC_BACKEND_URL = 'https://mail.example.com';
  assert.deepEqual(TrackingService.getEmailTrackingStatus(), { enabled: true, reason: null });
});

// ─── Both real send paths (what actually reaches the SMTP transport) ──────────
type Row = Record<string, unknown>;
const sent: Row[] = [];
function stub(model: string, impl: unknown) {
  Object.defineProperty(prisma, model, { value: impl, configurable: true, writable: true });
}
let queue: Row[] = [];
stub('campaign', {
  findMany: async () => [{ id: 'c1', userId: 'u1', sendingSpeed: 'NORMAL', status: 'SENDING' }],
  update: async () => ({}),
});
stub('emailQueue', {
  findMany: async () => queue.filter((j) => j.status === 'PENDING'),
  updateMany: async ({ where, data }: { where: Row; data: Row }) => {
    const j = queue.find((q) => q.id === where.id && q.status === where.status);
    if (j) Object.assign(j, data);
    return { count: j ? 1 : 0 };
  },
  update: async ({ where, data }: { where: Row; data: Row }) =>
    Object.assign(queue.find((q) => q.id === where.id) as Row, data),
  count: async () => 0,
});
stub('whatsappQueue', { count: async () => 0 });
stub('emailLog', {
  create: async ({ data }: { data: Row }) => ({ id: 'log1', ...data }),
  update: async () => ({}),
  delete: async () => ({}),
});
stub('lead', {
  findFirst: async () => ({ id: 'lead1', email: 'lead@example.com', status: 'NEW' }),
  updateMany: async () => ({ count: 1 }),
});
stub('emailDraft', { updateMany: async () => ({ count: 0 }) });
(SmtpService as unknown as Record<string, unknown>).getTransporterForUser = async () => ({
  transporter: {
    sendMail: async (m: Row) => {
      sent.push(m);
      return {
        messageId: '<m@example.com>',
        accepted: ['lead@example.com'],
        rejected: [],
        response: '250 2.0.0 OK',
      };
    },
  },
  fromName: 'Sender',
  fromEmail: FROM,
  provider: 'GMAIL',
});
const seed = () => {
  sent.length = 0;
  queue = [
    {
      id: 'q1',
      userId: 'u1',
      campaignId: 'c1',
      leadId: 'lead1',
      recipientEmail: 'lead@example.com',
      subject: 'S',
      htmlBody: BODY,
      status: 'PENDING',
      attempts: 0,
      maxRetries: 3,
      scheduledAt: new Date(0),
    },
  ];
};
const outgoing = () => JSON.stringify(sent[sent.length - 1]);

test('campaign worker, tracking off: the message sent contains no internal URL and the original links', async () => {
  seed();
  await DeliveryWorker.processQueueBatch();
  assert.equal(sent.length, 1);
  assertNoInternalUrls(outgoing());
  assert.ok(String(sent[0].html).includes(BODY));
  assert.match(outgoing(), /mailto:sender@example\.com\?subject=unsubscribe/);
});

test('campaign worker, tracking on: links go through the public HTTPS tracker', async () => {
  process.env.PUBLIC_BACKEND_URL = 'https://mail.example.com';
  seed();
  await DeliveryWorker.processQueueBatch();
  assertNoInternalUrls(outgoing());
  assert.match(String(sent[0].html), /https:\/\/mail\.example\.com\/api\/tracking\/click\//);
});

test('one-to-one, tracking off: no internal URL, no pixel, mailto unsubscribe', async () => {
  sent.length = 0;
  await DeliveryService.sendSingleEmail('u1', {
    leadId: 'lead1',
    subject: 'Hi',
    body: 'Hello Asha\nSee https://acme.example/pricing',
  });
  assertNoInternalUrls(outgoing());
  assert.doesNotMatch(String(sent[0].html), /<img/i);
  assert.match(
    String(sent[0].html),
    /See https:\/\/acme\.example\/pricing/,
    'bare link left as written'
  );
  assert.deepEqual(sent[0].headers, { 'List-Unsubscribe': `<mailto:${FROM}?subject=unsubscribe>` });
});

test('one-to-one, tracking on: HTTPS tracking + one-click unsubscribe', async () => {
  process.env.PUBLIC_BACKEND_URL = 'https://mail.example.com';
  sent.length = 0;
  await DeliveryService.sendSingleEmail('u1', {
    leadId: 'lead1',
    subject: 'Hi',
    body: 'See https://acme.example/pricing',
  });
  assertNoInternalUrls(outgoing());
  assert.match(
    String(sent[0].html),
    /<img src="https:\/\/mail\.example\.com\/api\/tracking\/open\//
  );
  assert.equal((sent[0].headers as Row)['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
});
