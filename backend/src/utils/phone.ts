/**
 * Phone matching for inbound WhatsApp messages. Meta sends `from` as full international
 * digits (e.g. 919876543210). Lead phones may be stored with or without country code.
 */
export function phoneDigits(raw: string | null | undefined): string {
  // Strips formatting, the "00" international prefix and national trunk "0" prefixes.
  return (raw || '').replace(/[^\d]/g, '').replace(/^0+/, '');
}

/**
 * True if the two numbers refer to the same subscriber.
 * - If both include enough digits to carry a country code (>= 11), they must match exactly.
 * - Otherwise the shorter (national, >= 7 digits) must equal the tail of the longer.
 */
export function phonesMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  const da = phoneDigits(a);
  const db = phoneDigits(b);
  if (da.length < 7 || db.length < 7) return false;
  if (da === db) return true;
  if (da.length >= 11 && db.length >= 11) return false;
  const [shorter, longer] = da.length <= db.length ? [da, db] : [db, da];
  return longer.endsWith(shorter);
}
