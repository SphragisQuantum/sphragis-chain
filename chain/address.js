// Addresses are 32 bytes, written as 0x and 64 hex digits. The same address works on every Sphragis network.
// Signatures include the network's name, so a payment can't be copied to another one.
// Lowercase only, so each address has one written form. They're longer than Ethereum's 40 digits on purpose:
// an Ethereum address is refused, because an Ethereum key can't sign a Sphragis payment and the coins would be lost.
import { Refused } from './refused.js';

const ADDRESS = /^0x[0-9a-f]{64}$/;
const ETHEREUM = /^0x[0-9a-fA-F]{40}$/;

export function encodeAddress(bytes) {
  return `0x${Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')}`;
}

export function decodeAddress(address) {
  if (typeof address !== 'string' || !ADDRESS.test(address)) {
    throw new Refused(typeof address === 'string' && ETHEREUM.test(address)
      ? 'This looks like an Ethereum address. A Sphragis address is longer: 0x and 64 more characters.'
      : 'This is not a Sphragis address. Addresses start with 0x and have 64 more characters, in lowercase.');
  }
  return Uint8Array.from(address.slice(2).match(/../g), pair => parseInt(pair, 16));
}
