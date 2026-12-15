'use strict';

const crypto = require('node:crypto');
const { createQrSvg: generateQrSvg } = require('./qrEncoder');

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buffer) {
  let bits = '';
  for (let i = 0; i < buffer.length; i++) {
    bits += buffer[i].toString(2).padStart(8, '0');
  }
  let encoded = '';
  for (let i = 0; i < bits.length; i += 5) {
    const chunk = bits.slice(i, i + 5).padEnd(5, '0');
    encoded += BASE32_ALPHABET[parseInt(chunk, 2)];
  }
  return encoded;
}

function base32Decode(str) {
  let bits = '';
  const clean = (str || '').toUpperCase().replace(/[\s=-]/g, '');
  for (let i = 0; i < clean.length; i++) {
    const val = BASE32_ALPHABET.indexOf(clean[i]);
    if (val === -1) continue;
    bits += val.toString(2).padStart(5, '0');
  }
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    bytes.push(parseInt(bits.slice(i, i + 8), 2));
  }
  return Buffer.from(bytes);
}

function generateSecret(numBytes = 20) {
  const bytes = crypto.randomBytes(numBytes);
  return base32Encode(bytes);
}

function generateTotp(secret, time = Date.now()) {
  const counter = Math.floor(time / 30000);
  const buf = Buffer.alloc(8);
  buf.writeBigInt64BE(BigInt(counter));

  const key = base32Decode(secret);
  const hmac = crypto.createHmac('sha1', key).update(buf).digest();

  const offset = hmac[hmac.length - 1] & 0x0f;
  const code = (hmac.readUInt32BE(offset) & 0x7fffffff) % 1000000;
  return code.toString().padStart(6, '0');
}

/**
 * Validates a 6-digit TOTP code against a base32 secret.
 * Allows a drift window of +/- 2 time steps (60 seconds) to account for clock skew.
 *
 * @param {string} code   - 6-digit code entered by user
 * @param {string} secret - Base32 secret stored in database
 * @param {number} window - Step window allowance (default 2)
 * @returns {boolean}
 */
function verifyTotp(code, secret, window = 2) {
  if (!code || !secret) return false;
  const cleanCode = String(code).trim().replace(/\s+/g, '');
  if (!/^\d{6}$/.test(cleanCode)) return false;

  const now = Date.now();
  for (let step = -window; step <= window; step++) {
    const checkTime = now + step * 30000;
    if (generateTotp(secret, checkTime) === cleanCode) {
      return true;
    }
  }
  return false;
}

function getOtpAuthUrl(username, secret, issuer = 'Watch Desk') {
  const label = encodeURIComponent(`${issuer}:${username}`);
  const encIssuer = encodeURIComponent(issuer);
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encIssuer}&algorithm=SHA1&digits=6&period=30`;
}

module.exports = {
  base32Encode,
  base32Decode,
  generateSecret,
  generateTotp,
  verifyTotp,
  getOtpAuthUrl,
  generateQrSvg,
};
