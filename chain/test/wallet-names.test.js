// The terminal wallet with several named wallets: list, create --name, use, --wallet, overview, tx, send that
// watches until the payment is in a block, --json for scripts, and what it says when something is wrong.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { startNode } from '../node.js';
import { NETWORKS, REWARD_WAIT } from '../rules.js';
import { mine, mineMany, person, until } from './helpers.js';

const ben = person('ben');
const PASSWORD = 'only for this test 123';
const ADDRESS = /0x[0-9a-f]{64}/;
let port = 4340; // each test gets its own API port

function temp(t) {
  const folder = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}
async function withNode(t, folder) {
  const node = await startNode({ network: { ...NETWORKS.instant }, folder: join(folder, 'node'), port: 4304, api: ++port });
  t.after(() => node.close());
  return node;
}
// Runs the wallet as `sphragis wallet` does: the main wallet is the file in SPHRAGIS_WALLET, the others sit beside it.
// Not in a terminal, so it never asks. Gives what it printed; a failure rejects with what it said.
function walletIn(folder, env = {}) {
  const { SPHRAGIS_WALLETS, SPHRAGIS_API, SPHRAGIS_WORDS, ...rest } = process.env;
  return async (...words) => (await promisify(execFile)(process.execPath,
    [join(import.meta.dirname, '../wallet.js'), ...words, '--api', String(port), ...(words.includes('--network') ? [] : ['--network', 'instant'])],
    { env: { ...rest, NO_COLOR: '1', SPHRAGIS_PASSWORD: PASSWORD, SPHRAGIS_WALLET: join(folder, 'wallet.json'), SPHRAGIS_LAUNCHER: '1', ...env } })).stdout;
}

test('wallets have names: list, create --name, use, and --wallet on every command', async t => {
  const folder = temp(t);
  const wallet = walletIn(folder);

  await assert.rejects(wallet('address'), /no wallet on this computer yet.*sphragis wallet new/s);
  assert.match(await wallet('list'), /No wallet yet/);
  assert.deepEqual(JSON.parse(await wallet('list', '--json')), { default: null, wallets: [] });

  // The first wallet is the file from before names existed, and is called main.
  const main = (await wallet('new')).match(ADDRESS)[0];
  assert.ok(existsSync(join(folder, 'wallet.json')));
  const made = await wallet('create', '--name', 'savings');
  assert.match(made, /Name\s+savings/);
  assert.match(made, /ML-DSA-65 and SLH-DSA-SHA2-128s, both post-quantum/);
  assert.match(made, /export-backup --words --wallet savings/);
  const savings = made.match(ADDRESS)[0];
  assert.notEqual(savings, main);
  const file = join(folder, 'wallets', 'savings.json');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).address, savings);
  assert.equal(statSync(file).mode & 0o777, 0o600, 'only the owner can read the file');
  assert.equal(statSync(join(folder, 'wallets')).mode & 0o777, 0o700);

  const list = await wallet('list');
  assert.match(list, /── WALLETS/);
  assert.match(list, new RegExp(`● +main +${main}`), 'main is the default');
  assert.match(list, new RegExp(`  +savings +${savings}`));
  const asJson = JSON.parse(await wallet('list', '--json'));
  assert.equal(asJson.default, 'main');
  assert.deepEqual(asJson.wallets.map(w => [w.name, w.address, w.default]), [['main', main, true], ['savings', savings, false]]);

  // One command for another wallet, or a new default for all of them.
  assert.equal((await wallet('address')).trim(), main);
  assert.equal((await wallet('address', '--wallet', 'savings')).trim(), savings);
  assert.equal((await wallet('address', '-w', 'savings')).trim(), savings);
  assert.deepEqual(JSON.parse(await wallet('address', '--json', '-w', 'savings')), { wallet: 'savings', address: savings });
  assert.match(await wallet('use', 'savings'), /savings is now the default wallet/);
  assert.equal((await wallet('address')).trim(), savings);
  assert.equal((await wallet('address', '--wallet', 'main')).trim(), main);
  assert.match(await wallet('list'), new RegExp(`● +savings +${savings}`));
  assert.match(await wallet('receive'), new RegExp(`Address\\s+${savings}`));

  // The words bring a wallet back under a name of its own, and the copy carries the name.
  const shown = await wallet('export-backup', '--words', '-w', 'main');
  const phrase = [...shown.matchAll(/\b(\d{1,2}) ([a-z]+)/g)].sort((x, y) => x[1] - y[1]).map(match => match[2]).join(' ');
  assert.match(await walletIn(folder, { SPHRAGIS_WORDS: phrase })('restore', '--name', 'main-again'), new RegExp(`Name\\s+main-again\\n.*${main}`));
  assert.deepEqual(JSON.parse(await wallet('list', '--json')).wallets.map(w => w.name), ['main', 'main-again', 'savings']);
  const copy = join(folder, 'copy.json');
  await wallet('export-backup', copy);
  assert.deepEqual(readFileSync(copy), readFileSync(file), 'the default wallet, savings, is what was copied');

  // What it says when a name is wrong.
  await assert.rejects(wallet('address', '--wallet', 'holiday'), /no wallet called “holiday”\. Your wallets are: main, main-again, savings\..*create --name holiday/s);
  await assert.rejects(wallet('use', 'holiday'), /no wallet called “holiday”/);
  await assert.rejects(wallet('use'), /Write which wallet becomes the default/);
  await assert.rejects(wallet('create', '--name', 'savings'), /The name “savings” already has a wallet/);
  await assert.rejects(wallet('new'), /wallet\.json already has a wallet.*create --name/s);
  await assert.rejects(wallet('create', '--name', 'My Savings'), /1 to 32 small letters/);
  await assert.rejects(wallet('create', '--name', '../escape'), /1 to 32 small letters/);
  await assert.rejects(wallet('address', '--wallet', 'savings', '--file', copy), /not both/);
  // A file by its path still works, as it always did.
  assert.equal((await wallet('address', '--file', copy)).trim(), savings);

  // Mistakes in the command itself get plain words too.
  await assert.rejects(wallet('ballance'), /sphragis wallet doesn't know "ballance"\. Did you mean: sphragis wallet balance/);
  await assert.rejects(wallet('overveiw'), /Did you mean: sphragis wallet overview/);
  await assert.rejects(wallet('address', '--colour'), /sphragis wallet doesn't know the option --colour\.\nRun sphragis wallet help to see the options\./);
  const help = await wallet('help');
  assert.equal(await wallet('--help'), help, '--help and -h are the help command');
  assert.equal(await wallet('-h'), help);
  assert.ok(!help.includes('\u2014'), 'no em dash in the terminal');
  for (const word of ['list', 'overview', 'create --name', 'use <name>', 'tx <id>', '--wallet <name>', '--json', '--wait']) assert.ok(help.includes(word), word);
  assert.ok(Math.max(...help.split('\n').map(line => [...line].length)) <= 80, 'the help fits a terminal of 80 columns');
});

test('overview, send that waits for its block, and tx with both signatures checked', async t => {
  const folder = temp(t);
  const { chain, queue } = await withNode(t, folder);
  const wallet = walletIn(folder);
  const main = (await wallet('new')).match(ADDRESS)[0];
  const savings = (await wallet('create', '--name', 'savings')).match(ADDRESS)[0];
  const block = () => mine(chain, { payments: queue.pick().map(payment => payment.bytes) });
  mine(chain, { miner: main });
  mineMany(chain, REWARD_WAIT);

  // Every wallet in one table, with a total.
  const overview = await wallet('overview');
  assert.match(overview, /── OVERVIEW/);
  assert.match(overview, /Wallet\s+Address\s+Balance SPHR\s+Spendable SPHR\s+Pending SPHR/);
  assert.match(overview, new RegExp(`● +main +${main.slice(0, 8)}…${main.slice(-4)} +10 +10 +-`));
  assert.match(overview, /  savings +0x[0-9a-f]{6}…[0-9a-f]{4} +0 +0 +-/);
  assert.match(overview, /Total +10 +10 +-/);

  // A script sends with --yes and --json and gets the payment's id at once.
  await assert.rejects(wallet('send', savings, '2', '--json'), /\{"error":"send shows the payment and asks before it sends\. In a script, or with --json, add --yes\."\}/);
  const sent = JSON.parse(await wallet('transfer', savings, '2', '--yes', '--json'));
  assert.deepEqual({ ...sent, id: null }, { id: null, wallet: 'main', from: main, to: savings, amount: '2', fee: '0.001321', status: 'waiting', height: null });
  assert.match(sent.id, /^[0-9a-f]{64}$/);

  // While it waits: the overview shows it on its way out of one wallet and in to the other.
  const moving = JSON.parse(await wallet('overview', '--json'));
  assert.deepEqual(moving.wallets.map(w => [w.name, w.balance, w.pendingOut, w.pendingIn]), [['main', '10', '2.001321', '0'], ['savings', '0', '0', '2']]);
  assert.deepEqual(moving.total, { balance: '10', spendable: '10', pendingOut: '2.001321', pendingIn: '2' });
  assert.match(await wallet('overview'), /main .* −2\.001321\n.*savings .* \+2\n/);
  assert.match(await wallet('balance', '-w', 'savings'), /Coming in\s+1 payment, 2 SPHR/);
  const waiting = await wallet('tx', sent.id);
  assert.match(waiting, /── PAYMENT/);
  assert.match(waiting, /Status\s+Waiting for a block/);
  assert.match(waiting, /ML-DSA-65\s+✓ valid/);
  assert.match(waiting, /SLH-DSA\s+✓ valid/);
  assert.match(await wallet('tx', sent.id.slice(0, 8)), new RegExp(`Id\\s+${sent.id}`), 'a waiting payment of this wallet is found by the start of its id');
  block();

  // In a block: tx shows where, who (with the wallets' names), and that both signatures hold.
  const shown = await wallet('tx', `0x${sent.id}`);
  assert.match(shown, /Status\s+✓ In block #22\s+1 confirmation\n/);
  assert.match(shown, /Amount\s+2 SPHR/);
  assert.match(shown, /Fee\s+0\.001321 SPHR/);
  assert.match(shown, new RegExp(`From\\s+${main}  \\(main\\)`));
  assert.match(shown, new RegExp(`To\\s+${savings}  \\(savings\\)`));
  assert.match(shown, /Size\s+13,210 bytes/);
  assert.match(shown, /ML-DSA-65\s+✓ valid lattice signature, checked on this computer/);
  assert.match(shown, /SLH-DSA\s+✓ valid hash signature, SHA2-128s, checked on this computer/);
  assert.match(shown, /Public keys\s+carried in the payment/);
  const asJson = JSON.parse(await wallet('tx', sent.id.slice(0, 10), '--json'));
  assert.deepEqual({ id: asJson.id, status: asJson.status, height: asJson.height, from: asJson.from, to: asJson.to, amount: asJson.amount, fee: asJson.fee, bytes: asJson.bytes },
    { id: sent.id, status: 'confirmed', height: 22, from: main, to: savings, amount: '2', fee: '0.001321', bytes: 13_210 });
  assert.deepEqual(asJson.signatures, { 'ML-DSA-65': true, 'SLH-DSA-SHA2-128s': true, keys: 'carried' });

  // With --wait, send watches until the payment is in a block. A block is mined once the node has the payment.
  const watching = wallet('send', ben.address, '1', '--yes', '--wait');
  await until(() => queue.size === 1);
  block();
  const done = await watching;
  assert.match(done, /✓ Signed on this computer with ML-DSA-65 and SLH-DSA-SHA2-128s/);
  assert.match(done, /✓ Sent 1 SPHR to 0x[0-9a-f]{6}…[0-9a-f]{4}, with a fee of 0\.0011258 SPHR/);
  assert.match(done, /Payment\s+[0-9a-f]{64}/);
  assert.match(done, /✓ In block #23 after \d+ s/);
  // The keys are on the chain now, so this one was the short form: its keys come from the chain's record.
  const short = JSON.parse(await wallet('tx', done.match(/Payment\s+([0-9a-f]{64})/)[1], '--json'));
  assert.equal(short.bytes, 11_258);
  assert.deepEqual(short.signatures, { 'ML-DSA-65': true, 'SLH-DSA-SHA2-128s': true, keys: 'first' });
  // The same with --json: one answer, once it is in.
  const scripted = wallet('send', ben.address, '0.5', '--yes', '--wait', '--json');
  await until(() => queue.size === 1);
  block();
  const answer = JSON.parse(await scripted);
  assert.deepEqual([answer.status, answer.height, answer.amount], ['confirmed', 24, '0.5']);

  // After a key change the chain's record says which keys count, and tx says so.
  const change = (await wallet('change-keys')).match(/Key change\s+([0-9a-f]{64})/)[1];
  block();
  assert.match(await wallet('tx', change), /── KEY CHANGE[\s\S]*New keys\s+generation 0 to 1, for the same address/);
  await wallet('send', ben.address, '0.25', '--yes');
  const [later] = queue.pick();
  block();
  const afterChange = JSON.parse(await wallet('tx', later.id, '--json'));
  assert.deepEqual(afterChange.signatures, { 'ML-DSA-65': true, 'SLH-DSA-SHA2-128s': true, keys: 'changed' });
  assert.match(await wallet('tx', later.id), /Public keys\s+kept by the chain since the sender’s key change \(generation 1\)/);

  // Read commands as JSON.
  const balance = JSON.parse(await wallet('balance', '--json'));
  assert.deepEqual([balance.wallet, balance.address, balance.mined, balance.keyGeneration, balance.pendingOut], ['main', main, 1, 1, '0']);
  assert.equal(balance.balance, balance.spendable);
  const history = JSON.parse(await wallet('history', '--json'));
  assert.deepEqual([history.wallet, history.payments.length], ['main', 5]);
  assert.deepEqual(history.payments.map(p => p.direction), ['sent', 'keyChange', 'sent', 'sent', 'sent']);
  assert.deepEqual(history.payments.at(-1), { id: sent.id, direction: 'sent', from: main, to: savings, amount: '2', fee: '0.001321', status: 'confirmed', height: 22, time: history.payments.at(-1).time, confirmations: chain.tip.height - 21 });
  assert.equal(JSON.parse(await wallet('history', '--json', '-w', 'savings')).payments[0].direction, 'received');
  assert.match(await wallet('history'), new RegExp(`#22\\s+${sent.id.slice(0, 10)}\\n`), 'each row ends with the start of its id');

  // What it says when something is wrong.
  await assert.rejects(wallet('send', savings, '1000', '--yes'), /Not enough SPHR\. This wallet can spend [\d.]+ SPHR now, and this payment needs 1,000\.0011258 SPHR with the fee: [\d.]+ SPHR short\. Nothing was sent\./);
  await assert.rejects(wallet('send', '0x52908400098527886E0F7030069857D2E4169EE7', '1', '--yes'), /That's an Ethereum address.*Nothing was sent/);
  await assert.rejects(walletIn(folder, { SPHRAGIS_PASSWORD: 'the wrong password 99' })('send', savings, '1', '--yes'), /password is wrong/);
  await assert.rejects(wallet('tx'), /Write the payment’s id/);
  await assert.rejects(wallet('tx', 'f'.repeat(64)), /knows no payment with the id f{64}/);
  await assert.rejects(wallet('tx', 'ffffffff'), /No payment starts with ffffffff/);
  await assert.rejects(wallet('overview', '--network', 'testnet'), /This node is on sphragis-instant, and the wallet is set to sphragis-testnet-1/);
  await assert.rejects(wallet('overview', '--network', 'mainnet'), /This node is on sphragis-instant, and the wallet is set to sphragis-mainnet-1/);
  await assert.rejects(wallet('overview', '--network', 'moon'), /--network must be one of/);
});

test('with no node, the wallet says so in plain words', async t => {
  const folder = temp(t);
  port = 4349; // nothing listens here
  const wallet = walletIn(folder);
  const address = (await wallet('new')).match(ADDRESS)[0];
  await assert.rejects(wallet('balance'), /No node answers at http:\/\/127\.0\.0\.1:4349\/api\. Start one first \(sphragis node, or sphragis mine\)/);
  await assert.rejects(wallet('overview', '--json'), /\{"error":"No node answers/);
  await assert.rejects(wallet('send', ben.address, '1', '--yes'), /No node answers/);
  // What needs no node still works.
  assert.equal((await wallet('address')).trim(), address);
  assert.match(await wallet('list'), new RegExp(address));
});
