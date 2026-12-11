import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { blockId, encodeHeader, paymentsHash } from '../block.js';
import { Chain } from '../chain.js';
import { startNode } from '../node.js';
import { RandomX, platformName } from '../randomx.js';
import { fromHex } from '../bytes.js';
import { MAX_AHEAD, NETWORKS, randomxKeyHeight } from '../rules.js';
import { NO_HELPER, memoryStore, person, until } from './helpers.js';

const network = NETWORKS.randomxLocal;
const miner = person('miner').address;
const empty = paymentsHash(new Uint8Array(0));

// Starts nodes in throwaway folders. Each test stops its own.
function starter(t) {
  const root = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  const running = new Set();
  t.after(async () => {
    await Promise.all([...running].map(node => node.close()));
    rmSync(root, { recursive: true, force: true });
  });
  return async (port, peers = [], options = {}) => {
    const node = await startNode({ network, folder: join(root, String(port)), port, peers, retry: 100, ...options });
    running.add(node);
    return node;
  };
}

// The header of an empty block on `parent`, on time, so the target stays easy.
const headerOn = (parent, nonce, at = network) => encodeHeader({ height: parent.height + 1, previous: parent.id, payments: empty, miner, time: at.startTime + 5 * (parent.height + 1), nonce });

// Tries nonces until one meets the target (with `enough` false, until one doesn't), asking the helper directly.
async function findNonce(chain, parent, enough = true, target = chain.nextTarget(parent, chain.network.startTime + 5 * (parent.height + 1))) {
  const key = fromHex(chain.best[randomxKeyHeight(chain.network, parent.height + 1)].id);
  for (let nonce = 0n; ; nonce++) {
    const header = headerOn(parent, nonce, chain.network);
    const hash = await chain.randomx.hash(key, header);
    if ((hash <= target) === enough) return { header, hash };
  }
}

async function mineOn(chain, count) {
  for (let i = 0; i < count; i++) {
    const { header } = await findNonce(chain, chain.tip);
    await chain.prove([header], chain.tip);
    chain.add(header);
  }
}

// About 1 try in 4 meets it, so a hash under the wrong key fails as often: on randomxLocal itself every hash passes.
const hard = { ...network, easiest: 2n ** 254n };

const tooLittle = error => error.cheat && error.message === 'This block does not have enough work.';

test('a node checks a RandomX block and refuses one with too little work', { skip: NO_HELPER, timeout: 120000 }, async () => {
  const hard = { ...network, easiest: 2n ** 252n }; // about 1 try in 16 meets it
  const randomx = await RandomX.start();
  try {
    const chain = new Chain({ network: hard, store: memoryStore(), randomx });
    const genesis = chain.tip;

    const weak = await findNonce(chain, genesis, false);
    await assert.rejects(chain.prove([weak.header], genesis), tooLittle);
    chain.proven.set(blockId(weak.header), weak.hash); // as if proven anyway: checkHeader compares too
    assert.throws(() => chain.add(weak.header), tooLittle);
    assert.equal(chain.proven.size, 0, 'a refused block leaves proven');

    const { header: good } = await findNonce(chain, genesis);
    const unproven = headerOn(genesis, 999_999n, hard);
    assert.throws(() => chain.add(unproven), error => error.later && !error.cheat && error.message === "This block's work hasn't been checked yet.");
    await chain.prove([good], genesis);
    chain.add(good);
    assert.equal(chain.tip.id, blockId(good));
    assert.equal(chain.proven.size, 0, 'an added block leaves proven');
  } finally {
    await randomx.close();
  }
});

test('cheap rules come before RandomX hashes, and the first header with too little work ends the batch', { skip: NO_HELPER, timeout: 120000 }, async () => {
  const hard = { ...network, easiest: 2n ** 252n };
  const randomx = await RandomX.start();
  try {
    const chain = new Chain({ network: hard, store: memoryStore(), randomx });
    const genesis = chain.tip;
    let calls = 0;
    const { hash } = randomx;
    randomx.hash = (...args) => (calls++, hash.apply(randomx, args));
    const after = (first, count, height = 1) => {
      const headers = [first];
      for (let last = { id: blockId(first), height }; headers.length < count; last = { id: blockId(headers.at(-1)), height: last.height + 1 }) headers.push(headerOn(last, 0n, hard));
      return headers;
    };

    const ahead = encodeHeader({ height: 1, previous: genesis.id, payments: empty, miner, time: Math.floor(Date.now() / 1000) + MAX_AHEAD + 60, nonce: 0n });
    await assert.rejects(chain.prove(after(ahead, 40), genesis), error => error.later && /too far ahead/.test(error.message));
    assert.equal(calls, 0, 'no hash for a header that fails a cheap rule');

    const { header: good } = await findNonce(chain, genesis);
    const first = { id: blockId(good), height: 1 };
    const { header: weak } = await findNonce(chain, first, false, hard.easiest); // the target after one on-time block
    calls = 0;
    await assert.rejects(chain.prove([good, ...after(weak, 39, 2)], genesis), tooLittle);
    assert.ok(calls >= 2 && calls <= 16, `hashed ${calls} of 40`);
    assert.equal(chain.proven.size, 0);
  } finally {
    await randomx.close();
  }
});

test('two nodes stay in step across key changes', { skip: NO_HELPER, timeout: 300000 }, async t => {
  assert.equal(hard.genesis, network.genesis, 'the same chain, only harder to mine');
  const start = starter(t);
  const a = await start(4521, [], { network: hard });
  await mineOn(a.chain, 40); // keys change at 21 (block 16) and 37 (block 32)
  const b = await start(4522, [4521], { network: hard });
  await until(() => b.chain.tip.id === a.chain.tip.id, 240);
  assert.equal(b.chain.tip.height, 40);
  assert.equal(b.chain.proven.size, 0);
});

test('headers that split too far back are refused before any RandomX hash', { skip: NO_HELPER, timeout: 120000 }, async t => {
  const said = [];
  // Counted as caught up however old its blocks are, so the reorganisation limit applies.
  const node = await starter(t)(4534, [], { network: { ...network, syncedAge: Infinity }, log: line => said.push(line) });
  const { chain } = node;
  await mineOn(chain, 8);
  chain.alone = false;
  const branch = [];
  for (let parent = chain.best[0]; branch.length < 8; parent = { id: blockId(branch.at(-1)), height: parent.height + 1 }) branch.push(headerOn(parent, 1_000_000n + BigInt(branch.length)));
  let calls = 0;
  const { hash } = chain.randomx;
  chain.randomx.hash = (...args) => (calls++, hash.apply(chain.randomx, args));
  const peer = { sync: { last: null, ids: [], next: 0, asked: [] } };
  await node.peers.takeHeaders(peer, Buffer.concat(branch));
  assert.equal(calls, 0, 'no hash for a branch this node would refuse anyway');
  assert.equal(peer.far, true);
  assert.equal(peer.sync, null);
  assert.ok(said.some(line => /splits more than 6 blocks/.test(line)));
});

// B's helper dies on the `when`th call of prove and may not come back until the test says so.
async function failingSync(t, ports, when) {
  const start = starter(t);
  const a = await start(ports[0]);
  await mineOn(a.chain, 24);
  const b = await start(ports[1], [], { banLoopback: true });
  const rx = b.chain.randomx;
  const prove = b.chain.prove;
  let calls = 0;
  let failures = 0;
  b.chain.prove = async (...args) => {
    if (++calls === when) {
      rx.restarts = 0;
      const { child } = rx;
      child.kill();
      await once(child, 'close');
    }
    try {
      await prove.apply(b.chain, args);
    } catch (error) {
      failures++;
      throw error;
    }
  };
  const { checkHeader } = b.chain;
  if (when > 1) {
    // Forgets the work proven with the headers, so B proves each block again when it arrives.
    b.chain.checkHeader = (...args) => {
      const entry = checkHeader.apply(b.chain, args);
      b.chain.proven.delete(entry.id);
      return entry;
    };
  }
  b.peers.dial(ports[0]);
  await until(() => failures > 0, 60);
  await until(() => !b.peers.connections.values().next().value?.sync, 30);
  assert.equal(b.peers.count, 1, 'the other node is still connected');
  assert.equal(b.peers.bans.size, 0);
  assert.equal(b.chain.proven.size, 0);
  const height = b.chain.tip.height;

  // The helper is back: the next block A announces brings B up to date.
  b.chain.prove = prove;
  b.chain.checkHeader = checkHeader;
  rx.restarts = 5;
  await mineOn(a.chain, 1);
  await until(() => b.chain.tip.id === a.chain.tip.id, 240);
  assert.equal(b.chain.tip.height, 25);
  return height;
}

test('a helper failure during sync bans nobody', { skip: NO_HELPER, timeout: 300000 }, async t => {
  assert.equal(await failingSync(t, [4523, 4524], 1), 0); // proving the headers
  assert.ok(await failingSync(t, [4526, 4527], 3) >= 1); // proving a block as it arrives, after one went in
});

test('scrypt networks never start a helper', async t => {
  const root = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  const node = await startNode({ network: NETWORKS.instant, folder: root, port: 4525 });
  t.after(async () => {
    await node.close();
    rmSync(root, { recursive: true, force: true });
  });
  assert.equal(node.chain.randomx, undefined);
  await node.chain.prove([headerOn(node.chain.tip, 0n, NETWORKS.instant)], node.chain.tip);
  assert.equal(node.chain.proven.size, 0);
});

// Mining in light mode, which needs no 2 GB dataset. Set before the helper starts, which reads it once.
function light(t) {
  process.env.SPHRAGIS_RANDOMX_LIGHT = '1';
  t.after(() => delete process.env.SPHRAGIS_RANDOMX_LIGHT);
}

test('a RandomX node mines blocks across a key change and reports a hashrate', { skip: NO_HELPER, timeout: 180000 }, async t => {
  light(t);
  const said = [];
  const node = await starter(t)(4528, [], { network: hard, mine: miner, threads: 1, log: line => said.push(line) });
  await until(() => node.chain.tip.height >= 22, 150); // the key changes at 21
  await until(() => node.miner.hashrate() > 0, 30);
  assert.equal(node.miner.mined.size >= 22, true);
  assert.deepEqual(said.filter(line => /refused/.test(line)), [], 'the miner and the node agree on every key');
  assert.equal(node.chain.proven.size, 0);
});

test('mining carries on after the helper dies', { skip: NO_HELPER, timeout: 180000 }, async t => {
  light(t);
  const said = [];
  const node = await starter(t)(4529, [], { mine: miner, threads: 1, log: line => said.push(line) });
  await until(() => node.chain.tip.height >= 1, 60);
  const rx = node.chain.randomx;
  rx.restarts = 0; // it stays down until the test says so
  const { child } = rx;
  child.kill();
  await once(child, 'close');
  await until(() => said.some(line => line.startsWith('Mining stopped: ')), 30);
  const height = node.chain.tip.height;
  rx.restarts = 5;
  await until(() => node.chain.tip.height > height, 90);
});

test("web pages can't ask for RandomX work", { skip: NO_HELPER, timeout: 60000 }, async t => {
  const node = await starter(t)(4530, [], { api: 4531 });
  const ask = async (path, init) => {
    const response = await fetch(`http://127.0.0.1:4531/api/${path}`, init);
    return [response.status, await response.json()];
  };
  const refused = [400, { error: "This network is mined with RandomX, which web pages can't run." }];
  assert.deepEqual(await ask(`work?miner=${miner}`), refused);
  assert.deepEqual(await ask('work', { method: 'POST', body: JSON.stringify({ header: '00'.repeat(117) }) }), refused);
  assert.equal((await ask('network'))[1].mining, 'Proof of work, RandomX');
  assert.equal((await ask('status'))[1].proof, 'Proof of work, RandomX');
  assert.equal(node.chain.tip.height, 0);
});

test('a RandomX node without its helper stops and says why', { timeout: 60000 }, async t => {
  // A copy of the node without its bin folder, next to the real vendor folder.
  const root = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const chain = join(import.meta.dirname, '..');
  mkdirSync(join(root, 'chain'));
  for (const name of readdirSync(chain)) if (name.endsWith('.js') || name === 'package.json' || name === 'networks') cpSync(join(chain, name), join(root, 'chain', name), { recursive: true });
  symlinkSync(join(chain, '..', 'vendor'), join(root, 'vendor'));
  const run = promisify(execFile);
  const failed = await run(process.execPath, [join(root, 'chain', 'start-node.js'), '--network', 'randomxLocal', '--folder', join(root, 'data'), '--port', '4532', '--api', '4533', '--plain'], { env: { ...process.env, SPHRAGIS_NO_OFFER: '1' } }).catch(error => error);
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, new RegExp(platformName()));
  assert.match(failed.stderr, /--randomx-helper/);
  assert.match(failed.stderr, /Install Sphragis again/, 'an installed copy has no tools folder to build it with');
});
