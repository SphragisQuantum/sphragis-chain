// Looks for new blocks in separate threads, so the node can keep working. On RandomX networks the helper program
// (randomx.js) mines instead, with as many threads.
import { Worker } from 'node:worker_threads';
import { blockId, encodeHeader, paymentsHash } from './block.js';
import { concat, fromHex } from './bytes.js';
import { Refused } from './refused.js';
import { randomxKeyHeight } from './rules.js';

const REFRESH = 10_000; // new payments and a new time, in milliseconds
const QUIET = 15_000; // at start, no "mining paused" message while the first peers connect
const MINUTES = 30; // how much hashrate history to keep, one number a minute
const KEEP_MINED = 100_000; // how many ids of blocks this node mined to remember

export class Miner {
  // `paused()`: true while mining should wait, like when the node has no other node to talk to on a public network.
  // `behind()`: true while the node still has blocks to fetch from another node.
  constructor({ chain, queue, address, threads = 1, log = () => {}, paused = () => false, behind = () => false }) {
    Object.assign(this, { chain, queue, address, log, paused, behind, threads });
    this.onRandomX = chain.network.pow === 'randomx';
    this.waiting = false;
    this.job = new Int32Array(new SharedArrayBuffer(4)); // threads stop as soon as this number changes
    this.tries = new BigInt64Array(new SharedArrayBuffer(8)); // every try of every thread, for the hashrate
    this.samples = [[Date.now(), 0n]];
    this.started = Date.now();
    this.history = []; // tries a second, one number for each minute, oldest first
    this.mined = new Set(); // ids of blocks this node mined itself (not other nodes paying the same address)
    let last = 0n;
    this.minuteTimer = setInterval(() => {
      const now = Atomics.load(this.tries, 0);
      this.history.push(Math.round(Number(now - last) / 60));
      last = now;
      if (this.history.length > MINUTES) this.history.shift();
    }, 60_000);
    this.minuteTimer.unref?.();
    this.workers = this.onRandomX ? [] : Array.from({ length: threads }, (_, index) => {
      const worker = new Worker(new URL('./miner-thread.js', import.meta.url), { workerData: { job: this.job, tries: this.tries, index } });
      worker.on('message', found => this.found(found));
      worker.on('error', error => { throw error; });
      return worker;
    });
    this.timer = setInterval(() => this.update(), REFRESH);
    this.update();
  }

  // Tries a second over about the last minute. Not part of any rule: only for people watching.
  hashrate() {
    const now = Date.now();
    this.samples.push([now, Atomics.load(this.tries, 0)]);
    while (this.samples.length > 2 && now - this.samples[1][0] > 60_000) this.samples.shift();
    const [[then, before], [, after]] = [this.samples[0], this.samples.at(-1)];
    return now - then < 1000 ? 0 : Math.round(Number(after - before) / ((now - then) / 1000));
  }

  // Tries a second since the miner started.
  average() {
    const seconds = (Date.now() - this.started) / 1000;
    return seconds < 1 ? 0 : Math.round(Number(Atomics.load(this.tries, 0)) / seconds);
  }

  // Starts over on top of the newest block.
  update() {
    const { chain } = this;
    if (this.closed) return;
    if (this.paused()) {
      Atomics.add(this.job, 0, 1); // threads stop
      this.stopHelper();
      // Right after the start, peers are still connecting: wait a little before saying so (not once it has mined).
      if (!this.announced && (this.hasMined || Date.now() - this.started >= QUIET)) {
        this.log('No peers, mining paused. It starts again when another node connects.');
        this.announced = true;
      }
      this.waiting = true;
      return;
    }
    if (this.announced) this.log('Peers found, mining again.');
    this.waiting = false;
    this.announced = false;
    this.hasMined = true;
    const body = concat(...this.queue.pick().map(payment => payment.bytes));
    const time = Math.max(chain.now(), chain.earliestTime(chain.tip));
    const header = encodeHeader({
      height: chain.tip.height + 1,
      previous: chain.tip.id,
      payments: paymentsHash(body),
      miner: this.address,
      time,
      nonce: 0,
    });
    this.body = body;
    const job = Atomics.add(this.job, 0, 1) + 1;
    const target = chain.nextTarget(chain.tip, time);
    for (const worker of this.workers) worker.postMessage({ job, header, target });
    if (!this.onRandomX) return;
    this.stopHelper();
    const key = fromHex(chain.best[randomxKeyHeight(chain.network, chain.tip.height + 1)].id);
    this.helperJob = chain.randomx.mine({ key, header, target, threads: this.threads }, {
      found: header => this.found({ job, header }),
      tries: count => Atomics.add(this.tries, 0, BigInt(count)),
      // Not the block's fault: the next refresh starts a new job, and the helper with it.
      error: error => {
        if (job === Atomics.load(this.job, 0)) this.log(`Mining stopped: ${error.message} It starts again within ${REFRESH / 1000} seconds.`);
      },
    });
  }

  // Ends the helper's job, if any. A helper that doesn't answer is closed or restarting, and has no job either way.
  stopHelper() {
    if (this.helperJob) this.chain.randomx.stop(this.helperJob).catch(() => {});
    this.helperJob = null;
  }

  async found({ job, header }) {
    if (this.closed || job !== Atomics.load(this.job, 0)) return; // too late, we moved on
    try {
      if (this.onRandomX) {
        // The node hashes it once more itself: chain.add takes only proven RandomX blocks.
        await this.chain.prove([header], this.chain.tip);
        if (this.closed || job !== Atomics.load(this.job, 0)) return void this.chain.proven.delete(blockId(header));
      }
      const { height, id } = this.chain.add(concat(header, this.body)); // the node calls update() when this changes the chain
      this.mined.add(id);
      if (this.mined.size > KEEP_MINED) this.mined.delete(this.mined.values().next().value);
      // While catching up, another node is known to be far ahead, so a block found on the old tip is soon replaced:
      // say so. A node that is only alone (one node on a local network, or a seed nobody has joined yet) isn't behind.
      this.log(this.behind() ? `Mined block ${height} on an old tip while syncing (it won't count).` : `Mined block ${height}.`);
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      this.log(error.later ? `A mined block couldn't be checked yet, so mining starts over: ${error.message}` : `A mined block was refused: ${error.message}`);
      this.update();
    }
  }

  async close() {
    this.closed = true;
    clearInterval(this.timer);
    clearInterval(this.minuteTimer);
    Atomics.add(this.job, 0, 1);
    this.stopHelper();
    await Promise.all(this.workers.map(worker => worker.terminate()));
  }
}
