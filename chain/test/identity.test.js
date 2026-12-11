// identity.pem and known-nodes.json in the data folder, and the start checks for node identities.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkPeers, knownNodes, loadIdentity, readIdentity } from '../identity.js';
import { canEncrypt } from '../links.js';
import { startNode } from '../node.js';
import { network } from './helpers.js';

const skip = !canEncrypt() && 'this Node.js has no ML-KEM-768 or ML-DSA-65';
const fp = letter => letter.repeat(64);
const temp = t => {
  const folder = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
};

test('an identity is made once and kept', { skip }, t => {
  const folder = temp(t);
  assert.equal(readIdentity(folder), null, 'reading never makes one');
  assert.equal(existsSync(join(folder, 'identity.pem')), false);
  const first = loadIdentity(folder);
  assert.match(first.fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(loadIdentity(folder).fingerprint, first.fingerprint);
  assert.equal(readIdentity(folder).fingerprint, first.fingerprint);
  if (process.platform !== 'win32') assert.equal(statSync(join(folder, 'identity.pem')).mode & 0o777, 0o600);
});

test('a corrupt identity.pem stops with the message', { skip }, t => {
  const folder = temp(t);
  const file = join(folder, 'identity.pem');
  writeFileSync(file, 'not a key');
  const message = `Your node identity in ${file} can't be read. Restore it from a backup; deleting it gives this node a new identity, and nodes that pinned the old one will refuse it.`;
  assert.throws(() => loadIdentity(folder), { message });
  assert.throws(() => readIdentity(folder), { message });
});

test('known nodes survive a reload', t => {
  const folder = temp(t);
  const known = knownNodes(folder);
  assert.equal(known.get('a.example:4300'), undefined, 'an unknown peer is undefined, not null');
  known.set('a.example:4300', fp('a'));
  assert.equal(knownNodes(folder).get('a.example:4300'), fp('a'));
});

test('a corrupt known-nodes.json throws naming the file', t => {
  const folder = temp(t);
  const file = join(folder, 'known-nodes.json');
  for (const text of ['{', '[]', '{"a.example:4300": 7}']) {
    writeFileSync(file, text);
    assert.throws(() => knownNodes(folder), error => error.message.includes(file));
  }
});

test('set leaves no temp file behind', t => {
  const folder = temp(t);
  knownNodes(folder).set('a.example:4300', fp('b'));
  assert.deepEqual(readdirSync(folder), ['known-nodes.json']);
});

test('startNode on a pq network keeps its identity in the data folder and gives it to Peers', { skip }, async t => {
  const folder = temp(t);
  const node = await startNode({ network: { ...network, links: 'pq' }, folder, port: 4306 });
  await node.close();
  assert.equal(node.peers.identity.fingerprint, readIdentity(folder).fingerprint);
  node.peers.known.set('a.example:4300', fp('c'));
  assert.equal(knownNodes(folder).get('a.example:4300'), fp('c'), 'Peers remembers into known-nodes.json');
});

test('a plain network writes neither file and refuses a # in --peer', async t => {
  const folder = temp(t);
  const node = await startNode({ network, folder, port: 4306 });
  await node.close();
  assert.equal(existsSync(join(folder, 'identity.pem')), false);
  assert.equal(existsSync(join(folder, 'known-nodes.json')), false);
  await assert.rejects(startNode({ network, folder, port: 4306, peers: [`a.example:4300#${fp('a')}`] }),
    { message: 'This network doesn\'t encrypt links, so a node identity after # can\'t be checked.' });
});

test('a pq network refuses a seed without an identity, and two identities for one peer', { skip }, async t => {
  const folder = temp(t);
  const pq = { ...network, links: 'pq' };
  await assert.rejects(startNode({ network: pq, folder, port: 4306, seeds: ['seed.example:4300'] }), /seed\.example:4300/);
  await assert.rejects(startNode({ network: pq, folder, port: 4306, peers: [`h.example:1#${fp('a')}`, `H.example:1#${fp('b')}`] }), /h\.example:1/);
  assert.equal(existsSync(join(folder, 'identity.pem')), false, 'refused before anything is written');
});

test('an identity.pem this user may not read: run as the node\'s user, no advice to restore or delete it', { skip: skip || (process.getuid?.() === 0 && 'root reads any file') }, t => {
  const folder = temp(t);
  const file = join(folder, 'identity.pem');
  loadIdentity(folder);
  chmodSync(file, 0o000);
  assert.throws(() => readIdentity(folder), error => {
    assert.equal(error.message, `This user has no permission to read the node identity in ${file}. Run this as the user that runs the node.`);
    return true;
  });
});

test('a seed named in --peer without # keeps the seed\'s identity; with another # it is refused', { skip }, async t => {
  const pq = { ...network, links: 'pq' };
  const seeds = [`seed.example:4300#${fp('a')}`];
  assert.deepEqual(checkPeers(pq, ['Seed.Example:4300', 'b.example:4300'], seeds), [seeds[0], 'b.example:4300']);
  assert.deepEqual(checkPeers(pq, [`seed.example:4300#${fp('a')}`], seeds), [`seed.example:4300#${fp('a')}`]);
  assert.deepEqual(checkPeers(network, ['seed.example:4300'], ['seed.example:4300']), ['seed.example:4300'], 'plain: as before');
  assert.throws(() => checkPeers(pq, [`seed.example:4300#${fp('b')}`], seeds), /seed\.example:4300/);
  const folder = temp(t);
  const node = await startNode({ network: pq, folder, port: 4306, peers: ['127.0.0.1:9'], seeds: [`127.0.0.1:9#${fp('c')}`] });
  await node.close();
  assert.equal(node.peers.pins.get('127.0.0.1:9'), fp('c'));
});
