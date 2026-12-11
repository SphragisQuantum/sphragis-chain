// NIST ACVP known answers for both signatures the chain uses: ML-DSA-65 (FIPS 204) and SLH-DSA-SHA2-128s (FIPS 205).
// Each case is a public key, a message, an optional context and a signature, with NIST's verdict: valid or not.
// The vectors come from usnistgov/ACVP-Server at a pinned commit (see `source` in each file).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ml_dsa65 } from '../../vendor/post-quantum/ml-dsa.js';
import { slh_dsa_sha2_128s } from '../../vendor/post-quantum/slh-dsa.js';
import { fromHex } from '../bytes.js';

const load = name => JSON.parse(readFileSync(new URL(`./vectors/${name}.json`, import.meta.url)));
const bytes = hex => fromHex(hex.toLowerCase());

function check(scheme, cases, label) {
  let valid = 0;
  for (const c of cases) {
    const [pk, message, signature] = [bytes(c.pk), bytes(c.message), bytes(c.signature)];
    let answer;
    try {
      answer = c.internal
        ? scheme.internal.verify(signature, message, pk)
        : scheme.verify(signature, message, pk, c.context ? { context: bytes(c.context) } : {});
    } catch {
      answer = false; // a malformed key or signature counts as not valid
    }
    assert.equal(answer, c.passed, `${label} case ${c.tcId}${c.reason ? ` (${c.reason})` : ''}`);
    if (answer) valid++;
  }
  return valid;
}

test('ML-DSA-65 gives NIST’s answer for every ACVP signature check', () => {
  const { cases } = load('acvp-ml-dsa-65');
  assert.equal(cases.length, 30);
  assert.equal(check(ml_dsa65, cases, 'ML-DSA-65'), cases.filter(c => c.passed).length);
  assert.ok(cases.some(c => !c.passed) && cases.some(c => c.passed), 'both kinds are tested');
});

test('SLH-DSA-SHA2-128s gives NIST’s answer for every ACVP signature check', () => {
  const { cases } = load('acvp-slh-dsa-sha2-128s');
  assert.equal(cases.length, 28);
  assert.equal(check(slh_dsa_sha2_128s, cases, 'SLH-DSA-SHA2-128s'), cases.filter(c => c.passed).length);
  assert.ok(cases.some(c => !c.passed) && cases.some(c => c.passed), 'both kinds are tested');
});
