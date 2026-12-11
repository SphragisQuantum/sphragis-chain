// Numbers for the explorer's charts and lists. They're worked out once for each new block, then kept.
import { decodeHeader } from './block.js';
import { toHex, toNumber } from './bytes.js';
import { mined, REWARD_WAIT } from './rules.js';

const DAY = 24 * 60 * 60;
const SPANS = { day: DAY, week: 7 * DAY, all: Infinity };
const POINTS = 48; // in a chart
const RECENT = 90; // blocks behind "right now" numbers, the same ones that set the difficulty
const DOTS = 1440;
const DAYS = 30; // calendar days (UTC) in the explorer's day-by-day view

export class Stats {
  constructor(chain) {
    this.chain = chain;
    this.kept = new Map();
  }

  // The answer stays the same until the chain changes.
  once(name, make) {
    if (this.tip !== this.chain.tip) {
      this.tip = this.chain.tip;
      this.kept.clear();
    }
    if (!this.kept.has(name)) this.kept.set(name, make());
    return this.kept.get(name);
  }

  // Seconds since the block before. The first block has nothing to compare with.
  took({ height, time }) { return height > 1 ? Math.max(1, time - this.chain.best[height - 1].time) : null; }

  since(seconds) {
    const { best } = this.chain;
    let from = best.length;
    while (from > 1 && this.chain.tip.time - best[from - 1].time < seconds) from--;
    return best.slice(from);
  }

  summary() {
    return this.once('summary', () => {
      const { best, tip } = this.chain;
      const recent = best.slice(Math.max(2, best.length - RECENT));
      const seconds = recent.length ? Math.max(1, tip.time - best[recent[0].height - 1].time) : 0;
      const day = this.since(DAY);
      const miners = new Map();
      for (const { miner, fees, reward, time } of day) {
        const found = miners.get(miner) ?? { address: miner, blocks: 0, earned: 0n };
        found.blocks++;
        found.earned += reward + fees;
        found.last = time;
        miners.set(miner, found);
      }
      const ranked = [...miners.values()].sort((a, b) => b.blocks - a.blocks);
      let half = 0;
      for (let blocks = 0; blocks * 2 < day.length; half++) blocks += ranked[half].blocks;
      return {
        power: seconds ? recent.reduce((sum, { difficulty }) => sum + Number(difficulty), 0) / seconds : 0,
        blockTime: recent.length ? seconds / recent.length : null,
        day: { blocks: day.length, payments: day.reduce((sum, { count }) => sum + count, 0), miners: miners.size, fees: String(day.reduce((sum, { fees }) => sum + fees, 0n)) },
        accounts: this.accounts(0, 1).total,
        size: recent.length ? Math.round(recent.reduce((sum, { size }) => sum + size, 0) / recent.length) : 0, // an average block, in bytes
        bytes: best.slice(1).reduce((sum, { size }) => sum + size, 0), // every block together
        started: best[1]?.time ?? null,
        mined: String(mined(this.chain.network, tip.height, this.chain.reserve?.released ?? 0n)),
        payments: this.chain.payments.size,
        half,
        miners: ranked.slice(0, 50).map(miner => ({ ...miner, earned: String(miner.earned) })),
        dots: { from: Math.max(1, best.length - DOTS), payments: best.slice(Math.max(1, best.length - DOTS)).map(({ count }) => count) },
      };
    });
  }

  charts(span) {
    return this.once(`charts ${span}`, () => {
      const { best, tip } = this.chain;
      const blocks = this.since(SPANS[span]).filter(({ height }) => height > 1);
      if (!blocks.length) return { points: [], waits: [] };
      const start = best[blocks[0].height - 1].time;
      const size = Math.max(1, (tip.time - start) / POINTS);
      const groups = Array.from({ length: POINTS }, () => ({ work: 0, blocks: 0, payments: 0, fees: 0n, difficulty: 0, bytes: 0, height: 0, miners: new Set() }));
      const waits = Array(10).fill(0); // in halves of the planned block time
      for (const block of blocks) {
        const group = groups[Math.min(POINTS - 1, Math.max(0, Math.ceil((block.time - start) / size) - 1))];
        group.work += Number(block.difficulty);
        group.blocks++;
        group.payments += block.count;
        group.fees += block.fees;
        group.difficulty = Number(block.difficulty);
        group.bytes += block.size;
        group.height = block.height;
        group.miners.add(block.miner);
        waits[Math.min(9, Math.floor((this.took(block) * 2) / this.chain.network.blockSeconds))]++;
      }
      let difficulty = Number(blocks[0].difficulty);
      let height = blocks[0].height - 1;
      const points = groups.map((group, index) => {
        difficulty = group.difficulty || difficulty;
        height = group.height || height;
        return {
          time: Math.round(start + size * (index + 1)), power: group.work / size, difficulty,
          blockTime: size / Math.max(1, group.blocks), payments: group.payments, fees: String(group.fees),
          blocks: group.blocks, size: group.blocks ? Math.round(group.bytes / group.blocks) : 0, miners: group.miners.size, mined: String(mined(this.chain.network, height, this.chain.reserve?.released ?? 0n)),
        };
      });
      return { points, waits };
    });
  }

  // One row for each calendar day (UTC), oldest first, for the last DAYS days the chain has: blocks, payments, fees,
  // the average time between blocks and the average difficulty, and how many addresses appeared for the first time.
  daily() {
    return this.once('daily', () => {
      const { best, history } = this.chain;
      if (best.length < 2) return [];
      const dayOf = time => Math.floor(time / DAY);
      const last = dayOf(this.chain.tip.time), first = Math.max(dayOf(best[1].time), last - DAYS + 1);
      const days = Array.from({ length: last - first + 1 }, (_, i) => ({ day: new Date((first + i) * DAY * 1000).toISOString().slice(0, 10), blocks: 0, payments: 0, fees: 0n, waited: 0, timed: 0, work: 0, addresses: 0 }));
      const row = time => days[dayOf(time) - first];
      for (let height = best.length - 1; height >= 1 && dayOf(best[height].time) >= first; height--) {
        const block = best[height], r = row(block.time), took = this.took(block);
        r.blocks++; r.payments += block.count; r.fees += block.fees; r.work += Number(block.difficulty);
        if (took) { r.waited += took; r.timed++; } // the first block has no block before it to time against
      }
      // An address is new on the day of the first block that pays it, as a miner or in a payment.
      const born = new Map();
      for (const [address, heights] of this.minedAll()) born.set(address, heights[0]);
      for (const [address, list] of history) if (list[0]?.height && !(born.get(address) <= list[0].height)) born.set(address, list[0].height);
      for (const height of born.values()) if (dayOf(best[height].time) >= first) row(best[height].time).addresses++;
      return days.map(({ waited, timed, work, fees, ...r }) => ({ ...r, fees: String(fees), blockTime: timed ? Math.round(waited / timed) : null, difficulty: r.blocks ? Math.round(work / r.blocks) : null }));
    });
  }

  payments(skip, limit) {
    const all = this.once('payments', () => [...this.chain.payments.values()].reverse());
    return { total: all.length, payments: all.slice(skip, skip + limit) };
  }

  mined(address) { return this.minedAll().get(address) ?? []; }

  // Every miner's blocks, by height, lowest first.
  minedAll() {
    return this.once('mined', () => {
      const found = new Map();
      for (const { height, miner } of this.chain.best) {
        if (!miner) continue;
        if (!found.has(miner)) found.set(miner, []);
        found.get(miner).push(height);
      }
      return found;
    });
  }

  // Everyone's balance, biggest first. Rewards that can't be spent yet count too.
  accounts(skip, limit) {
    const all = this.once('accounts', () => {
      const balances = new Map([...this.chain.accounts].map(([address, { balance }]) => [address, balance]));
      for (const { miner, fees, reward } of this.chain.best.slice(Math.max(1, this.chain.best.length - REWARD_WAIT + 1))) {
        balances.set(miner, (balances.get(miner) ?? 0n) + reward + fees);
      }
      return [...balances].sort((a, b) => (a[1] < b[1] ? 1 : a[1] > b[1] ? -1 : 0));
    });
    return {
      total: all.length,
      accounts: all.slice(skip, skip + limit).map(([address, balance]) => ({
        address, balance: String(balance), payments: this.chain.history.get(address)?.length ?? 0, mined: this.mined(address).length,
      })),
    };
  }

  // How one account's balance changed over time.
  balances(address) {
    const { best, history, tip } = this.chain;
    const changes = this.mined(address).map(height => [height, best[height].reward + best[height].fees]);
    for (const { from, to, amount, fee, height } of history.get(address) ?? []) {
      changes.push([height, (to === address ? amount : 0n) - (from === address ? amount + fee : 0n)]);
    }
    if (!changes.length) return [];
    changes.sort((a, b) => a[0] - b[0]);
    const first = changes[0][0];
    const points = Math.min(60, tip.height - first + 1);
    let balance = 0n;
    let next = 0;
    return Array.from({ length: points }, (_, index) => {
      const height = points > 1 ? first + Math.round(((tip.height - first) * index) / (points - 1)) : tip.height;
      for (; next < changes.length && changes[next][0] <= height; next++) balance += changes[next][1];
      return { time: best[height].time, balance: String(balance) };
    });
  }

  // What's written in a block's header, besides what the lists already show.
  header({ header }) {
    const { previous, payments } = decodeHeader(header);
    return { previous, paymentsHash: payments, number: String(toNumber(header.subarray(109))) };
  }

  // The payment exactly as it was signed, so anyone can check both signatures.
  signed(payment) {
    const bytes = payment.bytes ?? this.chain.readPayments(this.chain.best[payment.height]).find(({ id }) => id === payment.id).bytes;
    return toHex(bytes);
  }

  search(words) {
    const found = [];
    const { best, payments, accounts } = this.chain;
    if (/^\d{1,10}$/.test(words) && best[Number(words)]?.miner) found.push({ type: 'block', height: Number(words) });
    const hex = words.startsWith('0x') ? words.slice(2) : words; // the apps show ids with 0x in front, like addresses
    const collect = (list, start, most, view) => {
      let count = 0;
      for (const key of list) {
        if (!key.startsWith(start)) continue;
        found.push(view(key));
        if (++count === most) return;
      }
    };
    if (/^0x[0-9a-f]{2,64}$/.test(words)) {
      collect(new Set([...accounts.keys(), ...best.slice(Math.max(1, best.length - REWARD_WAIT)).map(({ miner }) => miner)]), words, 5, address => ({ type: 'account', address }));
    }
    if (/^[0-9a-f]{4,64}$/.test(hex)) {
      collect(payments.keys(), hex, 4, id => ({ type: 'payment', id }));
      for (const { id, height, miner } of best) if (miner && id.startsWith(hex) && found.length < 6) found.push({ type: 'block', height });
    }
    return found;
  }
}
