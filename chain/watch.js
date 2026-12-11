// Watches a node that's already running, with the live mining screen (screen.js). It only reads the node's local API,
// so it can be started and stopped at any time without touching the node:
//   node watch.js                      the node on this computer, API port 4310
//   node watch.js --api 4311           another port (or --api 127.0.0.1:4311)
//   node watch.js --network local      a node of another network, on that network's API port
//   node watch.js --plain              one plain line for each block and event (also when piped into a file)
//   node watch.js --address 0x...      whose blocks to count, for a node older than 0.2.0-rc.2
//   node watch.js --frame 80           one screen, 80 columns wide, then stop (to check how it looks)
// A node started with --mine in a real terminal shows this screen by itself; watch.js is for a second window or a
// node running as a service.
import { parseArgs } from 'node:util';
import { NETWORKS, networkProblem } from './rules.js';
import { startScreen } from './screen.js';

const HELP = `sphragis watch: the live screen of a Sphragis node that is already running.

  sphragis watch               the node on this computer (API port 4310)
  sphragis watch --api 4311    another API port, or host:port
  sphragis watch --network <name>   a node of another network, on its port
  sphragis watch --plain       one plain line for each block and event
  sphragis watch --address 0x...   whose blocks to count (older nodes)

It only reads the node's local API. Ctrl+C closes the screen, not the node.`;
let parsed;
try {
  parsed = parseArgs({
  options: {
    help: { type: 'boolean', short: 'h', default: false },
    api: { type: 'string' },
    network: { type: 'string', default: 'testnet' },
    address: { type: 'string' },
    plain: { type: 'boolean', default: false },
    frame: { type: 'string' },
    rows: { type: 'string' }, // with --frame: how tall the screen is
  },
  });
} catch (error) {
  const unknown = String(error.message).match(/Unknown option '([^']+)'/);
  console.error(unknown ? `sphragis watch doesn't know the option ${unknown[1]}. Run sphragis watch --help to see the options.` : String(error.message));
  process.exit(1);
}
const { values } = parsed;
if (values.help) { console.log(HELP); process.exit(0); }
if (!Object.hasOwn(NETWORKS, values.network)) { console.error(networkProblem(values.network)); process.exit(1); }
values.api ??= `127.0.0.1:${NETWORKS[values.network].api}`;
const [host, port] = /^\d+$/.test(values.api) ? ['127.0.0.1', values.api] : values.api.split(':');
if (!port || !/^[a-z0-9.-]+$/i.test(host)) {
  console.error('--api must be a port, like 4311, or host:port, like 127.0.0.1:4311.');
  process.exit(1);
}

const screen = await startScreen({ host, port, address: values.address, plain: values.plain, frame: Number(values.frame) || 0, rows: Number(values.rows) || 0 });
if (screen.text) {
  console.log(screen.text);
  process.exit(0);
}
const stop = () => {
  screen.close();
  process.exit(0);
};
process.once('SIGINT', stop).once('SIGTERM', stop);
