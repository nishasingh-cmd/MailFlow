import 'dotenv/config';
import crypto from 'crypto';

/**
 * Legacy built-in key that earlier versions used when ENCRYPTION_KEY was unset.
 * It is kept ONLY as a decryption fallback so rows written before ENCRYPTION_KEY was
 * configured remain readable; they are re-encrypted with the real key on next save.
 */
const LEGACY_KEY_PHRASE = 'mailflow_default_secret_key_32b_phrase!';
const ALGORITHM = 'aes-256-gcm';

const derivedKeys = new Map<string, Buffer>();
function deriveKey(phrase: string): Buffer {
  let key = derivedKeys.get(phrase);
  if (!key) {
    key = crypto.scryptSync(phrase, 'salt', 32);
    derivedKeys.set(phrase, key);
  }
  return key;
}

/** Read at call time so tests / config can set it before first use. */
function primaryPhrase(): string {
  return process.env.ENCRYPTION_KEY || LEGACY_KEY_PHRASE;
}

function decryptionPhrases(): string[] {
  const primary = primaryPhrase();
  return primary === LEGACY_KEY_PHRASE ? [primary] : [primary, LEGACY_KEY_PHRASE];
}

export class DecryptionError extends Error {
  constructor() {
    super(
      'Stored credential could not be decrypted (ENCRYPTION_KEY changed or data corrupted). Please re-enter this credential.'
    );
    this.name = 'DecryptionError';
  }
}

export function encryptText(text: string): string {
  if (!text) return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, deriveKey(primaryPhrase()), iv);

  let encrypted = cipher.update(text, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const authTag = cipher.getAuthTag().toString('hex');

  // Return format: iv:authTag:encryptedData
  return `${iv.toString('hex')}:${authTag}:${encrypted}`;
}

const ENCRYPTED_FORMAT = /^[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]*$/i;

/** True if the value is in this module's iv:authTag:data format. */
export function isEncryptedValue(value: string): boolean {
  return ENCRYPTED_FORMAT.test(value);
}

/**
 * Decrypt a value produced by encryptText.
 * - Values not in the encrypted format are treated as legacy plaintext and returned unchanged.
 * - Encrypted values that no configured key can open throw DecryptionError
 *   (never silently return ciphertext, which would be sent to SMTP/Meta as a credential).
 */
export function decryptText(encryptedText: string): string {
  if (!encryptedText) return '';
  if (!isEncryptedValue(encryptedText)) return encryptedText;

  const [ivHex, authTagHex, encryptedHex] = encryptedText.split(':');
  for (const phrase of decryptionPhrases()) {
    try {
      const decipher = crypto.createDecipheriv(
        ALGORITHM,
        deriveKey(phrase),
        Buffer.from(ivHex, 'hex')
      );
      decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));
      let decrypted = decipher.update(encryptedHex, 'hex', 'utf8');
      decrypted += decipher.final('utf8');
      return decrypted;
    } catch {
      // try next key
    }
  }
  console.error('[crypto] Decryption failed with all configured keys.');
  throw new DecryptionError();
}

/** HMAC-SHA256 (hex) keyed from ENCRYPTION_KEY — used to sign public links (unsubscribe). */
export function signValue(value: string): string {
  return crypto
    .createHmac('sha256', deriveKey(`link-signing:${primaryPhrase()}`))
    .update(value)
    .digest('hex');
}

export function verifySignedValue(value: string, signature: string): boolean {
  const expected = Buffer.from(signValue(value), 'hex');
  const given = Buffer.from(signature || '', 'hex');
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

export { encryptText as encrypt, decryptText as decrypt };
