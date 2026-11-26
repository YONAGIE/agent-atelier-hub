import { webcrypto } from 'node:crypto';

const cryptoApi = globalThis.crypto || webcrypto;
const ENCODE = new TextEncoder();
const PBKDF2_ITERATIONS = 100_000;
const SALT_BYTES = 16;
const DERIVED_BITS = 256;
const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

export function hex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function fromHex(str) {
  const clean = String(str || '').trim();
  if (!clean || clean.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(clean)) return null;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function randomCode(prefix, segments = 2, segLen = 4) {
  const parts = [];
  for (let s = 0; s < segments; s += 1) {
    const bytes = cryptoApi.getRandomValues(new Uint8Array(segLen));
    parts.push(Array.from(bytes, (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join(''));
  }
  return `${prefix}-${parts.join('-')}`;
}

export function normalizeUsername(raw) {
  const value = String(raw || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{2,31}$/.test(value)) {
    throw Object.assign(
      new Error('账号需为 3~32 位小写字母、数字、点、下划线或短横线，且以字母或数字开头'),
      { status: 400 },
    );
  }
  return value;
}

export function validatePassword(raw) {
  const value = String(raw || '');
  if (value.length < 6 || value.length > 128) {
    throw Object.assign(new Error('密码长度需为 6~128 位'), { status: 400 });
  }
  return value;
}

function timingSafeEqualBytes(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

export async function hashPassword(password) {
  const valid = validatePassword(password);
  const salt = cryptoApi.getRandomValues(new Uint8Array(SALT_BYTES));
  const key = await cryptoApi.subtle.importKey('raw', ENCODE.encode(valid), 'PBKDF2', false, ['deriveBits']);
  const bits = await cryptoApi.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
    key,
    DERIVED_BITS,
  );
  return `pbkdf2_sha256$${PBKDF2_ITERATIONS}$${hex(salt)}$${hex(new Uint8Array(bits))}`;
}

export async function verifyPassword(password, storedHash) {
  if (typeof password !== 'string' || typeof storedHash !== 'string') return false;
  const parts = storedHash.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2_sha256') return false;
  const iterations = Number(parts[1]);
  const salt = fromHex(parts[2]);
  const expected = fromHex(parts[3]);
  if (!Number.isInteger(iterations) || iterations < 10_000 || iterations > 500_000 || !salt || !expected) {
    return false;
  }
  const key = await cryptoApi.subtle.importKey('raw', ENCODE.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await cryptoApi.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    key,
    expected.length * 8,
  );
  return timingSafeEqualBytes(new Uint8Array(bits), expected);
}
