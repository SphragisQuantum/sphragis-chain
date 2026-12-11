// A block: its one valid byte form, its id and its mining check. The payments come right after the header,
// one after another. Each starts with its version, which sets its size.
//
//   version 1 | height 4 | previous 32 | payments 32 | miner 32 | time 8 | nonce 8
import { createHash, scryptSync } from 'node:crypto';
import { decodeAddress, encodeAddress } from './address.js';
import { concat, fromHex, fromNumber, text, toHex, toNumber } from './bytes.js';
import { decodePayments, sizeOf } from './payment.js';
import { Refused } from './refused.js';
import { genesisOf, maxBlockSize, SCRYPT } from './rules.js';

const VERSION = 1;
export const HEADER_SIZE = 117;

const hash = (label, bytes) => createHash('sha256').update(label).update(bytes).digest('hex');
export const blockId = header => hash('Sphragis block v1\n', header);
export const genesisId = network => genesisOf(network); // see genesisFor in rules.js
// Covers every byte of the payments, signatures too.
export const paymentsHash = body => hash('Sphragis block payments v1\n', body);
export const powHash = header => toNumber(scryptSync(header, header, 32, SCRYPT));

export const encodeHeader = ({ height, previous, payments, miner, time, nonce }) => concat(
  fromNumber(VERSION, 1), fromNumber(height, 4), fromHex(previous, 32), fromHex(payments, 32),
  decodeAddress(miner), fromNumber(time, 8), fromNumber(nonce, 8),
);

export function decodeHeader(bytes) {
  if (bytes.length !== HEADER_SIZE) throw new Refused('This block header has the wrong size.', { cheat: true });
  if (bytes[0] !== VERSION) throw new Refused('This block has an unknown version.', { cheat: true });
  const time = toNumber(bytes.subarray(101, 109));
  if (time > BigInt(Number.MAX_SAFE_INTEGER)) throw new Refused("This block's time is impossible.", { cheat: true });
  return {
    id: blockId(bytes),
    header: Uint8Array.from(bytes), // a copy, so keeping the header doesn't keep the whole block in memory
    height: Number(toNumber(bytes.subarray(1, 5))),
    previous: toHex(bytes.subarray(5, 37)),
    payments: toHex(bytes.subarray(37, 69)),
    miner: encodeAddress(bytes.subarray(69, 101)),
    time: Number(time),
  };
}

// True if the payments, each sized by its version byte, fill the body exactly.
function fits(body) {
  let at = 0;
  while (at < body.length) at += sizeOf(body[at]) ?? Infinity;
  return at === body.length;
}

// Checks the size and that the payments belong to this header, before reading each payment.
// The largest size depends on the height, so the height is read first.
export function decodeBlock(bytes, network) {
  const body = bytes.subarray(HEADER_SIZE);
  const height = bytes.length < HEADER_SIZE ? 0 : Number(toNumber(bytes.subarray(1, 5)));
  if (bytes.length < HEADER_SIZE || bytes.length > maxBlockSize(network, height) || !fits(body)) {
    throw new Refused('This block has the wrong size.', { cheat: true });
  }
  const header = decodeHeader(bytes.subarray(0, HEADER_SIZE));
  if (paymentsHash(body) !== header.payments) throw new Refused("This block's payments don't match its header.", { cheat: true });
  return { ...header, payments: decodePayments(body, network) };
}
