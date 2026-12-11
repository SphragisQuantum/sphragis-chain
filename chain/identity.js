// This node's identity and the identities it knows of others, kept in the data folder on networks that set links: 'pq'.
//   identity.pem       this node's ML-DSA-65 private key (PKCS#8 PEM, mode 0600), made on first start, never replaced
//   known-nodes.json   {"<peer key>": "<fingerprint>"}: what other nodes showed at their first link, or were pinned to
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeIdentity } from './links.js';
import { peerKey, readPeer } from './peers.js';

const unreadable = file => new Error(`Your node identity in ${file} can't be read. Restore it from a backup; deleting it gives this node a new identity, and nodes that pinned the old one will refuse it.`);

// The identity in the folder, or null when there is none yet. Never makes one (sphragis doctor uses this).
export function readIdentity(folder) {
  const file = join(folder, 'identity.pem');
  let pem;
  try {
    pem = readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error.code === 'EACCES' || error.code === 'EPERM') throw new Error(`This user has no permission to read the node identity in ${file}. Run this as the user that runs the node.`); // the key is fine: no advice to replace it
    throw unreadable(file);
  }
  try {
    return makeIdentity(pem);
  } catch {
    throw unreadable(file);
  }
}

// The identity in the folder, made and saved on first start.
export function loadIdentity(folder) {
  const found = readIdentity(folder);
  if (found) return found;
  const identity = makeIdentity();
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'identity.pem'), identity.pem, { mode: 0o600, flag: 'wx' }); // wx: never over another one
  return identity;
}

// The remembered identities, as Peers wants them: get answers undefined for a node it doesn't know.
export function knownNodes(folder) {
  const file = join(folder, 'known-nodes.json');
  let nodes = {};
  try {
    nodes = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') nodes = null;
  }
  if (!nodes || typeof nodes !== 'object' || Array.isArray(nodes) || !Object.values(nodes).every(fp => /^[0-9a-f]{64}$/.test(fp))) {
    throw new Error(`The node identities this node remembers, in ${file}, can't be read. Restore the file from a backup, or move it away: the node then remembers each node again at its next first link.`);
  }
  const known = new Map(Object.entries(nodes));
  return {
    get: key => known.get(key),
    set(key, fingerprint) {
      known.set(key, fingerprint);
      mkdirSync(folder, { recursive: true });
      writeFileSync(`${file}.tmp`, JSON.stringify(Object.fromEntries(known), null, 2) + '\n');
      renameSync(`${file}.tmp`, file); // a crash mid-write leaves the old file whole
    },
  };
}

// The start checks for identities in --peer and in a network's seed list. Throws with what to fix, or answers the peers
// to dial: a seed named in --peer without # gets the seed's identity, so the seeds are always pinned.
export function checkPeers(network, peers, seeds = []) {
  const pinned = peers.filter(peer => readPeer(String(peer)).fingerprint);
  if (network.links !== 'pq') {
    if (pinned.length) throw new Error('This network doesn\'t encrypt links, so a node identity after # can\'t be checked.');
    return peers;
  }
  for (const seed of seeds) if (!readPeer(seed).fingerprint) throw new Error(`The seed node ${seed} has no node identity after # in this release, so a link to it can't be checked. This release can't join ${network.name}.`);
  const pins = new Map();
  for (const peer of pinned) {
    const key = peerKey(peer), { fingerprint } = readPeer(String(peer));
    if (pins.has(key) && pins.get(key) !== fingerprint) throw new Error(`--peer ${key} is given with two different node identities. Keep only the one its owner confirmed.`);
    pins.set(key, fingerprint);
  }
  for (const seed of seeds) {
    const key = peerKey(seed), { fingerprint } = readPeer(seed);
    if (pins.has(key) && pins.get(key) !== fingerprint) throw new Error(`--peer ${key} is a seed node, given with another node identity than this release's. Leave out the # part to use the release's.`);
  }
  return peers.map(peer => readPeer(String(peer)).fingerprint ? peer : seeds.find(seed => peerKey(seed) === peerKey(peer)) ?? peer);
}
