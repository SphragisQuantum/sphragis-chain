import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RandomX, platformName } from '../randomx.js';
import { text, toHex } from '../bytes.js';
import { RANDOMX_SUMS } from '../randomx-sums.js';
import { NO_HELPER, until } from './helpers.js';

const platform = platformName();
const helper = fileURLToPath(new URL(`../bin/${platform}/sphragis-randomx${process.platform === 'win32' ? '.exe' : ''}`, import.meta.url));

// RandomX's own hash tests a to d, from node/vendor/randomx/src/tests/tests.cpp.
const cases = [
  ['test key 000', 'This is a test', '639183aae1bf4c9a35884cb46b09cad9175f04efd7684e7262a0ac1c2f0b4e3f'],
  ['test key 000', 'Lorem ipsum dolor sit amet', '300a0adb47603dedb42228ccb2b211104f4da45af709cd7547cd049e9489c969'],
  ['test key 000', 'sed do eiusmod tempor incididunt ut labore et dolore magna aliqua', 'c36d4ed4191e617309867ed66a443be4075014e2b061bcdaf9ce7b721d2b77a8'],
  ['test key 001', 'sed do eiusmod tempor incididunt ut labore et dolore magna aliqua', 'e9ff4503201c0c2cca26d285c93ae883f9b1d30c9eb240b820756f2d5a7905fc'],
].map(([key, input, hash]) => [text(key), text(input), BigInt('0x' + hash)]);

const easy = 2n ** 256n - 1n;
const header = new Uint8Array(117).fill(0x5a);

test('the platform is named as tools/randomx/build.sh names it', () => {
  assert.match(platform, /^(mac-arm64|mac-x64|windows-x64|linux-x64|linux-arm64)$/);
  assert.match(RANDOMX_SUMS[platform], /^[0-9a-f]{64}$/);
});

test('a helper with another SHA-256 is refused', async () => {
  await assert.rejects(RandomX.start({ sums: { [platform]: '0'.repeat(64) } }), (error) => error.message.includes(platform));
  await assert.rejects(RandomX.start({ sums: {} }), (error) => error.message.includes(platform));
});

test('a missing helper says what to do', { skip: NO_HELPER }, async () => {
  await assert.rejects(RandomX.start({ file: helper + '-missing' }), /Check the path given with --randomx-helper\./);
  // This copy has its tools folder: an installed one says to install again (randomx-chain.test.js).
  await assert.rejects(RandomX.start({ sums: {} }), /Build it again: sh tools\/randomx\/build.sh, or name one with --randomx-helper <file>\./);
});

// A stand-in helper: `answer` is the body of its line handler, with `word`, `id`, `key` and `say(text)`.
function fake(t, answer) {
  const folder = mkdtempSync(join(tmpdir(), 'sphragis-fake-helper-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const file = join(folder, 'helper');
  writeFileSync(file, `#!${process.execPath}
const say = text => process.stdout.write(text + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const [word, id, key] = line.split(' ');
  ${answer}
});
`, { mode: 0o755 });
  return file;
}

// Answers the start's test hash right, as a working helper would. The tests below use another key.
const passes = `if (key === '${toHex(cases[0][0])}') return say(id + ' ${cases[0][2].toString(16)}');`;

test('a helper that gets the test hash wrong, or does not run, is refused at the start', async (t) => {
  await assert.rejects(RandomX.start({ file: fake(t, "say(id + ' ' + '0'.repeat(64));") }), /gets RandomX's test hash wrong, so it can't check blocks\. Check the path given with --randomx-helper\./);
  await assert.rejects(RandomX.start({ file: fake(t, 'process.exit(1);') }), /doesn't run on this computer/);
});

test('a helper line that makes no sense starts the helper again and crashes nothing', { timeout: 30000 }, async (t) => {
  for (const line of ["say(id + ' found zz')", "say(id + ' found')", "say(id + ' tries many')"]) {
    const said = [];
    const rx = await RandomX.start({ file: fake(t, `${passes} if (word === 'mine') ${line};`), log: (text) => said.push(text) });
    try {
      const { child } = rx;
      rx.mine({ key: cases[3][0], header, target: easy, threads: 1 }, { found() {}, tries() {} });
      await until(() => rx.child && rx.child !== child);
      assert.ok(said.some((text) => text.startsWith('The RandomX helper wrote a line that makes no sense')));
    } finally {
      await rx.close();
    }
  }
  const rx = await RandomX.start({ file: fake(t, `${passes} say(id + ' nothex');`) });
  try {
    const { child } = rx;
    await assert.rejects(rx.hash(cases[3][0], cases[3][1]), (error) => error.code === 'later' && error.later);
    await until(() => rx.child && rx.child !== child);
  } finally {
    await rx.close();
  }
});

test('a helper that hangs is started again after the timeout', { timeout: 30000 }, async (t) => {
  const rx = await RandomX.start({ file: fake(t, passes), timeout: 500 });
  try {
    const { child } = rx;
    await assert.rejects(rx.hash(cases[3][0], cases[3][1]), (error) => error.code === 'later' && /too long/.test(error.message));
    await until(() => rx.child && rx.child !== child);
  } finally {
    await rx.close();
  }
});

test('--randomx-helper runs it with a warning', { skip: NO_HELPER, timeout: 60000 }, async () => {
  const said = [];
  const rx = await RandomX.start({ file: helper, log: (line) => said.push(line) });
  try {
    assert.ok(said.includes(`Using a RandomX helper that this version of Sphragis doesn't know: ${helper}.`));
    assert.equal(await rx.hash(cases[0][0], cases[0][1]), cases[0][2]);
  } finally {
    await rx.close();
  }
});

test('answers find their requests in any order', { skip: NO_HELPER, timeout: 120000 }, async () => {
  const rx = await RandomX.start();
  try {
    const all = Array.from({ length: 100 }, (_, i) => cases[i % cases.length]);
    const hashes = await Promise.all(all.map(([key, input]) => rx.hash(key, input)));
    assert.deepEqual(hashes, all.map(([, , hash]) => hash));
  } finally {
    await rx.close();
  }
});

test('an answer nobody waits for is ignored', { skip: NO_HELPER, timeout: 60000 }, async () => {
  const rx = await RandomX.start();
  try {
    // Asked behind the client's back, so its answer has no request waiting.
    rx.child.stdin.write(`hash 999999 ${toHex(cases[0][0])} ${toHex(cases[0][1])}\n`);
    rx.child.stdin.write('stop 999998\n');
    assert.equal(await rx.hash(cases[1][0], cases[1][1]), cases[1][2]);
  } finally {
    await rx.close();
  }
});

test('a request that fails is rejected for later', { skip: NO_HELPER, timeout: 60000 }, async () => {
  const rx = await RandomX.start();
  try {
    const error = await new Promise((resolve) => rx.mine({ key: cases[0][0], header, target: easy, threads: 0 }, { found() {}, tries() {}, error: resolve }));
    assert.equal(error.code, 'later');
    assert.equal(error.later, true);
    assert.match(error.message, /threads/);
  } finally {
    await rx.close();
  }
});

test('the helper is restarted and requests in flight are sent again', { skip: NO_HELPER, timeout: 120000 }, async () => {
  const rx = await RandomX.start();
  try {
    const waiting = Array.from({ length: 10 }, (_, i) => rx.hash(...cases[i % cases.length].slice(0, 2)));
    rx.child.kill('SIGKILL');
    assert.deepEqual(await Promise.all(waiting), Array.from({ length: 10 }, (_, i) => cases[i % cases.length][2]));
  } finally {
    await rx.close();
  }
});

test('mining after a restart starts again', { skip: NO_HELPER, timeout: 300000 }, async () => {
  // Light mode, so the test doesn't wait for the 2 GB dataset twice.
  process.env.SPHRAGIS_RANDOMX_LIGHT = '1';
  const rx = await RandomX.start();
  try {
    const found = new Promise((resolve) => rx.mine({ key: cases[0][0], header, target: easy, threads: 1 }, { found: resolve, tries() {} }));
    rx.child.kill('SIGKILL');
    const mined = await found;
    assert.equal(mined.length, header.length);
    assert.deepEqual(mined.slice(0, -8), header.slice(0, -8));
    assert.ok((await rx.hash(cases[0][0], mined)) <= easy);
  } finally {
    delete process.env.SPHRAGIS_RANDOMX_LIGHT;
    await rx.close();
  }
});

test('mining counts its tries and stops when asked', { skip: NO_HELPER, timeout: 120000 }, async () => {
  process.env.SPHRAGIS_RANDOMX_LIGHT = '1';
  const rx = await RandomX.start();
  try {
    let found = false;
    let counted;
    const tried = new Promise((resolve) => (counted = resolve));
    const id = rx.mine({ key: cases[0][0], header, target: 1n, threads: 1 }, { found: () => (found = true), tries: counted });
    assert.equal(typeof (await tried), 'number');
    await rx.stop(id);
    await rx.stop(id); // a second stop has nothing to do
    assert.equal(found, false);
  } finally {
    delete process.env.SPHRAGIS_RANDOMX_LIGHT;
    await rx.close();
  }
});

test('with no restarts left, everything waiting is rejected for later', { skip: NO_HELPER, timeout: 60000 }, async () => {
  const rx = await RandomX.start({ restarts: 0 });
  try {
    const waiting = rx.hash(cases[0][0], cases[0][1]);
    rx.child.kill('SIGKILL');
    await assert.rejects(waiting, (error) => error.code === 'later');
    await assert.rejects(rx.hash(cases[0][0], cases[0][1]), (error) => error.code === 'later');
  } finally {
    await rx.close();
  }
});
