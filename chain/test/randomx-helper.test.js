import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { NO_HELPER } from './helpers.js';

// The helper's folder for this computer, as tools/randomx/build.sh names it.
const platform = { darwin: 'mac', win32: 'windows', linux: 'linux' }[process.platform] + '-' + process.arch;
const helper = fileURLToPath(new URL(`../bin/${platform}/sphragis-randomx${process.platform === 'win32' ? '.exe' : ''}`, import.meta.url));

const hex = (text) => Buffer.from(text).toString('hex');

// RandomX's own hash tests a to d, from node/vendor/randomx/src/tests/tests.cpp.
const cases = [
  ['test key 000', 'This is a test', '639183aae1bf4c9a35884cb46b09cad9175f04efd7684e7262a0ac1c2f0b4e3f'],
  ['test key 000', 'Lorem ipsum dolor sit amet', '300a0adb47603dedb42228ccb2b211104f4da45af709cd7547cd049e9489c969'],
  ['test key 000', 'sed do eiusmod tempor incididunt ut labore et dolore magna aliqua', 'c36d4ed4191e617309867ed66a443be4075014e2b061bcdaf9ce7b721d2b77a8'],
  ['test key 001', 'sed do eiusmod tempor incididunt ut labore et dolore magna aliqua', 'e9ff4503201c0c2cca26d285c93ae883f9b1d30c9eb240b820756f2d5a7905fc'],
];

// A time limit, so a helper that stays silent fails the test instead of hanging it.
test("the helper gives RandomX's own answers", { skip: NO_HELPER, timeout: 60000 }, async () => {
  // Fail, not skip: a missing helper must not pass unnoticed.
  assert.ok(existsSync(helper), 'Build it first: sh tools/randomx/build.sh');
  const child = spawn(helper, [], { stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  try {
    for (const [i, [key, input, hash]] of cases.entries()) {
      child.stdin.write(`hash ${i + 1} ${hex(key)} ${hex(input)}\n`);
      assert.equal((await lines.next()).value, `${i + 1} ${hash}`);
    }
    // A failure is answered too, so the node never waits for a line that won't come.
    child.stdin.write('hash 5 zz 00\n');
    assert.equal((await lines.next()).value, '5 error the key and header must be hex');
    child.stdin.write('fetch 6\n');
    assert.equal((await lines.next()).value, '6 error unknown request');
  } finally {
    child.kill();
  }
});

// Starts the helper with lines read into a queue, so a test can wait for the next answer or the next answer it wants.
function startHelper(env = {}) {
  assert.ok(existsSync(helper), 'Build it first: sh tools/randomx/build.sh');
  const child = spawn(helper, [], { env: { ...process.env, ...env } });
  const queue = [];
  let wake = () => {};
  createInterface({ input: child.stdout }).on('line', (line) => {
    queue.push(line);
    wake();
  });
  let stderr = '';
  child.stderr.on('data', (data) => (stderr += data));
  return {
    send: (line) => child.stdin.write(line + '\n'),
    // The next line that passes `wanted`; the lines before it are dropped.
    async next(wanted = () => true) {
      for (;;) {
        while (queue.length) {
          const line = queue.shift();
          if (wanted(line)) return line;
        }
        await new Promise((resolve) => (wake = resolve));
      }
    },
    stderr: () => stderr,
    kill: () => child.kill(),
  };
}

const easy = 'f'.repeat(64);
const header = Buffer.alloc(117, 0x5a).toString('hex');

test('it answers many hashes at once, each by its id', { skip: NO_HELPER, timeout: 120000 }, async () => {
  const one = startHelper();
  // Three keys, so the helper has to drop a cache while it is busy.
  const requests = Array.from({ length: 20 }, (_, i) => [hex(`test key 00${i % 3}`), hex(`input ${i}`)]);
  const expected = [];
  try {
    for (const [i, [key, input]] of requests.entries()) {
      one.send(`hash ${i} ${key} ${input}`);
      expected.push((await one.next()).split(' ')[1]);
    }
  } finally {
    one.kill();
  }
  const many = startHelper();
  try {
    for (const [i, [key, input]] of requests.entries()) many.send(`hash ${i + 100} ${key} ${input}`);
    const answers = new Map();
    while (answers.size < 20) {
      const [id, hash] = (await many.next()).split(' ');
      answers.set(Number(id) - 100, hash);
    }
    for (const [i, hash] of expected.entries()) assert.equal(answers.get(i), hash, `hash ${i}`);
  } finally {
    many.kill();
  }
});

test('it mines a header that meets the target and can stop', { skip: NO_HELPER, timeout: 300000 }, async () => {
  const h = startHelper();
  const key = hex('test key 000');
  try {
    h.send(`mine 7 ${key} ${header} ${easy} 1`);
    const found = await h.next((line) => !line.startsWith('7 tries'));
    const [id, word, mined] = found.split(' ');
    assert.deepEqual([id, word, mined.length], ['7', 'found', header.length]);
    // Only the last 8 bytes, the nonce, may change.
    assert.equal(mined.slice(0, -16), header.slice(0, -16));
    h.send(`hash 70 ${key} ${mined}`);
    const hash = (await h.next((line) => line.startsWith('70 '))).split(' ')[1];
    assert.ok(BigInt('0x' + hash) <= BigInt('0x' + easy));

    h.send(`mine 8 ${key} ${header} ${'0'.repeat(63)}1 1`);
    const started = Date.now();
    assert.match(await h.next((line) => line.startsWith('8 ')), /^8 tries \d+$/);
    assert.ok(Date.now() - started < 3000, 'a tries line within 3 seconds');
    h.send(`mine 8 ${key} ${header} ${easy} 1`);
    assert.equal(await h.next((line) => line.startsWith('8 error')), '8 error that id is already mining');
    h.send('stop 8');
    assert.equal(await h.next((line) => !line.startsWith('8 tries')), '8 stopped');
    // Stopping a job that isn't running is still answered.
    h.send('stop 9');
    assert.equal(await h.next(), '9 stopped');
  } finally {
    h.kill();
  }
});

test('it says when it falls back to light mode', { skip: NO_HELPER, timeout: 120000 }, async () => {
  const h = startHelper({ SPHRAGIS_RANDOMX_LIGHT: '1' });
  try {
    h.send(`mine 1 ${hex('test key 000')} ${header} ${easy} 2`);
    assert.match(await h.next((line) => !line.startsWith('1 tries')), /^1 found [0-9a-f]{234}$/);
    assert.match(h.stderr(), /light mode/);
  } finally {
    h.kill();
  }
});

test('a bad request gets an error, and the helper carries on', { skip: NO_HELPER, timeout: 60000 }, async () => {
  const h = startHelper();
  try {
    h.send('hash 9 zz');
    assert.match(await h.next(), /^9 error /);
    h.send(`mine 10 zz ${header} ${easy} 1`);
    assert.match(await h.next(), /^10 error /);
    h.send(`mine 11 00 ${header} ff 1`);
    assert.match(await h.next(), /^11 error /);
    h.send(`mine 12 00 ${header} ${easy} 0`);
    assert.match(await h.next(), /^12 error /);
    h.send(`hash 13 ${hex(cases[0][0])} ${hex(cases[0][1])}`);
    assert.equal(await h.next(), `13 ${cases[0][2]}`);
  } finally {
    h.kill();
  }
});
