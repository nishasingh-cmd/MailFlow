import './setup-env';
process.env.WHATSAPP_APP_ID = 'app123';
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { prisma } from '../../config/db';
import { WhatsappOnboardingService } from '../../modules/whatsapp/whatsapp-onboarding.service';
import { WhatsappWorker } from '../../modules/whatsapp/whatsapp.worker';
import {
  WhatsappProviderFactory,
  WhatsappSendError,
  isRetriableMetaError,
} from '../../modules/whatsapp/whatsapp-provider';

type Row = Record<string, unknown>;
const db = { configs: [] as Row[], queue: [] as Row[], logs: [] as Row[] };
function stub(model: string, impl: unknown) {
  Object.defineProperty(prisma, model, { value: impl, configurable: true, writable: true });
}
stub('whatsappConfig', {
  findFirst: async ({ where }: { where: Row }) =>
    db.configs.find(
      (c) =>
        c.phoneNumberId === where.phoneNumberId &&
        c.userId !== (where.userId as Row).not &&
        c.status !== 'DISCONNECTED'
    ) ?? null,
  upsert: async ({ create }: { create: Row }) => {
    db.configs.push(create);
    return create;
  },
  updateMany: async () => ({ count: 1 }),
});
stub('whatsappQueue', {
  findMany: async () => db.queue.filter((j) => j.status === 'PENDING'),
  updateMany: async ({ where, data }: { where: Row; data: Row }) => {
    const j = db.queue.find((q) => q.id === where.id && q.status === where.status);
    if (j) Object.assign(j, data);
    return { count: j ? 1 : 0 };
  },
  update: async ({ where, data }: { where: Row; data: Row }) => {
    Object.assign(db.queue.find((q) => q.id === where.id) as Row, data);
    return {};
  },
  count: async () => 0,
});
stub('whatsappLog', {
  findFirst: async () => null,
  create: async ({ data }: { data: Row }) => {
    const r = { id: `l${db.logs.length + 1}`, ...data };
    db.logs.push(r);
    return r;
  },
  update: async () => ({}),
});
stub('lead', { updateMany: async () => ({ count: 1 }) });
stub('emailQueue', { count: async () => 0 });
stub('campaign', { update: async () => ({}) });

// ─── fetch stub recording Graph API calls ─────────────────────────────────────
const realFetch = global.fetch;
let calls: Array<{ url: string; method: string; body?: string }> = [];
let graph: Record<string, unknown> = {};
beforeEach(() => {
  db.configs = [];
  db.queue = [];
  db.logs = [];
  calls = [];
  graph = {
    debug_token: {
      data: {
        is_valid: true,
        type: 'SYSTEM_USER',
        expires_at: 0,
        granular_scopes: [{ scope: 'whatsapp_business_management', target_ids: ['WABA_T'] }],
      },
    },
    phone_numbers: { data: [{ id: 'PN_T', display_phone_number: '+91 98000 00000' }] },
    phone: { id: 'PN_T', display_phone_number: '+91 98000 00000', platform_type: 'NOT_APPLICABLE' },
  };
  global.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, method: init?.method || 'GET', body: init?.body as string | undefined });
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });
    if (url.includes('/oauth/access_token')) return json({ access_token: 'tenant-token' });
    if (url.includes('/debug_token')) return json(graph.debug_token);
    if (url.includes('/phone_numbers')) return json(graph.phone_numbers);
    if (url.includes('/subscribed_apps')) return json({ success: true });
    if (url.includes('/register')) return json({ success: true });
    if (/\/PN_T\?fields=/.test(url)) return json(graph.phone);
    if (/\/WABA_T\?fields=/.test(url)) return json({ id: 'WABA_T', name: 'Tenant Biz' });
    return json({ error: { message: 'unexpected ' + url } }, 404);
  }) as typeof fetch;
});
afterEach(() => {
  global.fetch = realFetch;
});

const posted = (frag: string) => calls.filter((c) => c.method === 'POST' && c.url.includes(frag));

test('onboarding: IDs discovered from tenant token (no platform env fallback), app subscribed, new number registered with PIN', async () => {
  const { config, warnings } = await WhatsappOnboardingService.handleCallback(
    'tenant1',
    'CODE',
    undefined,
    undefined,
    undefined,
    undefined,
    { onboardingType: 'new', pin: '123456' }
  );
  assert.equal(config.phoneNumberId, 'PN_T');
  assert.equal(config.businessAccountId, 'WABA_T');
  assert.equal(posted('WABA_T/subscribed_apps').length, 1);
  const reg = posted('PN_T/register');
  assert.equal(reg.length, 1);
  assert.deepEqual(JSON.parse(reg[0].body as string), {
    messaging_product: 'whatsapp',
    pin: '123456',
  });
  assert.deepEqual(warnings, []);
});

test('onboarding: Coexistence (active) numbers are never registered', async () => {
  await WhatsappOnboardingService.handleCallback(
    'tenant1',
    'CODE',
    undefined,
    'WABA_T',
    'PN_T',
    undefined,
    { onboardingType: 'active', pin: '123456' }
  );
  assert.equal(posted('/register').length, 0);
  assert.equal(posted('subscribed_apps').length, 1);
});

test('onboarding: new unregistered number without PIN connects with an actionable warning', async () => {
  const { warnings } = await WhatsappOnboardingService.handleCallback(
    'tenant1',
    'CODE',
    undefined,
    'WABA_T',
    'PN_T',
    undefined,
    { onboardingType: 'new' }
  );
  assert.equal(posted('/register').length, 0);
  assert.ok(warnings.some((w) => /not yet registered/i.test(w)));
});

test('onboarding: a number already connected to another tenant is refused', async () => {
  db.configs.push({ userId: 'tenantOther', phoneNumberId: 'PN_T', status: 'CONNECTED' });
  await assert.rejects(
    WhatsappOnboardingService.handleCallback('tenant1', 'CODE', undefined, 'WABA_T', 'PN_T'),
    /already connected to another MailFlow account/
  );
});

test('onboarding: ambiguous WABA with several numbers and none selected → clear error', async () => {
  graph.phone_numbers = { data: [{ id: 'PN_T' }, { id: 'PN_2' }] };
  await assert.rejects(
    WhatsappOnboardingService.handleCallback('tenant1', 'CODE'),
    /multiple phone numbers/
  );
});

// ─── Worker retries ───────────────────────────────────────────────────────────
test('retry classification: transient vs permanent Meta errors', () => {
  assert.equal(isRetriableMetaError(503), true);
  assert.equal(isRetriableMetaError(400, 130429), true);
  assert.equal(isRetriableMetaError(400, 131016), true);
  assert.equal(isRetriableMetaError(400, 100), false);
  assert.equal(isRetriableMetaError(400, 132000), false);
  assert.equal(isRetriableMetaError(401, 190), false);
});

function queueJob() {
  db.queue = [
    {
      id: 'j1',
      userId: 'u1',
      campaignId: null,
      leadId: 'L1',
      phone: '919800000001',
      message: 'm',
      sendType: 'TEMPLATE',
      useTemplate: true,
      templateName: 't',
      templateParams: ['a'],
      status: 'PENDING',
      attempts: 0,
      maxRetries: 3,
      lead: { id: 'L1', name: 'A', phone: '919800000001' },
    },
  ];
}
function withProvider(sendMessage: () => Promise<unknown>) {
  (WhatsappProviderFactory as unknown as Record<string, unknown>).getProviderForUser =
    async () => ({
      name: 'META_CLOUD',
      sendMessage,
    });
}

test('whatsapp worker: transient failure is rescheduled (not failed)', async () => {
  queueJob();
  withProvider(async () => {
    throw new WhatsappSendError('rate limited', true);
  });
  await WhatsappWorker.processQueueBatch();
  assert.equal(db.queue[0].status, 'PENDING');
  assert.equal(db.queue[0].attempts, 1);
  assert.ok((db.queue[0].scheduledAt as Date).getTime() > Date.now());
  assert.equal(db.logs.length, 0);
});

test('whatsapp worker: permanent failure is marked FAILED immediately', async () => {
  queueJob();
  withProvider(async () => {
    throw new WhatsappSendError('invalid number', false);
  });
  await WhatsappWorker.processQueueBatch();
  assert.equal(db.queue[0].status, 'FAILED');
  assert.equal(db.logs[0].status, 'FAILED');
});

test('whatsapp worker: if Meta accepted the message, a later DB error never causes FAILED / re-send', async () => {
  queueJob();
  withProvider(async () => ({ success: true, messageId: 'wamid.OK', provider: 'META_CLOUD' }));
  const original = (prisma as unknown as Record<string, Row>).whatsappLog;
  stub('whatsappLog', {
    ...original,
    findFirst: async () => {
      throw new Error('db hiccup');
    },
  });
  try {
    await WhatsappWorker.processQueueBatch();
  } finally {
    stub('whatsappLog', original);
  }
  assert.equal(db.queue[0].status, 'SENT');
  assert.equal(db.queue[0].messageId, 'wamid.OK');
});
