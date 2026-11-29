import './setup-env';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import type { Request, Response } from 'express';
import { prisma } from '../../config/db';
import { WhatsappWebhookController } from '../../modules/whatsapp/whatsapp-webhook.controller';

// ─── In-memory Prisma stub (no database) ──────────────────────────────────────
type Row = Record<string, unknown>;
const db: { configs: Row[]; leads: Row[]; logs: Row[] } = { configs: [], leads: [], logs: [] };

function stub(model: string, impl: Record<string, unknown>) {
  Object.defineProperty(prisma, model, { value: impl, configurable: true, writable: true });
}
const matches = (row: Row, where: Row = {}) =>
  Object.entries(where).every(([k, v]) => {
    if (v && typeof v === 'object' && 'not' in (v as Row)) return row[k] !== (v as Row).not;
    return row[k] === v;
  });

stub('whatsappConfig', {
  findMany: async ({ where }: { where?: Row } = {}) => db.configs.filter((r) => matches(r, where)),
  findFirst: async ({ where }: { where: Row }) => db.configs.find((r) => matches(r, where)) ?? null,
});
stub('lead', {
  findMany: async ({ where }: { where: Row }) => db.leads.filter((r) => matches(r, where)),
  update: async ({ where, data }: { where: Row; data: Row }) => {
    const row = db.leads.find((r) => r.id === where.id) as Row;
    Object.assign(row, data);
    return row;
  },
});
stub('whatsappLog', {
  findFirst: async ({ where }: { where: Row }) => db.logs.find((r) => matches(r, where)) ?? null,
  create: async ({ data }: { data: Row }) => {
    const row = { id: `log_${db.logs.length + 1}`, ...data };
    db.logs.push(row);
    return row;
  },
  update: async () => ({}),
});
stub('whatsappQueue', { findFirst: async () => null, update: async () => ({}) });

beforeEach(() => {
  db.configs = [
    {
      id: 'cfgA',
      userId: 'tenantA',
      phoneNumberId: 'PN_A',
      businessAccountId: 'WABA_A',
      appSecret: null,
      webhookVerifyToken: 'mailflow_verify_token',
    },
    {
      id: 'cfgB',
      userId: 'tenantB',
      phoneNumberId: 'PN_B',
      businessAccountId: 'WABA_B',
      appSecret: null,
      webhookVerifyToken: null,
    },
  ];
  db.leads = [{ id: 'leadA1', userId: 'tenantA', phone: '9876543210' }];
  db.logs = [];
});

// ─── Helpers ──────────────────────────────────────────────────────────────────
function mockRes() {
  const res = { statusCode: 200, body: undefined as unknown };
  const api = {
    status(code: number) {
      res.statusCode = code;
      return api;
    },
    json(b: unknown) {
      res.body = b;
      return api;
    },
    send(b: unknown) {
      res.body = b;
      return api;
    },
  };
  return { res, api: api as unknown as Response };
}

function inboundPayload(phoneNumberId: string, from: string, wamid: string) {
  return JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'WABA_X',
        changes: [
          {
            value: {
              messaging_product: 'whatsapp',
              metadata: { phone_number_id: phoneNumberId },
              messages: [{ from, id: wamid, timestamp: '1700000000', text: { body: 'hi' } }],
            },
          },
        ],
      },
    ],
  });
}

async function post(body: string, signature?: string) {
  const req = {
    headers: signature ? { 'x-hub-signature-256': signature } : {},
    body: JSON.parse(body),
    rawBody: Buffer.from(body),
  } as unknown as Request;
  const { res, api } = mockRes();
  await WhatsappWebhookController.receiveWebhook(req, api);
  return res;
}
const sign = (body: string) =>
  'sha256=' +
  crypto
    .createHmac('sha256', process.env.WHATSAPP_APP_SECRET as string)
    .update(body)
    .digest('hex');

// ─── Tests ────────────────────────────────────────────────────────────────────
test('webhook POST: rejects missing and forged signatures without processing', async () => {
  const body = inboundPayload('PN_A', '919876543210', 'wamid.1');
  assert.equal((await post(body)).statusCode, 401);
  assert.equal((await post(body, 'sha256=' + '0'.repeat(64))).statusCode, 401);
  assert.equal(db.logs.length, 0);
  assert.equal(db.leads[0].lastInboundMessageAt, undefined);
});

test('webhook POST: valid signature to tenant A number records reply on tenant A lead', async () => {
  const body = inboundPayload('PN_A', '919876543210', 'wamid.2');
  const res = await post(body, sign(body));
  assert.equal(res.statusCode, 200);
  assert.equal(db.logs.length, 1);
  assert.equal(db.logs[0].userId, 'tenantA');
  assert.equal(db.logs[0].leadId, 'leadA1');
});

test('webhook POST: reply to tenant B number never attaches to tenant A lead', async () => {
  const body = inboundPayload('PN_B', '919876543210', 'wamid.3');
  const res = await post(body, sign(body));
  assert.equal(res.statusCode, 200);
  assert.equal(db.logs.length, 0, 'no cross-tenant log');
  assert.equal(db.leads[0].lastInboundMessageAt, undefined, 'tenant A 24h window not opened');
});

test('webhook POST: duplicate delivery of the same wamid is idempotent', async () => {
  const body = inboundPayload('PN_A', '919876543210', 'wamid.4');
  await post(body, sign(body));
  await post(body, sign(body));
  assert.equal(db.logs.length, 1);
});

async function verify(token: string) {
  const req = {
    query: { 'hub.mode': 'subscribe', 'hub.verify_token': token, 'hub.challenge': 'CH' },
  } as unknown as Request;
  const { res, api } = mockRes();
  await WhatsappWebhookController.verifyWebhook(req, api);
  return res;
}

test('webhook GET: configured token verifies; legacy built-in defaults are refused', async () => {
  const ok = await verify('unit-test-verify-token');
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.body, 'CH');
  for (const legacy of [
    'mailflow_verify_token',
    'mailflow_webhook_secret',
    'mailflow_verify_2026_x7k9',
  ]) {
    assert.equal((await verify(legacy)).statusCode, 403, legacy);
  }
});

function echoPayload(phoneNumberId: string, to: string, wamid: string) {
  return JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'WABA_X',
        changes: [
          {
            field: 'smb_message_echoes',
            value: {
              messaging_product: 'whatsapp',
              metadata: { phone_number_id: phoneNumberId },
              message_echoes: [
                {
                  from: '91999',
                  to,
                  id: wamid,
                  timestamp: '1700000000',
                  type: 'text',
                  text: { body: 'sent from phone' },
                },
              ],
            },
          },
          { field: 'history', value: { messaging_product: 'whatsapp', history: [{}] } },
        ],
      },
    ],
  });
}

test('webhook POST: Coexistence echoes are recorded as OUTBOUND on the owning tenant lead only', async () => {
  const own = echoPayload('PN_A', '919876543210', 'wamid.echo1');
  assert.equal((await post(own, sign(own))).statusCode, 200);
  assert.equal(db.logs.length, 1);
  assert.equal(db.logs[0].direction, 'OUTBOUND');
  assert.equal(db.logs[0].userId, 'tenantA');
  assert.equal(db.leads[0].lastInboundMessageAt, undefined, 'echo does not open the 24h window');

  const other = echoPayload('PN_B', '919876543210', 'wamid.echo2');
  await post(other, sign(other));
  assert.equal(db.logs.length, 1, 'tenant B echo never lands on tenant A lead');
});
