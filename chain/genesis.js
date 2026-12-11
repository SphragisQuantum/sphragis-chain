// Prints a network's genesis: its name, the settings its genesis id covers, and the id. Launch day publishes this.
// node genesis.js <network>   (mainnet, rehearsal, testnet, ...). Says what is missing, and exits 1, if it can't.
import { genesisSettings, NETWORKS, networkProblem } from './rules.js';

const NAMES = ['mainnet', 'rehearsal'];

const key = process.argv[2];
const network = Object.hasOwn(NETWORKS, key ?? '') && NETWORKS[key];
if (!network) {
  console.error(NAMES.includes(key) ? networkProblem(key) : `Usage: node genesis.js <network>, where <network> is one of: ${[...new Set([...Object.keys(NETWORKS), ...NAMES])].join(', ')}.`);
  process.exit(1);
}
console.log(`${network.title} (${network.name})\n\nSettings:\n${genesisSettings(network)}\n\nGenesis id: ${network.genesis}`);
