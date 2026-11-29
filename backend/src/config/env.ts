import 'dotenv/config';

const NODE_ENV = process.env.NODE_ENV ?? 'development';
const IS_PRODUCTION = NODE_ENV === 'production';

function fail(message: string): never {
  console.error(`[config] ${message}`);
  console.error(`[config] Copy backend/.env.example to backend/.env and fill in the values.`);
  process.exit(1);
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) fail(`Missing required environment variable: ${name}`);
  return value;
}

/** Previously shipped hard-coded fallbacks — never acceptable as real secrets. */
const KNOWN_INSECURE_SECRETS = new Set([
  'mailflow_access_secret_dev_key_12345',
  'mailflow_refresh_secret_dev_key_67890',
  'mailflow_default_secret_key_32b_phrase!',
  'your_jwt_access_secret_key_here',
  'your_jwt_refresh_secret_key_here',
]);

/**
 * Secrets are always required. In production they must also be at least 32 characters
 * and must not be one of the previously hard-coded defaults.
 */
function requireSecret(name: string): string {
  const value = requireEnv(name);
  const weak = value.length < 32 || KNOWN_INSECURE_SECRETS.has(value);
  if (weak && IS_PRODUCTION) {
    fail(`${name} is too weak for production (use >= 32 random characters).`);
  }
  if (weak) {
    console.warn(
      `[config] WARNING: ${name} is weak. Use >= 32 random characters before deploying.`
    );
  }
  return value;
}

/**
 * ENCRYPTION_KEY protects stored SMTP passwords, AI keys and WhatsApp tokens.
 * Required in production. In development it may be omitted, in which case the legacy
 * built-in key is used (with a warning) so existing encrypted rows stay readable.
 */
function resolveEncryptionKey(): string {
  const value = process.env.ENCRYPTION_KEY ?? '';
  if (!value) {
    if (IS_PRODUCTION) fail('Missing required environment variable: ENCRYPTION_KEY');
    console.warn(
      '[config] WARNING: ENCRYPTION_KEY is not set — using the legacy built-in key (development only).'
    );
    return '';
  }
  if (value.length < 32 || KNOWN_INSECURE_SECRETS.has(value)) {
    if (IS_PRODUCTION)
      fail('ENCRYPTION_KEY is too weak for production (use >= 32 random characters).');
    console.warn('[config] WARNING: ENCRYPTION_KEY is weak. Use >= 32 random characters.');
  }
  return value;
}

export const env = {
  NODE_ENV,
  IS_PRODUCTION,
  PORT: parseInt(process.env.PORT ?? '3001', 10),
  DATABASE_URL: requireEnv('DATABASE_URL'),
  REDIS_URL: requireEnv('REDIS_URL'),
  JWT_ACCESS_SECRET: requireSecret('JWT_ACCESS_SECRET'),
  JWT_REFRESH_SECRET: requireSecret('JWT_REFRESH_SECRET'),
  JWT_ACCESS_EXPIRES: process.env.JWT_ACCESS_EXPIRES ?? '15m',
  JWT_REFRESH_EXPIRES: process.env.JWT_REFRESH_EXPIRES ?? '7d',
  ENCRYPTION_KEY: resolveEncryptionKey(),
  /** Express "trust proxy" setting. 'loopback' fits a local cloudflared tunnel. */
  TRUST_PROXY: process.env.TRUST_PROXY ?? 'loopback',
  /** Public HTTPS base URL of this backend (used for tracking pixels / links / unsubscribe). */
  PUBLIC_BACKEND_URL: (process.env.PUBLIC_BACKEND_URL ?? '').replace(/\/+$/, ''),
  GEMINI_API_KEY: process.env.GEMINI_API_KEY ?? '',
  GEMINI_MODEL: process.env.GEMINI_MODEL || 'gemini-2.5-flash',
  OPENAI_API_KEY: process.env.OPENAI_API_KEY ?? '',
  /**
   * Only the explicit value 'MOCK' enables the simulated WhatsApp provider (never in production).
   * Unset means real Meta Cloud API per connected tenant.
   */
  WHATSAPP_PROVIDER: process.env.WHATSAPP_PROVIDER ?? '',
  WHATSAPP_GRAPH_API_VERSION: process.env.WHATSAPP_GRAPH_API_VERSION ?? 'v25.0',
  WHATSAPP_WEBHOOK_VERIFY_TOKEN: process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN ?? '',
  WHATSAPP_APP_SECRET: process.env.WHATSAPP_APP_SECRET ?? '',
  WHATSAPP_APP_ID: process.env.WHATSAPP_APP_ID ?? '',
  WHATSAPP_CONFIG_ID: process.env.WHATSAPP_CONFIG_ID ?? '',
  WHATSAPP_CONFIG_ID_ACTIVE: process.env.WHATSAPP_CONFIG_ID_ACTIVE ?? '',
  WHATSAPP_DEFAULT_TEMPLATE_NAME: process.env.WHATSAPP_DEFAULT_TEMPLATE_NAME ?? 'cold_outreach',
  FRONTEND_URL: (process.env.FRONTEND_URL ?? 'https://localhost:5173').replace(
    'http://localhost:5173',
    'https://localhost:5173'
  ),
  SMTP_HOST: process.env.SMTP_HOST ?? '',
  SMTP_PORT: process.env.SMTP_PORT ? parseInt(process.env.SMTP_PORT, 10) : 587,
  SMTP_USER: process.env.SMTP_USER ?? '',
  SMTP_PASSWORD: process.env.SMTP_PASSWORD ?? '',
  SMTP_FROM: process.env.SMTP_FROM ?? '',
  SMTP_FROM_NAME: process.env.SMTP_FROM_NAME ?? 'MailFlow',
  SMTP_SECURE: process.env.SMTP_SECURE === 'true',
  /** Set to 'false' only for a system SMTP server with a self-signed certificate. */
  SMTP_TLS_REJECT_UNAUTHORIZED: process.env.SMTP_TLS_REJECT_UNAUTHORIZED !== 'false',
} as const;

export const isMockWhatsappEnabled = (): boolean =>
  env.WHATSAPP_PROVIDER.toUpperCase() === 'MOCK' && !env.IS_PRODUCTION;

/** The real Meta webhook callback URL of this backend (single endpoint for all tenants). */
export const publicWebhookUrl = (): string =>
  `${env.PUBLIC_BACKEND_URL || `http://localhost:${env.PORT}`}/api/whatsapp/webhook`;
