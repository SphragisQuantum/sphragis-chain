// The reserve signers' tool, for offline computers. A signer's keys are an ordinary wallet's (sphragis wallet new):
// the 24 words are the backup, and the private keys never leave the wallet file. Run node signer.js help.
//   key <wallet file>                     the signer key line for the network definition, and a check to read aloud
//   release / change ... --out <file>     a proposal: what the signers are asked to sign, with no signature
//   sign <proposal> --wallet <file>       shows what it is, asks, and writes this signer's signature to its own file
//   combine <proposal> <signatures...>    3 signatures into the payment, printed, and with --send given to a node
// A proposal is JSON { kind, network, set, fields, body }, body the hex of the signed bytes. It is checked before each
// signature and again when combined: its network, its body against its fields, and the reserve's daily limit and cap.
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { encodeAddress } from './address.js';
import { fromHex, toHex, toNumber } from './bytes.js';
import { assemble, checkSigners, decodePayment, FORMS, releaseBody, sameKeys, signAsSigner, signerChangeBody } from './payment.js';
import { wipeKeys } from './phrase.js';
import { COIN, minFee, NETWORKS, networkProblem, parseSignerKey, signerKeyHex } from './rules.js';
import { askPassword, openWallet } from './wallet-file.js';

const RUN = process.env.SPHRAGIS_LAUNCHER ? 'sphragis signer' : 'node signer.js';
const HELP = `The reserve signers' tool. Use it on an offline computer; only combine --send needs a network.

  ${RUN} key <wallet file>
      your signer key line (both public keys) and its check, for the network definition
  ${RUN} release --network <name> --deposit <tx hash>:<log index> --to <address> --amount <coins> --set <n> --out <file>
      [--fee <coins>] [--expires <height>]   a release proposal; makes no signature
  ${RUN} change --network <name> --set <n> --next <file with 5 signer key lines> --out <file>
      [--expires <height>]   a signer change proposal; makes no signature
  ${RUN} sign <proposal> --network <name> --wallet <file> --out <file>
      shows what it is, asks, and writes your signature
  ${RUN} combine <proposal> <3 signature files> --network <name> [--send <node api address>]
      checks the 3 signatures and prints the payment; --send gives it to a node

  A set after 0 signs with keys from --keys <file with 5 signer key lines>, or --node <api
  address>: https://<host>/api, or host:port for a node on this computer.
  <name> is mainnet, rehearsal or another network.`;

const SIGNERS = 5, NEEDED = 3, KEY_CHARS = 3968, LATTICE_CHARS = 3904;
export const coins = units => {
  const value = BigInt(units), part = String(value % COIN).padStart(8, '0').replace(/0+$/, '');
  return `${(value / COIN).toLocaleString('en-GB')}${part ? `.${part}` : ''} coins`;
};
function toUnits(amount, what) {
  const match = /^(\d{1,11})(?:\.(\d{1,8}))?$/.exec(amount ?? '');
  if (!match) throw new Error(`Write ${what} in coins, like 5 or 0.25, with at most 8 digits after the point.`);
  return BigInt(match[1]) * COIN + BigInt((match[2] ?? '').padEnd(8, '0'));
}
const whole = (value, what) => {
  if (!/^\d{1,10}$/.test(value ?? '')) throw new Error(`${what} must be a whole number, like 0.`);
  return Number(value);
};
// What people read aloud to compare a key: its SHA-256 in groups of 8.
const check = line => createHash('sha256').update(line).digest('hex').match(/.{8}/g).join(' ');
const publicOf = keys => ({ lattice: keys.lattice.publicKey, hash: keys.hash.publicKey });
// The set whose keys sign: a release is signed by its own set, a change to set n by set n - 1.
const signingSet = ({ kind, set }) => (kind === 'signerChange' ? set - 1 : set);

// The fields each kind has; any other key in `fields` is refused, so nothing in them can stand in for `set`.
const FIELDS = { release: ['deposit', 'to', 'amount', 'fee', 'expires'], signerChange: ['signers', 'expires'] };
// The signed bytes, made again from the named fields only.
function encode({ kind, set, fields: { deposit, to, amount, fee, signers, expires } }) {
  if (kind === 'release') return releaseBody({ set, deposit: { hash: deposit.hash, index: deposit.index }, to, amount: BigInt(amount), fee: BigInt(fee), expires });
  if (kind === 'signerChange') return signerChangeBody({ set, signers: signers.map(parseSignerKey), expires });
  throw new Error('This proposal is neither a release nor a signer change.');
}
// The parts of a release or signer change body, read from its bytes.
function readBody(bytes) {
  const part = {};
  let at = 0;
  for (const [name, size] of Object.entries(FORMS[bytes[0]].fields)) part[name] = bytes.subarray(at, (at += size));
  return part;
}

// The body of `proposal` if it can be accepted on `network`; otherwise throws, saying why.
export function checkProposal(proposal, network) {
  const { kind, set, fields, body } = proposal ?? {};
  if (proposal?.network !== network.name) throw new Error(`This proposal is for ${proposal?.network}, not ${network.name}. Nothing was signed.`);
  const rules = network.reserve;
  if (!rules) throw new Error(`${network.name} has no reserve, so it takes no releases or signer changes.`);
  if (!Object.hasOwn(FIELDS, kind)) throw new Error('This proposal is neither a release nor a signer change.');
  const unknown = Object.keys(fields ?? {}).filter(name => !FIELDS[kind].includes(name));
  if (unknown.length) throw new Error(`This proposal has fields a ${kind === 'release' ? 'release' : 'signer change'} doesn't: ${unknown.join(', ')}. Don't sign it.`);
  if (!Number.isSafeInteger(set) || set < (kind === 'signerChange' ? 1 : 0)) throw new Error(`The set must be a whole number${kind === 'signerChange' ? ' from 1' : ''}.`);
  if (!Number.isSafeInteger(fields?.expires) || fields.expires < 0 || fields.expires > 0xffffffff) throw new Error('Expires must be a block height, or 0 for never.');
  if (kind === 'signerChange') {
    const keys = fields.signers;
    if (!Array.isArray(keys) || keys.length !== SIGNERS || !keys.every(key => typeof key === 'string' && key.length === KEY_CHARS)) throw new Error(`A signer change needs ${SIGNERS} signer keys, one a line, as ${RUN} key prints them.`);
    // either half shared would let one secret count for two signers
    const repeats = (from, to) => new Set(keys.map(key => key.slice(from, to))).size !== SIGNERS;
    if (repeats(0, LATTICE_CHARS) || repeats(LATTICE_CHARS)) throw new Error(`The ${SIGNERS} new signer keys must be ${SIGNERS} different wallets, sharing no key.`);
  }
  let bytes;
  try {
    bytes = encode(proposal);
  } catch (error) {
    throw new Error(`This proposal's fields are damaged: ${error.message}`);
  }
  if (toHex(bytes) !== body) throw new Error("This proposal's body doesn't match its fields: one was changed. Don't sign it.");
  if (kind === 'release') {
    const amount = BigInt(fields.amount), fee = BigInt(fields.fee), created = amount + fee; // the fee is created too
    if (amount <= 0n) throw new Error('The amount must be more than zero.');
    if (fee < minFee(FORMS[5].size)) throw new Error(`The fee must be at least ${coins(minFee(FORMS[5].size))}, the lowest for a release.`);
    if (created > rules.daily) throw new Error(`${coins(created)} with the fee is over the daily limit of ${coins(rules.daily)}.`);
    if (created > rules.cap) throw new Error(`${coins(created)} with the fee is over the reserve's cap of ${coins(rules.cap)}.`);
  }
  return bytes;
}

// A proposal of `kind` ('release' or 'signerChange'). Release fields: set, deposit { hash, index }, to, amount and fee
// in units, expires. Change fields: set, signers (5 signer key lines), expires.
export function propose(kind, { set, expires = 0, ...rest }, network) {
  const fields = kind === 'release'
    ? { deposit: { hash: rest.deposit.hash, index: rest.deposit.index }, to: rest.to, amount: String(rest.amount), fee: String(rest.fee), expires }
    : { signers: rest.signers, expires };
  let body;
  try {
    body = toHex(encode({ kind, set, fields }));
  } catch (error) {
    throw new Error(`This can't be proposed: ${error.message}`);
  }
  const proposal = { kind, network: network.name, set, fields, body };
  checkProposal(proposal, network);
  return proposal;
}

// What is being signed, in plain words: read from the signed bytes themselves, never from the proposal's fields.
export function describe(body, network) {
  const part = readBody(body);
  const set = Number(toNumber(part.set)), expires = Number(toNumber(part.expires));
  const until = `  Expires:   ${expires ? `after block ${expires}` : 'never'}`;
  const on = `  Network:   ${network.title} (${network.name})`;
  if (body[0] === 5) {
    return [`A RELEASE FROM THE RESERVE, signed by set ${set}`, `  Amount:    ${coins(toNumber(part.amount))}`, `  To:        ${encodeAddress(part.to)}`,
      `  Deposit:   ${toHex(part.deposit.subarray(0, 32))}:${toNumber(part.deposit.subarray(32))}`, `  Fee:       ${coins(toNumber(part.fee))}`, until, on];
  }
  const size = KEY_CHARS / 2;
  const keys = Array.from({ length: SIGNERS }, (_, i) => toHex(part.newSigners.subarray(i * size, (i + 1) * size)));
  return [`A SIGNER CHANGE: set ${set} takes over, signed by set ${set - 1}`, ...keys.map((key, i) => `  Signer ${i + 1}:  ${check(key)}`), until, on];
}

// This wallet's signature of `proposal`, if it is one of `setKeys`, the 5 keys of the set that signs it.
export function signProposal(proposal, keys, network, setKeys) {
  const body = checkProposal(proposal, network);
  const number = setKeys.findIndex(key => sameKeys(key, publicOf(keys)));
  if (number < 0) throw new Error(`This wallet isn't one of the 5 signers of set ${signingSet(proposal)}. Nothing was signed.`);
  const { lattice, hash } = signAsSigner(keys, body, network);
  return { number, lattice: toHex(lattice), hash: toHex(hash) };
}

// The payment from `proposal` and exactly 3 signatures by different signers, each checked against `setKeys`.
export function combine(proposal, signatures, network, setKeys) {
  const body = checkProposal(proposal, network);
  if (signatures.length !== NEEDED) throw new Error(`This needs exactly ${NEEDED} signatures, from ${NEEDED} different signers; there are ${signatures.length}.`);
  const numbers = signatures.map(signature => signature?.number);
  if (!numbers.every(n => Number.isInteger(n) && n >= 0 && n < SIGNERS)) throw new Error(`A signature file must have a signer number from 0 to ${SIGNERS - 1}.`);
  const twice = numbers.find((n, i) => numbers.indexOf(n) !== i);
  if (twice !== undefined) throw new Error(`Signer ${twice + 1} signed twice; it needs ${NEEDED} different signers.`);
  let payment;
  try {
    payment = decodePayment(assemble(body, Object.fromEntries(signatures.map(({ number, lattice, hash }) => [number, { lattice: fromHex(lattice), hash: fromHex(hash) }]))), network);
  } catch (error) {
    throw new Error(`These signatures don't make a payment: ${error.message}`);
  }
  const bad = payment.which.filter((i, n) => !checkSigners({ ...payment, which: [i], signatures: [payment.signatures[n]] }, network, setKeys));
  if (bad.length) throw new Error(`The signature of signer ${bad.map(i => i + 1).join(' and ')} doesn't check against set ${signingSet(proposal)}'s key. Was the proposal changed after signing, or the wrong file given?`);
  return payment.bytes;
}

// --- The command line ---------------------------------------------------------------------------------------------
const readJson = (file, what) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error(`${file} isn't a ${what} file.`);
  }
};
const keyLines = file => readFileSync(file, 'utf8').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
const writeNew = (file, data) => {
  try {
    writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
  } catch (error) {
    throw error.code === 'EEXIST' ? new Error(`${file} already exists. Choose another --out file.`) : error;
  }
};
// A node's API: https://<host>/api, or for a node on this computer also http:// or a bare host:port like 127.0.0.1:4410.
const LOOPBACK = ['127.0.0.1', 'localhost', '[::1]'];
export function apiBase(address) {
  const full = /^[a-z]+:\/\//i.test(address) ? address : `http://${address}`;
  let url;
  try { url = new URL(full); } catch { throw new Error(`${address} isn't a node's API address. Give https://<host>/api, or host:port for a node on this computer.`); }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.includes(url.hostname))) {
    throw new Error(`${address}: use https://${url.host}/api. Plain http and a bare host:port are only for a node on this computer (127.0.0.1, localhost, ::1).`);
  }
  return full.replace(/\/+$/, '').replace(/(?<!\/api)$/, '/api');
}
// Only a terminal can answer: anything else (a pipe, an empty or closed input) is a no.
async function ask(question) {
  if (!process.stdin.isTTY) {
    process.stderr.write(`${question}\nThere is no terminal to answer in, so this can't ask.\n`);
    return false;
  }
  const reader = createInterface({ input: process.stdin, output: process.stderr });
  const answered = (await reader.question(question)).trim();
  reader.close();
  return /^(y|yes)$/i.test(answered);
}

// The 5 keys of the set that signs `proposal`: set 0 from the network definition, later ones from --keys or --node.
async function setKeysFor(proposal, network, values, fetch, log) {
  const set = signingSet(proposal);
  if (set === 0) {
    if (values.keys || values.node) log(`Set 0 signs this, so its keys come from the network definition; --${values.keys ? 'keys' : 'node'} is not used.`);
    return network.reserve.signers;
  }
  if (values.keys) {
    const lines = keyLines(values.keys);
    if (lines.length !== SIGNERS) throw new Error(`${values.keys} must have the ${SIGNERS} signer keys of set ${set}, one a line.`);
    return lines.map(parseSignerKey);
  }
  if (values.node) {
    const ask = async path => {
      const url = `${apiBase(values.node)}/${path}`;
      let response;
      try {
        response = await fetch(url, { redirect: 'error' });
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
    if (status.network !== network.name) throw new Error(`The node at ${values.node} is on ${status.network}, not ${network.name}.`);
    if (status.genesis !== network.genesis) throw new Error(`The node at ${values.node} is on ${status.network} from another genesis, not this network's.`);
    const reserve = await ask('reserve');
    if (reserve.set !== set) throw new Error(`The node's set in force is ${reserve.set}, not ${set}, which signs this.`);
    return reserve.signers.map(({ lattice, hash }) => ({ lattice: fromHex(lattice, 1952), hash: fromHex(hash, 32) }));
  }
  throw new Error(`Set ${set} signs this, and only set 0's keys are in the network definition. Give set ${set}'s with --keys <file with ${SIGNERS} signer key lines>, or --node <https api address, or host:port on this computer>.`);
}

// Runs one command. `io` stands in for the terminal and the network in tests.
export async function run(args, { networks = NETWORKS, password = askPassword, confirm = ask, log = console.log, fetch = globalThis.fetch } = {}) {
  const named = ['network', 'deposit', 'to', 'amount', 'fee', 'expires', 'set', 'next', 'out', 'wallet', 'keys', 'node', 'send'];
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: { ...Object.fromEntries(named.map(name => [name, { type: 'string' }])), help: { type: 'boolean', short: 'h' } } });
  } catch (error) {
    const option = /[Oo]ption '([^' ,]+)/.exec(error.message)?.[1];
    throw new Error(`${/Unknown/.test(error.message) ? `${RUN} doesn't know the option ${option}` : `The option ${option} needs a value after it`}. Run ${RUN} help to see the options.`);
  }
  const { values, positionals: [command, ...files] } = parsed;
  const need = name => {
    if (values[name] === undefined) throw new Error(`${command} needs --${name}. Run ${RUN} help for examples.`);
    return values[name];
  };
  const networkFor = () => {
    const network = Object.hasOwn(networks, need('network')) && networks[values.network];
    if (!network) throw new Error(networkProblem(values.network));
    return network;
  };
  const opened = async file => openWallet(file, 0, await password('Wallet password: '));

  if (values.help || !command || command === 'help') return log(HELP);
  if (command === 'key') {
    const file = files[0] ?? need('wallet');
    const keys = await opened(file);
    let line;
    try {
      line = signerKeyHex(publicOf(keys));
    } finally {
      wipeKeys(keys);
    }
    return log(`${line}\n\nCheck (SHA-256 of the line above), to read aloud: ${check(line)}`);
  }
  if (command === 'release' || command === 'change') {
    const network = networkFor();
    const out = need('out');
    const set = whole(need('set'), '--set'), expires = whole(values.expires ?? '0', '--expires');
    let proposal;
    if (command === 'release') {
      const deposit = /^([0-9a-f]{64}):(\d{1,10})$/.exec(need('deposit'));
      if (!deposit) throw new Error('--deposit is the vault deposit as <transaction hash>:<log index>: 64 lower-case hex characters, a colon and a number.');
      const fee = values.fee === undefined ? minFee(FORMS[5].size) : toUnits(values.fee, 'the fee');
      proposal = propose('release', { set, deposit: { hash: deposit[1], index: Number(deposit[2]) }, to: need('to'), amount: toUnits(need('amount'), 'the amount'), fee, expires }, network);
    } else {
      const signers = keyLines(need('next'));
      if (signers.length !== SIGNERS) throw new Error(`${values.next} must have the ${SIGNERS} signer keys of set ${set}, one a line; it has ${signers.length}.`);
      proposal = propose('signerChange', { set, signers, expires }, network);
    }
    writeNew(out, proposal);
    return log([...describe(fromHex(proposal.body), network), '', `Written to ${out}. No signature was made: each signer signs it with ${RUN} sign.`].join('\n'));
  }
  if (command === 'sign') {
    const network = networkFor();
    if (!files[0]) throw new Error(`sign needs the proposal file. Run ${RUN} help for examples.`);
    const proposal = readJson(files[0], 'proposal');
    const wallet = need('wallet'), out = need('out');
    const body = checkProposal(proposal, network);
    const setKeys = await setKeysFor(proposal, network, values, fetch, log);
    log(describe(body, network).join('\n'));
    if (!await confirm('\nSign this? [y/N] ')) throw new Error('Not signed.'); // exits 1, so a script can't take it for a signature
    const keys = await opened(wallet);
    try {
      writeNew(out, signProposal(proposal, keys, network, setKeys));
    } finally {
      wipeKeys(keys);
    }
    return log(`Signed. Your signature is in ${out}; it holds no secret. Carry it to whoever combines the 3.`);
  }
  if (command === 'combine') {
    const network = networkFor();
    const [file, ...signed] = files;
    if (!file) throw new Error(`combine needs the proposal file, then the 3 signature files. Run ${RUN} help for examples.`);
    const proposal = readJson(file, 'proposal');
    const bytes = combine(proposal, signed.map(path => readJson(path, 'signature')), network, await setKeysFor(proposal, network, values, fetch, log));
    log(toHex(bytes));
    if (!values.send) return;
    const to = `${apiBase(values.send)}/payments`; // a wrong address is said as it is, not as a failed send
    let response, answer;
    try {
      // a redirect is a failure: the payment must reach the node named, or be reported as not sent
      response = await fetch(to, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ payment: toHex(bytes) }) });
    } catch (error) {
      throw new Error(`It couldn't be sent to ${values.send}: ${error.cause?.message ?? error.message}`);
    }
    try {
      answer = await response.json();
    } catch {
      answer = undefined; // not JSON: below, either a refusal or no payment id
    }
    if (!response.ok) throw new Error(`The node refused it: ${answer?.error ?? `it answered ${response.status}`}`);
    const { id } = decodePayment(bytes, network);
    if (answer?.id !== id) throw new Error("The node's answer wasn't a payment id.");
    return log(`Sent. Its id: ${id}`);
  }
  throw new Error(`${RUN} doesn't know "${command}". Run ${RUN} help to see the commands.`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  run(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
