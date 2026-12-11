// The reserve's signers for tests: key pairs from fixed seeds, so every run signs with the same keys.
import { createKeys } from '../../payment.js';
import { COIN, makeNetwork } from '../../rules.js';

const keysFrom = n => createKeys(new Uint8Array(32).fill(n), new Uint8Array(48).fill(n));

export const SIGNERS = [1, 2, 3, 4, 5].map(keysFrom);
export const NEXT_SIGNERS = [6, 7, 8, 9, 10].map(keysFrom); // for signer changes

export const publicKeys = signers => signers.map(keys => ({ lattice: keys.lattice.publicKey, hash: keys.hash.publicKey }));

// A network like `instant` with a reserve in small numbers, so tests reach every limit in a few blocks.
// `overrides` replaces fields of the reserve.
export const reserveNetwork = (overrides = {}) => makeNetwork('Sphragis reserve test', 'sphragis-reserve-test', 60, 1n, Date.UTC(2026, 11, 3) / 1000, {
  reserve: { signers: publicKeys(SIGNERS), cap: 1000n * COIN, daily: 100n * COIN, dailyBlocks: 10, window: 40, delay: 5, spread: 20, ...overrides },
});
