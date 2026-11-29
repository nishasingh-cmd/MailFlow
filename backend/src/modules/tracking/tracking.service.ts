import { prisma } from '../../config/db';
import { resolveAllowedClickTarget, normalizeHttpUrl } from '../../utils/click-target';
import { signValue, verifySignedValue } from '../../utils/crypto';
import { validatePublicHttpsBaseUrl } from '../../utils/public-url';

export type ClickResolution = { url: string; mode: 'redirect' | 'confirm' } | null;

const clickSigPayload = (logId: string, url: string) => `click:${logId}:${url}`;
const unsubscribeSigPayload = (leadId: string) => `unsubscribe:${leadId}`;

export class TrackingService {
  /**
   * Decide how to handle a click-tracking request (open-redirect protection):
   * - signed link (all links in emails sent from now on)            → redirect
   * - unsigned, but the URL is in the campaign email actually sent  → redirect
   * - unsigned legacy link on a real log (e.g. one-to-one emails)   → confirmation page
   * - anything else                                                → refused (null)
   */
  static async resolveClickTarget(
    logId: string,
    target: string | undefined,
    signature?: string
  ): Promise<ClickResolution> {
    const normalized = normalizeHttpUrl(target);
    if (!target || !normalized) return null;
    if (signature && verifySignedValue(clickSigPayload(logId, target), signature)) {
      return { url: normalized, mode: 'redirect' };
    }

    const log = await prisma.emailLog.findUnique({
      where: { id: logId },
      select: { queueId: true },
    });
    if (!log) return null;
    if (log.queueId) {
      const job = await prisma.emailQueue.findUnique({
        where: { id: log.queueId },
        select: { htmlBody: true },
      });
      const allowed = resolveAllowedClickTarget(target, job?.htmlBody);
      if (allowed) return { url: allowed, mode: 'redirect' };
    }
    return { url: normalized, mode: 'confirm' };
  }

  /**
   * Unsubscribe footer + headers for a lead.
   * - With a valid public HTTPS PUBLIC_BACKEND_URL: signed one-click link (RFC 8058 headers).
   * - Otherwise: mailto: List-Unsubscribe to the sender + "reply unsubscribe" instructions
   *   (no unreachable localhost / private / http URL is ever put into an email).
   */
  static async getUnsubscribeInfo(
    leadId: string,
    fromEmail?: string
  ): Promise<{
    url: string | null;
    html: string;
    text: string;
    headers: Record<string, string>;
  }> {
    const baseUrl = this.getEmailTrackingBaseUrl();
    if (!baseUrl) {
      const mailto = fromEmail
        ? `mailto:${fromEmail}?subject=${encodeURIComponent('unsubscribe')}`
        : null;
      return {
        url: null,
        html: `<p style="margin-top:24px;font-size:12px;color:#888888;">If you'd prefer not to receive these emails, reply with "unsubscribe" and you won't be contacted again.</p>`,
        text: `\n\n--\nIf you'd prefer not to receive these emails, reply with "unsubscribe".`,
        headers: mailto ? { 'List-Unsubscribe': `<${mailto}>` } : {},
      };
    }
    const url = `${baseUrl}/api/tracking/unsubscribe/${encodeURIComponent(leadId)}?sig=${signValue(
      unsubscribeSigPayload(leadId)
    )}`;
    return {
      url,
      html: `<p style="margin-top:24px;font-size:12px;color:#888888;">If you'd prefer not to receive these emails, you can <a href="${url}" style="color:#888888;">unsubscribe</a>.</p>`,
      text: `\n\n--\nUnsubscribe: ${url}`,
      headers: {
        'List-Unsubscribe': `<${url}>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      },
    };
  }

  static verifyUnsubscribeSignature(leadId: string, signature: string | undefined): boolean {
    return (
      Boolean(signature) && verifySignedValue(unsubscribeSigPayload(leadId), signature as string)
    );
  }

  /** Mark the lead as unsubscribed (email outreach stops). Returns false if unknown lead. */
  static async unsubscribeLead(leadId: string): Promise<boolean> {
    const result = await prisma.lead.updateMany({
      where: { id: leadId },
      data: { status: 'UNSUBSCRIBED' },
    });
    if (result.count > 0) {
      // Stop any queued emails to this lead.
      await prisma.emailQueue.updateMany({
        where: { leadId, status: 'PENDING' },
        data: { status: 'CANCELLED', errorMessage: 'Recipient unsubscribed' },
      });
    }
    return result.count > 0;
  }

  /**
   * Base URL for links embedded in outgoing emails, or null when tracking must be off.
   * Only a valid PUBLIC HTTPS PUBLIC_BACKEND_URL qualifies — never localhost, private IPs,
   * plain HTTP or an auto-detected tunnel.
   */
  static getEmailTrackingBaseUrl(): string | null {
    const result = validatePublicHttpsBaseUrl(process.env.PUBLIC_BACKEND_URL);
    return result.ok ? result.url : null;
  }

  /** Human-readable tracking status (used for the startup warning and the UI notice). */
  static getEmailTrackingStatus(): { enabled: boolean; reason: string | null } {
    const result = validatePublicHttpsBaseUrl(process.env.PUBLIC_BACKEND_URL);
    return result.ok ? { enabled: true, reason: null } : { enabled: false, reason: result.reason };
  }

  /**
   * Single place that prepares an outgoing email body (campaign + one-to-one paths):
   * tracked links, pixel and HTTPS unsubscribe when a public URL is configured; otherwise the
   * original HTML untouched, no pixel, and the mailto: unsubscribe fallback.
   */
  static async decorateOutgoingEmail(opts: {
    html: string;
    text: string;
    logId: string;
    leadId: string;
    fromEmail: string;
  }): Promise<{
    html: string;
    text: string;
    headers: Record<string, string>;
    trackingEnabled: boolean;
  }> {
    const trackingEnabled = this.getEmailTrackingBaseUrl() !== null;
    const body = trackingEnabled ? await this.wrapLinksInHtml(opts.html, opts.logId) : opts.html;
    const pixel = trackingEnabled ? await this.getTrackingPixelHtml(opts.logId) : '';
    const unsubscribe = await this.getUnsubscribeInfo(opts.leadId, opts.fromEmail);
    return {
      html: `${body}${unsubscribe.html}${pixel ? `<br/><br/>${pixel}` : ''}`,
      text: `${opts.text}${unsubscribe.text}`,
      headers: unsubscribe.headers,
      trackingEnabled,
    };
  }

  static async getTrackingPixelHtml(logId: string): Promise<string> {
    const baseUrl = this.getEmailTrackingBaseUrl();
    if (!baseUrl) return '';
    const isNgrok = baseUrl.includes('ngrok');
    const queryParam = isNgrok ? '?ngrok-skip-browser-warning=true' : '';
    const trackingUrl = `${baseUrl}/api/tracking/open/${logId}.png${queryParam}`;
    return `<img src="${trackingUrl}" width="1" height="1" alt="" border="0" style="display:block!important;width:1px!important;height:1px!important;max-width:1px!important;max-height:1px!important;opacity:0.01!important;pointer-events:none;border:0!important;outline:none!important;margin:0!important;padding:0!important;" />`;
  }

  /**
   * Record that an email was opened by recipient
   */
  static async recordOpen(logId: string): Promise<boolean> {
    try {
      const cleanId = logId.replace(/\.png$/i, '');
      const log = await prisma.emailLog.findUnique({
        where: { id: cleanId },
      });

      if (!log) {
        return false;
      }

      // Update log to OPENED status and record openedAt timestamp
      await prisma.emailLog.update({
        where: { id: cleanId },
        data: {
          status: 'OPENED',
          openedAt: log.openedAt || new Date(),
        },
      });

      // Update recipient lead status to CONTACTED if currently NEW
      await prisma.lead
        .updateMany({ where: { id: log.leadId, status: 'NEW' }, data: { status: 'CONTACTED' } })
        .catch(() => {});

      return true;
    } catch (error) {
      console.error('[TrackingService] Error recording email open:', error);
      return false;
    }
  }

  /**
   * Wrap any links in the HTML body with smart tracking redirect URLs
   */
  static async wrapLinksInHtml(html: string, logId: string): Promise<string> {
    const baseUrl = this.getEmailTrackingBaseUrl();
    if (!baseUrl) return html; // links preserved exactly
    const isNgrok = baseUrl.includes('ngrok');
    const bypassParam = isNgrok ? '&ngrok-skip-browser-warning=true' : '';

    // Convert raw standalone URLs (e.g. https://... or http://...) into HTML links
    const autolinkedHtml = html.replace(
      /(?<!href=["'])(https?:\/\/[^\s<"'>]+)/gi,
      (match) => `<a href="${match}" target="_blank" rel="noopener noreferrer">${match}</a>`
    );

    // Replace all <a href="..."> with smart click tracking redirect
    const trackedHtml = autolinkedHtml.replace(
      /<a\s+([^>]*?)href=["']([^"']*)["']([^>]*?)>/gi,
      (match, prefix, originalUrl, suffix) => {
        if (
          !originalUrl ||
          originalUrl.startsWith('#') ||
          originalUrl.startsWith('mailto:') ||
          originalUrl.startsWith('tel:') ||
          originalUrl.includes('/api/tracking/')
        ) {
          return match;
        }

        const sig = signValue(clickSigPayload(logId, originalUrl));
        const trackingClickUrl = `${baseUrl}/api/tracking/click/${logId}?url=${encodeURIComponent(originalUrl)}&sig=${sig}${bypassParam}`;
        return `<a ${prefix}href="${trackingClickUrl}"${suffix}>`;
      }
    );

    return trackedHtml;
  }

  /**
   * Record that a recipient clicked a link in the email
   */
  static async recordClick(logId: string, _targetUrl?: string): Promise<boolean> {
    // A click is 100% verified proof that the email was opened and engaged with!
    return await this.recordOpen(logId);
  }
}
