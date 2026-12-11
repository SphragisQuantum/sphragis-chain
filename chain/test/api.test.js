import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { toHex } from '../bytes.js';
import { startNode } from '../node.js';
import { COIN, minFee, REWARD, REWARD_WAIT } from '../rules.js';
import { changeKeys, mine, mineMany, network, pay, payShort, person, release, signerChange } from './helpers.js';
import { NEXT_SIGNERS, publicKeys, reserveNetwork, SIGNERS } from './fixtures/signers.js';
// The wallet's fee rules live in the wallet's repository: the two tests that use them run where it sits next to this one.
const WALLET = new URL('../../../wallet/core/', import.meta.url);
const noWallet = !existsSync(WALLET) && 'needs the wallet next to this repository (../wallet)';
const walletFees = async () => [(await import(new URL('fees.js', WALLET))).paymentSize, (await import(new URL('reminders.js', WALLET))).replaceFee];

const ana = person('ana');
const ben = person('ben');
let port = 4313; // each test gets its own, so fetch never reuses a closed connection

async function setUp(t, on = network) {
  const folder = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  const node = await startNode({ network: on, folder, port: 4304, api: ++port });
  t.after(async () => {
    await node.close();
    rmSync(folder, { recursive: true, force: true });
  });
  nodes.set(node.chain, node);
  return { folder, node };
}
const nodes = new Map();
const node = chain => nodes.get(chain);
async function get(path, options) {
  const response = await fetch(`http://127.0.0.1:${port}/api${path}`, options);
  return { code: response.status, headers: response.headers, ...await response.json().then(body => ({ body })) };
}
const post = body => get('/payments', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) });

test('the API answers everything the explorer and wallet app need', async t => {
  const { node: { chain } } = await setUp(t);
  mine(chain, { miner: ana.address });
  mineMany(chain, REWARD_WAIT);
  const status = (await get('/status')).body;
  assert.ok(Number.isInteger(status.uptime) && status.uptime >= 0);
  delete status.uptime;
  const work = String(chain.tip.work);
  assert.deepEqual(status, {
    sync: { work, best: work }, // with no peers, the best known is this node's own chain
    network: network.name, genesis: network.genesis, height: 21, tip: chain.tip.id, difficulty: '1', peers: 0, synced: false, miningPaused: false, mining: null, waiting: 0, relayed: { in: 0, out: 0 }, public: false, minFee: '132100', feePerKB: '10000', proof: 'Proof of work, scrypt',
    features: { keyChange: true, keysOnce: true, replace: true },
  });

  const payment = pay(ana, ben, { amount: 2n * COIN });
  const { code, body: { id } } = await post({ payment: toHex(payment) });
  assert.equal(code, 200);
  const expected = { id, kind: 'payment', from: ana.address, to: ben.address, amount: '200000000', fee: '200000', nonce: '0', expires: 0 };
  assert.deepEqual((await get(`/payments/${id}`)).body, { ...expected, height: null, time: null, confirmations: 0 });
  expected.generation = 0; // once it's in a block: the key generation that signed it
  assert.equal((await get('/status')).body.waiting, 1);
  assert.equal((await get(`/accounts/${ana.address}`)).body.nextNonce, '1');

  mine(chain, { payments: [payment], miner: ben.address });
  mine(chain);
  assert.deepEqual((await get(`/payments/${id}`)).body, { ...expected, height: 22, time: chain.best[22].time, confirmations: 2 });
  const { balances, mined, ...account } = (await get(`/accounts/${ben.address}`)).body;
  assert.equal(balances.at(-1).balance, account.balance);
  assert.deepEqual([mined.count, mined.blocks[0].height], [1, 22]);
  assert.deepEqual(account, {
    address: ben.address, balance: String(2n * COIN + REWARD + 200_000n), spendable: String(2n * COIN), nonce: '0', nextNonce: '0',
    keysStored: false, generation: 0, keyChangeWaiting: false, count: 1, payments: [{ ...expected, height: 22, time: chain.best[22].time, confirmations: 2 }],
  });

  const blocks = (await get('/blocks?before=23&limit=2')).body;
  assert.deepEqual(blocks.map(block => block.height), [22, 21]);
  assert.deepEqual(blocks[0], {
    height: 22, id: chain.best[22].id, time: chain.best[22].time, miner: ben.address, payments: 1, size: 117 + 13210, difficulty: blocks[0].difficulty,
    reward: String(REWARD + 200_000n), took: blocks[0].took,
  });
  assert.equal((await get('/blocks')).body.length, 20);
  for (const key of ['22', chain.best[22].id]) assert.equal((await get(`/blocks/${key}`)).body.payments[0].id, id);
});

test('wrong requests get a plain error, and the node carries on', async t => {
  await setUp(t);
  assert.deepEqual(await post({ payment: toHex(pay(ana, ben)) }).then(({ code, body }) => [code, body]),
    [400, { error: "This account doesn't have enough coins it can spend." }]);
  for (const body of ['', '{', 'null', '[]', '{"payment":5}', '{"payment":"zz"}', { payment: 'AB' }, { payment: '' }]) {
    const answer = await post(body);
    assert.equal(answer.code, 400, JSON.stringify(body));
    assert.ok(answer.body.error);
  }
  for (const path of ['/blocks/0', '/blocks/99', '/blocks/constructor', '/payments/00', '/nothing', '/', '/%']) assert.equal((await get(path)).code, 404, path);
  for (const path of ['/accounts/0xwrong', '/accounts/%ff', '/blocks?limit=0', '/blocks?limit=1e9', '/blocks?before=-1', '/blocks?before=x']) {
    assert.equal((await get(path)).code, 400, path);
  }
  assert.equal((await get('/status', { method: 'DELETE' })).code, 404);
  assert.deepEqual(await get('/reserve').then(({ code, body }) => [code, body]), [404, { error: 'This network has no reserve.' }]);
  const huge = await post('x'.repeat(5_000_000)).catch(() => ({ code: 413 }));
  assert.equal(huge.code, 413);
  assert.equal((await get('/status')).code, 200);
});

test('a kept connection stays open long enough for the terminal wallet to sign', async t => {
  await setUp(t);
  assert.equal((await get('/status')).headers.get('keep-alive'), 'timeout=60');
});

test('only pages on this computer may read the API', async t => {
  await setUp(t);
  const allowed = async origin => (await get('/status', { headers: { origin } })).headers.get('access-control-allow-origin');
  assert.equal(await allowed('http://localhost:4181'), 'http://localhost:4181');
  assert.equal(await allowed('https://example.com'), null);
  assert.equal(await allowed('http://localhost.example.com'), null);
});

test('key changes have their own route, and short payments come with the keys that signed them', async t => {
  const { node: { chain } } = await setUp(t);
  const next = person('ana, second keys');
  mine(chain, { miner: ana.address });
  mineMany(chain, REWARD_WAIT);
  const sendKeys = body => get('/keys', { method: 'POST', body: JSON.stringify(body) });
  assert.equal((await sendKeys({ change: toHex(pay(ana, ben)) })).code, 400, 'a payment is not a key change');
  assert.equal((await sendKeys({ nope: 1 })).code, 400);
  const first = (await sendKeys({ change: toHex(changeKeys(ana, next, { short: false })) })).body;
  assert.equal(first.generation, 1);
  assert.equal((await get(`/accounts/${ana.address}`)).body.keyChangeWaiting, true);
  assert.equal((await get(`/payments/${first.id}`)).body.kind, 'keyChange');
  mine(chain, { payments: [...node(chain).queue.pick()].map(payment => payment.bytes) });
  const account = (await get(`/accounts/${ana.address}`)).body;
  assert.deepEqual([account.keysStored, account.generation, account.keyChangeWaiting], [true, 1, false]);
  assert.equal((await get(`/signed/${first.id}`)).body.keys, undefined, 'it carries its keys');

  const short = payShort(ana, ben, { keys: next.keys, nonce: 1n });
  const { id } = (await post({ payment: toHex(short) })).body;
  mine(chain, { payments: [short] });
  const signed = (await get(`/signed/${id}`)).body;
  assert.equal(signed.payment, toHex(short));
  assert.deepEqual(signed.keys, { lattice: toHex(next.keys.lattice.publicKey), hash: toHex(next.keys.hash.publicKey) });
  const network = (await get('/network')).body;
  assert.deepEqual([network.features, network.blockSize], [{ keyChange: true, keysOnce: true, replace: true }, '1 MB']);
});

test('the wallet\'s cancel replaces a waiting payment: 1 unit to yourself, same counter, the cancel fee', { skip: noWallet }, async t => {
  const [paymentSize, replaceFee] = await walletFees();
  const { node: { chain } } = await setUp(t);
  mine(chain, { miner: ana.address });
  mineMany(chain, REWARD_WAIT);
  const original = pay(ana, ben, { amount: 2n * COIN });
  const fee = replaceFee({ fee: 200_000n, size: paymentSize((await get(`/accounts/${ana.address}`)).body), perKB: 10_000n });
  // Signed first: signing takes seconds, longer than the node keeps an idle connection open.
  const [short, cancel] = [fee - 1n, fee].map(f => toHex(pay(ana, ana, { amount: 1n, fee: f })));
  const first = (await post({ payment: toHex(original) })).body;
  assert.equal((await post({ payment: short })).code, 400, 'one unit short of the cancel fee is refused');
  const { id } = (await post({ payment: cancel })).body;
  assert.deepEqual([...node(chain).queue.payments.keys()], [id]);
  assert.equal((await get(`/payments/${first.id}`)).code, 404);
  mine(chain, { payments: node(chain).queue.pick().map(payment => payment.bytes) });
  assert.ok(chain.payment(id).height, 'the cancel is in the block');
  assert.equal(chain.payment(first.id), undefined, 'the original never is');
});

test('the wallet\'s speed-up replaces a waiting payment: same recipient and amount, a higher fee, paid once', { skip: noWallet }, async t => {
  const [paymentSize, replaceFee] = await walletFees();
  const { node: { chain } } = await setUp(t);
  mine(chain, { miner: ana.address });
  mineMany(chain, REWARD_WAIT);
  const original = pay(ana, ben, { amount: 2n * COIN });
  const fee = replaceFee({ fee: 200_000n, size: paymentSize((await get(`/accounts/${ana.address}`)).body), perKB: 10_000n });
  const faster = toHex(pay(ana, ben, { amount: 2n * COIN, fee }));
  const first = (await post({ payment: toHex(original) })).body;
  const { id } = (await post({ payment: faster })).body;
  assert.notEqual(id, first.id);
  assert.deepEqual([...node(chain).queue.payments.keys()], [id]);
  mine(chain, { payments: node(chain).queue.pick().map(payment => payment.bytes) });
  assert.ok(chain.payment(id).height, 'the faster one is in the block');
  assert.equal(chain.payment(first.id), undefined, 'the original never is');
  assert.equal((await get(`/accounts/${ben.address}`)).body.balance, String(2n * COIN), 'the coins arrive once');
});

test('a payment that can expire carries its expiry block', async t => {
  const { node: { chain } } = await setUp(t);
  mine(chain, { miner: ana.address });
  mineMany(chain, REWARD_WAIT);
  const expires = chain.tip.height + 10;
  const { id } = (await post({ payment: toHex(pay(ana, ben, { expires })) })).body;
  assert.equal((await get(`/payments/${id}`)).body.expires, expires);
});

test('the reserve: its totals and signers, releases and a signer change from the queue to the chain', async t => {
  port = Math.max(port, 4330); // past 4320, which another server on this computer may hold
  const on = reserveNetwork();
  const { node: { chain, queue } } = await setUp(t, on);
  const hex = keys => publicKeys(keys).map(({ lattice, hash }) => ({ lattice: toHex(lattice), hash: toHex(hash) }));
  const fee = minFee(33_589);
  const deposit = { hash: 'cd'.repeat(32), index: 3 };
  const bytes = release(SIGNERS, { set: 0, deposit, to: ben.address, amount: 5n * COIN, fee }, { on });
  const change = signerChange(SIGNERS, { set: 1, signers: publicKeys(NEXT_SIGNERS) }, { on });
  const reserve = {
    cap: String(1000n * COIN), released: '0', releasedToday: '0', dailyLimit: String(100n * COIN), windowEnds: 40, blocksLeft: 40,
    set: 0, signers: hex(SIGNERS), waiting: null, changes: [],
  };
  assert.deepEqual((await get('/reserve')).body, reserve);

  const { code, body: { id } } = await post({ payment: toHex(bytes) });
  assert.equal(code, 200);
  const changeId = (await post({ payment: toHex(change) })).body.id;
  assert.equal(queue.releases.size + Boolean(queue.signerChange), 2, 'both reach the queue');
  const view = { id, kind: 'release', to: ben.address, amount: String(5n * COIN), fee: String(fee), deposit, set: 0, expires: 0 };
  const waiting = { height: null, time: null, confirmations: 0 };
  assert.deepEqual((await get(`/payments/${id}`)).body, { ...view, ...waiting }, 'found while it waits, with no sender or counter');
  const changeView = { id: changeId, kind: 'signerChange', set: 1, signers: hex(NEXT_SIGNERS).map(keys => ({ ...keys, kept: false })), takesEffect: null }; // every key is new
  assert.deepEqual((await get(`/payments/${changeId}`)).body, { ...changeView, ...waiting });
  assert.equal((await get('/status')).body.waiting, 2);
  assert.equal((await get('/stats')).body.waiting, 2);
  assert.deepEqual((await get('/payments')).body.waiting.map(payment => payment.id).sort(), [id, changeId].sort());
  assert.deepEqual((await get('/payments?limit=1')).body.waiting.map(payment => payment.id).sort(), [id, changeId].sort(), 'the limit never hides them');
  assert.deepEqual((await get(`/signed/${id}`)).body, { payment: toHex(bytes) }, 'it carries its signers');

  mine(chain, { payments: queue.pick().map(payment => payment.bytes) });
  const mined = { height: 1, time: chain.best[1].time, confirmations: 1 };
  assert.deepEqual((await get('/blocks/1')).body.payments, [{ ...changeView, takesEffect: 6, ...mined }, { ...view, ...mined }]);
  assert.deepEqual((await get(`/accounts/${ben.address}`)).body.payments, [{ ...view, ...mined }]);
  assert.equal((await get('/status')).body.waiting, 0);
  const released = String(5n * COIN + fee); // the fee is released too, for the miner
  assert.deepEqual((await get('/reserve')).body, {
    ...reserve, released, releasedToday: released, blocksLeft: 39, waiting: { ...changeView, takesEffect: 6, ...mined },
    changes: [{ id: changeId, set: 1, height: 1, takesEffect: 6 }],
  });

  mineMany(chain, 10); // block 1 leaves the last 10 blocks, and the change took effect at block 6
  assert.deepEqual((await get('/reserve')).body, {
    ...reserve, released, blocksLeft: 29, set: 1, signers: hex(NEXT_SIGNERS), changes: [{ id: changeId, set: 1, height: 1, takesEffect: 6 }],
  });
});

test('a deposit is released, waiting or none; a network with no reserve has no deposits', async t => {
  port = Math.max(port, 4330);
  const on = reserveNetwork();
  const { node: { chain, queue } } = await setUp(t, on);
  const key = index => `${'cd'.repeat(32)}:${index}`;
  const bytes = release(SIGNERS, { set: 0, deposit: { hash: 'cd'.repeat(32), index: 3 }, to: ben.address, amount: 5n * COIN, fee: minFee(33_589) }, { on });
  assert.deepEqual((await get(`/deposits/${key(3)}`)).body, { deposit: key(3), state: 'none' });
  assert.equal((await post({ payment: toHex(bytes) })).code, 200);
  assert.deepEqual((await get(`/deposits/${key(3)}`)).body, { deposit: key(3), state: 'waiting' });
  assert.equal((await get(`/deposits/${key(4)}`)).body.state, 'none', 'another log index of the same transaction');
  mine(chain, { payments: queue.pick().map(payment => payment.bytes) });
  assert.deepEqual((await get(`/deposits/${key(3)}`)).body, { deposit: key(3), state: 'released' });
  for (const bad of ['', 'cd', key(3).toUpperCase(), `0x${key(3)}`, `${'cd'.repeat(32)}`, `${'cd'.repeat(32)}:x`, `${'cd'.repeat(32)}:-1`]) {
    assert.equal((await get(`/deposits/${bad}`)).code, 400, bad);
  }
});

test('a network with no reserve answers 404 for a deposit', async t => {
  await setUp(t);
  assert.deepEqual(await get(`/deposits/${'cd'.repeat(32)}:0`).then(({ code, body }) => [code, body]), [404, { error: 'This network has no reserve.' }]);
});
