import net from 'net';
import { isPrivateAddress } from './safe-fetch';

/**
 * Validates the base URL used for links embedded in OUTGOING EMAILS (tracking pixel, click
 * redirects, unsubscribe). Recipients can only reach a public HTTPS address — localhost,
 * private / internal hosts and plain HTTP are rejected (they break links and look like
 * phishing to spam filters).
 * Note: hostnames are not DNS-resolved here; a public-looking name is trusted as configured.
 */
export function validatePublicHttpsBaseUrl(
  raw: string | null | undefined
): { ok: true; url: string } | { ok: false; reason: string } {
  const value = (raw || '').trim();
  if (!value) return { ok: false, reason: 'PUBLIC_BACKEND_URL is not set' };

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, reason: 'PUBLIC_BACKEND_URL is not a valid URL' };
  }
  if (url.protocol !== 'https:')
    return { ok: false, reason: 'PUBLIC_BACKEND_URL must use https://' };
  if (url.username || url.password)
    return { ok: false, reason: 'PUBLIC_BACKEND_URL must not contain credentials' };

  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const internalName =
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.lan') ||
    host.endsWith('.home.arpa') ||
    (!host.includes('.') && !net.isIP(host));
  if (internalName) return { ok: false, reason: `PUBLIC_BACKEND_URL host "${host}" is not public` };
  if (net.isIP(host) && isPrivateAddress(host)) {
    return { ok: false, reason: `PUBLIC_BACKEND_URL host "${host}" is a private/loopback address` };
  }

  return { ok: true, url: `${url.origin}${url.pathname.replace(/\/+$/, '')}` };
}
