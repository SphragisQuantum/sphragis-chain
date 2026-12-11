// The 24-word backup, and how it makes both keys. Only hashing is used: no elliptic-curve maths and no HD paths.
//
//   24 words = 256 random bits + an 8-bit check (the first byte of their SHA-256), 11 bits a word.
//   keys for generation g:
//     lattice seed (32 bytes) = SHA-512("Sphragis keys v1\nML-DSA-65\n"     || g as 4 bytes || entropy)[0..32]
//     hash seed    (48 bytes) = SHA-512("Sphragis keys v1\nSLH-DSA-128s\n"  || g as 4 bytes || entropy)[0..48]
//   Accounts II, III… (account 1, 2…) add "account n\n" after "Sphragis keys v1\n"; account I is exactly as above.
//   The address is always the address of generation 0. Generation 1, 2… are the keys after each key change,
//   so the same 24 words bring back every key the wallet has ever used. Works in a browser and in Node.
// A copy of the wallet app's phrase.js (wallet/app/core): the same words make the same keys in both. test/phrase.test.js checks it.
import { sha256, sha512 } from '../vendor/hashes/sha2.js';
import { concat, fromNumber, text, toHex, fromHex } from './bytes.js';
import { createKeys, keysAddress } from './payment.js';
import { WORDS } from './words.js';

export const ENTROPY_BYTES = 32;
export const PHRASE_WORDS = 24;
const INDEX = new Map(WORDS.map((word, i) => [word, i]));

export function newEntropy() {
  return crypto.getRandomValues(new Uint8Array(ENTROPY_BYTES));
}

export function entropyToPhrase(entropy) {
  if (!(entropy instanceof Uint8Array) || entropy.length !== ENTROPY_BYTES) throw new TypeError('The backup needs 32 random bytes.');
  const bits = [...entropy, sha256(entropy)[0]].map(byte => byte.toString(2).padStart(8, '0')).join('');
  return bits.match(/.{11}/g).map(chunk => WORDS[parseInt(chunk, 2)]).join(' ');
}

// Words may be typed in any case, with extra spaces, or as their first four letters.
export function normalisePhrase(input) {
  return String(input ?? '').toLowerCase().trim().split(/\s+/).filter(Boolean).map(word => {
    if (INDEX.has(word)) return word;
    if (word.length >= 4) {
      const found = WORDS.filter(known => known.startsWith(word.slice(0, 4)));
      if (found.length === 1 && found[0].startsWith(word)) return found[0];
    }
    return word;
  });
}

export function phraseToEntropy(input) {
  const words = normalisePhrase(input);
  if (words.length !== PHRASE_WORDS) throw new Error(`The backup has ${PHRASE_WORDS} words. This has ${words.length}.`);
  const unknown = words.findIndex(word => !INDEX.has(word));
  if (unknown >= 0) throw new Error(`Word ${unknown + 1}, “${words[unknown]}”, isn’t on the list of backup words.`);
  const bits = words.map(word => INDEX.get(word).toString(2).padStart(11, '0')).join('');
  const bytes = Uint8Array.from(bits.match(/.{8}/g), chunk => parseInt(chunk, 2));
  const entropy = bytes.subarray(0, ENTROPY_BYTES);
  if (sha256(entropy)[0] !== bytes[ENTROPY_BYTES]) throw new Error('These words don’t check out. One may be wrong or in the wrong place.');
  return Uint8Array.from(entropy);
}

export const checkPhrase = input => {
  try { phraseToEntropy(input); return ''; } catch (error) { return error.message; }
};

export const MAX_ACCOUNTS = 20;

export function seedsFor(entropy, generation = 0, account = 0) {
  if (!Number.isInteger(generation) || generation < 0 || generation > 0xffff) throw new RangeError('Key generation must be 0 to 65535.');
  if (!Number.isInteger(account) || account < 0 || account >= MAX_ACCOUNTS) throw new RangeError(`Accounts go from I to ${MAX_ACCOUNTS}.`);
  const g = fromNumber(generation, 4), a = account ? `account ${account}\n` : '';
  const full = sha512(concat(text(`Sphragis keys v1\n${a}ML-DSA-65\n`), g, entropy)), half = sha512(concat(text(`Sphragis keys v1\n${a}SLH-DSA-128s\n`), g, entropy));
  const seeds = { lattice: full.slice(0, 32), hash: half.slice(0, 48) };
  full.fill(0); half.fill(0);
  return seeds;
}

// The seeds are wiped once the keys are made, so only the keys stay in memory.
export function keysFor(entropy, generation = 0, account = 0) {
  const seeds = seedsFor(entropy, generation, account);
  try { return createKeys(seeds.lattice, seeds.hash); } finally { seeds.lattice.fill(0); seeds.hash.fill(0); }
}

// Zeroes the secret halves of a key pair, as far as JavaScript allows.
export function wipeKeys(keys) {
  for (const k of [keys?.lattice?.secretKey, keys?.hash?.secretKey]) if (k instanceof Uint8Array) k.fill(0);
}

// The address never changes, even after a key change: it comes from generation 0.
export const addressFor = (entropy, account = 0) => { const k = keysFor(entropy, 0, account); try { return keysAddress(k); } finally { wipeKeys(k); } };

export { toHex, fromHex };
