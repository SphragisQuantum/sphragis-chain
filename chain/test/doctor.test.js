// sphragis doctor: the checks from a node's own answers, and the command against a real node.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { DISK, diagnose } from '../doctor.js';
import { startNode } from '../node.js';
import { NETWORKS, genesisOf } from '../rules.js';
import { network } from './helpers.js';

const run = promisify(execFile);
const testnet = NETWORKS.testnet;
const now = 1_800_000_000_000;
const healthy = {
  api: '127.0.0.1:4310', version: '0.3.7', nodeJs: '22.12.0', now,
  disk: { folder: '/data', free: 50 * 1024 ** 3 },
  info: { version: '0.3.7' },
  stats: { time: now / 1000 - 30 },
  status: { network: testnet.name, genesis: genesisOf(testnet), height: 600, peers: 3, synced: true, public: false,
    features: { keyChange: true, keysOnce: true, replace: true },
    mining: { address: `0x${'ab'.repeat(32)}`, hashrate: 120, threads: 4 }, miningPaused: false },
};
const level = (checks, name) => checks.find(c => c.name === name)?.level;
const doctor = over => diagnose({ ...healthy, ...over, status: over?.status === null ? null : { ...healthy.status, ...over?.status } });

test('"Open to others" names the port of the node\'s network, or of the one asked for', () => {
  const rx = NETWORKS.randomxLocal;
  const text = JSON.stringify(doctor({ status: { network: rx.name, genesis: genesisOf(rx), public: false } }).find(c => c.name === 'Open to others'));
  assert.match(text, /open port 4500/);
  assert.doesNotMatch(text, /4300/);
  assert.match(JSON.stringify(doctor({ status: { network: 'sphragis-elsewhere', public: true }, port: 4400 }).find(c => c.name === 'Open to others')), /port 4400/);
  assert.match(JSON.stringify(doctor().find(c => c.name === 'Open to others')), /port 4300/);
});
test('a healthy mining node passes every check', () => {
  const checks = doctor();
  assert.deepEqual(checks.filter(c => c.level !== 'PASS').map(c => c.name), ['Open to others']);
  assert.match(checks.find(c => c.name === 'Mining').says, /0xabababab…ababab at .* on 4 threads/);
});

test('each problem gets its own level', () => {
  assert.equal(level(doctor({ status: null }), 'Node'), 'FAIL');
  assert.equal(level(doctor({ nodeJs: '20.11.0' }), 'Node.js'), 'FAIL');
  assert.equal(level(doctor({ status: { genesis: '00'.repeat(32) } }), 'Genesis'), 'FAIL', 'another chain under the same name');
  assert.equal(level(doctor({ status: { genesis: undefined } }), 'Genesis'), 'INFO', 'an old node that doesn\'t say');
  assert.equal(level(doctor({ status: { network: 'somecoin' } }), 'Network'), 'WARN');
  assert.equal(level(doctor({ status: { features: { keyChange: true, keysOnce: true } } }), 'Rules'), 'WARN');
  assert.match(doctor({ status: { features: {} } }).find(c => c.name === 'Rules').says, /key changes, short payments, speed up and cancel/);
  assert.equal(level(doctor({ status: { synced: false, sync: { work: '1', best: '4' } } }), 'Sync'), 'WARN');
  assert.match(doctor({ status: { synced: false, sync: { work: '1', best: '4' } } }).find(c => c.name === 'Sync').says, /25%/);
  assert.equal(level(doctor({ status: { peers: 0 } }), 'Peers'), 'WARN', 'the testnet needs other nodes');
  assert.equal(level(doctor({ status: { network: NETWORKS.local.name, genesis: genesisOf(NETWORKS.local), peers: 0 } }), 'Peers'), 'INFO', 'a network of one computer doesn\'t');
  assert.equal(level(doctor({ status: { miningPaused: true } }), 'Mining'), 'WARN');
  assert.equal(level(doctor({ status: { mining: null } }), 'Mining'), 'INFO');
  assert.equal(level(doctor({ info: { version: '0.3.4' } }), 'Version'), 'WARN', 'the running node is older than the install');
  assert.equal(level(doctor({ info: { version: '0.3.10' } }), 'Version'), undefined, '0.3.10 is newer than 0.3.7, not older');
});

test('the newest block: fresh, quiet, or dated in the future', () => {
  assert.equal(level(doctor({ stats: { time: now / 1000 - 9 * 60 } }), 'Newest block'), 'PASS');
  assert.equal(level(doctor({ stats: { time: now / 1000 - 11 * 60 } }), 'Newest block'), 'WARN', 'ten block times with nothing new');
  assert.equal(level(doctor({ stats: { time: now / 1000 + 30 } }), 'Newest block'), 'PASS', 'a little ahead is normal');
  assert.equal(level(doctor({ stats: { time: now / 1000 + 120 } }), 'Newest block'), 'FAIL', 'the clock is the suspect');
});

test('free disk space: fail under 2 GB, warn under 10 GB', () => {
  assert.equal(level(doctor({ disk: { folder: '/d', free: DISK.fail - 1 } }), 'Disk'), 'FAIL');
  assert.equal(level(doctor({ disk: { folder: '/d', free: DISK.warn - 1 } }), 'Disk'), 'WARN');
  assert.equal(level(doctor({ disk: { folder: '/d', free: DISK.warn } }), 'Disk'), 'PASS');
  assert.equal(level(doctor({ disk: null }), 'Disk'), 'INFO');
});

test('the command reads a real node, prints JSON, and exits 1 only when something fails', async t => {
  const folder = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  const node = await startNode({ network, folder, port: 4306, api: 4321 });
  t.after(async () => {
    await node.close();
    rmSync(folder, { recursive: true, force: true });
  });
  const doctorJs = join(import.meta.dirname, '..', 'doctor.js');
  const { stdout } = await run(process.execPath, [doctorJs, '--api', '4321', '--json', '--folder', folder]);
  const { ok, checks } = JSON.parse(stdout);
  assert.equal(ok, true);
  assert.equal(level(checks, 'Node'), 'PASS');
  assert.equal(level(checks, 'Genesis'), 'PASS');
  assert.equal(level(checks, 'Rules'), 'PASS');
  assert.ok(level(checks, 'Disk'));

  const failed = await run(process.execPath, [doctorJs, '--api', '4399'], { env: { ...process.env, NO_COLOR: '1' } }).catch(error => error);
  assert.equal(failed.code, 1);
  assert.match(failed.stdout, /FAIL {2}Node {11}No node answers at 127\.0\.0\.1:4399/);
});

test('the RandomX helper: checked on RandomX networks only', () => {
  const rx = NETWORKS.randomxLocal;
  const on = (helper, status = {}) => doctor({ helper, status: { network: rx.name, genesis: genesisOf(rx), ...status } });
  const found = { platform: 'mac-arm64', path: '/x/bin/mac-arm64/sphragis-randomx', fix: 'Install Sphragis again' };
  assert.equal(level(on({ ...found, state: 'ok' }), 'RandomX helper'), 'PASS');
  assert.equal(level(on({ ...found, state: 'ok' }, { randomxHelper: '/opt/rx' }), 'RandomX helper'), 'WARN', '--randomx-helper in use');
  assert.match(on({ ...found, state: 'ok' }, { randomxHelper: '/opt/rx' }).find(c => c.name === 'RandomX helper').says, /--randomx-helper/);
  assert.equal(level(on({ ...found, state: 'missing' }), 'RandomX helper'), 'FAIL');
  assert.equal(level(on({ ...found, state: 'wrong' }), 'RandomX helper'), 'FAIL');
  assert.equal(level(doctor({ helper: { ...found, state: 'missing' } }), 'RandomX helper'), undefined, 'not on scrypt networks');
});

test('the reserve: how much is released, and a WARN while a signer change waits', () => {
  const reserve = { cap: String(500_000_000n * 100_000_000n), released: String(1_250_000n * 100_000_000n), blocksLeft: 1_000_000, waiting: null };
  const line = over => doctor({ reserve: { ...reserve, ...over } }).find(c => c.name === 'Reserve');
  assert.equal(line().level, 'PASS');
  assert.match(line().says, /1,250,000 of 500,000,000 SPHR released; 1,000,000 blocks left in the release window/);
  assert.equal(line({ waiting: { set: 1, signers: [], takesEffect: 52_000 } }).level, 'WARN');
  assert.match(line({ waiting: { set: 1, signers: [], takesEffect: 52_000 } }).says, /signer set 1 takes effect at block 52,000/);
  assert.equal(doctor().find(c => c.name === 'Reserve'), undefined, 'not on networks without one');
});

test('the links: checked on networks that encrypt them only', () => {
  const pq = { ...testnet, name: 'sphragis-pq', links: 'pq' }; // a network that encrypts its links, known to this doctor
  const on = encrypts => doctor({ networks: { pq }, encrypts, status: { network: pq.name } }).find(c => c.name === 'Links');
  assert.equal(on(true).level, 'PASS');
  assert.equal(on(true).says, 'Encrypted with ML-KEM-768 and X25519; nodes sign with ML-DSA-65.');
  assert.equal(on(false).level, 'FAIL');
  assert.equal(on(false).says, 'This network encrypts links between nodes, which needs a Node.js with ML-KEM-768 and ML-DSA-65, such as the current one from nodejs.org. This is Node.js 22.12.0.');
  assert.equal(level(doctor({ encrypts: false }), 'Links'), undefined, 'not on plain networks');
});

test('the identity: shown on networks that encrypt links only', () => {
  const pq = { ...testnet, name: 'sphragis-pq', links: 'pq' };
  const on = identity => doctor({ networks: { pq }, encrypts: true, identity, status: { network: pq.name } }).find(c => c.name === 'Identity');
  assert.deepEqual(on('ab'.repeat(32)), { name: 'Identity', level: 'PASS', says: `This node's identity: ${'ab'.repeat(32)}` });
  assert.deepEqual(on(null), { name: 'Identity', level: 'INFO', says: 'No identity yet: it\'s made on first start.' });
  assert.equal(on(new Error('Your node identity in /x/identity.pem can\'t be read.')).level, 'FAIL');
  assert.equal(level(doctor({ identity: 'ab'.repeat(32) }), 'Identity'), undefined, 'not on plain networks');
});

test('a node on a network that encrypts links refuses to start without ML-KEM-768; a plain one starts', async t => {
  const folder = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  await assert.rejects(startNode({ network: { ...network, links: 'pq' }, folder, port: 4306, canEncrypt: () => false }),
    { message: `This network encrypts links between nodes, which needs a Node.js with ML-KEM-768 and ML-DSA-65, such as the current one from nodejs.org. This is Node.js ${process.versions.node}.` });
  const node = await startNode({ network, folder, port: 4306, canEncrypt: () => false });
  await node.close();
});
