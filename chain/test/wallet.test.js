// The terminal wallet (wallet.js), run as a user would: new, address, receive, balance, send, history, restore,
// export-backup and change-keys, with the 24-word wallet file and with a wallet file from before 0.3.1.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { exportBackup } from '../backup.js';
import { startNode } from '../node.js';
import { createKeys, keysAddress } from '../payment.js';
import { addressFor, entropyToPhrase, keysFor } from '../phrase.js';
import { REWARD_WAIT } from '../rules.js';
import { mine, mineMany, person } from './helpers.js';

const ben = person('ben');
const PASSWORD = 'only for this test 123';
let port = 4320; // each test gets its own API port

function temp(t) {
  const folder = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}
async function withNode(t, folder) {
  const node = await startNode({ network: { ...(await import('../rules.js')).NETWORKS.instant }, folder, port: 4304, api: ++port });
  t.after(() => node.close());
  return node;
}
// Runs the wallet. Not in a terminal, so it never asks yes or no: send needs --yes there.
const walletIn = (file, env = {}) => async (...words) => (await promisify(execFile)(process.execPath,
  [join(import.meta.dirname, '../wallet.js'), ...words, '--file', file, '--api', String(port), '--network', 'instant'],
  { env: { ...process.env, NO_COLOR: '1', SPHRAGIS_PASSWORD: PASSWORD, ...env } })).stdout;
const ADDRESS = /0x[0-9a-f]{64}/;

test('the 24 words make the same keys as the wallet app', () => {
  // The wallet app's own code gives these for the bytes 0, 1, 2 … 31 (wallet/core/phrase.js).
  const entropy = Uint8Array.from({ length: 32 }, (_, i) => i);
  assert.equal(entropyToPhrase(entropy), 'abandon amount liar amount expire adjust cage candy arch gather drum bullet absurd math era live bid rhythm alien crouch range attend journey unaware');
  assert.equal(addressFor(entropy), '0x81af9d6d9111f92898dded2980b096d735b6e4b8a871a4f2ab0d6838747515ff');
  assert.equal(keysAddress(keysFor(entropy, 0)), addressFor(entropy));
  assert.notEqual(keysAddress(keysFor(entropy, 1)), addressFor(entropy), 'each key generation has its own keys');
});

test('a new wallet has an address, a QR code, a locked backup, and 24 words that bring it back', async t => {
  const folder = temp(t);
  const file = join(folder, 'wallet.json');
  const wallet = walletIn(file);

  const made = await wallet('new');
  const address = made.match(ADDRESS)[0];
  assert.match(made, /── NEW WALLET/);
  assert.match(made, /export-backup --words/, 'it says how to see the words');
  assert.equal((await wallet('address')).trim(), address);
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual([saved.type, saved.version, saved.address, saved.kdf.name], ['sphragis-wallet', 2, address, 'scrypt']);
  assert.doesNotMatch(readFileSync(file, 'utf8'), /entropy|secretKey|"kind"/, 'nothing secret is readable in the file');
  await assert.rejects(wallet('new'), /already has a wallet/);
  await assert.rejects(walletIn(join(folder, 'short.json'), { SPHRAGIS_PASSWORD: 'too short' })('new'), /at least 16 characters/);

  const receive = await wallet('receive');
  assert.match(receive, new RegExp(`Address\\s+${address}`));
  assert.ok(receive.split('\n').filter(line => /[█▀▄]/.test(line)).length >= 15, 'a QR code is drawn');
  assert.match(await wallet('receive', '1.5'), /Asking for\s+1\.5 SPHR/);
  await assert.rejects(wallet('receive', 'lots'), /Write the amount/);

  // The backup copy is the same locked file, and the password must open it first.
  const copy = join(folder, 'copy.json');
  assert.match(await wallet('export-backup', copy), /── BACKUP/);
  assert.deepEqual(readFileSync(copy), readFileSync(file));
  await assert.rejects(wallet('export-backup', copy), /already exists/);
  await assert.rejects(walletIn(file, { SPHRAGIS_PASSWORD: 'the wrong password 99' })('export-backup', join(folder, 'other.json')), /password is wrong/);

  // The words, only when asked for, and they bring back the same address.
  const shown = await wallet('export-backup', '--words');
  assert.match(shown, /YOUR 24 BACKUP WORDS/);
  // Numbered down the columns, four columns of six.
  const phrase = [...shown.matchAll(/\b(\d{1,2}) ([a-z]+)/g)].sort((x, y) => x[1] - y[1]).map(match => match[2]);
  assert.equal(phrase.length, 24);
  assert.doesNotMatch(made + receive, new RegExp(phrase.slice(0, 3).join(' ')), 'new and receive never show them');
  const back = await walletIn(join(folder, 'back.json'), { SPHRAGIS_WORDS: phrase.join(' ') })('restore');
  assert.match(back, new RegExp(`Address\\s+${address}`));
  // Any case, extra spaces and the first four letters of each word are fine.
  const typed = `  ${phrase.map(word => word.slice(0, 4).toUpperCase()).join('   ')} `;
  assert.match(await walletIn(join(folder, 'typed.json'), { SPHRAGIS_WORDS: typed })('restore'), new RegExp(address));
  const swapped = [phrase[1], phrase[0], ...phrase.slice(2)].join(' ');
  const restore = (words, name = 'bad.json') => walletIn(join(folder, name), { SPHRAGIS_WORDS: words })('restore');
  if (swapped !== phrase.join(' ')) await assert.rejects(restore(swapped), /don’t check out|isn’t on the list/);
  await assert.rejects(restore(phrase.slice(1).join(' ')), /has 24 words\. This has 23/);
  await assert.rejects(restore(['zzzz', ...phrase.slice(1)].join(' ')), /Word 1, “zzzz”, isn’t on the list/);
  await assert.rejects(restore(phrase.join(' '), 'back.json'), /already has a wallet/);
});

test('the wallet shows the balance, sends after asking, lists its history and changes keys', async t => {
  const folder = temp(t);
  const { chain, queue } = await withNode(t, folder);
  const wallet = walletIn(join(folder, 'wallet.json'));
  const address = (await wallet('new')).match(ADDRESS)[0];
  const block = () => mine(chain, { payments: queue.pick().map(payment => payment.bytes) });

  assert.match(await wallet('history'), /No payments yet/);
  mine(chain, { miner: address });
  mineMany(chain, REWARD_WAIT);
  const balance = await wallet('balance');
  assert.match(balance, /Balance\s+10 SPHR/);
  assert.match(balance, /Spendable\s+10 SPHR/);
  assert.match(balance, /Mined\s+1 block\b/);

  // Not in a terminal, send won't go without --yes; pay is the old name for scripts and doesn't ask.
  await assert.rejects(wallet('send', ben.address, '1.5'), /add --yes/);
  assert.match(await wallet('send', ben.address, '1.5', '--yes'), /Sent 1\.5 SPHR to 0x/);
  await wallet('pay', ben.address, '0.00000001', '--fee', '0.002');
  assert.match(await wallet('balance'), /Waiting\s+2 payments out/);
  const before = await wallet('history');
  assert.equal((before.match(/▲ sent .* waiting/g) ?? []).length, 2);
  block();
  assert.equal(chain.account(ben.address).balance, 150_000_001n);
  const after = await wallet('history');
  assert.match(after, /▲ sent\s+−1\.5 SPHR\s+to 0x[0-9a-f]{6}…[0-9a-f]{4}\s+fee 0\.001321\s+#22/);
  assert.match(after, /Mined 1 block/);
  assert.match(await walletIn(join(folder, 'ben.json'))('new').then(() => 'made'), /made/);

  await assert.rejects(wallet('send', ben.address, '1000', '--yes'), /enough/);
  await assert.rejects(wallet('send', address, '1', '--yes'), /own address/);
  await assert.rejects(wallet('send', `${ben.address.slice(0, -1)}q`, '1', '--yes'), /isn't a Sphragis address/);
  await assert.rejects(wallet('send', ben.address), /Write the amount/);
  for (const amount of ['-1', '0', '1e3', '0x10', '1.000000001', 'all']) await assert.rejects(wallet('send', ben.address, amount, '--yes'), undefined, amount);
  await assert.rejects(wallet('send', ben.address, '1', '--yes', '--fee', '0.0001'), /fee must be at least/);

  // A payment link from a QR code works as the address, with its amount. The keys are on the chain now: short form.
  await wallet('send', `sphragis:${ben.address}?amount=1`, '--yes');
  assert.equal(queue.pick()[0].bytes.length, 11_258);
  block();

  // New keys, same address. They come from the same 24 words, so the file doesn't change.
  const file = readFileSync(join(folder, 'wallet.json'), 'utf8');
  assert.match(await wallet('change-keys'), /generation 0 to 1/);
  await assert.rejects(wallet('change-keys'), /already waiting/);
  await assert.rejects(wallet('send', ben.address, '1', '--yes'), /key change waiting/);
  block();
  assert.equal(chain.account(address).generation, 1);
  assert.equal(readFileSync(join(folder, 'wallet.json'), 'utf8'), file);
  await wallet('send', ben.address, '1', '--yes');
  block();
  assert.equal(chain.account(ben.address).balance, 350_000_001n);
  assert.match(await wallet('balance'), /Keys\s+changed 1 time/);
  assert.match(await wallet('history'), /◆ new keys/);
  const benHistory = await walletIn(join(folder, 'ben.json'))('history');
  assert.doesNotMatch(benHistory, /received/, 'ben.json is another wallet, not the test person ben');
});

test('a wallet file from before 0.3.1 still sends and changes keys, but has no words', async t => {
  const folder = temp(t);
  const { chain, queue } = await withNode(t, folder);
  const file = join(folder, 'old.json');
  const keys = createKeys();
  const address = keysAddress(keys);
  writeFileSync(file, JSON.stringify({ address, backup: JSON.parse(await exportBackup(keys, PASSWORD)) }));
  const wallet = walletIn(file);

  assert.equal((await wallet('address')).trim(), address);
  await assert.rejects(wallet('export-backup', '--words'), /before 24-word backups/);
  assert.match(await wallet('export-backup', join(folder, 'old-copy.json')), /Opens in\s+this wallet/);
  mine(chain, { miner: address });
  mineMany(chain, REWARD_WAIT);
  await wallet('send', ben.address, '2', '--yes');
  mine(chain, { payments: queue.pick().map(payment => payment.bytes) });
  assert.equal(chain.account(ben.address).balance, 200_000_000n);
  assert.match(await wallet('change-keys'), /generation 0 to 1/);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).later.length, 1, 'the new keys are saved in the file');
  mine(chain, { payments: queue.pick().map(payment => payment.bytes) });
  await wallet('send', ben.address, '1', '--yes');
  mine(chain, { payments: queue.pick().map(payment => payment.bytes) });
  assert.equal(chain.account(ben.address).balance, 300_000_000n);
});
