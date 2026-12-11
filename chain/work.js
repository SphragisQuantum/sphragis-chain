// Lets someone else's program, such as a web page, mine one block. We hand out a header to work on and keep
// the payments ourselves, so they only send the small header back.
import { decodeHeader, encodeHeader, paymentsHash } from './block.js';
import { concat } from './bytes.js';
import { Refused } from './refused.js';

export const MAX_WORK = 120; // requests for work, for one visitor in a minute
export const MAX_WORK_SENT = 20;
const REFRESH = 10; // seconds before new payments are added
const MAX_KEPT = 20; // sets of payments, each at most the network's largest block (20 MB in all at 1 MB blocks, 80 MB at 4 MB)
// RandomX needs a helper program and, to mine fast, about 2 GB of memory: not something a web page has.
const NO_WEB = "This network is mined with RandomX, which web pages can't run.";

export class Work {
  constructor({ chain, queue, paused = () => false }) {
    Object.assign(this, { chain, queue, paused, tip: null, latest: null });
    this.bodies = new Map(); // payments hash -> payments, for the current tip only
  }

  give(miner) {
    const { chain } = this;
    if (chain.network.pow === 'randomx') throw new Refused(NO_WEB);
    if (this.paused()) throw new Refused('No peers, mining paused. This node has no other node to talk to, so a block mined now could end up on a branch of its own.');
    const now = chain.now();
    if (this.tip !== chain.tip) {
      this.tip = chain.tip;
      this.bodies.clear();
      this.latest = null;
    }
    if (!this.latest || now - this.latest.time >= REFRESH) {
      const body = concat(...this.queue.pick().map(payment => payment.bytes));
      this.latest = { time: now, payments: paymentsHash(body) };
      this.bodies.set(this.latest.payments, body);
      if (this.bodies.size > MAX_KEPT) this.bodies.delete(this.bodies.keys().next().value);
    }
    const time = Math.max(now, chain.earliestTime(chain.tip));
    const header = encodeHeader({
      height: chain.tip.height + 1, previous: chain.tip.id, payments: this.latest.payments, miner, time, nonce: 0,
    });
    return { header, target: chain.nextTarget(chain.tip, time) };
  }

  take(bytes) {
    if (this.chain.network.pow === 'randomx') throw new Refused(NO_WEB);
    const header = decodeHeader(bytes);
    if (header.previous !== this.chain.tip.id) throw new Refused('Someone else mined this block first.');
    const body = this.bodies.get(header.payments);
    if (!body) throw new Refused('This work is too old. Ask for new work.');
    return this.chain.add(concat(bytes, body));
  }
}
