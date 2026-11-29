import crypto from 'crypto';

/**
 * Verify Meta's X-Hub-Signature-256 header ("sha256=<hex>") against the exact raw
 * request body bytes, for any of the candidate app secrets. Constant-time compare.
 */
export function verifyMetaSignature(
  rawBody: Buffer | undefined,
  signatureHeader: string | undefined,
  appSecrets: string[]
): boolean {
  if (!rawBody || !signatureHeader || !signatureHeader.startsWith('sha256=')) return false;
  const given = Buffer.from(signatureHeader.slice('sha256='.length), 'hex');
  if (given.length !== 32) return false;

  for (const secret of appSecrets) {
    if (!secret) continue;
    const expected = crypto.createHmac('sha256', secret).update(rawBody).digest();
    if (crypto.timingSafeEqual(given, expected)) return true;
  }
  return false;
}
