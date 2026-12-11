// Payments waiting to get into a block.
import { createHash } from 'node:crypto';
import { carried, checkSignatures, checkSigners, decodePayment, PAYMENT_SIZE } from './payment.js';
import { keyRules } from './chain.js';
import { Refused } from './refused.js';
import { HEADER_SIZE } from './block.js';
import { maxBlockSize, minFee } from './rules.js';

// These aren't rules of the blockchain. They only stop this node's queue being filled for free.
export const MIN_FEE = minFee(PAYMENT_SIZE); // the lowest fee for a payment that carries its keys: 0.0013206 coins
export const MAX_PER_SENDER = 10;
const MAX_SIZE = 1000;
const MAX_REFUSED = 10_000; // fingerprints of payments whose signatures failed, so a repeat costs no new check

const depositKey = ({ deposit }) => `${deposit.hash}:${deposit.index}`;

// True if `a` pays less for each byte than `b`. Miners are paid by fee, but space is what a block runs out of.
const cheaper = (a, b) => a.fee * BigInt(b.bytes.length) < b.fee * BigInt(a.bytes.length);

// `badSignature` lets the node count these against whoever sent them (peers.js).
function badSignature(cheat, reason = "This payment doesn't have two valid signatures.") {
  const error = new Refused(reason, { cheat });
  error.badSignature = true;
  return error;
}

export class Queue {
  constructor(chain, { maxSize = MAX_SIZE } = {}) {
    this.chain = chain;
    this.maxSize = maxSize;
    this.payments = new Map(); // id -> payment
    this.lines = new Map(); // sender -> its payments, in order
    this.refused = new Set(); // sha256 of the whole bytes, signatures included, of payments with bad signatures
    this.releases = new Map(); // deposit 'hash:index' -> the release of it waiting
    this.signerChange = null; // the one signer change waiting, if any
  }

  get size() { return this.payments.size; }
  get(id) { return this.payments.get(id); }
  nextNonce(address) { return this.chain.account(address).nonce + BigInt(this.lines.get(address)?.length ?? 0); }

  // `checked` payments come from our own blocks or queue, so their signatures are already known to be good,
  // as long as the account's keys haven't changed since. For a release or signer change, `checked` is the signers its
  // signatures were checked with, so they aren't checked again while those signers are in force.
  add(bytes, { checked = false } = {}) {
    // The whole bytes, not the id: the id leaves out the signatures, so a forgery must not block the real payment.
    const print = createHash('sha256').update(bytes).digest('hex');
    if (this.refused.has(print)) throw badSignature(false);
    const payment = decodePayment(Uint8Array.from(bytes), this.chain.network);
    if (!payment.from) return this.addReserve(payment, print, checked); // a release or signer change has no sender
    const { id, from, amount, fee, nonce } = payment;
    if (this.payments.has(id) || this.chain.payment(id)) throw new Refused('This payment was already sent.');
    if (payment.expires && payment.expires <= this.chain.tip.height) throw new Refused(`This payment expired at block ${payment.expires}.`);
    const lowest = minFee(bytes.length);
    if (fee < lowest) throw new Refused(`The fee is too low. For ${bytes.length} bytes it must be at least ${lowest} units.`);
    const line = this.lines.get(from) ?? [];
    if (line.some(waiting => waiting.kind === 'keyChange')) throw new Refused('This account has a key change waiting. Send this after the next block.');
    if (payment.kind === 'keyChange' && line.length) throw new Refused('Payments from this account are still waiting. Change keys after the next block.');
    const next = this.nextNonce(from);
    // A payment with a waiting payment's counter replaces it, if it pays enough more. This is only node policy.
    const old = nonce < next ? line[Number(nonce - this.chain.account(from).nonce)] : undefined;
    if (nonce !== next && !old) throw new Refused(`This payment's counter should be ${next}, not ${nonce}.`);
    if (old && fee < old.fee + lowest) throw new Refused(`To replace a waiting payment the fee must be at least ${old.fee + lowest} units.`);
    const planned = line.reduce((sum, waiting) => (waiting === old ? sum : sum + waiting.amount + waiting.fee), 0n);
    if (planned + amount + fee > this.chain.account(from).spendable) throw new Refused("This account doesn't have enough coins it can spend.");
    if (!old && line.length >= MAX_PER_SENDER) throw new Refused('This account has too many payments waiting. Try again after the next block.');
    const worst = !old && this.size >= this.maxSize ? this.cheapest(from) : null;
    if (!old && this.size >= this.maxSize && !(worst && cheaper(worst, payment))) throw new Refused('The queue is full. Try a higher fee.');
    const { signer } = keyRules(payment, this.chain.account(from), reason => new Refused(reason));
    const own = carried(payment);
    if (!(checked && (own || payment.checkedWith === signer)) && !checkSignatures(payment, this.chain.network, signer)) {
      this.remember(print);
      // Keys that come with the payment can't change, so a bad signature there is never an honest mistake.
      throw badSignature(Boolean(own));
    }
    payment.checkedWith = signer;
    if (worst) this.remove(worst);
    if (old) this.payments.delete(old.id);
    this.payments.set(id, payment);
    this.lines.set(from, old ? line.map(waiting => (waiting === old ? payment : waiting)) : [...line, payment]);
    return payment;
  }

  // Checks a release or signer change as if it went into the next block, after the change and releases already
  // waiting, by the chain's own rules, so the queue never holds what that block would refuse.
  addReserve(payment, print, checked) {
    const { id, kind } = payment;
    const release = kind === 'release';
    const key = release ? depositKey(payment) : undefined;
    const same = release ? this.releases.get(key) : this.signerChange;
    // One release can have several byte forms (other signers, signed again), so these go by id and deposit, never bytes.
    if (same?.id === id || this.chain.payment(id)) throw new Refused('This was already sent.');
    if (same) throw new Refused(release ? 'Another release of this deposit is waiting.' : 'A signer change is already waiting. Send this after it is in a block.');
    const height = this.chain.tip.height + 1;
    const reserve = this.chain.reserve && this.chain.nextReserve(height);
    if (release) {
      if (this.signerChange) this.fits(this.signerChange, 0, height, reserve);
      for (const waiting of this.releases.values()) this.fits(waiting, 1, height, reserve);
    }
    this.reserveRules(payment, release ? 1 : 0, height, reserve);
    // Signatures last, as in blocks: they cost the most. Checked once, they hold while the same signers are in force.
    if (checked !== reserve.signers && !checkSigners(payment, this.chain.network, reserve.signers)) {
      this.remember(print);
      throw badSignature(false, `This ${release ? 'release' : 'signer change'} doesn't have 3 valid signatures of the signers in force.`);
    }
    payment.checkedWith = reserve.signers;
    if (release) this.releases.set(key, payment);
    else this.signerChange = payment;
    return payment;
  }

  // chain.js reserveRules for item `n` of a block at `height`, without signatures. Adds it to `reserve` if it passes.
  reserveRules(payment, n, height, reserve) {
    this.chain.reserveRules(payment, n, { height, checked: true }, reserve, reason => new Refused(reason));
  }

  fits(payment, n, height, reserve) {
    try {
      this.reserveRules(payment, n, height, reserve);
      return true;
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      return false;
    }
  }

  remember(print) {
    if (this.refused.size >= MAX_REFUSED) this.refused.delete(this.refused.values().next().value);
    this.refused.add(print);
  }

  has(payment) {
    if (payment.kind === 'release') return this.releases.get(depositKey(payment))?.id === payment.id;
    if (payment.kind === 'signerChange') return this.signerChange?.id === payment.id;
    return this.payments.has(payment.id);
  }

  // The lowest fee that can go without leaving a gap: only the last payment of another sender.
  cheapest(exceptSender) {
    const last = [...this.lines].filter(([sender]) => sender !== exceptSender).map(([, line]) => line.at(-1));
    return last.reduce((lowest, payment) => (lowest && !cheaper(payment, lowest) ? lowest : payment), null);
  }

  remove(payment) {
    this.payments.delete(payment.id);
    const line = this.lines.get(payment.from).slice(0, -1);
    if (line.length) this.lines.set(payment.from, line);
    else this.lines.delete(payment.from);
  }

  // After the chain changes: keeps what's still possible, and takes back payments from a chain that lost.
  refresh(returned = []) {
    // Keys may have changed, so a payment refused before may be good now.
    this.refused.clear();
    // A signer change first, as in blocks, then releases (by the order they came), then payments by counter.
    const order = ({ kind }) => (kind === 'signerChange' ? 0 : kind === 'release' ? 1 : 2);
    const all = [...returned, this.signerChange, ...this.releases.values(), ...this.payments.values()].filter(Boolean)
      .sort((a, b) => order(a) - order(b) || (a.nonce < b.nonce ? -1 : a.nonce > b.nonce ? 1 : 0));
    this.payments.clear();
    this.lines.clear();
    this.releases.clear();
    this.signerChange = null;
    for (const payment of all) {
      try {
        this.add(payment.bytes, { checked: payment.checkedWith ?? true }); // the signers a release was checked with
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
      }
    }
    return returned.filter(payment => this.has(payment));
  }

  // The best fees per byte that fit in one block, keeping each sender's payments in order. A waiting signer change
  // goes first; releases compete with payments by fee, and each is checked by the chain's rules for the next block,
  // so the block stays within the cap and the daily limit.
  pick() {
    const height = this.chain.tip.height + 1;
    const reserve = this.chain.reserve && this.chain.nextReserve(height);
    const lines = [...this.lines.values(), ...[...this.releases.values()].map(release => [release])].map(line => [...line]);
    const picked = [];
    let room = maxBlockSize(this.chain.network, height) - HEADER_SIZE; // bytes for payments in the next block
    const change = this.signerChange;
    if (change && change.bytes.length <= room && this.fits(change, 0, height, reserve)) {
      picked.push(change);
      room -= change.bytes.length;
    }
    while (lines.length) {
      const best = lines.reduce((top, line) => (cheaper(top[0], line[0]) ? line : top));
      const payment = best.shift();
      if (payment.bytes.length <= room && (payment.from || this.fits(payment, picked.length, height, reserve))) {
        picked.push(payment);
        room -= payment.bytes.length;
      } else best.length = 0; // it doesn't fit, and the rest of this sender's line must wait behind it
      if (!best.length) lines.splice(lines.indexOf(best), 1);
    }
    return picked;
  }
}
