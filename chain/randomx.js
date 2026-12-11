// Talks to the RandomX helper (tools/randomx/helper.c), a separate program because RandomX is C and the node is not.
// One line each way; every request has an id, so answers may come back in any order.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { HEADER_SIZE } from './block.js';
import { fromHex, text, toHex } from './bytes.js';
import { Refused } from './refused.js';
import { RANDOMX_SUMS } from './randomx-sums.js';

const TIMEOUT = 30_000; // an answer that takes longer than this is given up on, and the helper started again
const WINDOW = 60_000; // restarts are counted over this long
// RandomX's own test a: a helper that gets it wrong would call honest blocks cheats, so it never starts.
const TEST = [text('test key 000'), text('This is a test'), 0x639183aae1bf4c9a35884cb46b09cad9175f04efd7684e7262a0ac1c2f0b4e3fn];

// The platform's name as tools/randomx/build.sh names its folder.
export function platformName() {
  const name = { darwin: 'mac', win32: 'windows', linux: 'linux' }[process.platform] + '-' + process.arch;
  return ['mac-arm64', 'mac-x64', 'windows-x64', 'linux-x64', 'linux-arm64'].includes(name) ? name : `${process.platform}-${process.arch}`;
}

// The helper this version was built with: where it is, whether it is there ('ok', 'missing' or 'wrong'), and how to
// get it back (`fix`): an installed copy has no tools folder to build it with. sphragis doctor checks it the same way.
export function builtInHelper(sums = RANDOMX_SUMS) {
  const platform = platformName();
  const path = fileURLToPath(new URL(`./bin/${platform}/sphragis-randomx${process.platform === 'win32' ? '.exe' : ''}`, import.meta.url));
  const state = !existsSync(path) ? 'missing' : createHash('sha256').update(readFileSync(path)).digest('hex') === sums[platform] ? 'ok' : 'wrong';
  const fix = existsSync(fileURLToPath(new URL('../../tools/randomx/build.sh', import.meta.url))) ? 'Build it again: sh tools/randomx/build.sh' : 'Install Sphragis again';
  return { platform, path, state, fix };
}

// A failure of the helper, not of the block or payment: callers try again later.
function later(message) {
  const error = new Refused(message, { later: true });
  error.code = 'later';
  return error;
}

export class RandomX {
  // Without `file`, runs the helper this version was built with, and only if its SHA-256 matches.
  // Either way it must hash RandomX's test vector right first. `sums`, `restarts` and `timeout` are for tests.
  static async start({ file, log = () => {}, sums = RANDOMX_SUMS, restarts = 5, timeout = TIMEOUT } = {}) {
    const helper = builtInHelper(sums);
    let fix = `${helper.fix}, or name one with --randomx-helper <file>.`;
    if (file) {
      fix = 'Check the path given with --randomx-helper.';
      if (!existsSync(file)) throw new Error(`There is no RandomX helper at ${file}. ${fix}`);
      log(`Using a RandomX helper that this version of Sphragis doesn't know: ${file}.`);
    } else {
      if (helper.state === 'missing') throw new Error(`There is no RandomX helper for ${helper.platform} at ${helper.path}. ${fix}`);
      if (helper.state === 'wrong') throw new Error(`The RandomX helper for ${helper.platform} at ${helper.path} is not the one this version of Sphragis was built with. ${fix}`);
    }
    const rx = new RandomX(file ?? helper.path, log, restarts, timeout);
    const hash = await rx.run().then(() => rx.hash(TEST[0], TEST[1]), error => ({ error })).catch(error => ({ error }));
    if (hash !== TEST[2]) {
      await rx.close();
      throw new Error(hash.error ? `The RandomX helper at ${rx.path} doesn't run on this computer (${hash.error.message}). ${fix}` : `The RandomX helper at ${rx.path} gets RandomX's test hash wrong, so it can't check blocks. ${fix}`);
    }
    rx.ready = true; // from here on, a helper that stops is started again
    return rx;
  }

  constructor(path, log, restarts, timeout = TIMEOUT) {
    Object.assign(this, { path, log, restarts, timeout });
    this.next = 0;
    this.waiting = new Map(); // id -> { line, resolve, reject, timer }, for hash and stop
    this.jobs = new Map(); // id -> { line, found, tries, error }, for mine
    this.started = []; // when each restart happened
  }

  // Starts the helper and sends it everything still unanswered.
  async run() {
    const child = (this.child = spawn(this.path, [], { stdio: ['pipe', 'pipe', 'pipe'] }));
    let gone = false;
    const end = () => {
      if (!gone) (gone = true), this.ended(child);
    };
    child.on('error', end);
    child.on('close', end);
    child.stdin.on('error', () => {}); // a write to a helper that just died: 'close' handles it
    createInterface({ input: child.stdout }).on('line', (line) => this.answer(line, child));
    createInterface({ input: child.stderr }).on('line', (line) => this.log(line));
    for (const { line } of [...this.waiting.values(), ...this.jobs.values()]) child.stdin.write(line + '\n');
    await new Promise((resolve, reject) => child.once('spawn', resolve).once('error', reject));
  }

  ended(child) {
    if (child !== this.child || this.closed) return;
    this.child = null;
    if (!this.ready) return this.failAll(later('The RandomX helper stopped.')); // during the start's test
    if (this.canRestart()) {
      this.log('The RandomX helper stopped. Starting it again.');
      this.started.push(Date.now());
      this.run().catch(() => {}); // a helper that can't start ends again, through 'error'
      return;
    }
    this.failAll(later('The RandomX helper keeps stopping. Try again in a minute.'));
  }

  canRestart() {
    this.started = this.started.filter((time) => Date.now() - time < WINDOW);
    return this.started.length < this.restarts;
  }

  failAll(error) {
    for (const [id, { reject, timer }] of this.waiting) clearTimeout(timer), this.waiting.delete(id), reject(error);
    for (const [id, job] of this.jobs) this.jobs.delete(id), this.failed(job, error);
  }

  failed(job, error) {
    if (job.error) job.error(error);
    else this.log(`Mining stopped: ${error.message}`);
  }

  // A line the helper should never write means it is broken: it is stopped, and started again like one that died.
  answer(line, child) {
    try {
      this.read(line);
    } catch {
      this.log(`The RandomX helper wrote a line that makes no sense, so it is started again: ${line.slice(0, 200)}`);
      child.kill();
    }
  }

  read(line) {
    const [id, word, ...rest] = line.split(' ');
    // A stop shares its job's id, so the job's last tries line must not answer it.
    const asked = word !== 'tries' && word !== 'found' && this.waiting.get(id);
    if (asked) {
      this.waiting.delete(id);
      clearTimeout(asked.timer);
      if (word === 'error') return asked.reject(later(`The RandomX helper said: ${rest.join(' ')}`));
      const expected = asked.line.startsWith('stop ') ? /^stopped$/ : /^[0-9a-f]{64}$/;
      if (!expected.test(word) || rest.length) {
        asked.reject(later('The RandomX helper gave an answer that makes no sense.'));
        throw new Error('bad answer');
      }
      return asked.resolve(word);
    }
    const job = this.jobs.get(id);
    if (!job) return; // nobody waits for it, like a tries line after a stop
    if (word === 'tries') {
      if (!/^\d+$/.test(rest[0]) || rest.length !== 1) throw new Error('bad tries');
      job.tries(Number(rest[0]));
    } else if (word === 'found') {
      const header = fromHex(rest[0], HEADER_SIZE); // throws if it isn't a header
      if (rest.length !== 1) throw new Error('bad found');
      this.jobs.delete(id), job.found(header);
    } else if (word === 'error') this.jobs.delete(id), this.failed(job, later(`The RandomX helper said: ${rest.join(' ')}`));
  }

  // Sends a request and waits for its one answer.
  ask(id, line) {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(later('The RandomX helper is closed.'));
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(later('The RandomX helper took too long to answer.'));
        this.child?.kill(); // a helper that hangs is started again, and gets the other requests once more
      }, this.timeout);
      this.waiting.set(id, { line, resolve, reject, timer });
      this.send(line);
    });
  }

  // Writes to the helper, or starts it again first if it stopped and enough time has passed.
  send(line) {
    if (this.child) return this.child.stdin.write(line + '\n');
    if (!this.canRestart()) return this.failAll(later('The RandomX helper keeps stopping. Try again in a minute.'));
    this.started.push(Date.now());
    this.run().catch(() => {}); // run sends everything waiting, this line included
  }

  async hash(key, header) {
    const id = String(++this.next);
    return BigInt('0x' + (await this.ask(id, `hash ${id} ${toHex(key)} ${toHex(header)}`)));
  }

  // Mines until a header meets `target`: `found(header)` once, and `tries(n)` about once a second with the tries since
  // the last call. `error(error)`, if given, hears of a job that ended without a header.
  mine({ key, header, target, threads }, { found, tries, error }) {
    const id = String(++this.next);
    const job = { line: `mine ${id} ${toHex(key)} ${toHex(header)} ${target.toString(16).padStart(64, '0')} ${threads}`, found, tries, error };
    if (this.closed) this.failed(job, later('The RandomX helper is closed.'));
    else this.jobs.set(id, job), this.send(job.line);
    return id;
  }

  async stop(id) {
    if (!this.jobs.delete(id)) return; // already ended, or never started
    await this.ask(id, `stop ${id}`);
  }

  async close() {
    this.closed = true;
    this.failAll(later('The RandomX helper is closed.'));
    const { child } = this;
    this.child = null;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise((resolve) => {
      child.once('close', resolve);
      child.kill();
    });
  }
}
