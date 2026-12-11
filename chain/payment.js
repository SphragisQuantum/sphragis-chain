// Payments and key changes: their one valid byte form, their two signatures, and the checks that need no blockchain.
// Every field has a fixed size, and the first byte says which form it is, so there is only one way to write each.
// Works in a browser too.
//
// 1  payment, keys included:     version | ML-DSA key 1952 | SLH-DSA key 32 | to 32 | amount 8 | fee 8 | counter 8 | expires 4
// 2  payment, keys on chain:     version | from 32 | to 32 | amount 8 | fee 8 | counter 8 | expires 4
// 3  key change, keys on chain:  version | from 32 | generation 4 | new ML-DSA key 1952 | new SLH-DSA key 32 | fee 8 | counter 8 | expires 4
// 4  key change, keys included:  version | ML-DSA key 1952 | SLH-DSA key 32 | generation 4 | new ML-DSA key | new SLH-DSA key | fee 8 | counter 8 | expires 4
//    then, for forms 1 to 4:     ML-DSA signature 3309 | SLH-DSA signature 7856
// 5  release from the reserve:   version | set 4 | deposit 36 | to 32 | amount 8 | fee 8 | expires 4
// 6  signer change:              version | set 4 | new keys 5 × (ML-DSA key 1952 | SLH-DSA key 32) | expires 4
//    then, for forms 5 and 6:    which 1 | 3 × (ML-DSA signature 3309 | SLH-DSA signature 7856)
//
// `expires` is the last block height it may go into (0: never expires). Both signatures cover a label, the network
// name and its genesis id, which commits to every consensus setting, so nothing signed works on another network.
//
// Forms 1 and 4 carry the keys, so the address is their fingerprint. Forms 2 and 3 name the address, and nodes check
// the signatures against the keys the chain keeps for it. An account's first payment stores its keys, and a key
// change replaces them while the address stays the same.
//
// Forms 5 and 6 come from the reserve's 5 signers, not from an account: no sender, no counter. Any 3 of them sign the
// bytes before `which`, and `which` (not signed) has a bit for each of the 3, so any 3 can be put together. A release
// creates coins for one vault `deposit` (its transaction hash 32 and log index 4); a signer change names set `set`.
import { sha256 } from '../vendor/hashes/sha2.js';
import { ml_dsa65 } from '../vendor/post-quantum/ml-dsa.js';
import { slh_dsa_sha2_128s } from '../vendor/post-quantum/slh-dsa.js';
import { decodeAddress, encodeAddress } from './address.js';
import { concat, fromHex, fromNumber, text, toHex, toNumber } from './bytes.js';
import { Refused } from './refused.js';
import { genesisOf } from './rules.js';

const LATTICE_KEY = 1952;
const HASH_KEY = 32;
const SIGNATURES = { latticeSignature: 3309, hashSignature: 7856 };
const keys = { latticeKey: LATTICE_KEY, hashKey: HASH_KEY };
const newKeys = { newLatticeKey: LATTICE_KEY, newHashKey: HASH_KEY };
const ends = { fee: 8, nonce: 8, expires: 4 };
const SIGNER_COUNT = 5;
const NEEDED = 3; // signers out of SIGNER_COUNT that sign a release or signer change
const PAIR = SIGNATURES.latticeSignature + SIGNATURES.hashSignature;

export const FORMS = {
  1: { kind: 'payment', label: 'Sphragis payment v1', fields: { version: 1, ...keys, to: 32, amount: 8, ...ends } },
  2: { kind: 'payment', label: 'Sphragis payment v2', fields: { version: 1, from: 32, to: 32, amount: 8, ...ends } },
  3: { kind: 'keyChange', label: 'Sphragis key change v1', fields: { version: 1, from: 32, generation: 4, ...newKeys, ...ends } },
  4: { kind: 'keyChange', label: 'Sphragis key change v1', fields: { version: 1, ...keys, generation: 4, ...newKeys, ...ends } },
  5: { kind: 'release', label: 'Sphragis release v1', fields: { version: 1, set: 4, deposit: 36, to: 32, amount: 8, fee: 8, expires: 4 }, signers: NEEDED },
  6: { kind: 'signerChange', label: 'Sphragis signer change v1', fields: { version: 1, set: 4, newSigners: SIGNER_COUNT * (LATTICE_KEY + HASH_KEY), expires: 4 }, signers: NEEDED },
};
for (const form of Object.values(FORMS)) {
  form.signed = Object.values(form.fields).reduce((sum, size) => sum + size);
  form.size = form.signed + (form.signers ? 1 + form.signers * PAIR : PAIR); // 33,589 for a release, 43,425 for a change
}

export const PAYMENT_SIZE = FORMS[1].size; // 13,210 bytes, keys included
export const SIGNED_SIZE = FORMS[1].signed;
export const SHORT_PAYMENT_SIZE = FORMS[2].size; // 11,258 bytes, keys on chain
export const MAX_PAYMENT_SIZE = Math.max(...Object.values(FORMS).map(form => form.size));
export const MIN_PAYMENT_SIZE = Math.min(...Object.values(FORMS).map(form => form.size));
export const sizeOf = version => (Object.hasOwn(FORMS, version) ? FORMS[version].size : undefined);

export function createKeys(latticeSeed, hashSeed) {
  return { lattice: ml_dsa65.keygen(latticeSeed), hash: slh_dsa_sha2_128s.keygen(hashSeed) };
}

export const addressOf = (latticeKey, hashKey) => encodeAddress(sha256(concat(text('Sphragis address v1\n'), latticeKey, hashKey)));
export const keysAddress = keys => addressOf(keys.lattice.publicKey, keys.hash.publicKey);

// Both signatures cover all of this. The label and network name stop a signature being used elsewhere.
const message = (label, signed, network) => concat(text(`${label}\n${network.name}\n`), fromHex(genesisOf(network), 32), signed);
// The exact bytes both signatures of `bytes` cover.
export const messageOf = (bytes, network) => message(FORMS[bytes[0]].label, bytes.subarray(0, FORMS[bytes[0]].signed), network);

const body = (version, parts) => concat(...Object.keys(FORMS[version].fields).map(name => parts[name]));
function sign(keys, version, parts, network) {
  const signed = body(version, parts);
  const covered = message(FORMS[version].label, signed, network);
  return concat(signed, ml_dsa65.sign(covered, keys.lattice.secretKey), slh_dsa_sha2_128s.sign(covered, keys.hash.secretKey));
}
const own = keys => ({ latticeKey: keys.lattice.publicKey, hashKey: keys.hash.publicKey });

// Without `from`, the payment carries both public keys (form 1): needed for an account's first payment.
// With `from`, it leaves them out (form 2): for an account whose keys the chain already keeps, or after a key change.
// `expires` is the last block it may go into, or 0 for never.
export function signPayment(keys, { to, amount, fee, nonce, from, expires = 0 }, network) {
  if (BigInt(amount) === 0n) throw new Refused('The amount must be more than zero.');
  const common = { to: decodeAddress(to), amount: fromNumber(amount, 8), fee: fromNumber(fee, 8), nonce: fromNumber(nonce, 8), expires: fromNumber(expires, 4) };
  return from === undefined
    ? sign(keys, 1, { version: [1], ...own(keys), ...common }, network)
    : sign(keys, 2, { version: [2], from: decodeAddress(from), ...common }, network);
}

// Swaps both keys for `next`, signed by both current keys. `generation` counts the key changes made before this one.
// Without `from`, it carries the current keys (form 4), for an account that never paid and is on its first keys.
export function signKeyChange(keys, { next, generation = 0, fee, nonce, from, expires = 0 }, network) {
  const common = {
    generation: fromNumber(generation, 4), newLatticeKey: next.lattice.publicKey, newHashKey: next.hash.publicKey,
    fee: fromNumber(fee, 8), nonce: fromNumber(nonce, 8), expires: fromNumber(expires, 4),
  };
  if (from === undefined && generation !== 0) throw new Refused('After a key change, the address must be named.');
  return from === undefined
    ? sign(keys, 4, { version: [4], ...own(keys), ...common }, network)
    : sign(keys, 3, { version: [3], from: decodeAddress(from), ...common }, network);
}

// The signed part of a release: what each signer signs with signAsSigner. `deposit.hash` is 64 hex digits.
export const releaseBody = ({ set, deposit: { hash, index }, to, amount, fee, expires = 0 }) => body(5, {
  version: [5], set: fromNumber(set, 4), deposit: concat(fromHex(hash, 32), fromNumber(index, 4)), to: decodeAddress(to),
  amount: fromNumber(amount, 8), fee: fromNumber(fee, 8), expires: fromNumber(expires, 4),
});
// The signed part of a signer change to set `set`. `signers` are 5 { lattice, hash } public keys.
export const signerChangeBody = ({ set, signers, expires = 0 }) => body(6, {
  version: [6], set: fromNumber(set, 4), newSigners: concat(...signers.flatMap(keys => [keys.lattice, keys.hash])), expires: fromNumber(expires, 4),
});

// One signer's two signatures over a release or signer change body.
export function signAsSigner(keys, signed, network) {
  const covered = message(FORMS[signed[0]].label, signed, network);
  return { lattice: ml_dsa65.sign(covered, keys.lattice.secretKey), hash: slh_dsa_sha2_128s.sign(covered, keys.hash.secretKey) };
}

// The whole release or signer change from its body and 3 signers' signatures, keyed by signer number (0 to 4).
export function assemble(signed, signatures) {
  const numbers = Object.keys(signatures).map(Number).sort((a, b) => a - b);
  if (numbers.length !== NEEDED || !numbers.every(i => Number.isInteger(i) && i >= 0 && i < SIGNER_COUNT)) {
    throw new Refused(`This needs the signatures of exactly ${NEEDED} signers, numbered 0 to ${SIGNER_COUNT - 1}.`);
  }
  const which = numbers.reduce((bits, i) => bits | (1 << i), 0);
  return concat(signed, [which], ...numbers.flatMap(i => [signatures[i].lattice, signatures[i].hash]));
}

export function decodePayment(bytes, network) {
  const wrong = reason => new Refused(reason, { cheat: true });
  const version = bytes[0];
  if (!Object.hasOwn(FORMS, version)) throw wrong(bytes.length ? 'This payment has an unknown version.' : 'This payment has the wrong size.');
  const form = FORMS[version];
  if (bytes.length !== form.size) throw wrong(`This kind of payment has a size of exactly ${form.size} bytes.`);
  const part = {};
  let at = 0;
  for (const [name, size] of Object.entries({ ...form.fields, ...(form.signers ? { which: 1 } : SIGNATURES) })) part[name] = bytes.subarray(at, (at += size));
  if (form.signers) return decodeSigned(bytes, form, part, at, network, wrong);
  const from = part.from ? encodeAddress(part.from) : addressOf(part.latticeKey, part.hashKey);
  const payment = {
    bytes,
    version,
    kind: form.kind,
    label: form.label,
    signedSize: form.signed,
    // Leaves out the signatures, so signing the same payment again gives the same id.
    id: toHex(sha256(message(form.label, bytes.subarray(0, form.signed), network))),
    from,
    to: part.to ? encodeAddress(part.to) : from, // a key change stays with its own account
    amount: part.amount ? toNumber(part.amount) : 0n,
    fee: toNumber(part.fee),
    nonce: toNumber(part.nonce),
    expires: Number(toNumber(part.expires)), // the last block it may go into, or 0 for never
    latticeKey: part.latticeKey, // only in forms 1 and 4
    hashKey: part.hashKey,
    latticeSignature: part.latticeSignature,
    hashSignature: part.hashSignature,
  };
  if (form.kind === 'payment' && payment.amount === 0n) throw wrong('The amount must be more than zero.');
  if (form.kind === 'keyChange') {
    payment.generation = Number(toNumber(part.generation));
    payment.newLatticeKey = part.newLatticeKey;
    payment.newHashKey = part.newHashKey;
    if (version === 4 && payment.generation !== 0) throw wrong('A key change that carries its keys must be the first one.');
    if (sameKeys({ lattice: part.newLatticeKey, hash: part.newHashKey }, carried(payment) ?? {})) throw wrong('A key change must bring new keys.');
  }
  return payment;
}

// Forms 5 and 6, from the bytes after `which` on.
function decodeSigned(bytes, form, part, at, network, wrong) {
  const bits = part.which[0];
  const which = [0, 1, 2, 3, 4].filter(i => bits & (1 << i));
  if (which.length !== NEEDED || bits >> SIGNER_COUNT) throw wrong(`This must name exactly ${NEEDED} of the ${SIGNER_COUNT} signers.`);
  const signatures = which.map((_, n) => {
    const start = at + n * PAIR;
    return { lattice: bytes.subarray(start, start + SIGNATURES.latticeSignature), hash: bytes.subarray(start + SIGNATURES.latticeSignature, start + PAIR) };
  });
  const payment = {
    bytes,
    version: bytes[0],
    kind: form.kind,
    label: form.label,
    signedSize: form.signed,
    id: toHex(sha256(message(form.label, bytes.subarray(0, form.signed), network))), // the same whichever 3 signed
    set: Number(toNumber(part.set)),
    which,
    signatures,
    expires: Number(toNumber(part.expires)),
  };
  if (form.kind === 'release') {
    payment.deposit = { hash: toHex(part.deposit.subarray(0, 32)), index: Number(toNumber(part.deposit.subarray(32))) };
    payment.to = encodeAddress(part.to);
    payment.amount = toNumber(part.amount);
    payment.fee = toNumber(part.fee);
    if (payment.amount === 0n) throw wrong('The amount must be more than zero.');
  } else {
    const size = LATTICE_KEY + HASH_KEY;
    payment.signers = Array.from({ length: SIGNER_COUNT }, (_, i) => {
      const key = part.newSigners.subarray(i * size, (i + 1) * size);
      return { lattice: key.subarray(0, LATTICE_KEY), hash: key.subarray(LATTICE_KEY) };
    });
    payment.amount = payment.fee = 0n;
    // Either half shared would let one secret count for two signers.
    const repeats = half => new Set(payment.signers.map(keys => toHex(keys[half]))).size !== SIGNER_COUNT;
    if (repeats('lattice') || repeats('hash')) throw wrong('The 5 new signers must all differ, in both keys.');
  }
  return payment;
}

// True only if all 6 signatures check against `signerSet[i]` ({ lattice, hash } public keys) for each signer i in `which`.
export function checkSigners(payment, network, signerSet) {
  const covered = covers(payment, network);
  return payment.which.every((i, n) => {
    const { lattice, hash } = payment.signatures[n];
    return valid(() => ml_dsa65.verify(lattice, covered, signerSet[i].lattice)) && valid(() => slh_dsa_sha2_128s.verify(hash, covered, signerSet[i].hash));
  });
}

// The public keys a payment carries itself, or undefined if the chain keeps them.
export const carried = payment => (payment.latticeKey ? { lattice: payment.latticeKey, hash: payment.hashKey } : undefined);

const equal = (a, b) => a?.length === b?.length && a.every((byte, i) => byte === b[i]);
export const sameKeys = (a, b) => equal(a.lattice, b.lattice) && equal(a.hash, b.hash);

const valid = check => {
  try {
    return check() === true;
  } catch {
    return false; // the library throws on some malformed keys
  }
};
const covers = (payment, network) => message(payment.label, payment.bytes.subarray(0, payment.signedSize), network);
// `keys` are { lattice, hash } public keys. Forms 1 and 4 bring their own; for 2 and 3, pass the keys the chain keeps.
export const checkLattice = (payment, network, keys = carried(payment)) =>
  valid(() => ml_dsa65.verify(payment.latticeSignature, covers(payment, network), keys.lattice));
export const checkHash = (payment, network, keys = carried(payment)) =>
  valid(() => slh_dsa_sha2_128s.verify(payment.hashSignature, covers(payment, network), keys.hash));

// True only if both signatures are valid. There is no other way to allow a payment.
export const checkSignatures = (payment, network, keys) => checkLattice(payment, network, keys) && checkHash(payment, network, keys);

// Reads the payments in a block body, one after another.
export function decodePayments(body, network) {
  const payments = [];
  for (let at = 0; at < body.length;) {
    const size = sizeOf(body[at]);
    if (!size || at + size > body.length) throw new Refused('A payment in this block has an unknown version or the wrong size.', { cheat: true });
    payments.push(decodePayment(body.subarray(at, at + size), network));
    at += size;
  }
  return payments;
}
