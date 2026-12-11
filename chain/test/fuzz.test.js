// Malformed input must never crash a node: every parser either reads it or refuses it with a Refused error.
// Inputs come from a seeded random generator, so a failure can be repeated exactly.
import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeBlock, decodeHeader, HEADER_SIZE } from '../block.js';
import { concat } from '../bytes.js';
import { checkHash, checkLattice, checkSignatures, decodePayment, decodePayments, FORMS } from '../payment.js';
import { Queue } from '../queue.js';
import { Refused } from '../refused.js';
import { NETWORKS, REWARD_WAIT } from '../rules.js';
import { changeKeys, makeBlock, mine, mineMany, network, newChain, pay, payShort, person } from './helpers.js';

const ana = person('ana');
const ben = person('ben');
const cat = person('cat');
const next = person('ana, second keys');
const keysOf = who => ({ lattice: who.keys.lattice.publicKey, hash: who.keys.hash.publicKey });

// A small seeded generator (mulberry32).
function random(seed) {
  let a = seed >>> 0;
  return (max = 2 ** 32) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (((t ^ (t >>> 14)) >>> 0) % max);
  };
}

// Damages bytes in one of several ways: flipped bits, cut, grown, a wrong version, random bytes, or nothing at all.
function damage(bytes, next) {
  const copy = Uint8Array.from(bytes);
  switch (next(7)) {
    case 0: for (let i = 1 + next(4); i > 0; i--) copy[next(copy.length)] ^= 1 << next(8); return copy;
    case 1: return copy.subarray(0, next(copy.length));
    case 2: return concat(copy, Uint8Array.from({ length: 1 + next(64) }, () => next(256)));
    case 3: copy[0] = next(256); return copy;
    case 4: return Uint8Array.from({ length: next(16_000) }, () => next(256));
    case 5: return new Uint8Array(0);
    default: return copy;
  }
}

// Runs `action`; anything thrown must be a Refused, written for people.
function onlyRefused(action, what) {
  try {
    return action();
  } catch (error) {
    assert.ok(error instanceof Refused, `${what}: threw ${error?.stack ?? error}`);
    assert.ok(error.message.length > 10);
    return undefined;
  }
}

const samples = [pay(ana, ben), payShort(ana, ben), changeKeys(ana, next), changeKeys(ana, next, { short: false })];

test('damaged payments of every form are read or refused, never crash, and never keep valid signatures', () => {
  const next = random(1);
  for (let round = 0; round < 400; round++) {
    const original = samples[round % samples.length];
    const bytes = damage(original, next);
    const payment = onlyRefused(() => decodePayment(bytes, network), `round ${round}`);
    if (!payment) continue;
    const same = bytes.length === original.length && bytes.every((byte, i) => byte === original[i]);
    // Checking never throws, with the right keys, the wrong keys or none.
    for (const keys of [undefined, keysOf(ana), keysOf(ben), { lattice: new Uint8Array(3), hash: new Uint8Array(0) }]) {
      assert.equal(typeof checkLattice(payment, network, keys), 'boolean');
      if (round % 8 === 0) assert.equal(typeof checkHash(payment, network, keys), 'boolean'); // the slow one, less often
    }
    if (!same && round % 4 === 0) assert.equal(checkSignatures(payment, network, keysOf(ana)), false, `round ${round}: damage kept valid signatures`);
  }
});

test('each form needs both signatures: breaking either one is refused', () => {
  for (const original of samples) {
    const payment = decodePayment(original, network);
    const keys = keysOf(ana);
    assert.equal(checkSignatures(payment, network, keys), true);
    const { signed, size } = FORMS[original[0]];
    for (const [at, which] of [[signed + 100, 'ML-DSA'], [size - 100, 'SLH-DSA']]) {
      const broken = Uint8Array.from(original);
      broken[at] ^= 1;
      const bad = decodePayment(broken, network);
      assert.equal(checkSignatures(bad, network, keys), false, `form ${original[0]}, ${which}`);
      assert.equal(checkLattice(bad, network, keys) && checkHash(bad, network, keys), false);
      assert.equal(which === 'ML-DSA' ? checkLattice(bad, network, keys) : checkHash(bad, network, keys), false, `${which} alone`);
      assert.equal(which === 'ML-DSA' ? checkHash(bad, network, keys) : checkLattice(bad, network, keys), true, 'the other one still holds');
    }
    // One signature swapped in from another payment.
    const other = decodePayment(samples.find(sample => sample[0] === original[0] && sample !== original) ?? pay(ana, cat), network);
    const mixed = concat(original.subarray(0, size - other.hashSignature.length), other.hashSignature);
    if (mixed.length === size) assert.equal(checkSignatures(decodePayment(mixed, network), network, keys), false);
  }
});

test('nothing signed for one network works on another, in any form', () => {
  for (const original of samples) {
    for (const [name, other] of Object.entries(NETWORKS).filter(([, net]) => net.name !== network.name)) {
      const payment = decodePayment(original, other);
      assert.equal(checkSignatures(payment, other, keysOf(ana)), false, `form ${original[0]} on ${name}`);
      assert.notEqual(payment.id, decodePayment(original, network).id);
    }
  }
  // And a chain on another network refuses them in a block.
  const chain = newChain({ network: NETWORKS.local });
  mine(chain, { miner: ana.address, time: NETWORKS.local.startTime + 1 });
  mineMany(chain, REWARD_WAIT);
  assert.throws(() => mine(chain, { payments: [pay(ana, ben)] }), /signature/);
});

test('damaged blocks and headers are read or refused, never crash, and never change the chain', () => {
  const chain = newChain();
  mine(chain, { miner: ana.address });
  mineMany(chain, REWARD_WAIT);
  mine(chain, { payments: [pay(ana, ben)] });
  const good = makeBlock(chain, { payments: [payShort(ana, ben, { nonce: 1n }), changeKeys(ana, next, { nonce: 2n })] });
  const tip = chain.tip;
  const rnd = random(2);
  for (let round = 0; round < 300; round++) {
    const bytes = damage(good, rnd);
    onlyRefused(() => decodeHeader(bytes.subarray(0, HEADER_SIZE)), 'header');
    onlyRefused(() => decodePayments(bytes.subarray(HEADER_SIZE), network), 'payments');
    onlyRefused(() => decodeBlock(bytes, network), 'block');
    const added = onlyRefused(() => chain.add(bytes), `round ${round}`);
    if (added && added.id !== decodeHeader(good.subarray(0, HEADER_SIZE)).id) assert.fail(`round ${round}: a damaged block was taken`);
    if (added) break; // the undamaged block went in
  }
  assert.ok(chain.tip === tip || chain.tip.id === decodeHeader(good.subarray(0, HEADER_SIZE)).id);
});

test('a double spend: the same counter on two branches counts once, on the branch with more work', () => {
  const chain = newChain();
  const queue = new Queue(chain);
  chain.onChange = ({ returned }) => queue.refresh(returned);
  mine(chain, { miner: ana.address });
  mineMany(chain, REWARD_WAIT);
  const fork = chain.tip;
  const toBen = pay(ana, ben, { amount: 9n * 10n ** 8n });
  const toCat = pay(ana, cat, { amount: 9n * 10n ** 8n });
  mine(chain, { payments: [toBen] });
  assert.throws(() => mine(chain, { payments: [toCat] }), /counter/); // not twice on one branch
  const rival = mine(chain, { parent: fork, payments: [toCat] });
  mine(chain, { parent: rival });
  assert.equal(chain.account(ben.address).balance, 0n);
  assert.equal(chain.account(cat.address).balance, 9n * 10n ** 8n);
  assert.equal(queue.size, 0, 'the losing payment uses a counter that is spent now, so it does not come back');
  assert.equal(chain.account(ana.address).nonce, 1n);
});

test('a deep reorganisation puts every balance back exactly', () => {
  const chain = newChain();
  mine(chain, { miner: ana.address });
  mineMany(chain, REWARD_WAIT);
  const fork = chain.tip;
  const before = [ana, ben].map(who => chain.account(who.address).balance);
  for (let nonce = 0n; nonce < 5n; nonce++) mine(chain, { payments: [pay(ana, ben, { nonce })] });
  let rival = fork;
  for (let i = 0; i < 6; i++) rival = mine(chain, { parent: rival, miner: cat.address });
  assert.equal(chain.tip, rival);
  assert.deepEqual([ana, ben].map(who => chain.account(who.address).balance), before);
  assert.equal(chain.account(ana.address).nonce, 0n);
  assert.equal(chain.history.has(ben.address), false);
});
