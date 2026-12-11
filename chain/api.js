// A small web API for the block explorer and the wallet app. It never takes a secret key.
// Amounts are strings, in the smallest unit. Times are seconds since 1970.
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { decodeAddress } from './address.js';
import { HEADER_SIZE } from './block.js';
import { fromHex, fromNumber, toHex } from './bytes.js';
import { Limits, visitor } from './limits.js';
import { HOST } from './peers.js';
import { MAX_PAYMENT_SIZE, sameKeys } from './payment.js';
import { MIN_FEE } from './queue.js';
import { Refused, TooMany } from './refused.js';
import { workOf } from './difficulty.js';
import { COIN, FEE_PER_KB, maxBlockSize, REWARD_WAIT } from './rules.js';
import { Stats } from './stats.js';
import { MAX_WORK, MAX_WORK_SENT, Work } from './work.js';

const MAX_BODY = 2 * MAX_PAYMENT_SIZE + 1024; // the biggest payment, a signer change, as hex in JSON
// What this node can do, so wallets can switch features on by themselves.
export const FEATURES = { keyChange: true, keysOnce: true, replace: true };
const MAX_LISTED = 50; // newest payments shown for an account
const MAX_SENT = 60; // payments and key changes one visitor may send in a minute
const LOCAL_PAGE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url)));

const coins = units => `${units / COIN}.${String(units % COIN).padStart(8, '0')}`.replace(/\.?0+$/, '');

class Problem extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export async function startApi(node, port, site) {
  const { chain, queue, peers, submit, faucet, paused = () => false } = node;
  const limits = new Limits();
  const work = new Work({ chain, queue, paused });
  const stats = new Stats(chain);
  const proof = `Proof of work, ${chain.network.pow === 'randomx' ? 'RandomX' : 'scrypt'}`;
  // Blocks this address mined on the best chain, and what they paid it (reward and fees).
  // A block's reward is paid when the block REWARD_WAIT - 1 above it comes, so the newest ones are still waiting.
  const minedBy = address => {
    const heights = stats.mined(address);
    const paid = height => chain.best[height].reward + chain.best[height].fees;
    const next = heights.find(height => height + REWARD_WAIT - 1 > chain.tip.height);
    const onBest = id => {
      const entry = chain.entries.get(id);
      return entry && chain.best[entry.height]?.id === id;
    };
    return {
      blocks: heights.length, // every block paying this address, from any node
      thisNode: node.miner ? [...node.miner.mined].filter(onBest).length : 0, // the ones this node mined since it started
      earned: String(heights.reduce((sum, height) => sum + paid(height), 0n)),
      spendable: String(chain.account(address).spendable),
      nextUnlock: next === undefined ? null : { block: next, at: next + REWARD_WAIT - 1, in: next + REWARD_WAIT - 1 - chain.tip.height, amount: String(paid(next)) },
    };
  };
  const slowDown = (name, request, most) => {
    if (!limits.take(`${name} ${visitor(request)}`, most, 60_000)) throw new TooMany('You asked too often. Wait a minute.');
  };
  const hexKeys = signers => signers.map(({ lattice, hash }) => ({ lattice: typeof lattice === 'string' ? lattice : toHex(lattice), hash: typeof hash === 'string' ? hash : toHex(hash) }));
  // A change in a block says which keys stayed (`kept`); one still in the queue would replace the next block's set.
  const changeKeys = signers => hexKeys(signers).map((keys, n) => ({ ...keys, kept: signers[n].kept ?? chain.reserveAt(chain.tip.height + 1).signers.some(old => sameKeys(old, signers[n])) }));
  // `kind` is "payment", "keyChange", "release" or "signerChange". A key change has no amount, `to` is its own
  // address, and `generation` is the key generation it replaced. For a payment, `generation` is the key generation
  // that signed it. A release and a signer change have no sender: a release creates coins for one vault `deposit`,
  // and a signer change names the next signer `set`, its keys each `kept` from the set it replaces or new, taking effect
  // at block `takesEffect` (null while it waits).
  const paymentView = ({ id, kind = 'payment', from, to, amount, fee, nonce, expires, generation, deposit, set, signers, takesEffect = null, height = null }) => ({
    id, kind,
    ...(kind === 'release' ? { to, amount: String(amount), fee: String(fee), deposit, set, expires }
      : kind === 'signerChange' ? { set, signers: changeKeys(signers), takesEffect }
        : { from, to, amount: String(amount), fee: String(fee), nonce: String(nonce), expires, ...(generation !== undefined && { generation }) }),
    height, time: height === null ? null : chain.best[height].time, confirmations: height === null ? 0 : chain.tip.height - height + 1,
  });
  // Waiting releases and the waiting signer change are kept apart from payments in the queue.
  const reserveWaiting = () => [queue.signerChange, ...queue.releases.values()].filter(Boolean);
  const waitingCount = () => queue.size + reserveWaiting().length;
  const find = id => chain.payment(id) ?? queue.get(id) ?? reserveWaiting().find(payment => payment.id === id);
  // Reads { name: "<hex>" } from a request body.
  const readHex = async (request, name, what) => {
    try {
      return fromHex(JSON.parse(await readBody(request))[name]);
    } catch (error) {
      if (error instanceof Problem) throw error;
      throw new Problem(400, `Send JSON like { "${name}": "..." }, with the signed ${what} as lowercase hex.`);
    }
  };
  const blockView = entry => {
    const { height, id, time, miner, count, size, difficulty, fees, reward } = entry;
    return {
      height, id, time, miner, payments: count, size, difficulty: String(difficulty), reward: String(reward + fees), took: stats.took(entry),
      ...(node.miner?.mined.has(id) && { thisNode: true }), // mined by this node, not only paid to the same address
    };
  };
  const page = query => [number(query.get('page'), 1, 1e6) - 1, number(query.get('limit'), 20, 100)];
  const number = (value, fallback, max) => {
    if (value === null) return fallback;
    if (!/^\d{1,10}$/.test(value) || Number(value) < 1) throw new Problem(400, 'This needs a whole number above zero.');
    return Math.min(Number(value), max);
  };

  const routes = {
    'GET status': () => ({
      network: chain.network.name,
      genesis: chain.best[0].id, // every node on the same network shows the same one
      height: chain.tip.height,
      tip: chain.tip.id,
      difficulty: String(workOf(chain.nextTarget(chain.tip))),
      peers: peers.count,
      sync: { work: String(chain.tip.work), best: String(peers.knownWork > chain.tip.work ? peers.knownWork : chain.tip.work) }, // how far a sync has come
      synced: chain.synced() && !peers.behind(), // false while this node still has blocks to fetch, however long that takes, or after a while with no other node
      miningPaused: paused(), // true on a public network while this node has no other node to talk to
      waiting: waitingCount(),
      relayed: { ...peers.relayed }, // blocks downloaded from peers and sent to peers since the start, for the node screen
      public: Boolean(peers.open), // whether nodes on other computers may connect
      minFee: String(MIN_FEE), // the lowest fee for a payment that carries its keys, the biggest usual one
      feePerKB: String(FEE_PER_KB), // the lowest fee is this for each 1,000 bytes, rounded up
      features: FEATURES,
      proof,
      ...(node.randomxHelper && { randomxHelper: node.randomxHelper }), // a helper given with --randomx-helper, for sphragis doctor
      // This node's own miner, if it mines: for the live screen (watch.js). The miner starts after the API.
      mining: node.miner ? { address: node.miner.address, hashrate: node.miner.hashrate(), average: node.miner.average(), history: node.miner.history, threads: node.miner.threads, ...minedBy(node.miner.address) } : null,
      uptime: Math.round((Date.now() - (node.started ?? Date.now())) / 1000), // seconds since this node started
    }),
    // For the testnet page, so it's all written for people.
    'GET network': () => ({
      name: chain.network.title,
      id: chain.network.name,
      prefix: '0x',
      blockTime: `About ${chain.network.blockSeconds} seconds`,
      mining: proof,
      reward: chain.network.reward.halving
        ? `${coins(chain.network.reward.first)} coins a block, halving every ${chain.network.reward.halving.toLocaleString('en-GB')} blocks, then ${coins(chain.network.reward.tail)} a block forever`
        : `${coins(chain.network.reward.first)} testnet SPHR a block`,
      fees: `At least ${coins(FEE_PER_KB)} SPHR for each 1,000 bytes. All of it goes to the miner`,
      signatures: 'ML-DSA-65 and SLH-DSA-SHA2-128s',
      unit: '0.00000001 SPHR',
      blockSize: `${maxBlockSize(chain.network, chain.tip.height + 1) / 1_000_000} MB`, // of the next block
      features: FEATURES,
      version,
    }),
    'GET blocks': (key, query) => {
      if (key === undefined) {
        const before = number(query.get('before'), Infinity, chain.best.length);
        const limit = number(query.get('limit'), 20, 100);
        const end = Math.min(before, chain.best.length);
        return chain.best.slice(Math.max(1, end - limit), end).reverse().map(blockView);
      }
      const entry = /^\d{1,10}$/.test(key) ? chain.best[Number(key)] : chain.entries.get(key);
      if (!entry?.height || !chain.isBest(entry)) throw new Problem(404, 'There is no block like this.');
      return { ...blockView(entry), ...stats.header(entry), payments: entry.payments.map(paymentView) };
    },
    'GET stats': () => ({ height: chain.tip.height, time: chain.tip.time, waiting: waitingCount(), ...stats.summary() }),
    'GET daily': () => stats.daily(),
    'GET reserve': () => {
      const rules = chain.network.reserve;
      if (!rules) throw new Problem(404, 'This network has no reserve.');
      const { released, set, signers, waiting, changes } = chain.reserve;
      return {
        cap: String(rules.cap), released: String(released),
        releasedToday: String(chain.releasedSince(chain.tip.height - rules.dailyBlocks + 1)), // in the last dailyBlocks blocks
        dailyLimit: String(rules.daily), windowEnds: rules.window, blocksLeft: Math.max(0, rules.window - chain.tip.height),
        set, signers: hexKeys(signers),
        waiting: waiting && paymentView(chain.payment(waiting.id)),
        changes: changes.map(id => { const { set, height, takesEffect } = chain.payment(id); return { id, set, height, takesEffect }; }), // oldest first
      };
    },
    'GET deposits': (key = '') => {
      if (!chain.network.reserve) throw new Problem(404, 'This network has no reserve.');
      if (!/^[0-9a-f]{64}:\d{1,10}$/.test(key)) throw new Problem(400, 'Ask for a deposit like <transaction hash>:<log index>, the hash as 64 lowercase hex.');
      const deposit = key.replace(/:0+(?=\d)/, ':'); // the index as the chain writes it, without leading zeros
      return { deposit, state: chain.reserve.deposits.has(deposit) ? 'released' : queue.releases.has(deposit) ? 'waiting' : 'none' };
    },
    'GET charts': (span = 'day') => {
      if (!['day', 'week', 'all'].includes(span)) throw new Problem(404, 'Choose day, week or all.');
      return stats.charts(span);
    },
    'GET search': (key, query, request) => {
      slowDown('search', request, 120);
      return stats.search((query.get('q') ?? '').trim().toLowerCase());
    },
    'GET signed': (id, query, request) => {
      slowDown('signed', request, 60);
      const payment = find(id);
      if (!payment) throw new Problem(404, 'There is no payment like this.');
      const hex = stats.signed(payment);
      if (!payment.from || hex.startsWith('01') || hex.startsWith('04')) return { payment: hex }; // these carry their own keys, or their signers are the reserve's
      // The short forms leave the keys out, so this gives the keys that signed it.
      const { keys } = chain.account(payment.from);
      const signer = payment.generation === undefined ? keys.at(-1) : keys[payment.generation];
      return { payment: hex, keys: signer && { lattice: toHex(signer.lattice), hash: toHex(signer.hash) } };
    },
    'GET payments': (id, query) => {
      if (id === undefined) {
        const [at, limit] = page(query);
        const { total, payments } = stats.payments(at * limit, limit);
        const waiting = at ? [] : [...reserveWaiting(), ...[...queue.payments.values()].slice(-limit)].reverse(); // the limit is for payments: the reserve's few stay on the list
        return { total, waiting: waiting.map(paymentView), payments: payments.map(paymentView) };
      }
      const payment = find(id);
      if (!payment) throw new Problem(404, 'There is no payment like this.');
      return paymentView(payment);
    },
    'GET accounts': (address, query) => {
      if (address === undefined) {
        const [at, limit] = page(query);
        return stats.accounts(at * limit, limit);
      }
      decodeAddress(address);
      const { balance, spendable, nonce, keysStored, generation } = chain.account(address);
      const mined = stats.mined(address);
      const payments = [...(chain.history.get(address) ?? []).slice(-MAX_LISTED), ...(queue.lines.get(address) ?? [])];
      return {
        address, balance: String(balance), spendable: String(spendable), nonce: String(nonce),
        nextNonce: String(queue.nextNonce(address)), // counts payments that are still waiting
        keysStored, // true once the chain keeps this account's keys: sign the short form
        generation, // key changes made so far: 0 is the first keys
        keyChangeWaiting: (queue.lines.get(address) ?? []).some(payment => payment.kind === 'keyChange'),
        payments: payments.reverse().map(paymentView),
        count: chain.history.get(address)?.length ?? 0,
        mined: { count: mined.length, blocks: mined.slice(-MAX_LISTED).reverse().map(height => blockView(chain.best[height])) },
        balances: stats.balances(address),
      };
    },
    'POST payments': async (key, query, request) => {
      slowDown('pay', request, MAX_SENT);
      return { id: submit(await readHex(request, 'payment', 'payment')).id };
    },
    // A key change: new keys for the same address, signed by both current keys.
    'POST keys': async (key, query, request) => {
      slowDown('pay', request, MAX_SENT);
      const bytes = await readHex(request, 'change', 'key change');
      if (bytes[0] !== 3 && bytes[0] !== 4) throw new Problem(400, 'This is not a key change. Send payments to /api/payments.');
      const { id, generation } = submit(bytes);
      return { id, generation: generation + 1 };
    },
    'GET work': (key, query, request) => {
      slowDown('ask', request, MAX_WORK);
      const { header, target } = work.give(query.get('miner'));
      return { header: toHex(header), target: toHex(fromNumber(target, 32)) };
    },
    'POST work': async (key, query, request) => {
      slowDown('send', request, MAX_WORK_SENT);
      let header;
      try {
        header = fromHex(JSON.parse(await readBody(request)).header, HEADER_SIZE);
      } catch (error) {
        if (error instanceof Problem) throw error;
        throw new Problem(400, 'Send JSON like { "header": "..." }, with the mined header as lowercase hex.');
      }
      const { height, id } = work.take(header);
      return { height, id };
    },
    'POST faucet': async (key, query, request) => {
      if (!faucet) throw new Problem(404, 'This node has no faucet.');
      slowDown('faucet', request, 20); // far more than a person needs, and a script can't keep the faucet's signing busy
      const body = await readBody(request);
      let address;
      try {
        // Browsers ask us before another website may send this type, so it can't use up a visitor's turn.
        if (!request.headers['content-type']?.startsWith('application/json')) throw new TypeError();
        ({ address } = JSON.parse(body));
      } catch {
        throw new Problem(400, 'Send JSON like { "address": "0x..." }.');
      }
      const { id, amount } = await faucet.give(address, visitor(request));
      return { id, amount: String(amount) };
    },
  };

  const server = createServer({ requestTimeout: 10_000 }, async (request, response) => {
    let code = 200;
    let answer;
    try {
      const { pathname, searchParams } = new URL(request.url, `http://${HOST}`);
      const [, api, name, key, ...rest] = pathname.split('/');
      const route = Object.hasOwn(routes, `${request.method} ${name}`) && routes[`${request.method} ${name}`];
      if (request.method === 'OPTIONS') answer = {};
      else if (api !== 'api' || !route || rest.length) throw new Problem(404, "This address doesn't exist.");
      else answer = await route(key, searchParams, request);
    } catch (error) {
      code = error instanceof Problem ? error.code : error instanceof TooMany ? 429 : error instanceof Refused ? 400 : 500;
      answer = { error: code === 500 ? 'Something went wrong in the node.' : error.message };
    }
    const { origin } = request.headers;
    if (LOCAL_PAGE.test(origin) || (site && origin === site)) {
      response.setHeader('access-control-allow-origin', origin);
      response.setHeader('access-control-allow-headers', 'content-type');
    }
    response.writeHead(code, { 'content-type': 'application/json', vary: 'origin' }).end(JSON.stringify(answer));
    if (code === 413) response.on('finish', () => request.destroy());
  });
  server.maxConnections = 100;
  // The terminal wallet signs for seconds between its questions, and its kept connection must still be open after
  // (5 seconds, Node's default, cut it under a payment: ECONNRESET, "No node answers").
  server.keepAliveTimeout = 60_000;
  await new Promise((resolve, reject) => server.once('error', reject).listen(port, HOST, resolve));
  return () => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  });
}

async function readBody(request) {
  const parts = [];
  let size = 0;
  for await (const part of request.iterator({ destroyOnReturn: false })) {
    size += part.length;
    if (size > MAX_BODY) throw new Problem(413, 'This is too big to be a payment.');
    parts.push(part);
  }
  return Buffer.concat(parts).toString();
}
