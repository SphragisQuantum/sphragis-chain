import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeBlock, encodeHeader, HEADER_SIZE, paymentsHash } from '../block.js';
import { encodeAddress } from '../address.js';
import { concat, toHex } from '../bytes.js';
import { assemble, checkSigners, decodePayment, decodePayments, FORMS, MAX_PAYMENT_SIZE, releaseBody, signAsSigner, signerChangeBody } from '../payment.js';
import { COIN, MAINNET_BLOCK_SIZES, MAINNET_RESERVE, makeNetwork, MAX_BLOCK_SIZE, maxBlockSize, mined, minFee, NETWORKS, restShare, rewardAt } from '../rules.js';
import { Queue } from '../queue.js';
import { Refused } from '../refused.js';
import { makeBlock, memoryStore, pay, release as makeRelease, mine, newChain, person, signerChange as makeChange } from './helpers.js';
import { NEXT_SIGNERS, publicKeys, reserveNetwork, SIGNERS } from './fixtures/signers.js';

test("today's genesis ids don't change", () => {
  assert.equal(NETWORKS.testnet.genesis, '868a6a5046c2bc772e8fa57154a2ddd20c6d2e867b65a1d30596d8eef283ec3e');
  assert.equal(NETWORKS.local.genesis, 'b7456c4371d345c66667a091adf42fc29ab513a681c4ba70264b7848a3810bd3');
  assert.equal(NETWORKS.instant.genesis, 'c0fac1b82cb194c45adb020212e028d346589f2c9a262633b9e7273d17de4870');
  assert.equal(NETWORKS.randomxLocal.genesis, '2d8dcd7ae9653b575ca47c4d211a6990d0bc11c7b6d9d5f0201acb90fa75f238');
});

test('the genesis covers every reserve number and every byte of the signers', () => {
  const base = reserveNetwork();
  assert.equal(base.genesis, reserveNetwork().genesis);
  assert.notEqual(base.genesis, makeNetwork('Sphragis reserve test', 'sphragis-reserve-test', 60, 1n, base.startTime).genesis);
  for (const [field, value] of Object.entries({ cap: base.reserve.cap + 1n, daily: base.reserve.daily + 1n, dailyBlocks: 11, window: 41, delay: 6, spread: 21 })) {
    assert.notEqual(reserveNetwork({ [field]: value }).genesis, base.genesis, field);
  }
  for (const which of [0, 4]) {
    for (const key of ['lattice', 'hash']) {
      for (const at of [0, key === 'lattice' ? 1951 : 31]) {
        const signers = publicKeys(SIGNERS);
        signers[which] = { ...signers[which], [key]: Uint8Array.from(signers[which][key]) };
        signers[which][key][at] ^= 1;
        assert.notEqual(reserveNetwork({ signers }).genesis, base.genesis, `signer ${which} ${key} byte ${at}`);
      }
    }
  }
  assert.equal(base.reserve.signers[0].lattice.length, 1952);
  assert.equal(base.reserve.signers[0].hash.length, 32);
});

test('a reserve needs 5 signers with keys of the right sizes', () => {
  const keys = publicKeys(SIGNERS);
  for (const signers of [keys.slice(0, 4), [...keys, keys[0]], [{ ...keys[0], lattice: keys[0].lattice.subarray(1) }, ...keys.slice(1)], [{ ...keys[0], hash: new Uint8Array(33) }, ...keys.slice(1)]]) {
    assert.throws(() => reserveNetwork({ signers }), /5 signers/);
  }
});

test('the mainnet numbers', () => {
  assert.deepEqual(MAINNET_RESERVE, { cap: 50_000_000_000_000_000n, daily: 200_000_000_000_000n, dailyBlocks: 1440, window: 1_051_200, delay: 1440, spread: 2_102_400 });
  assert.deepEqual(MAINNET_BLOCK_SIZES, [[1, 1_000_000], [525_601, 2_000_000], [1_051_201, 4_000_000]]);
  assert.equal(MAX_BLOCK_SIZE, 4_000_000);
});

test('the block size follows the schedule', () => {
  assert.equal(maxBlockSize(NETWORKS.instant, 5), 1_000_000);
  const growing = makeNetwork('Growing', 'sphragis-growing', 60, 1n, NETWORKS.instant.startTime, { blockSizes: MAINNET_BLOCK_SIZES });
  for (const [height, size] of [[1, 1_000_000], [525_600, 1_000_000], [525_601, 2_000_000], [1_051_200, 2_000_000], [1_051_201, 4_000_000]]) {
    assert.equal(maxBlockSize(growing, height), size, `height ${height}`);
  }
  assert.notEqual(growing.genesis, makeNetwork('Growing', 'sphragis-growing', 60, 1n, NETWORKS.instant.startTime).genesis);
  // the default schedule, written out, is the same network
  assert.equal(makeNetwork('Test', 'sphragis-instant', 60, 1n, NETWORKS.instant.startTime, { blockSizes: [[1, 1_000_000]] }).genesis, NETWORKS.instant.genesis);
});

test("a block may be as big as its height's size, and no bigger", () => {
  // an empty block is just its header, so sizes this small are enough to test with
  const network = makeNetwork('Tiny', 'sphragis-tiny', 60, 1n, NETWORKS.instant.startTime, { blockSizes: [[1, HEADER_SIZE], [3, HEADER_SIZE - 1]] });
  const block = height => concat(encodeHeader({ height, previous: '00'.repeat(32), payments: paymentsHash(new Uint8Array()), miner: encodeAddress(new Uint8Array(32)), time: 0, nonce: 0 }));
  assert.equal(decodeBlock(block(2), network).height, 2);
  assert.throws(() => decodeBlock(block(3), network), /wrong size/);
});

// --- Forms 5 and 6. Signing is slow, so each body is signed once and reused below. ---------------------------------
const network = reserveNetwork();
const deposit = { hash: 'ab'.repeat(32), index: 7 };
const to = encodeAddress(new Uint8Array(32).fill(9));
const release = releaseBody({ set: 0, deposit, to, amount: 50n * COIN, fee: 40_000n, expires: 30 });
const signed = Object.fromEntries([0, 1, 2, 3, 4].map(i => [i, signAsSigner(SIGNERS[i], release, network)]));
const pick = (from, numbers) => Object.fromEntries(numbers.map(i => [i, from[i]]));
const byNext = Object.fromEntries([0, 1, 2].map(i => [i, signAsSigner(NEXT_SIGNERS[i], release, network)]));
const change = signerChangeBody({ set: 1, signers: publicKeys(NEXT_SIGNERS) });
const changeSigned = Object.fromEntries([1, 3, 4].map(i => [i, signAsSigner(SIGNERS[i], change, network)]));
const signers = publicKeys(SIGNERS);
const withWhich = (bytes, which) => { const copy = Uint8Array.from(bytes); copy[FORMS[copy[0]].signed] = which; return copy; };

test('a release and a signer change have their exact sizes', () => {
  assert.deepEqual([FORMS[5].kind, FORMS[5].label, FORMS[5].size], ['release', 'Sphragis release v1', 33_589]);
  assert.deepEqual([FORMS[6].kind, FORMS[6].label, FORMS[6].size], ['signerChange', 'Sphragis signer change v1', 43_425]);
  assert.equal(MAX_PAYMENT_SIZE, 43_425);
  assert.equal(release.length, FORMS[5].signed);
  assert.equal(assemble(release, pick(signed, [0, 2, 4])).length, 33_589);
  assert.equal(assemble(change, changeSigned).length, 43_425);
});

test('a release signed by 3 of the 5 reads back and checks, and any 3 give the same id', () => {
  const bytes = assemble(release, pick(signed, [4, 0, 2])); // put in signer order whatever order they come in
  const payment = decodePayment(bytes, network);
  assert.equal(payment.kind, 'release');
  assert.equal(payment.version, 5);
  assert.equal(payment.set, 0);
  assert.deepEqual(payment.which, [0, 2, 4]);
  assert.deepEqual(payment.deposit, deposit);
  assert.equal(payment.to, to);
  assert.equal(payment.amount, 50n * COIN);
  assert.equal(payment.fee, 40_000n);
  assert.equal(payment.expires, 30);
  assert.equal(payment.from, undefined);
  assert.equal(payment.nonce, undefined);
  assert.deepEqual(payment.signatures[1], signed[2]);
  assert.equal(checkSigners(payment, network, signers), true);

  const other = decodePayment(assemble(release, pick(signed, [1, 2, 3])), network);
  assert.equal(other.id, payment.id);
  assert.equal(checkSigners(other, network, signers), true);
  // a block body reads releases like any payment
  assert.deepEqual(decodePayments(concat(bytes, other.bytes), network).map(p => p.which), [[0, 2, 4], [1, 2, 3]]);
});

test("a release fails with one changed byte, other signers' keys, or on another network", () => {
  const bytes = assemble(release, pick(signed, [0, 2, 4]));
  for (const at of [FORMS[5].signed + 1, bytes.length - 1, 10]) {
    const broken = Uint8Array.from(bytes);
    broken[at] ^= 1;
    assert.equal(checkSigners(decodePayment(broken, network), network, signers), false, `byte ${at}`);
  }
  const next = decodePayment(assemble(release, byNext), network);
  assert.equal(checkSigners(next, network, publicKeys(NEXT_SIGNERS)), true);
  assert.equal(checkSigners(next, network, signers), false);
  const elsewhere = reserveNetwork({ window: 41 });
  assert.equal(checkSigners(decodePayment(bytes, elsewhere), elsewhere, signers), false);
});

test('a release must name exactly 3 of the 5 signers and create coins', () => {
  const bytes = assemble(release, pick(signed, [0, 2, 4]));
  for (const which of [0b00011, 0b100011, 0b10000111, 0b01111, 0]) {
    assert.throws(() => decodePayment(withWhich(bytes, which), network), /exactly 3 of the 5/, `which ${which.toString(2)}`);
  }
  const nothing = releaseBody({ set: 0, deposit, to, amount: 0, fee: 40_000n });
  assert.throws(() => decodePayment(assemble(nothing, pick(signed, [0, 2, 4])), network), /more than zero/);
  assert.throws(() => assemble(release, pick(signed, [0, 2])), /3 signers/);
  assert.throws(() => assemble(release, signed), /3 signers/);
});

test('a signer change reads back with its 5 new keys, and they must all differ', () => {
  const payment = decodePayment(assemble(change, changeSigned), network);
  assert.equal(payment.kind, 'signerChange');
  assert.equal(payment.set, 1);
  assert.deepEqual(payment.which, [1, 3, 4]);
  assert.deepEqual(payment.signers, publicKeys(NEXT_SIGNERS));
  assert.deepEqual([payment.fee, payment.amount, payment.expires, payment.from, payment.nonce], [0n, 0n, 0, undefined, undefined]);
  assert.equal(checkSigners(payment, network, signers), true);
  assert.equal(checkSigners(payment, network, publicKeys(NEXT_SIGNERS)), false);

  const keys = publicKeys(NEXT_SIGNERS);
  for (const twice of [[keys[0], keys[1], keys[2], keys[3], keys[0]], [keys[0], { ...keys[1], hash: keys[0].hash }, ...keys.slice(2)], [keys[0], { ...keys[1], lattice: keys[0].lattice }, ...keys.slice(2)]]) {
    assert.throws(() => decodePayment(assemble(signerChangeBody({ set: 1, signers: twice }), changeSigned), network), /must all differ/);
  }
  // keys of the set in force may stay
  assert.equal(decodePayment(assemble(signerChangeBody({ set: 1, signers: [...signers.slice(0, 3), ...keys.slice(3)] }), changeSigned), network).set, 1);
});

test("a network without a reserve refuses releases and signer changes, in its queue and in blocks", () => {
  const chain = newChain(); // the instant network has no reserve
  const queue = new Queue(chain);
  for (const bytes of [assemble(release, pick(signed, [0, 2, 4])), assemble(change, changeSigned)]) {
    assert.throws(() => queue.add(bytes), error => error instanceof Refused && !error.cheat && /no reserve/.test(error.message));
    assert.throws(() => mine(chain, { payments: [bytes] }), error => error instanceof Refused && error.cheat && /no reserve/.test(error.message));
  }
  assert.equal(chain.tip.height, 0);
});

// --- The chain keeps the reserve. -----------------------------------------------------------------------------------
// The network allows 1,000 coins, 100 in any 10 blocks in a row, releases in blocks 1 to 40, and a change takes effect
// 5 blocks after its block. `total` coins are created by each release: its amount plus the lowest fee.
const FEE = minFee(FORMS[5].size);
const alice = person('alice').address;
// `extra` units on top of `total` coins; `expires` as for payments.
const releaseOf = (n, total, { set = 0, keys = SIGNERS, by, on = network, fee = FEE, extra = 0n, expires = 0 } = {}) =>
  makeRelease(keys, { set, deposit: { hash: n.toString(16).padStart(64, '0'), index: n }, to: alice, amount: total * COIN - fee + extra, fee, expires }, { by, on });
const A = releaseOf(1, 60n);
const B = releaseOf(2, 40n);
const C = releaseOf(3, 10n);
const bodyA = A.subarray(0, FORMS[5].signed);
const otherA = assemble(bodyA, { 0: decodePayment(A, network).signatures[0], 3: signAsSigner(SIGNERS[3], bodyA, network), 4: signAsSigner(SIGNERS[4], bodyA, network) }); // A by other signers
const lowFee = assemble(release, pick(signed, [0, 1, 2])); // 40,000 units, below the lowest fee
const K1 = assemble(change, changeSigned); // set 1: NEXT_SIGNERS
const N1 = releaseOf(5, 10n, { set: 1, keys: NEXT_SIGNERS });
const halfKeys = [...signers.slice(0, 3), ...publicKeys(NEXT_SIGNERS).slice(3)];
const K2 = makeChange(SIGNERS, { set: 1, signers: halfKeys }, { on: network }); // keeps signers 0 to 2
const kept = releaseBody({ set: 1, deposit: { hash: '06'.repeat(32), index: 6 }, to: alice, amount: COIN, fee: FEE });
const keptSigned = Object.fromEntries([0, 1, 2, 3].map(i => [i, signAsSigner(SIGNERS[i], kept, network)]));
const capped = reserveNetwork({ cap: 101n * COIN, daily: 1000n * COIN });
const F1 = releaseOf(7, 60n, { on: capped });
const F2 = releaseOf(8, 41n, { on: capped }); // with F1, the cap exactly
const F2over = releaseOf(8, 41n, { on: capped, extra: 1n }); // one unit over
const A59 = releaseOf(1, 59n); // A's deposit with another amount, so another id
const soon = releaseOf(9, 10n, { expires: 2 });
const backToFirst = makeChange(SIGNERS, { set: 2, signers }, { on: network }); // set 2, signed by the old set

const chainOn = (on = network) => newChain({ network: on });
const idOf = (chain, bytes) => decodeBlock(bytes, chain.network).id;
// A block with `payments` on the tip is refused as a cheat, marked broken, and changes nothing.
function refuses(chain, payments, pattern) {
  const tip = chain.tip;
  const before = { ...chain.reserve, deposits: [...chain.reserve.deposits] };
  const bytes = makeBlock(chain, { payments });
  assert.throws(() => chain.add(bytes), error => error instanceof Refused && error.cheat && pattern.test(error.message), String(pattern));
  assert.ok(chain.broken.has(idOf(chain, bytes)));
  assert.equal(chain.tip, tip);
  assert.deepEqual({ ...chain.reserve, deposits: [...chain.reserve.deposits] }, before);
}
const upTo = (chain, height) => { while (chain.tip.height < height) mine(chain); };

test('a release pays its coins to `to`, and its fee to the miner with the reward', () => {
  const chain = chainOn();
  const miner = person('reserve miner').address;
  const entry = mine(chain, { payments: [A], miner });
  const { id, amount, fee } = decodePayment(A, network);
  assert.equal(chain.account(alice).balance, amount);
  assert.equal(chain.account(miner).balance, rewardAt(network, 1) + fee);
  assert.equal(entry.released, 60n * COIN);
  assert.deepEqual(entry.payments, [{ id, kind: 'release', to: alice, amount, fee, deposit: { hash: '01'.padStart(64, '0'), index: 1 }, set: 0, expires: 0, height: 1 }]);
  assert.deepEqual(chain.history.get(alice), entry.payments);
  assert.equal(chain.payment(id), entry.payments[0]);
  assert.equal(chain.reserve.released, 60n * COIN);
  assert.deepEqual([...chain.reserve.deposits], ['01'.padStart(64, '0') + ':1']);
  assert.equal(chain.releasedSince(1), 60n * COIN);
  upTo(chain, 20); // the miner can spend it after the wait, like any reward
  assert.equal(chain.account(miner).spendable, rewardAt(network, 1) + fee);
});

test('a release must have the set in force, good signatures and the lowest fee', () => {
  const chain = chainOn();
  refuses(chain, [N1], /set 1.*set 0 is in force/);
  const bad = Uint8Array.from(A);
  bad[FORMS[5].signed + 1 + 100] ^= 1;
  refuses(chain, [bad], /signature/);
  refuses(chain, [assemble(release, byNext)], /fee/); // cheap rules come before signatures
  refuses(chain, [lowFee], /fee/);
  mine(chain, { payments: [A] });
});

test('a release may go into block `window`, not the one after', () => {
  const chain = chainOn();
  upTo(chain, 39);
  mine(chain, { payments: [A] });
  assert.equal(chain.tip.height, 40);
  refuses(chain, [B], /block 40/);
});

test('a deposit is released once: not twice in a block, nor again later, in any byte form', () => {
  const chain = chainOn();
  assert.equal(decodePayment(otherA, network).id, decodePayment(A, network).id);
  refuses(chain, [A, A], /released before/);
  refuses(chain, [A, otherA], /released before/);
  mine(chain, { payments: [A] });
  refuses(chain, [A], /released before/);
  refuses(chain, [otherA], /released before/);
  assert.notEqual(decodePayment(A59, network).id, decodePayment(A, network).id);
  refuses(chain, [A59], /released before/);
});

test('a release past its expiry block is refused', () => {
  const chain = chainOn();
  upTo(chain, 2);
  refuses(chain, [soon], /expired at block 2/);
});

test('a signer change needs good signatures of the set in force', () => {
  const chain = chainOn();
  const bad = Uint8Array.from(K1);
  bad[FORMS[6].signed + 1 + 100] ^= 1;
  refuses(chain, [bad], /signer change in this block has a bad signature/);
  mine(chain, { payments: [K1] });
  upTo(chain, 6); // NEXT_SIGNERS in force
  refuses(chain, [backToFirst], /signer change in this block has a bad signature/);
});

test('after a restart, the chain read from disk keeps the same reserve', () => {
  const chain = chainOn();
  mine(chain, { payments: [K1, A] });
  upTo(chain, 3); // the change still waits
  const reserveOf = chain => ({ ...chain.reserve, deposits: [...chain.reserve.deposits] });
  const again = newChain({ network, store: memoryStore(chain.store.saved) });
  assert.equal(again.tip.id, chain.tip.id);
  assert.deepEqual(reserveOf(again), reserveOf(chain));
  assert.equal(chain.reserve.waiting.at, 6);
  assert.equal(newChain().reserveAt(1), undefined); // no reserve on this network
});

test('the daily limit holds over any 10 blocks in a row, and the sum may reach it', () => {
  const chain = chainOn();
  mine(chain, { payments: [A, B] }); // 100 coins, the limit exactly
  assert.equal(chain.tip.released, 100n * COIN);
  refuses(chain, [C], /daily limit/);
  upTo(chain, 9);
  refuses(chain, [C], /daily limit/); // block 10: blocks 1 to 10 still hold A and B
  mine(chain);
  mine(chain, { payments: [C] }); // block 11: A and B left the 10 blocks
  assert.equal(chain.releasedSince(2), 10n * COIN);
  assert.equal(chain.reserve.released, 110n * COIN);
});

test('the cap holds over every release on the chain', () => {
  const chain = chainOn(capped);
  mine(chain, { payments: [F1] });
  refuses(chain, [F2over], /cap/);
  mine(chain, { payments: [F2] });
  assert.equal(chain.reserve.released, capped.reserve.cap);
});

test('a signer change: first in its block, one at a time, and the new set signs from its block + delay', () => {
  const chain = chainOn();
  refuses(chain, [A, K1], /first item/);
  refuses(chain, [K1, K1], /first item/);
  const entry = mine(chain, { payments: [K1] }); // block 1
  const hex = keys => keys.map(({ lattice, hash }) => ({ lattice: toHex(lattice), hash: toHex(hash), kept: false }));
  const { id } = decodePayment(K1, network);
  assert.deepEqual(entry.payments[0], { id, kind: 'signerChange', set: 1, signers: hex(publicKeys(NEXT_SIGNERS)), takesEffect: 6, height: 1 });
  assert.deepEqual(chain.reserve.waiting, { id, set: 1, signers: publicKeys(NEXT_SIGNERS), at: 6 });
  assert.deepEqual(chain.reserve.changes, [id]);
  assert.deepEqual([chain.reserve.set, chain.reserve.signers], [0, signers]);
  assert.deepEqual(chain.reserveAt(5), { set: 0, signers });
  assert.deepEqual(chain.reserveAt(6), { set: 1, signers: publicKeys(NEXT_SIGNERS) });
  refuses(chain, [K2], /waiting/);
  upTo(chain, 4);
  refuses(chain, [N1], /set 1, but set 0 is in force/); // block 5
  mine(chain, { payments: [C] }); // block 5: the old keys, the block before the change
  refuses(chain, [B], /set 0, but set 1 is in force/); // block 6
  mine(chain, { payments: [N1] });
  assert.deepEqual([chain.reserve.set, chain.reserve.signers, chain.reserve.waiting], [1, publicKeys(NEXT_SIGNERS), null]);
  assert.deepEqual(chain.reserveAt(3), { set: 0, signers });
  refuses(chain, [K2], /set 1, but the next set is 2/);
});

test('a change that keeps signers 0 to 2 leaves them able to sign, and not the keys it replaced', () => {
  const chain = chainOn();
  const entry = mine(chain, { payments: [K2] });
  assert.deepEqual(entry.payments[0].signers.map(keys => keys.kept), [true, true, true, false, false], 'which keys stayed and which are new');
  upTo(chain, 5);
  refuses(chain, [assemble(kept, pick(keptSigned, [0, 1, 3]))], /signature/);
  mine(chain, { payments: [assemble(kept, pick(keptSigned, [0, 1, 2]))] });
  assert.deepEqual(chain.reserve.signers, halfKeys);
});

test('a reorganisation takes releases and signer changes back, and the other branch may use the same deposit', () => {
  const chain = chainOn({ ...network, maxReorg: Infinity });
  const stateOf = () => ({
    reserve: { ...chain.reserve, deposits: [...chain.reserve.deposits] }, next: chain.reserveAt(chain.tip.height + 1),
    balance: chain.account(alice).balance, history: (chain.history.get(alice) ?? []).map(p => p.id),
  });
  const fork = mine(chain); // block 1
  const atFork = stateOf();
  mine(chain, { payments: [K1, A] }); // block 2: the change takes effect at 7
  upTo(chain, 6);
  const six = chain.tip;
  const atSix = stateOf();
  mine(chain, { payments: [N1] });
  assert.deepEqual([chain.reserve.set, chain.reserve.released, chain.reserve.deposits.size], [1, 70n * COIN, 2]);

  // back across the block where the change took effect, which held a release
  let side = mine(chain, { parent: six });
  side = mine(chain, { parent: side });
  assert.equal(chain.tip, side);
  assert.deepEqual([chain.reserve.set, chain.reserve.waiting, chain.reserve.released], [1, null, 60n * COIN]);
  assert.deepEqual([...chain.reserve.deposits], [atSix.reserve.deposits[0]]);
  assert.deepEqual([chain.account(alice).balance, chain.history.get(alice).map(p => p.id)], [atSix.balance, atSix.history]);

  // back across the release and the change
  side = fork;
  for (let i = 0; i < 8; i++) side = mine(chain, { parent: side });
  assert.equal(chain.tip, side);
  assert.deepEqual(stateOf(), atFork);
  assert.equal(chain.payment(decodePayment(A, network).id), undefined);
  assert.equal(chain.releasedSince(1), 0n);
  mine(chain, { payments: [A] });
  assert.equal(chain.account(alice).balance, decodePayment(A, network).amount);
});

test('after the window the rest is paid over the spread, in whole units, and `mined` counts it', () => {
  assert.equal(restShare(network, 40, 100n * COIN), 0n);
  assert.equal(restShare(network, 41, 100n * COIN), 45n * COIN);
  assert.equal(restShare(network, 60, 100n * COIN), 45n * COIN);
  assert.equal(restShare(network, 61, 100n * COIN), 0n);
  assert.equal(restShare(network, 41, 13n), (1000n * COIN - 13n - 7n) / 20n); // 7 units left over
  assert.equal(mined(network, 70, 13n), 70n * rewardAt(network, 1) + 1000n * COIN - 13n - 7n);
  assert.equal(mined(network, 50, 13n), 50n * rewardAt(network, 1) + 10n * restShare(network, 41, 13n));
  // a network without a reserve: as before, whatever `released` says
  assert.equal(restShare(NETWORKS.testnet, 41, 0n), 0n);
  assert.equal(mined(NETWORKS.testnet, 70, 5n), 70n * rewardAt(NETWORKS.testnet, 1));
  assert.equal(mined(NETWORKS.testnet, 70), mined(NETWORKS.testnet, 70, 0n));
});

// The rewards of blocks 1 to the tip of `chain`.
const rewards = chain => chain.best.slice(1).map(entry => entry.reward);
const sum = list => list.reduce((a, b) => a + b, 0n);

test('with halvings, as on the mainnet, the rewards still add up to `mined`: halvings before, inside and after the spread, then the tail', () => {
  // halvings at blocks 26, 51 (inside the spread, 41 to 60) and 76; from 101 on the tail of 1 coin
  const halving = { ...network, reward: { first: 10n * COIN, halving: 25, tail: COIN } };
  const chain = chainOn(halving);
  mine(chain); // block 1
  mine(chain, { payments: [A, B] }); // 100 coins released
  while (chain.tip.height < 110) mine(chain);
  const paid = rewards(chain);
  const { released } = chain.reserve;
  for (let h = 1; h <= 110; h++) assert.equal(sum(paid.slice(0, h)), mined(halving, h, released), `blocks 1 to ${h}`);
  const share = restShare(halving, 41, released);
  assert.deepEqual([paid[49], paid[50], paid[59], paid[60], paid[100]], [5n * COIN + share, 2n * COIN + COIN / 2n + share, 2n * COIN + COIN / 2n + share, 2n * COIN + COIN / 2n, COIN]);
});

test('blocks 41 to 60 pay the rest share on top of the reward, also after a reorganisation and a restart', () => {
  const chain = chainOn({ ...network, maxReorg: Infinity });
  const miner = person('spread miner').address;
  const plain = rewardAt(network, 1);
  const fork = mine(chain, { miner }); // block 1
  mine(chain, { payments: [A, B], miner }); // 100 coins released
  while (chain.tip.height < 70) mine(chain, { miner });
  const paid = rewards(chain);
  const seventy = chain.tip;
  assert.deepEqual([paid[39], paid[40], paid[59], paid[60]], [plain, plain + 45n * COIN, plain + 45n * COIN, plain]);
  assert.equal(sum(paid), mined(network, 70, chain.reserve.released));
  assert.equal(chain.account(miner).balance + chain.account(alice).balance, mined(network, 70, 100n * COIN) + 100n * COIN);

  // the same from disk
  const again = newChain({ network: chain.network, store: memoryStore(chain.store.saved) });
  assert.deepEqual(rewards(again), paid);

  // a branch without the releases, across the window: the whole cap is spread
  let side = fork;
  while (side.height < 71) side = mine(chain, { parent: side, miner });
  assert.equal(chain.tip, side);
  assert.deepEqual(rewards(chain).slice(40, 61), [...Array(20).fill(plain + 50n * COIN), plain]);
  assert.equal(sum(rewards(chain)), mined(network, 71, 0n));
  assert.equal(chain.account(miner).balance, mined(network, 71));

  // and back to the first branch
  let first = seventy;
  while (first.height < 72) first = mine(chain, { parent: first, miner });
  assert.equal(chain.tip, first);
  assert.deepEqual(rewards(chain).slice(0, 70), paid);
  assert.equal(chain.account(miner).balance + chain.account(alice).balance, mined(network, 72, 100n * COIN) + 100n * COIN);
});

test('units lost to rounding are never paid', () => {
  const chain = chainOn();
  mine(chain, { payments: [releaseOf(3, 10n, { extra: 13n })] }); // 10 coins and 13 units: 7 units left over
  upTo(chain, 61);
  assert.equal(chain.reserve.released, 10n * COIN + 13n);
  assert.equal(sum(rewards(chain)) - 61n * rewardAt(network, 1), 1000n * COIN - chain.reserve.released - 7n);
  assert.equal(sum(rewards(chain)), mined(network, 61, chain.reserve.released));
});

// --- The queue and the miner. ----------------------------------------------------------------------------------------
const idOfPayment = bytes => decodePayment(bytes, network).id;
const depositOf = bytes => { const { deposit } = decodePayment(bytes, network); return `${deposit.hash}:${deposit.index}`; };
function queueOn(on = network) {
  const chain = chainOn(on);
  const queue = new Queue(chain);
  chain.onChange = ({ returned }) => queue.refresh(returned);
  return { chain, queue };
}
// Mines the block `pick()` makes, as the miner does. chain.add throws if the node refuses its own block.
const mineQueue = (chain, queue, options) => mine(chain, { payments: queue.pick().map(payment => payment.bytes), ...options });
const waiting = queue => [queue.signerChange, ...queue.releases.values()].filter(Boolean).map(payment => payment.id);
const refusedBy = (queue, bytes, pattern) => assert.throws(() => queue.add(bytes), error => error instanceof Refused && !error.cheat && pattern.test(error.message), String(pattern));

test('a queued release goes into the next mined block, after a waiting signer change', () => {
  const { chain, queue } = queueOn();
  queue.add(A);
  queue.add(K1);
  assert.deepEqual(queue.pick().map(payment => payment.id), [idOfPayment(K1), idOfPayment(A)]);
  assert.equal(queue.releases.get(depositOf(A)).id, idOfPayment(A));
  refusedBy(queue, K2, /signer change is already waiting/);
  const entry = mineQueue(chain, queue);
  assert.deepEqual(entry.payments.map(payment => payment.id), [idOfPayment(K1), idOfPayment(A)]);
  assert.deepEqual(waiting(queue), []);
  refusedBy(queue, K2, /already waiting to take effect/); // now on the chain
  refusedBy(queue, A, /already sent/);
});

test('a deposit is queued once, and not after the chain released it', () => {
  const { chain, queue } = queueOn();
  queue.add(A);
  refusedBy(queue, otherA, /already sent/); // the same id in other bytes
  refusedBy(queue, A59, /release of this deposit is waiting/);
  const bad = Uint8Array.from(B);
  bad[FORMS[5].signed + 1 + 100] ^= 1;
  assert.throws(() => queue.add(bad), error => error.badSignature && !error.cheat);
  queue.add(B); // a bad copy doesn't block the good one
  // A block from elsewhere releases A's deposit as A59: A leaves the queue, B stays
  mine(chain, { payments: [A59] });
  assert.deepEqual(waiting(queue), [idOfPayment(B)]);
  refusedBy(queue, A, /released before/);
  refusedBy(queue, otherA, /released before/);
  mineQueue(chain, queue);
  refusedBy(queue, B, /already sent/);
});

test('the queue keeps the daily limit and the cap, counting what waits', () => {
  const { chain, queue } = queueOn();
  queue.add(A);
  queue.add(B); // 100 coins: the limit exactly
  refusedBy(queue, C, /daily limit/);
  // even if the queue held more than one block may release, pick keeps the block within the limit
  queue.releases.set(depositOf(C), decodePayment(C, network));
  const picked = queue.pick();
  assert.equal(picked.reduce((sum, release) => sum + release.amount + release.fee, 0n), 100n * COIN);
  mineQueue(chain, queue);
  assert.equal(chain.tip.released, 100n * COIN);
  assert.deepEqual(waiting(queue), []); // C no longer fits in the next 10 blocks

  const capped = queueOn(reserveNetwork({ cap: 101n * COIN, daily: 1000n * COIN }));
  capped.queue.add(F1);
  refusedBy(capped.queue, F2over, /cap/);
  capped.queue.add(F2);
});

test('a block from elsewhere that uses the daily limit drops what no longer fits', () => {
  const { chain, queue } = queueOn();
  queue.add(A);
  queue.add(B);
  mine(chain, { payments: [C] });
  assert.deepEqual(waiting(queue), [idOfPayment(A)]); // A and C are 70 coins, B would make 110
  mineQueue(chain, queue);
  assert.equal(chain.releasedSince(1), 70n * COIN);
});

test('past the window, refresh empties the queued releases', () => {
  const { chain, queue } = queueOn();
  upTo(chain, 38);
  queue.add(C);
  queue.add(B);
  mine(chain);
  assert.equal(queue.releases.size, 2); // block 40 may still take them
  mine(chain);
  assert.equal(queue.releases.size, 0);
  refusedBy(queue, A, /Releases end at block 40/);
});

test('a release taken back by a reorganisation returns to the queue', () => {
  const { chain, queue } = queueOn({ ...network, maxReorg: Infinity });
  const fork = mine(chain);
  queue.add(A);
  queue.add(K1);
  mineQueue(chain, queue);
  assert.deepEqual(waiting(queue), []);
  let side = mine(chain, { parent: fork });
  side = mine(chain, { parent: side });
  assert.equal(chain.tip, side);
  assert.deepEqual(waiting(queue), [idOfPayment(K1), idOfPayment(A)]);
  mineQueue(chain, queue); // and the same node takes the block they make
  assert.equal(chain.reserve.waiting.set, 1);
});

test('a block made from pick() is always accepted by the same node', () => {
  const { chain, queue } = queueOn();
  const payer = person('alice');
  mine(chain, { payments: [C] }); // block 1: 10 coins for Alice to send on
  queue.add(K1);
  queue.add(A);
  queue.add(pay(payer, person('bob'), { nonce: 0n, on: network }));
  queue.add(pay(payer, person('bob'), { nonce: 1n, on: network }));
  mineQueue(chain, queue); // block 2: the change, both payments and A
  assert.deepEqual(chain.tip.payments.map(payment => payment.kind), ['signerChange', 'payment', 'payment', 'release']); // the payments pay more per byte
  queue.add(pay(payer, person('bob'), { nonce: 2n, on: network }));
  refusedBy(queue, B, /daily limit/); // C, A and B would be 110
  refusedBy(queue, N1, /set 1.*set 0 is in force/);
  mineQueue(chain, queue); // block 3
  mineQueue(chain, queue); // block 4, empty
  assert.equal(chain.tip.height, 4);
  assert.equal(chain.account(payer.address).nonce, 3n);
  assert.equal(queue.size + queue.releases.size, 0);
});
