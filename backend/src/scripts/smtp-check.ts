/**
 * System SMTP diagnostics (never prints credentials).
 *
 *   npm run smtp:check                              → verify connection + authentication only
 *   npm run smtp:check -- --send-to you@example.com → also send ONE plain test email
 *
 * "Accepted" means the SMTP server took the message for delivery. It does NOT prove the
 * email reached the inbox — check the inbox (and spam folder) to confirm that.
 */
import { env } from '../config/env';
import { SystemMailService } from '../services/system-mail.service';

async function main() {
  const idx = process.argv.indexOf('--send-to');
  const sendTo = idx > -1 ? process.argv[idx + 1] : undefined;

  console.log(`[smtp:check] NODE_ENV=${env.NODE_ENV}`);
  console.log(
    `[smtp:check] host=${env.SMTP_HOST || '(missing)'} port=${env.SMTP_PORT} secure=${
      env.SMTP_SECURE || env.SMTP_PORT === 465
    } user=${env.SMTP_USER ? SystemMailService.maskEmail(env.SMTP_USER) : '(missing)'} password=${
      env.SMTP_PASSWORD ? '(set)' : '(missing)'
    } from=${env.SMTP_FROM ? SystemMailService.maskEmail(env.SMTP_FROM) : '(defaults to SMTP_USER)'}`
  );

  const result = await SystemMailService.verifyConnection();
  console.log(
    `[smtp:check] 1. connection + authentication: ${result.ok ? 'OK' : 'FAILED'} — ${result.detail}`
  );
  if (!result.ok) {
    process.exitCode = 1;
    return;
  }

  if (!sendTo) {
    console.log('[smtp:check] No --send-to given: no email sent.');
    return;
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(sendTo)) {
    console.error('[smtp:check] --send-to is not a valid email address.');
    process.exitCode = 1;
    return;
  }

  const { transporter, fromName, fromEmail } = await SystemMailService.getTransporter();
  const info = await transporter.sendMail({
    from: `"${fromName}" <${fromEmail}>`,
    to: sendTo,
    subject: 'MailFlow SMTP test',
    text: `This is a test email from MailFlow (${new Date().toISOString()}). If you received it, system email delivery works.`,
  });
  try {
    SystemMailService.assertAccepted(info, sendTo);
    console.log(
      `[smtp:check] 2. SMTP server ACCEPTED the test email for ${SystemMailService.maskEmail(sendTo)} ` +
        `(messageId=${info.messageId}, response="${String(info.response).slice(0, 80)}").`
    );
    console.log('[smtp:check] 3. Now check the inbox (and Spam) to confirm actual delivery.');
  } catch (e) {
    console.error(`[smtp:check] 2. REJECTED: ${(e as Error).message}`);
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(`[smtp:check] Error: ${String((e as Error).message).split('\n')[0]}`);
  process.exitCode = 1;
});
