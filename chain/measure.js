// Measures this computer on a completely full block. Takes about two minutes, mostly signing.
import { decodeBlock, encodeHeader, HEADER_SIZE, paymentsHash, powHash } from './block.js';
import { concat } from './bytes.js';
import { Chain } from './chain.js';
import { checkSignatures, createKeys, decodePayment, keysAddress, PAYMENT_SIZE, signPayment } from './payment.js';
import { maxBlockSize, NETWORKS, REWARD_WAIT } from './rules.js';

const network = NETWORKS.instant;
const time = (name, action, times = 1) => {
  const start = performance.now();
  let result;
  for (let i = 0; i < times; i++) result = action();
  console.log(`${name}: ${((performance.now() - start) / times).toFixed(1)} ms`);
  return result;
};

const saved = [];
const chain = new Chain({ network, store: { load: () => [], append: bytes => saved.push(bytes) - 1, read: place => saved[place] } });
const makeBlock = (miner, body = new Uint8Array(0)) => {
  for (let nonce = 0; ; nonce++) {
    const header = encodeHeader({
      height: chain.tip.height + 1, previous: chain.tip.id, payments: paymentsHash(body), miner, nonce,
      time: Math.max(chain.now(), chain.earliestTime(chain.tip)),
    });
    if (powHash(header) <= chain.nextTarget(chain.tip)) return concat(header, body);
  }
};

const keys = time('Make a wallet', () => createKeys());
const address = keysAddress(keys);
for (let i = 0; i < REWARD_WAIT; i++) chain.add(makeBlock(address));

const count = Math.floor((maxBlockSize(network, chain.tip.height + 1) - HEADER_SIZE) / PAYMENT_SIZE);
let nonce = 0n;
const payments = [];
time('Sign a payment', () => payments.push(signPayment(keys, { to: address, amount: 1n, fee: 0n, nonce: nonce++ }, network)), count);
const payment = decodePayment(payments[0], network);
time('Check both signatures', () => checkSignatures(payment, network), 100);
const block = makeBlock(address, concat(...payments));
time('Check the mining work', () => powHash(block.subarray(0, HEADER_SIZE)), 100);
time('Read a full block without checking signatures', () => decodeBlock(block, network), 5);
time('Check and add a full block', () => chain.add(block));
console.log(`Payment: ${PAYMENT_SIZE} bytes. Full block: ${count} payments, ${block.length} bytes.`);
