// Nodes on a network with `links: 'pq'`: every link is encrypted (links.js), and mismatches end without bans.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect, createServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { concat, fromHex, fromNumber } from '../bytes.js';
import { ACCEPT_SIZE, answer, canEncrypt, finish, makeIdentity, OPEN_SIZE, startOpen } from '../links.js';
import { startNode } from '../node.js';
import { encodeMessage, messageLimits, peerKey, Peers, readPeer, TYPES } from '../peers.js';
import { COIN, REWARD_WAIT } from '../rules.js';
import { balance, mine, mineMany, network, newChain, pay, person, until } from './helpers.js';

const pq = { ...network, links: 'pq' }; // the same chain as `instant`, with encrypted links
const options = { skip: !canEncrypt() && 'this Node.js has no ML-KEM-768' };
const ana = person('ana');
const ben = person('ben');
const largest = Math.max(...Object.values(messageLimits(pq)));

// Nodes in throwaway folders on ports 4360 and up. Each test stops its own.
function starter(t) {
  const root = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  const running = new Set();
  t.after(async () => {
    await Promise.all([...running].map(node => node.close()));
    rmSync(root, { recursive: true, force: true });
  });
  return async (port, peers = [], more = {}) => {
    const node = await startNode({ network: pq, folder: join(root, String(port)), port, peers, retry: 100, ...more });
    const { close } = node;
    node.close = () => (running.delete(node), close());
    running.add(node);
    return node;
  };
}
const same = (...nodes) => () => new Set(nodes.map(node => node.chain.tip.id)).size === 1;
const isDropped = socket => until(() => socket.closed || socket.destroyed || socket.readableEnded);

function readExactly(socket, length) {
  return new Promise((resolve, reject) => {
    let got = Buffer.alloc(0);
    const take = chunk => {
      got = Buffer.concat([got, chunk]);
      if (got.length < length) return;
      socket.off('data', take).pause();
      resolve(got.subarray(0, length));
    };
    socket.on('data', take).once('close', () => reject(new Error('closed during the handshake')));
  });
}

// A node of our own making: finishes the handshake, then sends whatever frames the test wants.
async function rogue(port, on = pq) {
  const socket = connect(port, '127.0.0.1');
  socket.on('error', () => {});
  await once(socket, 'connect');
  const { open, secrets } = startOpen();
  socket.write(open);
  const { keys } = finish(secrets, open, await readExactly(socket, ACCEPT_SIZE), on);
  socket.resume();
  const hello = () => concat(fromHex(newChain().tip.id), fromNumber(0n, 32), new Uint8Array(8));
  return { socket, frame: (type, body) => keys.send.seal(encodeMessage(type, body)), seal: message => keys.send.seal(message), hello };
}

// Passes bytes between two ports and keeps a copy of everything, so a test can see what crosses the wire.
async function tap(port, to) {
  const seen = [];
  const server = createServer(inside => {
    const outside = connect(to, '127.0.0.1');
    for (const socket of [inside, outside]) socket.on('error', () => {}).on('data', chunk => seen.push(Buffer.from(chunk)));
    inside.pipe(outside).pipe(inside);
    inside.on('close', () => outside.destroy());
    outside.on('close', () => inside.destroy());
  });
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  return { seen, close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); }) };
}

test('two pq nodes sync blocks and pass payments, and nothing on the wire is a plain message', options, async t => {
  const start = starter(t);
  const a = await start(4360);
  const wire = await tap(4361, 4360);
  t.after(wire.close);
  const b = await start(4362, [4361]); // through the tap
  const c = await start(4363, [4362]);
  mine(a.chain, { miner: ana.address });
  mineMany(a.chain, REWARD_WAIT);
  await until(same(a, b, c));
  assert.equal(c.chain.tip.height, REWARD_WAIT + 1);

  c.submit(pay(ana, ben, { amount: COIN }));
  await until(() => a.queue.size === 1);
  mine(a.chain, { payments: a.queue.pick().map(payment => payment.bytes) });
  await until(same(a, b, c));
  assert.equal(balance(c.chain, ben), COIN);
  assert.deepEqual(c.chain.accounts, a.chain.accounts);

  const bytes = Buffer.concat(wire.seen);
  assert.ok(bytes.length > 10_000, `only ${bytes.length} bytes crossed`);
  assert.equal(bytes.indexOf(Buffer.from([TYPES.hello, 0, 0, 0, 72])), -1, 'a plain hello crossed the wire');
  assert.equal(bytes.indexOf(Buffer.from(c.chain.best[1].header)), -1, 'a plain header crossed the wire');
});

test('on pq links, every node moves to the chain with more work', options, async t => {
  const start = starter(t);
  const a = await start(4360, [], { batch: 2 });
  let b = await start(4361, [4360], { batch: 2 });
  mine(a.chain, { miner: ana.address });
  mineMany(a.chain, REWARD_WAIT);
  await until(same(a, b));
  await b.close();
  b = await start(4361, [], { batch: 2 });
  mineMany(a.chain, 3);
  mineMany(b.chain, 5, { miner: ben.address });
  const winner = b.chain.tip.id;
  await b.close();
  b = await start(4361, [4360], { batch: 2 });
  await until(same(a, b));
  assert.equal(a.chain.tip.id, winner);
});

test('a plain node and a pq node, or pq nodes of two networks, fail to talk and ban nobody', options, async t => {
  const start = starter(t);
  const logs = { plain: [], pq: [], other: [] }; // a plain dialler only sees the link close: it can't know why
  const log = name => line => logs[name].push(line);
  const plain = await start(4360, [], { network, banLoopback: true, log: log('plain') });
  const listener = await start(4361, [4360], { banLoopback: true, log: log('pq') }); // a pq node dials the plain one
  const plainDialler = await start(4362, [4361], { network, banLoopback: true });
  const other = await start(4363, [4361], { network: { ...pq, name: 'sphragis-other' }, banLoopback: true, log: log('other') });
  const another = /another kind of link|another network|did not sign this link for this network: it is on another network/; // the signature covers the network: another network's accept fails it
  await until(() => Object.values(logs).every(lines => lines.some(line => another.test(line))));
  for (const node of [plain, listener, plainDialler, other]) {
    assert.equal(node.peers.bans.size, 0);
    assert.equal(node.peers.count, 0);
  }
  for (const lines of Object.values(logs)) assert.ok(!lines.some(line => /Banned/.test(line)), lines.join('\n'));
});

test('a node that connects and sends nothing is dropped after the patience time', options, async t => {
  await starter(t)(4360, [], { patience: 500 });
  const socket = connect(4360, '127.0.0.1');
  socket.on('error', () => {});
  await once(socket, 'connect');
  const started = Date.now();
  await isDropped(socket.resume());
  assert.ok(Date.now() - started >= 400, `dropped after ${Date.now() - started} ms`);
});

test('a frame longer than the largest message + 21 is refused from its length alone', options, async t => {
  const logs = [];
  const node = await starter(t)(4360, [], { banLoopback: true, log: line => logs.push(line) });
  const later = await rogue(4360);
  later.socket.write(later.frame(TYPES.hello, later.hello()));
  await until(() => node.peers.count === 1);
  later.socket.write(fromNumber(largest + 21, 4)); // only the length: memory for the rest would be set aside
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.ok(!later.socket.destroyed && !later.socket.readableEnded, 'a frame of the largest size was refused');
  const big = await rogue(4360);
  big.socket.write(big.frame(TYPES.hello, big.hello()));
  await until(() => node.peers.count === 2);
  big.socket.write(fromNumber(largest + 22, 4)); // only the length: memory for the rest would be set aside
  await isDropped(big.socket);
  assert.ok(logs.some(line => /A frame was too big/.test(line)), logs.join('\n'));
  assert.equal(node.peers.bans.size, 1, 'a frame too big after hello is a cheat');
  later.socket.write(Buffer.alloc(largest + 21)); // garbage of the largest size: a cheat once a frame has opened
  await isDropped(later.socket);
  assert.equal(node.peers.bans.size, 1, 'after a frame opened, it is a cheat');
});

test('before a frame opens, a first frame of any size but a sealed hello is refused, with no ban', options, async t => {
  const node = await starter(t)(4360, [], { banLoopback: true });
  const helloFrame = 5 + messageLimits(pq)[TYPES.hello] + 16;
  for (const length of [largest + 21, helloFrame + 1, helloFrame - 1, 16]) {
    const peer = await rogue(4360);
    peer.socket.write(fromNumber(length, 4)); // only the length: nothing more comes, so only the length can refuse it
    await isDropped(peer.socket);
  }
  assert.equal(node.peers.bans.size, 0, 'before any frame opened, it may be another network');
  const fits = await rogue(4360);
  fits.socket.write(fromNumber(helloFrame, 4));
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.ok(!fits.socket.destroyed && !fits.socket.readableEnded, 'a first frame of a hello\'s size was refused');
});

test('handshakes from one home are limited by a token bucket; reserved homes are not', options, async t => {
  const start = starter(t);
  const logs = [];
  const node = await start(4360, [], { banLoopback: true, handshakeRate: 0.001, handshakeBurst: 2, log: line => logs.push(line) });
  await rogue(4360);
  await rogue(4360);
  await assert.rejects(rogue(4360), /closed during the handshake/); // refused before any crypto: no accept comes
  assert.equal(node.peers.bans.size, 0);
  const reserved = await start(4361, [], { handshakeRate: 0.001, handshakeBurst: 1, reserve: ['127.0.0.1'] });
  for (let i = 0; i < 3; i++) await rogue(4361);
  assert.equal(reserved.peers.bans.size, 0);
});

test('handshakes from all homes together are limited by a ceiling; reserved homes are outside it', options, async t => {
  const start = starter(t);
  const node = await start(4360, [], { banLoopback: true, handshakeBurst: 10, handshakeCeiling: 2 });
  await rogue(4360);
  await rogue(4360);
  await assert.rejects(rogue(4360), /closed during the handshake/); // the home still has tokens: the ceiling refused it
  assert.equal(node.peers.bans.size, 0);
  const reserved = await start(4361, [], { handshakeCeiling: 1, reserve: ['127.0.0.1'] });
  for (let i = 0; i < 3; i++) await rogue(4361);
  assert.equal(reserved.peers.bans.size, 0);
});

test('an inner message shorter than its type and length is a cheat', options, async t => {
  const logs = [];
  const node = await starter(t)(4360, [], { banLoopback: true, log: line => logs.push(line) });
  const { socket, frame, seal, hello } = await rogue(4360);
  socket.write(frame(TYPES.hello, hello()));
  await until(() => node.peers.count === 1);
  socket.write(seal(Uint8Array.of(TYPES.tip, 0xff, 0xff, 0xff))); // 4 bytes: a length can't be read from them
  await isDropped(socket);
  assert.ok(logs.some(line => /too big or had an unknown type/.test(line)), logs.join('\n'));
  assert.equal(node.peers.bans.size, 1);
});

test('a link reset during the handshake is not called another kind of link', options, async t => {
  const logs = [];
  const node = await starter(t)(4360, [], { log: line => logs.push(line) });
  const socket = connect(4360, '127.0.0.1');
  socket.on('error', () => {});
  await once(socket, 'connect');
  socket.write(startOpen().open.subarray(0, 100));
  await until(() => node.peers.connections.size === 1);
  socket.resetAndDestroy();
  await until(() => node.peers.connections.size === 0);
  assert.ok(!logs.some(line => /another kind of link/.test(line)), logs.join('\n'));
});

test('a node speaking a newer version of links is told so at once, with no ban', options, async t => {
  const logs = [];
  const node = await starter(t)(4360, [], { banLoopback: true, log: line => logs.push(line) });
  const socket = connect(4360, '127.0.0.1');
  socket.on('error', () => {});
  await once(socket, 'connect');
  const newer = Buffer.from(startOpen().open.subarray(0, 100)); // a shorter handshake than this version's
  newer[0] = 2;
  socket.write(newer);
  await isDropped(socket);
  assert.ok(logs.some(line => /another version of encrypted links/.test(line)), logs.join('\n'));
  assert.equal(node.peers.bans.size, 0);
});

test('a corrupted frame after the handshake gets the node banned', options, async t => {
  const logs = [];
  const node = await starter(t)(4360, [], { banLoopback: true, log: line => logs.push(line) });
  const { socket, frame, hello } = await rogue(4360);
  socket.write(frame(TYPES.hello, hello()));
  await until(() => node.peers.count === 1);
  const bad = frame(TYPES.tip, fromNumber(1n, 32));
  bad[bad.length - 1] ^= 1;
  socket.write(bad);
  await isDropped(socket);
  assert.ok(logs.some(line => /Banned/.test(line)), logs.join('\n'));
  assert.equal(node.peers.bans.size, 1);
});

// A listener of our own making: answers every open with `identity`, then does whatever `then` says with the socket.
async function fakeListener(port, identity, then = () => {}) {
  const sockets = new Set();
  let links = 0;
  const server = createServer(async socket => {
    sockets.add(socket);
    socket.on('error', () => {}).on('close', () => sockets.delete(socket));
    try {
      const { accept, keys } = answer(await readExactly(socket, OPEN_SIZE), pq, identity);
      links++;
      socket.write(accept);
      await then(socket, keys);
    } catch {}
  });
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  return { links: () => links, close: () => new Promise(resolve => { sockets.forEach(socket => socket.destroy()); server.close(resolve); }) };
}

const mismatchLine = (peer, shown, expected) => `${peer} showed a different identity (${shown}) than expected (${expected}). Someone may be in the middle, or that node got a new identity. Only if its owner confirms the new one, start with --peer ${peer}#${shown}.`;

test('a pinned peer links and syncs', options, async t => {
  const start = starter(t);
  const a = await start(4360);
  const b = await start(4361, [`4360#${a.peers.identity.fingerprint}`]);
  mineMany(a.chain, 3);
  await until(same(a, b));
  assert.equal(b.peers.known.get('127.0.0.1:4360'), a.peers.identity.fingerprint);
});

test('a node in the middle with its own key is refused, logged once, never banned', options, async t => {
  const start = starter(t);
  const logs = [];
  const listener = await start(4360, [], { banLoopback: true });
  // The middle: answers the dialler with its own identity, and dials the real listener itself.
  const middle = await fakeListener(4361, makeIdentity(), async () => {
    const onward = connect(4360, '127.0.0.1');
    onward.on('error', () => {});
    await once(onward, 'connect');
    const { open, secrets } = startOpen();
    onward.write(open);
    finish(secrets, open, await readExactly(onward, ACCEPT_SIZE), pq);
  });
  t.after(middle.close);
  const expected = listener.peers.identity.fingerprint;
  const dialler = await start(4362, [`4361#${expected}`], { banLoopback: true, log: line => logs.push(line) });
  await until(() => middle.links() >= 3);
  assert.equal(dialler.peers.count, 0);
  assert.equal(dialler.peers.bans.size, 0);
  assert.equal(listener.peers.bans.size, 0);
  const shown = logs.find(line => /showed a different identity/.test(line))?.match(/\(([0-9a-f]{64})\)/)[1];
  assert.equal(logs.filter(line => line === mismatchLine('127.0.0.1:4361', shown, expected)).length, 1, logs.join('\n'));
  assert.equal(logs.filter(line => /showed a different identity/.test(line)).length, 1, logs.join('\n'));
  assert.ok(!logs.some(line => /Disconnected a node/.test(line)), logs.join('\n'));
  assert.equal(dialler.peers.known.get('127.0.0.1:4361'), undefined);
});

test('a first link is remembered after its hello opens, then enforced', options, async t => {
  const start = starter(t);
  const logs = [];
  let listener = await start(4360);
  const dialler = await start(4361, [4360], { log: line => logs.push(line) });
  const first = listener.peers.identity.fingerprint;
  await until(() => dialler.peers.count === 1);
  assert.equal(dialler.peers.known.get('127.0.0.1:4360'), first);
  assert.ok(logs.includes(`Remembered 127.0.0.1:4360 as ${first}. Check it with the node's owner if you can.`), logs.join('\n'));
  await listener.close();
  listener = await start(4360, [], { identity: makeIdentity() });
  const shown = listener.peers.identity.fingerprint;
  await until(() => logs.includes(mismatchLine('127.0.0.1:4360', shown, first)));
  assert.equal(dialler.peers.count, 0);
  assert.equal(dialler.peers.known.get('127.0.0.1:4360'), first);
});

test('a link whose first frame never opens is not remembered', options, async t => {
  const start = starter(t);
  const helloFrame = 5 + messageLimits(pq)[TYPES.hello] + 16;
  const fake = await fakeListener(4360, makeIdentity(), socket => socket.write(concat(fromNumber(helloFrame, 4), new Uint8Array(helloFrame))));
  t.after(fake.close);
  const dialler = await start(4361, [4360]);
  await until(() => fake.links() >= 2);
  assert.equal(dialler.peers.known.get('127.0.0.1:4360'), undefined);
  assert.equal(dialler.peers.bans.size, 0);
});

test('host:port and host:port#fp are one dial, and a port alone is 127.0.0.1', options, () => {
  const fingerprint = 'ab'.repeat(32);
  const peers = new Peers({ chain: { network: pq }, peers: ['127.0.0.1:4300', `127.0.0.1:4300#${fingerprint}`, 4300, '4300'] });
  assert.equal(peers.dials.size, 1);
  assert.equal(peerKey('4300'), '127.0.0.1:4300');
  assert.equal(peerKey('Node.Example.org:4300#' + fingerprint), 'node.example.org:4300');
  assert.deepEqual(readPeer(`x:1#${fingerprint}`), { host: 'x', port: 1, fingerprint });
  assert.deepEqual(readPeer('x:1'), { host: 'x', port: 1 });
});

test('readPeer refuses a bad identity', () => {
  for (const text of ['x:1#abc', `x:1#${'AB'.repeat(32)}`, `x:1#${'a'.repeat(63)}`, `1#${'a'.repeat(65)}`, 'x:1#']) {
    assert.throws(() => readPeer(text), { message: 'A node identity after # is 64 letters and digits (0-9, a-f).' }, text);
  }
});

test('a pin in the address replaces a remembered one', options, async t => {
  const start = starter(t);
  const a = await start(4360);
  const known = new Map([['127.0.0.1:4360', 'cd'.repeat(32)]]);
  const b = await start(4361, [`4360#${a.peers.identity.fingerprint}`], { known });
  mineMany(a.chain, 2);
  await until(same(a, b));
  assert.equal(known.get('127.0.0.1:4360'), a.peers.identity.fingerprint);
});

test('a known-nodes store answering null is no pin: the first link works and is remembered', options, async t => {
  const start = starter(t);
  const logs = [];
  const a = await start(4360);
  const saved = new Map();
  const known = { get: key => saved.get(key) ?? null, set: (key, fingerprint) => saved.set(key, fingerprint) };
  const b = await start(4361, [4360], { known, log: line => logs.push(line) });
  mineMany(a.chain, 2);
  await until(same(a, b));
  assert.equal(saved.get('127.0.0.1:4360'), a.peers.identity.fingerprint);
  assert.ok(logs.some(line => line.startsWith('Remembered 127.0.0.1:4360 as ')), logs.join('\n'));
});

test('a known-nodes file that can\'t be written is said once, and the link stays', options, async t => {
  const start = starter(t);
  const logs = [];
  const a = await start(4360);
  const saved = new Map();
  const known = { get: key => saved.get(key), set(key, fingerprint) { saved.set(key, fingerprint); throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); } };
  const b = await start(4361, [4360], { known, log: line => logs.push(line) });
  mineMany(a.chain, 2);
  await until(same(a, b));
  const { fingerprint } = a.peers.identity;
  assert.ok(logs.includes(`Remembered 127.0.0.1:4360 as ${fingerprint}. Check it with the node's owner if you can.`), logs.join('\n'));
  assert.equal(logs.filter(line => line.startsWith('Couldn\'t save 127.0.0.1:4360\'s identity to known-nodes.json: EACCES: permission denied.')).length, 1, logs.join('\n'));
  assert.equal(b.peers.count, 1);
});
