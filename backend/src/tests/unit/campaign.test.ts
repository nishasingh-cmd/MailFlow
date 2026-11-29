import './setup-env';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { prisma } from '../../config/db';
import {
  findCampaignDraft,
  isSyntheticEmail,
  toEmailHtml,
  htmlToText,
  leadsToEnqueueForCampaign,
} from '../../modules/delivery/campaign-content';
import { WhatsappService } from '../../modules/whatsapp/whatsapp.service';
import { DeliveryWorker } from '../../modules/delivery/delivery.worker';
import { SmtpService } from '../../modules/smtp/smtp.service';
import { TrackingService } from '../../modules/tracking/tracking.service';

// ─── Pure content rules ───────────────────────────────────────────────────────
test('campaign content: no draft → null (never a generic fallback email)', () => {
  assert.equal(findCampaignDraft('Cold Outreach', []), null);
  assert.equal(findCampaignDraft('Cold Outreach', undefined), null);
  assert.equal(
    findCampaignDraft('Follow Up', [{ template: 'Cold Outreach', subject: 's', body: 'b' }]),
    null
  );
  assert.equal(
    findCampaignDraft('Cold Outreach', [{ template: 'Cold Outreach', subject: '', body: 'b' }]),
    null
  );
  assert.deepEqual(
    findCampaignDraft('cold_outreach', [
      { template: 'Cold Outreach', subject: 'Hi', body: 'Body' },
    ]),
    { subject: 'Hi', body: 'Body' }
  );
});

test('campaign content: synthetic placeholder emails are detected', () => {
  assert.equal(isSyntheticEmail('noemail-abc-1@internal.mailflow'), true);
  assert.equal(isSyntheticEmail(''), true);
  assert.equal(isSyntheticEmail('jane@acme.com'), false);
});

test('campaign content: plain-text drafts keep line breaks and are escaped; HTML passes through', () => {
  assert.equal(toEmailHtml('Hi Jane,\n\n1 < 2 & c'), 'Hi Jane,<br>\n<br>\n1 &lt; 2 &amp; c');
  assert.equal(toEmailHtml('<p>Hello</p>'), '<p>Hello</p>');
  assert.equal(htmlToText('Hi Jane,<br>\n<br>\n1 &lt; 2 &amp; c'), 'Hi Jane,\n\n1 < 2 & c');
});

test('campaign resume: leads already sent/failed/queued are not re-queued; cancelled are', () => {
  const leads = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }, { id: 'e' }];
  const existing = [
    { leadId: 'a', status: 'SENT' },
    { leadId: 'b', status: 'FAILED' },
    { leadId: 'c', status: 'PENDING' },
    { leadId: 'd', status: 'CANCELLED' },
  ];
  assert.deepEqual(
    leadsToEnqueueForCampaign(leads, existing).map((l) => l.id),
    ['d', 'e']
  );
});

// ─── In-memory Prisma stub ────────────────────────────────────────────────────
type Row = Record<string, unknown>;
const db = {
  waConfig: null as Row | null,
  campaignLeads: [] as Row[],
  waQueue: [] as Row[],
  emailQueue: [] as Row[],
  emailLogs: [] as Row[],
  campaigns: [] as Row[],
};
function stub(model: string, impl: unknown) {
  Object.defineProperty(prisma, model, { value: impl, configurable: true, writable: true });
}
stub('whatsappConfig', { findUnique: async () => db.waConfig });
stub('campaign', {
  findFirst: async ({ include }: { include?: unknown }) =>
    include
      ? { id: 'camp1', campaignLeads: db.campaignLeads.map((lead) => ({ lead })) }
      : {
          id: 'camp1',
          whatsappTemplateName: 'cold_outreach',
          whatsappVariableMapping: null,
          templateId: null,
        },
  findMany: async () => db.campaigns,
  update: async () => ({}),
});
stub('user', { findUnique: async () => ({ id: 'u1', businessProfile: null }) });
stub('lead', { updateMany: async () => ({ count: 1 }) });
stub('whatsappQueue', {
  findMany: async ({ where }: { where: Row }) =>
    db.waQueue.filter((j) => j.campaignId === where.campaignId),
  findFirst: async () => null,
  create: async ({ data }: { data: Row }) => {
    const row = { id: `wq${db.waQueue.length + 1}`, ...data };
    db.waQueue.push(row);
    return row;
  },
  count: async () => 0,
});
stub('$transaction', async (ops: Promise<unknown>[]) => Promise.all(ops));
stub('emailQueue', {
  findMany: async () => db.emailQueue.filter((j) => j.status === 'PENDING'),
  updateMany: async ({ where, data }: { where: Row; data: Row }) => {
    const job = db.emailQueue.find((j) => j.id === where.id && j.status === where.status);
    if (job) Object.assign(job, data);
    return { count: job ? 1 : 0 };
  },
  update: async ({ where, data }: { where: Row; data: Row }) => {
    Object.assign(db.emailQueue.find((j) => j.id === where.id) as Row, data);
    return {};
  },
  count: async ({ where }: { where: { status: unknown } }) =>
    db.emailQueue.filter((j) =>
      typeof where.status === 'string'
        ? j.status === where.status
        : (where.status as { in: string[] }).in.includes(j.status as string)
    ).length,
});
stub('emailLog', {
  create: async ({ data }: { data: Row }) => {
    const row = { id: `log${db.emailLogs.length + 1}`, ...data };
    db.emailLogs.push(row);
    return row;
  },
  update: async ({ where, data }: { where: Row; data: Row }) => {
    Object.assign(db.emailLogs.find((l) => l.id === where.id) as Row, data);
    return {};
  },
  delete: async ({ where }: { where: Row }) => {
    db.emailLogs = db.emailLogs.filter((l) => l.id !== where.id);
    return {};
  },
});

beforeEach(() => {
  db.waConfig = {
    provider: 'META_CLOUD',
    status: 'CONNECTED',
    phoneNumberId: 'PN',
    accessToken: 'tok',
  };
  db.campaignLeads = [
    {
      id: 'L1',
      name: 'Asha',
      email: 'a@x.com',
      company: 'Acme',
      phone: '919800000001',
      lastInboundMessageAt: null,
    },
    {
      id: 'L2',
      name: 'Ben',
      email: 'b@x.com',
      company: 'Beta',
      phone: '919800000002',
      lastInboundMessageAt: new Date(),
    },
  ];
  db.waQueue = [];
  db.emailQueue = [];
  db.emailLogs = [];
  db.campaigns = [];
});

// ─── WhatsApp enqueue ─────────────────────────────────────────────────────────
test('whatsapp enqueue: unconnected account is refused (no mock success)', async () => {
  db.waConfig = null;
  await assert.rejects(
    WhatsappService.enqueueMessages('u1', { campaignId: 'camp1', campaignResume: true }),
    /not connected/i
  );
  assert.equal(db.waQueue.length, 0);
});

test('whatsapp enqueue: campaign sends are always templates (even inside 24h window)', async () => {
  const res = await WhatsappService.enqueueMessages('u1', {
    campaignId: 'camp1',
    templateParams: ['x'],
    campaignResume: true,
  });
  assert.equal(res.count, 2);
  assert.ok(db.waQueue.every((j) => j.sendType === 'TEMPLATE' && j.useTemplate === true));
});

test('whatsapp enqueue: resume after sends does not message the same leads again', async () => {
  await WhatsappService.enqueueMessages('u1', {
    campaignId: 'camp1',
    templateParams: ['x'],
    campaignResume: true,
  });
  db.waQueue.forEach((j) => (j.status = 'SENT'));
  const second = await WhatsappService.enqueueMessages('u1', {
    campaignId: 'camp1',
    templateParams: ['x'],
    campaignResume: true,
  });
  assert.equal(second.count, 0);
  assert.equal(db.waQueue.length, 2);
});

// ─── Email delivery worker ────────────────────────────────────────────────────
function setupWorker(sendMail: () => Promise<Record<string, unknown>>) {
  db.campaigns = [{ id: 'camp1', userId: 'u1', sendingSpeed: 'NORMAL', status: 'SENDING' }];
  db.emailQueue = [
    {
      id: 'q1',
      userId: 'u1',
      campaignId: 'camp1',
      leadId: 'L1',
      recipientEmail: 'a@x.com',
      subject: 'S',
      htmlBody: 'Hello',
      status: 'PENDING',
      attempts: 0,
      maxRetries: 3,
      scheduledAt: new Date(0),
    },
  ];
  (SmtpService as unknown as Record<string, unknown>).getTransporterForUser = async () => ({
    transporter: { sendMail },
    fromName: 'Me',
    fromEmail: 'me@x.com',
    provider: 'CUSTOM',
  });
  const t = TrackingService as unknown as Record<string, unknown>;
  t.wrapLinksInHtml = async (h: string) => h;
  t.getTrackingPixelHtml = async () => '';
  t.getUnsubscribeInfo = async () => ({ url: 'u', html: '', text: '', headers: {} });
}

test('email worker: failed send leaves no phantom SENT log and schedules a retry', async () => {
  setupWorker(async () => {
    throw new Error('SMTP 421 try later');
  });
  await DeliveryWorker.processQueueBatch();
  assert.equal(db.emailLogs.length, 0, 'no log rows for a failed attempt');
  assert.equal(db.emailQueue[0].status, 'PENDING');
  assert.equal(db.emailQueue[0].attempts, 1);
});

test('email worker: successful send records exactly one SENT log', async () => {
  setupWorker(async () => ({
    messageId: '<m1@x>',
    accepted: ['a@x.com'],
    rejected: [],
    response: '250 2.0.0 OK',
  }));
  await DeliveryWorker.processQueueBatch();
  assert.equal(db.emailLogs.length, 1);
  assert.equal(db.emailLogs[0].status, 'SENT');
  assert.equal(db.emailLogs[0].messageId, '<m1@x>');
  assert.equal(db.emailQueue[0].status, 'SENT');
});
