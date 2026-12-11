// The signer tool (signer.js): a signer's key from a wallet file, release and signer change proposals, signing after
// showing what is signed, and combining 3 signatures into the payment a chain with that reserve accepts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fromHex, toHex } from '../bytes.js';
import { checkSigners, decodePayment, FORMS, releaseBody } from '../payment.js';
import { addressFor, keysFor } from '../phrase.js';
import { COIN, minFee, parseSignerKey, signerKeyHex } from '../rules.js';
import { lockVault } from '../vault.js';
import { combine, propose, run, signProposal } from '../signer.js';
import { mine, newChain, person } from './helpers.js';
import { reserveNetwork } from './fixtures/signers.js';

const PASSWORD = 'only for this test 123';
const entropyOf = n => new Uint8Array(32).fill(n);
const WALLETS = [1, 2, 3, 4, 5].map(n => keysFor(entropyOf(n), 0)); // the 5 signers' wallets
const stranger = keysFor(entropyOf(9), 0);
const pub = keys => ({ lattice: keys.lattice.publicKey, hash: keys.hash.publicKey });
const setKeys = WALLETS.map(pub);
const network = reserveNetwork({ signers: setKeys });
const networks = { reserve: network };
const FEE = minFee(FORMS[5].size);
const alice = person('alice').address;
const deposit = { hash: 'cd'.repeat(32), index: 3 };
const fields = { set: 0, deposit, to: alice, amount: 50n * COIN, fee: FEE, expires: 0 };

function temp(t) {
  const folder = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}
// A locked wallet file for entropy n, with the lowest scrypt the wallet file allows, so the tests stay quick.
async function walletFile(folder, n) {
  const file = join(folder, `wallet-${n}.json`);
  const vault = await lockVault({ address: addressFor(entropyOf(n)), secret: { kind: 'phrase', entropy: entropyOf(n), generation: 0 }, password: PASSWORD, params: { N: 2 ** 14, r: 8, p: 1 } });
  writeFileSync(file, JSON.stringify(vault));
  return file;
}
// Runs a command in this process on the test network; `answer` is typed at "Sign this?".
async function tool(args, { answer = 'y', fetch } = {}) {
  const lines = [], asked = [];
  await run(args, { networks, password: async () => PASSWORD, confirm: async question => (asked.push(question), /^y/i.test(answer)), log: line => lines.push(line), fetch });
  return { out: lines.join('\n'), asked };
}

// Signing takes about a second a signer, so these 3 are made once and reused.
const proposal = propose('release', fields, network);
const signatures = [0, 2, 4].map(i => signProposal(proposal, WALLETS[i], network, setKeys));

test('signer key prints the two public keys of a wallet file, which read back, and a check', async t => {
  const folder = temp(t);
  const { out } = await tool(['key', await walletFile(folder, 2)]);
  const line = signerKeyHex(setKeys[1]);
  assert.equal(out.match(/[0-9a-f]{3968}/)[0], line);
  assert.deepEqual(parseSignerKey(line), setKeys[1]);
  assert.match(out, new RegExp(createHash('sha256').update(line).digest('hex').match(/.{8}/g).join(' ')));
  // bytes 32 to 63 of an ML-DSA secret key are secret; its first 32 are also in the public key
  assert.doesNotMatch(out, new RegExp(toHex(WALLETS[1].lattice.secretKey).slice(64, 128)), 'no secret is shown');
});

test('a release signed by 3 of the 5 through the tool passes decodePayment and a chain with that reserve', () => {
  assert.deepEqual(signatures.map(s => s.number), [0, 2, 4]);
  const bytes = combine(proposal, signatures, network, setKeys);
  const payment = decodePayment(bytes, network);
  assert.deepEqual([payment.kind, payment.to, payment.amount, payment.fee, payment.deposit, payment.which], ['release', alice, 50n * COIN, FEE, deposit, [0, 2, 4]]);
  const chain = newChain({ network });
  mine(chain, { payments: [bytes] });
  assert.equal(chain.account(alice).balance, 50n * COIN);
});

test('combine needs exactly 3 different signers whose signatures check', () => {
  assert.throws(() => combine(proposal, signatures.slice(0, 2), network, setKeys), /exactly 3/);
  assert.throws(() => combine(proposal, [signatures[0], signatures[1], signatures[0]], network, setKeys), /signer 1 .*twice/i);
  // a signature filed under another signer's number
  assert.throws(() => combine(proposal, [signatures[0], signatures[1], { ...signatures[2], number: 3 }], network, setKeys), /signer 4/);
});

test('a proposal edited between sign and combine fails', () => {
  const more = { ...proposal, fields: { ...proposal.fields, amount: String(60n * COIN) } };
  assert.throws(() => combine(more, signatures, network, setKeys), /doesn't match its fields/); // the fields alone
  const remade = propose('release', { ...fields, amount: 60n * COIN }, network); // fields and body both
  assert.throws(() => combine(remade, signatures, network, setKeys), /doesn't check/);
});

test('signing refuses another network, a release over the daily limit or cap, and a wallet that is not a signer', () => {
  assert.throws(() => signProposal({ ...proposal, network: 'sphragis-testnet-1' }, WALLETS[0], network, setKeys), /is for sphragis-testnet-1/);
  assert.throws(() => propose('release', { ...fields, amount: 100n * COIN }, network), /daily limit/); // 100 coins plus the fee
  const capped = reserveNetwork({ signers: setKeys, cap: 60n * COIN });
  assert.throws(() => propose('release', { ...fields, amount: 60n * COIN }, capped), /cap/);
  const over = propose('release', { ...fields, amount: 200n * COIN }, reserveNetwork({ signers: setKeys, daily: 1000n * COIN })); // made where it fits
  assert.throws(() => signProposal(over, WALLETS[0], network, setKeys), /daily limit/);
  assert.throws(() => signProposal(proposal, stranger, network, setKeys), /isn't one of the 5 signers/);
});

test('sign shows amount, address, deposit and network, asks, and writes only the signature', async t => {
  const folder = temp(t);
  const file = join(folder, 'proposal.json');
  const { out: made } = await tool(['release', '--network', 'reserve', '--deposit', `${deposit.hash}:${deposit.index}`, '--to', alice, '--amount', '50', '--set', '0', '--out', file]);
  assert.match(made, /No signature/);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), proposal);

  const wallet = await walletFile(folder, 2);
  const no = join(folder, 'no.json');
  const lines = [], asked = [];
  await assert.rejects(run(['sign', file, '--network', 'reserve', '--wallet', wallet, '--out', no], { networks, password: async () => PASSWORD, confirm: async question => (asked.push(question), false), log: line => lines.push(line) }), /^Error: Not signed\.$/);
  const out = lines.join('\n');
  for (const shown of ['50 coins', alice, `${deposit.hash}:${deposit.index}`, 'sphragis-reserve-test']) assert.ok(out.includes(shown), shown);
  assert.match(asked[0], /Sign this\? \[y\/N\]/);
  assert.equal(existsSync(no), false, 'nothing is written without a yes');
  // with no terminal to ask in (here stdin isn't one), it doesn't sign, and fails
  assert.equal(process.stdin.isTTY, undefined);
  await assert.rejects(run(['sign', file, '--network', 'reserve', '--wallet', wallet, '--out', no], { networks, password: async () => PASSWORD, log: () => {} }), /Not signed/);
  assert.equal(existsSync(no), false);

  const yes = join(folder, 'yes.json');
  await tool(['sign', file, '--network', 'reserve', '--wallet', wallet, '--out', yes]);
  const signature = JSON.parse(readFileSync(yes, 'utf8'));
  assert.deepEqual(Object.keys(signature), ['number', 'lattice', 'hash']);
  assert.equal(signature.number, 1);

  await assert.rejects(tool(['sign', file, '--network', 'reserve', '--wallet', await walletFile(folder, 9), '--out', join(folder, 'x.json')]), /isn't one of the 5 signers/);
});

test('a signer change goes through the tool too', async t => {
  const folder = temp(t);
  const next = join(folder, 'next.txt');
  const nextKeys = [11, 12, 13, 14, 15].map(n => pub(keysFor(entropyOf(n), 0)));
  writeFileSync(next, nextKeys.map(signerKeyHex).join('\n') + '\n');
  const file = join(folder, 'change.json');
  await tool(['change', '--network', 'reserve', '--set', '1', '--next', next, '--out', file]);
  const change = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual([change.kind, change.set, change.fields.signers.length], ['signerChange', 1, 5]);
  writeFileSync(next, nextKeys.slice(0, 4).map(signerKeyHex).join('\n'));
  await assert.rejects(tool(['change', '--network', 'reserve', '--set', '1', '--next', next, '--out', join(folder, 'bad.json')]), /5 signer keys/);
});

test('combine --send prints the payment; a refusal, a redirect, or an answer without its id fails', async t => {
  const folder = temp(t);
  const file = join(folder, 'proposal.json');
  writeFileSync(file, JSON.stringify(proposal));
  const files = signatures.map((signature, i) => { const path = join(folder, `s${i}.json`); writeFileSync(path, JSON.stringify(signature)); return path; });
  const { id } = decodePayment(combine(proposal, signatures, network, setKeys), network);
  // the stub's answers, in turn: accepted, refused, a redirect, and 200 with no id
  const answers = [[200, { id }], [400, { error: 'A release names a deposit that was released before.' }], [302, {}, { location: '/elsewhere' }], [200, {}]];
  const sent = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', chunk => (body += chunk)).on('end', () => {
      sent.push([request.method, request.url, JSON.parse(body || '{}')]);
      const [code, answer, headers] = answers[Math.min(sent.length - 1, answers.length - 1)];
      response.writeHead(code, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(answer));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const api = `http://127.0.0.1:${server.address().port}/api`;

  const { out } = await tool(['combine', file, ...files, '--network', 'reserve', '--send', api]);
  assert.match(out, new RegExp(`Sent\\. Its id: ${id}`));
  assert.deepEqual(sent[0].slice(0, 2), ['POST', '/api/payments']);
  assert.ok(out.includes(sent[0][2].payment), 'it prints the payment it sent');
  await assert.rejects(tool(['combine', file, ...files, '--network', 'reserve', '--send', api]), /released before/);
  await assert.rejects(tool(['combine', file, ...files, '--network', 'reserve', '--send', api]), /couldn't be sent/); // 302
  assert.equal(sent.length, 3, 'the redirect is not followed');
  await assert.rejects(tool(['combine', file, ...files, '--network', 'reserve', '--send', api]), /The node's answer wasn't a payment id\./); // 200 {}
});

test('a set in the fields that differs from the set signed is refused', () => {
  const sneaky = { ...proposal, fields: { ...proposal.fields, set: 7 }, body: toHex(releaseBody({ ...fields, set: 7 })) };
  assert.throws(() => signProposal(sneaky, WALLETS[0], network, setKeys), /fields a release doesn't: set/);
  assert.throws(() => combine(sneaky, signatures, network, setKeys), /fields a release doesn't: set/);
});

test('set 1 signs and combines with its keys from --keys; set 0 says --keys is not used', async t => {
  const folder = temp(t);
  const next = [11, 12, 13, 14, 15].map(n => keysFor(entropyOf(n), 0));
  const keysFile = join(folder, 'set1.txt');
  writeFileSync(keysFile, next.map(keys => signerKeyHex(pub(keys))).join('\n') + '\n');
  const file = join(folder, 'set1.json');
  const one = propose('release', { ...fields, set: 1 }, network);
  writeFileSync(file, JSON.stringify(one));
  const withKeys = ['--network', 'reserve', '--keys', keysFile];
  await assert.rejects(tool(['sign', file, '--network', 'reserve', '--wallet', await walletFile(folder, 11), '--out', join(folder, 'x.json')]), /--keys/);
  const mine = join(folder, 'a.json');
  await tool(['sign', file, ...withKeys, '--wallet', await walletFile(folder, 11), '--out', mine]);
  const files = [mine];
  for (const i of [1, 2]) {
    files.push(join(folder, `s${i}.json`));
    writeFileSync(files.at(-1), JSON.stringify(signProposal(one, next[i], network, next.map(pub))));
  }
  const { out } = await tool(['combine', file, ...files, ...withKeys]);
  const payment = decodePayment(fromHex(out.trim()), network);
  assert.deepEqual([payment.set, payment.which], [1, [0, 1, 2]]);
  assert.equal(checkSigners(payment, network, next.map(pub)), true);
  const zero = join(folder, 'zero.json');
  writeFileSync(zero, JSON.stringify(proposal));
  const sigs = signatures.map((signature, i) => { const path = join(folder, `z${i}.json`); writeFileSync(path, JSON.stringify(signature)); return path; });
  assert.match((await tool(['combine', zero, ...sigs, ...withKeys])).out, /Set 0 signs this.*--keys is not used/);
});

test('run as a program, a problem prints a line and exits 1', async () => {
  const program = join(import.meta.dirname, '../signer.js');
  await assert.rejects(promisify(execFile)(process.execPath, [program, 'release', '--network', 'mainnet', '--out', 'never.json']), error => {
    assert.equal(error.code, 1);
    assert.equal(error.stderr, 'release needs --set. Run node signer.js help for examples.\n');
    return true;
  });
  const { stdout } = await promisify(execFile)(process.execPath, [program, 'help']);
  assert.match(stdout, /signer key/);
});

test('--node takes a bare host:port, wraps a failed fetch like --send, and tells another genesis apart', async t => {
  const folder = temp(t);
  const file = join(folder, 'set1.json');
  writeFileSync(file, JSON.stringify(propose('release', { ...fields, set: 1 }, network)));
  const args = ['sign', file, '--network', 'reserve', '--wallet', await walletFile(folder, 11), '--out', join(folder, 'x.json'), '--node', '127.0.0.1:4410'];
  const asked = [];
  const answering = status => async url => (asked.push(url), { ok: true, status: 200, json: async () => status });
  await assert.rejects(tool(args, { fetch: answering({ network: network.name, genesis: 'ff'.repeat(32) }) }), /another genesis/);
  assert.equal(asked[0], 'http://127.0.0.1:4410/api/status');
  await assert.rejects(tool(args, { fetch: answering({ network: 'sphragis-elsewhere', genesis: network.genesis }) }), /is on sphragis-elsewhere, not sphragis-reserve-test/);
  const failing = async () => { throw new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 127.0.0.1:4410') }); };
  await assert.rejects(tool(args, { fetch: failing }), /couldn't reach the node at 127\.0\.0\.1:4410: connect ECONNREFUSED/);
  const notJson = async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token <'); } });
  await assert.rejects(tool(args, { fetch: notJson }), /didn't answer its status in JSON/);
  // a bare host:port or plain http only for this computer; any other host needs https
  const at = node => args.map(word => (word === '127.0.0.1:4410' ? node : word));
  const okFetch = answering({ network: network.name, genesis: 'ff'.repeat(32) });
  for (const node of ['localhost:4410', '[::1]:4410', 'http://127.0.0.1:4410/api', 'https://node.example.org/api']) {
    asked.length = 0;
    await assert.rejects(tool(at(node), { fetch: okFetch }), /another genesis/, node);
  }
  assert.equal(asked[0], 'https://node.example.org/api/status');
  for (const node of ['node.example.org:4410', 'http://node.example.org/api']) {
    await assert.rejects(tool(at(node), { fetch: okFetch }), /use https:\/\/node\.example\.org(:4410)?\/api\. Plain http and a bare host:port are only for a node on this computer/, node);
  }
});
