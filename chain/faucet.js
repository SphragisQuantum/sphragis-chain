// Gives free testnet SPHR from its own wallet, which is filled by mining.
import { Worker } from 'node:worker_threads';
import { decodeAddress } from './address.js';
import { Limits } from './limits.js';
import { keysAddress, PAYMENT_SIZE, SHORT_PAYMENT_SIZE } from './payment.js';
import { MAX_PER_SENDER } from './queue.js';
import { Refused, TooMany } from './refused.js';
import { COIN, expiryFrom, minFee } from './rules.js';

// Not rules of the blockchain: each faucet can choose its own.
export const GIFT = 2n * COIN; // coins given each time
export const PER_ADDRESS = 1; // a day
export const PER_VISITOR = 3; // a day, for one IP address
// A network with a reserve has real coins, so it gets no faucet.
export const NO_FAUCET = 'The faucet is for test networks: this one has real coins.';
const DAY = 24 * 60 * 60 * 1000;

export class Faucet {
  constructor({ chain, queue, submit, keys, now }) {
    Object.assign(this, { chain, queue, submit, keys, now: now ?? Date.now });
    this.started = { clock: this.now(), chain: chain.now() }; // when this faucet began, on its own clock and in block time
    this.address = keysAddress(keys);
    this.limits = new Limits(now);
    this.turn = Promise.resolve();
    this.waiting = 0;
    this.asking = new Map(); // address -> the try that is under way for it
  }

  async give(address, visitor) {
    decodeAddress(address);
    // Asked twice at the same moment (a double click, or a second try while the first is still being signed): the
    // second waits to see how the first ends. It is told "already had" only when coins were really sent.
    while (this.asking.has(address)) await this.asking.get(address);
    const run = this.giveOnce(address, visitor), done = run.then(() => {}, () => {});
    this.asking.set(address, done);
    try { return await run; } finally { if (this.asking.get(address) === done) this.asking.delete(address); }
  }

  // The daily limits count only a payment the node took. A try that fails for any reason (the faucet is empty or
  // busy, signing broke, the node refused the payment) gives both turns back: the address's and the visitor's.
  async giveOnce(address, visitor) {
    if (this.waiting + (this.queue.lines.get(this.address)?.length ?? 0) >= MAX_PER_SENDER) {
      throw new TooMany('Many people are asking right now. Try again after the next block.');
    }
    // The chain itself remembers who got a gift, so this limit also holds after the node was started again.
    if (this.gaveToday(address)) throw new TooMany('This address already had testnet SPHR today. Try again in a day.');
    const forAddress = this.limits.take(`address ${address}`, PER_ADDRESS, DAY);
    if (!forAddress) throw new TooMany('This address already had testnet SPHR today. Try again in a day.');
    const forVisitor = this.limits.take(visitor, PER_VISITOR, DAY);
    // Worded differently on purpose (never "already had"): the address itself got nothing, so a wallet must not
    // start its one-day countdown for it. The faucet page shows both answers as "claimed today".
    if (!forVisitor) { forAddress(); throw new TooMany(`Your connection already got its ${PER_VISITOR} gifts today. Try again in a day.`); }
    const undo = () => { forAddress(); forVisitor(); };
    this.waiting++;
    // One at a time, because each payment needs the next counter.
    const sent = this.turn.then(() => this.send(address));
    this.turn = sent.catch(() => {});
    try {
      return { id: (await sent).id, amount: GIFT };
    } catch (error) {
      undo(); // a failed try doesn't count
      throw error;
    } finally {
      this.waiting--;
    }
  }

  // The limits above are kept in memory, so they would start from nothing each time the node starts. The chain
  // remembers every gift, though. True if a gift to this address is waiting for a block, or the chain shows one from
  // before this faucet started that is less than a day old. (Gifts since the start are counted by the limits.)
  gaveToday(address) {
    if ((this.queue.lines.get(this.address) ?? []).some(payment => payment.to === address)) return true;
    const running = (this.now() - this.started.clock) / 1000, list = this.chain.history.get(address) ?? [];
    for (let at = list.length - 1; at >= 0; at--) {
      const payment = list[at], time = this.chain.best[payment.height]?.time ?? 0;
      if (this.started.chain - time + running >= DAY / 1000) return false; // oldest first: nothing before it is newer
      if (time < this.started.chain && payment.from === this.address && payment.to === address) return true;
    }
    return false;
  }

  async send(to) {
    const planned = (this.queue.lines.get(this.address) ?? []).reduce((sum, payment) => sum + payment.amount + payment.fee, 0n);
    // Once the chain keeps the faucet's keys, it sends the short form, which is about 2 KB smaller and cheaper.
    const short = this.chain.account(this.address).keysStored;
    const fee = minFee(short ? SHORT_PAYMENT_SIZE : PAYMENT_SIZE);
    if (this.chain.account(this.address).spendable < planned + GIFT + fee) {
      throw new Refused('The faucet is empty right now. Mining fills it again, so try later.');
    }
    const payment = { to, amount: GIFT, fee, nonce: this.queue.nextNonce(this.address), expires: expiryFrom(this.chain.network, this.chain.tip.height) };
    if (short) payment.from = this.address;
    return this.submit(await sign({ keys: this.keys, payment, network: this.chain.network }));
  }
}

// Signing takes over a second, so it has its own thread and the node keeps working.
const sign = workerData => new Promise((resolve, reject) => {
  new Worker(new URL('./faucet-thread.js', import.meta.url), { workerData }).once('message', resolve).once('error', reject);
});
