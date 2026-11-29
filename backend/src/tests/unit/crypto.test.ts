import './setup-env';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  encryptText,
  decryptText,
  DecryptionError,
  signValue,
  verifySignedValue,
} from '../../utils/crypto';

test('crypto: round trip with legacy key (ENCRYPTION_KEY unset)', () => {
  process.env.ENCRYPTION_KEY = '';
  const enc = encryptText('smtp-password');
  assert.notEqual(enc, 'smtp-password');
  assert.equal(decryptText(enc), 'smtp-password');
});

test('crypto: data encrypted before ENCRYPTION_KEY was set stays readable after setting it', () => {
  process.env.ENCRYPTION_KEY = '';
  const legacy = encryptText('old-token');
  process.env.ENCRYPTION_KEY = 'a-new-strong-key-0123456789-abcdefghij';
  assert.equal(decryptText(legacy), 'old-token');
  const fresh = encryptText('new-token');
  assert.equal(decryptText(fresh), 'new-token');
});

test('crypto: wrong key throws instead of returning ciphertext', () => {
  process.env.ENCRYPTION_KEY = 'key-one-0123456789-0123456789-abcdef';
  const enc = encryptText('secret');
  process.env.ENCRYPTION_KEY = 'key-two-0123456789-0123456789-abcdef';
  assert.throws(() => decryptText(enc), DecryptionError);
  process.env.ENCRYPTION_KEY = '';
});

test('crypto: legacy plaintext values pass through unchanged', () => {
  assert.equal(decryptText('plain-legacy-password'), 'plain-legacy-password');
  assert.equal(decryptText(''), '');
});

test('crypto: link signatures verify and reject tampering', () => {
  const sig = signValue('lead_123');
  assert.equal(verifySignedValue('lead_123', sig), true);
  assert.equal(verifySignedValue('lead_124', sig), false);
  assert.equal(verifySignedValue('lead_123', 'deadbeef'), false);
  assert.equal(verifySignedValue('lead_123', ''), false);
});
