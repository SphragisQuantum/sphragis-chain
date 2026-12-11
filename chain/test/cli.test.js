import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { HELP, addressFrom, banner, optionProblem, statusLine } from '../cli.js';

const start = join(import.meta.dirname, '..', 'start.js');
const run = (...args) => spawnSync(process.execPath, [start, ...args], { encoding: 'utf8', timeout: 20000, env: { ...process.env, NO_COLOR: '1' } });

test('--help lists the commands and says it is a test network', () => {
  const r = run('--help');
  assert.equal(r.status, 0);
  assert.match(r.stdout, /sphragis mine/);
  assert.match(r.stdout, /testnet software/);
  assert.ok(!r.stdout.includes('—'));
});
test('an unknown option gets a clear message and exit 1', () => {
  const r = run('--bogus');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /doesn't know the option --bogus/);
});
test('a missing value names the option', () => {
  assert.match(optionProblem(new Error("Option '--threads <value>' argument missing")), /--threads needs a value/);
});
test('banner and status line carry the facts', () => {
  const text = banner({ network: { name: 'Sphragis testnet' }, version: '0.3.2', address: '0xabc', threads: 2, port: 1, api: 2, folder: '/x', public: false });
  assert.match(text, /test network/);
  assert.match(text, /2 threads/);
  const line = statusLine({ height: 1204, peers: 1, uptime: 75, synced: true, mining: { hashrate: 1500, thisNode: 3, earned: '3000000000' } });
  assert.match(line, /#1,204  synced  peers 1/);
  assert.match(line, /1\.5 kH\/s/);
  assert.match(line, /found 3  earned 30 SPHR/);
  assert.match(line, /up 1m15s/);
  assert.ok(line.length <= 80, line);
  const syncing = statusLine({ height: 29, peers: 1, uptime: 15, synced: false, sync: { work: '25', best: '100' }, mining: { hashrate: 86, thisNode: 0 } });
  assert.match(syncing, /syncing 25%/);
  assert.match(statusLine({ height: 84, peers: 1, synced: false, sync: { work: '4', best: '1000' } }), /syncing 0\.4%/);
  assert.match(statusLine({ height: 0, peers: 0, miningPaused: true }), /#0  no peers yet  peers 0/);
  for (const row of text.split('\n')) assert.ok(row.length <= 80, row);
});
test('help text has no em dash or emoji', () => {
  assert.ok(!/[—\u{1F300}-\u{1FAFF}]/u.test(HELP));
});

const tool = (file, args, env = {}) => spawnSync(process.execPath, [join(import.meta.dirname, '..', file), ...args], { encoding: 'utf8', timeout: 20000, env: { ...process.env, NO_COLOR: '1', ...env } });
const noTrace = r => assert.ok(!/\n\s+at |node:internal|ERR_PARSE_ARGS/.test(r.stdout + r.stderr), r.stderr);

test('help fits 80 columns', () => {
  for (const line of HELP.split('\n')) assert.ok(line.length <= 80, line);
});
test('an address after the options is read as the address to mine to', () => {
  const r = run('--threads', '1', '0xdeadbeef');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /address .*isn't right/);
  assert.ok(!/Unexpected argument/.test(r.stderr));
  noTrace(r);
});
test('sphragis node with an address says it does not mine', () => {
  const r = tool('start.js', ['0x' + 'a'.repeat(64)], { SPHRAGIS_COMMAND: 'node' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /doesn't mine/);
});
test('two addresses or a stray word get a clear message', () => {
  assert.throws(() => addressFrom(['0x1', '0x2']), /one address/);
  assert.throws(() => addressFrom(['hello']), /doesn't know "hello"/);
  assert.equal(addressFrom([], { mine: '0xabc' }), '0xabc');
});
test('wallet and watch take --help and explain a wrong option without a stack trace', () => {
  for (const file of ['wallet.js', 'watch.js']) {
    const help = tool(file, ['--help'], { SPHRAGIS_WALLET: '/nonexistent/wallet.json' });
    assert.equal(help.status, 0, file);
    noTrace(help);
    const bad = tool(file, ['--bogus']);
    assert.equal(bad.status, 1, file);
    assert.match(bad.stderr, /doesn't know the option --bogus/);
    noTrace(bad);
  }
});
test('the copy follows the house rules', async () => {
  const { readFileSync, readdirSync } = await import('node:fs');
  const root = join(import.meta.dirname, '..', '..');
  const { existsSync } = await import('node:fs');
  // In the release the launchers and the main README sit one folder up. A checkout with only chain/ has none there.
  const files = [...['README.md', 'sphragis', 'sphragis.cmd'].filter(f => existsSync(join(root, f))), 'chain/README.md', ...readdirSync(join(root, 'chain')).filter(f => f.endsWith('.js')).map(f => `chain/${f}`)];
  for (const file of files) {
    const text = readFileSync(join(root, file), 'utf8');
    assert.ok(!text.includes('—'), `em dash in ${file}`);
    assert.ok(!/no value|worth nothing|worthless|quantus/i.test(text), `banned phrase in ${file}`);
  }
});

// --- Two networks: the CLI names the network it runs --------------------------------------------------------------
import { help, peopleName, PUBLIC_SITE } from '../cli.js';
import { startNode } from '../node.js';
import { buildNetwork, NETWORKS, networkProblem, signerKeyHex } from '../rules.js';
import { publicKeys, reserveNetwork, SIGNERS } from './fixtures/signers.js';
import { mkdtempSync, rmSync } from 'node:fs';

const mainnet = buildNetwork('mainnet', { signers: publicKeys(SIGNERS).map(signerKeyHex), start: Date.UTC(2027, 0, 1) / 1000, seed: 'ab'.repeat(32) });

test('people names follow the network', () => {
  assert.equal(peopleName(mainnet), 'Sphragis (mainnet)');
  assert.equal(peopleName(NETWORKS.testnet), 'Testnet');
  assert.equal(peopleName({ name: 'sphragis-testnet-2', title: 'x' }), 'Rehearsal testnet');
  assert.equal(peopleName(NETWORKS.local), NETWORKS.local.title);
});
test('help names the network it is for, with its own ports; the testnet help is as before', () => {
  assert.equal(help(NETWORKS.testnet, 'seed.sphragis.sbs:4300'), HELP);
  const text = help(mainnet, 'seed.sphragis.sbs:4400');
  assert.match(text, /Sphragis \(mainnet\)/);
  assert.match(text, /default 4400/);
  assert.match(text, /default 4410/);
  assert.match(text, /seed\.sphragis\.sbs:4400/);
  assert.doesNotMatch(text, /testnet software|testnet SPHR|4300|4310/);
  for (const line of text.split('\n')) assert.ok(line.length <= 80, line);
  const r = run('--network', 'randomxLocal', '--help');
  assert.equal(r.status, 0);
  assert.match(r.stdout, /sphragis-randomx-local/);
  assert.match(r.stdout, /default 4510/);
  const empty = run('--help', '--network');
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /--network needs a name after it/);
  const real = run('--network', 'mainnet', '--help');
  assert.equal(real.status, 0);
  assert.match(real.stdout, /Sphragis \(mainnet\) \(sphragis-mainnet-1\)/);
});
test('the banner names the running network, and only a network without a reserve is called a test network', () => {
  const text = banner({ network: mainnet, version: '1.0.0', threads: 1, port: 4400, api: 4410, folder: '/x', public: false });
  assert.match(text, /Sphragis \(mainnet\)/);
  assert.match(text, /sphragis-mainnet-1/);
  assert.doesNotMatch(text, /test network/);
  assert.match(banner({ network: NETWORKS.local, version: '1', threads: 1, port: 1, api: 2, folder: '/x' }), /sphragis-local \(test network\)/);
});
test('each public network has its own site: API and explorer', () => {
  assert.deepEqual(PUBLIC_SITE, { 'sphragis-testnet-1': 'https://sphragis.sbs', 'sphragis-mainnet-1': 'https://mainnet.sphragis.sbs' });
});
test('an unknown --network names every network, the mainnet and the rehearsal too now that their inputs are in', () => {
  assert.equal(networkProblem('elsewhere'), '--network must be one of: testnet, local, instant, randomxLocal, mainnet, rehearsal.');
});
test('the faucet is refused on a network with a reserve, before anything starts', async t => {
  const folder = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  await assert.rejects(startNode({ network: reserveNetwork(), folder: join(folder, 'node'), port: 4398, api: 4397, faucet: {} }),
    { message: 'The faucet is for test networks: this one has real coins.' });
  const { existsSync } = await import('node:fs');
  assert.equal(existsSync(join(folder, 'node')), false, 'no data folder was made');
});
test('wallet, doctor and watch ask the chosen network\'s own API port by default', () => {
  const tx = tool('wallet.js', ['tx', 'ab'.repeat(32), '--network', 'randomxLocal'], { SPHRAGIS_API: '' });
  assert.equal(tx.status, 1);
  assert.match(tx.stderr, /No node answers on port 4510/);
  const pub = tool('wallet.js', ['tx', 'ab'.repeat(32), '--network', 'local', '--api', 'public']);
  assert.equal(pub.status, 1);
  assert.match(pub.stderr, /sphragis-local has no public API/);
  const doctor = tool('doctor.js', ['--network', 'randomxLocal']);
  assert.equal(doctor.status, 1);
  assert.match(doctor.stdout, /No node answers at 127\.0\.0\.1:4510/);
  const watch = tool('watch.js', ['--network', 'randomxLocal', '--frame', '80']);
  assert.match(watch.stdout + watch.stderr, /No node answers at 127\.0\.0\.1:4510/);
  for (const file of ['doctor.js', 'watch.js']) {
    const bad = tool(file, ['--network', 'elsewhere']);
    assert.equal(bad.status, 1, file);
    assert.match(bad.stderr, /--network must be one of/);
  }
});
