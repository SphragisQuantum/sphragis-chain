// The numbers every node must agree on. Changing one makes a different blockchain. Works in a browser too.
import { sha256 } from '../vendor/hashes/sha2.js';
import mainnetInputs from './networks/mainnet.js';
import rehearsalInputs from './networks/rehearsal.js';

export const COIN = 100_000_000n; // the smallest unit is 1 / 100,000,000 of a coin
export const REWARD = 10n * COIN; // the testnet's reward, every block: for testing only
export const REWARD_WAIT = 20; // blocks before a mining reward can be spent
export const MAX_BLOCK_SIZE = 4_000_000; // bytes: the biggest block any network allows (maxBlockSize), for message limits
export const MEDIAN_BLOCKS = 11; // a block must be later than the middle of this many
export const MAX_AHEAD = 10 * 60; // seconds a block's time may be ahead of the clock
export const DIFFICULTY_BLOCKS = 90; // mining difficulty follows the speed of this many blocks
export const SCRYPT = { N: 4096, r: 8, p: 1 };

// The lowest fee a node takes is priced by size: 0.0001 coins for each 1,000 bytes, rounded up to a whole unit.
// Every fee goes to the miner, and nothing is burned. Not a rule of blocks: it only keeps each node's queue fair.
export const FEE_PER_KB = 10_000n;
export const minFee = size => (BigInt(size) * FEE_PER_KB + 999n) / 1000n;

// Mining rewards. `first` halves every `halving` blocks (never, if 0). Once the halved reward would be below
// `tail`, every block pays `tail` forever.
export const FLAT_REWARD = { first: REWARD, halving: 0, tail: 0n }; // the testnet: 10 coins a block, always
// Mainnet, decided 5 December 2026: about 500 million coins from halvings every 4 years of 60-second blocks, then a
// tail of 2 coins a block (about 1 million a year). The halvings reach 2 coins in their seventh era, after about
// 492 million coins, and the tail takes over there. 118.91171993 coins = 500 million / (2 x 2,102,400).
export const MAINNET_REWARD = { first: 500_000_000n * COIN / (2n * 2_102_400n), halving: 2_102_400, tail: 2n * COIN };

export function rewardAt({ reward = FLAT_REWARD }, height) {
  if (height < 1) return 0n;
  if (!reward.halving) return reward.first;
  const era = Math.floor((height - 1) / reward.halving);
  const halved = era >= 64 ? 0n : reward.first >> BigInt(era);
  return halved < reward.tail ? reward.tail : halved;
}

// After the release window, each of the next `spread` blocks also pays its miner an equal share of the reserve's
// rest, `released` being every coin released on the block's chain. Units lost to rounding are never created.
export function restShare({ reserve }, height, released) {
  if (!reserve || height <= reserve.window || height > reserve.window + reserve.spread) return 0n;
  return (reserve.cap - released) / BigInt(reserve.spread);
}

// Every reward from block 1 to `height`, worked out one halving era at a time, with the rest shares.
export function mined(network, height, released = 0n) {
  const { halving } = network.reward ?? FLAT_REWARD;
  const { window = 0, spread = 0 } = network.reserve ?? {};
  let total = restShare(network, window + 1, released) * BigInt(Math.max(0, Math.min(spread, height - window)));
  if (!halving) return total + rewardAt(network, 1) * BigInt(Math.max(0, height));
  for (let start = 1; start <= height; start += halving) total += rewardAt(network, start) * BigInt(Math.min(halving, height - start + 1));
  return total;
}

// `startWork` is how many tries a block takes at first, on average. It never gets easier than that.
// `port` and `api` are where a node listens unless told otherwise. They aren't rules: nodes may use any port.
// `maxReorg`: a node never rewrites more than this many of its own blocks, even for a branch with more work. This
// stops a private miner from reversing a payment with that many blocks on top. The cost: if the network splits for
// longer than this, the sides don't join by themselves, and node operators must choose one (delete the other's data).
// The limit only applies once the node has caught up (`synced`), so a new node can't be locked onto a short fake
// chain from the start: its newest block must be less than `syncedAge` seconds old and its chain must have at least
// `minWork` (raised in later versions, like a checkpoint, as the real chain grows). A node that had no other node to
// talk to for a while doesn't count as caught up either, until it has caught up with them again (peers.js).
// `pauseAlone`: miners stop while their node has no other node to talk to, so they don't build a branch of their own.
// `checkpoints`: blocks every node of this version agrees on, as { height: id }. A node never takes another block at
// one of these heights, and never leaves a checkpoint block it has, however much work another branch shows. So the
// chain up to the newest checkpoint can't be rewritten by anyone, also not for a node that is new or was cut off.
// They are not part of the genesis: a later version adds newer ones as the chain grows.
// `reserve`: coins no one mined, released by 3 of 5 signers (see MAINNET_RESERVE); none if not set.
// `blockSizes`: the largest block in bytes, as [from height, bytes] in order of height (maxBlockSize).
// `links`: 'plain', or 'pq' for links between nodes encrypted with ML-KEM-768 and X25519 (links.js). Not part of the
// genesis: it isn't consensus, two nodes that disagree simply can't talk.
// `pow`: the proof of work, 'scrypt' or 'randomx'. RandomX hashes with a key, the id of a block that changes every
// `randomx.epoch` blocks and is used only `randomx.lag` blocks later, so nodes can prepare for it (randomxKeyHeight).
export const makeNetwork = (title, name, blockSeconds, startWork, startTime, { port = 4300, api = 4310, reward = FLAT_REWARD, maxReorg = 6, syncedAge = 24 * 60 * 60, minWork = 0n, pauseAlone = false, checkpoints = {}, pow = 'scrypt', randomx = { epoch: 2048, lag: 64 }, reserve, blockSizes = BLOCK_SIZES, links = 'plain' } = {}) => withGenesis({
  title, // for people
  name, // part of every signature
  blockSeconds,
  easiest: 2n ** 256n / startWork - 1n,
  startTime, // no block can be older than this
  port,
  api,
  reward,
  maxReorg,
  syncedAge,
  minWork,
  pauseAlone,
  checkpoints,
  pow,
  randomx,
  reserve,
  blockSizes,
  links,
});
const withGenesis = network => Object.assign(network, { genesis: genesisFor(network) });

// Mainnet's reserve. `cap` coins in all, released only in blocks 1 to `window`, at most `daily` in any `dailyBlocks`
// blocks in a row. What is left after the window is added to the rewards of the `spread` blocks after it. A change
// of signers takes effect `delay` blocks after its block. Mainnet adds its 5 signers' public keys as `signers`.
export const MAINNET_RESERVE = { cap: 500_000_000n * COIN, daily: 2_000_000n * COIN, dailyBlocks: 1440, window: 1_051_200, delay: 1440, spread: 2_102_400 };
// Blocks grow by height: 1 MB for the first year of 60-second blocks, 2 MB the second, then 4 MB.
export const MAINNET_BLOCK_SIZES = [[1, 1_000_000], [525_601, 2_000_000], [1_051_201, 4_000_000]];
const BLOCK_SIZES = [[1, 1_000_000]];

// The largest block allowed at `height`, in bytes.
export const maxBlockSize = ({ blockSizes = BLOCK_SIZES }, height) => (blockSizes.findLast(([from]) => from <= height) ?? blockSizes[0])[1];
// The largest block the network ever allows.
export const largestBlockSize = ({ blockSizes = BLOCK_SIZES }) => Math.max(...blockSizes.map(([, bytes]) => bytes));
const scheduleText = blockSizes => blockSizes.map(([from, bytes]) => `${from}:${bytes}`).join(',');

const START = Date.UTC(2026, 11, 3) / 1000;

// The genesis id commits to every consensus setting of the network, so two networks that differ in any of them
// can't share a genesis, and nothing signed on one is valid on the other.
// Each setting added later is added only when a network uses it, so older networks keep their genesis ids.
export const genesisFor = network => hex(sha256(new TextEncoder().encode(genesisSettings(network))));
// The text the genesis id is the SHA-256 of.
export function genesisSettings({ name, blockSeconds, easiest, startTime, reward = FLAT_REWARD, pow = 'scrypt', randomx, reserve, blockSizes = BLOCK_SIZES }) {
  let settings = `Sphragis genesis v1\n${name}\n${blockSeconds}\n${easiest}\n${startTime}\n${reward.first}\n${reward.halving}\n${reward.tail}`;
  if (pow === 'randomx') settings += `\nrandomx\n${randomx.epoch}\n${randomx.lag}`;
  if (reserve) {
    const { cap, daily, dailyBlocks, window, delay, spread, signers } = reserve;
    // the keys are written one after another, so their number and sizes must be fixed to read them back one way only
    if (signers?.length !== 5 || !signers.every(({ lattice, hash }) => lattice?.length === 1952 && hash?.length === 32)) {
      throw new Error('A reserve needs 5 signers, each with a 1,952-byte ML-DSA key and a 32-byte SLH-DSA key.');
    }
    settings += `\nreserve\n${cap}\n${daily}\n${dailyBlocks}\n${window}\n${delay}\n${spread}\n${signers.map(signerKeyHex).join('')}`;
  }
  if (scheduleText(blockSizes) !== scheduleText(BLOCK_SIZES)) settings += `\nblocks\n${scheduleText(blockSizes)}`;
  return settings;
}
const hex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');

// A reserve signer's key as text: the hex of the 1,952-byte ML-DSA public key, then of the 32-byte SLH-DSA one.
export const signerKeyHex = ({ lattice, hash }) => hex(lattice) + hex(hash);
export function parseSignerKey(text) {
  if (!/^[0-9a-f]{3968}$/.test(text)) throw new Error('A signer key is 3,968 lower-case hex characters (0-9, a-f), as sphragis signer key prints it.');
  const bytes = Uint8Array.from(text.match(/../g), pair => parseInt(pair, 16));
  return { lattice: bytes.subarray(0, 1952), hash: bytes.subarray(1952) };
}

// The height of the block whose id is the RandomX key for a block at `height`; 0 means the genesis.
export function randomxKeyHeight({ randomx }, height) {
  const { epoch, lag } = randomx;
  return height <= epoch + lag ? 0 : Math.floor((height - lag - 1) / epoch) * epoch;
}

// How long a payment stays valid by default: about a day of blocks. After that it can't go into any block.
export const expiryFrom = (network, height) => height + Math.ceil((24 * 60 * 60) / network.blockSeconds);

// Checkpoints and minimum work of the public testnet: none yet, as the chain starts from its genesis. Add blocks here
// (and its total work at the newest one) once the chain has grown, as { height: id }.
const TESTNET_CHECKPOINTS = {};
const TESTNET_MIN_WORK = 0n;

// The mainnet and its rehearsal, decided in docs/mainnet-plan.md: the same rules, their own ports and signers. Each is
// built only from complete inputs in networks/<key>.js (5 signer keys, the start time, the seed's identity), which only
// the owner can give. startWork 1,200,000: about ten computers at 2,000 RandomX hashes a second.
const OWNED = {
  mainnet: { title: 'Sphragis', name: 'sphragis-mainnet-1', port: 4400, api: 4410, inputs: mainnetInputs },
  rehearsal: { title: 'Sphragis rehearsal', name: 'sphragis-testnet-2', port: 4600, api: 4610, inputs: rehearsalInputs },
};

// What `key`'s inputs still lack, in plain words; empty when they are complete.
export function missingInputs(key, inputs = OWNED[key].inputs) {
  const { signers, start, seed } = inputs ?? {};
  const where = `node/chain/networks/${key}.js`;
  const missing = [];
  if (!Array.isArray(signers) || signers.length !== 5) {
    missing.push(`${where} has ${Array.isArray(signers) ? signers.length : 'no'} signer keys; it needs the 5 reserve signers' keys, from sphragis signer key (docs/launch.md, step "The signers' keys").`);
  } else {
    const bad = signers.findIndex(key => !/^[0-9a-f]{3968}$/.test(key));
    // the same wallet twice, or two signers sharing either key, would let fewer than 3 people sign
    const shares = (a, b) => a.slice(0, 3904) === b.slice(0, 3904) || a.slice(3904) === b.slice(3904);
    const pair = bad < 0 && signers.flatMap((key, j) => signers.slice(0, j).flatMap((other, i) => (shares(other, key) ? [[i, j]] : [])))[0];
    if (bad >= 0) missing.push(`Signer key ${bad + 1} in ${where} isn't 3,968 lower-case hex characters, as sphragis signer key prints it (docs/launch.md, step "The signers' keys").`);
    else if (pair) missing.push(`Signer keys ${pair[0] + 1} and ${pair[1] + 1} in ${where} are the same or share a key; the 5 signers must be 5 different wallets (docs/launch.md, step "The signers' keys").`);
  }
  if (start === null || start === undefined) missing.push(`${where} has no start time; it needs the launch time in Unix seconds (docs/launch.md, step "The start time").`);
  else if (Number.isSafeInteger(start) && start >= 1e12 && start < 1e13) missing.push(`The start time in ${where} looks like milliseconds; it must be Unix seconds, 10 digits (docs/launch.md, step "The start time").`);
  else if (!Number.isSafeInteger(start) || start < 1e9 || start >= 1e10) missing.push(`The start time in ${where} isn't a Unix time in seconds (10 digits) (docs/launch.md, step "The start time").`);
  if (seed === null || seed === undefined) missing.push(`${where} has no seed identity; it needs the 64 hex characters of the seed node's fingerprint (docs/launch.md, step "The seed's identity").`);
  else if (typeof seed === 'string' && /^[0-9a-f]{64}$/i.test(seed) && !/^[0-9a-f]{64}$/.test(seed)) missing.push(`The seed's identity in ${where} must be in lower case (docs/launch.md, step "The seed's identity").`);
  else if (!/^[0-9a-f]{64}$/.test(seed)) missing.push(`The seed's identity in ${where} isn't a 64-digit lower-case fingerprint (docs/launch.md, step "The seed's identity").`);
  return missing;
}

// The network `key` (mainnet or rehearsal) from its inputs; throws, saying what is missing, if they aren't complete.
export function buildNetwork(key, inputs) {
  const missing = missingInputs(key, inputs);
  if (missing.length) throw new Error(missing.join('\n'));
  const { title, name, port, api } = OWNED[key];
  return makeNetwork(title, name, 60, 1_200_000n, inputs.start, {
    reward: MAINNET_REWARD, pow: 'randomx', randomx: { epoch: 2048, lag: 64 },
    reserve: { ...MAINNET_RESERVE, signers: inputs.signers.map(parseSignerKey) }, blockSizes: MAINNET_BLOCK_SIZES,
    links: 'pq', port, api, maxReorg: 6, pauseAlone: true, minWork: 0n, checkpoints: {},
  });
}
const built = Object.fromEntries(Object.keys(OWNED).filter(key => !missingInputs(key).length).map(key => [key, buildNetwork(key, OWNED[key].inputs)]));

// Why `--network <key>` can't be used: what mainnet or the rehearsal still lacks, or else the networks there are.
export const networkProblem = key => (Object.hasOwn(OWNED, key) && missingInputs(key).length
  ? `${OWNED[key].name} can't run yet:\n${missingInputs(key).join('\n')}`
  : `--network must be one of: ${Object.keys(NETWORKS).join(', ')}.${waiting().length ? ` ${waiting().join(' and ')} ${waiting().length === 1 ? 'waits for its' : 'wait for their'} inputs (node/chain/networks/<name>.js).` : ''}`);
const waiting = () => Object.keys(OWNED).filter(key => !Object.hasOwn(NETWORKS, key));
// The key (mainnet or rehearsal) of a network name whose inputs aren't complete, for saying what is missing.
export const unbuiltKey = name => Object.keys(OWNED).find(key => OWNED[key].name === name && !Object.hasOwn(NETWORKS, key));

export const NETWORKS = {
  testnet: makeNetwork('Sphragis testnet', 'sphragis-testnet-1', 60, 2048n, START, { pauseAlone: true, checkpoints: TESTNET_CHECKPOINTS, minWork: TESTNET_MIN_WORK }), // the public test network: see docs/testnet.md
  local: makeNetwork('Sphragis on this computer', 'sphragis-local', 5, 100n, START), // quick blocks, for trying it on one computer
  instant: makeNetwork('Sphragis test', 'sphragis-instant', 60, 1n, START), // for the automatic tests
  // epoch 16 and lag 4 (a plan choice, not in the spec) let tests cross key changes in seconds
  randomxLocal: makeNetwork('Sphragis RandomX on this computer', 'sphragis-randomx-local', 5, 1n, START, { pow: 'randomx', randomx: { epoch: 16, lag: 4 }, port: 4500, api: 4510 }),
  ...built, // mainnet and rehearsal, once their inputs are complete
};

// The genesis id of a network, also when only its name is known (as in the wallet and explorer).
export function genesisOf(network) {
  if (network.genesis) return network.genesis;
  const known = Object.values(NETWORKS).find(({ name }) => name === network.name);
  if (!known) throw new Error(`Unknown network: ${network.name}.`);
  return known.genesis;
}
