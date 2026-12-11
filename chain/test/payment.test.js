import test from 'node:test';
import assert from 'node:assert/strict';
import { checkSignatures, decodePayment, PAYMENT_SIZE, SIGNED_SIZE } from '../payment.js';
import { NETWORKS } from '../rules.js';
import { network, pay, person } from './helpers.js';

const ana = person('ana');
const ben = person('ben');
const bytes = pay(ana, ben, { amount: 5n, fee: 2n, nonce: 3n });
const LATTICE_SIGNATURE = 3309;

const valid = (data, on = network) => checkSignatures(decodePayment(data, on), on);
const change = (data, at) => {
  const copy = data.slice();
  copy[at] ^= 1;
  return copy;
};

test('a signed payment says who pays whom, and both signatures check out', () => {
  const payment = decodePayment(bytes, network);
  assert.equal(payment.from, ana.address);
  assert.equal(payment.to, ben.address);
  assert.deepEqual([payment.amount, payment.fee, payment.nonce], [5n, 2n, 3n]);
  assert.equal(bytes.length, PAYMENT_SIZE);
  assert.equal(valid(bytes), true);
});

test('a payment with a wrong, empty or missing signature is refused', () => {
  assert.equal(valid(change(bytes, SIGNED_SIZE + 10)), false, 'first signature');
  assert.equal(valid(change(bytes, SIGNED_SIZE + LATTICE_SIGNATURE + 10)), false, 'second signature');
  for (const [from, to] of [[SIGNED_SIZE, SIGNED_SIZE + LATTICE_SIGNATURE], [SIGNED_SIZE + LATTICE_SIGNATURE, PAYMENT_SIZE]]) {
    assert.equal(valid(bytes.slice().fill(0, from, to)), false);
    assert.throws(() => decodePayment(new Uint8Array([...bytes.slice(0, from), ...bytes.slice(to)]), network), /size/);
  }
});

test('changing any part of a payment breaks its signatures', () => {
  // Version, both keys, receiver, amount, fee and counter.
  for (const at of [1, 1953, 1985, 2024, 2032, 2040]) assert.equal(valid(change(bytes, at)), false, `byte ${at}`);
  assert.throws(() => decodePayment(change(bytes, 0), network), /version/);
});

test('a signature copied from another payment is refused', () => {
  const other = pay(ana, ben, { amount: 6n, fee: 2n, nonce: 3n });
  for (const [from, to] of [[SIGNED_SIZE, SIGNED_SIZE + LATTICE_SIGNATURE], [SIGNED_SIZE + LATTICE_SIGNATURE, PAYMENT_SIZE]]) {
    const copied = bytes.slice();
    copied.set(other.subarray(from, to), from);
    assert.equal(valid(copied), false);
  }
});

test('a payment from another network is refused', () => {
  assert.equal(valid(bytes, NETWORKS.testnet), false);
});

test('bytes can not be added or removed', () => {
  assert.throws(() => decodePayment(new Uint8Array([...bytes, 0]), network), /size/);
  assert.throws(() => decodePayment(bytes.subarray(0, -1), network), /size/);
  assert.throws(() => decodePayment(new Uint8Array(0), network), /size/);
});

test('a payment must send something', () => {
  assert.throws(() => pay(ana, ben, { amount: 0n }), /amount/);
  const nothing = bytes.slice().fill(0, 2017, 2025);
  assert.throws(() => decodePayment(nothing, network), /amount/);
});

test('amounts that do not fit are refused, never cut short', () => {
  for (const amount of [-1n, 2n ** 64n]) assert.throws(() => pay(ana, ben, { amount }), /too|number/);
});

test('a payment keeps its id when it is signed again', () => {
  const again = pay(ana, ben, { amount: 5n, fee: 2n, nonce: 3n });
  assert.notDeepEqual(again, bytes);
  assert.equal(decodePayment(again, network).id, decodePayment(bytes, network).id);
});
