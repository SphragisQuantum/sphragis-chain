// sphragis identity: makes this node's identity.pem if there is none and shows its fingerprint. It needs no network and
// reads no rules, so a network's seed identity can be known before the network exists.
//   node identity-cli.js [--folder <dir>]    default: the current directory
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadIdentity } from './identity.js';

const usage = 'Usage: sphragis identity [--folder <dir>]\n  Makes identity.pem in the folder (default: the current directory) if there is none, and shows its identity.';
try {
  const { values } = parseArgs({ options: { folder: { type: 'string', default: '.' } }, allowPositionals: false });
  const folder = resolve(values.folder), file = join(folder, 'identity.pem'), existed = existsSync(file);
  const { fingerprint } = loadIdentity(folder);
  console.log(`This node's identity: ${fingerprint}`);
  if (!existed) console.log(`Made ${file}. Back it up off this computer: losing it means a new release.`);
} catch (error) {
  console.error(error.code?.startsWith('ERR_PARSE_ARGS') ? `${error.message}\n${usage}` : error.message);
  process.exit(1);
}
