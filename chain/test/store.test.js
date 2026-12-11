import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openStore } from '../store.js';
import { mine, mineMany, newChain, network } from './helpers.js';

const folder = t => {
  const path = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
};
const open = path => {
  const store = openStore(path);
  return { store, chain: newChain({ store }) };
};

test('a node finds its blocks again after stopping', t => {
  const path = folder(t);
  const first = open(path);
  mineMany(first.chain, 3);
  first.store.close();
  const second = open(path);
  assert.equal(second.chain.tip.id, first.chain.tip.id);
  mine(second.chain);
  second.store.close();
});

test('a save cut off at any point loses only that block', t => {
  const path = folder(t);
  const first = open(path);
  mine(first.chain);
  const kept = first.chain.tip.id;
  const size = readFileSync(join(path, 'blocks.dat')).length;
  mine(first.chain);
  first.store.close();
  const whole = readFileSync(join(path, 'blocks.dat'));
  for (let cut = size; cut < whole.length; cut++) {
    writeFileSync(join(path, 'blocks.dat'), whole.subarray(0, cut));
    const again = open(path);
    assert.equal(again.chain.tip.id, kept, `cut at ${cut}`);
    if (cut % 40 === 0) { // and it can carry on from there
      const next = mine(again.chain).id;
      again.store.close();
      const third = open(path);
      assert.equal(third.chain.tip.id, next);
      third.store.close();
    } else again.store.close();
  }
});

test('damage in the middle never loads a wrong block, and nothing is thrown away', t => {
  const path = folder(t);
  const first = open(path);
  mineMany(first.chain, 5);
  first.store.close();
  const file = join(path, 'blocks.dat');
  const bytes = readFileSync(file);
  bytes[Math.floor(bytes.length / 2)] ^= 1;
  writeFileSync(file, bytes);
  const again = open(path);
  assert.equal(again.chain.tip.height, 2);
  again.store.close();
  const damaged = readdirSync(path).find(name => name.startsWith('damaged-'));
  assert.ok(damaged);
  assert.equal(readFileSync(join(path, damaged)).length + readFileSync(file).length, bytes.length);
});

test('a huge length in a damaged file does not fill the memory', t => {
  const path = folder(t);
  open(path).store.close();
  appendFileSync(join(path, 'blocks.dat'), Buffer.alloc(100, 0xff));
  const again = open(path);
  assert.equal(again.chain.tip.height, 0);
  again.store.close();
});

test('two nodes can not use the same folder at once', t => {
  const path = folder(t);
  const first = openStore(path);
  assert.throws(() => openStore(path), /already/);
  first.close();
  openStore(path).close();
  writeFileSync(join(path, 'lock'), '999999999'); // left behind by a node that crashed
  openStore(path).close();
  assert.equal(existsSync(join(path, 'lock')), false);
});

test('a node killed while it is saving starts again correctly', async t => {
  const path = folder(t);
  const script = `
    import { openStore } from ${JSON.stringify(new URL('../store.js', import.meta.url).href)};
    import { mine, newChain } from ${JSON.stringify(new URL('./helpers.js', import.meta.url).href)};
    const chain = newChain({ store: openStore(process.argv[1]) });
    console.log('start ' + chain.tip.height);
    for (;;) console.log('saved ' + mine(chain).height);`;
  let last = 0;
  for (let round = 0; round < 5; round++) {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, path], { stdio: ['ignore', 'pipe', 'inherit'] });
    let output = '';
    child.stdout.on('data', data => {
      output += data;
      if (output.split('saved').length > 4 + round) child.kill('SIGKILL');
    });
    await once(child, 'close');
    const numbers = [...output.matchAll(/(\w+) (\d+)\n/g)].map(match => Number(match[2]));
    assert.ok(numbers[0] >= last, 'a saved block was lost');
    last = numbers.at(-1);
  }
  const { store, chain } = open(path);
  assert.ok(chain.tip.height >= last);
  assert.equal(chain.network, network);
  store.close();
});
