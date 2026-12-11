// The bridge watcher, for a signer's online computer: reads the vault's final deposits on Robinhood Chain and writes,
// for each one the node hasn't seen, the release proposal the signers then sign offline with sphragis signer.
// It never signs and never sends. Run node bridge.js help.
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { keccak_256 } from '../vendor/hashes/sha3.js';
import { toHex } from './bytes.js';
import { FORMS } from './payment.js';
import { COIN, minFee, NETWORKS, networkProblem } from './rules.js';
import { apiBase, coins, propose } from './signer.js';

const RUN = process.env.SPHRAGIS_LAUNCHER ? 'sphragis bridge' : 'node bridge.js';
const HELP = `The bridge watcher. Use it on an online computer; it never signs and never sends.

  ${RUN} scan --network <name> --rpc <url> --vault <0x address> --node <node api address> --out <folder> --set <n>
      [--from-block <n>]   reads the vault's Deposit events up to Robinhood Chain's finalized block and writes
      <folder>/release-<tx hash>-<log index>.json for each deposit the node has neither released nor queued.
      --from-block is needed on the first run; after it, <folder>/scan-state.json says where to go on.
      --set is the signer set in force, the "set" in the node's /api/reserve; the scan refuses any other.

  --rpc is Robinhood Chain's JSON-RPC (https, or http on this computer). --node is the network's API:
  https://<host>/api, or host:port for a node on this computer. Carry the proposals to the signers' offline
  computers and sign them with sphragis signer sign.`;

export const CHUNK = 5000; // blocks per eth_getLogs
const hash = text => keccak_256(new TextEncoder().encode(text));
const TOPIC = `0x${toHex(hash('Deposit(address,bytes32,uint256)'))}`;
const call = name => `0x${toHex(hash(name).subarray(0, 4))}`;
const quantity = n => `0x${n.toString(16)}`;
const FEE = minFee(FORMS[5].size); // the lowest release fee, signer.js's default

// The units a deposit of `amount` (the token's smallest units) gives: 2 $SPHR for 1 coin, rounded down.
export const unitsFor = (amount, decimals) => (amount * COIN) / (2n * 10n ** BigInt(decimals));

// A JSON-RPC client for `url`.
function rpcClient(url, fetch) {
  let id = 0;
  return async (method, params) => {
    let response, answer;
    try {
      response = await fetch(url, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
      answer = await response.json();
    } catch (error) {
      throw new Error(`Robinhood Chain's RPC at ${url} didn't answer ${method}: ${error.cause?.message ?? error.message}`);
    }
    if (answer?.error || !Object.hasOwn(answer ?? {}, 'result')) throw new Error(`Robinhood Chain's RPC refused ${method}: ${answer?.error?.message ?? `it answered ${response.status}`}`);
    return answer.result;
  };
}
function rpcUrl(address) {
  let url;
  try { url = new URL(address); } catch { throw new Error(`${address} isn't an RPC address. Give https://..., or http:// for one on this computer.`); }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) {
    throw new Error(`${address}: use https. Plain http is only for an RPC on this computer (127.0.0.1, localhost, ::1).`);
  }
  return address;
}
const word = value => typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value);
const block = value => {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{1,16}$/.test(value)) throw new Error(`Robinhood Chain's RPC gave ${value} where a number belongs.`);
  return Number(value);
};

// Runs one command. `io` stands in for the terminal and the network in tests.
export async function run(args, { networks = NETWORKS, log = console.log, fetch = globalThis.fetch } = {}) {
  const named = ['network', 'rpc', 'vault', 'node', 'out', 'set', 'from-block'];
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: { ...Object.fromEntries(named.map(name => [name, { type: 'string' }])), help: { type: 'boolean', short: 'h' } } });
  } catch (error) {
    const option = /[Oo]ption '([^' ,]+)/.exec(error.message)?.[1];
    throw new Error(`${/Unknown/.test(error.message) ? `${RUN} doesn't know the option ${option}` : `The option ${option} needs a value after it`}. Run ${RUN} help to see the options.`);
  }
  const { values, positionals: [command] } = parsed;
  if (values.help || !command || command === 'help') return log(HELP);
  if (command !== 'scan') throw new Error(`${RUN} doesn't know "${command}". Run ${RUN} help to see the commands.`);
  const need = name => {
    if (values[name] === undefined) throw new Error(`scan needs --${name}. Run ${RUN} help for an example.`);
    return values[name];
  };
  const network = Object.hasOwn(networks, need('network')) && networks[values.network];
  if (!network) throw new Error(networkProblem(values.network));
  if (!network.reserve) throw new Error(`${network.name} has no reserve, so it takes no releases.`);
  if (!/^\d{1,10}$/.test(need('set'))) throw new Error('--set must be a whole number, like 0.');
  const set = Number(values.set);
  if (!/^0x[0-9a-fA-F]{40}$/.test(need('vault'))) throw new Error('--vault is the vault contract\'s address: 0x and 40 hex characters.');
  const vault = values.vault.toLowerCase();
  const rpc = rpcClient(rpcUrl(need('rpc')), fetch);
  const api = apiBase(need('node'));
  const out = need('out');
  const stateFile = join(out, 'scan-state.json');

  // The node: it must be this network's, and it says what became of each deposit.
  const ask = async path => {
    let response;
    try {
      response = await fetch(`${api}/${path}`, { redirect: 'error' });
    } catch (error) {
      throw new Error(`It couldn't reach the node at ${values.node}: ${error.cause?.message ?? error.message}`);
    }
    if (!response.ok) throw new Error(`The node at ${values.node} answered ${response.status} for its ${path}.`);
    try {
      return await response.json();
    } catch {
      throw new Error(`The node at ${values.node} didn't answer its ${path} in JSON. Is it a Sphragis node's API?`);
    }
  };
  const status = await ask('status');
  if (status.network !== network.name || status.genesis !== network.genesis) throw new Error(`The node at ${values.node} is on ${status.network}${status.network === network.name ? ' from another genesis' : ''}, not ${network.name}.`);
  // a proposal for another set can't be signed into a release the chain takes
  const { set: inForce } = await ask('reserve');
  if (inForce !== set) throw new Error(`--set ${set} isn't the signer set in force: the node at ${values.node} says ${inForce} (its reserve's "set"). Nothing was scanned.`);

  // Where the last scan stopped, on which chain and vault.
  let saved;
  try {
    saved = JSON.parse(readFileSync(stateFile, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error(`${stateFile} is damaged: ${error.message}. Nothing was scanned.`);
  }
  if (saved && !(Number.isSafeInteger(saved.next) && saved.next >= 0 && typeof saved.chainId === 'string' && typeof saved.vault === 'string' && (saved.refused === undefined || (Array.isArray(saved.refused) && saved.refused.every(entry => typeof entry?.deposit === 'string'))))) throw new Error(`${stateFile} is damaged. Nothing was scanned.`);
  if (saved && saved.vault !== vault) throw new Error(`${stateFile} is for the vault ${saved.vault}, not ${vault}. Use another --out folder.`);
  if (!saved && values['from-block'] === undefined) throw new Error(`The first scan into ${out} needs --from-block: the vault's deploy block, or any block before its first deposit.`);
  if (saved && values['from-block'] !== undefined) log(`${stateFile} says where to go on (block ${saved.next}); --from-block is not used.`);
  if (!saved && !/^\d{1,16}$/.test(values['from-block'])) throw new Error('--from-block must be a block number, like 0.');

  // The chain, the vault and its token.
  const chainId = await rpc('eth_chainId', []);
  if (saved && saved.chainId !== chainId) throw new Error(`The RPC is on chain ${block(chainId)}, but ${stateFile} was made on chain ${block(saved.chainId)}. Is it the wrong RPC?`);
  if (!/^0x[0-9a-fA-F]+$/.test(await rpc('eth_getCode', [vault, 'finalized']))) {
    throw new Error(`There is no contract at ${vault} on chain ${block(chainId)}. Is it the wrong vault address, or the wrong RPC?`);
  }
  const tokenWord = await rpc('eth_call', [{ to: vault, data: call('token()') }, 'finalized']);
  if (!word(tokenWord) || !/^0x0{24}/.test(tokenWord)) throw new Error(`${vault} didn't answer token() like the Sphragis vault. Is it the vault's address?`);
  const token = `0x${tokenWord.slice(26).toLowerCase()}`;
  const decimalsWord = await rpc('eth_call', [{ to: token, data: call('decimals()') }, 'finalized']);
  if (!word(decimalsWord) || BigInt(decimalsWord) > 36n) throw new Error(`The vault's token ${token} didn't answer decimals() with a number up to 36.`);
  const decimals = Number(BigInt(decimalsWord));
  const finalized = block((await rpc('eth_getBlockByNumber', ['finalized', false]))?.number);
  let from = saved ? saved.next : Number(values['from-block']);
  log(`Chain ${block(chainId)}, vault ${vault}, token ${token} with ${decimals} decimals. Finalized block ${finalized}; scanning from ${from}.`);

  mkdirSync(out, { recursive: true });
  // Deposits that couldn't be proposed: kept in scan-state.json, and the scan fails, until someone removes them by hand.
  const refused = saved?.refused ?? [];
  while (from <= finalized) {
    const to = Math.min(from + CHUNK - 1, finalized);
    const logs = await rpc('eth_getLogs', [{ address: vault, topics: [TOPIC], fromBlock: quantity(from), toBlock: quantity(to) }]);
    if (!Array.isArray(logs)) throw new Error("Robinhood Chain's RPC didn't answer eth_getLogs with a list.");
    // Each log is checked to be the vault's own Deposit, inside the blocks asked for, before anything is written.
    const deposits = logs.map(entry => {
      const at = block(entry?.blockNumber);
      if (entry.removed || entry.address?.toLowerCase() !== vault || entry.topics?.[0] !== TOPIC || entry.topics.length !== 3 || !word(entry.topics[2]) || !word(entry.data) || !word(entry.transactionHash) || at < from || at > to) {
        throw new Error(`Robinhood Chain's RPC gave a log that isn't one of the vault's deposits in blocks ${from} to ${to}. Nothing was written for these blocks.`);
      }
      return { at, hash: entry.transactionHash.slice(2).toLowerCase(), index: block(entry.logIndex), to: entry.topics[2].toLowerCase(), amount: BigInt(entry.data) };
    }).sort((a, b) => a.at - b.at || a.index - b.index);
    for (const { hash, index, to: address, amount } of deposits) {
      const key = `${hash}:${index}`, file = join(out, `release-${hash}-${index}.json`);
      const { state } = await ask(`deposits/${key}`);
      if (state === 'released') { log(`${key}  released`); continue; }
      if (state === 'waiting') { log(`${key}  waiting: the release is in the node's queue`); continue; }
      if (state !== 'none') throw new Error(`The node answered "${state}" for the deposit ${key}.`);
      const units = unitsFor(amount, decimals);
      let proposal;
      try {
        if (units <= FEE) throw new Error(`${coins(units)} isn't more than the fee of ${coins(FEE)}`);
        proposal = propose('release', { set, deposit: { hash, index }, to: address, amount: units - FEE, fee: FEE, expires: 0 }, network);
      } catch (error) {
        if (!refused.some(entry => entry.deposit === key)) refused.push({ deposit: key, reason: error.message.replace(/\.$/, ''), amount: String(amount), to: address });
        continue;
      }
      try {
        writeFileSync(file, JSON.stringify(proposal, null, 2) + '\n', { flag: 'wx' });
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        log(`${key}  already proposed: ${file}`);
        continue;
      }
      log(`${key}  new proposal: ${coins(units - FEE)} to ${address} (fee ${coins(FEE)}), written to ${file}`);
    }
    // the cursor moves only once every proposal of the chunk is written
    writeFileSync(`${stateFile}.new`, JSON.stringify({ chainId, vault, next: to + 1, refused }, null, 2) + '\n');
    renameSync(`${stateFile}.new`, stateFile);
    from = to + 1;
  }
  log(`Scanned to block ${finalized}. No proposal was signed or sent: carry the new ones to the signers' offline computers.`);
  for (const { deposit, reason, amount, to } of refused) {
    log(`${deposit}  NOT PROPOSED: ${reason}. A deposit of ${amount} (the token's smallest units) to ${to}. It stays in ${stateFile}, and each scan fails, until it is removed from there by hand.`);
  }
  if (refused.length) throw new Error(`${refused.length} deposit${refused.length === 1 ? '' : 's'} couldn't be proposed; see NOT PROPOSED above. Propose ${refused.length === 1 ? 'it' : 'them'} by hand, then remove ${refused.length === 1 ? 'it' : 'them'} from "refused" in ${stateFile}.`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  run(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
