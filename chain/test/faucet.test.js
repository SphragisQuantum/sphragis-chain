import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Faucet, GIFT, PER_VISITOR } from '../faucet.js';
import { startNode } from '../node.js';
import { home, visitor } from '../limits.js';
import { Queue } from '../queue.js';
import { REWARD_WAIT } from '../rules.js';
import { balance, makeBlock, mine, mineMany, network, newChain, person } from './helpers.js';

const tap = person('tap');
const people = ['ana', 'ben', 'cat', 'dan'].map(person);
const DAY = 24 * 60 * 60 * 1000;

function setUp() {
  const chain = newChain();
  const queue = new Queue(chain);
  chain.onChange = ({ returned }) => queue.refresh(returned);
  const clock = { now: 0 };
  const faucet = new Faucet({ chain, queue, submit: bytes => queue.add(bytes), keys: tap.keys, now: () => clock.now });
  const mineAll = () => mine(chain, { payments: queue.pick().map(payment => payment.bytes) });
  return { chain, queue, faucet, clock, mineAll, fill: () => { mineMany(chain, 3, { miner: tap.address }); mineMany(chain, REWARD_WAIT); } };
}

test('the faucet sends mined coins, also to several people at once', async () => {
  const { chain, faucet, mineAll, fill } = setUp();
  await assert.rejects(faucet.give(people[0].address, '1.1.1.1'), /empty/);
  fill();
  // The failed try didn't count, so the same person can ask again.
  const answers = await Promise.all(people.slice(0, 3).map((who, i) => faucet.give(who.address, `1.1.1.${i}`)));
  assert.equal(new Set(answers.map(answer => answer.id)).size, 3);
  assert.equal(answers[0].amount, GIFT);
  mineAll();
  for (const who of people.slice(0, 3)) assert.equal(balance(chain, who), GIFT);
});

test('one address can ask once a day, even twice at the same moment', async () => {
  const { faucet, clock, mineAll, fill } = setUp();
  fill();
  const results = await Promise.allSettled([faucet.give(people[0].address, '1.1.1.1'), faucet.give(people[0].address, '2.2.2.2')]);
  assert.deepEqual(results.map(result => result.status), ['fulfilled', 'rejected']);
  mineAll();
  clock.now = DAY - 1;
  await assert.rejects(faucet.give(people[0].address, '3.3.3.3'), /day/);
  clock.now = DAY;
  await faucet.give(people[0].address, '3.3.3.3');
});

test('one visitor can ask a few times a day', async () => {
  const { faucet, fill } = setUp();
  fill();
  for (let i = 0; i < PER_VISITOR; i++) await faucet.give(people[i].address, home(`2001:db8:1:2::${i}`)); // one home connection
  await assert.rejects(faucet.give(people[PER_VISITOR].address, home('2001:db8:1:2:9:9:9:9')), /day/);
  await faucet.give(people[PER_VISITOR].address, home('2001:db8:1:300::1'));
});

test('a failed try never uses up the day: not the address’s turn, and not the visitor’s', async () => {
  const chain = newChain(), queue = new Queue(chain), clock = { now: 0 };
  let broken = true;
  const submit = bytes => { if (broken) throw new Error('The node refused this.'); return queue.add(bytes); };
  const faucet = new Faucet({ chain, queue, submit, keys: tap.keys, now: () => clock.now });
  // Empty faucet: every try fails, however often it is asked.
  for (let i = 0; i < PER_VISITOR + 2; i++) await assert.rejects(faucet.give(people[0].address, '1.1.1.1'), /empty/);
  mineMany(chain, 3, { miner: tap.address }); mineMany(chain, REWARD_WAIT);
  // Filled, but the node refuses the payment: still nothing counted.
  for (let i = 0; i < PER_VISITOR + 2; i++) await assert.rejects(faucet.give(people[0].address, '1.1.1.1'), /refused/);
  // Two at the same moment, and the first one fails: the second is not told "already had".
  const both = await Promise.allSettled([faucet.give(people[1].address, '1.1.1.1'), faucet.give(people[1].address, '1.1.1.1')]);
  assert.deepEqual(both.map(r => r.reason?.message), ['The node refused this.', 'The node refused this.']);
  broken = false;
  // Now it works: the same address and the same visitor get their full day's turns.
  for (let i = 0; i < PER_VISITOR; i++) assert.equal((await faucet.give(people[i].address, '1.1.1.1')).amount, GIFT);
  await assert.rejects(faucet.give(people[0].address, '9.9.9.9'), /This address already had/);
  // The visitor's own limit is worded differently, so a wallet doesn't take the address as served.
  const fourth = await faucet.give(people[3].address, '1.1.1.1').catch(error => error);
  assert.match(fourth.message, /Your connection/); assert.doesNotMatch(fourth.message, /already had/);
  assert.equal((await faucet.give(people[3].address, '2.2.2.2')).amount, GIFT, 'that address can still be served from elsewhere');
});

test('after a restart the chain still knows who had a gift today', async () => {
  const { chain, queue, faucet, mineAll, fill } = setUp();
  fill();
  await faucet.give(people[0].address, '1.1.1.1');
  mineAll();
  // The node starts again: a new faucet with empty limits, on the same chain. Its blocks are a moment old.
  const later = chain.now() + 60, clock = { now: 0 };
  chain.now = () => later;
  const restarted = new Faucet({ chain, queue, submit: bytes => queue.add(bytes), keys: tap.keys, now: () => clock.now });
  await assert.rejects(restarted.give(people[0].address, '5.5.5.5'), /This address already had testnet SPHR today/);
  assert.equal((await restarted.give(people[1].address, '5.5.5.5')).amount, GIFT, 'someone else is served');
  await assert.rejects(restarted.give(people[1].address, '6.6.6.6'), /already had/, 'also while that gift waits for its block');
  mineAll();
  clock.now = DAY - 120_000;
  await assert.rejects(restarted.give(people[0].address, '5.5.5.5'), /already had/, 'not yet a day since the first gift');
  clock.now = DAY;
  assert.equal((await restarted.give(people[0].address, '5.5.5.5')).amount, GIFT, 'a day after the gift, it gets the next');
});

test('an IPv6 visitor is counted by home network (the first 56 bits), not by single address', () => {
  const from = ip => visitor({ headers: { 'x-forwarded-for': `6.6.6.6, ${ip}` } });
  assert.equal(from('2001:db8:1:2::1'), from('2001:db8:1:2:ffff:ffff:ffff:ffff'));
  assert.equal(from('2001:DB8:1:2:0:0:0:7'), from('2001:db8:1:2::8'));
  assert.equal(from('2001:db8:0:0:1::5'), from('2001:db8::2:0:0:9'));
  assert.equal(from('2001:db8:1:2::1'), from('2001:db8:1:3::1'), 'a home may have 256 networks of its own');
  assert.notEqual(from('2001:db8:1:200::1'), from('2001:db8:1:300::1'));
  assert.notEqual(from('::1'), from('1::1'));
  // An IPv4 visitor stays one visitor, also when it is written the IPv6 way.
  assert.equal(from('::ffff:1.2.3.4'), from('1.2.3.4'));
  assert.notEqual(from('::ffff:1.2.3.4'), from('::ffff:1.2.3.5'));
  // What the visitor wrote in front is not trusted, and no address at all is this computer.
  assert.equal(visitor({ headers: { 'x-forwarded-for': '9.9.9.9, 1.2.3.4' } }), 'visitor 1.2.3.4');
  assert.equal(visitor({ headers: {} }), 'visitor on this computer');
});

test('the API gives coins, and describes the network for the testnet page', async t => {
  const folder = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  const node = await startNode({ network, folder, port: 4304, api: 4318, faucet: tap.keys, site: 'https://example.com' });
  t.after(async () => {
    await node.close();
    rmSync(folder, { recursive: true, force: true });
  });
  mine(node.chain, { miner: tap.address });
  mineMany(node.chain, REWARD_WAIT);
  const ask = async (body, headers = { 'content-type': 'application/json' }) => {
    const response = await fetch('http://127.0.0.1:4318/api/faucet', { method: 'POST', headers, body: JSON.stringify(body) });
    return { code: response.status, ...await response.json() };
  };
  const given = await ask({ address: people[0].address });
  assert.deepEqual(given, { code: 200, id: node.queue.pick()[0].id, amount: String(GIFT) });
  for (const body of [{}, null, { address: 5 }, { address: '0xwrong' }, { address: '0x52908400098527886e0f7030069857d2e4169ee7' }]) assert.equal((await ask(body)).code, 400);
  // Another website can't use a visitor's turn: browsers send this type without asking first.
  assert.equal((await ask({ address: people[1].address }, { 'content-type': 'text/plain' })).code, 400);
  assert.equal((await ask({ address: people[0].address })).code, 429);

  const response = await fetch('http://127.0.0.1:4318/api/network', { headers: { origin: 'https://example.com' } });
  assert.equal(response.headers.get('access-control-allow-origin'), 'https://example.com');
  assert.deepEqual(await response.json(), {
    name: 'Sphragis test', id: 'sphragis-instant', prefix: '0x', blockTime: 'About 60 seconds', mining: 'Proof of work, scrypt',
    reward: '10 testnet SPHR a block', fees: 'At least 0.0001 SPHR for each 1,000 bytes. All of it goes to the miner',
    signatures: 'ML-DSA-65 and SLH-DSA-SHA2-128s', unit: '0.00000001 SPHR', blockSize: '1 MB', features: { keyChange: true, keysOnce: true, replace: true },
    version: JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version,
  });
  node.chain.add(makeBlock(node.chain)); // still running
});

test('a node without a faucet says so', async t => {
  const folder = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  const node = await startNode({ network, folder, port: 4304, api: 4319 });
  t.after(async () => {
    await node.close();
    rmSync(folder, { recursive: true, force: true });
  });
  const response = await fetch('http://127.0.0.1:4319/api/faucet', { method: 'POST', body: '{}' });
  assert.equal(response.status, 404);
  assert.match((await response.json()).error, /faucet/);
});
