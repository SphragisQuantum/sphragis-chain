// Puts the parts together: blockchain, queue, saved blocks, other nodes and, if asked, a miner.
import { startApi } from './api.js';
import { Chain } from './chain.js';
import { Faucet, NO_FAUCET } from './faucet.js';
import { checkPeers, knownNodes, loadIdentity } from './identity.js';
import { canEncrypt as linksWork, needsMlKem } from './links.js';
import { Miner } from './miner.js';
import { Peers } from './peers.js';
import { Queue } from './queue.js';
import { RandomX } from './randomx.js';
import { openStore } from './store.js';

// `randomxHelper`: a RandomX helper file to run instead of the built-in one (--randomx-helper).
// `canEncrypt`: links.js canEncrypt, replaceable so the tests can play a Node.js without ML-KEM.
// `seeds`: the network's seed nodes in this release (start-node.js SEEDS), checked for a pinned identity on pq networks.
export async function startNode({ network, folder, port, api, site, peers = [], seeds, mine, threads, faucet, randomxHelper, log = () => {}, canEncrypt = linksWork, ...options }) {
  if (faucet && network.reserve) throw new Error(NO_FAUCET);
  peers = checkPeers(network, peers, seeds);
  if (network.links === 'pq' && !canEncrypt()) throw new Error(needsMlKem(process.versions.node));
  // Before the store opens, so a corrupt identity.pem or known-nodes.json stops the start with nothing else touched.
  // The tests may hand in their own.
  if (network.links === 'pq') {
    options.identity ??= loadIdentity(folder);
    options.known ??= knownNodes(folder);
  }
  const randomx = network.pow === 'randomx' ? await RandomX.start({ file: randomxHelper, log }) : undefined;
  let store, chain;
  try {
    store = stopOnError(openStore(folder));
    chain = new Chain({ network, store, randomx });
  } catch (error) {
    store?.close();
    await randomx?.close();
    throw error;
  }
  const queue = new Queue(chain);
  // Adds a payment to the queue and passes it on. Throws Refused if something is wrong with it.
  const submit = (bytes, from) => {
    const payment = queue.add(bytes);
    talk.sharePayment(payment, from);
    return payment;
  };
  const talk = new Peers({ chain, queue, submit, port, peers, log, onPeers: () => node.miner?.update(), ...options });
  // On a public network, mining waits while this node has no other node to talk to (rules.js `pauseAlone`).
  const paused = () => Boolean(network.pauseAlone) && talk.count === 0;
  const node = { chain, queue, peers: talk, submit, paused, randomxHelper, started: Date.now() };
  if (faucet) node.faucet = new Faucet({ chain, queue, submit, keys: faucet });
  chain.onChange = ({ returned }) => {
    for (const payment of queue.refresh(returned)) talk.sharePayment(payment);
    talk.announce();
    node.miner?.update();
  };
  node.close = async () => {
    await node.closeApi?.();
    await node.miner?.close();
    await talk.close();
    await randomx?.close();
    store.close();
  };
  try {
    await talk.start();
    if (api) node.closeApi = await startApi(node, api, site);
  } catch (error) {
    await node.close();
    throw error;
  }
  if (mine) node.miner = new Miner({ chain, queue, address: mine, threads, log, paused, behind: () => talk.behind() });
  return node;
}

// If the disk is full or broken, what's in memory may no longer match what's saved. Stopping is the only
// safe answer: the next start works everything out again from the saved blocks.
function stopOnError(store) {
  const guard = action => (...values) => {
    try {
      return action(...values);
    } catch (error) {
      process.nextTick(() => { throw error; });
      throw error;
    }
  };
  return { ...store, append: guard(store.append), read: guard(store.read) };
}
