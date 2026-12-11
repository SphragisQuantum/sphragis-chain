// The mainnet and the rehearsal: built only from complete owner inputs (networks/*.js), and the genesis tool.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { diagnose } from '../doctor.js';
import { buildNetwork, MAINNET_BLOCK_SIZES, MAINNET_RESERVE, MAINNET_REWARD, missingInputs, NETWORKS, networkProblem, parseSignerKey, signerKeyHex } from '../rules.js';
import { publicKeys, SIGNERS, NEXT_SIGNERS } from './fixtures/signers.js';

const run = promisify(execFile);
const keys = publicKeys(SIGNERS).map(signerKeyHex);
const complete = { signers: keys, start: Date.UTC(2027, 0, 1) / 1000, seed: 'ab'.repeat(32) };

test('the networks that exist keep their genesis ids', () => {
  assert.equal(NETWORKS.testnet.genesis, '868a6a5046c2bc772e8fa57154a2ddd20c6d2e867b65a1d30596d8eef283ec3e');
  assert.equal(NETWORKS.local.genesis, 'b7456c4371d345c66667a091adf42fc29ab513a681c4ba70264b7848a3810bd3');
  assert.equal(NETWORKS.instant.genesis, 'c0fac1b82cb194c45adb020212e028d346589f2c9a262633b9e7273d17de4870');
  assert.equal(NETWORKS.randomxLocal.genesis, '2d8dcd7ae9653b575ca47c4d211a6990d0bc11c7b6d9d5f0201acb90fa75f238');
});

test('with the committed inputs both networks exist; empty inputs are three things missing', () => {
  for (const name of ['mainnet', 'rehearsal']) {
    assert.equal(Object.hasOwn(NETWORKS, name), true);
    assert.deepEqual(missingInputs(name), []);
    const missing = missingInputs(name, { signers: [], start: null, seed: null });
    assert.equal(missing.length, 3);
    for (const line of missing) assert.match(line, new RegExp(`networks/${name}\\.js.*docs/launch\\.md`));
    assert.throws(() => buildNetwork(name, { signers: [], start: null, seed: null }), /signer keys[\s\S]*start time[\s\S]*seed/);
  }
  assert.match(networkProblem('elsewhere'), /--network must be one of: testnet, .*mainnet, rehearsal\./);
});

test('each wrong input is reported, never a network', () => {
  const wrong = {
    'four signers': [{ ...complete, signers: keys.slice(0, 4) }, /has 4 signer keys/],
    'a repeated signer': [{ ...complete, signers: [...keys.slice(0, 4), keys[0]] }, /1 and 5 in .* are the same/],
    'bad hex': [{ ...complete, signers: [...keys.slice(0, 4), `${keys[4].slice(0, -1)}g`] }, /Signer key 5 in .* isn't/],
    'a short key': [{ ...complete, signers: [...keys.slice(0, 4), keys[4].slice(2)] }, /Signer key 5 in .* isn't/],
    'a start of 0': [{ ...complete, start: 0 }, /start time .* isn't a Unix time in seconds/],
    'a start of 9 digits': [{ ...complete, start: 179876160 }, /isn't a Unix time in seconds/],
    'a start of 11 digits': [{ ...complete, start: 17987616000 }, /isn't a Unix time in seconds/],
    'a negative start': [{ ...complete, start: -1798761600 }, /isn't a Unix time in seconds/],
    'a start with a fraction': [{ ...complete, start: 1798761600.5 }, /isn't a Unix time in seconds/],
    'a start as text': [{ ...complete, start: '1798761600' }, /isn't a Unix time in seconds/],
    'two signers sharing the ML-DSA key': [{ ...complete, signers: keys.with(4, keys[1].slice(0, 3904) + keys[4].slice(3904)) }, /2 and 5 in .* share a key/],
    'two signers sharing the SLH-DSA key': [{ ...complete, signers: keys.with(4, keys[4].slice(0, 3904) + keys[2].slice(3904)) }, /3 and 5 in .* share a key/],
    'a malformed fingerprint': [{ ...complete, seed: 'xy'.repeat(32) }, /isn't a 64-digit lower-case fingerprint/],
    'a start in milliseconds': [{ ...complete, start: Date.UTC(2027, 0, 1) }, /milliseconds/],
    'a fingerprint in upper case': [{ ...complete, seed: 'AB'.repeat(32) }, /lower case/],
    'a short fingerprint': [{ ...complete, seed: 'ab'.repeat(31) }, /64-digit/],
  };
  for (const [what, [inputs, says]] of Object.entries(wrong)) {
    const missing = missingInputs('mainnet', inputs);
    assert.equal(missing.length, 1, what);
    assert.match(missing[0], says, what);
    assert.throws(() => buildNetwork('mainnet', inputs), says, what);
  }
});

test('complete inputs build the network with the decided rules', () => {
  assert.deepEqual(missingInputs('mainnet', complete), []);
  const mainnet = buildNetwork('mainnet', complete);
  assert.equal(mainnet.title, 'Sphragis');
  assert.equal(mainnet.name, 'sphragis-mainnet-1');
  assert.equal(mainnet.blockSeconds, 60);
  assert.equal(mainnet.easiest, 2n ** 256n / 1_200_000n - 1n);
  assert.equal(mainnet.startTime, complete.start);
  assert.equal(mainnet.reward, MAINNET_REWARD);
  assert.equal(mainnet.pow, 'randomx');
  assert.deepEqual(mainnet.randomx, { epoch: 2048, lag: 64 });
  assert.deepEqual(mainnet.reserve, { ...MAINNET_RESERVE, signers: publicKeys(SIGNERS) });
  assert.equal(mainnet.blockSizes, MAINNET_BLOCK_SIZES);
  assert.equal(mainnet.links, 'pq');
  assert.deepEqual([mainnet.port, mainnet.api, mainnet.maxReorg, mainnet.pauseAlone, mainnet.minWork], [4400, 4410, 6, true, 0n]);
  assert.deepEqual(mainnet.checkpoints, {});

  const rehearsal = buildNetwork('rehearsal', complete);
  assert.equal(rehearsal.title, 'Sphragis rehearsal');
  assert.equal(rehearsal.name, 'sphragis-testnet-2');
  assert.deepEqual([rehearsal.port, rehearsal.api], [4600, 4610]);
  assert.notEqual(rehearsal.genesis, mainnet.genesis, 'the network name is in the genesis');

  const other = publicKeys(NEXT_SIGNERS).map(signerKeyHex);
  for (let i = 0; i < 5; i++) {
    const signers = keys.with(i, other[i]);
    assert.notEqual(buildNetwork('mainnet', { ...complete, signers }).genesis, mainnet.genesis, `signer ${i + 1}`);
  }
  assert.notEqual(buildNetwork('mainnet', { ...complete, start: complete.start + 1 }).genesis, mainnet.genesis, 'the start');
  assert.equal(buildNetwork('mainnet', { ...complete, seed: 'cd'.repeat(32) }).genesis, mainnet.genesis, 'the seed is not consensus');
});

test('a signer key is the two public keys in hex, and reads back', () => {
  const [first] = publicKeys(SIGNERS);
  assert.equal(keys[0].length, 3968);
  assert.deepEqual(parseSignerKey(keys[0]), first);
  assert.throws(() => parseSignerKey(keys[0].toUpperCase()), /3,968/);
  assert.throws(() => parseSignerKey(keys[0].slice(2)), /3,968/);
});

test('doctor knows the mainnet now that its inputs are in', () => {
  const checks = diagnose({ api: '127.0.0.1:4410', status: { network: 'sphragis-mainnet-1', height: 1, peers: 1 }, stats: null, info: null, version: '0.4.0', nodeJs: '26.0.0', now: Date.now() });
  assert.deepEqual(checks.find(c => c.name === 'Network'), { name: 'Network', level: 'PASS', says: 'Sphragis (sphragis-mainnet-1).' });
});

test('node genesis.js prints a network, or what it is missing', async () => {
  const tool = join(import.meta.dirname, '..', 'genesis.js');
  const { stdout } = await run(process.execPath, [tool, 'testnet']);
  assert.match(stdout, /sphragis-testnet-1/);
  assert.match(stdout, /Sphragis genesis v1/);
  assert.match(stdout, /868a6a5046c2bc772e8fa57154a2ddd20c6d2e867b65a1d30596d8eef283ec3e/);
  assert.match((await run(process.execPath, [tool, 'mainnet'])).stdout, /Genesis id: ce7f0fd52575f0a7f18869997d1370fe1e93c50ddea3c7ee00a98c804dca5b67/);
  await assert.rejects(run(process.execPath, [tool, 'nowhere']), error => error.code === 1 && /^Usage: node genesis\.js <network>.*testnet.*mainnet/.test(error.stderr));
  await assert.rejects(run(process.execPath, [tool]), error => error.code === 1 && /^Usage/.test(error.stderr));
});
