// Several wallets, each with a name. A wallet is one locked file: <folder>/<name>.json.
// The wallet from before names existed (wallet.json, or the file in SPHRAGIS_WALLET) stays where it is and is called
// "main", so nothing moves and older installs keep working. Nothing secret is read here: only names and addresses.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export const MAIN = 'main';
const NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;

// Empty when the name is fine, else what's wrong with it, in words for a person.
export function nameProblem(name) {
  if (typeof name !== 'string' || !NAME.test(name)) return 'A wallet name is 1 to 32 small letters, digits, - or _, starting with a letter or digit. For example: savings';
  return '';
}

// `mainFile` is the first wallet's file. The others live in `folder`, which is "wallets" next to it unless told otherwise.
export function walletStore({ mainFile, folder = join(dirname(resolve(mainFile)), 'wallets') }) {
  const marker = join(folder, 'default'); // a one-line file holding the default wallet's name
  const fileOf = name => (name === MAIN ? resolve(mainFile) : join(folder, `${name}.json`));
  const has = name => !nameProblem(name) && existsSync(fileOf(name));
  const names = () => {
    let found = [];
    try {
      found = readdirSync(folder).filter(file => file.endsWith('.json')).map(file => file.slice(0, -5)).filter(name => name !== MAIN && !nameProblem(name));
    } catch { /* no folder yet: only the main wallet, if there is one */ }
    return [...(existsSync(fileOf(MAIN)) ? [MAIN] : []), ...found.sort()];
  };
  return {
    folder, fileOf, has, names,
    // The wallet used when none is named: the one chosen with `use`, else main, else the only one there is.
    default() {
      try {
        const chosen = readFileSync(marker, 'utf8').trim();
        if (has(chosen)) return chosen;
      } catch { /* none chosen */ }
      const all = names();
      return all.includes(MAIN) || !all.length ? MAIN : all[0];
    },
    setDefault(name) {
      mkdirSync(folder, { recursive: true });
      writeFileSync(`${marker}.new`, `${name}\n`);
      renameSync(`${marker}.new`, marker);
    },
    // Makes sure the folder is there before a new wallet file is written. Only the owner may look inside.
    prepare(name) {
      if (name !== MAIN) mkdirSync(folder, { recursive: true, mode: 0o700 });
      return fileOf(name);
    },
    // Every wallet with what its file says without the password: the address, and what kind of file it is.
    list() {
      const chosen = this.default();
      return names().map(name => {
        const file = fileOf(name);
        try {
          const wallet = JSON.parse(readFileSync(file, 'utf8'));
          if (!/^0x[0-9a-f]{64}$/.test(wallet.address)) throw new Error('no address');
          return { name, file, address: wallet.address, kind: wallet.type === 'sphragis-wallet' ? '24 words' : 'older file', default: name === chosen };
        } catch {
          return { name, file, address: null, kind: 'not a wallet file', default: name === chosen };
        }
      });
    },
  };
}
