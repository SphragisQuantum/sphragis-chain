// The terminal wallet. Your keys are locked with your password in the wallet file and never leave this computer.
// The only secret it ever shows is the 24 backup words, and only when you ask for them. See README.md for examples.
// Every payment is signed here with two post-quantum signatures, ML-DSA-65 and SLH-DSA-SHA2-128s, and only the
// signed payment goes to the node.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { exportBackup, suggestPassword } from './backup.js';
import { decodeAddress } from './address.js';
import { fromHex, toHex } from './bytes.js';
import { addressOf, carried, checkHash, checkLattice, createKeys, decodePayment, FORMS, signKeyChange, signPayment } from './payment.js';
import { addressFor, entropyToPhrase, keysFor, newEntropy, phraseToEntropy } from './phrase.js';
import { qrMatrix } from './qr.js';
import { PUBLIC_SITE } from './cli.js';
import { COIN, expiryFrom, minFee, NETWORKS, networkProblem } from './rules.js';
import { amber, bold, colours, dim, green, light, lilac, pad, panel, red, table } from './style.js';
import { isVault, lockVault, openVault, passwordProblem } from './vault.js';
import { askHidden, askPassword, openWallet, readWallet, saveWallet } from './wallet-file.js';
import { MAIN, nameProblem, walletStore } from './wallet-store.js';

const LAUNCHED = Boolean(process.env.SPHRAGIS_LAUNCHER); // started as `sphragis wallet …`
const RUN = LAUNCHED ? 'sphragis wallet' : 'node wallet.js'; // how the user started it
const RUN_TX = LAUNCHED ? 'sphragis tx' : 'node wallet.js tx';
const UNIT = 'SPHR';
const SIGNATURES = 'ML-DSA-65 and SLH-DSA-SHA2-128s';
const MAIN_FILE = process.env.SPHRAGIS_WALLET ?? 'wallet.json';
const store = walletStore({ mainFile: MAIN_FILE, folder: process.env.SPHRAGIS_WALLETS || undefined });

const GROUPS = [
  ['YOUR WALLETS', [
    ['list', 'every wallet on this computer'],
    ['overview', 'every wallet with its balance'],
    ['new', 'make a wallet, with 24 backup words'],
    ['create --name <name>', 'make another wallet, with a name'],
    ['restore', 'bring a wallet back from its 24 words'],
    ['use <name>', 'choose the default wallet'],
  ]],
  ['PAYMENTS', [
    ['balance', 'what you have and can spend now'],
    ['address', 'show your address'],
    ['receive [amount]', 'your address, with a QR code to scan'],
    ['send <address> <amount>', 'pay someone, after a check'],
    ['history', 'payments in and out (--all: no limit)'],
    ['tx <id>', 'one payment, both signatures checked'],
  ]],
  ['SAFETY', [
    ['export-backup [file]', 'a locked copy of the wallet file'],
    ['export-backup --words', 'show the 24 backup words'],
    ['change-keys', 'new keys for the same address'],
  ]],
];
const NAMES = ['help', 'pay', 'transfer', 'create', ...GROUPS.flatMap(([, rows]) => rows.map(([name]) => name.split(' ')[0]))];
const HELP = () => [
  ...GROUPS.map(([title, rows]) => `${panel(title, rows.map(([name, what]) => [`${RUN} ${name}`, what]), 80)}\n`),
  panel('OPTIONS', [
    ['--wallet <name>', `which wallet (now ${safely(() => store.default(), MAIN)}). Short: -w`],
    ['--file <file>', 'a wallet file anywhere, by its path'],
    ['--api <where>', `your node’s API port (${NETWORKS[options.network]?.api ?? 4310}), an https address, or public`],
    ['--fee <amount>', 'normally the lowest for the payment’s size'],
    ['--yes', 'send without asking, for scripts'],
    ['--wait, --no-wait', 'send: watch until it’s in a block, or don’t'],
    ['--json', 'answers as JSON, for scripts'],
    ['--network', `testnet, ${NETWORKS.mainnet ? 'mainnet, ' : ''}or local for practice on one computer`],
  ], 80),
  '',
  `  ${dim('Payments are signed on this computer with two post-quantum signatures:')}`,
  `  ${dim(`${SIGNATURES}.`)}`,
].join('\n');
function safely(work, otherwise) { try { return work(); } catch { return otherwise; } }

// --- What was typed -------------------------------------------------------------------------------------------------
function readArgs() {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        wallet: { type: 'string', short: 'w' }, // a wallet's name: see wallet-store.js
        name: { type: 'string' }, // new, create and restore: the new wallet's name
        file: { type: 'string' }, // a wallet file by its path, instead of a name
        api: { type: 'string', default: process.env.SPHRAGIS_API }, // a port, an address, or "public"; see findApi below
        network: { type: 'string', default: 'testnet' }, // or local, for trying things on one computer
        fee: { type: 'string' }, // normally the lowest fee for the payment's size
        yes: { type: 'boolean', default: false }, // send without asking first, for scripts
        wait: { type: 'boolean', default: false }, // send: watch until the payment is in a block (the usual in a terminal)
        'no-wait': { type: 'boolean', default: false }, // send: don't
        json: { type: 'boolean', default: false }, // answers as JSON
        words: { type: 'boolean', default: false }, // export-backup: show the 24 words
        all: { type: 'boolean', default: false }, // history: every payment the node lists
        help: { type: 'boolean', short: 'h', default: false }, // the same as the help command
      },
    });
  } catch (error) {
    // A wrong option: one line with the fix, never a stack trace.
    const text = String(error.message ?? error);
    const unknown = text.match(/Unknown option '([^']+)'/), missing = text.match(/Option '([^' ]+)[^']*' argument missing/);
    console.error(unknown ? `${RUN} doesn't know the option ${unknown[1]}.\nRun ${RUN} help to see the options.`
      : missing ? `The option ${missing[1].replace(/,$/, '')} needs a value after it, like --fee 0.002. Run ${RUN} help for examples.` : text);
    process.exit(1);
  }
}
const { values: options, positionals: [typed, ...words] } = readArgs();
const command = options.help ? 'help' : typed;
const tty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
// Every panel ends with the network's tag, such as TESTNET, so the amounts don't need to say it.
const walletPanel = (title, rows) => panel(title, rows, undefined, options.network);
// One answer, as JSON for scripts or as a panel for people.
const answer = (data, show) => (options.json ? console.log(JSON.stringify(data, null, 2)) : show());

// --- Which wallet ---------------------------------------------------------------------------------------------------
// --file <path> takes any wallet file. Otherwise wallets go by name: --wallet <name>, or the default wallet.
function noWallet(name) {
  const yours = store.names();
  if (!yours.length) return new Error(`There is no wallet on this computer yet. Make one with: ${RUN} new`);
  return new Error(`There is no wallet called “${name}”. Your wallet${yours.length === 1 ? ' is' : 's are'}: ${yours.join(', ')}. To make it: ${RUN} create --name ${nameProblem(name) ? 'savings' : name}`);
}
function chosen() {
  if (options.file !== undefined) {
    if (options.wallet !== undefined) throw new Error('Choose the wallet by name with --wallet, or by its file with --file, not both.');
    return { name: basename(options.file).replace(/\.json$/i, ''), file: options.file };
  }
  const name = options.wallet ?? store.default();
  if (!store.has(name)) throw noWallet(name);
  return { name, file: store.fileOf(name) };
}
// The wallet a command works on, read from its file (nothing secret: that needs the password).
function current() {
  const { name, file } = chosen();
  return { name, file, wallet: readWallet(file) };
}
// Where a new wallet goes: --file, or the name after --name (or --wallet). With no name, it's the main wallet.
function making() {
  const taken = (what, hint) => new Error(`${what} already has a wallet. ${hint}`);
  if (options.file !== undefined) {
    if (existsSync(options.file)) throw taken(options.file, 'Choose another file with --file.');
    return { name: basename(options.file).replace(/\.json$/i, ''), file: options.file };
  }
  const name = options.name ?? options.wallet ?? MAIN;
  if (name !== MAIN && nameProblem(name)) throw new Error(nameProblem(name));
  if (store.has(name) || existsSync(store.fileOf(name))) throw taken(name === MAIN ? store.fileOf(MAIN) : `The name “${name}”`, `Give the new one its own name: ${RUN} create --name savings`);
  return { name, file: store.fileOf(name) };
}

// --- Amounts and addresses ------------------------------------------------------------------------------------------
function toUnits(amount) {
  const match = /^(\d{1,11})(?:\.(\d{1,8}))?$/.exec(amount ?? '');
  if (!match) throw new Error('Write the amount like 5 or 0.25, with at most 8 digits after the point.');
  const units = BigInt(match[1]) * COIN + BigInt((match[2] ?? '').padEnd(8, '0'));
  if (!units) throw new Error('The amount must be more than 0.');
  return units;
}
const toCoins = units => {
  const v = BigInt(units), whole = (v / COIN).toLocaleString('en-GB'), part = String(v % COIN).padStart(8, '0').replace(/0+$/, '');
  return part ? `${whole}.${part}` : whole;
};
const plain = units => toCoins(units).replaceAll(',', ''); // for JSON and payment links: digits and a point only
const money = units => `${toCoins(units)} ${UNIT}`;
const short = address => `${address.slice(0, 8)}…${address.slice(-4)}`;
const when = time => (time ? new Date(time * 1000).toISOString().slice(0, 16).replace('T', ' ') : 'waiting');
const many = (count, word) => `${count.toLocaleString('en-GB')} ${word}${count === 1 ? '' : 's'}`;

// An address, or a payment link from a QR code (sphragis:0x…?amount=1.5).
function readRecipient(input) {
  const link = /^(?:web\+)?sphragis:(?:\/\/)?(0x[0-9a-f]{64})(?:\?(.*))?$/.exec(input ?? '');
  const address = link ? link[1] : input;
  try {
    decodeAddress(address);
  } catch {
    if (/^0x[0-9a-fA-F]{40}$/.test(address ?? '')) throw new Error("That's an Ethereum address (40 characters). A Sphragis address is longer: 0x and 64 more characters. Nothing was sent.");
    if (/^0x[0-9a-fA-F]{64}$/.test(address ?? '')) throw new Error("That isn't a Sphragis address: write it in small letters (0–9 and a–f), exactly as the wallet shows it.");
    throw new Error("That isn't a Sphragis address. It starts with 0x and has 64 more characters (0–9 and a–f).");
  }
  return { address, amount: link ? new URLSearchParams(link[2] ?? '').get('amount') : null };
}

// --- The node -------------------------------------------------------------------------------------------------------
// Where the wallet asks: a node on this computer when one answers, else the network's public API. Either way the
// keys stay here: payments are signed on this computer and only the signed payment is sent.
//   --api 4310                          the API port of a node on this computer (the network's own port by default)
//   --api https://sphragis.sbs/api  any Sphragis API, over https (http only for this computer)
//   --api public                        the network's public API, even when a node runs here
const LOCAL_HOSTS = ['127.0.0.1', 'localhost', '[::1]'];
let base = null;
async function findApi() {
  if (base) return base;
  const asked = options.api, network = theNetwork(), site = PUBLIC_SITE[network.name];
  const publicApi = () => {
    if (!site) throw new Error(`${network.name} has no public API. Ask a node on this computer (sphragis node), or another with --api.`);
    return `${site}/api`;
  };
  if (asked) {
    if (/^\d{1,5}$/.test(asked)) return (base = `http://127.0.0.1:${asked}/api`);
    if (asked === 'public') return (base = publicApi());
    let url;
    try { url = new URL(asked); } catch { throw new Error('--api takes a port (4310), an address (https://sphragis.sbs/api) or the word public.'); }
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOCAL_HOSTS.includes(url.hostname))) throw new Error('--api: use an https address. Plain http is only for a node on this computer.');
    return (base = asked.replace(/\/+$/, ''));
  }
  // Nothing chosen: the node on this computer when it answers and has caught up, else the network's public API.
  const here = `http://127.0.0.1:${network.api}/api`;
  const local = await fetch(`${here}/status`, { signal: AbortSignal.timeout(1500) }).then(r => (r.ok ? r.json() : null), () => null);
  if (local && (local.synced !== false || !site)) return (base = here);
  if (!site) throw new Error(`No node answers on port ${network.api}. Start one first (sphragis node, or sphragis mine), or choose another with --api.`);
  console.error(`${local ? `The node on this computer is still catching up (block ${local.height})` : 'No node on this computer'}, so this asks the public ${options.network} API (${new URL(site).host}). Your keys stay here.`);
  return (base = publicApi());
}
// One question to the node. Problems come back in plain words, with `status` when the node itself said no.
async function api(path, body) {
  const at = await findApi(), own = at.startsWith('http://');
  const response = await fetch(`${at}/${path}`, { ...(body && { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }), signal: AbortSignal.timeout(20_000) })
    .catch(() => { throw new Error(own ? `No node answers at ${at}. Start one first (sphragis node, or sphragis mine), or choose another with --api.` : `${new URL(at).host} doesn’t answer. Check the internet connection, or choose a node with --api.`); });
  const answered = await response.json().catch(() => null);
  if (!response.ok || !answered) {
    const said = response.status === 429 ? `${answered?.error ?? 'The node is asked too often.'} Nothing was sent.` : answered?.error ?? `${new URL(at).host} answered ${response.status}. Try again in a moment.`;
    throw Object.assign(new Error(said), { status: response.status });
  }
  return answered;
}
const theNetwork = () => {
  const network = Object.hasOwn(NETWORKS, options.network) && NETWORKS[options.network];
  if (!network) throw new Error(networkProblem(options.network));
  return network;
};
// Checks the node is on the network this wallet signs for. A payment signed for one network doesn't count on another.
async function nodeStatus(network = theNetwork()) {
  const status = await api('status');
  if (status.network !== network.name) throw new Error(`This node is on ${status.network}, and the wallet is set to ${network.name}. Choose the same one with --network.`);
  return status;
}

// The fee from --fee, or the lowest a node takes for this many bytes.
function chooseFee(size) {
  const lowest = minFee(size);
  if (options.fee === undefined) return lowest;
  const fee = toUnits(options.fee);
  if (fee < lowest) throw new Error(`The fee must be at least ${money(lowest)} for ${size.toLocaleString('en-GB')} bytes.`);
  return fee;
}

// Checks the node is on our network, and reads the account.
async function prepare() {
  const network = theNetwork();
  const { name, file, wallet } = current();
  const status = await nodeStatus(network);
  // Signed payments are valid for about a day of blocks, so one that never got in can't be used much later.
  return { name, file, wallet, network, status, account: await api(`accounts/${wallet.address}`), expires: expiryFrom(network, status.height) };
}

// What is on its way. Payments this account sent that aren't in a block yet are in its own list. Payments coming
// to it aren't in its account yet, so they are picked from the node's list of waiting payments (its newest 100).
const waitingNow = () => api('payments?limit=100').then(list => list.waiting ?? [], () => []);
function pending(account, address, waiting = []) {
  const out = (account.payments ?? []).filter(p => !p.height && p.from === address);
  const into = waiting.filter(p => p.to === address && p.from !== address);
  return {
    out: out.length, outUnits: out.reduce((sum, p) => sum + BigInt(p.amount) + BigInt(p.fee), 0n),
    in: into.length, inUnits: into.reduce((sum, p) => sum + BigInt(p.amount), 0n),
  };
}

// --- Asking ---------------------------------------------------------------------------------------------------------
// A yes or no question. Return alone gives `otherwise`.
async function confirm(question, otherwise = false) {
  const reader = createInterface({ input: process.stdin, output: process.stderr });
  const answered = (await reader.question(question)).trim();
  reader.close();
  return answered ? /^(y|yes)$/i.test(answered) : otherwise;
}
const passwordFor = name => askPassword(store.names().length > 1 || options.wallet ? `Password for ${name}: ` : 'Password: ');

async function newPassword() {
  if (!process.env.SPHRAGIS_PASSWORD) console.error(`Choose a password of at least 16 characters, for example: ${suggestPassword()}`);
  const password = await askPassword('Password: ');
  const problem = passwordProblem(password);
  if (problem) throw new Error(problem);
  if (await askPassword('Type it again: ') !== password) throw new Error("The passwords aren't the same.");
  return password;
}

async function writeNew(file, entropy, password) {
  const address = addressFor(entropy);
  const vault = await lockVault({ address, secret: { kind: 'phrase', entropy, generation: 0 }, password });
  mkdirSync(dirname(resolve(file)), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(file, JSON.stringify(vault, null, 2), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    throw error.code === 'EEXIST' ? new Error(`${file} already has a wallet. Choose another name or file.`) : error;
  }
  return address;
}

// The 24 words, numbered, four to a row. In a terminal they're shown on a screen of their own, which is gone again
// once you press Return, so they don't stay in the terminal's scrollback.
async function showWords(phrase) {
  const list = phrase.split(' ').map((word, i) => `${dim(String(i + 1).padStart(2))} ${bold(word.padEnd(9))}`);
  const rows = Array.from({ length: 6 }, (_, r) => `  ${[0, 6, 12, 18].map(c => list[r + c]).join('   ')}`);
  const text = [
    walletPanel('YOUR 24 BACKUP WORDS', []),
    '',
    ...rows,
    '',
    `  ${amber('Write them on paper, in this order, and keep it somewhere safe.')}`,
    `  ${dim('Anyone with these words can spend your ' + UNIT + '. Without them, a lost wallet file')}`,
    `  ${dim('stays lost. They also work in the Sphragis wallet app. Never type them into a website.')}`,
  ].join('\n');
  if (!tty) return console.log(text);
  process.stdout.write('\x1b[?1049h\x1b[H\x1b[2J');
  console.log(`\n${text}\n`);
  const reader = createInterface({ input: process.stdin, output: process.stdout });
  await reader.question(`  ${light('Press Return once they’re written down.')} `);
  reader.close();
  process.stdout.write('\x1b[?1049l');
}

// A QR code drawn with half blocks, two rows of modules a line, with its quiet border. Dark modules are drawn dark
// on a light square, so it scans in a dark or a light terminal.
function qrText(message) {
  const dark = qrMatrix(message), size = dark.length + 8;
  const at = (x, y) => x >= 4 && y >= 4 && x < size - 4 && y < size - 4 && dark[y - 4][x - 4];
  const lines = [];
  for (let y = 0; y < size; y += 2) {
    let line = '';
    for (let x = 0; x < size; x++) {
      const top = at(x, y), bottom = y + 1 < size && at(x, y + 1);
      line += colours ? (top ? (bottom ? ' ' : '▄') : bottom ? '▀' : '█') : (top ? (bottom ? '█' : '▀') : bottom ? '▄' : ' ');
    }
    // In colour: light blocks on a dark background. Without colour: assume a light terminal and draw the dark modules.
    lines.push(colours ? `  \x1b[38;5;231m\x1b[48;5;16m${line}\x1b[0m` : `  ${line}`);
  }
  return lines.join('\n');
}

// --- A payment, from sent to in a block -----------------------------------------------------------------------------
const explorerLink = id => (PUBLIC_SITE[theNetwork().name] ? `${PUBLIC_SITE[theNetwork().name]}/explorer#/tx/${id}` : null);
const WATCH_FOR = 20 * 60_000; // how long send keeps watching, in milliseconds. The payment itself stays valid for about a day
const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

// Watches a sent payment until it's in a block, with a live line in a terminal. Ctrl+C only stops the watching:
// the payment is already with the node. Gives { height, … } once it's in, or says why it stopped watching.
async function watch(id, blockSeconds) {
  const started = Date.now(), every = Math.min(3000, Math.max(400, blockSeconds * 50)), live = tty && !options.json;
  const seconds = () => Math.round((Date.now() - started) / 1000);
  let interrupted = false, asked = 0, missing = 0, frame = 0;
  const stop = () => { interrupted = true; };
  process.once('SIGINT', stop);
  try {
    for (;;) {
      if (interrupted) return { stopped: true };
      if (Date.now() - asked >= every) {
        asked = Date.now();
        try {
          const now = await api(`payments/${id}`);
          missing = 0;
          if (now.height) return { ...now, seconds: seconds() };
        } catch (error) {
          // A node that doesn't answer for a moment is no reason to stop. One that no longer has the payment is.
          if (error.status === 404 && ++missing >= 3) return { dropped: true };
        }
      }
      if (Date.now() - started > WATCH_FOR) return { late: true, seconds: seconds() };
      if (live) process.stdout.write(`\r\x1b[2K  ${light(SPINNER[frame++ % SPINNER.length])} Waiting for a block… ${seconds()} s  ${dim('(Ctrl+C stops watching, not the payment)')}`);
      await sleep(live ? 120 : every);
    }
  } finally {
    process.off('SIGINT', stop);
    if (live) process.stdout.write('\r\x1b[2K');
  }
}

// The whole id, from what was typed: all 64 characters, or the first few of a payment the node or this wallet knows.
async function wholeId(typed) {
  const id = (typed ?? '').toLowerCase().replace(/^0x/, '');
  if (!/^[0-9a-f]{4,64}$/.test(id)) throw new Error(`Write the payment’s id, or at least its first 4 characters: ${RUN_TX} <id>. ${RUN} history lists your payments with theirs.`);
  if (id.length === 64) return id;
  const found = new Set((await api(`search?q=${id}`)).filter(hit => hit.type === 'payment').map(hit => hit.id));
  // Payments that still wait for a block aren't in the node's search, so look in this wallet's own list too.
  const mine = safely(() => current().wallet.address, null);
  if (mine) for (const p of (await api(`accounts/${mine}`)).payments ?? []) if (p.id.startsWith(id)) found.add(p.id);
  if (found.size === 1) return [...found][0];
  throw new Error(found.size ? `More than one payment starts with ${id}. Write a few more characters.` : `No payment starts with ${id}. Check it, or write the whole id (64 characters).`);
}

// Checks both signatures of a payment on this computer, from the signed bytes the node keeps.
async function checkSigned(id, network) {
  const signed = await api(`signed/${id}`);
  const payment = decodePayment(fromHex(signed.payment), network);
  if (payment.id !== id) throw new Error('The node answered with a different payment than the one asked for. Try another node with --api.');
  const own = carried(payment);
  const keys = own ?? (signed.keys && { lattice: fromHex(signed.keys.lattice), hash: fromHex(signed.keys.hash) });
  if (!keys) return { payment, lattice: null, hash: null, keys: 'missing' };
  // Keys that make the address itself need nobody's word. After a key change, which keys count is the chain's record.
  const first = addressOf(keys.lattice, keys.hash) === payment.from;
  return { payment, lattice: checkLattice(payment, network, keys), hash: checkHash(payment, network, keys), keys: own ? 'carried' : first ? 'first' : 'changed' };
}

// --- The commands ---------------------------------------------------------------------------------------------------
const commands = {
  async new() {
    const { name, file } = making();
    const password = await newPassword();
    const entropy = newEntropy();
    const address = await writeNew(file, entropy, password);
    console.log(walletPanel('NEW WALLET', [
      ...(options.file === undefined ? [['Name', bold(name)]] : []),
      ['Address', bold(address)],
      ['Saved in', resolve(file)],
      ['Locked by', 'your password (scrypt and AES-256-GCM)'],
      ['Signs with', `${SIGNATURES}, both post-quantum`],
    ]));
    if (tty && await confirm(`\n  Show your 24 backup words now, to write them down? ${dim('[Y/n]')} `, true)) await showWords(entropyToPhrase(entropy));
    else console.log(`\n  ${amber('Write down your 24 backup words:')} ${RUN} export-backup --words${name !== MAIN && options.file === undefined ? ` --wallet ${name}` : ''}`);
    entropy.fill(0);
    console.log(`  ${dim('Without the wallet file and its password, or the 24 words, the ' + UNIT + ' are lost.')}`);
  },

  // Every wallet on this computer. Needs no node and no password.
  async list() {
    const wallets = store.list();
    answer({ default: wallets.find(w => w.default)?.name ?? null, wallets }, () => {
      console.log(panel('WALLETS', [])); // no network tag: the same wallets work on every network
      if (!wallets.length) return console.log(`  ${dim('No wallet yet. Make one with:')} ${RUN} new`);
      const wide = !process.stdout.isTTY || (process.stdout.columns ?? 80) >= 92;
      console.log(table(['', 'Name', 'Address', 'File'], wallets.map(w => [w.default ? lilac('●') : ' ', bold(w.name), w.address ? (wide ? w.address : short(w.address)) : red(w.kind), dim(w.kind === 'older file' ? 'older file, no 24 words' : w.address ? basename(w.file) : '')])));
      console.log(`\n  ${lilac('●')} ${dim('the default wallet. Choose another:')} ${RUN} use <name>${dim('. For one command:')} --wallet <name>`);
    });
  },

  async use() {
    const [name] = words;
    if (!name) throw new Error(`Write which wallet becomes the default: ${RUN} use <name>. ${RUN} list shows them.`);
    if (!store.has(name)) throw noWallet(name);
    store.setDefault(name);
    answer({ default: name }, () => console.log(`  ${green('✓')} ${bold(name)} is now the default wallet.`));
  },

  // Every wallet with what it holds, in one table.
  async overview() {
    const wallets = store.list().filter(w => w.address);
    if (!wallets.length) throw noWallet(MAIN);
    const status = await nodeStatus();
    const waiting = await waitingNow();
    const rows = await Promise.all(wallets.map(async w => {
      const account = await api(`accounts/${w.address}`);
      return { ...w, balance: BigInt(account.balance), spendable: BigInt(account.spendable), ...pending(account, w.address, waiting) };
    }));
    const sum = key => rows.reduce((total, row) => total + row[key], 0n);
    const moving = row => [row.outUnits ? `−${toCoins(row.outUnits)}` : '', row.inUnits ? `+${toCoins(row.inUnits)}` : ''].filter(Boolean).join('  ') || '-';
    answer({
      network: status.network, height: status.height,
      wallets: rows.map(r => ({ name: r.name, default: r.default, address: r.address, balance: plain(r.balance), spendable: plain(r.spendable), pendingOut: plain(r.outUnits), pendingIn: plain(r.inUnits), file: r.file })),
      total: { balance: plain(sum('balance')), spendable: plain(sum('spendable')), pendingOut: plain(sum('outUnits')), pendingIn: plain(sum('inUnits')) },
    }, () => {
      console.log(walletPanel('OVERVIEW', []));
      const lines = rows.map(r => [r.default ? lilac('●') : ' ', bold(r.name), dim(short(r.address)), bold(toCoins(r.balance)), toCoins(r.spendable), r.outUnits || r.inUnits ? amber(moving(r)) : dim('-')]);
      if (rows.length > 1) lines.push(['', dim('Total'), '', bold(lilac(toCoins(sum('balance')))), toCoins(sum('spendable')), sum('outUnits') || sum('inUnits') ? amber(moving({ outUnits: sum('outUnits'), inUnits: sum('inUnits') })) : dim('-')]);
      console.log(table(['', 'Wallet', 'Address', `Balance ${UNIT}`, `Spendable ${UNIT}`, `Pending ${UNIT}`], lines, [3, 4, 5]));
      console.log(`\n  ${dim(`Block ${status.height.toLocaleString('en-GB')}. Pending: − on its way out with fees, + on its way in, until the next block.`)}`);
    });
  },

  async address() {
    const { name, wallet } = current();
    answer({ wallet: name, address: wallet.address }, () => console.log(wallet.address));
  },

  async receive() {
    const { name, wallet: { address } } = current();
    const amount = words[0] ? toUnits(words[0]) : null;
    const link = amount ? `sphragis:${address}?amount=${plain(amount)}` : address;
    answer({ wallet: name, address, ...(amount && { amount: plain(amount), link }) }, () => {
      console.log(walletPanel('RECEIVE', [['Address', bold(address)], ...(amount ? [['Asking for', money(amount)]] : [])]));
      console.log('');
      console.log(qrText(link));
      console.log(`\n  ${dim(amount ? 'The code holds a payment link with the amount. Any Sphragis wallet can read it.' : 'Send this address to whoever pays you, or let them scan the code.')}`);
    });
  },

  async balance() {
    const { name, wallet: { address } } = current();
    const account = await api(`accounts/${address}`);
    const moving = pending(account, address, await waitingNow());
    const locked = BigInt(account.balance) - BigInt(account.spendable);
    answer({
      wallet: name, address, balance: plain(account.balance), spendable: plain(account.spendable), unlocking: plain(locked),
      pendingOut: plain(moving.outUnits), pendingIn: plain(moving.inUnits), waiting: moving.out,
      mined: account.mined?.count ?? 0, payments: account.count ?? 0, keyGeneration: account.generation ?? 0,
    }, () => console.log(walletPanel('BALANCE', [
      ...(options.file === undefined && store.names().length > 1 ? [['Wallet', bold(name)]] : []),
      ['Balance', bold(lilac(money(account.balance)))],
      ['Spendable', `${money(account.spendable)}${locked > 0n ? dim(`   ${money(locked)} of mining rewards still unlocking`) : ''}`],
      ...(moving.out ? [['Waiting', amber(`${many(moving.out, 'payment')} out, ${money(moving.outUnits)} with fees`)]] : []),
      ...(moving.in ? [['Coming in', amber(`${many(moving.in, 'payment')}, ${money(moving.inUnits)}, at the next block`)]] : []),
      ['Mined', many(account.mined?.count ?? 0, 'block')],
      ['Payments', (account.count ?? 0).toLocaleString('en-GB')],
      ...(account.generation ? [['Keys', `changed ${account.generation} time${account.generation === 1 ? '' : 's'}${account.keyChangeWaiting ? amber('  (a change is waiting)') : ''}`]] : []),
      ['Address', dim(address)],
    ])));
  },

  async send() {
    const [input, amountWord] = words;
    if (!input) throw new Error(`Write who to pay and how much: ${RUN} send <address> <amount>`);
    const { address: to, amount: linked } = readRecipient(input);
    const amount = toUnits(amountWord ?? linked ?? '');
    const { name, file, wallet, network, account, expires } = await prepare();
    if (to === wallet.address) throw new Error("That's this wallet's own address.");
    const fee = chooseFee(FORMS[account.keysStored ? 2 : 1].size);
    const left = BigInt(account.spendable) - amount - fee;
    if (left < 0n) {
      const unlocking = BigInt(account.balance) - BigInt(account.spendable);
      throw new Error(`Not enough ${UNIT}. This wallet can spend ${money(account.spendable)} now, and this payment needs ${money(amount + fee)} with the fee: ${money(-left)} short.${unlocking > 0n ? ` ${money(unlocking)} more is mining rewards that unlock 20 blocks after they were mined.` : ''} Nothing was sent.`);
    }
    if (!options.yes) {
      if (!tty || options.json) throw new Error(`send shows the payment and asks before it sends. In a script${options.json ? ', or with --json' : ''}, add --yes.`);
      // An address the chain has never seen is fine for a new wallet, and also what a typing mistake looks like.
      const fresh = await api(`accounts/${to}`).then(other => !other.count && !BigInt(other.balance), () => false);
      console.log(walletPanel('SEND', [
        ['From', `${bold(name)}  ${dim(short(wallet.address))}`],
        ['To', bold(to)],
        ...(fresh ? [['', amber('Nobody has used this address yet. Check it once more.')]] : []),
        ['Amount', bold(money(amount))],
        ['Fee', `${money(fee)} ${dim(options.fee === undefined ? '(the lowest for its size)' : '(your choice)')}`],
        ['Total', bold(money(amount + fee))],
        ['Left after', money(left)],
        ['Signed with', `${SIGNATURES} ${dim('(both post-quantum)')}`],
      ]));
      if (!await confirm(`\n  Send it? ${dim('[y/N]')} `)) return console.log('  Not sent.');
    }
    const keys = await openWallet(file, account.generation, await passwordFor(name));
    // Once the chain keeps this account's keys, the payment leaves them out and is about 2 KB smaller.
    const from = account.keysStored ? wallet.address : undefined;
    const payment = signPayment(keys, { to, amount, fee, nonce: BigInt(account.nextNonce), from, expires }, network);
    const { id } = await api('payments', { payment: toHex(payment) });
    const link = explorerLink(id);
    const sent = { id, wallet: name, from: wallet.address, to, amount: plain(amount), fee: plain(fee), ...(link && { explorer: link }) };
    if (!options.json) {
      console.log(`  ${green('✓')} Signed on this computer with ${SIGNATURES}.`);
      console.log(`  ${green('✓')} Sent ${bold(money(amount))} to ${short(to)}, with a fee of ${money(fee)}.`);
      console.log(`  ${dim('Payment')}   ${id}`);
    }
    // In a terminal it watches until the payment is in a block. Scripts get the id at once, unless they ask to wait.
    if (options['no-wait'] || !(options.wait || (tty && !options.json))) {
      return answer({ ...sent, status: 'waiting', height: null }, () => console.log(`  ${dim('It counts once it is in a block, usually within a minute or two:')} ${RUN_TX} ${id.slice(0, 10)}`));
    }
    const seen = await watch(id, network.blockSeconds);
    if (seen.height) {
      return answer({ ...sent, status: 'confirmed', height: seen.height, time: seen.time, seconds: seen.seconds }, () => {
        console.log(`  ${green('✓')} In block ${bold(`#${seen.height.toLocaleString('en-GB')}`)} after ${seen.seconds} s.`);
        if (link) console.log(`  ${dim('Explorer')}  ${link}`);
      });
    }
    if (seen.dropped) throw new Error(`The node no longer has this payment, and it isn't in a block. It may have expired or lost its place to payments with higher fees. Check your balance, then send it again: ${RUN} balance`);
    return answer({ ...sent, status: 'waiting', height: null }, () => console.log(seen.stopped
      ? `  ${dim('Stopped watching. The payment is with the node and goes into a block by itself:')} ${RUN_TX} ${id.slice(0, 10)}`
      : `  ${amber(`Not in a block after ${Math.round(seen.seconds / 60)} minutes.`)} ${dim('It stays valid for about a day. Check it with:')} ${RUN_TX} ${id.slice(0, 10)}`));
  },

  // One payment: where it stands, what it moved, and both signatures checked on this computer.
  async tx() {
    const network = theNetwork();
    const status = await nodeStatus(network);
    const id = await wholeId(words[0]);
    const seen = await api(`payments/${id}`).catch(error => {
      throw error.status === 404 ? new Error(`The node knows no payment with the id ${id}. It may be on another network (--network), or not sent yet.`) : error;
    });
    const checked = await checkSigned(id, network);
    const link = explorerLink(id);
    const mine = new Map(store.list().filter(w => w.address).map(w => [w.address, w.name]));
    const who = address => `${address}${mine.has(address) ? `  ${lilac(`(${mine.get(address)})`)}` : ''}`;
    const mark = (good, name) => (good === null ? amber('not checked: the node gave no keys') : good ? `${green('✓ valid')} ${dim(`${name}, checked on this computer`)}` : red(`✗ NOT valid (${name})`));
    const keyNote = { carried: 'carried in the payment, and they make the sender’s address', first: 'kept by the chain, and they make the sender’s address', changed: `kept by the chain since the sender’s key change (generation ${seen.generation ?? '?'})`, missing: 'the node didn’t give them' }[checked.keys];
    const key = seen.kind === 'keyChange';
    answer({
      id, status: seen.height ? 'confirmed' : 'waiting', height: seen.height, confirmations: seen.confirmations, time: seen.time,
      kind: seen.kind, from: seen.from, to: seen.to, amount: plain(seen.amount), fee: plain(seen.fee), nonce: seen.nonce, ...(seen.generation !== undefined && { keyGeneration: seen.generation }),
      expires: checked.payment.expires || null, bytes: checked.payment.bytes.length,
      signatures: { 'ML-DSA-65': checked.lattice, 'SLH-DSA-SHA2-128s': checked.hash, keys: checked.keys },
      ...(link && { explorer: link }),
    }, () => console.log(walletPanel(key ? 'KEY CHANGE' : 'PAYMENT', [
      ['Status', seen.height
        ? `${green('✓')} In block ${bold(`#${seen.height.toLocaleString('en-GB')}`)}  ${dim(many(seen.confirmations, 'confirmation'))}`
        : `${amber('Waiting for a block')}  ${dim(`the chain is at block ${status.height.toLocaleString('en-GB')}${checked.payment.expires ? `, and this is valid until block ${checked.payment.expires.toLocaleString('en-GB')}` : ''}`)}`],
      ...(key ? [['Account', who(seen.from)], ['New keys', `generation ${seen.generation ?? 0} to ${(seen.generation ?? 0) + 1}, for the same address`]] : [['Amount', bold(money(seen.amount))]]),
      ['Fee', money(seen.fee)],
      ...(key ? [] : [['From', who(seen.from)], ['To', who(seen.to)]]),
      ...(seen.time ? [['Time', `${when(seen.time)} UTC`]] : []),
      ['Size', `${checked.payment.bytes.length.toLocaleString('en-GB')} bytes, most of it the two signatures`],
      ['ML-DSA-65', mark(checked.lattice, 'lattice signature')],
      ['SLH-DSA', mark(checked.hash, 'hash signature, SHA2-128s')],
      ['Public keys', dim(keyNote)],
      ['Id', id],
      ...(link ? [['Explorer', link]] : []),
    ])));
    if (checked.lattice === false || checked.hash === false) process.exitCode = 1;
  },

  async history() {
    const { name, wallet: { address } } = current();
    const account = await api(`accounts/${address}`);
    const list = account.payments ?? [];
    const shown = options.all ? list : list.slice(0, 20);
    const kindOf = p => (p.kind === 'keyChange' ? 'key' : p.from === address && p.to === address ? 'self' : p.from === address ? 'out' : 'in');
    if (options.json) {
      return console.log(JSON.stringify({ wallet: name, address, count: account.count ?? 0, mined: account.mined?.count ?? 0, payments: shown.map(p => ({
        id: p.id, direction: { key: 'keyChange', self: 'self', out: 'sent', in: 'received' }[kindOf(p)], from: p.from, to: p.to, amount: plain(p.amount), fee: plain(p.fee),
        status: p.height ? 'confirmed' : 'waiting', height: p.height, time: p.time, confirmations: p.confirmations,
      })) }, null, 2));
    }
    const roomy = !process.stdout.isTTY || (process.stdout.columns ?? 80) >= 104; // a narrow window leaves the fee out
    const rows = shown.map(p => {
      const kind = kindOf(p);
      const sign = { out: amber('▲ sent    '), in: green('▼ received'), key: light('◆ new keys'), self: dim('● to self ') }[kind];
      const value = kind === 'key' ? '-'.padStart(16) : `${kind === 'out' ? '−' : '+'}${toCoins(p.amount)}`.padStart(16);
      const other = kind === 'out' ? `to ${short(p.to)}` : kind === 'in' ? `from ${short(p.from)}` : '';
      const fee = p.from === address ? dim(`fee ${toCoins(p.fee)}`) : '';
      const status = p.height ? dim(`#${p.height.toLocaleString('en-GB')}`) : amber('waiting');
      return `  ${dim(when(p.time))}  ${sign}  ${bold(value)} ${UNIT}  ${pad(other, 19)}  ${roomy ? `${pad(fee, 14)}  ` : ''}${pad(status, 9)}  ${dim(p.id.slice(0, 10))}`;
    });
    console.log(walletPanel('HISTORY', []));
    if (!rows.length) console.log(`  ${dim('No payments yet.')}`);
    else console.log(rows.join('\n'));
    const more = account.count > shown.length ? `  ${dim(`${shown.length} of ${account.count.toLocaleString('en-GB')} payments.${list.length > shown.length ? ' --all shows every one the node lists.' : ''}`)}` : '';
    if (more) console.log(more);
    if (rows.length) console.log(`  ${dim('The last column starts each payment’s id. See one in full:')} ${RUN_TX} ${shown[0].id.slice(0, 10)}`);
    if (account.mined?.count) console.log(`  ${dim('Mined')} ${account.mined.count.toLocaleString('en-GB')} block${account.mined.count === 1 ? '' : 's'}${dim(', not listed here.')}`);
  },

  async restore() {
    const { name, file } = making();
    const typed = await askHidden(`Type your 24 words, with spaces between them ${tty ? '(nothing shows while you type)' : ''}: `, process.env.SPHRAGIS_WORDS ?? ''); // '' so a password in SPHRAGIS_PASSWORD is never taken for the words
    const entropy = phraseToEntropy(typed);
    console.error(`${green('✓')} The words check out. Address: ${addressFor(entropy)}`);
    const password = await newPassword();
    const address = await writeNew(file, entropy, password);
    entropy.fill(0);
    console.log(walletPanel('RESTORED', [
      ...(options.file === undefined ? [['Name', bold(name)]] : []),
      ['Address', bold(address)],
      ['Saved in', resolve(file)],
      ['Keys', 'every key generation comes from the same words'],
    ]));
  },

  async 'export-backup'() {
    const { name, file, wallet } = current();
    if (options.words) {
      if (!isVault(wallet)) throw new Error('This wallet file is from before 24-word backups, so it has no words. Make a new wallet and send your N to it.');
      const secret = await openVault(wallet, await passwordFor(name));
      if (secret.kind !== 'phrase') throw new Error('This wallet file only holds its keys, not 24 words.');
      try { await showWords(entropyToPhrase(secret.entropy)); } finally { secret.entropy.fill(0); }
      return;
    }
    // Checks the password first, so you know the copy opens.
    await openWallet(file, 0, await passwordFor(name));
    const target = words[0] ?? `sphragis-wallet-${options.file === undefined && name !== MAIN ? `${name}-` : ''}backup-${new Date().toISOString().slice(0, 10)}.json`;
    try {
      writeFileSync(target, readFileSync(file), { flag: 'wx', mode: 0o600 });
    } catch (error) {
      throw error.code === 'EEXIST' ? new Error(`${target} already exists. Choose another name: ${RUN} export-backup <file>`) : error;
    }
    console.log(walletPanel('BACKUP', [
      ['Saved in', bold(resolve(target))],
      ['Locked by', 'the same password'],
      ['Opens in', isVault(wallet) ? 'this wallet, or the Sphragis wallet app (Restore, then Wallet file)' : 'this wallet'],
    ]));
    console.log(`  ${dim('Keep it on a USB stick or another computer. It is no use to anyone without the password.')}`);
  },

  // New keys for the same address. Both current keys sign the change, and the old keys stop working once it's in a block.
  async 'change-keys'() {
    const { name, file, wallet, network, account, expires } = await prepare();
    const fee = chooseFee(FORMS[account.keysStored ? 3 : 4].size);
    if (account.keyChangeWaiting) throw new Error('A key change is already waiting. Wait for the next block.');
    const { generation } = account;
    const password = await passwordFor(name);
    let keys, next;
    if (isVault(wallet)) {
      const secret = await openVault(wallet, password);
      if (secret.kind !== 'phrase') throw new Error('This wallet file only has its first keys. Open it in the wallet app to change keys.');
      // The next keys come from the same 24 words, so nothing new needs saving.
      [keys, next] = [keysFor(secret.entropy, generation), keysFor(secret.entropy, generation + 1)];
      secret.entropy.fill(0);
    } else {
      keys = await openWallet(file, generation, password);
      next = createKeys();
      // Saved before sending, so the new keys can't be lost. Keys from a change that never got in are replaced.
      saveWallet(file, { ...wallet, later: [...(wallet.later ?? []).slice(0, generation), JSON.parse(await exportBackup(next, password))] });
    }
    const from = account.keysStored ? wallet.address : undefined;
    const change = signKeyChange(keys, { next, generation, fee, nonce: BigInt(account.nextNonce), from, expires }, network);
    const { id } = await api('keys', { change: toHex(change) });
    console.log(`  ${green('✓')} Sent a key change: generation ${generation} to ${generation + 1}. Your address stays ${wallet.address}.`);
    console.log(`  ${dim('Once it’s in a block, the old keys stop working.')}\n  ${dim('Key change')} ${id}`);
  },
};
commands.create = commands.new; // the same, as people who name their wallets tend to type it
commands.transfer = commands.send;
commands.pay = async () => { options.yes = true; return commands.send(); }; // the old name, for scripts: no question
commands.help = async () => console.log(HELP());

// A mistyped command gets the nearest real one, not the whole help.
function nearest(typed) {
  const distance = (a, b) => {
    const row = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      let before = row[0];
      row[0] = i;
      for (let j = 1; j <= b.length; j++) [before, row[j]] = [row[j], Math.min(row[j] + 1, row[j - 1] + 1, before + (a[i - 1] === b[j - 1] ? 0 : 1))];
    }
    return row[b.length];
  };
  const [best] = NAMES.map(name => [name, distance(typed, name)]).sort((x, y) => x[1] - y[1]);
  return best[1] <= 2 || best[0].startsWith(typed) ? best[0] : null;
}

try {
  if (command === undefined) throw new Error(HELP());
  if (!Object.hasOwn(commands, command)) {
    const close = nearest(command.toLowerCase());
    throw new Error(`${RUN} doesn't know "${command}".${close ? ` Did you mean: ${RUN} ${close}` : ''}\nRun ${RUN} help to see the commands.`);
  }
  await commands[command]();
} catch (error) {
  // In plain words, and never a stack of code. With --json, scripts get the same words as JSON.
  if (options.json && command !== undefined) console.error(JSON.stringify({ error: error.message }));
  else console.error(error.message);
  process.exitCode = 1;
}
