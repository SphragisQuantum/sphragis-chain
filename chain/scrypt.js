// The mining function, written for browsers. It gives the same answers as Node's own scrypt.
import { hmac } from '../vendor/hashes/hmac.js';
import { sha256 } from '../vendor/hashes/sha2.js';

const N = 4096, R = 8, WORDS = 32 * R, memory = new Uint32Array(N * WORDS), x = new Uint32Array(WORDS), y = new Uint32Array(WORDS), s = new Uint32Array(16);
const LITTLE = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
function stretch(password, salt, length) {                       // PBKDF2 with one round
  const out = new Uint8Array(length), input = new Uint8Array(salt.length + 4); input.set(salt);
  for (let i = 1, at = 0; at < length; i++, at += 32) { input[input.length - 1] = i; out.set(hmac(sha256, password, input).subarray(0, length - at), at); }
  return out;
}
function mix(from, to) {                                         // scrypt's block mix, with Salsa20/8
  for (let j = 0; j < 16; j++) s[j] = from[WORDS - 16 + j];
  for (let i = 0; i < 2 * R; i++) {
    for (let j = 0; j < 16; j++) s[j] ^= from[i * 16 + j];
    let a = s[0] | 0, b = s[1] | 0, c = s[2] | 0, d = s[3] | 0, e = s[4] | 0, f = s[5] | 0, g = s[6] | 0, h = s[7] | 0, k = s[8] | 0, l = s[9] | 0, m = s[10] | 0, n = s[11] | 0, o = s[12] | 0, p = s[13] | 0, q = s[14] | 0, r = s[15] | 0, t = 0;
    for (let z = 0; z < 4; z++) {
      t = a + o | 0; e ^= t << 7 | t >>> 25; t = e + a | 0; k ^= t << 9 | t >>> 23; t = k + e | 0; o ^= t << 13 | t >>> 19; t = o + k | 0; a ^= t << 18 | t >>> 14;
      t = f + b | 0; l ^= t << 7 | t >>> 25; t = l + f | 0; p ^= t << 9 | t >>> 23; t = p + l | 0; b ^= t << 13 | t >>> 19; t = b + p | 0; f ^= t << 18 | t >>> 14;
      t = m + g | 0; q ^= t << 7 | t >>> 25; t = q + m | 0; c ^= t << 9 | t >>> 23; t = c + q | 0; g ^= t << 13 | t >>> 19; t = g + c | 0; m ^= t << 18 | t >>> 14;
      t = r + n | 0; d ^= t << 7 | t >>> 25; t = d + r | 0; h ^= t << 9 | t >>> 23; t = h + d | 0; n ^= t << 13 | t >>> 19; t = n + h | 0; r ^= t << 18 | t >>> 14;
      t = a + d | 0; b ^= t << 7 | t >>> 25; t = b + a | 0; c ^= t << 9 | t >>> 23; t = c + b | 0; d ^= t << 13 | t >>> 19; t = d + c | 0; a ^= t << 18 | t >>> 14;
      t = f + e | 0; g ^= t << 7 | t >>> 25; t = g + f | 0; h ^= t << 9 | t >>> 23; t = h + g | 0; e ^= t << 13 | t >>> 19; t = e + h | 0; f ^= t << 18 | t >>> 14;
      t = m + l | 0; n ^= t << 7 | t >>> 25; t = n + m | 0; k ^= t << 9 | t >>> 23; t = k + n | 0; l ^= t << 13 | t >>> 19; t = l + k | 0; m ^= t << 18 | t >>> 14;
      t = r + q | 0; o ^= t << 7 | t >>> 25; t = o + r | 0; p ^= t << 9 | t >>> 23; t = p + o | 0; q ^= t << 13 | t >>> 19; t = q + p | 0; r ^= t << 18 | t >>> 14;
    }
    s[0] += a; s[1] += b; s[2] += c; s[3] += d; s[4] += e; s[5] += f; s[6] += g; s[7] += h; s[8] += k; s[9] += l; s[10] += m; s[11] += n; s[12] += o; s[13] += p; s[14] += q; s[15] += r;
    const at = ((i >> 1) + (i & 1 ? R : 0)) * 16; for (let j = 0; j < 16; j++) to[at + j] = s[j];
  }
}
export function scrypt(bytes) {
  if (!LITTLE) throw Error("This device can't mine.");
  x.set(new Uint32Array(stretch(bytes, bytes, WORDS * 4).buffer)); let a = x, b = y;
  for (let i = 0; i < N; i++) { memory.set(a, i * WORDS); mix(a, b); [a, b] = [b, a]; }
  for (let i = 0; i < N; i++) { const at = (a[WORDS - 16] & (N - 1)) * WORDS; for (let j = 0; j < WORDS; j++) a[j] ^= memory[at + j]; mix(a, b); [a, b] = [b, a]; }
  return stretch(bytes, new Uint8Array(a.slice().buffer), 32);
}
