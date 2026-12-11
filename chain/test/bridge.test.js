// The bridge watcher (bridge.js) against a fake Robinhood Chain JSON-RPC and a stub node: the swap formula, the
// 5,000-block chunks up to the finalized block, the cursor, proposals written once, and what it refuses.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { keccak_256 } from '../../vendor/hashes/sha3.js';
import { toHex } from '../bytes.js';
import { FORMS } from '../payment.js';
import { COIN, minFee } from '../rules.js';
import { run, unitsFor } from '../bridge.js';
import { propose } from '../signer.js';
import { reserveNetwork } from './fixtures/signers.js';

const network = reserveNetwork();
const networks = { reserve: network };
const FEE = minFee(FORMS[5].size);
const TOPIC = `0x${toHex(keccak_256(new TextEncoder().encode('Deposit(address,bytes32,uint256)')))}`;
const VAULT = '0x' + '5a'.repeat(20), TOKEN = '0x' + '7c'.repeat(20);
const SPHR = 10n ** 18n;
const word = n => '0x' + BigInt(n).toString(16).padStart(64, '0');
const to = n => '0x' + n.toString(16).padStart(2, '0').repeat(32);
// A Deposit log of `amount` token units to the Sphragis address `to(who)`, in block `at`.
const log = (at, n, amount, who = 1) => ({ address: VAULT, blockNumber: `0x${at.toString(16)}`, logIndex: `0x${n.toString(16)}`, transactionHash: `0x${'AB'.repeat(31)}${at.toString(16).padStart(2, '0').slice(-2)}`, removed: false,
  topics: [TOPIC, word(0xdead), to(who)], data: word(amount) });
const key = entry => `${entry.transactionHash.slice(2).toLowerCase()}:${Number(entry.logIndex)}`;

function temp(t) {
  const folder = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}
async function serve(t, handle) {
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const part of request) body += part;
    const [status, answer] = await handle(request, body);
    response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(answer));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return `127.0.0.1:${server.address().port}`;
}
// The fake chain: `chain` is changed by the tests between runs; every eth_getLogs range is kept in `chain.ranges`.
async function fakeChain(t, chain) {
  chain.ranges = [];
  const address = await serve(t, (request, body) => {
    const { id, method, params } = JSON.parse(body);
    const result = {
      eth_chainId: () => chain.chainId,
      eth_getCode: () => chain.code,
      eth_call: () => ({ [`${VAULT}:0xfc0c546a`]: word(BigInt(TOKEN)), [`${TOKEN}:0x313ce567`]: word(chain.decimals) })[`${params[0].to}:${params[0].data}`] ?? '0x',
      eth_getBlockByNumber: () => ({ number: `0x${chain.finalized.toString(16)}` }),
      eth_getLogs: () => {
        const from = Number(params[0].fromBlock), last = Number(params[0].toBlock);
        chain.ranges.push([from, last]);
        assert.equal(params[0].address, VAULT);
        assert.deepEqual(params[0].topics, [TOPIC]);
        return chain.logs.filter(entry => Number(entry.blockNumber) >= from && Number(entry.blockNumber) <= last);
      },
    }[method]();
    return [200, { jsonrpc: '2.0', id, result }];
  });
  return `http://${address}`;
}
// The stub node: this network's status, and `states[key]` (default none) for each deposit; `fail` answers 500 for a key.
async function fakeNode(t, node) {
  node.asked = [];
  return serve(t, request => {
    const path = request.url.replace(/^\/api\//, '');
    if (path === 'status') return [200, { network: network.name, genesis: network.genesis }];
    if (path === 'reserve') return [200, { set: node.set ?? 0 }];
    const deposit = path.replace(/^deposits\//, '');
    node.asked.push(deposit);
    if (deposit === node.fail) return [500, { error: 'down' }];
    return [200, { deposit, state: node.states?.[deposit] ?? 'none' }];
  });
}
async function setup(t, { logs = [], finalized = 100, decimals = 18 } = {}) {
  const chain = { chainId: '0x1234', code: '0x6080', decimals, finalized, logs };
  const node = {};
  const rpc = await fakeChain(t, chain), api = await fakeNode(t, node), out = join(temp(t), 'proposals');
  const scan = async (extra = ['--from-block', '0']) => {
    const lines = [];
    await run(['scan', '--network', 'reserve', '--rpc', rpc, '--vault', VAULT, '--node', api, '--out', out, '--set', '0', ...extra], { networks, log: line => lines.push(line) });
    return lines.join('\n');
  };
  return { chain, node, out, rpc, api, scan, files: () => (existsSync(out) ? readdirSync(out).sort() : []), state: () => JSON.parse(readFileSync(join(out, 'scan-state.json'), 'utf8')) };
}
const fileOf = entry => `release-${key(entry).replace(':', '-')}.json`;

test('2 $SPHR give 1 coin, rounded down to the unit, whatever the decimals', () => {
  assert.equal(unitsFor(2n * SPHR, 18), COIN);
  assert.equal(unitsFor(2n * SPHR + 1n, 18), COIN);
  assert.equal(unitsFor(2n * SPHR - 1n, 18), COIN - 1n);
  assert.equal(unitsFor(19_999_999_999n, 18), 0n); // under one unit's worth
  assert.equal(unitsFor(3n, 0), 150_000_000n);
  assert.equal(unitsFor(1n, 6), 50n);
  assert.equal(unitsFor(5n * 10n ** 7n, 8), 25_000_000n); // 0.5 $SPHR at 8 decimals: a quarter coin
});

test('scan reads the finalized blocks in chunks of 5,000 and writes one proposal per new deposit', async t => {
  const logs = [log(4999, 2, 10n * SPHR), log(5000, 0, 3n * SPHR + 5n, 2), log(12000, 7, 100n * SPHR, 3), log(12001, 0, 4n * SPHR)];
  const { chain, scan, files, state, out } = await setup(t, { logs, finalized: 12000 });
  const said = await scan();
  assert.deepEqual(chain.ranges, [[0, 4999], [5000, 9999], [10000, 12000]]);
  assert.deepEqual(files(), [...logs.slice(0, 3).map(fileOf), 'scan-state.json'].sort()); // not the one past finalized
  for (const [entry, units, who] of [[logs[0], 5n * COIN, 1], [logs[1], 3n * COIN / 2n, 2], [logs[2], 50n * COIN, 3]]) {
    const proposal = JSON.parse(readFileSync(join(out, fileOf(entry)), 'utf8'));
    const [hash, index] = key(entry).split(':');
    assert.deepEqual(proposal, propose('release', { set: 0, deposit: { hash, index: Number(index) }, to: to(who), amount: units - FEE, fee: FEE, expires: 0 }, network));
    assert.match(said, new RegExp(`${key(entry)}  new proposal: .* to ${to(who)}`));
  }
  assert.deepEqual(state(), { chainId: '0x1234', vault: VAULT, next: 12001, refused: [] });
  assert.match(said, /No proposal was signed or sent/);
});

test('the next scan goes on from the cursor, and a proposal already written is not written again', async t => {
  const first = log(10, 0, 2n * SPHR), second = log(150, 1, 6n * SPHR);
  const { chain, node, scan, files, state, out } = await setup(t, { logs: [first, second], finalized: 100 });
  await scan();
  assert.deepEqual(state().next, 101);
  const before = readFileSync(join(out, fileOf(first)), 'utf8');
  chain.finalized = 200;
  chain.ranges = [];
  const said = await scan(['--from-block', '0']); // the cursor wins over --from-block
  assert.match(said, /--from-block is not used/);
  assert.deepEqual(chain.ranges, [[101, 200]]);
  assert.deepEqual(files(), [fileOf(first), fileOf(second), 'scan-state.json'].sort());
  // a cursor moved back by hand: the file already there is kept as it is
  writeFileSync(join(out, 'scan-state.json'), JSON.stringify({ chainId: '0x1234', vault: VAULT, next: 0 }));
  writeFileSync(join(out, fileOf(first)), before.replace('"set": 0', '"set": 0 '));
  const again = await scan([]);
  assert.match(again, new RegExp(`${key(first)}  already proposed`));
  assert.equal(readFileSync(join(out, fileOf(first)), 'utf8'), before.replace('"set": 0', '"set": 0 '));
  assert.ok(node.asked.includes(key(first)));
});

test('a deposit the node released or queued gets no proposal', async t => {
  const released = log(1, 0, 2n * SPHR), waiting = log(2, 0, 2n * SPHR), fresh = log(3, 0, 2n * SPHR);
  const { node, scan, files } = await setup(t, { logs: [released, waiting, fresh] });
  node.states = { [key(released)]: 'released', [key(waiting)]: 'waiting' };
  const said = await scan();
  assert.match(said, new RegExp(`${key(released)}  released`));
  assert.match(said, new RegExp(`${key(waiting)}  waiting`));
  assert.deepEqual(files(), [fileOf(fresh), 'scan-state.json'].sort());
});

test('the cursor is saved only after every proposal of the chunk is written', async t => {
  const one = log(1, 0, 2n * SPHR), two = log(2, 0, 2n * SPHR);
  const { node, scan, files } = await setup(t, { logs: [one, two] });
  node.fail = key(two);
  await assert.rejects(scan(), /answered 500/);
  assert.deepEqual(files(), [fileOf(one)]); // no scan-state.json: the next run reads these blocks again
  node.fail = undefined;
  const said = await scan();
  assert.match(said, new RegExp(`${key(one)}  already proposed`));
  assert.deepEqual(files(), [fileOf(one), fileOf(two), 'scan-state.json'].sort());
});

test('a deposit that can\'t be proposed is kept in scan-state.json and fails every scan until removed by hand', async t => {
  const tiny = log(1, 0, 20_000_000_000n * 10n), fine = log(2, 0, 2n * SPHR), big = log(150, 0, 202n * SPHR, 4); // 10 units: under the fee; 101 coins: over the daily limit
  const { chain, rpc, api, scan, files, state, out } = await setup(t, { logs: [tiny, fine, big] });
  const lines = [];
  const failing = async extra => {
    const before = lines.length;
    await assert.rejects(run(['scan', '--network', 'reserve', '--rpc', rpc, '--vault', VAULT, '--node', api, '--out', out, '--set', '0', ...extra], { networks, log: line => lines.push(line) }), /couldn't be proposed; see NOT PROPOSED above/);
    return lines.slice(before).filter(line => /NOT PROPOSED/.test(line));
  };
  let said = await failing(['--from-block', '0']);
  assert.equal(said.length, 1);
  assert.match(said[0], new RegExp(`^${key(tiny)}  NOT PROPOSED: .*fee.* A deposit of 200000000000 .* to ${to(1)}\\. It stays in .*scan-state\\.json.*removed from there by hand`));
  assert.deepEqual(files(), [fileOf(fine), 'scan-state.json'].sort());
  assert.equal(state().next, 101);
  assert.deepEqual(state().refused.map(entry => [entry.deposit, entry.amount, entry.to]), [[key(tiny), '200000000000', to(1)]]);
  // the next run reads no new deposit, yet still names it and fails; a new refusal joins it
  chain.finalized = 200;
  said = await failing([]);
  assert.deepEqual(said.map(line => line.split('  ')[0]), [key(tiny), key(big)]);
  assert.match(said[1], /daily limit/);
  said = await failing([]);
  assert.equal(said.length, 2);
  // removed by hand: the scan passes again
  writeFileSync(join(out, 'scan-state.json'), JSON.stringify({ ...state(), refused: [] }));
  assert.doesNotMatch(await scan([]), /NOT PROPOSED/);
});

test('a wrong chain, a vault with no code, or a missing first block refuses before writing anything', async t => {
  const { chain, scan, files, out } = await setup(t, { logs: [log(1, 0, 2n * SPHR)] });
  await assert.rejects(scan([]), /needs --from-block/);
  chain.code = '0x';
  await assert.rejects(scan(), /no contract at 0x5a5a/);
  assert.deepEqual(files(), []);
  chain.code = '0x6080';
  await scan();
  chain.chainId = '0x1';
  await assert.rejects(scan([]), /RPC is on chain 1, but .* was made on chain 4660/);
  writeFileSync(join(out, 'scan-state.json'), JSON.stringify({ chainId: '0x1', vault: '0x' + '11'.repeat(20), next: 0 }));
  await assert.rejects(scan([]), /is for the vault 0x1111/);
});

test('a --set that isn\'t the set in force refuses before writing anything', async t => {
  const { node, scan, files } = await setup(t, { logs: [log(1, 0, 2n * SPHR)] });
  node.set = 1;
  await assert.rejects(scan(), /--set 0 isn't the signer set in force: the node at .* says 1/);
  assert.deepEqual(files(), []);
  node.set = 0;
  await scan();
  assert.equal(files().length, 2);
});

test('scan refuses a network without a reserve, plain http to another computer, and a node on another network', async t => {
  const { scan } = await setup(t);
  const plain = { testnet: { ...network, name: 'plain', reserve: undefined } };
  await assert.rejects(run(['scan', '--network', 'testnet', '--rpc', 'x', '--vault', VAULT, '--node', 'x', '--out', 'x', '--set', '0'], { networks: plain }), /has no reserve/);
  await assert.rejects(run(['scan', '--network', 'reserve', '--rpc', 'http://rpc.example/', '--vault', VAULT, '--node', '127.0.0.1:1', '--out', 'x', '--set', '0'], { networks }), /use https/);
  const other = { reserve: { ...network, genesis: 'ff'.repeat(32) } };
  await assert.rejects(run(['scan', '--network', 'reserve', '--rpc', 'https://rpc.example/', '--vault', VAULT, '--node', (await fakeNode(t, {})), '--out', 'x', '--set', '0'], { networks: other }), /from another genesis/);
  await scan(); // the setup itself still scans
});

test('bridge.js takes help and explains a wrong option without a stack trace', async () => {
  const node = (args) => promisify(execFile)(process.execPath, [join(import.meta.dirname, '..', 'bridge.js'), ...args]).catch(error => error);
  const help = await node(['help']);
  assert.match(help.stdout, /bridge\.js scan --network <name> --rpc <url> --vault <0x address>/);
  const bad = await node(['scan', '--bogus']);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /doesn't know the option --bogus/);
  assert.ok(!/at .*\.js:\d+/.test(bad.stderr));
});
