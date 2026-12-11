// The blockchain: checks blocks, keeps every account's balance, and follows the chain with the most work.
import { decodeBlock, decodeHeader, genesisId, powHash } from './block.js';
import { fromHex, toHex } from './bytes.js';
import { nextTarget, workOf } from './difficulty.js';
import { carried, checkSignatures, checkSigners, FORMS, sameKeys } from './payment.js';
import { Refused } from './refused.js';
import { MAX_AHEAD, MEDIAN_BLOCKS, minFee, randomxKeyHeight, restShare, REWARD_WAIT, rewardAt } from './rules.js';

const EMPTY = Object.freeze({ balance: 0n, nonce: 0n, keys: Object.freeze([]) });

// The key rules, shared by blocks and the queue. `account.keys` lists every key pair the account has used, oldest
// first, from its first payment on. Returns the keys that must have signed `payment`, and the account's keys after it.
// Throws `refuse(reason)` if the payment uses the wrong keys.
export function keyRules(payment, account, refuse) {
  const current = account.keys.at(-1);
  const own = carried(payment);
  let keys = account.keys;
  let signer;
  if (own) {
    if (current && !sameKeys(own, current)) throw refuse('This was signed with keys this account no longer uses.');
    signer = current ?? copy(own);
    if (!current) keys = [signer]; // the first payment stores the keys
  } else {
    if (!current) throw refuse("This account's keys aren't on the chain yet, so its first payment must carry them.");
    signer = current;
  }
  const generation = keys.length - 1;
  if (payment.kind === 'keyChange') {
    if (payment.generation !== generation) throw refuse(`This key change is for key generation ${payment.generation}, but the account is on ${generation}.`);
    const next = copy({ lattice: payment.newLatticeKey, hash: payment.newHashKey });
    if (keys.some(old => sameKeys(old, next))) throw refuse('This account used these keys before. A key change needs new ones.');
    keys = [...keys, next];
  }
  return { signer, keys, generation };
}
// A copy, so keeping the keys doesn't keep a whole block in memory.
const copy = keys => ({ lattice: Uint8Array.from(keys.lattice), hash: Uint8Array.from(keys.hash) });
const depositKey = ({ deposit }) => `${deposit.hash}:${deposit.index}`;
const addressesOf = payment => new Set([payment.from, payment.to].filter(Boolean)); // a signer change has neither
const MAX_RETURNED = 1000; // payments handed back when the chain changes
const PROVE_AT_ONCE = 16; // RandomX hashes asked for together: enough for the helper's threads, and all a header with too little work costs

export class Chain {
  // `randomx`: the RandomX helper (randomx.js), on RandomX networks only.
  constructor({ network, store, randomx, now = () => Math.floor(Date.now() / 1000), onChange = () => {} }) {
    Object.assign(this, { network, store, randomx, now, onChange: () => {} });
    this.proven = new Map(); // block id -> its RandomX hash, from prove until the block is added or refused
    const genesis = { id: genesisId(network), height: 0, time: network.startTime, work: 0n };
    this.entries = new Map([[genesis.id, genesis]]); // every block we have, on any branch
    this.best = [genesis]; // the winning chain, by height
    this.accounts = new Map(); // address -> { balance, nonce, keys }, without rewards that can't be spent yet
    this.payments = new Map(); // id -> payment in the winning chain
    this.history = new Map(); // address -> its payments, oldest first
    this.broken = new Set(); // blocks that had real work but broke a rule
    // On networks with a reserve: coins released so far, the deposits they used ('hash:index'), the signer set in
    // force, a signer change waiting to take effect at block `at`, and the ids of every signer change, oldest first.
    if (network.reserve) this.reserve = { released: 0n, deposits: new Set(), set: 0, signers: network.reserve.signers, waiting: null, changes: [] };
    for (const { place, bytes } of store.load()) this.add(bytes, { savedAt: place });
    this.onChange = onChange;
  }

  get tip() { return this.best.at(-1); }
  isBest(entry) { return this.best[entry.height] === entry; }

  account(address) {
    const { balance, nonce, keys } = this.accounts.get(address) ?? EMPTY;
    let waiting = 0n;
    for (const entry of this.best.slice(Math.max(1, this.best.length - REWARD_WAIT + 1))) if (entry.miner === address) waiting += entry.reward + entry.fees;
    // `generation` counts key changes: 0 is the first keys, whose fingerprint is the address.
    return { balance: balance + waiting, spendable: balance, nonce, keys, keysStored: keys.length > 0, generation: Math.max(0, keys.length - 1) };
  }

  payment(id) { return this.payments.get(id); }

  // The signer set in force for a block at `height` on the winning chain (up to the next block).
  reserveAt(height) {
    if (!this.reserve) return undefined;
    const reserve = this.best[height]?.reserveBefore ?? this.reserve; // as the block started
    const { set, signers } = reserve.waiting && height >= reserve.waiting.at ? reserve.waiting : reserve;
    return { set, signers };
  }

  // Coins released in the winning chain's blocks `height` to the tip.
  releasedSince(height) {
    let sum = 0n;
    for (let at = Math.max(1, height); at <= this.tip.height; at++) sum += this.best[at].released;
    return sum;
  }

  // The reserve as a block at `height`, the one after the tip, starts: what reserveRules checks its items against.
  // Blocks and the queue both use it, so the queue never takes what the next block would refuse.
  nextReserve(height) {
    const reserve = {
      ...this.reserve, ...this.reserveAt(height), added: new Set(), block: 0n,
      recent: this.releasedSince(height - this.network.reserve.dailyBlocks + 1),
    };
    if (reserve.waiting && height >= reserve.waiting.at) reserve.waiting = null; // it takes effect with this block
    return reserve;
  }

  nextTarget(parent, time) { return nextTarget(this.network, parent, time); }

  // One second after the middle of the last 11 blocks.
  earliestTime(parent) {
    const times = [];
    for (let entry = parent; entry && times.length < MEDIAN_BLOCKS; entry = entry.parent) times.push(entry.time);
    return times.sort((a, b) => a - b)[Math.floor(times.length / 2)] + 1;
  }

  // Hashes RandomX headers ahead of checkHeader, which can't wait for the helper. `headers` follow one another after
  // `parent`; from the first that doesn't, none are proven. Each key is the block at randomxKeyHeight on this branch.
  // Hashes are costly, so every header passes the cheap rules first, and hashing stops at the first with too little
  // work: either throws Refused as checkHeader would.
  async prove(headers, parent) {
    if (this.network.pow !== 'randomx') return;
    const branch = [];
    for (let last = parent; branch.length < headers.length;) {
      const block = decodeHeader(headers[branch.length]);
      if (block.previous !== last.id) break;
      const before = last;
      last = this.checkHeader(block, before, { work: false });
      branch.push({ ...block, target: this.nextTarget(before, block.time) });
    }
    const keys = new Map(); // key height -> id, so each is looked up once
    const keyOf = height => {
      const at = randomxKeyHeight(this.network, height);
      if (at > parent.height) return branch[at - parent.height - 1].id;
      if (!keys.has(at)) {
        let entry = parent;
        while (entry.height > at) entry = entry.parent;
        keys.set(at, entry.id);
      }
      return keys.get(at);
    };
    try {
      for (let at = 0; at < branch.length; at += PROVE_AT_ONCE) {
        const part = branch.slice(at, at + PROVE_AT_ONCE);
        const hashes = await Promise.all(part.map(block => this.randomx.hash(fromHex(keyOf(block.height)), block.header)));
        for (const [i, block] of part.entries()) {
          if (hashes[i] > block.target) throw new Refused('This block does not have enough work.', { cheat: true });
          this.proven.set(block.id, hashes[i]);
        }
      }
    } catch (error) {
      for (const { id } of branch) this.proven.delete(id); // a branch that failed leaves nothing behind
      throw error;
    }
  }

  // Checks everything a header can show by itself. Cheap rules come first, mining work last.
  // `work: false` leaves out the mining work, for prove.
  checkHeader(block, parent, { saved = false, work = true } = {}) {
    const cheat = reason => new Refused(reason, { cheat: true });
    if (parent.broken || this.broken.has(block.id)) throw cheat('This block is broken or follows a broken one.');
    if (block.previous !== parent.id || block.height !== parent.height + 1) throw cheat('This block has the wrong height or parent.');
    if (block.time < this.earliestTime(parent)) throw cheat("This block's time is too old.");
    // A block from our own disk was checked when it was saved, by the rules of that day: it still loads.
    const agreed = this.network.checkpoints?.[block.height];
    if (agreed && agreed !== block.id && !saved) throw new Refused(`This is not the block the network has at height ${block.height}: this version has a checkpoint there.`); // not `cheat`: a node on an old side branch is lost, not lying
    const target = this.nextTarget(parent, block.time);
    if (!saved && block.time > this.now() + MAX_AHEAD) throw new Refused("This block's time is too far ahead.", { later: true });
    if (!saved && work) {
      const hash = this.network.pow === 'randomx' ? this.proven.get(block.id) : powHash(block.header);
      if (hash === undefined) throw new Refused("This block's work hasn't been checked yet.", { later: true });
      if (hash > target) throw cheat('This block does not have enough work.');
    }
    const difficulty = workOf(target);
    return {
      id: block.id, header: block.header, parent, height: block.height, time: block.time, miner: block.miner,
      difficulty, work: parent.work + difficulty, reward: rewardAt(this.network, block.height),
    };
  }

  // Adds a block from a miner, another node or our own disk (`savedAt`). Throws Refused if it breaks a rule.
  add(bytes, { savedAt } = {}) {
    const block = decodeBlock(bytes, this.network);
    try {
      return this.addBlock(block, bytes, savedAt);
    } finally {
      this.proven.delete(block.id); // proven work is used once, whether the block went in or not
    }
  }

  addBlock(block, bytes, savedAt) {
    const saved = savedAt !== undefined;
    if (this.entries.has(block.id)) return this.entries.get(block.id);
    const parent = this.entries.get(block.previous);
    if (!parent) throw new Refused("We don't have this block's parent.", { later: true });
    const entry = this.checkHeader(block, parent, { saved });
    entry.size = bytes.length;
    entry.count = block.payments.length;
    entry.fees = block.payments.reduce((sum, payment) => sum + payment.fee, 0n);
    // Payments that carry their keys are checked now. The others need the keys the chain keeps, so they're
    // checked when the block is applied.
    if (!saved && !block.payments.every(payment => !carried(payment) || checkSignatures(payment, this.network))) {
      this.broken.add(block.id);
      throw new Refused('A payment in this block has a bad signature.', { cheat: true });
    }
    entry.checked = saved; // saved blocks were checked before they were saved

    // Saved blocks were within the limit when they won, so only new ones are checked against it.
    const wins = entry.work > this.tip.work && (saved || !this.tooDeep(entry));
    const returned = wins ? this.switchTo(entry, block.payments) : [];
    // Only blocks that were fully checked are saved. A block on a losing branch waits in memory until it wins.
    if (saved) entry.place = savedAt;
    else if (wins) entry.place = this.store.append(bytes);
    else entry.bytes = bytes;
    this.entries.set(entry.id, entry);
    if (wins) this.onChange({ returned });
    return entry;
  }

  synced() {
    const { syncedAge = Infinity, minWork = 0n } = this.network;
    return !this.alone && this.tip.height > 0 && this.tip.time >= this.now() - syncedAge && this.tip.work >= minWork;
  }

  blockBytes(entry) { return entry.bytes ?? this.store.read(entry.place); }
  // True if moving to the branch that ends in `entry` would rewrite more of our blocks than the network allows.
  // The limit only counts once this node has caught up with the network (see rules.js).
  tooDeep(entry) {
    let fork = entry;
    while (!this.isBest(fork)) fork = fork.parent;
    if (fork.height < this.checkpointHeight()) return true; // never below a checkpoint, caught up or not
    if (!this.synced()) return false;
    return this.tip.height - fork.height > (this.network.maxReorg ?? Infinity);
  }

  // The height of the newest checkpoint block this node has on its chain, or 0.
  checkpointHeight() {
    let newest = 0;
    for (const [height, id] of Object.entries(this.network.checkpoints ?? {})) if (Number(height) > newest && this.best[height]?.id === id) newest = Number(height);
    return newest;
  }

  readPayments(entry) { return decodeBlock(this.blockBytes(entry), this.network).payments; }

  // Moves to the branch that ends in `entry`. If a block on it breaks a rule, everything goes back as it was.
  switchTo(entry, newest) {
    const branch = [];
    let fork = entry;
    for (; !this.isBest(fork); fork = fork.parent) branch.unshift(fork);
    const old = this.best.slice(fork.height + 1);
    while (this.tip !== fork) this.undo();
    for (const next of branch) {
      try {
        this.apply(next, next === entry ? newest : this.readPayments(next));
        if (next !== entry && next.bytes) {
          next.place = this.store.append(next.bytes);
          next.bytes = undefined;
        }
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
        while (this.tip !== fork) this.undo();
        for (const back of old) this.apply(back, this.readPayments(back));
        for (const bad of branch.slice(branch.indexOf(next))) {
          bad.broken = true;
          this.broken.add(bad.id);
        }
        throw error;
      }
    }
    const returned = [];
    for (const left of old) {
      if (returned.length < MAX_RETURNED) returned.push(...this.readPayments(left));
    }
    return returned;
  }

  // Changes balances for one block on top of the tip, or throws and changes nothing.
  apply(entry, payments) {
    if (entry.broken) throw new Refused('This block is broken.', { cheat: true });
    const changed = new Map();
    const get = address => changed.get(address) ?? this.accounts.get(address) ?? EMPTY;
    const give = (address, amount) => changed.set(address, { ...get(address), balance: get(address).balance + amount });
    const refuse = reason => new Refused(reason, { cheat: true });
    const records = [];
    const reserve = this.reserve && this.nextReserve(entry.height);
    for (const [n, payment] of payments.entries()) {
      if (!payment.from) { // a release or signer change: no sender, so none of the account rules below
        records.push(this.reserveRules(payment, n, entry, reserve, refuse));
        if (payment.kind === 'release') give(payment.to, payment.amount);
        continue;
      }
      const { from, to, amount, fee, nonce, expires } = payment;
      const sender = get(from);
      if (nonce !== sender.nonce) throw refuse("A payment's counter is wrong, so it was used before or is out of order.");
      if (payment.expires && entry.height > payment.expires) throw refuse(`A payment expired at block ${payment.expires}.`);
      if (sender.balance < amount + fee) throw refuse("A payment's sender doesn't have enough coins.");
      const { signer, keys, generation } = keyRules(payment, sender, refuse);
      if (!entry.checked && !carried(payment) && !checkSignatures(payment, this.network, signer)) throw refuse('A payment in this block has a bad signature.');
      changed.set(from, { balance: sender.balance - amount - fee, nonce: nonce + 1n, keys });
      if (amount) give(to, amount);
      records.push({ id: payment.id, kind: payment.kind, from, to, amount, fee, nonce, expires, generation, height: entry.height });
    }
    // This reward can be spent from the next block on.
    const rewarded = entry.height - REWARD_WAIT + 1;
    if (rewarded > 0) give(this.best[rewarded].miner, this.best[rewarded].reward + this.best[rewarded].fees);

    entry.before = new Map([...changed.keys()].map(address => [address, this.accounts.get(address)]));
    for (const [address, account] of changed) this.accounts.set(address, account);
    // The rest share depends on what this block's branch released, so it is added here, not in checkHeader.
    entry.reward = rewardAt(this.network, entry.height) + restShare(this.network, entry.height, this.reserve?.released ?? 0n);
    entry.released = reserve?.block ?? 0n;
    if (reserve) {
      entry.reserveBefore = this.reserve;
      const { released, deposits, set, signers, waiting, changes, added, block } = reserve;
      this.reserve = { released: released + block, deposits, set, signers, waiting, changes };
      for (const key of added) deposits.add(key);
    }
    entry.payments = records;
    entry.checked = true;
    for (const payment of entry.payments) {
      this.payments.set(payment.id, payment);
      for (const address of addressesOf(payment)) {
        if (!this.history.has(address)) this.history.set(address, []);
        this.history.get(address).push(payment);
      }
    }
    this.best.push(entry);
  }

  // Takes the last block off the winning chain.
  undo() {
    const entry = this.best.pop();
    for (const [address, account] of entry.before) {
      if (account) this.accounts.set(address, account);
      else this.accounts.delete(address);
    }
    for (const payment of entry.payments) {
      this.payments.delete(payment.id);
      if (payment.kind === 'release') this.reserve.deposits.delete(depositKey(payment));
      for (const address of addressesOf(payment)) {
        const list = this.history.get(address);
        list.pop();
        if (!list.length) this.history.delete(address);
      }
    }
    if (entry.reserveBefore) this.reserve = entry.reserveBefore;
    entry.before = entry.payments = entry.reserveBefore = undefined;
  }

  // Checks a release or signer change, item `n` of a block at `entry.height`, against `reserve`: the reserve as the
  // block started, with the set in force for it, the deposits it used so far (`added`), the coins it released so far
  // (`block`) and those released in the blocks before it that count for the daily limit (`recent`). Adds this item to
  // `reserve` and returns its record. Throws `refuse(reason)` if it breaks a rule. Signatures are checked last, as
  // they cost the most.
  reserveRules(payment, n, entry, reserve, refuse) {
    const rules = this.network.reserve;
    if (!rules) throw refuse('This network has no reserve, so it takes no releases or signer changes.');
    const { id, kind, set, expires } = payment;
    const { height } = entry;
    const name = kind === 'release' ? 'A release' : 'A signer change';
    if (expires && height > expires) throw refuse(`${name} expired at block ${expires}.`);
    const signed = () => entry.checked || checkSigners(payment, this.network, reserve.signers);
    if (kind === 'release') {
      const { to, amount, fee, deposit } = payment;
      if (set !== reserve.set) throw refuse(`A release was signed by set ${set}, but set ${reserve.set} is in force.`);
      if (height > rules.window) throw refuse(`Releases end at block ${rules.window}.`);
      const key = depositKey(payment);
      if (reserve.deposits.has(key) || reserve.added.has(key)) throw refuse('A release names a deposit that was released before.');
      const coins = amount + fee; // the fee is created too, for the miner
      if (reserve.released + reserve.block + coins > rules.cap) throw refuse("A release would go over the reserve's cap.");
      if (reserve.recent + reserve.block + coins > rules.daily) throw refuse(`A release would go over the daily limit of the last ${rules.dailyBlocks} blocks.`);
      if (fee < minFee(FORMS[5].size)) throw refuse("A release's fee is below the lowest fee.");
      if (!signed()) throw refuse('A release in this block has a bad signature.');
      reserve.added.add(key);
      reserve.block += coins;
      return { id, kind, to, amount, fee, deposit: { ...deposit }, set, expires, height };
    }
    // One way to write each block: a change goes first, so a block holds at most one.
    if (n !== 0) throw refuse('A signer change must be the first item of its block.');
    if (reserve.waiting) throw refuse('A signer change is already waiting to take effect.');
    if (set !== reserve.set + 1) throw refuse(`A signer change names set ${set}, but the next set is ${reserve.set + 1}.`);
    if (!signed()) throw refuse('A signer change in this block has a bad signature.');
    reserve.waiting = { id, set, signers: payment.signers.map(copy), at: height + rules.delay };
    reserve.changes = [...reserve.changes, id];
    // `kept` shows which keys stayed from the set being replaced, so nobody can claim a handover that didn't happen.
    const signers = payment.signers.map(keys => ({ lattice: toHex(keys.lattice), hash: toHex(keys.hash), kept: reserve.signers.some(old => sameKeys(old, keys)) }));
    return { id, kind, set, signers, takesEffect: reserve.waiting.at, height };
  }
}
