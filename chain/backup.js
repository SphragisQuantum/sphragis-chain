// The wallet backup: both keys, encrypted with the owner's password. Works in a browser too.
import { text, fromHex, toHex } from './bytes.js';

// Backup version 1: PBKDF2-SHA-256, then AES-256-GCM. Changing either needs a new version number.
const ITERATIONS = 600_000;
const MIN_PASSWORD = 16;
const LETTERS = 'abcdefghijkmnpqrstuvwxyz23456789';

/** A random 100-bit password, such as k7mw-x2pd-r9ha-4tqe-bn6y. */
export const suggestPassword = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(20)), byte => LETTERS[byte % 32]).join('').replace(/.{4}(?=.)/g, '$&-');

async function backupKey(password, salt, use) {
  const material = await crypto.subtle.importKey('raw', text(password.normalize('NFKC')), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: ITERATIONS }, material,
    { name: 'AES-GCM', length: 256 }, false, [use]);
}

export async function exportBackup(keys, password) {
  if (password.trim().length < MIN_PASSWORD) throw new Error(`Use a password of at least ${MIN_PASSWORD} characters.`);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = JSON.stringify(keys, (_, value) => (value instanceof Uint8Array ? toHex(value) : value));
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await backupKey(password, salt, 'encrypt'), text(plain));
  return JSON.stringify({ type: 'sphragis-backup', version: 1, salt: toHex(salt), iv: toHex(iv), data: toHex(new Uint8Array(data)) });
}

export async function importBackup(json, password) {
  let salt, iv, data;
  try {
    const backup = JSON.parse(json);
    if (backup.type !== 'sphragis-backup' || backup.version !== 1) throw new TypeError('Unknown type or version.');
    [salt, iv, data] = [fromHex(backup.salt, 16), fromHex(backup.iv, 12), fromHex(backup.data)];
  } catch (cause) {
    throw new Error("This is not a Sphragis backup this version can read.", { cause });
  }
  const key = await backupKey(password, salt, 'decrypt');
  let plain;
  try {
    plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, data);
  } catch (cause) {
    throw new Error('The password is wrong or the backup is damaged.', { cause });
  }
  return JSON.parse(new TextDecoder().decode(plain), (name, value) => (name === 'publicKey' || name === 'secretKey' ? fromHex(value) : value));
}
