// Nodes talking to each other. Other computers can only connect if the node is started with --public. On networks
// with `links: 'pq'` every link is encrypted (links.js): a handshake, then each message in a frame. Otherwise plain.
//
// A message is: type 1 | length 4 | content. A node first asks for headers, which are small but prove the
// mining work. It only downloads blocks from a chain with more work than its own, so nobody can fill its
// disk or memory cheaply. Anyone who breaks these rules is disconnected.
import { randomBytes } from 'node:crypto';
import { connect, createServer } from 'node:net';
import { setImmediate as breathe } from 'node:timers/promises';
import { blockId, decodeHeader, HEADER_SIZE } from './block.js';
import { concat, fromHex, fromNumber, toHex, toNumber } from './bytes.js';
import { workOf } from './difficulty.js';
import { MAX_PAYMENT_SIZE } from './payment.js';
import { home } from './limits.js';
import { ACCEPT_SIZE, anotherVersion, answer, finish, makeIdentity, OPEN_SIZE, otherVersion, startOpen } from './links.js';
import { Refused } from './refused.js';
import { largestBlockSize, MAX_BLOCK_SIZE } from './rules.js';

export const HOST = '127.0.0.1'; // this computer only

// Another node is a port on this computer, or an address like node.example.org:4300, either followed by
// #<fingerprint> on pq networks: the identity that node must show.
export function readPeer(text) {
  const [, host = HOST, port, fingerprint] = /^(?:([a-z0-9.-]+):)?(\d{1,5})(?:#(.*))?$/is.exec(text) ?? [];
  if (!port || Number(port) < 1 || Number(port) > 65535) throw new Error('--peer must be a port, or an address like node.example.org:4300.');
  if (fingerprint === undefined) return { host, port: Number(port) };
  if (!/^[0-9a-f]{64}$/.test(fingerprint)) throw new Error('A node identity after # is 64 letters and digits (0-9, a-f).');
  return { host, port: Number(port), fingerprint };
}

// One name for one node, however it was written: 'host:port', lower-cased.
export function peerKey(text) {
  const { host, port } = readPeer(String(text));
  return `${host.toLowerCase()}:${port}`;
}
export const TYPES = { hello: 1, getHeaders: 2, headers: 3, getBlock: 4, block: 5, payment: 6, tip: 7 };

const MAX_LOCATOR = 64;
const MAX_HEADERS = 500; // in one message
const MAX_PLANNED = 50_000; // blocks to download from one node in one go
const MAX_UNSENT = 4_000_000; // bytes waiting for a slow node, at least: see maxUnsent
const AHEAD = 16; // blocks asked for ahead of the one being checked while catching up, so a far-away node doesn't cost a round trip for each
const BAN = 24 * 60 * 60 * 1000; // how long a node that broke a rule is shut out, in milliseconds
const MAX_BANS = 10_000;
const LOOPBACK = /^(127\.|::1$|::ffff:127\.)/;
const PAYMENT_RATE = 20; // payments a second one node may send us, on average
const PAYMENT_BURST = 200; // ... and at once, enough for a whole queue after hello
const HANDSHAKE_RATE = 1; // pq handshakes a second one home may start with us, on average: each costs us ~0.6 ms of CPU (the ML-DSA-65 signature) and the other side nothing
const HANDSHAKE_BURST = 6; // ... and at once, enough for a few nodes behind one address reconnecting
const HANDSHAKE_CEILING = 300; // pq handshakes a second from all homes together (and at once): about 20% of a core, so many homes (a large IPv6 range) can't take the rest. Reserved homes and running links are outside it
const MISMATCH_EVERY = 60 * 60 * 1000; // a node showing the wrong identity is said so at most this often, however often it is redialled
const MAX_STRIKES = 5; // payments with bad signatures before a node is banned
const ALONE_AFTER = 2 * 60_000; // with no other node for this long, a node no longer counts as caught up
const CATCH_UP = 10 * 60_000; // ... until it has caught up with the nodes it finds again, or this long after
const SLACK = 3n; // blocks of work another node may be ahead before this node counts as behind: a new block is announced a moment before it arrives
const LIMITS = {
  [TYPES.hello]: 72, // blockchain 32 | work 32 | random number 8
  [TYPES.getHeaders]: MAX_LOCATOR * 32,
  [TYPES.headers]: MAX_HEADERS * HEADER_SIZE,
  [TYPES.getBlock]: 32,
  [TYPES.block]: MAX_BLOCK_SIZE, // set for each network by messageLimits. Empty means "I don't have it"
  [TYPES.payment]: MAX_PAYMENT_SIZE,
  [TYPES.tip]: 32, // how much work our chain has
};

const cheat = reason => new Refused(reason, { cheat: true });
const size = (body, wanted) => {
  if (body.length !== wanted) throw cheat('A message had the wrong size.');
};

// A block message may be as big as the network's largest block ever, and no bigger: memory for a message is set aside
// as soon as its length arrives, so a higher limit would let idle connections hold more of it.
export const messageLimits = network => ({ ...LIMITS, [TYPES.block]: Math.min(MAX_BLOCK_SIZE, largestBlockSize(network)) });

export const encodeMessage = (type, body = new Uint8Array(0)) => concat([type], fromNumber(body.length, 4), body);

// Reads messages one at a time. Memory is only set aside after the length is checked.
export async function* readMessages(socket, limits) {
  const head = Buffer.alloc(5);
  let filled = 0;
  let body = null;
  for await (const chunk of socket) {
    for (let at = 0; at < chunk.length;) {
      if (!body) {
        const count = chunk.copy(head, filled, at);
        at += count;
        filled += count;
        if (filled < head.length) continue;
        const length = head.readUInt32BE(1);
        if (!(length <= limits[head[0]])) throw cheat('A message was too big or had an unknown type.');
        body = Buffer.alloc(length);
        filled = 0;
      }
      const count = chunk.copy(body, filled, at);
      at += count;
      filled += count;
      if (filled < body.length) continue;
      yield { type: head[0], body };
      body = null;
      filled = 0;
    }
  }
}

// What a plain node sends first: a hello's type and length. An open or accept starting so is a plain node's hello.
// An open and an accept also start with 1 (their version), so one is taken for a plain hello only if its next 4 bytes
// happen to be a hello's length: a 2^-32 chance, and then a harmless close and redial.
const PLAIN_HELLO = Buffer.from(encodeMessage(TYPES.hello, new Uint8Array(LIMITS[TYPES.hello])).subarray(0, 5));
const HELLO_FRAME = 5 + LIMITS[TYPES.hello] + 16; // the length field of a sealed hello: type and length, content, tag
const otherKind = () => new Refused('The other node speaks another kind of link.');
const anotherNetwork = () => new Refused('The other node is on another network, or speaks another kind of link.');

// Reads exactly `into.length` bytes from a socket, keeping what came early for the next read. False at the end.
function byteReader(socket) {
  const chunks = socket[Symbol.asyncIterator]();
  let rest = Buffer.alloc(0);
  return async into => {
    for (let filled = 0; filled < into.length;) {
      if (!rest.length) {
        const { value, done } = await chunks.next();
        if (done) return false;
        rest = value;
      }
      const count = rest.copy(into, filled);
      filled += count;
      rest = rest.subarray(count);
    }
    return true;
  };
}

// IPv4 addresses can arrive written as IPv6 ("::ffff:1.2.3.4").
const plain = address => (/^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(address) ? address.slice(7) : address);

// Places for incoming nodes are limited, so idle connections can't take them all:
// - `reserve`: addresses of known nodes (the other testnet nodes). They always get in, and are never pushed out.
// - When every place is taken, a newcomer pushes out the node that has gone longest without sending anything useful
//   (a new header, block or payment), if that is longer than `grace`. A tip announcement alone doesn't count.
// - When more than half the places are taken, nodes that sent nothing useful for `idle` are dropped.
export class Peers {
  constructor({ chain, queue, submit, port, peers = [], log = () => {}, retry = 5000, keepalive = 30_000, patience = 30_000, batch = MAX_HEADERS, maxInbound = 64, open = false, maxPerHome = open ? 3 : maxInbound, ban = BAN, banLoopback = false, reserve = [], grace = 60_000, idle = 15 * 60_000, paymentRate = PAYMENT_RATE, handshakeRate = HANDSHAKE_RATE, handshakeBurst = HANDSHAKE_BURST, handshakeCeiling = HANDSHAKE_CEILING, aloneAfter = ALONE_AFTER, catchUp = CATCH_UP, onPeers = () => {}, identity, known = new Map() }) {
    Object.assign(this, { chain, queue, submit, port, log, retry, keepalive, patience, batch, maxInbound, open, maxPerHome, ban, banLoopback, grace, idle, paymentRate, handshakeRate, handshakeBurst, handshakeCeiling, aloneAfter, catchUp, onPeers, known });
    // On pq links: this node's identity (a throwaway one if none is given), and what we know of others':
    // `known` maps a peer key to the fingerprint remembered at a first link; a pin in the address comes first.
    this.identity = identity ?? (chain.network.links === 'pq' ? makeIdentity() : undefined);
    this.limits = messageLimits(chain.network);
    this.largest = Math.max(...Object.values(this.limits));
    // A slow node must be able to hold a full block and the message after it, or every full block would cut honest
    // nodes apart. Two of the largest blocks and a payment allow for that, with room for the next.
    this.maxUnsent = Math.max(MAX_UNSENT, 2 * this.limits[TYPES.block] + MAX_PAYMENT_SIZE);
    // A node that just started doesn't know what happened while it was off, or whether it was mining alone before:
    // it counts as caught up only once it has caught up with the nodes it finds.
    this.chain.alone = true;
    this.aloneSince = Date.now();
    this.rejoined = null;
    this.reserve = new Set(reserve.map(address => home(plain(address))));
    // home -> when the ban ends. Nodes on this computer aren't banned unless asked, so tests and local setups recover.
    this.bans = new Map();
    this.strikes = new Map(); // home -> payments with bad signatures it sent
    this.handshakes = new Map(); // home -> { tokens, filled }: pq handshakes it may still start
    this.allHandshakes = { tokens: handshakeCeiling, filled: Date.now() }; // the same, for all homes together
    this.self = randomBytes(8);
    this.connections = new Set();
    this.relayed = { in: 0, out: 0 }; // blocks downloaded from peers, and blocks sent to peers that asked, since the start
    this.dials = new Set(peers.map(peerKey)); // host:4300 and host:4300#fingerprint are one dial
    this.pins = new Map(peers.map(to => [peerKey(to), readPeer(String(to)).fingerprint]).filter(([, fingerprint]) => fingerprint));
    this.mismatches = new Map(); // peer key -> when its mismatch was last logged
    this.redials = new Set();
  }

  get count() { return [...this.connections].filter(peer => peer.ready).length; }
  // The most work we have reason to believe another node's chain has: what a node we chose says (one we connected
  // to, or one with a reserved place), or what any node has proved by sending headers with that work. A stranger's
  // word alone doesn't count, so nobody can make this node look behind. Not a rule: only for `behind` and the status.
  get knownWork() {
    let most = 0n;
    for (const peer of this.connections) {
      if (!peer.ready || peer.far) continue;
      const shown = peer.sync?.last?.work ?? 0n;
      const work = (peer.dialled !== undefined || peer.reserved) && peer.work > shown ? peer.work : shown;
      if (work > most) most = work;
    }
    return most;
  }

  // True while this node still has blocks to fetch: another node's chain has over `SLACK` blocks more work than ours.
  // This is what "synced" means to people. `chain.synced()` answers another question (whether the reorganisation
  // limit applies), and turns true `catchUp` after a node finds its peers, even when a long download isn't done.
  behind() { return this.knownWork > this.chain.tip.work + SLACK * workOf(this.chain.nextTarget(this.chain.tip)); }

  async start() {
    this.server = createServer(socket => {
      const from = home(plain(socket.remoteAddress ?? ''));
      const reserved = this.reserve.has(from);
      const inbound = [...this.connections].filter(peer => !peer.dialled);
      if (this.banned(from)) return socket.destroy();
      if (!reserved && inbound.filter(peer => peer.from === from).length >= this.maxPerHome) return socket.destroy(); // one visitor can't take every place
      if (!reserved && this.chain.network.links === 'pq' && !(this.takeHandshake(from) && this.takeAnyHandshake())) return socket.destroy(); // before any crypto, and no ban: it may be honest
      if (inbound.length >= this.maxInbound) {
        const victim = this.leastUseful(inbound, reserved);
        if (victim) {
          victim.socket.destroy();
          this.connections.delete(victim);
        } else if (!reserved) return socket.destroy(); // reserved nodes get in even then: the operator listed them

      }
      return this.talk(socket, undefined, from, reserved);
    });
    await new Promise((resolve, reject) => this.server.once('error', reject).listen(this.port, this.open ? '0.0.0.0' : HOST, resolve));
    for (const to of this.dials) this.dial(to);
    this.timers = [
      setInterval(() => this.announce(), this.keepalive),
      setInterval(() => this.dropSilent(), Math.min(1000, this.patience)),
      setInterval(() => this.watchAlone(), Math.min(1000, this.aloneAfter / 4)),
    ];
  }

  dial(to) {
    const { host, port } = readPeer(String(to));
    const socket = connect(port, host);
    socket.on('close', () => {
      if (this.closed || !this.dials.has(to)) return;
      const until = this.bans.get(home(socket.remoteAddress ?? '')) ?? 0;
      const timer = setTimeout(() => {
        this.redials.delete(timer);
        this.dial(to);
      }, Math.max(this.retry, until - Date.now()));
      this.redials.add(timer);
    });
    this.talk(socket, to);
  }

  // The incoming node to push out for a newcomer: never a reserved one, and only one that sent nothing useful for
  // `grace` (a reserved newcomer doesn't wait for that).
  leastUseful(inbound, forReserved) {
    const now = Date.now();
    const candidates = inbound.filter(peer => !peer.reserved && (forReserved || now - peer.useful > this.grace));
    return candidates.reduce((worst, peer) => (!worst || peer.useful < worst.useful ? peer : worst), null);
  }

  async talk(socket, dialled, from, reserved = false) {
    const now = Date.now();
    const peer = { socket, dialled, from, reserved, ready: false, work: 0n, sync: null, asked: 0, heard: now, useful: now, tokens: PAYMENT_BURST, filled: now };
    this.connections.add(peer);
    socket.on('error', () => {}); // a lost connection is normal. 'close' always follows.
    socket.setNoDelay?.(true); // messages are small and each one is awaited: holding one back to fill a packet costs a round trip
    socket.on('close', () => {
      this.connections.delete(peer);
      this.drop(peer);
      if (peer.ready) this.onPeers();
    });
    const pq = this.chain.network.links === 'pq';
    if (!pq) this.greet(peer); // on a pq link, once the handshake is done
    let received = 0;
    try {
      for await (const { type, body } of pq ? this.readLink(peer) : readMessages(socket, this.limits)) {
        received++;
        peer.heard = Date.now();
        await this.handle(peer, type, body);
        await drained(socket); // a node that doesn't read its answers gets no more of them
      }
    } catch (error) {
      if (error instanceof Refused) {
        const address = socket.remoteAddress ?? '';
        // The first message unreadable: a pq node's open, not a cheat. (readLink tells mismatches from cheats itself.)
        if (!pq && !received && error.cheat) error = otherKind();
        if (error.cheat && !peer.harmless && (this.banLoopback || !LOOPBACK.test(address))) this.banFor(home(address));
        if (error.shown) this.mismatch(peerKey(dialled), error);
        else this.log(`Disconnected a node: ${error.message}`);
      }
      else if (!error.code) this.log(`Disconnected a node after an unexpected error: ${error.stack}`);
    }
    socket.destroy();
  }

  // A node we dialled showed another identity than the one pinned or remembered: never a ban, and said once an hour.
  mismatch(key, { shown, expected }) {
    if (Date.now() - (this.mismatches.get(key) ?? -Infinity) < MISMATCH_EVERY) return;
    this.mismatches.set(key, Date.now());
    this.log(`${key} showed a different identity (${shown}) than expected (${expected}). Someone may be in the middle, or that node got a new identity. Only if its owner confirms the new one, start with --peer ${key}#${shown}.`);
  }

  greet(peer) {
    this.send(peer, TYPES.hello, concat(fromHex(this.chain.best[0].id), fromNumber(this.chain.tip.work, 32), this.self));
  }

  // A pq link: the handshake (the dialler opens, the listener answers), hello, then messages out of frames.
  // The handshake has no time of its own: dropSilent closes a link with no hello `patience` after it began.
  async *readLink(peer) {
    const { socket } = peer;
    const read = byteReader(socket);
    const { network } = this.chain;
    // Whatever goes wrong before the keys are made is a mismatch or a lost link, never a cheat.
    const take = async size => {
      const bytes = Buffer.alloc(size);
      if (!(await read(bytes.subarray(0, 5))) || PLAIN_HELLO.equals(bytes.subarray(0, 5))) throw otherKind();
      if (otherVersion(bytes[0])) throw anotherVersion(); // said now: another version's handshake may be shorter than this one's
      if (!(await read(bytes.subarray(5)))) throw otherKind();
      return bytes;
    };
    try {
      if (peer.dialled !== undefined) {
        const { open, secrets } = startOpen();
        socket.write(open);
        const key = peerKey(peer.dialled);
        const { keys, fingerprint } = finish(secrets, open, await take(ACCEPT_SIZE), network, this.pins.get(key) ?? this.known.get(key) ?? undefined); // a store answering null means no pin, not a mismatch
        peer.link = keys;
        peer.fingerprint = fingerprint;
      } else {
        const { accept, keys } = answer(await take(OPEN_SIZE), network, this.identity);
        socket.write(accept);
        peer.link = keys;
      }
    } catch (error) {
      if (error.code || error.shown) throw error; // a lost link (ECONNRESET and the like), said nothing of as today; a mismatch, said by talk
      throw error instanceof Refused ? new Refused(error.message) : otherKind();
    }
    this.greet(peer);
    const length = Buffer.alloc(4);
    for (let opened = 0; await read(length); opened++) {
      // Checked before memory is set aside: no frame is longer than the largest message, sealed. The first is always the
      // other node's hello, sealed, so it has exactly that size; any other is another network's, and costs us nothing.
      if (!opened && length.readUInt32BE(0) !== HELLO_FRAME) throw anotherNetwork();
      if (!(length.readUInt32BE(0) <= this.largest + 21)) throw cheat('A frame was too big.');
      const frame = Buffer.alloc(length.readUInt32BE(0));
      if (!(await read(frame))) return;
      let message;
      try {
        message = Buffer.from(peer.link.receive.openFrame(frame, length));
      } catch (error) {
        // Only the other node has the keys, so a bad frame is a cheat. Unless none ever opened: another network.
        if (!opened) throw anotherNetwork();
        throw cheat(error.message);
      }
      // A first link is remembered only once its hello opens: the other node really has the keys the signer made.
      if (!opened && peer.fingerprint) this.remember(peerKey(peer.dialled), peer.fingerprint);
      if (!(message.length >= 5 && message.readUInt32BE(1) === message.length - 5 && message.length - 5 <= this.limits[message[0]])) throw cheat('A message was too big or had an unknown type.');
      yield { type: message[0], body: message.subarray(5) };
    }
  }

  remember(key, fingerprint) {
    const before = this.known.get(key);
    if (before === fingerprint) return;
    if (!before && !this.pins.has(key)) this.log(`Remembered ${key} as ${fingerprint}. Check it with the node's owner if you can.`);
    try {
      this.known.set(key, fingerprint); // a new pin in the address replaces the remembered one, silently
    } catch (error) {
      // EACCES, ENOSPC and the like: said, and the link goes on. knownNodes (identity.js) keeps it in memory until the node stops.
      this.log(`Couldn't save ${key}'s identity to known-nodes.json: ${error.message}. After a restart, this node will treat its next link to it as a first one.`);
    }
  }

  banned(from) {
    const until = this.bans.get(from);
    if (until && until <= Date.now()) this.bans.delete(from);
    return Boolean(until && until > Date.now());
  }

  banFor(from) {
    if (!from) return;
    if (this.bans.size >= MAX_BANS) this.bans.delete(this.bans.keys().next().value); // the oldest goes first
    this.bans.set(from, Date.now() + this.ban);
    this.log('Banned a node that broke a rule, for a day.');
  }

  send(peer, type, body) {
    if (peer.socket.destroyed) return;
    if (peer.socket.writableLength > this.maxUnsent) peer.socket.destroy();
    else {
      const message = encodeMessage(type, body);
      peer.socket.write(peer.link ? peer.link.send.seal(message) : message);
    }
  }

  broadcast(type, body, except) {
    for (const peer of this.connections) if (peer.ready && peer !== except) this.send(peer, type, body);
  }
  announce() { this.broadcast(TYPES.tip, fromNumber(this.chain.tip.work, 32)); }
  sharePayment(payment, except) { this.broadcast(TYPES.payment, payment.bytes, except); }

  dropSilent() {
    const now = Date.now();
    const crowded = [...this.connections].filter(peer => !peer.dialled).length > this.maxInbound / 2;
    for (const peer of this.connections) {
      const late = peer.asked && now - peer.asked > this.patience;
      const silent = now - peer.heard > (peer.ready ? this.keepalive * 3 : this.patience);
      const idle = crowded && !peer.dialled && !peer.reserved && now - peer.useful > this.idle;
      if (late || silent || idle) peer.socket.destroy();
    }
  }

  // A node that was cut off can't know what the network did meanwhile. A miner whose internet drops may have mined
  // more than `maxReorg` blocks alone. So after `aloneAfter` with no other node, the chain no longer counts as caught
  // up, and the reorganisation limit doesn't stop it moving to the network's heavier chain when it's back. It counts
  // again once every node it talks to has no more work than it (or `catchUp` after it found nodes again). A node that
  // stays connected, like a shop's, is never affected: a private miner still can't reverse its payments.
  watchAlone() {
    const now = Date.now();
    const ready = [...this.connections].filter(peer => peer.ready);
    if (!ready.length) {
      this.aloneSince ??= now;
      this.rejoined = null;
      if (!this.chain.alone && now - this.aloneSince >= this.aloneAfter) {
        this.chain.alone = true;
        this.log('No other node for a while. Until this node catches up again, it will follow the chain with the most work, however far back it splits.');
      }
      return;
    }
    this.aloneSince = null;
    if (!this.chain.alone) return;
    this.rejoined ??= now;
    const caughtUp = ready.every(peer => !peer.sync && peer.work <= this.chain.tip.work);
    if (caughtUp || now - this.rejoined >= this.catchUp) {
      this.chain.alone = false;
      this.rejoined = null;
      for (const peer of ready) peer.far = false;
      this.log('Caught up with the other nodes again.');
    }
  }

  // At most `paymentRate` payments a second from one node, with room for a burst. The rest are ignored.
  takeToken(peer) {
    const now = Date.now();
    peer.tokens = Math.min(PAYMENT_BURST, peer.tokens + ((now - peer.filled) / 1000) * this.paymentRate);
    peer.filled = now;
    if (peer.tokens < 1) return false;
    peer.tokens--;
    return true;
  }

  // At most `handshakeRate` pq handshakes a second from one home, with room for a burst, like takeToken.
  takeHandshake(from) {
    const now = Date.now();
    const bucket = this.handshakes.get(from) ?? { tokens: this.handshakeBurst, filled: now };
    this.handshakes.delete(from); // set again below, so the map keeps the most recent homes last
    bucket.tokens = Math.min(this.handshakeBurst, bucket.tokens + ((now - bucket.filled) / 1000) * this.handshakeRate);
    bucket.filled = now;
    if (this.handshakes.size >= MAX_BANS) this.handshakes.delete(this.handshakes.keys().next().value); // the longest quiet goes first
    this.handshakes.set(from, bucket);
    if (bucket.tokens < 1) return false;
    bucket.tokens--;
    return true;
  }

  // The ceiling over all homes together: refilled at `handshakeCeiling` a second, holding at most a second's worth.
  takeAnyHandshake() {
    const now = Date.now();
    const bucket = this.allHandshakes;
    bucket.tokens = Math.min(this.handshakeCeiling, bucket.tokens + ((now - bucket.filled) / 1000) * this.handshakeCeiling);
    bucket.filled = now;
    if (bucket.tokens < 1) return false;
    bucket.tokens--;
    return true;
  }

  // A node that keeps sending payments with bad signatures is banned, even when it could be an honest mistake.
  strike(peer) {
    const from = peer.from ?? home(plain(peer.socket.remoteAddress ?? ''));
    const count = (this.strikes.get(from) ?? 0) + 1;
    if (this.strikes.size >= MAX_BANS) this.strikes.delete(this.strikes.keys().next().value);
    this.strikes.set(from, count);
    if (count >= MAX_STRIKES) {
      this.strikes.delete(from);
      throw cheat('It kept sending payments with bad signatures.');
    }
  }

  async handle(peer, type, body) {
    if (!peer.ready) {
      if (type !== TYPES.hello) throw cheat("It didn't say hello first.");
      return this.hello(peer, body);
    }
    switch (type) {
      case TYPES.tip:
        size(body, 32);
        peer.work = toNumber(body);
        return this.sync(peer);
      case TYPES.getHeaders: return this.sendHeaders(peer, body);
      case TYPES.headers: return this.takeHeaders(peer, body);
      case TYPES.getBlock: {
        size(body, 32);
        const entry = this.chain.entries.get(toHex(body));
        if (entry?.place !== undefined) this.relayed.out++;
        return this.send(peer, TYPES.block, entry?.place === undefined ? undefined : this.chain.store.read(entry.place));
      }
      case TYPES.block: return this.takeBlock(peer, body);
      case TYPES.payment:
        if (!this.takeToken(peer)) return undefined;
        try {
          this.submit(body, peer);
          peer.useful = Date.now();
        } catch (error) {
          if (!(error instanceof Refused) || error.cheat) throw error;
          if (error.badSignature) this.strike(peer);
          // the rest can happen to honest nodes
        }
        return undefined;
      default: throw cheat('It said hello twice.');
    }
  }

  hello(peer, body) {
    size(body, 72);
    peer.harmless = true; // these two are honest mistakes: drop it, but don't ban it
    if (toHex(body.subarray(0, 32)) !== this.chain.best[0].id) throw cheat("It's on another blockchain.");
    if (this.self.equals(body.subarray(64))) {
      this.dials.delete(peer.dialled);
      throw cheat("It's this node itself.");
    }
    peer.harmless = false;
    peer.ready = true;
    this.onPeers();
    peer.work = toNumber(body.subarray(32, 64));
    for (const payment of this.queue.pick()) this.send(peer, TYPES.payment, payment.bytes);
    this.sync(peer);
  }

  // --- Catching up -----------------------------------------------------------------------------

  ask(peer, type, body) {
    peer.asked = Date.now();
    this.send(peer, type, body);
  }

  sync(peer) {
    if (peer.sync || peer.far || peer.work <= this.chain.tip.work) return;
    peer.sync = { last: null, ids: [], next: 0, asked: [] }; // `asked`: blocks asked for and not here yet, in order
    // Some of our newest blocks, then fewer and fewer, back to the start.
    const ids = [];
    for (let height = this.chain.tip.height, step = 1; height > 0; height -= step) {
      ids.push(fromHex(this.chain.best[height].id));
      if (ids.length > 10) step *= 2;
    }
    this.ask(peer, TYPES.getHeaders, concat(...ids, fromHex(this.chain.best[0].id)));
  }

  sendHeaders(peer, body) {
    if (body.length === 0 || body.length % 32) throw cheat('A message had the wrong size.');
    let from = 0;
    for (let at = 0; at < body.length; at += 32) {
      const entry = this.chain.entries.get(toHex(body.subarray(at, at + 32)));
      if (!entry || !this.chain.isBest(entry)) continue;
      from = entry.height;
      break;
    }
    this.send(peer, TYPES.headers, concat(...this.chain.best.slice(from + 1, from + 1 + this.batch).map(entry => entry.header)));
  }

  async takeHeaders(peer, body) {
    const { sync } = peer;
    if (!sync || sync.asked.length) throw cheat("It sent headers we didn't ask for.");
    if (body.length % HEADER_SIZE) throw cheat('A message had the wrong size.');
    peer.asked = 0;
    const before = sync.last?.work ?? -1n;
    const blocks = [];
    for (let at = 0; at < body.length; at += HEADER_SIZE) blocks.push(decodeHeader(body.subarray(at, at + HEADER_SIZE)));
    const parentOf = block => (sync.last?.id === block.previous ? sync.last : this.chain.entries.get(block.previous));
    const unknown = blocks.filter(block => !this.chain.entries.has(block.id));
    const first = unknown.length && parentOf(unknown[0]);
    // Its chain splits from ours too far back. We keep ours, and stop asking this node until it reconnects.
    // Checked before any RandomX hash too: the whole batch descends from `first`, so hashing it would be wasted.
    const far = entry => {
      if (!entry || !this.chain.tooDeep(entry)) return false;
      this.drop(peer);
      peer.far = true;
      this.log(`A node is on a branch that splits more than ${this.chain.network.maxReorg} blocks back. Keeping ours: if the network split, an operator must choose.`);
      return true;
    };
    if (far(first)) return undefined;
    try {
      // RandomX work is checked for the whole batch at once, before the loop, so the helper's threads share it.
      if (first) await this.chain.prove(unknown.map(block => block.header), first);
      const gone = () => {
        if (peer.sync !== sync) throw new Refused('The node left.', { later: true });
      };
      gone();
      for (const block of blocks) {
        const known = this.chain.entries.get(block.id);
        if (known) {
          sync.last = known;
          continue;
        }
        const parent = parentOf(block);
        if (!parent) throw cheat("Its headers don't connect.");
        sync.last = this.chain.checkHeader(block, parent);
        sync.ids.push(block.id);
        peer.useful = Date.now();
        await breathe(); // checking work takes time, so let the rest of the node run in between
        gone();
      }
    } catch (error) {
      for (const { id } of unknown) this.chain.proven.delete(id);
      if (!error.later) throw error;
      this.drop(peer); // a clock is wrong, theirs or ours, or our RandomX helper failed. Try again at the next announcement.
      return undefined;
    }
    if (far(sync.last)) return undefined;
    const ahead = sync.last && sync.last.work > this.chain.tip.work;
    if (ahead || sync.ids.length >= MAX_PLANNED) return this.nextBlock(peer);
    if (this.chain.tip.work >= peer.work) return this.nextBlock(peer); // someone else was faster
    if (!sync.last || sync.last.work <= before) throw cheat("It doesn't have the work it claims.");
    return this.ask(peer, TYPES.getHeaders, fromHex(sync.last.id));
  }

  // Asks for the next blocks of the plan, up to `AHEAD` at a time. The other node answers them in the order asked,
  // so the next one is usually already on its way while this node checks the last.
  nextBlock(peer) {
    const { sync } = peer;
    while (!sync.failed && sync.asked.length < AHEAD && sync.next < sync.ids.length) {
      const id = sync.ids[sync.next++];
      if (this.chain.entries.has(id)) continue; // another node brought it meanwhile
      sync.asked.push(id);
      this.ask(peer, TYPES.getBlock, fromHex(id));
    }
    if (sync.asked.length) return undefined;
    this.drop(peer);
    return this.sync(peer); // there may be more
  }

  // Ends the download plan. Its proven work goes too; another plan with the same blocks proves them again.
  drop(peer) {
    for (const id of peer.sync?.ids ?? []) this.chain.proven.delete(id);
    peer.sync = null;
  }

  async takeBlock(peer, body) {
    const { sync } = peer;
    const wanted = sync?.asked[0];
    if (!wanted || blockId(body.subarray(0, HEADER_SIZE)) !== wanted) throw cheat("It sent a block we didn't ask for.");
    sync.asked.shift();
    peer.asked = sync.asked.length ? Date.now() : 0; // the wait starts again for the next one that's on its way
    if (this.chain.randomx && !this.chain.proven.has(wanted) && !this.chain.entries.has(wanted)) {
      const header = body.subarray(0, HEADER_SIZE);
      const parent = this.chain.entries.get(decodeHeader(header).previous); // without it, add says so
      try {
        if (parent) await this.chain.prove([header], parent);
      } catch (error) {
        if (error.code !== 'later') throw error;
        sync.failed = true; // our RandomX helper failed: take the blocks on their way, then start again
      }
      if (peer.sync !== sync) return undefined; // the node left meanwhile
    }
    if (!sync.failed && !this.chain.entries.has(wanted)) this.chain.add(body); // unless another node brought it first
    this.relayed.in++;
    peer.useful = Date.now();
    this.nextBlock(peer);
  }

  async close() {
    this.closed = true;
    this.timers?.forEach(clearInterval);
    this.redials.forEach(clearTimeout);
    for (const { socket } of this.connections) socket.destroy();
    if (this.server?.listening) await new Promise(resolve => this.server.close(resolve));
  }
}

function drained(socket) {
  if (!socket.writableNeedDrain || socket.destroyed) return undefined;
  return new Promise(resolve => {
    const done = () => {
      socket.off('drain', done).off('close', done);
      resolve();
    };
    socket.on('drain', done).on('close', done);
  });
}
