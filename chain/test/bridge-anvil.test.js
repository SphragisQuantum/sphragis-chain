// End to end on a real EVM: anvil runs the vault and a mock token, two deposits are made, and bridge scan writes the
// two release proposals. Skipped where Foundry isn't installed (~/.foundry/bin).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { keccak_256 } from '../../vendor/hashes/sha3.js';
import { toHex } from '../bytes.js';
import { FORMS } from '../payment.js';
import { COIN, minFee } from '../rules.js';
import { run } from '../bridge.js';
import { reserveNetwork } from './fixtures/signers.js';

const BIN = join(homedir(), '.foundry', 'bin');
const missing = !existsSync(join(BIN, 'anvil')) || !existsSync(join(BIN, 'forge'));
const BRIDGE = join(import.meta.dirname, '..', '..', '..', 'bridge');
const network = reserveNetwork();
const SPHR = 10n ** 18n;
const selector = name => toHex(keccak_256(new TextEncoder().encode(name)).subarray(0, 4));
const arg = value => BigInt(value).toString(16).padStart(64, '0');
const freePort = () => new Promise(resolve => {
  const probe = createServer().listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});

test('bridge scan against anvil writes a proposal for each of two vault deposits', { skip: (missing && 'Foundry is not installed in ~/.foundry/bin') || (!existsSync(BRIDGE) && 'needs the bridge next to this repository (../bridge)'), timeout: 120_000 }, async t => {
  const folder = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const bridge = BRIDGE;
  execFileSync(join(BIN, 'forge'), ['build', '--root', bridge, '--out', join(folder, 'out'), '--cache-path', join(folder, 'cache'), '--offline'], { stdio: 'ignore' });
  const code = (file, name) => JSON.parse(readFileSync(join(folder, 'out', file, `${name}.json`), 'utf8')).bytecode.object.slice(2);

  const port = await freePort();
  const anvil = spawn(join(BIN, 'anvil'), ['--port', String(port), '--silent'], { stdio: 'ignore' });
  t.after(() => anvil.kill());
  const url = `http://127.0.0.1:${port}`;
  let id = 0;
  const rpc = async (method, params = []) => {
    const answer = await (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) })).json();
    if (answer.error) throw new Error(`${method}: ${answer.error.message}`);
    return answer.result;
  };
  for (let tries = 0; ; tries++) {
    try { await rpc('eth_chainId'); break; } catch (error) { if (tries > 100) throw error; await new Promise(resolve => setTimeout(resolve, 50)); }
  }
  const [from] = await rpc('eth_accounts');
  const send = async (to, data) => {
    const hash = await rpc('eth_sendTransaction', [{ from, ...(to && { to }), data: `0x${data}`, gas: '0x1000000' }]);
    let receipt;
    while (!(receipt = await rpc('eth_getTransactionReceipt', [hash]))) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(receipt.status, '0x1');
    return receipt;
  };
  const token = (await send(null, code('SphragisVault.t.sol', 'MockToken'))).contractAddress;
  const start = Number((await rpc('eth_blockNumber')));
  const vault = (await send(null, code('SphragisVault.sol', 'SphragisVault') + arg(token) + arg(2n * SPHR) + arg(2_000_000n * SPHR) + arg(3_600_000n * SPHR) + arg(1_000_000_000n * SPHR) + arg(2n ** 40n))).contractAddress;
  await send(token, selector('mint(address,uint256)') + arg(from) + arg(100n * SPHR));
  await send(token, selector('approve(address,uint256)') + arg(vault) + arg(100n * SPHR));
  const alice = '0x' + 'a1'.repeat(32), bob = '0x' + 'b2'.repeat(32);
  const deposits = [await send(vault, selector('deposit(uint256,bytes32)') + arg(10n * SPHR) + alice.slice(2)), await send(vault, selector('deposit(uint256,bytes32)') + arg(3n * SPHR) + bob.slice(2))];
  await rpc('anvil_mine', ['0x80']); // anvil's finalized block trails the latest; these make the deposits final

  const node = createServer((request, response) => {
    const path = request.url.replace(/^\/api\//, '');
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(path === 'status' ? { network: network.name, genesis: network.genesis } : path === 'reserve' ? { set: 0 } : { deposit: path.slice(9), state: 'none' }));
  });
  await new Promise(resolve => node.listen(0, '127.0.0.1', resolve));
  t.after(() => node.close());

  const out = join(folder, 'proposals'), lines = [];
  await run(['scan', '--network', 'reserve', '--rpc', url, '--vault', vault, '--node', `127.0.0.1:${node.address().port}`, '--out', out, '--set', '0', '--from-block', String(start)], { networks: { reserve: network }, log: line => lines.push(line) });
  const fee = minFee(FORMS[5].size);
  const names = deposits.map(({ transactionHash, logs }) => `release-${transactionHash.slice(2)}-${Number(logs.at(-1).logIndex)}.json`);
  assert.deepEqual(readdirSync(out).sort(), [...names, 'scan-state.json'].sort());
  for (const [i, [to, units]] of [[alice, 5n * COIN], [bob, 3n * COIN / 2n]].entries()) {
    const { fields } = JSON.parse(readFileSync(join(out, names[i]), 'utf8'));
    assert.deepEqual([fields.to, fields.amount, fields.fee], [to, String(units - fee), String(fee)]);
  }
  assert.equal(lines.filter(line => / new proposal: /.test(line)).length, 2);
});

test('bridge/deploy-vault.sh checks the token, deploys the vault and writes it into a config.js', { skip: (missing && 'Foundry is not installed in ~/.foundry/bin') || (!existsSync(BRIDGE) && 'needs the bridge next to this repository (../bridge)'), timeout: 180_000 }, async t => {
  const folder = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const port = await freePort();
  const anvil = spawn(join(BIN, 'anvil'), ['--port', String(port), '--silent'], { stdio: 'ignore' });
  t.after(() => anvil.kill());
  const url = `http://127.0.0.1:${port}`, key = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'; // anvil's first dev key
  for (let tries = 0; ; tries++) {
    try { execFileSync(join(BIN, 'cast'), ['chain-id', '--rpc-url', url], { stdio: 'ignore' }); break; } catch (error) { if (tries > 100) throw error; await new Promise(resolve => setTimeout(resolve, 50)); }
  }
  const made = execFileSync(join(BIN, 'forge'), ['create', 'test/SphragisVault.t.sol:MockToken', '--rpc-url', url, '--private-key', key, '--broadcast', '--out', join(folder, 'out'), '--cache-path', join(folder, 'cache')], { cwd: BRIDGE, encoding: 'utf8' });
  const token = made.match(/Deployed to: (0x[0-9a-fA-F]{40})/)[1];
  const config = join(folder, 'config.js'), root = join(BRIDGE, '..');
  writeFileSync(config, readFileSync(join(root, 'public', 'config.js'), 'utf8').replace(/^const SPHRAGIS_TOKEN_ADDRESS = "";/m, `const SPHRAGIS_TOKEN_ADDRESS = "${token}";`));
  const script = (args, confirm = 'deploy') => execFileSync('sh', [join(BRIDGE, 'deploy-vault.sh'), ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, CONFIG: config, SIGNER: `--private-key ${key}`, CONFIRM: confirm } });
  assert.match(script(['--check', url]), /transferFrom: returns a bool[\s\S]*Checks passed\. Nothing was sent\./);
  assert.throws(() => script([url, 'https://explorer.example'], 'no'), error => /Stopped\. Nothing was sent\./.test(error.stdout));
  assert.match(script([url, 'https://explorer.example']), /every setting checked on the chain/);
  const written = readFileSync(config, 'utf8');
  assert.match(written, /^const SPHRAGIS_VAULT_ADDRESS = "0x[0-9a-fA-F]{40}";/m);
  assert.match(written, /^const SPHRAGIS_VAULT_FROM_BLOCK = "\d+";/m);
  assert.match(written, new RegExp(`^const SPHRAGIS_ROBINHOOD_RPC = "${url}";`, 'm'));
  assert.throws(() => script([url, 'https://explorer.example']), error => /already names a vault/.test(error.stdout));
});
