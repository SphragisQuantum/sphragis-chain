// Starts a node: start.js checks the Node.js version, then loads this. See README.md for the options.
// The testnet and its seed node are the defaults, so `node start.js --mine <address>` is all it takes to mine.
import { spawnSync } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { existsSync } from 'node:fs';
import { isIP } from 'node:net';
import { availableParallelism } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { decodeAddress } from './address.js';
import { startNode } from './node.js';
import { readPeer } from './peers.js';
import { leaveScreen, splash, startScreen, wantsScreen } from './screen.js';
import { NETWORKS, networkProblem } from './rules.js';
import mainnetInputs from './networks/mainnet.js';
import rehearsalInputs from './networks/rehearsal.js';
import { openWallet, readWallet } from './wallet-file.js';
import { addressFrom, banner, guide, help, optionProblem, statusLine } from './cli.js';
import { NO_FAUCET } from './faucet.js';
import { readFileSync } from 'node:fs';

// Each network's seed nodes, used when no --peer is given. On a network that sets links: 'pq' each must carry the
// seed's identity, host:port#<fingerprint>, or the node refuses to start (node.js checks).
const SEEDS = { testnet: ['seed.sphragis.sbs:4300'] };
// The mainnet and rehearsal seeds, pinned to the identity in their inputs; those networks exist only once it is there.
if (NETWORKS.mainnet) SEEDS.mainnet = [`seed.sphragis.sbs:4400#${mainnetInputs.seed}`];
if (NETWORKS.rehearsal) SEEDS.rehearsal = [`seed.sphragis.sbs:4600#${rehearsalInputs.seed}`];
const VERSION = JSON.parse(readFileSync(join(import.meta.dirname, 'package.json'), 'utf8')).version;
const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) {
  // the help of the network asked for, with its own ports and seed
  const at = argv.indexOf('--network'), key = argv.find(word => word.startsWith('--network='))?.slice(10) ?? (at >= 0 ? argv[at + 1] : 'testnet');
  if (key === undefined || key.startsWith('-')) { console.error(`--network needs a name after it, like: sphragis --help --network ${NETWORKS.mainnet ? 'mainnet' : 'local'}`); process.exit(1); }
  if (!Object.hasOwn(NETWORKS, key)) { console.error(networkProblem(key)); process.exit(1); }
  console.log(help(NETWORKS[key], SEEDS[key]?.[0]?.replace(/#.*$/, '')));
  process.exit(0);
}
if (argv.includes('--version') || argv.includes('-v')) { console.log(`sphragis ${VERSION}`); process.exit(0); }
let parsed;
try {
  parsed = parseArgs({
  allowPositionals: true, // one address to mine to, after the options too: sphragis mine --threads 1 0x...
  options: {
    network: { type: 'string', default: 'testnet' }, // testnet, or local for trying things on one computer
    port: { type: 'string' }, // where other nodes connect: 4300 unless told otherwise
    api: { type: 'string' }, // 4310 unless told otherwise
    peer: { type: 'string', multiple: true, default: [] }, // another node: a port on this computer, or an address like node.example.org:4300
    public: { type: 'boolean', default: false }, // lets nodes on other computers connect
    reserve: { type: 'string', multiple: true, default: [] }, // the IP address of a known node: it always gets a place
    places: { type: 'string', default: '64' }, // how many nodes may connect in at once
    folder: { type: 'string' }, // where blocks are saved
    mine: { type: 'string' }, // the address that gets the rewards
    threads: { type: 'string', default: String(Math.max(1, availableParallelism() - 1)) }, // all cores but one
    faucet: { type: 'string' }, // a wallet file whose coins are given away
    site: { type: 'string' }, // a website that may read the API, like https://example.com
    plain: { type: 'boolean', default: false }, // log lines instead of the live screen when mining
    'randomx-helper': { type: 'string' }, // a RandomX helper built by hand, for a platform without a built-in one
  },
  });
  parsed.values.mine = addressFrom(parsed.positionals, { mine: parsed.values.mine, command: process.env.SPHRAGIS_COMMAND });
} catch (error) {
  console.error(optionProblem(error));
  process.exit(1);
}
const { values } = parsed;
const time = () => new Date().toTimeString().slice(0, 8);
const say = message => console.log(`${time()}  ${message}`);
const number = (name, text, max) => {
  if (!/^\d+$/.test(text) || Number(text) < 1 || Number(text) > max) throw new Error(`--${name} must be a number from 1 to ${max}.`);
  return Number(text);
};
const ask = async question => {
  const reader = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await reader.question(question)).trim().toLowerCase();
  reader.close();
  return answer === '' || answer.startsWith('y');
};

// No --mine in a terminal: offer to mine to the wallet, or to make one first.
async function offerWallet(network) {
  if (values.mine || values.faucet || process.env.SPHRAGIS_NO_OFFER || !process.stdin.isTTY || !process.stdout.isTTY || values.network === 'local') return;
  const file = resolve(process.env.SPHRAGIS_WALLET ?? 'wallet.json');
  if (existsSync(file)) {
    const { address } = readWallet(file);
    if (await ask(`Mine to your wallet ${address.slice(0, 10)}…${address.slice(-4)}? [Y/n] `)) values.mine = address;
    return;
  }
  console.log(guide(NETWORKS[network]) + '\n');
  if (!await ask('No address to mine to. Make a wallet now and mine to it? [Y/n] ')) return;
  const made = spawnSync(process.execPath, [join(import.meta.dirname, 'wallet.js'), 'new', '--file', file, '--network', network], { stdio: 'inherit' });
  if (made.status !== 0 || !existsSync(file)) throw new Error('No wallet was made, so the node starts without mining.');
  values.mine = readWallet(file).address;
  console.log('');
}

// Mining in a real terminal, the node draws the live screen (screen.js) and its messages go into the screen's log.
// With --plain, under systemd or piped into a file, it prints plain log lines instead.
let showScreen = false;
const early = []; // messages from before the screen is ready
let screen = null;
const log = message => {
  if (!showScreen) return say(message);
  if (screen) screen.nodeSays(message);
  else early.push(message);
};

let node = null;
let folder = null;
try {
  const network = Object.hasOwn(NETWORKS, values.network) && NETWORKS[values.network];
  if (!network) throw new Error(networkProblem(values.network));
  if (values.faucet && network.reserve) throw new Error(NO_FAUCET); // before its password is asked
  await offerWallet(values.network);
  if (values.mine) {
    try {
      decodeAddress(values.mine);
    } catch (error) {
      throw new Error(`The address ${process.env.SPHRAGIS_LAUNCHER ? 'after sphragis mine' : 'after --mine'} isn't right.\n${error.message}\nYour wallet shows yours: ${process.env.SPHRAGIS_LAUNCHER ? 'sphragis wallet address' : 'node wallet.js address'}`);
    }
  }
  for (const address of values.reserve) if (!isIP(address)) throw new Error('--reserve must be an IP address, like 203.0.113.7.');
  const seeds = SEEDS[values.network] ?? [];
  const peers = values.peer.length ? values.peer : seeds;
  // Nodes we connect to by IP address get a reserved place too, for when they connect to us.
  const reserve = [...values.reserve, ...peers.map(peer => readPeer(peer).host).filter(host => isIP(host) && host !== '127.0.0.1')];
  const port = number('port', values.port ?? String(network.port), 65535);
  const api = number('api', values.api ?? String(network.api), 65535);
  const threads = number('threads', values.threads, 64);
  const maxInbound = number('places', values.places, 1000);
  folder = values.folder ?? join(process.env.SPHRAGIS_DATA ?? join(import.meta.dirname, 'data'), `${values.network}-${port}`);
  showScreen = wantsScreen(values);
  if (showScreen) splash('Opening the chain…');
  node = await startNode({
    network, port, api, log,
    peers: peers.map(peer => readPeer(peer) && peer),
    seeds,
    folder,
    open: values.public,
    reserve,
    maxInbound,
    mine: values.mine,
    faucet: values.faucet && await openWallet(values.faucet),
    site: values.site,
    threads,
    randomxHelper: values['randomx-helper'] && resolve(values['randomx-helper']),
  });
  if (!showScreen) console.log(banner({ network, version: VERSION, address: values.mine, threads, port, api, folder, public: values.public }));
  log(`Running on ${network.name} at block ${node.chain.tip.height}. API on port ${api}.`);
  if (network.links === 'pq') log(`This node's identity: ${node.peers.identity.fingerprint}`);
  if (values.public) log(`Other nodes can connect on port ${port}. Open it in your router or firewall.`);
  else if (values.network !== 'local') log(`Outgoing connections only. To accept other nodes: --public, port ${port}.`);
  log(values.mine ? `Mining with ${threads} thread${threads === 1 ? '' : 's'}. Press Ctrl+C to stop.` : 'Press Ctrl+C to stop.');
  if (showScreen) {
    screen = await startScreen({ port: api, builtIn: true });
    early.splice(0).forEach(message => screen.nodeSays(message));
  }
  if (!showScreen) {
    // Without the live screen: one status line every 15 seconds, read from the node's own API.
    setInterval(async () => {
      try {
        const status = await (await fetch(`http://127.0.0.1:${api}/api/status`, { signal: AbortSignal.timeout(3000) })).json();
        console.log(statusLine(status));
      } catch {}
    }, 15_000).unref();
  }
  // No other node after a while: say why, if we can tell (no internet, or the seed node not answering).
  let told = false;
  setInterval(async () => {
    // Nothing left to dial: no --peer, or the only one turned out to be this node itself (the seed node's own case).
    if (node.peers.count > 0 || !node.peers.dials.size) return void (told = false);
    if (told) return;
    told = true;
    const host = readPeer(peers[0]).host;
    const online = isIP(host) || await lookup(host).then(() => true, () => false);
    log(online ? `${peers[0]} doesn't answer yet. The node keeps trying.` : `Can't find ${host}. Is this computer online? The node keeps trying.`);
  }, 20_000).unref();

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    screen?.close();
    screen = null;
    showScreen = false;
    await node.close();
    say(`Stopped. The chain is saved in ${folder}.`);
    process.exit(0);
  };
  process.once('SIGINT', stop).once('SIGTERM', stop);
} catch (error) {
  if (showScreen) leaveScreen();
  console.error(friendly(error));
  await node?.close().catch(() => {});
  process.exit(1);
}

// A crash after the start: put the terminal back, say what happened, and keep the saved chain.
const crashed = async error => {
  screen?.close();
  if (showScreen && !screen) leaveScreen();
  console.error(`\n${friendly(error)}\nThe chain is saved in ${folder}. Start the node again with the same command to continue.`);
  process.exit(2); // 2: it crashed while running (the sphragis launcher starts it again); 1: it couldn't start
};
process.on('uncaughtException', crashed).on('unhandledRejection', crashed);

function friendly(error) {
  if (error.code === 'EADDRINUSE') {
    const which = error.port ? `Port ${error.port}` : 'A port this node needs';
    return `${which} is already in use. Is another Sphragis node running on this computer? Stop it first, or choose other ports with --port and --api.`;
  }
  if (error.code === 'EACCES') return `No permission to use port ${error.port ?? ''}. Choose a port above 1024 with --port and --api.`;
  if (error.code === 'ENOSPC') return 'The disk is full, so the node can\'t save blocks. Free some space and start again.';
  return error.message;
}
