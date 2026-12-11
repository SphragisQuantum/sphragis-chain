// LWMA, a well-known method for small blockchains: it looks at how fast the last 90 blocks came, and newer
// blocks count more. Whole numbers only. It recovers quickly when miners come, go, or all stop for a day.
// A block counts as mined when its scrypt result is at or below the target, so a lower target is harder.
import { DIFFICULTY_BLOCKS } from './rules.js';

const LONGEST = 6n; // a gap counts as at most this many block times
const MAX_JUMP = 10n; // how much harder it can get compared with the last blocks
// Emergency easing, for when most miners leave at once: a block that comes 20 block times or more after its parent
// needs half the work, and half again for every 10 block times more. It starts at 20, not 10, because a block's time
// may be up to 600 seconds (10 block times on the testnet) ahead of the clock, so nobody can claim it without a real
// wait of at least 10 block times with no block.
export const EASE_AFTER = 20n;
export const EASE_EVERY = 10n;
const MAX_EASE = 64n;

// How many times the work is halved for a block with this time on top of `parent`.
export function easing({ blockSeconds }, parent, time) {
  if (time === undefined || parent.height === 0) return 0n;
  const gap = BigInt(time - parent.time);
  const onTime = BigInt(blockSeconds);
  if (gap < EASE_AFTER * onTime) return 0n;
  const halvings = 1n + (gap - EASE_AFTER * onTime) / (EASE_EVERY * onTime);
  return halvings < MAX_EASE ? halvings : MAX_EASE;
}

// How many tries a block with this target takes on average.
export const workOf = target => 2n ** 256n / (target + 1n);

// The target for the block after `parent`. With the new block's `time`, it includes the emergency easing.
export function nextTarget(network, parent, time) {
  const target = steadyTarget(network, parent);
  const halvings = easing(network, parent, time);
  if (!halvings) return target;
  const eased = ((target + 1n) << halvings) - 1n; // half the work for each halving
  return eased > network.easiest ? network.easiest : eased;
}

function steadyTarget({ blockSeconds, easiest }, parent) {
  const blocks = []; // newest first, and one extra to know when the oldest began
  for (let block = parent; block.height > 0 && blocks.length <= DIFFICULTY_BLOCKS; block = block.parent) blocks.push(block);
  if (blocks.length < 2) return easiest;

  // Until there are enough blocks, the missing ones count as on time, with the starting difficulty.
  const onTime = BigInt(blockSeconds);
  const missing = BigInt(DIFFICULTY_BLOCKS - blocks.length + 1);
  let weight = missing;
  let seconds = (onTime * missing * (missing + 1n)) / 2n;
  let work = workOf(easiest) * missing;
  let before = blocks.pop().time;
  for (const { time, difficulty } of blocks.reverse()) {
    const ended = Math.max(time, before + 1); // a clock that goes back can't undo time that was counted
    const took = BigInt(ended - before);
    before = ended;
    weight++;
    seconds += weight * (took < LONGEST * onTime ? took : LONGEST * onTime);
    work += difficulty;
  }

  const expected = (onTime * weight * (weight + 1n)) / 2n;
  if (seconds < expected / MAX_JUMP) seconds = expected / MAX_JUMP;
  const difficulty = (work * expected) / (weight * seconds);
  const target = 2n ** 256n / (difficulty > 0n ? difficulty : 1n) - 1n;
  return target > easiest ? easiest : target;
}
