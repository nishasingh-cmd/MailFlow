/**
 * Open-redirect protection for email click tracking.
 * A redirect target is allowed only if that exact URL appears in the email that was
 * actually sent for this log entry, and it resolves to an http(s) URL.
 * Returns the URL to redirect to, or null if the target must be refused.
 */
export function resolveAllowedClickTarget(
  target: string | undefined,
  sentHtmlBody: string | null | undefined
): string | null {
  if (!target || !sentHtmlBody) return null;

  const htmlDecodedBody = sentHtmlBody.replace(/&amp;/g, '&');
  const appearsInEmail = sentHtmlBody.includes(target) || htmlDecodedBody.includes(target);
  if (!appearsInEmail) return null;
  return normalizeHttpUrl(target);
}

/** Normalize to an absolute http(s) URL, or null for any other scheme / malformed input. */
export function normalizeHttpUrl(target: string | undefined): string | null {
  if (!target) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(target) ? target : `https://${target}`;
  let url: URL;
  try {
    url = new URL(withScheme.replace(/&amp;/g, '&'));
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  return url.toString();
}
