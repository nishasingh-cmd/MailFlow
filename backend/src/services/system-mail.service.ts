import nodemailer from 'nodemailer';
import { env } from '../config/env';
function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string
  );
}

export class SystemSmtpNotConfiguredError extends Error {
  constructor() {
    super('System email (SMTP_HOST / SMTP_USER / SMTP_PASSWORD) is not configured on the server.');
    this.name = 'SystemSmtpNotConfiguredError';
  }
}

export class SystemMailService {
  /**
   * Helper to safely mask email address for server logs
   * e.g. user@example.com -> u***r@example.com
   */
  static maskEmail(email: string): string {
    if (!email || !email.includes('@')) return '***';
    const [local, domain] = email.split('@');
    if (local.length <= 2) {
      return `${local[0]}*@${domain}`;
    }
    return `${local[0]}***${local[local.length - 1]}@${domain}`;
  }

  static isConfigured(): boolean {
    return Boolean(env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASSWORD);
  }

  /** Names of required system SMTP variables that are missing (never their values). */
  static missingSettings(): string[] {
    const required: Array<[string, string]> = [
      ['SMTP_HOST', env.SMTP_HOST],
      ['SMTP_USER', env.SMTP_USER],
      ['SMTP_PASSWORD', env.SMTP_PASSWORD],
    ];
    return required.filter(([, v]) => !v).map(([k]) => k);
  }

  /**
   * SMTP "success" only means the server accepted the message for delivery. If it refused
   * the recipient, nodemailer still resolves — treat that as a failure, never as sent.
   */
  static assertAccepted(
    info: { accepted?: unknown[]; rejected?: unknown[]; response?: string },
    recipientEmail: string
  ): void {
    const rejected = info.rejected ?? [];
    const accepted = info.accepted ?? [];
    if (rejected.length > 0 || accepted.length === 0) {
      throw new Error(
        `SMTP server did not accept recipient ${this.maskEmail(recipientEmail)} (response: ${String(
          info.response || 'none'
        ).slice(0, 120)})`
      );
    }
  }

  /**
   * Check the SMTP connection + authentication. Returns a sanitized result (no secrets).
   */
  static async verifyConnection(): Promise<{ ok: boolean; detail: string }> {
    if (!this.isConfigured()) {
      return {
        ok: false,
        detail: `not configured (missing: ${this.missingSettings().join(', ')})`,
      };
    }
    try {
      const { transporter } = await this.getTransporter();
      await transporter.verify();
      return {
        ok: true,
        detail: `connected and authenticated to ${env.SMTP_HOST}:${env.SMTP_PORT} as ${this.maskEmail(env.SMTP_USER)}`,
      };
    } catch (error) {
      const e = error as { code?: string; responseCode?: number; message?: string };
      return {
        ok: false,
        detail: `${e.code || 'ERROR'}${e.responseCode ? ` ${e.responseCode}` : ''}: ${String(
          e.message || ''
        )
          .split('\n')[0]
          .slice(0, 160)}`,
      };
    }
  }

  /** One clear startup line so a missing / broken mail setup is never silent. */
  static async logStartupStatus(): Promise<void> {
    if (!this.isConfigured()) {
      console.warn(
        `[SystemMail] System email is NOT configured (missing: ${this.missingSettings().join(', ')}). ` +
          (env.IS_PRODUCTION
            ? 'Password reset and verification emails will FAIL.'
            : 'Password reset links and verification codes will be PRINTED HERE instead of emailed.')
      );
      return;
    }
    const result = await this.verifyConnection();
    if (result.ok) console.log(`[SystemMail] SMTP OK — ${result.detail}`);
    else console.error(`[SystemMail] SMTP check FAILED — ${result.detail}`);
  }

  /**
   * Development-only fallback when system SMTP is not configured: print the one-time
   * code / link to the backend console so local sign-up and password reset still work.
   * Returns true if handled. In production, throws instead (never uses tenant SMTP).
   */
  private static handleUnconfigured(kind: string, recipientEmail: string, secret: string): true {
    if (env.IS_PRODUCTION) {
      console.error(`[SystemMail] Cannot send ${kind}: system SMTP is not configured.`);
      throw new SystemSmtpNotConfiguredError();
    }
    console.warn(
      `\n[SystemMail][DEV ONLY] System SMTP not configured — ${kind} for ${this.maskEmail(recipientEmail)}:\n  ${secret}\n`
    );
    return true;
  }

  /**
   * System (platform) mail transport — ONLY from backend environment variables.
   * Tenant SMTP configurations are never used for platform mail (tenant isolation).
   */
  static async getTransporter() {
    if (!this.isConfigured()) throw new SystemSmtpNotConfiguredError();
    const isSecure = env.SMTP_SECURE || env.SMTP_PORT === 465;
    const transporter = nodemailer.createTransport({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: isSecure,
      auth: {
        user: env.SMTP_USER,
        pass: env.SMTP_PASSWORD,
      },
      tls: {
        rejectUnauthorized: env.SMTP_TLS_REJECT_UNAUTHORIZED,
      },
      connectionTimeout: 10000,
      socketTimeout: 15000,
    });

    return {
      transporter,
      fromName: env.SMTP_FROM_NAME || 'MailFlow',
      fromEmail: env.SMTP_FROM || env.SMTP_USER,
    };
  }

  /**
   * Sends the password reset email with secure one-time link
   */
  static async sendPasswordResetEmail(
    recipientEmail: string,
    recipientName: string,
    rawToken: string,
    _userId?: string
  ): Promise<void> {
    const masked = this.maskEmail(recipientEmail);
    console.log(`[Auth] Password reset email dispatch initiated for: ${masked}`);

    const resetUrl = `${env.FRONTEND_URL}/reset-password?token=${encodeURIComponent(rawToken)}`;
    const displayName = escapeHtml(recipientName ? recipientName.split(' ')[0] : 'there');

    if (!this.isConfigured()) {
      this.handleUnconfigured('password reset link', recipientEmail, resetUrl);
      return;
    }

    try {
      const { transporter, fromName, fromEmail } = await this.getTransporter();

      const htmlContent = `
<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">
<html xmlns="http://www.w3.org/1999/xhtml" lang="en">
<head>
  <meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Reset your MailFlow password</title>
</head>
<body style="margin: 0; padding: 0; background-color: #f1f5f9; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale;">
  <table border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #f1f5f9; padding: 40px 16px;">
    <tr>
      <td align="center">
        <!-- Main Card Container -->
        <table border="0" cellpadding="0" cellspacing="0" width="100%" style="max-width: 560px; background-color: #ffffff; border-radius: 16px; border: 1px solid #e2e8f0; overflow: hidden; box-shadow: 0 10px 25px -5px rgba(0, 0, 0, 0.05), 0 8px 10px -6px rgba(0, 0, 0, 0.01);">
          
          <!-- Header / Brand Banner -->
          <tr>
            <td align="center" style="padding: 36px 32px 28px 32px; background-color: #ffffff; border-bottom: 1px solid #f1f5f9;">
              <table border="0" cellpadding="0" cellspacing="0">
                <tr>
                  <td align="center">
                    <div style="display: inline-block; width: 48px; height: 48px; background: linear-gradient(135deg, #6366f1 0%, #4f46e5 100%); border-radius: 12px; text-align: center; line-height: 48px; box-shadow: 0 4px 12px rgba(99, 102, 241, 0.3);">
                      <span style="font-size: 24px; line-height: 48px; color: #ffffff;">✉️</span>
                    </div>
                  </td>
                </tr>
                <tr>
                  <td align="center" style="padding-top: 12px;">
                    <span style="font-size: 22px; font-weight: 700; color: #0f172a; letter-spacing: -0.5px;">MailFlow</span>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Email Content Body -->
          <tr>
            <td style="padding: 32px 36px;">
              <h2 style="margin: 0 0 16px 0; font-size: 20px; font-weight: 700; color: #0f172a; letter-spacing: -0.3px;">
                Hi ${displayName},
              </h2>
              
              <p style="margin: 0 0 16px 0; font-size: 15px; line-height: 1.65; color: #334155;">
                We received a request to reset the password for your MailFlow account. Click the button below to choose a new password:
              </p>

              <!-- CTA Button -->
              <table border="0" cellpadding="0" cellspacing="0" width="100%" style="margin: 32px 0;">
                <tr>
                  <td align="center">
                    <!--[if mso]>
                    <v:roundrect xmlns:v="urn:schemas-microsoft-com:vml" xmlns:w="urn:schemas-microsoft-com:office:word" href="${resetUrl}" style="height:48px;v-text-anchor:middle;width:240px;" arcsize="20%" stroke="f" fillcolor="#4f46e5">
                    <w:anchorlock/>
                    <center style="color:#ffffff;font-family:sans-serif;font-size:15px;font-weight:bold;">Reset Password</center>
                    </v:roundrect>
                    <![endif]-->
                    <a href="${resetUrl}" target="_blank" style="background: linear-gradient(135deg, #6366f1 0%, #4f46e5 100%); background-color: #4f46e5; border-radius: 10px; color: #ffffff !important; display: inline-block; font-size: 15px; font-weight: 600; line-height: 48px; text-align: center; text-decoration: none; width: 220px; -webkit-text-size-adjust: none; box-shadow: 0 4px 14px rgba(79, 70, 229, 0.35);">
                      Reset Password
                    </a>
                  </td>
                </tr>
              </table>

              <!-- Security / Expiration Notice Box -->
              <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 16px 18px; margin: 24px 0 16px 0;">
                <table border="0" cellpadding="0" cellspacing="0" width="100%">
                  <tr>
                    <td width="24" valign="top" style="font-size: 16px; line-height: 1.4;">⏱️</td>
                    <td style="padding-left: 8px; font-size: 13px; line-height: 1.5; color: #64748b;">
                      <strong style="color: #334155;">Security Notice:</strong> This link is valid for <strong style="color: #334155;">60 minutes</strong> and can only be used once. If you did not request this password reset, no action is needed and your account remains secure.
                    </td>
                  </tr>
                </table>
              </div>

              <!-- URL Fallback -->
              <p style="margin: 24px 0 0 0; font-size: 13px; line-height: 1.5; color: #94a3b8; word-break: break-all;">
                Having trouble clicking the button? Copy and paste this URL into your web browser:<br />
                <a href="${resetUrl}" target="_blank" style="color: #6366f1; text-decoration: underline; font-size: 12px;">${resetUrl}</a>
              </p>
            </td>
          </tr>

          <!-- Card Footer -->
          <tr>
            <td align="center" style="padding: 24px 32px 32px 32px; background-color: #fafafa; border-top: 1px solid #f1f5f9;">
              <p style="margin: 0 0 6px 0; font-size: 13px; font-weight: 600; color: #64748b;">
                MailFlow &bull; AI-Powered Outreach Infrastructure
              </p>
              <p style="margin: 0; font-size: 12px; color: #94a3b8;">
                &copy; ${new Date().getFullYear()} MailFlow. All rights reserved.
              </p>
            </td>
          </tr>

        </table>
        
        <!-- Outside Footer Note -->
        <table border="0" cellpadding="0" cellspacing="0" width="100%" style="max-width: 560px; margin-top: 16px;">
          <tr>
            <td align="center" style="font-size: 12px; color: #94a3b8; line-height: 1.4;">
              This is an automated system email sent to ${recipientEmail}. Please do not reply directly to this message.
            </td>
          </tr>
        </table>

      </td>
    </tr>
  </table>
</body>
</html>
      `.trim();

      const textContent = `
Hi ${displayName},

We received a request to reset your MailFlow password.

Create a new password using this link:
${resetUrl}

This link expires in 60 minutes and can only be used once.

If you did not request this, you can safely ignore this email.

— MailFlow Team
      `.trim();

      const info = await transporter.sendMail({
        from: `"${fromName}" <${fromEmail}>`,
        to: recipientEmail,
        subject: 'Reset your MailFlow password',
        text: textContent,
        html: htmlContent,
      });
      this.assertAccepted(info, recipientEmail);

      console.log(
        `[Auth] Password reset email ACCEPTED by SMTP server for ${masked} (messageId=${info.messageId}). Inbox delivery is not confirmed by SMTP.`
      );
    } catch (error: unknown) {
      const err = error as { message?: string };
      console.error(`[Auth] Password reset email delivery failed for ${masked}:`, err.message);
      throw error;
    }
  }

  /**
   * Sends the account email verification email with 6-digit verification code
   */
  static async sendVerificationEmail(
    recipientEmail: string,
    recipientName: string,
    rawCode: string,
    _userId?: string
  ): Promise<void> {
    const masked = this.maskEmail(recipientEmail);
    console.log(`[Auth] Verification code email dispatch initiated for: ${masked}`);

    const displayName = escapeHtml(recipientName ? recipientName.split(' ')[0] : 'there');

    if (!this.isConfigured()) {
      this.handleUnconfigured('verification code', recipientEmail, rawCode);
      return;
    }

    try {
      const { transporter, fromName, fromEmail } = await this.getTransporter();

      const htmlContent = `
<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">
<html xmlns="http://www.w3.org/1999/xhtml" lang="en">
<head>
  <meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Your MailFlow verification code</title>
</head>
<body style="margin: 0; padding: 0; background-color: #f1f5f9; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale;">
  <table border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #f1f5f9; padding: 40px 16px;">
    <tr>
      <td align="center">
        <table border="0" cellpadding="0" cellspacing="0" width="100%" style="max-width: 560px; background-color: #ffffff; border-radius: 16px; border: 1px solid #e2e8f0; overflow: hidden; box-shadow: 0 10px 25px -5px rgba(0, 0, 0, 0.05), 0 8px 10px -6px rgba(0, 0, 0, 0.01);">
          
          <!-- Header / Brand Banner -->
          <tr>
            <td align="center" style="padding: 36px 32px 24px 32px; background-color: #ffffff; border-bottom: 1px solid #f1f5f9;">
              <table border="0" cellpadding="0" cellspacing="0">
                <tr>
                  <td align="center">
                    <div style="display: inline-block; width: 44px; height: 44px; background: linear-gradient(135deg, #0b37a0 0%, #1d4ed8 100%); border-radius: 10px; text-align: center; line-height: 44px;">
                      <span style="font-size: 20px; font-weight: 800; color: #ffffff; font-family: sans-serif;">M</span>
                    </div>
                  </td>
                </tr>
                <tr>
                  <td align="center" style="padding-top: 10px;">
                    <span style="font-size: 22px; font-weight: 700; color: #0f172a; letter-spacing: -0.5px;">MailFlow</span>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Email Content Body -->
          <tr>
            <td style="padding: 32px 36px;">
              <h2 style="margin: 0 0 14px 0; font-size: 20px; font-weight: 700; color: #0f172a; letter-spacing: -0.3px;">
                Hi ${displayName},
              </h2>
              
              <p style="margin: 0 0 14px 0; font-size: 15px; line-height: 1.6; color: #334155;">
                Welcome to MailFlow!
              </p>

              <p style="margin: 0 0 20px 0; font-size: 15px; line-height: 1.6; color: #334155;">
                Your verification code is:
              </p>

              <!-- 6-Digit Code Display Box -->
              <table border="0" cellpadding="0" cellspacing="0" width="100%" style="margin: 24px 0;">
                <tr>
                  <td align="center">
                    <div style="background-color: #f8fafc; border: 2px dashed #0b37a0; border-radius: 14px; padding: 20px 24px; display: inline-block; min-width: 240px; text-align: center;">
                      <span style="font-family: 'SF Pro Display', -apple-system, BlinkMacSystemFont, Roboto, sans-serif; font-size: 34px; font-weight: 800; letter-spacing: 10px; color: #0b37a0; display: inline-block; padding-left: 10px;">
                        ${rawCode}
                      </span>
                    </div>
                  </td>
                </tr>
              </table>

              <p style="margin: 20px 0 0 0; font-size: 14px; line-height: 1.6; color: #334155; text-align: center;">
                Enter this code in MailFlow to verify your email address and activate your account.
              </p>

              <!-- Expiration Notice Box -->
              <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 14px 18px; margin: 28px 0 16px 0;">
                <p style="margin: 0; font-size: 13px; line-height: 1.5; color: #64748b;">
                  <strong style="color: #0f172a;">Notice:</strong> This code expires in <strong style="color: #0f172a;">10 minutes</strong>. If you did not create a MailFlow account, you can safely ignore this email.
                </p>
              </div>
            </td>
          </tr>

          <!-- Card Footer -->
          <tr>
            <td align="center" style="padding: 24px 32px 32px 32px; background-color: #fafafa; border-top: 1px solid #f1f5f9;">
              <p style="margin: 0 0 6px 0; font-size: 13px; font-weight: 600; color: #64748b;">
                MailFlow &bull; AI Outreach Infrastructure
              </p>
              <p style="margin: 0; font-size: 12px; color: #94a3b8;">
                &copy; ${new Date().getFullYear()} MailFlow. All rights reserved.
              </p>
            </td>
          </tr>

        </table>
        
        <!-- Outside Footer Note -->
        <table border="0" cellpadding="0" cellspacing="0" width="100%" style="max-width: 560px; margin-top: 16px;">
          <tr>
            <td align="center" style="font-size: 12px; color: #94a3b8; line-height: 1.4;">
              This is an automated system email sent to ${recipientEmail}.
            </td>
          </tr>
        </table>

      </td>
    </tr>
  </table>
</body>
</html>
      `.trim();

      const textContent = `
Hi ${displayName},

Welcome to MailFlow!

Your verification code is:
${rawCode}

Enter this code in MailFlow to verify your email address and activate your account.

This code expires in 10 minutes.

If you did not create a MailFlow account, you can safely ignore this email.

— MailFlow Team
      `.trim();

      const info = await transporter.sendMail({
        from: `"${fromName}" <${fromEmail}>`,
        to: recipientEmail,
        subject: 'Your MailFlow verification code',
        text: textContent,
        html: htmlContent,
      });
      this.assertAccepted(info, recipientEmail);

      console.log(
        `[Auth] Verification code email ACCEPTED by SMTP server for ${masked} (messageId=${info.messageId}).`
      );
    } catch (error: unknown) {
      const err = error as { message?: string };
      console.error(`[Auth] Verification code email delivery failed for ${masked}:`, err.message);
      throw error;
    }
  }
}
