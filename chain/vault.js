// The wallet file: the 24-word secret locked with the owner's password, using scrypt and AES-256-GCM.
// It's the same format as the wallet app's (wallet/app/core/vault.js), so a file made here opens there and back.
// This copy uses Node's own scrypt, which is much faster than one written in JavaScript. What's inside the lock:
//   { kind: "phrase", entropy, generation }  a wallet made from 24 words (the usual kind)
//   { kind: "keys",   keys }                 an older wallet file, which only has the two keys
// The address sits outside the lock, so the wallet can show it and its balance without the password.
import { scrypt } from 'node:crypto';
import { promisify } from 'node:util';
import { fromHex, text, toHex } from './bytes.js';

export const VAULT_TYPE = 'sphragis-wallet';
export const VAULT_VERSION = 2;
export const MIN_PASSWORD = 16; // the app takes 12; new wallets made here ask for 16
// 128 MB of memory and about half a second, so each password guess is slow.
export const KDF = { N: 2 ** 17, r: 8, p: 1 };

const scryptAsync = promisify(scrypt);
async function aesKey(password, salt, { N, r, p }) {
  const raw = await scryptAsync(text(password.normalize('NFKC')), salt, 32, { N, r, p, maxmem: 2 ** 29 });
  try { return await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']); } finally { raw.fill(0); }
}

export function passwordProblem(password, least = MIN_PASSWORD) {
  if (typeof password !== 'string' || password.trim().length < least) return `Use a password of at least ${least} characters.`;
  if (/^(.)\1+$/.test(password)) return 'Use more than one kind of character.';
  return '';
}

const jsonOut = secret => JSON.stringify(secret, (_, value) => (value instanceof Uint8Array ? toHex(value) : value));
const label = address => text(`${VAULT_TYPE} v${VAULT_VERSION} ${address}`); // the address can't be swapped without the password failing

export async function lockVault({ address, secret, password, params = KDF, made = Date.now() }) {
  const problem = passwordProblem(password);
  if (problem) throw new Error(problem);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: label(address) }, await aesKey(password, salt, params), text(jsonOut(secret)));
  return {
    type: VAULT_TYPE, version: VAULT_VERSION, address, made,
    kdf: { name: 'scrypt', N: params.N, r: params.r, p: params.p, salt: toHex(salt) },
    cipher: { name: 'aes-256-gcm', iv: toHex(iv) },
    data: toHex(new Uint8Array(data)),
  };
}

export const isVault = wallet => wallet?.type === VAULT_TYPE;

export function checkVault(vault) {
  if (!isVault(vault) || vault.version !== VAULT_VERSION || vault.kdf?.name !== 'scrypt' || vault.cipher?.name !== 'aes-256-gcm') {
    throw new Error('This isn’t a Sphragis wallet file this version can read.');
  }
  if (!/^0x[0-9a-f]{64}$/.test(vault.address)) throw new Error('This wallet file has a damaged address.');
  const { N, r, p } = vault.kdf;
  if (![N, r, p].every(Number.isInteger) || N < 2 ** 14 || N > 2 ** 20 || (N & (N - 1)) || r < 1 || r > 16 || p < 1 || p > 4) {
    throw new Error('This wallet file asks for settings this version won’t use.');
  }
  return vault;
}

export async function openVault(vault, password) {
  checkVault(vault);
  const { N, r, p, salt } = vault.kdf;
  const key = await aesKey(password, fromHex(salt, 16), { N, r, p });
  let plain;
  try {
    plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromHex(vault.cipher.iv, 12), additionalData: label(vault.address) }, key, fromHex(vault.data));
  } catch {
    throw new Error('The password is wrong, or the wallet file is damaged.');
  }
  const secret = JSON.parse(new TextDecoder().decode(plain));
  if (secret.kind === 'phrase') return { ...secret, entropy: fromHex(secret.entropy, 32) };
  if (secret.kind === 'keys') {
    const keys = JSON.parse(JSON.stringify(secret.keys), (name, value) => (name === 'publicKey' || name === 'secretKey' ? fromHex(value) : value));
    return { ...secret, keys };
  }
  throw new Error('This wallet file holds something this version can’t read.');
}
