import test from 'node:test';
import assert from 'node:assert/strict';
import { Miner } from '../miner.js';
import { Queue } from '../queue.js';
import { newChain, person, until } from './helpers.js';

test('the miner finds blocks in its own thread and stops when asked', async () => {
  const chain = newChain();
  const miner = new Miner({ chain, queue: new Queue(chain), address: person('ana').address });
  chain.onChange = () => miner.update();
  await until(() => chain.tip.height >= 3);
  await miner.close();
  const { height } = chain.tip;
  assert.equal(chain.tip.miner, person('ana').address);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(chain.tip.height, height);
});
