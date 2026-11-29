import './setup-env';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import type { Request, Response } from 'express';
import { prisma } from '../../config/db';
import { AuthController } from '../../modules/auth/auth.controller';
import { AuthService } from '../../modules/auth/auth.service';
import { SystemMailService } from '../../services/system-mail.service';
import { hashPassword, comparePassword } from '../../utils/password';

// ─── In-memory Prisma stub ────────────────────────────────────────────────────
type Row = Record<string, unknown>;
const db = { users: [] as Row[], tokens: [] as Row[] };
let dbDown = false;
function stub(model: string, impl: unknown) {
  Object.defineProperty(prisma, model, { value: impl, configurable: true, writable: true });
}
const guard = () => {
  if (dbDown) {
    const e = new Error(
      "\nInvalid `prisma.user.findUnique()` invocation in\nC:\\server\\path\\auth.service.ts:213\nCan't reach database server at `localhost:5432`"
    );
    e.name = 'PrismaClientInitializationError';
    throw e;
  }
};
stub('user', {
  findUnique: async ({ where }: { where: Row }) => {
    guard();
    return (
      db.users.find((u) => (where.email ? u.email === where.email : u.id === where.id)) ?? null
    );
  },
  update: async ({ where, data }: { where: Row; data: Row }) => {
    const u = db.users.find((x) => x.id === where.id) as Row;
    Object.assign(u, data);
    return u;
  },
});
stub('passwordResetToken', {
  deleteMany: async ({ where }: { where: Row }) => {
    db.tokens = db.tokens.filter((t) => t.userId !== where.userId);
    return { count: 1 };
  },
  create: async ({ data }: { data: Row }) => {
    const row = { id: `t${db.tokens.length + 1}`, usedAt: null, ...data };
    db.tokens.push(row);
    return row;
  },
  findUnique: async ({ where }: { where: Row }) => {
    const t = db.tokens.find((x) => x.tokenHash === where.tokenHash);
    return t ? { ...t, user: db.users.find((u) => u.id === t.userId) } : null;
  },
  update: async ({ where, data }: { where: Row; data: Row }) => {
    const t = db.tokens.find((x) => x.id === where.id) as Row;
    Object.assign(t, data);
    return t;
  },
});
stub('$transaction', async (ops: Promise<unknown>[]) => Promise.all(ops));

// Capture outgoing reset emails instead of sending them.
const sent: Array<{ to: string; token: string }> = [];
let mailFails = false;
(SystemMailService as unknown as Record<string, unknown>).sendPasswordResetEmail = async (
  to: string,
  _name: string,
  token: string
) => {
  if (mailFails) throw new Error('SMTP connection refused');
  sent.push({ to, token });
};

beforeEach(async () => {
  dbDown = false;
  mailFails = false;
  sent.length = 0;
  db.tokens = [];
  db.users = [
    {
      id: 'u1',
      uuid: 'uuid-1',
      name: 'Test User',
      email: 'user@example.com',
      password: await hashPassword('OldPassword#1'),
      avatar: null,
      emailVerified: true,
      accountStatus: 'ACTIVE',
      refreshToken: 'existing-refresh',
      businessProfile: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  ];
});

function call(handler: (req: Request, res: Response) => Promise<void>, body: unknown) {
  const out = { status: 0, body: undefined as unknown as Record<string, unknown> };
  const res = {
    status(code: number) {
      out.status = code;
      return res;
    },
    json(b: Record<string, unknown>) {
      out.body = b;
      return res;
    },
  } as unknown as Response;
  return handler({ body } as Request, res).then(() => out);
}

// ─── Tests ────────────────────────────────────────────────────────────────────
test('reset flow: request → email with link token → reset → new password works, old fails', async () => {
  const r1 = await call(AuthController.forgotPassword, { email: 'User@Example.com' });
  assert.equal(r1.status, 200);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'user@example.com');

  const raw = sent[0].token;
  assert.match(raw, /^[0-9a-f]{64}$/, '32 random bytes, hex');
  // Only the SHA-256 hash is stored, never the raw token.
  assert.equal(db.tokens.length, 1);
  assert.notEqual(db.tokens[0].tokenHash, raw);
  assert.equal(db.tokens[0].tokenHash, crypto.createHash('sha256').update(raw).digest('hex'));
  const ttl = (db.tokens[0].expiresAt as Date).getTime() - Date.now();
  assert.ok(ttl > 59 * 60_000 && ttl <= 60 * 60_000, 'expires in 60 minutes');

  const r2 = await call(AuthController.resetPassword, {
    token: raw,
    password: 'NewPassword#2',
    confirmPassword: 'NewPassword#2',
  });
  assert.equal(r2.status, 200);
  assert.equal(await comparePassword('NewPassword#2', db.users[0].password as string), true);
  assert.equal(await comparePassword('OldPassword#1', db.users[0].password as string), false);
  assert.equal(db.users[0].refreshToken, null, 'existing sessions invalidated');

  const login = await AuthService.login('user@example.com', 'NewPassword#2');
  assert.ok(login.accessToken);
  await assert.rejects(
    AuthService.login('user@example.com', 'OldPassword#1'),
    /INVALID_CREDENTIALS/
  );
});

test('reset flow: a used token cannot be reused', async () => {
  await call(AuthController.forgotPassword, { email: 'user@example.com' });
  const raw = sent[0].token;
  assert.equal(
    (await call(AuthController.resetPassword, { token: raw, password: 'NewPassword#2' })).status,
    200
  );
  const again = await call(AuthController.resetPassword, { token: raw, password: 'Another#3333' });
  assert.equal(again.status, 400);
  assert.equal(await comparePassword('NewPassword#2', db.users[0].password as string), true);
});

test('reset flow: expired and invalid tokens are rejected; requesting a new link invalidates the old one', async () => {
  await call(AuthController.forgotPassword, { email: 'user@example.com' });
  const first = sent[0].token;
  db.tokens[0].expiresAt = new Date(Date.now() - 1000);
  const expired = await call(AuthController.resetPassword, {
    token: first,
    password: 'NewPassword#2',
  });
  assert.equal(expired.status, 400);
  assert.match(String(expired.body.error), /expired/i);

  const invalid = await call(AuthController.resetPassword, {
    token: 'f'.repeat(64),
    password: 'NewPassword#2',
  });
  assert.equal(invalid.status, 400);

  await call(AuthController.forgotPassword, { email: 'user@example.com' });
  const old = await call(AuthController.resetPassword, { token: first, password: 'NewPassword#2' });
  assert.equal(old.status, 400, 'previous link no longer valid');
  assert.equal(await comparePassword('OldPassword#1', db.users[0].password as string), true);
});

test('reset flow: unregistered email and SMTP failure give the same generic 200 (no enumeration)', async () => {
  const unknown = await call(AuthController.forgotPassword, { email: 'nobody@example.com' });
  mailFails = true;
  const smtpDown = await call(AuthController.forgotPassword, { email: 'user@example.com' });
  assert.equal(unknown.status, 200);
  assert.equal(smtpDown.status, 200);
  assert.deepEqual(unknown.body, smtpDown.body);
  assert.equal(sent.length, 0);
});

test('reset flow: database outage returns 503 without leaking internals', async () => {
  dbDown = true;
  const r = await call(AuthController.forgotPassword, { email: 'user@example.com' });
  assert.equal(r.status, 503);
  const text = JSON.stringify(r.body);
  assert.doesNotMatch(text, /prisma|localhost|5432|\\server|auth\.service/i);
});

test('reset flow: weak or mismatched new passwords are rejected', async () => {
  await call(AuthController.forgotPassword, { email: 'user@example.com' });
  const raw = sent[0].token;
  assert.equal(
    (await call(AuthController.resetPassword, { token: raw, password: 'short' })).status,
    400
  );
  assert.equal(
    (
      await call(AuthController.resetPassword, {
        token: raw,
        password: 'NewPassword#2',
        confirmPassword: 'Different#2',
      })
    ).status,
    400
  );
  assert.equal(await comparePassword('OldPassword#1', db.users[0].password as string), true);
});
