// Minimal, fake configuration so modules that import config/env can load in unit tests.
// No real database / Redis connection is made by the unit tests.
process.env.NODE_ENV = process.env.NODE_ENV || 'test';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://test:test@127.0.0.1:1/test';
process.env.REDIS_URL = process.env.REDIS_URL || 'redis://127.0.0.1:1';
process.env.JWT_ACCESS_SECRET = 'unit-test-access-secret-0123456789abcdef';
process.env.JWT_REFRESH_SECRET = 'unit-test-refresh-secret-0123456789abcdef';
process.env.WHATSAPP_APP_SECRET = 'unit-test-app-secret';
process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN = 'unit-test-verify-token';
process.env.ENCRYPTION_KEY = '';
process.env.SMTP_HOST = '';
process.env.SMTP_USER = '';
process.env.SMTP_PASSWORD = '';
process.env.WHATSAPP_PROVIDER = '';
