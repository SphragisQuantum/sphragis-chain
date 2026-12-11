// Words for the command line: --help, the startup banner, the plain status line and the first-run guide.
// Printing only. Nothing here touches the chain. Colour comes from style.js, so NO_COLOR is respected.
import { NETWORKS } from './rules.js';
import { bold, dim, light, lilac } from './style.js';

// A network's name for people, from its id: the same names as the wallet's.
const PEOPLE = { 'sphragis-mainnet-1': 'Sphragis (mainnet)', 'sphragis-testnet-1': 'Testnet', 'sphragis-testnet-2': 'Rehearsal testnet' };
export const peopleName = network => PEOPLE[network.name] ?? network.title;
// The site of each public network: its API at <site>/api, its explorer at <site>/explorer.
export const PUBLIC_SITE = { 'sphragis-testnet-1': 'https://sphragis.sbs', 'sphragis-mainnet-1': 'https://mainnet.sphragis.sbs' };

// The --help of `network`, whose seed node is `seed`. The testnet's reads as it always has.
export const help = (network, seed) => `Sphragis miner and node, for ${network.name === 'sphragis-testnet-1' ? 'the Sphragis testnet (testnet software)' : `${peopleName(network)} (${network.name})`}.

Commands
  sphragis mine [0x...]     mine ${network.reserve ? 'SPHR' : 'testnet SPHR'} to an address, or to your wallet
                          (the first time, it offers to make a wallet)
  sphragis node             run a full node that helps the network, no mining
  sphragis wallet <cmd>     new, list, overview, balance, send, history ...
                          (sphragis wallet help lists them all)
  sphragis tx <id>          one payment, with both signatures checked
  sphragis watch            the live screen of a node that is already running
  sphragis doctor           check the node on this computer and say what's wrong
  sphragis identity         make or show this node's identity
  sphragis bridge scan      release proposals from the vault's deposits
  sphragis version          show the installed version
  sphragis help             show this text

Options for mine and node
  --threads <n>           mining threads (default: all cores but one)
  --plain                 log lines and a status line, no live screen
  --public                let other nodes connect in (open port ${network.port})
  --places <n>            how many nodes may connect in (default 64)
  --peer <host:port>      a node to join (default: ${seed ?? 'none'})
  --port <n>              port for other nodes (default ${network.port})
  --api <n>               local API port (default ${network.api})
  --folder <path>         where blocks are saved
  --network <name>        testnet (default), ${NETWORKS.mainnet ? 'mainnet, ' : ''}or local for one computer
  --randomx-helper <file> a RandomX helper built by hand (RandomX networks)
  --help, -h              show this text
  --version, -v           show the version

Examples
  sphragis wallet new
  sphragis mine --threads 1
  sphragis node --public --plain

Ctrl+C stops the node. The chain is saved, so the next start continues.`;
export const HELP = help(NETWORKS.testnet, 'seed.sphragis.sbs:4300');

export const banner = ({ network, version, address, threads, port, api, folder, public: open }) => [
  '',
  `  ${bold(lilac('SPHRAGIS'))}  ${dim(`miner and node v${version}`)}`,
  `  ${dim('Network'.padEnd(10))}${network.reserve ? `${peopleName(network)}  ${dim(network.name)}` : `${network.name} (test network)`}`,
  `  ${dim('Mining'.padEnd(10))}${address ? `${threads} thread${threads === 1 ? '' : 's'}` : 'off (full node only)'}`,
  ...(address ? [`  ${dim('Rewards'.padEnd(10))}${address}`] : []),
  `  ${dim('Ports'.padEnd(10))}nodes ${port}${open ? ' (public)' : ' (this computer only)'}, API ${api}`,
  `  ${dim('Data'.padEnd(10))}${folder}`,
  `  ${dim('Stop'.padEnd(10))}Ctrl+C`,
  '',
].join('\n');

export const span = seconds => {
  seconds = Math.max(0, Math.round(seconds));
  const h = Math.floor(seconds / 3600), m = Math.floor((seconds % 3600) / 60), s = seconds % 60;
  return h ? `${h}h${String(m).padStart(2, '0')}m` : m ? `${m}m${String(s).padStart(2, '0')}s` : `${s}s`;
};
export const rate = perSecond => {
  const units = ['H/s', 'kH/s', 'MH/s', 'GH/s'];
  let value = perSecond ?? 0, unit = 0;
  while (value >= 1000 && unit < units.length - 1) { value /= 1000; unit++; }
  return `${value < 10 && unit ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
};

// Testnet SPHR from base units (a string or number of 1/100,000,000 SPHR), with at most 2 decimals: 10, 0.25, 1,250.5.
const COIN = 100_000_000n;
export const coins = units => {
  const value = BigInt(units ?? 0), whole = value / COIN, cents = (value % COIN) / 1_000_000n;
  return `${whole.toLocaleString('en-GB')}${cents ? `.${String(cents).padStart(2, '0').replace(/0$/, '')}` : ''}`;
};

// One line from the node's /api/status, under 80 columns: the time, the block height and where the sync is, peers,
// hashrate, blocks this node found on the best chain and what the address earned, and uptime.
//   13:45:53  #1,204  synced  peers 3  98 H/s  found 2  earned 20 SPHR  up 1h02m
export const statusLine = (status, now = new Date()) => {
  const time = now.toTimeString().slice(0, 8);
  const m = status.mining;
  const work = status.sync && BigInt(status.sync.best || 0) > 0n ? Number((BigInt(status.sync.work) * 1000n) / BigInt(status.sync.best)) / 10 : null;
  const state = m && status.miningPaused ? 'mining paused, no peers'
    : !status.peers ? 'no peers yet'
    : status.synced === false ? `syncing${work !== null && work < 100 ? ` ${work < 10 ? work.toFixed(1) : Math.floor(work)}%` : ''}`
    : 'synced';
  const parts = [`#${Number(status.height ?? 0).toLocaleString('en-GB')}`, state, `peers ${status.peers ?? 0}`];
  if (m) parts.push(rate(m.hashrate), `found ${m.thisNode ?? 0}`, ...(m.earned !== undefined ? [`earned ${coins(m.earned)} SPHR`] : []));
  parts.push(`up ${span(status.uptime ?? 0)}`);
  return `${time}  ${light(parts.join('  '))}`;
};

export const guide = network => `First run: this will make a wallet for your ${network.reserve ? 'SPHR' : 'testnet SPHR'}.
  - Pick a password of at least 16 characters. A few random words are fine.
  - The password locks the wallet file on this computer. It cannot be reset.
  - You will see your 24 backup words once. Write them down and keep them private.
  - Treat the wallet like a real one: keep the words and password safe.`;

// The messages for a wrong command line, each with the fix.
export function optionProblem(error) {
  const text = String(error.message ?? error);
  const unknown = text.match(/Unknown option '([^']+)'/);
  if (unknown) return `sphragis doesn't know the option ${unknown[1]}. Run with --help to see the options.`;
  const missing = text.match(/Option '([^']+)' argument missing/);
  if (missing) return `The option ${missing[1].replace(/ <.*$/, '')} needs a value after it. Run with --help for examples.`;
  if (/Unexpected argument|positional/i.test(text)) return `${text.replace(/\.$/, '')}. To mine to an address use: sphragis mine 0x... (see --help).`;
  return text;
}

// The words after the options: at most one, an address to mine to. `sphragis mine --threads 1 0x...` works as well as
// `sphragis mine 0x... --threads 1`. A node started with `sphragis node` doesn't mine, so it takes none.
export function addressFrom(positionals, { mine, command } = {}) {
  if (!positionals.length) return mine;
  const [word, ...rest] = positionals;
  if (command === 'node') throw new Error(`sphragis node doesn't mine, so it takes no address (${short(word)}).\nTo mine, use: sphragis mine <address>`);
  if (rest.length || mine) throw new Error(`Give one address to mine to, not ${positionals.length + (mine ? 1 : 0)}. See --help.`);
  if (!/^0x/i.test(word)) throw new Error(`sphragis doesn't know "${word}". To mine to an address use: sphragis mine 0x... (see --help).`);
  return word;
}
const short = word => (word.length > 16 ? `${word.slice(0, 10)}...` : word);
