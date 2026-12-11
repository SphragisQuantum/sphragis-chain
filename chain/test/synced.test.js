// `synced` in GET /api/status is what miners, the wallet and the live screen show as "Synced" or "Catching up".
// It must be false for as long as this node still has blocks to fetch, however long that takes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect, createServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { concat, fromHex, fromNumber } from '../bytes.js';
import { startNode } from '../node.js';
import { encodeMessage, TYPES } from '../peers.js';
import { mineMany, network, until } from './helpers.js';

let api = 4330; // each test gets its own, so fetch never reuses a closed connection
const FAR_AHEAD = 1_000_000n; // work, on a network where a block is worth 1

function starter(t) {
  const root = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  const closing = [];
  t.after(async () => {
    for (const close of closing.reverse()) await close();
    rmSync(root, { recursive: true, force: true });
  });
  const start = async (port, options = {}) => {
    const node = await startNode({ network, folder: join(root, String(port)), port, retry: 100, aloneAfter: 200, ...options });
    closing.push(() => node.close());
    return node;
  };
  return { start, closing };
}
const status = async () => (await fetch(`http://127.0.0.1:${api}/api/status`)).json();
const hello = work => encodeMessage(TYPES.hello, concat(fromHex(network.genesis), fromNumber(work, 32), new Uint8Array(8)));

// A stand-in for the seed node while a download is slow: it says how much work its chain has, and the blocks
// haven't arrived yet.
async function slowSeed(port, closing) {
  const sockets = new Set();
  const server = createServer(socket => {
    sockets.add(socket.on('error', () => {}));
    socket.write(hello(FAR_AHEAD));
  });
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  closing.push(() => new Promise(resolve => {
    for (const socket of sockets) socket.destroy();
    server.close(resolve);
  }));
}

test('a node that is still far behind the node it connected to does not say synced, however long the download takes', async t => {
  const { start, closing } = starter(t);
  await slowSeed(4307, closing);
  // `catchUp` is how long a node waits before the 6-block limit applies again (10 minutes on a real node).
  // A full download of the testnet takes longer than that, which is how miner 0.5.0 said "Synced" 600 blocks behind.
  const node = await start(4304, { peers: [4307], api: ++api, catchUp: 100 });
  mineMany(node.chain, 3); // it has some recent blocks of its own, like a node half way through a download
  await until(() => node.peers.count === 1);
  await until(() => !node.chain.alone); // the wait is over
  const { synced, sync, peers, height } = await status();
  assert.deepEqual({ peers, height }, { peers: 1, height: 3 });
  assert.equal(sync.best, String(FAR_AHEAD), 'the status shows how far there is to go');
  assert.equal(synced, false, 'still catching up');
});

test('a stranger who only claims a longer chain can not make a public node say it is behind', async t => {
  const { start } = starter(t);
  const node = await start(4304, { api: ++api, open: true, catchUp: 100 });
  const friend = await start(4305, { peers: [4304] });
  mineMany(node.chain, 3);
  await until(() => friend.chain.tip.id === node.chain.tip.id && !node.chain.alone);
  assert.equal((await status()).synced, true);

  const stranger = connect(4304, '127.0.0.1').on('error', () => {});
  await once(stranger, 'connect');
  stranger.write(hello(FAR_AHEAD)); // no headers, no blocks: only its word
  await until(() => node.peers.count === 2);
  const { synced, sync } = await status();
  assert.equal(synced, true, 'its word alone changes nothing');
  assert.equal(sync.best, sync.work);
  stranger.destroy();
  await until(() => node.peers.count === 1);

  // Headers are different: they carry the mining work itself, so a stranger who has sent them is believed.
  const proved = { ready: true, work: 0n, sync: { last: { work: node.chain.tip.work + 10n } }, socket: { destroyed: true, destroy() {} } };
  node.peers.connections.add(proved);
  assert.equal((await status()).synced, false);
  proved.far = true; // unless it's a branch this node refuses to move to
  assert.equal((await status()).synced, true);
  node.peers.connections.delete(proved);
});

test('a node says synced once it has every block, and not synced again when it falls behind', async t => {
  const { start } = starter(t);
  const seed = await start(4305);
  mineMany(seed.chain, 30);
  const node = await start(4304, { peers: [4305], api: ++api });
  await until(() => node.chain.tip.id === seed.chain.tip.id && !node.chain.alone);
  assert.equal((await status()).synced, true);

  // The seed gets 10 blocks ahead and this node hasn't fetched them yet (as after a laptop wakes from sleep).
  const [peer] = node.peers.connections;
  peer.work = seed.chain.tip.work + 10n;
  assert.equal(node.chain.synced(), true, 'the 6-block limit still applies: that is a different question');
  assert.equal((await status()).synced, false);
  // A block or two is normal: a new block is announced a moment before it arrives.
  peer.work = node.chain.tip.work + 2n;
  assert.equal((await status()).synced, true);
});
