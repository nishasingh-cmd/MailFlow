import './setup-env';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import { verifyMetaSignature } from '../../utils/meta-signature';
import { isPrivateAddress, assertPublicHttpUrl, UnsafeUrlError } from '../../utils/safe-fetch';
import { phonesMatch } from '../../utils/phone';
import { resolveAllowedClickTarget } from '../../utils/click-target';

const sign = (body: string, secret: string) =>
  'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');

test('meta signature: valid raw-body signature accepted', () => {
  const body = '{"object":"whatsapp_business_account","entry":[{"text":"h\\u00e9llo"}]}';
  assert.equal(verifyMetaSignature(Buffer.from(body), sign(body, 's1'), ['s1']), true);
});

test('meta signature: accepts any configured secret, rejects wrong/missing/malformed', () => {
  const body = '{"a":1}';
  const raw = Buffer.from(body);
  assert.equal(verifyMetaSignature(raw, sign(body, 's2'), ['s1', 's2']), true);
  assert.equal(verifyMetaSignature(raw, sign(body, 'evil'), ['s1']), false);
  assert.equal(verifyMetaSignature(raw, undefined, ['s1']), false);
  assert.equal(verifyMetaSignature(raw, 'sha256=abcd', ['s1']), false);
  assert.equal(verifyMetaSignature(undefined, sign(body, 's1'), ['s1']), false);
  // signature over a re-serialized body must not validate a different raw body
  assert.equal(verifyMetaSignature(Buffer.from('{"a": 1}'), sign(body, 's1'), ['s1']), false);
});

test('ssrf: private / loopback / link-local / metadata addresses are blocked', () => {
  for (const ip of [
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.0.110',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '::1',
    'fe80::1',
    'fc00::1',
    '::ffff:127.0.0.1',
  ]) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '172.32.0.1', '1.1.1.1', '2606:4700:4700::1111']) {
    assert.equal(isPrivateAddress(ip), false, ip);
  }
});

test('ssrf: unsafe URLs rejected without network access', async () => {
  for (const url of [
    'http://localhost:3001/api',
    'http://127.0.0.1/',
    'http://169.254.169.254/latest/meta-data',
    'http://[::1]/',
    'file:///etc/passwd',
    'ftp://example.com',
    'http://user:pass@8.8.8.8/',
    'http://8.8.8.8:4040/api/tunnels',
    'not a url',
  ]) {
    await assert.rejects(assertPublicHttpUrl(url), UnsafeUrlError, url);
  }
  await assert.doesNotReject(assertPublicHttpUrl('https://8.8.8.8/'));
});

test('phone matching: same subscriber with/without country code', () => {
  assert.equal(phonesMatch('919876543210', '9876543210'), true);
  assert.equal(phonesMatch('+91 98765-43210', '919876543210'), true);
  assert.equal(phonesMatch('919876543210', '09876543210'), true);
  assert.equal(phonesMatch('14155550123', '(415) 555-0123'), true);
});

test('phone matching: different country codes / numbers do not match', () => {
  assert.equal(phonesMatch('919876543210', '449876543210'), false);
  assert.equal(phonesMatch('919876543210', '919876543211'), false);
  assert.equal(phonesMatch('', '919876543210'), false);
  assert.equal(phonesMatch('123', '123'), false);
});

test('click redirect: only URLs present in the sent email are allowed', () => {
  const html =
    '<p>See <a href="https://acme.com/pricing?a=1&amp;b=2">pricing</a> or https://docs.acme.com</p>';
  assert.equal(
    resolveAllowedClickTarget('https://acme.com/pricing?a=1&amp;b=2', html),
    'https://acme.com/pricing?a=1&b=2'
  );
  assert.equal(
    resolveAllowedClickTarget('https://acme.com/pricing?a=1&b=2', html),
    'https://acme.com/pricing?a=1&b=2'
  );
  assert.equal(resolveAllowedClickTarget('https://docs.acme.com', html), 'https://docs.acme.com/');
  assert.equal(resolveAllowedClickTarget('https://evil.example/phish', html), null);
  assert.equal(resolveAllowedClickTarget(undefined, html), null);
  assert.equal(resolveAllowedClickTarget('https://acme.com/pricing', null), null);
});

test('click redirect: non-http schemes refused even if present in body', () => {
  const html = '<a href="javascript:alert(1)">x</a>';
  assert.equal(resolveAllowedClickTarget('javascript:alert(1)', html), null);
});
