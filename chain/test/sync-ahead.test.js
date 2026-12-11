// Catching up asks for several blocks ahead, so a far-away node doesn't cost a round trip for every block.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { concat, fromHex, fromNumber, toHex, toNumber } from '../bytes.js';
import { startNode } from '../node.js';
import { encodeMessage, TYPES } from '../peers.js';
import { mineMany, network, newChain, until } from './helpers.js';

test('a node that catches up asks for blocks ahead of the one it is checking, and takes them in order', async t => {
  const source = newChain();
  mineMany(source, 40);
  const blocks = new Map(source.best.slice(1).map(entry => [entry.id, source.blockBytes(entry)]));

  // A stand-in for a far-away node. It holds its first answers back until five blocks were asked for: a node that
  // asks for one block at a time would wait here for ever.
  const HOLD = 5;
  const asked = [], sockets = new Set();
  let held = [], most = 0, answered = 0;
  const server = createServer(socket => {
    sockets.add(socket.on('error', () => {}));
    socket.write(encodeMessage(TYPES.hello, concat(fromHex(network.genesis), fromNumber(source.tip.work, 32), new Uint8Array(8))));
    let buffer = Buffer.alloc(0);
    socket.on('data', data => {
      buffer = Buffer.concat([buffer, data]);
      while (buffer.length >= 5 && buffer.length >= 5 + Number(toNumber(buffer.subarray(1, 5)))) {
        const type = buffer[0], size = Number(toNumber(buffer.subarray(1, 5))), body = buffer.subarray(5, 5 + size);
        buffer = buffer.subarray(5 + size);
        if (type === TYPES.getHeaders) {
          const from = source.entries.get(toHex(body.subarray(0, 32)))?.height ?? 0;
          socket.write(encodeMessage(TYPES.headers, concat(...source.best.slice(from + 1).map(entry => entry.header))));
        }
        if (type === TYPES.getBlock) {
          const id = toHex(body);
          asked.push(id);
          held.push(id);
          most = Math.max(most, asked.length - answered);
          if (asked.length < HOLD) continue;
          for (const next of held) socket.write(encodeMessage(TYPES.block, blocks.get(next)));
          answered += held.length;
          held = [];
        }
      }
    });
  });
  await new Promise(resolve => server.listen(4307, '127.0.0.1', resolve));
  const folder = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  const node = await startNode({ network, folder, port: 4304, peers: [4307], retry: 100 });
  t.after(async () => {
    await node.close();
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
    rmSync(folder, { recursive: true, force: true });
  });

  await until(() => node.chain.tip.id === source.tip.id);
  assert.deepEqual(asked, source.best.slice(1).map(entry => entry.id), 'every block once, in order');
  assert.ok(most >= HOLD && most <= 16, `it asked up to ${most} blocks ahead`);
});
