import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeAddress, encodeAddress } from '../address.js';

const bytes = Uint8Array.from({ length: 32 }, (_, i) => i * 7);

test('an address turns back into the same 32 bytes', () => {
  const text = encodeAddress(bytes);
  assert.match(text, /^0x[0-9a-f]{64}$/);
  assert.deepEqual(decodeAddress(text), bytes);
});

test('an Ethereum address is refused, and the message says why', () => {
  for (const wrong of ['0x52908400098527886e0f7030069857d2e4169ee7', '0x52908400098527886E0F7030069857D2E4169EE7']) {
    assert.throws(() => decodeAddress(wrong), /Ethereum address/);
  }
});

test('an address has only one written form', () => {
  const text = encodeAddress(bytes);
  for (const wrong of [text.toUpperCase(), `0x${text.slice(2).toUpperCase()}`, ` ${text}`, `${text} `, text.slice(1), text.slice(2), `${text}0`, text.slice(0, -1), text.replace('a', 'g'), '', null, 42, 'x'.repeat(1e6)]) {
    assert.throws(() => decodeAddress(wrong), /address/);
  }
});
