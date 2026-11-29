/**
 * Shared SMTP helpers for campaign / one-to-one email credentials.
 * Pure functions (no I/O) — unit-tested.
 */

/** Gmail / Google Workspace SMTP hosts. */
export function isGmailHost(host: string | null | undefined): boolean {
  const h = (host || '').trim().toLowerCase();
  return h === 'smtp.gmail.com' || h === 'smtp.googlemail.com';
}

/**
 * Google shows App Passwords in groups of four ("abcd efgh ijkl mnop"); the real password is
 * the 16 letters without spaces. Strip whitespace for Gmail hosts only — other providers may
 * legitimately allow spaces in passwords, so those are left untouched.
 */
export function normalizeSmtpPassword(host: string | null | undefined, password: string): string {
  return isGmailHost(host) ? password.replace(/\s+/g, '') : password;
}

/** True for SMTP authentication failures (nodemailer EAUTH / SMTP 535). */
export function isSmtpAuthError(error: unknown): boolean {
  const e = error as { code?: string; responseCode?: number; message?: string } | null;
  if (!e) return false;
  return e.code === 'EAUTH' || e.responseCode === 535 || /\b535[ -]/.test(String(e.message || ''));
}

export const SMTP_AUTH_FAILED_MESSAGE =
  'Your email provider rejected the SMTP username or password. Please update your SMTP credentials in Email Outreach → SMTP Server Configuration. If you use Gmail, enter a valid 16-character App Password (Google Account → Security → 2-Step Verification → App Passwords).';

/**
 * Message safe to store in delivery history / show to the user. Authentication failures get a
 * clear, actionable message instead of the provider's raw "535-5.7.8 …" text. Other errors keep
 * only their first line (no stack traces / multi-line provider dumps).
 */
export function toUserFacingSmtpError(error: unknown, fallback = 'Email delivery failed'): string {
  if (isSmtpAuthError(error)) return SMTP_AUTH_FAILED_MESSAGE;
  const message = String((error as { message?: string } | null)?.message || '').split('\n')[0];
  return message || fallback;
}

// ─── SMTP acceptance (sent ≠ delivered) ──────────────────────────────────────

/** Result of nodemailer sendMail(): accepted / rejected recipient lists + server response. */
export interface SmtpSendInfo {
  messageId?: string;
  accepted?: unknown[];
  rejected?: unknown[];
  response?: string;
}

export class SmtpRecipientRejectedError extends Error {
  responseCode: number;
  constructor(response: string | undefined) {
    // Only the reply codes (e.g. "550 5.1.1") — the reply text can contain the recipient address.
    const codes = String(response || '')
      .split(/\s+/)
      .filter((t) => /^\d{3}$|^\d\.\d{1,3}\.\d{1,3}$/.test(t))
      .slice(0, 2)
      .join(' ');
    super(
      `The recipient address was rejected by the mail server${codes ? ` (${codes})` : ''}. Check the lead's email address.`
    );
    this.name = 'SmtpRecipientRejectedError';
    const code = parseInt(String(response || '').slice(0, 3), 10);
    this.responseCode = Number.isFinite(code) ? code : 550;
  }
}

/**
 * The only success signal plain SMTP gives: the server ACCEPTED every recipient.
 * A rejected (or partly rejected) recipient is a failure — never "sent", never "delivered".
 * Note: acceptance is not inbox delivery; later bounces / spam filtering are not visible here.
 */
export function assertSmtpAccepted(info: SmtpSendInfo | undefined): void {
  const accepted = info?.accepted ?? [];
  const rejected = info?.rejected ?? [];
  if (rejected.length > 0 || accepted.length === 0) {
    throw new SmtpRecipientRejectedError(info?.response);
  }
}

/** Short, PII-free summary of the server reply for logs: reply codes only, e.g. "250 2.0.0". */
export function smtpResponseSummary(info: SmtpSendInfo | undefined): string {
  return String(info?.response || '')
    .split(/\s+/)
    .filter((t) => /^\d{3}$|^\d\.\d{1,3}\.\d{1,3}$/.test(t))
    .slice(0, 2)
    .join(' ');
}

/**
 * Permanent failures are not retried automatically: authentication (535), rejected recipients
 * and other 5xx replies will fail again (and repeated bad logins can lock a Gmail account).
 * Temporary 4xx replies and connection / timeout errors are retried.
 */
export function isPermanentSmtpError(error: unknown): boolean {
  if (isSmtpAuthError(error) || error instanceof SmtpRecipientRejectedError) return true;
  const e = error as { responseCode?: number; code?: string } | null;
  if (typeof e?.responseCode === 'number') return e.responseCode >= 500;
  return e?.code === 'EENVELOPE' || e?.code === 'EMESSAGE';
}
