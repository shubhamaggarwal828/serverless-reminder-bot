import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  isAllowedTelegramIp,
  isIpInCidr,
  verifyDiscordSignature,
  verifyTelegramSecret,
} from '../src/auth.mjs';

test('verifyTelegramSecret validates case-insensitive header with constant-time compare', () => {
  assert.equal(
    verifyTelegramSecret({ 'X-Telegram-Bot-Api-Secret-Token': 'my-secret' }, 'my-secret'),
    true
  );
  assert.equal(
    verifyTelegramSecret({ 'x-telegram-bot-api-secret-token': 'wrong' }, 'my-secret'),
    false
  );
  assert.equal(verifyTelegramSecret({}, 'my-secret'), false);
});

test('verifyDiscordSignature verifies Ed25519 signatures and rejects tampering', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const spkiDer = publicKey.export({ format: 'der', type: 'spki' });
  // Raw 32-byte Ed25519 public key sits at the end of the 44-byte SPKI DER encoding.
  const rawPublicKeyHex = spkiDer.subarray(12).toString('hex');

  const timestamp = '1700000000';
  const rawBody = JSON.stringify({ type: 1 });
  const signatureHex = crypto
    .sign(null, Buffer.from(timestamp + rawBody, 'utf8'), privateKey)
    .toString('hex');

  const headers = {
    'x-signature-ed25519': signatureHex,
    'x-signature-timestamp': timestamp,
  };

  assert.equal(verifyDiscordSignature(headers, rawBody, rawPublicKeyHex), true);
  assert.equal(verifyDiscordSignature(headers, '{"type":2}', rawPublicKeyHex), false);
  assert.equal(verifyDiscordSignature({}, rawBody, rawPublicKeyHex), false);
});

test('isAllowedTelegramIp allows official Telegram CIDRs and rejects arbitrary public IPs', () => {
  assert.equal(isIpInCidr('149.154.167.220', '149.154.160.0/20'), true);
  assert.equal(isAllowedTelegramIp('149.154.167.220'), true);
  assert.equal(isAllowedTelegramIp('91.108.4.5'), true);
  assert.equal(isAllowedTelegramIp('::ffff:91.108.7.254'), true);
  assert.equal(isAllowedTelegramIp('149.154.176.1'), false);
  assert.equal(isAllowedTelegramIp('8.8.8.8'), false);
  assert.equal(isAllowedTelegramIp(''), false);
});
