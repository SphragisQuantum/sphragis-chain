// One mining thread: tries numbers until a block has enough work or there's a newer job.
import { parentPort, workerData } from 'node:worker_threads';
import { powHash } from './block.js';
import { fromNumber } from './bytes.js';

parentPort.on('message', ({ job, header, target }) => {
  // Each thread starts far away from the others, and at a random place: nodes that mine to the same address build the
  // same block, and without this they would try the same numbers in the same order and find the same blocks.
  const random = new BigUint64Array(1);
  crypto.getRandomValues(random);
  for (let nonce = (BigInt(workerData.index) << 56n) | (random[0] >> 8n); Atomics.load(workerData.job, 0) === job; nonce++) {
    header.set(fromNumber(nonce, 8), header.length - 8);
    if (workerData.tries) Atomics.add(workerData.tries, 0, 1n);
    if (powHash(header) <= target) {
      parentPort.postMessage({ job, header });
      return;
    }
  }
});
