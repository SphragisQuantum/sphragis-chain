import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { powHash } from '../block.js';
import { fromHex, fromNumber, toHex } from '../bytes.js';
import { startNode } from '../node.js';
import { REWARD_WAIT } from '../rules.js';
import { MAX_WORK, MAX_WORK_SENT } from '../work.js';
import { balance, mine, mineMany, network, pay, person } from './helpers.js';

const ana = person('ana');
const ben = person('ben');
const cat = person('cat');
let port = 4313;

async function setUp(t) {
  const folder = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  const node = await startNode({ network, folder, port: 4304, api: ++port });
  t.after(async () => {
    await node.close();
    rmSync(folder, { recursive: true, force: true });
  });
  const ask = async (query, body, ip = '1.1.1.1') => {
    const response = await fetch(`http://127.0.0.1:${port}/api/work${query}`, {
      headers: { 'x-forwarded-for': ip }, ...(body && { method: 'POST', body: JSON.stringify(body) }),
    });
    return { code: response.status, ...await response.json() };
  };
  return { node, ask, get: (who, ip) => ask(`?miner=${who.address}`, undefined, ip), send: (header, ip) => ask('', { header }, ip) };
}
// What a visitor's browser does.
function solve({ header, target }) {
  const bytes = fromHex(header);
  for (let nonce = 0; powHash(bytes) > BigInt(`0x${target}`); nonce++) bytes.set(fromNumber(nonce, 8), bytes.length - 8);
  return toHex(bytes);
}

test("a visitor's browser mines a block, with the waiting payments in it", async t => {
  const { node, get, send } = await setUp(t);
  mine(node.chain, { miner: ana.address });
  mineMany(node.chain, REWARD_WAIT);
  node.submit(pay(ana, ben));
  const work = await get(cat);
  assert.match(work.target, /^[0-9a-f]{64}$/);
  node.submit(pay(ana, ben, { nonce: 1n })); // arrives after the work was handed out
  const answer = await send(solve(work));
  assert.deepEqual(answer, { code: 200, height: 22, id: node.chain.tip.id });
  assert.equal(node.chain.tip.miner, cat.address);
  assert.equal(balance(node.chain, ben), 100n);
  assert.equal(node.queue.size, 1);
});

test('late, invented and unfinished work is refused in plain words', async t => {
  const { node, get, send, ask } = await setUp(t);
  const late = solve(await get(cat));
  mine(node.chain);
  const size = node.chain.entries.size;
  assert.match((await send(late)).error, /first/);
  const work = await get(cat);
  const invented = fromHex(solve(work));
  invented[40] ^= 1; // payments we never handed out
  assert.match((await send(toHex(invented))).error, /old/);
  for (const header of ['', 'zz', '00', 5, null]) assert.equal((await send(header)).code, 400);
  assert.equal((await ask('?miner=0xwrong')).code, 400);
  assert.equal((await ask('')).code, 400);
  assert.equal(node.chain.entries.size, size, 'nothing was saved');
});

test('one visitor can only ask so often, without stopping the others', async t => {
  const { get, send } = await setUp(t);
  for (let i = 0; i < MAX_WORK; i++) assert.equal((await get(cat)).code, 200);
  assert.equal((await get(cat)).code, 429);
  assert.equal((await get(cat, '2.2.2.2')).code, 200);
  for (let i = 0; i < MAX_WORK_SENT; i++) assert.equal((await send('00')).code, 400);
  assert.equal((await send('00')).code, 429);
});

test('web miners get no work while mining is paused', async () => {
  const { Work } = await import('../work.js');
  const { newChain } = await import('./helpers.js');
  const { Queue } = await import('../queue.js');
  const chain = newChain();
  let paused = true;
  const work = new Work({ chain, queue: new Queue(chain), paused: () => paused });
  assert.throws(() => work.give(ana.address), /No peers, mining paused/);
  paused = false;
  assert.ok(work.give(ana.address).header);
});
