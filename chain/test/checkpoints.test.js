// Checkpoints: blocks every node of a version agrees on. No other block is taken at those heights, and a node never
// leaves a checkpoint block it has, so the chain up to the newest checkpoint can't be rewritten.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Chain } from '../chain.js';
import { makeBlock, memoryStore, mine, mineMany, network, newChain, person } from './helpers.js';

// A chain of ten blocks, and the same network with its fifth block as a checkpoint.
function setup() {
  const first = newChain();
  mineMany(first, 10);
  const blocks = first.best.slice(1).map(entry => first.blockBytes(entry));
  const withCheckpoint = { ...network, checkpoints: { 5: first.best[5].id } };
  return { first, blocks, withCheckpoint };
}

test('a node takes the checkpoint block and refuses any other block at that height', () => {
  const { first, blocks, withCheckpoint } = setup();
  const chain = newChain({ network: withCheckpoint });
  for (const bytes of blocks.slice(0, 4)) chain.add(bytes);
  assert.equal(chain.checkpointHeight(), 0, 'not there yet');
  const other = makeBlock(chain, { miner: person('eve').address }); // real work, the right parent, but not the agreed block
  assert.throws(() => chain.add(other), error => /checkpoint/.test(error.message) && !error.cheat);
  assert.equal(chain.tip.height, 4);
  for (const bytes of blocks.slice(4)) chain.add(bytes);
  assert.equal(chain.tip.id, first.tip.id);
  assert.equal(chain.checkpointHeight(), 5);
});

test('a node never leaves a checkpoint block it has, even when it is not caught up', () => {
  const { blocks, withCheckpoint } = setup();
  const chain = newChain({ network: withCheckpoint });
  for (const bytes of blocks) chain.add(bytes);
  chain.alone = true; // as after a long time with no other node: the 6-block limit is off
  assert.equal(chain.synced(), false);

  // A branch that splits below the checkpoint, at height 3. Its block at height 4 is no checkpoint, so it is a valid
  // block, but the branch may never win: winning would drop the checkpoint block.
  const low = chain.add(makeBlock(chain, { parent: chain.best[3], miner: person('eve').address }));
  assert.equal(chain.tooDeep(low), true);
  assert.throws(() => chain.add(makeBlock(chain, { parent: low, miner: person('eve').address })), /checkpoint/, 'and its next block would be at the checkpoint height');
  assert.equal(chain.isBest(chain.entries.get(withCheckpoint.checkpoints[5])), true);

  // Above the checkpoint nothing changes: a node that is not caught up follows the branch with the most work.
  let side = chain.best[7];
  for (let i = 0; i < 4; i++) side = chain.add(makeBlock(chain, { parent: side, miner: person('eve').address }));
  assert.equal(chain.tip.id, side.id, 'the longer branch from height 7 won');
  assert.equal(chain.checkpointHeight(), 5);
});

test('a chain saved before a checkpoint existed still loads, and without checkpoints nothing changes', () => {
  const other = newChain();
  mineMany(other, 8, { miner: person('eve').address });
  const { withCheckpoint } = setup();
  assert.notEqual(other.best[5].id, withCheckpoint.checkpoints[5]);
  // The node's own disk holds a branch without the checkpoint block: it starts, and reports no checkpoint.
  const reopened = new Chain({ network: withCheckpoint, store: memoryStore(other.best.slice(1).map(entry => other.blockBytes(entry))) });
  assert.equal(reopened.tip.height, 8);
  assert.equal(reopened.checkpointHeight(), 0);
  // No checkpoints: any block with enough work on the right parent is fine at any height.
  const plain = newChain();
  mineMany(plain, 4);
  mine(plain, { miner: person('eve').address });
  assert.equal(plain.tip.height, 5);
  assert.equal(plain.checkpointHeight(), 0);
});
