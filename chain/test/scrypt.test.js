import test from 'node:test';
import assert from 'node:assert/strict';
import { powHash } from '../block.js';
import { toNumber } from '../bytes.js';
import { scrypt } from '../scrypt.js';

test("the browser's mining function gives the same answers as Node's", () => {
  for (let i = 0; i < 5; i++) {
    const header = crypto.getRandomValues(new Uint8Array(117));
    assert.equal(toNumber(scrypt(header)), powHash(header));
  }
});
