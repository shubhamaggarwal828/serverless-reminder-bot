import crypto from 'node:crypto';

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

// Official Telegram Bot API webhook IPv4 subnets
export const TELEGRAM_WEBHOOK_CIDRS = ['149.154.160.0/20', '91.108.4.0/22'];

function parseIpv4ToInt(ip) {
  if (typeof ip !== 'string') return null;
  const normalized = ip.trim().replace(/^::ffff:/i, '');
  const parts = normalized.split('.');
  if (parts.length !== 4) return null;

  let result = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const num = Number(part);
    if (num < 0 || num > 255) return null;
    result = ((result << 8) | num) >>> 0;
  }
  return result;
}

/**
 * Checks whether an IPv4 address belongs to an IPv4 CIDR block (e.g. 149.154.160.0/20).
 */
export function isIpInCidr(ip, cidr) {
  const ipInt = parseIpv4ToInt(ip);
  if (ipInt === null || typeof cidr !== 'string') return false;

  const [baseIp, prefixStr] = cidr.trim().split('/');
  const baseInt = parseIpv4ToInt(baseIp);
  const prefix = prefixStr === undefined ? 32 : Number(prefixStr);
  if (baseInt === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
    return false;
  }

  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

/**
 * Verifies the source IP belongs to one of Telegram's allowed webhook CIDRs.
 */
export function isAllowedTelegramIp(sourceIp, allowedCidrs = TELEGRAM_WEBHOOK_CIDRS) {
  if (!Array.isArray(allowedCidrs) || allowedCidrs.length === 0) {
    return false;
  }
  return allowedCidrs.some((cidr) => isIpInCidr(sourceIp, cidr));
}

/**
 * Case-insensitive HTTP header lookup.
 */
export function getHeader(headers, name) {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      return Array.isArray(v) ? v[0] : v;
    }
  }
  return undefined;
}

/**
 * Constant-time UTF-8 string comparison.
 */
export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Verifies Telegram's X-Telegram-Bot-Api-Secret-Token header.
 */
export function verifyTelegramSecret(headers, expectedSecret) {
  if (!expectedSecret) return false;
  const received = getHeader(headers, 'x-telegram-bot-api-secret-token');
  return safeEqual(received, expectedSecret);
}

/**
 * Verifies Discord's Ed25519 signature over timestamp + rawBody using built-in Node crypto.
 */
export function verifyDiscordSignature(headers, rawBody, publicKeyHex) {
  if (!publicKeyHex || typeof rawBody !== 'string') return false;

  const signatureHex = getHeader(headers, 'x-signature-ed25519');
  const timestamp = getHeader(headers, 'x-signature-timestamp');
  if (!signatureHex || !timestamp) return false;

  try {
    const rawKey = Buffer.from(publicKeyHex, 'hex');
    if (rawKey.length !== 32) return false;

    const derKey = Buffer.concat([ED25519_SPKI_PREFIX, rawKey]);
    const keyObject = crypto.createPublicKey({ key: derKey, format: 'der', type: 'spki' });
    const message = Buffer.from(timestamp + rawBody, 'utf8');
    const signature = Buffer.from(signatureHex, 'hex');

    return crypto.verify(null, message, keyObject, signature);
  } catch {
    return false;
  }
}
