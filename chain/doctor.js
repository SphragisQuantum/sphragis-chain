// sphragis doctor: checks a node that's running and the computer it runs on, and says what's wrong in plain words.
// It only reads the node's local API, the free space of the data folder and, on pq networks, the node's identity.pem,
// so it never changes anything:
//   node doctor.js                  the node on this computer, API port 4310
//   node doctor.js --network local  a node of another network, on that network's API port
//   node doctor.js --api 4311       another port (or host:port)
//   node doctor.js --json           the same checks as JSON, for scripts
// Each check is PASS, WARN, FAIL or INFO. It exits with 1 when any check fails, so a script can act on it.
import { existsSync, readFileSync, statfsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { coins, rate, span } from './cli.js';
import { readIdentity } from './identity.js';
import { canEncrypt, needsMlKem } from './links.js';
import { builtInHelper } from './randomx.js';
import { NETWORKS, genesisOf, missingInputs, networkProblem, unbuiltKey } from './rules.js';
import { amber, bold, dim, green, red } from './style.js';

const GIB = 1024 ** 3;
export const DISK = { fail: 2 * GIB, warn: 10 * GIB }; // free space under the data folder
const FUTURE = 60; // seconds a newest block may be ahead of this computer's clock before the clock is the suspect
const QUIET_BLOCKS = 10; // no new block for this many block times: nobody may be mining, or the node is cut off
const RULES = { keyChange: 'key changes', keysOnce: 'short payments', replace: 'speed up and cancel' };

const older = (a, b) => { // whether version a is older than b, for plain x.y.z
  const [x, y] = [a, b].map(v => String(v).split(/[.-]/).slice(0, 3).map(Number));
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i];
  return false;
};
const gb = bytes => `${(bytes / GIB).toFixed(bytes < 10 * GIB ? 1 : 0)} GB`;

// The checks, from what the node and the computer report. Kept apart from the printing so the tests can feed it.
//   status, stats, info: the node's /api/status, /api/stats and /api/network, or null when it didn't answer
//   reserve: the node's /api/reserve, or null on a network without a reserve
//   disk: { folder, free } (free in bytes), or null when there's no data folder yet
//   helper: the RandomX helper of this install, as randomx.js builtInHelper() finds it
//   encrypts: whether this Node.js can encrypt links, as links.js canEncrypt() says
//   identity: on pq networks, the fingerprint in the node's identity.pem, null when there is none yet, or the Error reading it
//   networks: the networks this version knows (the tests add one)
// `port`: the port for other nodes of the network asked for, when the node's network isn't one this doctor knows.
export function diagnose({ api, status, stats, info, reserve, disk, helper, encrypts, identity, version, nodeJs, networks = NETWORKS, port = 4300, now = Date.now() }) {
  const checks = [];
  const add = (name, level, says) => checks.push({ name, level, says });
  const [major] = String(nodeJs).split('.').map(Number);
  add('Node.js', major >= 22 ? 'PASS' : 'FAIL', major >= 22 ? `Node.js ${nodeJs}.` : `Node.js ${nodeJs} is too old. Sphragis needs 22 or later, from nodejs.org.`);
  if (!disk) add('Disk', 'INFO', 'No data folder yet, so there is nothing to measure.');
  else {
    const level = disk.free < DISK.fail ? 'FAIL' : disk.free < DISK.warn ? 'WARN' : 'PASS';
    add('Disk', level, `${gb(disk.free)} free for ${disk.folder}.${level === 'PASS' ? '' : level === 'FAIL' ? ' The node can stop when the disk is full: free some space.' : ' The chain keeps growing: free some space soon.'}`);
  }
  if (!status) {
    add('Node', 'FAIL', `No node answers at ${api}. Start one with: sphragis node (or sphragis mine).`);
    return checks;
  }
  add('Node', 'PASS', `A node answers at ${api}${info?.version ? `, version ${info.version}` : ''}.`);
  if (info?.version && version && older(info.version, version)) add('Version', 'WARN', `The running node is ${info.version}, older than this install (${version}). Stop it and start it again to use the new one.`);

  const network = Object.values(networks).find(n => n.name === status.network);
  const unbuilt = network ? undefined : unbuiltKey(status.network);
  if (unbuilt) add('Network', 'WARN', `The node is on "${status.network}", whose inputs this copy doesn't have yet:\n${missingInputs(unbuilt).join('\n')}`);
  else if (!network) add('Network', 'WARN', `The node is on "${status.network}", a network this version doesn't know.`);
  else {
    add('Network', 'PASS', `${network.title} (${network.name}).`);
    if (status.genesis === undefined) add('Genesis', 'INFO', 'This node is too old to report its first block.');
    else if (status.genesis !== genesisOf(network)) add('Genesis', 'FAIL', `The node's first block isn't the ${network.name} one, so it is on another chain under the same name. Its data folder may be from an old test network: move that folder away and start the node again.`);
    else add('Genesis', 'PASS', 'Its first block matches this network.');
  }

  if (network?.pow === 'randomx') {
    if (status.randomxHelper) add('RandomX helper', 'WARN', `The node runs ${status.randomxHelper}, given with --randomx-helper. This version of Sphragis can't vouch for it.`);
    else if (helper?.state === 'ok') add('RandomX helper', 'PASS', `The helper for ${helper.platform} is the one this version was built with.`);
    else if (helper?.state === 'missing') add('RandomX helper', 'FAIL', `There is no RandomX helper for ${helper.platform} at ${helper.path}. ${helper.fix}, or name one with --randomx-helper <file>.`);
    else add('RandomX helper', 'FAIL', `The RandomX helper for ${helper?.platform} at ${helper?.path} is not the one this version was built with. ${helper?.fix ?? 'Install Sphragis again'}.`);
  }

  if (network?.links === 'pq') {
    add('Links', encrypts ? 'PASS' : 'FAIL', encrypts ? 'Encrypted with ML-KEM-768 and X25519; nodes sign with ML-DSA-65.' : needsMlKem(nodeJs));
    if (identity instanceof Error) add('Identity', 'FAIL', identity.message);
    else add('Identity', identity ? 'PASS' : 'INFO', identity ? `This node's identity: ${identity}` : 'No identity yet: it\'s made on first start.');
  }

  const missing = Object.keys(RULES).filter(name => status.features?.[name] !== true);
  add('Rules', missing.length ? 'WARN' : 'PASS', missing.length ? `This node doesn't take ${missing.map(m => RULES[m]).join(', ')}. Update it: curl -fsSL https://sphragis.sbs/install.sh | sh` : 'It follows all of the current rules.');

  if (stats?.time) {
    const age = Math.round(now / 1000 - stats.time), quiet = QUIET_BLOCKS * (network?.blockSeconds ?? 60);
    if (-age > FUTURE) add('Newest block', 'FAIL', `Block ${status.height} is dated ${span(-age)} ahead of this computer's clock. Check the clock and its time zone.`);
    else if (age > quiet) add('Newest block', 'WARN', `Block ${status.height} is ${span(age)} old. Nobody may be mining, or this node has lost the network.`);
    else add('Newest block', 'PASS', `Block ${status.height}, ${span(Math.max(age, 0))} ago.`);
  }

  if (status.synced === false) {
    const sync = status.sync && BigInt(status.sync.best || 0) > 0n ? Number((BigInt(status.sync.work) * 1000n) / BigInt(status.sync.best)) / 10 : null;
    add('Sync', 'WARN', `Still catching up${sync !== null ? ` (${sync}% of the work)` : ''}. Leave it running.`);
  } else add('Sync', 'PASS', 'Up to date with the nodes it knows.');

  const alone = network?.pauseAlone;
  if (!status.peers) add('Peers', alone ? 'WARN' : 'INFO', alone ? 'No other node is connected. Check the internet connection; it keeps trying seed.sphragis.sbs.' : 'No other node is connected, which is fine on a network of one computer.');
  else add('Peers', 'PASS', `${status.peers} other node${status.peers === 1 ? '' : 's'} connected.`);
  const open = network?.port ?? port;
  add('Open to others', 'INFO', status.public ? `Other computers may connect on port ${open}.` : `Only this node connects out. Start it with --public, and open port ${open}, to help the network more.`);

  if (reserve) {
    const { released, cap, blocksLeft, waiting } = reserve;
    const says = `${coins(released)} of ${coins(cap)} SPHR released; ${blocksLeft.toLocaleString('en-GB')} blocks left in the release window.`;
    // A change of signers decides who may release coins, so it should never come as a surprise.
    if (waiting) add('Reserve', 'WARN', `${says} A signer change is waiting: signer set ${waiting.set} takes effect at block ${waiting.takesEffect.toLocaleString('en-GB')}. Check that the signers announced it.`);
    else add('Reserve', 'PASS', says);
  }

  const m = status.mining;
  if (!m) add('Mining', 'INFO', 'This node doesn\'t mine.');
  else if (status.miningPaused) add('Mining', 'WARN', 'Mining is paused until another node connects, so blocks aren\'t wasted on a chain nobody sees.');
  else add('Mining', 'PASS', `Mining to ${m.address.slice(0, 10)}…${m.address.slice(-6)} at ${rate(m.hashrate ?? 0)} on ${m.threads} thread${m.threads === 1 ? '' : 's'}.`);
  return checks;
}

const MARK = { PASS: green('PASS'), WARN: amber('WARN'), FAIL: red('FAIL'), INFO: dim('INFO') };
export const report = checks => checks.map(c => `${MARK[c.level]}  ${bold(c.name.padEnd(14))} ${c.says}`).join('\n');

// The free space under a folder, or under the nearest one above it that exists.
function diskFor(folder) {
  for (let at = folder; ; at = dirname(at)) {
    if (existsSync(at)) {
      if (at !== folder) return null;
      const { bavail, bsize } = statfsSync(at);
      return { folder, free: Number(bavail) * Number(bsize) };
    }
    if (dirname(at) === at) return null;
  }
}

// The node's fingerprint from its identity.pem, read only: --folder may be the node's own folder or the data folder.
// shortcut: in the data folder it looks for <network>-<default port>, as the API doesn't say the node's port; add it to the status if other ports matter.
function identityIn(folder, status) {
  const key = Object.keys(NETWORKS).find(key => NETWORKS[key].name === status?.network);
  if (NETWORKS[key]?.links !== 'pq') return undefined;
  const own = existsSync(join(folder, 'identity.pem')) ? folder : join(folder, `${key}-${NETWORKS[key].port}`);
  try { return readIdentity(own)?.fingerprint ?? null; } catch (error) { return error; }
}

const read = async (base, path) => {
  try {
    const response = await fetch(`${base}/api/${path}`, { signal: AbortSignal.timeout(5000) });
    return response.ok ? await response.json() : null;
  } catch { return null; }
};

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) { // run, not imported by the tests
  const HELP = `sphragis doctor: checks the node on this computer and says what's wrong.

  sphragis doctor               the node on this computer (API port 4310)
  sphragis doctor --api 4311    another API port, or host:port
  sphragis doctor --network <name>   a node of another network, on its port
  sphragis doctor --json        the checks as JSON

It only reads; it never changes the node. It exits with 1 when a check fails.`;
  let values;
  try {
    ({ values } = parseArgs({ options: { help: { type: 'boolean', short: 'h', default: false }, api: { type: 'string' }, network: { type: 'string', default: 'testnet' }, json: { type: 'boolean', default: false }, folder: { type: 'string' } } }));
  } catch (error) {
    const unknown = String(error.message).match(/Unknown option '([^']+)'/);
    console.error(unknown ? `sphragis doctor doesn't know the option ${unknown[1]}. Run sphragis doctor --help to see the options.` : String(error.message));
    process.exit(1);
  }
  if (values.help) { console.log(HELP); process.exit(0); }
  if (!Object.hasOwn(NETWORKS, values.network)) { console.error(networkProblem(values.network)); process.exit(1); }
  values.api ??= `127.0.0.1:${NETWORKS[values.network].api}`;
  const api = /^\d+$/.test(values.api) ? `127.0.0.1:${values.api}` : values.api;
  const base = `http://${api}`;
  const [status, stats, info, reserve] = await Promise.all(['status', 'stats', 'network', 'reserve'].map(path => read(base, path)));
  const folder = values.folder ?? process.env.SPHRAGIS_DATA ?? join(import.meta.dirname, 'data');
  const version = JSON.parse(readFileSync(join(import.meta.dirname, 'package.json'), 'utf8')).version;
  const checks = diagnose({ api, status, stats, info, reserve, disk: diskFor(folder), helper: builtInHelper(), encrypts: canEncrypt(), identity: identityIn(folder, status), version, nodeJs: process.versions.node, port: NETWORKS[values.network].port });
  const failed = checks.some(c => c.level === 'FAIL');
  console.log(values.json ? JSON.stringify({ ok: !failed, checks }, null, 2) : report(checks));
  process.exit(failed ? 1 : 0);
}
