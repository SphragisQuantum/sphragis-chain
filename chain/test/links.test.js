import test from 'node:test';
import * as crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { canEncrypt, startOpen, answer, finish, makeIdentity, fingerprintOf, OPEN_SIZE, ACCEPT_SIZE, FRAME_EXTRA } from '../links.js';
import { ml_dsa65 } from '../../vendor/post-quantum/ml-dsa.js';
import { Refused } from '../refused.js';
import { makeNetwork, NETWORKS } from '../rules.js';
import { text } from '../bytes.js';

const network = NETWORKS.instant;
const skip = !canEncrypt() && 'this Node.js has no ML-KEM-768 or ML-DSA-65';
const identity = skip ? undefined : makeIdentity();

// Both ends of one link: the dialler's keys and the listener's.
function link(dialler = network, listener = network) {
  const { open, secrets } = startOpen();
  const { accept, keys } = answer(open, listener, identity);
  return { open, accept, dialler: finish(secrets, open, accept, dialler).keys, listener: keys };
}
// A frame split as a reader gets it: the 4 length bytes, then what follows.
const parts = frame => [frame.subarray(4), frame.subarray(0, 4)];
const refused = fn => assert.throws(fn, Refused);

test('the handshake has fixed sizes', { skip }, () => {
  const { open, accept } = link();
  assert.equal(OPEN_SIZE, 1217);
  assert.equal(ACCEPT_SIZE, 6382);
  assert.equal(FRAME_EXTRA, 20);
  assert.equal(open.length, OPEN_SIZE);
  assert.equal(accept.length, ACCEPT_SIZE);
});

test('a frame sealed at one end opens at the other, in both directions', { skip }, () => {
  const { dialler, listener } = link();
  const message = text('a message');
  const frame = dialler.send.seal(message);
  assert.equal(frame.length, message.length + FRAME_EXTRA);
  assert.equal(Buffer.from(frame).readUInt32BE(0), message.length + 16);
  assert.deepEqual(Buffer.from(listener.receive.openFrame(...parts(frame))), Buffer.from(message));
  assert.deepEqual(Buffer.from(dialler.receive.openFrame(...parts(listener.send.seal(message)))), Buffer.from(message));
});

test('each direction has its own key', { skip }, () => {
  const { dialler, listener } = link();
  const message = text('the same message, the same counter');
  const there = dialler.send.seal(message);
  const back = listener.send.seal(message);
  assert.notDeepEqual(Buffer.from(there), Buffer.from(back));
  // a frame sent back to its own sender doesn't open: the two directions never share a key and nonce
  refused(() => dialler.receive.openFrame(...parts(there)));
});

test('frames open in order only: a replayed or reordered frame fails', { skip }, () => {
  const { dialler, listener } = link();
  const frames = ['one', 'two', 'three'].map(word => dialler.send.seal(text(word)));
  for (const [i, word] of ['one', 'two', 'three'].entries()) {
    assert.equal(Buffer.from(listener.receive.openFrame(...parts(frames[i]))).toString(), word);
  }
  refused(() => listener.receive.openFrame(...parts(frames[2]))); // replayed

  const second = link();
  second.dialler.send.seal(text('first'));
  const b = second.dialler.send.seal(text('second'));
  refused(() => second.listener.receive.openFrame(...parts(b))); // reordered
});

test('a changed byte in the length, ciphertext or tag fails', { skip }, () => {
  const message = text('a message of some length');
  for (const at of [3, 4, 10, 4 + message.length, 4 + message.length + 15]) {
    const { dialler, listener } = link();
    const frame = Uint8Array.from(dialler.send.seal(message));
    frame[at] ^= 1;
    refused(() => listener.receive.openFrame(...parts(frame)));
  }
  const { listener } = link();
  refused(() => listener.receive.openFrame(new Uint8Array(10), new Uint8Array([0, 0, 0, 10]))); // shorter than a tag
});

test('an accept for another network name or genesis id is refused', { skip }, () => {
  const renamed = { ...network, name: 'sphragis-other' };
  const regenesis = { ...network, genesis: '00'.repeat(32) };
  for (const other of [renamed, regenesis]) {
    const { open, secrets } = startOpen();
    const { accept } = answer(open, other, identity);
    assert.throws(() => finish(secrets, open, accept, network), { message: 'The other node did not sign this link for this network: it is on another network, or someone is in the middle.' });
  }
});

test('two handshakes give different keys', { skip }, () => {
  const first = link();
  const second = link();
  const message = text('same');
  assert.notDeepEqual(Buffer.from(first.dialler.send.seal(message)), Buffer.from(second.dialler.send.seal(message)));
  refused(() => second.listener.receive.openFrame(...parts(first.dialler.send.seal(message))));
});

test('a wrong-sized open or accept is refused', { skip }, () => {
  const { open, secrets } = startOpen();
  refused(() => answer(open.subarray(1), network));
  refused(() => answer(new Uint8Array(OPEN_SIZE + 1), network));
  const { accept } = answer(open, network, identity);
  refused(() => finish(secrets, open, accept.subarray(1), network));
  refused(() => finish(secrets, open, new Uint8Array(ACCEPT_SIZE + 1), network));
  // today's hello, where an open was expected
  refused(() => answer(new Uint8Array(77), network));
});

test('keys that can not be used are refused, not a crash', { skip }, () => {
  for (const fill of [0, 0xff]) refused(() => answer(new Uint8Array(OPEN_SIZE).fill(fill), network));
  const { open, secrets } = startOpen();
  refused(() => finish(secrets, open, new Uint8Array(ACCEPT_SIZE), network));
});

test('canEncrypt says whether this Node.js can', () => {
  assert.equal(typeof canEncrypt(), 'boolean');
});

test('links is a network setting outside the genesis: post-quantum on the mainnet and the rehearsal, plain elsewhere', () => {
  for (const [key, known] of Object.entries(NETWORKS)) assert.equal(known.links, ['mainnet', 'rehearsal'].includes(key) ? 'pq' : 'plain', key);
  const plain = makeNetwork('Sphragis test', 'sphragis-instant', 60, 1n, network.startTime);
  const pq = makeNetwork('Sphragis test', 'sphragis-instant', 60, 1n, network.startTime, { links: 'pq' });
  assert.equal(pq.links, 'pq');
  assert.equal(pq.genesis, plain.genesis);
  assert.equal(pq.genesis, network.genesis);
});

test('the keys are HKDF-SHA256 of the X25519 and ML-KEM secrets, as the design says', { skip }, () => {
  const { open, secrets } = startOpen();
  const { x25519, mlkem } = secrets; // finish forgets them
  const { accept, keys } = answer(open, network, identity);
  const dialler = finish(secrets, open, accept, network).keys;
  const peer = crypto.createPublicKey({ key: accept.subarray(1, 33), format: 'raw-public', asymmetricKeyType: 'x25519' });
  const ikm = Buffer.concat([crypto.diffieHellman({ privateKey: x25519, publicKey: peer }), crypto.decapsulate(mlkem, accept.subarray(33, 33 + 1088))]);
  const salt = crypto.createHash('sha256').update(open).update(accept).digest();
  const both = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, `Sphragis link v1\n${network.name}\n${network.genesis}`, 64));
  const seal = (key, message) => {
    const cipher = crypto.createCipheriv('chacha20-poly1305', key, Buffer.alloc(12), { authTagLength: 16 });
    const length = Buffer.alloc(4);
    length.writeUInt32BE(message.length + 16);
    cipher.setAAD(length);
    return Buffer.concat([length, cipher.update(message), cipher.final(), cipher.getAuthTag()]);
  };
  const message = Buffer.from('a known answer');
  assert.deepEqual(Buffer.from(dialler.send.seal(message)), seal(both.subarray(0, 32), message));
  assert.deepEqual(Buffer.from(keys.send.seal(message)), seal(both.subarray(32), message));
});

test('after a frame fails, every later frame is refused', { skip }, () => {
  const { dialler, listener } = link();
  const good = dialler.send.seal(text('good'));
  const bad = Uint8Array.from(good);
  bad[10] ^= 1;
  refused(() => listener.receive.openFrame(...parts(bad)));
  refused(() => listener.receive.openFrame(...parts(good)));
});

test('a handshake can be finished once only', { skip }, () => {
  const { open, secrets } = startOpen();
  const { accept } = answer(open, network, identity);
  finish(secrets, open, accept, network);
  refused(() => finish(secrets, open, accept, network));
  // also when the first accept was refused
  const second = startOpen();
  refused(() => finish(second.secrets, second.open, new Uint8Array(1), network));
  refused(() => finish(second.secrets, second.open, answer(second.open, network, identity).accept, network));
});

const didNotSign = { message: 'The other node did not sign this link for this network: it is on another network, or someone is in the middle.' };

test('an identity survives its PEM', { skip }, () => {
  const first = makeIdentity();
  assert.match(first.fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(first.publicKey.length, 1952);
  assert.equal(first.fingerprint, crypto.createHash('sha256').update(first.publicKey).digest('hex'));
  assert.equal(fingerprintOf(first.publicKey), first.fingerprint);
  const again = makeIdentity(first.pem);
  assert.equal(again.fingerprint, first.fingerprint);
  assert.equal(again.pem, first.pem);
  assert.notEqual(makeIdentity().fingerprint, first.fingerprint);
});

test('a PEM that is not an ML-DSA-65 private key is a plain error', { skip }, () => {
  const ed = crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
  for (const pem of ['not a key', ed, identity.pem.replace('PRIVATE', 'PUBLIC')]) {
    assert.throws(() => makeIdentity(pem), error => error.constructor === Error);
  }
});

test('a signed accept finishes and names the listener', { skip }, () => {
  const { open, secrets } = startOpen();
  const { accept, keys } = answer(open, network, identity);
  assert.equal(accept.length, 6382);
  const done = finish(secrets, open, accept, network);
  assert.equal(done.fingerprint, identity.fingerprint);
  const frame = done.keys.send.seal(text('hello'));
  assert.equal(Buffer.from(keys.receive.openFrame(...parts(frame))).toString(), 'hello');
});

test('a pinned fingerprint that matches finishes; one that does not is refused with shown and expected', { skip }, () => {
  const first = startOpen();
  const pinned = finish(first.secrets, first.open, answer(first.open, network, identity).accept, network, identity.fingerprint);
  assert.equal(pinned.fingerprint, identity.fingerprint);

  const other = makeIdentity().fingerprint;
  const second = startOpen();
  const { accept } = answer(second.open, network, identity);
  assert.throws(() => finish(second.secrets, second.open, accept, network, other), error =>
    error instanceof Refused && !error.cheat && error.shown === identity.fingerprint && error.expected === other);
});

test('an accept for another open is refused', { skip }, () => {
  const a = startOpen();
  const b = startOpen();
  const { accept } = answer(a.open, network, identity); // replayed from link A to link B
  assert.throws(() => finish(b.secrets, b.open, accept, network), didNotSign);
});

test('an accept for another network is refused', { skip }, () => {
  const { open, secrets } = startOpen();
  const { accept } = answer(open, { ...network, name: 'sphragis-other' }, identity);
  assert.throws(() => finish(secrets, open, accept, network), didNotSign);
});

test('a flipped bit in the signature or the public key is refused', { skip }, () => {
  const flipped = at => {
    const { open, secrets } = startOpen();
    const accept = Uint8Array.from(answer(open, network, identity).accept);
    accept[at] ^= 1;
    return { open, secrets, accept };
  };
  const inSignature = flipped(ACCEPT_SIZE - 100);
  assert.throws(() => finish(inSignature.secrets, inSignature.open, inSignature.accept, network), didNotSign);
  const inKey = flipped(32 + 1088 + 500);
  assert.throws(() => finish(inKey.secrets, inKey.open, inKey.accept, network), didNotSign);
  const pinnedKey = flipped(32 + 1088 + 500);
  assert.throws(() => finish(pinnedKey.secrets, pinnedKey.open, pinnedKey.accept, network, identity.fingerprint),
    error => error instanceof Refused && error.expected === identity.fingerprint && error.shown !== identity.fingerprint);
});

test('the vendored noble ml-dsa verifies a link signature, as the design lays out the message', { skip }, () => {
  const { open } = startOpen();
  const { accept } = answer(open, network, identity);
  const message = Buffer.concat([Buffer.from(`Sphragis link identity v1\n${network.name}\n${network.genesis}\n`), open, accept.subarray(0, 3073)]);
  const publicKey = accept.subarray(1 + 32 + 1088, 3073);
  assert.deepEqual(Buffer.from(publicKey), Buffer.from(identity.publicKey));
  assert.equal(ml_dsa65.verify(accept.subarray(3073), message, publicKey), true);
});

test('another version of links is refused by both sides, naming the version, with no cheat', { skip }, () => {
  const { open, secrets } = startOpen();
  assert.equal(open[0], 1);
  const newer = Uint8Array.from(open);
  newer[0] = 2;
  assert.throws(() => answer(newer, network, identity), error => /another version of encrypted links/.test(error.message) && !error.cheat);
  const { accept } = answer(open, network, identity);
  assert.equal(accept[0], 1);
  const later = Uint8Array.from(accept);
  later[0] = 2;
  assert.throws(() => finish(secrets, open, later, network), error => /another version of encrypted links/.test(error.message) && !error.cheat);
  const stranger = Uint8Array.from(open);
  stranger[0] = 0x16; // a TLS hello's first byte
  assert.throws(() => answer(stranger, network, identity), error => !/another version/.test(error.message));
});
