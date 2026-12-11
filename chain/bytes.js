// Small helpers for turning values into bytes and back. Works in a browser too.

export const text = value => new TextEncoder().encode(value);

export function concat(...parts) {
  const all = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.length;
  }
  return all;
}

export const toHex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');

export function fromHex(hex, length) {
  if (typeof hex !== 'string' || !/^([0-9a-f]{2})*$/.test(hex)) throw new TypeError('This is not lowercase hex.');
  if (length !== undefined && hex.length !== length * 2) throw new TypeError(`Expected ${length} bytes.`);
  return Uint8Array.from({ length: hex.length / 2 }, (_, i) => parseInt(hex.slice(i * 2, i * 2 + 2), 16));
}

// A whole number as a fixed number of bytes, biggest part first.
export function fromNumber(value, length) {
  const number = BigInt(value);
  if (number < 0n || number >= 1n << BigInt(8 * length)) throw new RangeError('This number is too big or below zero.');
  return fromHex(number.toString(16).padStart(length * 2, '0'));
}

export function toNumber(bytes) {
  let number = 0n;
  for (const byte of bytes) number = (number << 8n) | BigInt(byte);
  return number;
}
