// The live mining screen. It only reads the node's local API, so the same screen works two ways:
//   built into start.js, when it mines in a real terminal (Ctrl+C then stops the node), and
//   in watch.js, for a node that's already running (Ctrl+C then stops only the screen).
// Piped into a file or a service log, watch.js prints one plain line for each block and event instead.
// Colour follows the terminal: full colour where it says so, 256 colours otherwise, none with NO_COLOR.
import { amber, bold, colours, cut, dim, green, light, lilac, pad, red, rule, tag, visible, white, width } from './style.js';

const COIN = 100_000_000n;
const out = process.stdout;
const QUIET = 20; // seconds after a node starts while its first peers connect: no "paused" alarm yet

// Whether start.js should draw the screen: in a real terminal, and not under systemd or asked for --plain. A node that
// doesn't mine gets it too, without the miner's part.
// A real terminal gets the screen. Under systemd the output is the journal, not a terminal, so isTTY already says no:
// INVOCATION_ID and JOURNAL_STREAM aren't checked, because a terminal opened from a systemd session inherits them.
export const wantsScreen = ({ plain }, env = process.env, stream = out) =>
  !plain && Boolean(stream.isTTY) && env.TERM !== 'dumb';

// Cuts a coloured line to a width without losing its colours (for a narrow window).
const fit = (text, size) => {
  if (width(text) <= size) return text;
  let shown = 0, result = '';
  for (const part of text.split(/(\x1b\[[0-9;]*m)/)) {
    if (/^\x1b\[/.test(part)) { result += part; continue; }
    for (const char of part) if (shown < size) { result += char; shown++; }
  }
  return result + (colours ? '\x1b[0m' : '');
};

// --- The mark and the name ---------------------------------------------------------------------------------------------
// The N is the same shape as on the website (a 7 by 7 grid), drawn two characters to a square.
const N_PATH = [[0, 0], [3, 0], [3, 3], [5, 3], [5, 6], [6, 6], [6, 0], [7, 0], [7, 7], [4, 7], [4, 4], [2, 4], [2, 1], [1, 1], [1, 7], [0, 7]];
const inside = (x, y) => {
  let hit = false;
  for (let i = 0, j = N_PATH.length - 1; i < N_PATH.length; j = i++) {
    const [xi, yi] = N_PATH[i], [xj, yj] = N_PATH[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) hit = !hit;
  }
  return hit;
};
const MARK = Array.from({ length: 7 }, (_, y) => Array.from({ length: 7 }, (_, x) => (inside(x + 0.5, y + 0.5) ? '██' : '  ')).join(''));
const LETTERS = {
  N: ['█▄  █', '█ ▀▄█', '█   █'],
  O: ['▄▀▀▀▄', '█   █', '▀▄▄▄▀'],
  S: ['▄▀▀▀▀', ' ▀▀▀▄', '▄▄▄▄▀'],
  T: ['▀▀█▀▀', '  █  ', '  █  '],
  R: ['█▀▀▀▄', '█▄▄▄▀', '█   █'],
  A: ['▄▀▀▀▄', '█▄▄▄█', '█   █'],
  P: ['█▀▀▀▄', '█▄▄▄▀', '█    '],
  H: ['█   █', '█▄▄▄█', '█   █'],
  G: ['▄▀▀▀▀', '█  ▄▄', '▀▄▄▄▀'],
  I: ['▀▀█▀▀', '  █  ', '▄▄█▄▄'],
};
const WORD = [0, 1, 2].map(row => [...'SPHRAGIS'].map(letter => LETTERS[letter][row]).join('  '));

// Shown by start.js straight away, while the node opens its saved chain, before the live screen can start.
export function splash(text) {
  const lines = MARK.map((row, i) => `  ${lilac(row)}${i >= 1 && i <= 3 ? `   ${bold(white(WORD[i - 1]))}` : ''}`);
  out.write(`\x1b[?1049h\x1b[?25l\x1b[2J\x1b[H${lines.join('\n')}\n\n  ${light('⠿')} ${text}\n`);
}
export const leaveScreen = () => out.write('\x1b[?25h\x1b[?1049l');

// --- Words for numbers -------------------------------------------------------------------------------------------------
const coins = units => {
  const value = BigInt(units ?? 0);
  const whole = value / COIN, rest = (value % COIN).toString().padStart(8, '0').replace(/0+$/, '');
  return `${whole.toLocaleString('en-GB')}${rest ? `.${rest.slice(0, 4)}` : ''}`;
};
const rate = perSecond => {
  if (!perSecond) return '0 H/s';
  const units = ['H/s', 'kH/s', 'MH/s', 'GH/s'];
  let value = perSecond, unit = 0;
  while (value >= 1000 && unit < units.length - 1) { value /= 1000; unit++; }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
};
const big = text => {
  const value = Number(text);
  return value >= 1e9 ? `${(value / 1e9).toFixed(2)} G` : value >= 1e6 ? `${(value / 1e6).toFixed(2)} M` : value >= 1e3 ? `${(value / 1e3).toFixed(2)} k` : String(value);
};
const span = seconds => {
  seconds = Math.max(0, Math.round(seconds));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ${String(Math.floor((seconds % 3600) / 60)).padStart(2, '0')}m`;
  return `${Math.floor(seconds / 86400)}d ${Math.floor((seconds % 86400) / 3600)}h`;
};
const stamp = (ms = Date.now()) => {
  const d = new Date(ms), two = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
};
const short = address => (address ? `${address.slice(0, 6)}…${address.slice(-4)}` : '');
const bytes = size => (size >= 1_000_000 ? `${(size / 1e6).toFixed(2)} MB` : size >= 1000 ? `${(size / 1000).toFixed(1)} KB` : `${size} B`);
const thousands = n => Number(n).toLocaleString('en-GB');
const BARS = '▁▂▃▄▅▆▇█';
const sparkline = values => {
  const top = Math.max(...values, 1);
  return values.map(value => BARS[Math.min(7, Math.round((value / top) * 7))]).join('');
};

// --- The screen --------------------------------------------------------------------------------------------------------
// host, port: the node's API. address: whose blocks to count, for a node older than 0.2.0-rc.2.
// builtIn: drawn by start.js, so Ctrl+C stops the node. frame/rows: draw one screen as text and return it.
export async function startScreen({ host = '127.0.0.1', port = 4310, address, plain = false, frame: frameWidth, rows: frameRows, builtIn = false }) {
  const BASE = `http://${host}:${port}/api/`;
  const live = Boolean(out.isTTY) && !plain && !frameWidth;
  const get = async path => {
    const response = await fetch(BASE + path, { signal: AbortSignal.timeout(4000) });
    if (!response.ok) throw new Error(`${path}: ${response.status}`);
    return response.json();
  };
  const state = { status: null, network: null, stats: null, blocks: [], account: null, error: null, log: [], arrived: 0, slide: 0, connected: null, rates: [] };
  const MAX_LOG = 300;

  // A node from before version 0.2.0-rc.2 doesn't say whether it mines; then --address stands in for it.
  const minerOf = s => s?.mining ?? (s && s.mining === undefined && address ? { address, old: true } : null);
  const mine = () => minerOf(state.status)?.address;
  const settling = s => s && (s.uptime ?? QUIET) < QUIET; // the node has only just started

  // The log: blocks and events, newest last. Piped, each one is printed as it comes.
  function note(kind, text, ms = Date.now()) {
    state.log.push({ kind, text, ms });
    if (state.log.length > MAX_LOG) state.log.shift();
    if (!live && !frameWidth) console.log(`${stamp(ms)}  ${visible(text)}`);
  }
  // Who mined a block: this node itself, another node paying the same address, or someone else.
  const whose = block => (block.thisNode ? 'node' : block.miner === mine() ? (minerOf(state.status)?.old ? 'node' : 'same') : 'other');
  function blockEntry(block) {
    const kind = whose(block);
    const tag = kind === 'node' ? bold(lilac('★ this node')) : kind === 'same' ? light('same address') : '';
    const who = `${kind === 'other' ? short(block.miner) : lilac(short(block.miner))} ${pad(tag, 12)}`;
    const text = `${light('■')} ${bold(`#${thousands(block.height)}`.padEnd(8))} ${dim(block.id.slice(0, 8))}  ${`${span(block.took ?? 0)}`.padStart(6)}  ${who}  ${`${block.payments} pay${block.payments === 1 ? ' ' : 's'}`.padStart(7)}  ${bytes(block.size).padStart(8)}`;
    return { kind, text, ms: block.time * 1000, height: block.height };
  }

  async function poll() {
    try {
      const status = await get('status');
      const before = state.status;
      state.status = status;
      if (state.connected === false) note('good', green('● Node answers again'));
      state.connected = true;
      state.error = null;
      if (!state.network) state.network = await get('network');
      const hashrate = minerOf(status)?.hashrate;
      if (hashrate !== undefined) state.rates = [...state.rates, hashrate].slice(-60);
      if (before) {
        if (status.peers > before.peers) note('good', green(`▲ Peer joined  (${status.peers} connected)`));
        if (status.peers < before.peers) note('warn', amber(`▼ Peer left  (${status.peers} connected)`));
        const paused = s => s.miningPaused && !settling(s) && Boolean(minerOf(s)); // a node that doesn't mine has nothing to pause
        if (paused(status) && !paused(before)) note('warn', amber('❚❚ Mining paused: no other node to talk to'));
        if (!status.miningPaused && paused(before)) note('good', green('▶ Mining again'));
        if (status.synced === true && before.synced === false) note('good', green('✓ Caught up with the network'));
        if (status.synced === false && before.synced === true) note('warn', amber('… Catching up: no other node for a while'));
      }
      if (!before || status.tip !== before.tip) {
        const blocks = status.height ? await get('blocks?limit=40') : [];
        const known = new Set(state.blocks.map(block => block.id));
        const lastHeight = state.blocks[0]?.height ?? 0;
        if (before && blocks.length && lastHeight && !known.has(blocks.find(block => block.height === lastHeight)?.id)) {
          note('event', light(`⇄ Switched to the network's heavier chain at block ${thousands(blocks[0].height)}`));
        }
        const fresh = (before ? blocks.filter(block => !known.has(block.id)) : blocks.slice(0, 30)).reverse();
        state.blocks = blocks;
        for (const block of fresh) {
          const entry = blockEntry(block);
          state.log.push(entry);
          if (!live && !frameWidth && before) console.log(`${stamp(entry.ms)}  ${visible(entry.text)}`);
        }
        state.log.sort((a, b) => a.ms - b.ms || (a.height ?? 0) - (b.height ?? 0));
        while (state.log.length > MAX_LOG) state.log.shift();
        if (before && fresh.length) {
          state.arrived = Date.now();
          state.slide = 1;
          const ours = fresh.filter(block => whose(block) === 'node');
          if (ours.length) note('yours', bold(lilac(`★ This node found block ${thousands(ours.at(-1).height)}`)));
        }
        state.stats = await get('stats');
        const who = mine();
        state.account = who && !status.mining?.earned ? await get(`accounts/${who}`).catch(() => null) : null;
      }
    } catch (error) {
      const lost = error.cause?.code === 'ECONNREFUSED' || error.name === 'TimeoutError';
      state.error = lost ? `No node answers at ${host}:${port}. Is it running?${builtIn ? '' : ' (--api picks another port)'}` : error.message;
      if (state.connected) note('bad', red(`✕ ${state.error}`));
      state.connected = false;
    }
  }

  // --- Drawing ---------------------------------------------------------------------------------------------------------
  const SPIN = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
  const HEX = '0123456789abcdef';
  let frame = 0;
  const blockTime = () => Number(state.network?.blockTime?.match(/\d+/)?.[0] ?? 60);

  function header(size) {
    const s = state.status;
    const words = [
      '',
      ...WORD.map(line => bold(white(line))),
      '',
      light('post-quantum proof of work  ·  two signatures'),
      `${state.network?.id ? `${tag(state.network.id)}  ` : ''}${dim(`${state.network?.id ?? 'sphragis'}  ·  node v${state.network?.version ?? '?'}  ·  up ${s ? span(s.uptime ?? 0) : '-'}`)}`,
    ];
    const side = size >= 64;
    const lines = [];
    for (let row = 0; row < 7; row++) lines.push(`  ${lilac(MARK[row])}${side ? `   ${cut(words[row] ?? '', size - 21)}` : ''}`);
    if (!side) lines.push('', ...words.filter(Boolean).map(line => `  ${cut(line, size - 2)}`));
    return lines;
  }

  // How long this node should take to find a block, at its share of the network's hashrate. Blocks come at random,
  // so it's an average, not a promise.
  function nextBlock(m) {
    const power = state.stats?.power ?? 0;
    if (!m?.hashrate || !power) return dim('-');
    const share = Math.min(1, m.hashrate / power);
    return `~${span(blockTime() / share)} ${dim(`(${share >= 0.995 ? '100' : (share * 100).toFixed(share < 0.1 ? 1 : 0)}% of network)`)}`;
  }

  // A node that doesn't mine: what it does for the network.
  function nodePairs(s) {
    const r = s.relayed;
    const status = !s.peers ? amber(settling(s) ? '… finding peers' : '… no peers yet') : s.synced === false ? amber('… catching up') : green('● synced');
    return [
      ['Height', bold(thousands(s.height))],
      ['Peers', s.peers ? String(s.peers) : amber('0')],
      ['Status', status],
      ['Uptime', span(s.uptime ?? 0)],
      ['Relayed', r ? `${bold(thousands(r.out))} ${dim('blocks sent')}  ${thousands(r.in)} ${dim('received')}` : dim('-')],
      ['Public', s.public ? green('yes, others can connect') : dim('no (--public opens it)')],
      ['Difficulty', big(s.difficulty)],
      ['Network', rate(state.stats?.power ?? 0)],
      ['Waiting', `${thousands(s.waiting ?? 0)} payment${s.waiting === 1 ? '' : 's'}`],
      ['Last block', state.blocks[0] ? `${span(Date.now() / 1000 - state.blocks[0].time)} ago` : dim('none yet')],
    ];
  }

  function panel(size) {
    const s = state.status;
    const m = minerOf(s);
    const status = s.miningPaused ? (settling(s) ? amber('… finding peers') : amber('❚❚ paused: no peers')) : s.synced === false ? amber('… catching up') : green('● synced');
    const account = state.account;
    const unlock = m?.nextUnlock;
    const known = m && !m.old;
    const pairs = !m ? nodePairs(s) : [
      ['Hashrate', known ? `${bold(rate(m.hashrate))} ${dim(`avg ${rate(m.average)}`)}` : dim(m ? 'after a node restart' : 'not mining')],
      ['Height', bold(thousands(s.height))],
      ['Uptime', span(s.uptime ?? 0)],
      ['Difficulty', big(s.difficulty)],
      ['Peers', s.peers ? String(s.peers) : amber('0')],
      ['Status', status],
      ['This node', known ? `${bold(lilac(`★ ${thousands(m.thisNode ?? 0)}`))} found` : m ? `${bold(String(account?.mined?.count ?? 0))} blocks` : dim('-')],
      ['Same address', known ? `${thousands(Math.max(0, m.blocks - (m.thisNode ?? 0)))} ${dim('by other nodes')}` : dim('-')],
      ['Next block', known ? nextBlock(m) : dim('-')],
      ['Earned', known ? `${coins(m.earned)} SPHR` : account ? dim(`balance ${coins(account.balance)}`) : dim('-')],
      ['Spendable', known ? `${bold(coins(m.spendable))} SPHR` : account ? `${coins(account.spendable)} SPHR` : dim('-')],
      ['Next unlock', unlock ? `+${coins(unlock.amount)} at #${thousands(unlock.at)} ${dim(`(in ${unlock.in})`)}` : dim(known ? 'nothing waiting' : '-')],
      ['Network', rate(state.stats?.power ?? 0)],
      ['Waiting', `${thousands(s.waiting ?? 0)} payment${s.waiting === 1 ? '' : 's'}`],
      ['Last block', state.blocks[0] ? `${span(Date.now() / 1000 - state.blocks[0].time)} ago` : dim('none yet')],
    ];
    const columns = size >= 110 ? 3 : 2;
    const cell = Math.floor((size - 4) / columns);
    const label = 14;
    const lines = [];
    for (let i = 0; i < pairs.length; i += columns) {
      lines.push('  ' + pairs.slice(i, i + columns).map(([name, value]) => pad(cut(`${dim(name.padEnd(label))}${value}`, cell - 2), cell)).join(''));
    }
    if (m) lines.push(`  ${dim('Address'.padEnd(label))}${size >= 94 ? m.address : short(m.address)}${m.threads ? dim(`   ·  ${m.threads} thread${m.threads === 1 ? '' : 's'}`) : ''}`);
    return lines;
  }

  // The last 30 minutes of hashrate, one bar a minute (from the node), with the last minute filled in as it goes.
  function graph(size) {
    const m = minerOf(state.status);
    if (!m || m.old) return [];
    const minutes = [...(m.history ?? []), m.hashrate ?? 0];
    const room = Math.max(10, size - 48);
    const each = Math.max(1, Math.min(3, Math.floor(room / 31))); // a bar a minute, wider on a wide screen
    const line = sparkline(minutes).split('').map(bar => bar.repeat(each)).join('').slice(-room);
    const peak = Math.max(...minutes);
    return [`  ${dim('Last 30 min'.padEnd(14))}${light(line)}  ${dim(`peak ${rate(peak)}`)}`];
  }

  // While the node downloads the chain: how much of the network's work it has, as a bar.
  function syncLine(size) {
    const s = state.status;
    const work = BigInt(s?.sync?.work ?? 0), best = BigInt(s?.sync?.best ?? 0);
    if (!s?.peers || !best || work * 1000n >= best * 999n) return null;
    const share = Number((work * 10000n) / best) / 10000;
    const bar = Math.max(10, Math.min(40, size - 52));
    const filled = Math.floor(share * bar);
    return `  ${light(SPIN[frame % SPIN.length])} ${bold('Syncing')}  ${lilac('█'.repeat(filled))}${dim('░'.repeat(bar - filled))}  ${bold(`${(share * 100).toFixed(1)}%`)}  ${dim(`block ${thousands(s.height)}`)}`;
  }

  function miningLine(size) {
    const s = state.status;
    const syncing = syncLine(size);
    if (syncing) return syncing;
    const m = minerOf(s);
    if (!m) return `  ${lilac(SPIN[frame % SPIN.length])} ${bold('Full node')}  ${dim('checks every block and payment, and passes them on to its peers')}`;
    if (s.miningPaused && settling(s)) return `  ${amber(SPIN[frame % SPIN.length])} ${bold('Finding peers')}  ${dim('mining starts as soon as another node connects')}`;
    if (s.miningPaused) return `  ${amber('❚❚')} ${bold('Mining paused')}  ${dim('no other node to talk to; it starts again by itself')}`;
    const since = state.blocks[0] ? Math.max(0, Date.now() / 1000 - state.blocks[0].time) : 0;
    const bar = Math.max(8, Math.min(32, size - 62));
    const filled = Math.min(bar - 1, Math.floor((since / blockTime()) * bar * 0.8)); // a guide, not a promise: blocks come at random
    const chisel = lilac('▓'.repeat(filled)) + light('▒') + dim('░'.repeat(Math.max(0, bar - filled - 1)));
    const hash = Array.from({ length: 12 }, () => HEX[Math.floor(Math.random() * 16)]).join('');
    return `  ${lilac(SPIN[frame % SPIN.length])} ${bold(`Mining #${thousands(s.height + 1)}`)}  ${chisel}  ${dim(`scrypt ${hash}`)}  ${dim(span(since))}`;
  }

  function chainLines(size) {
    const BOX = 16;
    const room = size - 2;
    const count = Math.max(1, Math.floor(room / BOX));
    const blocks = state.blocks.slice(0, count).reverse(); // oldest left, newest right
    if (!blocks.length) return [`  ${dim('No blocks yet.')}`];
    const rows = ['', '', '', '', ''];
    const kinds = [];
    blocks.forEach((block, index) => {
      const kind = whose(block);
      kinds.push(kind);
      const inner = [`#${block.height}`, kind === 'node' ? '★ this node' : kind === 'same' ? 'same address' : short(block.miner), `${block.payments} pay ${bytes(block.size)}`];
      rows[0] += ' ┌─────────────┐';
      for (let r = 0; r < 3; r++) rows[r + 1] += (r === 1 && index ? '─' : ' ') + '│' + ` ${inner[r]}`.slice(0, 13).padEnd(13) + '│';
      rows[4] += ' └─────────────┘';
    });
    // When a block arrives, the chain starts one box to the right and slides back into place.
    const shift = Math.round(state.slide * BOX);
    const fresh = state.arrived && Date.now() - state.arrived < 4000;
    const newestAt = rows[0].length - BOX + shift;
    return rows.map((row, r) => {
      const text = (' '.repeat(shift) + row).slice(0, room);
      return '  ' + [...text].map((char, column) => {
        if ('┌┐└┘│─'.includes(char)) return fresh && column >= newestAt ? light(char) : lilac(char);
        if (r === 2 && char === '★') return bold(lilac(char));
        return char;
      }).join('');
    });
  }

  function logLines(size, count) {
    const full = size >= 92;
    return state.log.slice(-count).map(({ text, ms }) => {
      const time = full ? stamp(ms) : stamp(ms).slice(11);
      return `  ${dim(time)}  ${cut(text, size - time.length - 6)}`;
    });
  }

  function draw(fixedWidth, fixedRows) {
    frame++;
    const columns = fixedWidth || out.columns || 80;
    const size = Math.max(50, Math.min(columns, 180));
    const tall = fixedRows || out.rows || 40;
    const top = [...header(size), ''];
    const mining = Boolean(minerOf(state.status));
    const foot = builtIn
      ? size >= 80 ? `Ctrl+C stops the node${mining ? ' and the miner' : ''}  ·  --plain shows log lines instead` : 'Ctrl+C stops the node'
      : size >= 80 ? `Reading ${host}:${port}  ·  Ctrl+C stops this screen, not the node` : 'Ctrl+C stops this screen';
    let lines;
    if (state.error && !state.status) lines = [...top, `  ${red('✕')} ${state.error}`];
    else if (!state.status) lines = [...top, `  ${dim('Connecting to the node…')}`];
    else {
      const body = [rule(mining ? 'MINER' : 'NODE', size), ...panel(size), ...graph(size), '', miningLine(size), ''];
      const withChain = tall - top.length - body.length >= 18;
      const chain = withChain ? [rule('CHAIN', size), ...chainLines(size), ''] : [];
      const room = Math.max(3, tall - top.length - body.length - chain.length - 4);
      lines = [...top, ...body, ...chain, rule('LOG', size), ...logLines(size, room)];
    }
    lines.push('', `  ${dim(cut(foot, size - 2))}`);
    if (fixedWidth) return lines.join('\n');
    // Only the lines that changed are written, in one go, inside a synchronised update where the terminal supports it,
    // so the screen doesn't flicker and costs little. Never wider than the window, so nothing wraps.
    const next = lines.slice(0, tall - 1).map(line => fit(line, columns));
    let text = '';
    next.forEach((line, row) => {
      if (line !== shown[row]) text += `\x1b[${row + 1};1H${line}\x1b[K`;
    });
    if (shown.length > next.length) text += `\x1b[${next.length + 1};1H\x1b[J`;
    if (text) out.write(`\x1b[?2026h${text}\x1b[?2026l`);
    shown = next;
    if (state.slide > 0) state.slide = Math.max(0, state.slide - 0.15);
  }
  let shown = []; // what's on the screen now, line by line

  // --- Start and stop --------------------------------------------------------------------------------------------------
  if (frameWidth) {
    await poll();
    return { text: draw(frameWidth, frameRows || 46) };
  }
  const timers = [];
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    timers.forEach(clearInterval);
    if (live) out.write('\x1b[?25h\x1b[?1049l'); // cursor back, normal screen back
  };
  // What the node itself says (built in): shown in the log, apart from what the screen already shows.
  const nodeSays = message => {
    if (/^(Mined block \d+|Mining\. Press Ctrl\+C|Running on |Press Ctrl\+C)/.test(message)) return;
    if (/^No peers, mining paused/.test(message) || /^Peers found/.test(message)) return; // the screen has its own events
    note('node', dim(`· ${message}`));
  };
  if (live) {
    out.write('\x1b[?1049h\x1b[?25l\x1b[2J'); // own screen, no cursor
    process.once('exit', close);
    out.on('resize', () => {
      if (closed) return;
      out.write('\x1b[2J');
      shown = [];
      draw(); // straight away, at the new size
    });
    await poll();
    draw();
    timers.push(setInterval(poll, 1000), setInterval(draw, 120));
  } else {
    await poll();
    if (state.error) console.error(state.error);
    else {
      const s = state.status;
      console.log(`${stamp()}  ${s.network}  block ${s.height}  peers ${s.peers}  ${s.miningPaused || !s.peers ? (settling(s) ? 'finding peers' : minerOf(s) ? 'mining paused: no peers' : 'no peers') : s.synced === false ? 'catching up' : 'synced'}`);
      for (const entry of state.log.slice(-5)) console.log(`${stamp(entry.ms)}  ${visible(entry.text)}`);
    }
    timers.push(setInterval(poll, 2000));
  }
  return { close, nodeSays };
}
