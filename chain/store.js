// Saves every accepted block to one file, in order. Balances aren't saved: the node works them out
// from the blocks when it starts, so a crash can't leave them half-changed.
//
// Each record is: length 4 | SHA-256 of the block 32 | block
import { createHash } from 'node:crypto';
import { closeSync, fdatasyncSync, fstatSync, ftruncateSync, mkdirSync, openSync, readFileSync, readSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { MAX_BLOCK_SIZE } from './rules.js';

const HEAD = 36;
const sum = bytes => createHash('sha256').update(bytes).digest();

export function openStore(folder) {
  mkdirSync(folder, { recursive: true });
  const lock = join(folder, 'lock');
  takeLock(lock);
  const file = openSync(join(folder, 'blocks.dat'), 'a+');
  let end = fstatSync(file).size;

  const readAt = (at, length) => {
    const bytes = Buffer.alloc(length);
    for (let done = 0; done < length;) {
      const count = readSync(file, bytes, done, length - done, at + done);
      if (count === 0) return null;
      done += count;
    }
    return bytes;
  };
  const record = at => {
    const head = readAt(at, HEAD);
    const length = head?.readUInt32BE(0);
    if (!head || length > MAX_BLOCK_SIZE) return null;
    const bytes = readAt(at + HEAD, length);
    return bytes && sum(bytes).equals(head.subarray(4)) ? bytes : null;
  };
  // Moves everything after the last good block to its own file.
  const cutFrom = at => {
    const damaged = openSync(join(folder, `damaged-${at}-${Date.now()}.dat`), 'w');
    for (let from = at; from < end; from += MAX_BLOCK_SIZE) writeSync(damaged, readAt(from, Math.min(MAX_BLOCK_SIZE, end - from)));
    fdatasyncSync(damaged);
    closeSync(damaged);
    ftruncateSync(file, at);
    end = at;
  };

  return {
    *load() {
      for (let at = 0; at < end;) {
        const bytes = record(at);
        if (!bytes) return cutFrom(at);
        yield { place: at, bytes };
        at += HEAD + bytes.length;
      }
    },
    append(bytes) {
      const head = Buffer.alloc(HEAD);
      head.writeUInt32BE(bytes.length);
      sum(bytes).copy(head, 4);
      const whole = Buffer.concat([head, bytes]);
      for (let done = 0; done < whole.length;) done += writeSync(file, whole, done);
      fdatasyncSync(file);
      const place = end;
      end += whole.length;
      return place;
    },
    read(place) {
      const bytes = record(place);
      if (!bytes) throw new Error('A saved block is damaged. Start the node again to repair it.');
      return bytes;
    },
    close() {
      closeSync(file);
      rmSync(lock, { force: true });
    },
  };
}

function takeLock(lock) {
  try {
    writeFileSync(lock, String(process.pid), { flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (isRunning(Number(readFileSync(lock, 'utf8')))) {
      throw new Error("Another node is already using this folder. If you're sure it isn't, delete the file called lock.");
    }
    writeFileSync(lock, String(process.pid));
  }
}

function isRunning(id) {
  if (!id) return false;
  try {
    process.kill(id, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}
