/**
 * Pure helpers for campaign content and enqueue decisions (no DB access; unit-tested).
 */

export const SYNTHETIC_EMAIL_DOMAIN = '@internal.mailflow';

/** Leads imported without an email get a placeholder address; it must never be emailed. */
export function isSyntheticEmail(email: string | null | undefined): boolean {
  return !email || email.toLowerCase().endsWith(SYNTHETIC_EMAIL_DOMAIN);
}

export function normalizeTemplateName(name?: string | null): string {
  if (!name) return 'cold_outreach';
  const clean = name.toLowerCase().replace(/[^a-z]/g, '');
  if (clean.includes('follow')) return 'follow_up';
  if (clean.includes('partner')) return 'partnership';
  if (clean.includes('demo')) return 'product_demo';
  if (clean.includes('custom')) return 'custom_template';
  return 'cold_outreach';
}

export interface DraftLike {
  template?: string | null;
  subject?: string | null;
  body?: string | null;
}

/**
 * The user-approved draft for this campaign's template, or null.
 * There is intentionally NO generic fallback: a lead without a draft must not be emailed.
 */
export function findCampaignDraft(
  campaignTemplateId: string | null | undefined,
  drafts: DraftLike[] | null | undefined
): { subject: string; body: string } | null {
  const wanted = normalizeTemplateName(campaignTemplateId);
  const match = (drafts || []).find(
    (d) => normalizeTemplateName(d.template) === wanted && d.subject?.trim() && d.body?.trim()
  );
  return match ? { subject: match.subject as string, body: match.body as string } : null;
}

const HTML_TAG = /<\/?(p|br|div|a|table|span|strong|em|b|i|ul|ol|li|h[1-6]|img|html|body)\b/i;

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Plain-text drafts are escaped and their line breaks preserved; HTML drafts pass through. */
export function toEmailHtml(body: string): string {
  if (HTML_TAG.test(body)) return body;
  return escapeHtml(body).replace(/\r?\n/g, '<br>\n');
}

/** Plain-text alternative part derived from the HTML body. */
export function htmlToText(html: string): string {
  return html
    .replace(/<br\s*\/?>\s*\n?/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]*>?/gm, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .trim();
}

export interface ExistingQueueJob {
  leadId: string;
  status: string;
}

/**
 * Campaign (re)launch idempotency for WhatsApp: a lead that already has any job for this
 * campaign (pending, processing, sent or failed) is NOT queued again. Failed jobs are
 * retried only via the explicit Retry action; cancelled jobs are re-activated separately.
 */
export function leadsToEnqueueForCampaign<T extends { id: string }>(
  leads: T[],
  existingJobs: ExistingQueueJob[]
): T[] {
  const alreadyHandled = new Set(
    existingJobs.filter((j) => j.status !== 'CANCELLED').map((j) => j.leadId)
  );
  return leads.filter((l) => !alreadyHandled.has(l.id));
}
