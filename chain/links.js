// Encrypted links between nodes, on networks with `links: 'pq'`: a handshake with X25519 and ML-KEM-768 (so the link
// stays private if either one is broken), then every message in a ChaCha20-Poly1305 frame.
//   open (from the dialler):    version 1 | X25519 public key 32 | ML-KEM-768 encapsulation key 1184
//   accept (from the listener): version 1 | X25519 public key 32 | ML-KEM-768 ciphertext 1088 | identity public key 1952 | signature 3309
//   the signature is the listener's long-term ML-DSA-65 identity over: "Sphragis link identity v1\n" + network name +
//   "\n" + genesis id + "\n" | open | accept without the signature. The open is in it, so it can't be replayed.
//   frame: length 4 (of what follows) | ciphertext of today's message (type 1 | length 4 | body) | tag 16
// Every key pair is new for each link, and each direction has its own key and counter, so no key and nonce repeat.
import * as crypto from 'node:crypto'; // a namespace: Node.js without ML-KEM lacks encapsulate, and must still load this
import { Refused } from './refused.js';
import { concat, text } from './bytes.js';

// The first byte of an open and an accept. A node that meets another version closes the link with no ban and says so;
// a later version that wants to talk to this one can redial with this version's open.
export const LINK_VERSION = 1;
// A first byte that names another version: small numbers only, so a stranger's bytes (a TLS hello starts with 22)
// are told "another kind of link", not to upgrade.
export const otherVersion = byte => byte !== LINK_VERSION && byte >= 1 && byte <= 15;
export const OPEN_SIZE = 1 + 32 + 1184;
export const ACCEPT_SIZE = 1 + 32 + 1088 + 1952 + 3309;
const SIGNED_SIZE = ACCEPT_SIZE - 3309;
export const FRAME_EXTRA = 4 + 16;

let able;
// Whether this Node.js can make a link: ML-KEM-768, ML-DSA-65, X25519 and ChaCha20-Poly1305 with raw keys (Node.js 24.7 and later,
// with OpenSSL 3.5). Checked once, by making a link with itself; never throws.
export function canEncrypt() {
  if (able === undefined) {
    // one whole link, as a node would make it: raw key formats and every step must work, not only ML-KEM
    try {
      const network = { name: 'check', genesis: '' };
      const { open, secrets } = startOpen();
      const { accept, keys } = answer(open, network, makeIdentity());
      const frame = finish(secrets, open, accept, network).keys.send.seal(text('check'));
      able = new TextDecoder().decode(keys.receive.openFrame(frame.subarray(4), frame.subarray(0, 4))) === 'check';
    } catch {
      able = false;
    }
  }
  return able;
}

// What a node or doctor says on a network with pq links when canEncrypt is false. Node.js 22 lacks ML-KEM; 26 has it.
export const needsMlKem = version => `This network encrypts links between nodes, which needs a Node.js with ML-KEM-768 and ML-DSA-65, such as the current one from nodejs.org. This is Node.js ${version}.`;

const raw = key => new Uint8Array(key.export({ format: 'raw-public' }));
const publicKey = (key, asymmetricKeyType) => crypto.createPublicKey({ key, format: 'raw-public', asymmetricKeyType });

// SHA-256 of the 1,952-byte public key, in full: a quantum search for a second key with the same one stays out of reach.
export const fingerprintOf = publicKey => crypto.createHash('sha256').update(publicKey).digest('hex');

// This node's long-term identity: a new one, or the one saved as a PKCS#8 PEM.
export function makeIdentity(pem) {
  let privateKey;
  try {
    privateKey = pem === undefined ? crypto.generateKeyPairSync('ml-dsa-65').privateKey : crypto.createPrivateKey(pem);
  } catch (error) {
    if (pem === undefined) throw error;
  }
  if (privateKey?.asymmetricKeyType !== 'ml-dsa-65') throw new Error('This is not an ML-DSA-65 private key.');
  const publicKey = raw(crypto.createPublicKey(privateKey));
  return { privateKey, publicKey, fingerprint: fingerprintOf(publicKey), pem: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
}

const signedMessage = (network, open, accept) =>
  concat(text(`Sphragis link identity v1\n${network.name}\n${network.genesis}\n`), open, accept.subarray(0, SIGNED_SIZE));

// The dialler's first step. `secrets` stay with it for finish.
export function startOpen() {
  const x25519 = crypto.generateKeyPairSync('x25519');
  const mlkem = crypto.generateKeyPairSync('ml-kem-768');
  return { open: concat([LINK_VERSION], raw(x25519.publicKey), raw(mlkem.publicKey)), secrets: { x25519: x25519.privateKey, mlkem: mlkem.privateKey } };
}

// The listener's answer to an open, signed with its identity.
export function answer(open, network, identity) {
  if (otherVersion(open?.[0])) throw anotherVersion();
  if (open?.[0] !== LINK_VERSION || open.length !== OPEN_SIZE) throw new Refused('The other node does not speak this kind of link.');
  const x25519 = crypto.generateKeyPairSync('x25519');
  const { sharedKey, ciphertext } = handshake(() => crypto.encapsulate(publicKey(open.subarray(1 + 32), 'ml-kem-768')));
  const shared = handshake(() => crypto.diffieHellman({ privateKey: x25519.privateKey, publicKey: publicKey(open.subarray(1, 1 + 32), 'x25519') }));
  const unsigned = concat([LINK_VERSION], raw(x25519.publicKey), ciphertext, identity.publicKey);
  const accept = concat(unsigned, crypto.sign(null, signedMessage(network, open, unsigned), identity.privateKey));
  return { accept, keys: keysFor(shared, sharedKey, open, accept, network, 'listener') };
}

// The dialler's last step, once the accept arrives: the keys, and the fingerprint of the node that signed.
// The secrets are used once only and forgotten, also when the accept is refused: one key pair, one link.
// `expected`: the fingerprint this node must show, if known. Checked before the signature, which costs more.
export function finish(secrets, open, accept, network, expected) {
  const { x25519, mlkem } = secrets;
  delete secrets.x25519;
  delete secrets.mlkem;
  if (!x25519 || !mlkem) throw new Refused('This handshake was already finished.');
  if (otherVersion(accept?.[0])) throw anotherVersion();
  if (accept?.[0] !== LINK_VERSION || accept.length !== ACCEPT_SIZE) throw new Refused('The other node does not speak this kind of link.');
  const identityKey = accept.subarray(1 + 32 + 1088, SIGNED_SIZE);
  const fingerprint = fingerprintOf(identityKey);
  if (expected !== undefined && fingerprint !== expected) {
    throw Object.assign(new Refused(`The other node showed a different identity (${fingerprint}) than expected (${expected}).`), { shown: fingerprint, expected });
  }
  const signed = handshake(() => crypto.verify(null, signedMessage(network, open, accept), publicKey(identityKey, 'ml-dsa-65'), accept.subarray(SIGNED_SIZE)));
  if (!signed) throw new Refused('The other node did not sign this link for this network: it is on another network, or someone is in the middle.');
  const shared = handshake(() => crypto.diffieHellman({ privateKey: x25519, publicKey: publicKey(accept.subarray(1, 1 + 32), 'x25519') }));
  const sharedKey = handshake(() => crypto.decapsulate(mlkem, accept.subarray(1 + 32, 1 + 32 + 1088)));
  return { keys: keysFor(shared, sharedKey, open, accept, network, 'dialler'), fingerprint };
}

export const anotherVersion = () => new Refused('The other node speaks another version of encrypted links: one of the two runs an older Sphragis.');

// A key the other node sent that can't be used (an X25519 key giving a zero secret, an ML-KEM key that fails its check).
function handshake(step) {
  try {
    return step();
  } catch {
    throw new Refused('The other node sent a key that can not be used.');
  }
}

// The name and genesis id are in the keys, so two nodes of different networks can't read each other.
function keysFor(x25519Secret, mlkemSecret, open, accept, network, side) {
  const info = text(`Sphragis link v1\n${network.name}\n${network.genesis}`);
  const salt = crypto.createHash('sha256').update(open).update(accept).digest();
  const both = new Uint8Array(crypto.hkdfSync('sha256', concat(x25519Secret, mlkemSecret), salt, info, 64));
  const [fromDialler, fromListener] = [both.subarray(0, 32), both.subarray(32)];
  return side === 'dialler'
    ? { send: sealer(fromDialler), receive: opener(fromListener) }
    : { send: sealer(fromListener), receive: opener(fromDialler) };
}

// The nonce of the nth frame in one direction: n in the last 8 bytes. The counter only goes up, and a link's keys die
// with it, so a nonce is never used twice under one key.
const nonceOf = counter => {
  const nonce = Buffer.alloc(12);
  nonce.writeBigUInt64BE(counter, 4);
  return nonce;
};

function sealer(key) {
  let counter = 0n;
  return {
    seal(message) {
      const cipher = crypto.createCipheriv('chacha20-poly1305', key, nonceOf(counter++), { authTagLength: 16 });
      const length = Buffer.alloc(4);
      length.writeUInt32BE(message.length + 16);
      cipher.setAAD(length);
      return concat(length, cipher.update(message), cipher.final(), cipher.getAuthTag());
    },
  };
}

// Refuses a frame that was changed, replayed, reordered or sealed with other keys. Not marked as a cheat here: the
// caller knows whether the handshake finished, and so whether only the other node could have sent it. After one
// frame fails, every later one is refused too: the link is over.
function opener(key) {
  let counter = 0n;
  let broken = false;
  return {
    openFrame(ciphertextWithTag, lengthBytes) {
      if (broken) throw new Refused('A frame came after one that could not be read.');
      broken = true; // until this frame opens
      const length = Buffer.from(lengthBytes.buffer, lengthBytes.byteOffset, lengthBytes.byteLength);
      if (length.length !== 4 || length.readUInt32BE(0) !== ciphertextWithTag.length || ciphertextWithTag.length < 16) {
        throw new Refused('A frame had the wrong length.');
      }
      const end = ciphertextWithTag.length - 16;
      const decipher = crypto.createDecipheriv('chacha20-poly1305', key, nonceOf(counter), { authTagLength: 16 });
      decipher.setAAD(length);
      decipher.setAuthTag(ciphertextWithTag.subarray(end));
      let message;
      try {
        message = concat(decipher.update(ciphertextWithTag.subarray(0, end)), decipher.final());
      } catch {
        throw new Refused('A frame could not be read: it was changed, or not sent by the other node.');
      }
      counter++;
      broken = false;
      return message;
    },
  };
}
