// sphragis identity: makes or shows a node identity with no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canEncrypt } from '../links.js';

const skip = !canEncrypt() && 'this Node.js has no ML-KEM-768 or ML-DSA-65';
const run = (...args) => spawnSync(process.execPath, [join(import.meta.dirname, '..', 'identity-cli.js'), ...args], { encoding: 'utf8' });
const temp = t => {
  const folder = mkdtempSync(join(import.meta.dirname, '.tmp-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
};

test('identity makes the file once and shows the same fingerprint after', { skip }, t => {
  const folder = temp(t), file = join(folder, 'identity.pem');
  const first = run('--folder', folder);
  assert.equal(first.status, 0);
  const [line, made] = first.stdout.trim().split('\n');
  assert.match(line, /^This node's identity: [0-9a-f]{64}$/);
  assert.equal(made, `Made ${file}. Back it up off this computer: losing it means a new release.`);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  const bytes = readFileSync(file);
  const second = run('--folder', folder);
  assert.equal(second.status, 0);
  assert.equal(second.stdout, `${line}\n`, 'the same fingerprint and no Made line');
  assert.deepEqual(readFileSync(file), bytes);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
});

test('identity stops on a damaged file and on an unknown option', { skip }, t => {
  const folder = temp(t);
  writeFileSync(join(folder, 'identity.pem'), 'not a key');
  const damaged = run('--folder', folder);
  assert.equal(damaged.status, 1);
  assert.match(damaged.stderr, /can't be read/);
  const unknown = run('--bogus');
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Usage: sphragis identity/);
});
