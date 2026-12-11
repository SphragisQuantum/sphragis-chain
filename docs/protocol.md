# Sphragis protocol (version 1)

The consensus rules of the Sphragis chain, as built in `chain/`. Every node must follow these exactly; a node that
follows different rules is on a different chain. Where this text and the code disagree, the code (`chain/rules.js`,
`payment.js`, `block.js`, `chain.js`, `difficulty.js`) is what runs, and this text must be fixed.

All numbers are unsigned and big-endian. `||` joins bytes. `sha256` is SHA-256. Text is UTF-8. "Units" are the
smallest amount: 1 SPHR = 100,000,000 units.

## 1. Networks

| | `testnet` | `local` | `instant` (tests only) |
|---|---|---|---|
| Name (signed in everything) | `sphragis-testnet-1` | `sphragis-local` | `sphragis-instant` |
| Target block time | 60 s | 5 s | 60 s |
| Starting work (tries per block) | 2,048 | 100 | 1 |
| Earliest block time | 1796256000 (3 Dec 2026 UTC) | same | same |
| Reward | 10 SPHR, flat | 10 SPHR, flat | 10 SPHR, flat |

`easiest = 2^256 / startWork - 1`. No target may be above it.

Mainnet isn't defined yet. Its reward schedule is (section 8).

## 2. Addresses

```
address = sha256("Sphragis address v1\n" || ML-DSA-65 public key (1,952 bytes) || SLH-DSA-SHA2-128s public key (32 bytes))
```

Written as `0x` and 64 lowercase hex characters. The address never changes, even after key changes: it is always the
fingerprint of the account's first keys.

## 3. Payments

Each payment starts with a version byte, which fixes its form and size. Fields are in this order, with no gaps.
Signatures always come last: the ML-DSA-65 signature (3,309 bytes), then the SLH-DSA-SHA2-128s signature (7,856 bytes).

| Version | Kind | Signed fields (bytes) | Signed size | Total |
|---|---|---|---|---|
| 1 | payment | version 1, ML-DSA key 1952, SLH-DSA key 32, to 32, amount 8, fee 8, counter 8 | 2,045 | 13,210 |
| 2 | payment | version 1, from 32, to 32, amount 8, fee 8, counter 8 | 93 | 11,258 |
| 3 | key change | version 1, from 32, generation 4, new ML-DSA key 1952, new SLH-DSA key 32, fee 8, counter 8 | 2,041 | 13,206 |
| 4 | key change | version 1, ML-DSA key 1952, SLH-DSA key 32, generation 4, new ML-DSA key 1952, new SLH-DSA key 32, fee 8, counter 8 | 3,993 | 15,158 |

Every form ends its signed fields with `expires` (4 bytes): the last block height it may go into, or 0 for never.
The table leaves it out of the field lists, but includes it in the sizes.

**Labels.** Versions 1: `Sphragis payment v1`. 2: `Sphragis payment v2`. 3 and 4: `Sphragis key change v1`.

**Signed message.** Both signatures sign exactly:

```
message = label || "\n" || network name || "\n" || genesis id (32 bytes) || signed fields
```

The genesis id commits to every consensus setting (section 4), so a signature is valid on one network only.

**Id.** `id = sha256(message)`. Signatures are left out, so signing the same payment again gives the same id.

**Sender.** For versions 1 and 4, `from` is the address of the keys it carries. For 2 and 3, `from` is the named address.

**Checks that need no chain** (failing any one makes the payment, and any block holding it, invalid):

- the version is 1 to 4, and the length is exactly the size for that version;
- a payment's amount is above zero;
- a version 4 key change has generation 0;
- a key change's new keys differ from the keys it carries.

**Signatures.** A payment is valid only if *both* signatures verify, under FIPS 204 (ML-DSA-65, pure, empty context)
and FIPS 205 (SLH-DSA-SHA2-128s, pure, empty context), over `message`, with the signing keys (section 6). There is no
other way to authorise anything.

## 4. Blocks

```
header (117 bytes) = version 1 (1) || height (4) || previous id (32) || payments hash (32) || miner address (32) || time (8) || nonce (8)
block              = header || payment || payment || ...
```

- `id = sha256("Sphragis block v1\n" || header)`.
- `payments hash = sha256("Sphragis block payments v1\n" || every payment byte after the header)`.
- The genesis block has no bytes. Its id is
  `sha256("Sphragis genesis v1\n" name "\n" blockSeconds "\n" easiest "\n" startTime "\n" first "\n" halving "\n" tail)`,
  all numbers written in decimal. Height 0, time = the earliest block time, work 0. It holds no SPHR.
  Testnet: `868a6a5046c2bc772e8fa57154a2ddd20c6d2e867b65a1d30596d8eef283ec3e`.

A block is valid if, in this order:

1. the header is 117 bytes, version 1, and the time fits in 53 bits;
2. the whole block is at most 1,000,000 bytes, and the payments, each sized by its version byte, fill the body exactly;
3. the payments hash matches;
4. every payment passes the checks that need no chain;
5. its parent is known and valid, and its height is the parent's plus one;
6. its time is at least one second after the median time of the last 11 blocks (the parent and up to 10 before it);
7. its time is at most 600 seconds ahead of the node's clock. A block that fails only this is not invalid: it may be
   tried again later;
8. `scrypt(password = header, salt = header, N = 4096, r = 8, p = 1, length 32)`, read as a 256-bit number, is at or
   below the target for its height (section 7);
9. applied to its parent's state in order, every payment follows the state rules (section 6).

A block that fails 4, 6, 8 or 9 is remembered as broken, and so is every block built on it.

## 5. State

Each account (by address) has:

- `balance`: spendable units;
- `counter` (nonce): the number of payments and key changes it has made;
- `keys`: every key pair it has used, oldest first. Empty until its first payment or key change.
  `generation` is `keys.length - 1`, or 0 when empty.

Accounts that were never touched have balance 0, counter 0 and no keys.

## 6. Applying a block

For each payment in order, against the state as left by the payments before it:

1. **Counter:** must equal the sender's counter. **Expiry:** if `expires` isn't 0, the block's height must be at most `expires`.
2. **Funds:** the sender's balance must be at least amount + fee.
3. **Keys:**
   - if it carries keys (versions 1 and 4): when the account has keys, the carried keys must equal its current keys
     (so after a key change, the first keys are refused); when it has none, the carried keys are stored as generation 0;
   - if it names its sender (versions 2 and 3): the account must have keys, and its current keys are the signing keys.
4. **Signatures:** both must verify with the signing keys.
5. **Key change:** its generation must equal the account's generation (after step 3), and its new keys must not equal
   any keys the account used before. The new keys are added; they are the current keys from the next payment on,
   including later payments in the same block.
6. **Effect:** the sender's balance falls by amount + fee and its counter rises by one. A payment's amount is added to
   the receiver. A key change moves no SPHR.

Then the miner of the block `REWARD_WAIT - 1 = 19` blocks below receives that block's reward plus all its fees. So a
block's reward and fees can be spent from the 20th block after it on.

If any payment breaks a rule, the whole block is invalid and the state is as before it.

## 7. Difficulty and fork choice

**Work.** `work(target) = 2^256 / (target + 1)`, the average tries a target takes. A chain's work is the sum over its blocks.

**Target** for the block after `parent` (LWMA over 90 blocks; whole numbers, divisions round down):

- Take up to 91 blocks ending at `parent` (heights above 0). With fewer than 2, the target is `easiest`.
- `T` = target block time. Missing blocks (`m = 91 - count`) count as on time at the starting work:
  `weight = m`, `seconds = T * m * (m + 1) / 2`, `work = work(easiest) * m`.
- For each block after the oldest taken, oldest first: `ended = max(time, previous ended + 1)`, `took = ended - previous ended`,
  `weight += 1`, `seconds += weight * min(took, 6 * T)`, `work += that block's difficulty`.
- `expected = T * weight * (weight + 1) / 2`. If `seconds < expected / 10`, set `seconds = expected / 10`.
- `difficulty = work * expected / (weight * seconds)`, at least 1. `target = min(2^256 / difficulty - 1, easiest)`.

**Emergency easing** (for when most miners leave at once). For a block at height 2 or more, with `gap = time - parent time`:
if `gap >= 20 * T`, then `halvings = min(64, 1 + floor((gap - 20 * T) / (10 * T)))` and
`target = min(((target + 1) << halvings) - 1, easiest)`. So a block 20 block times late needs half the work, and half
again for every 10 block times more. It starts at 20 block times because a block's time may be up to 600 seconds
(10 block times on the testnet) ahead of the clock: nobody can claim easing without a real wait of 10 block times.
The block's difficulty is the work of the eased target, so the next blocks adjust from there.

A block's difficulty is `work(target)` of the target it had to meet.

**Fork choice.** A node follows the valid chain with the most total work. A chain with the same work as the current one
doesn't replace it: the first one seen stays. A node never moves to a branch that would rewrite more than `maxReorg` (6)
of its own blocks, however much work it has: it keeps such a branch aside and logs it. Two sides of a network split
longer than that need an operator to choose. The limit only applies once the node has caught up: its newest block is
less than a day old (`syncedAge`) and its chain has at least `minWork` (0 on the testnet for now; later versions raise
it, like a checkpoint), and the node isn't marked "not caught up". A node is marked "not caught up" when it starts,
and after 2 minutes with no other node to talk to; the mark goes once every node it talks to has no more work than it
(or 10 minutes after it found other nodes again). So a new node that first meets a short fake chain, or a miner whose
internet dropped while it kept mining, still moves to the network's chain. A node that stays connected, like a shop's,
always keeps the limit. This limit is a node rule, so it isn't part of the genesis id.

**Checkpoints.** A version of the node may carry checkpoints for a network: a height and the id of the block the
network has there. A node refuses a header at a checkpoint height with another id, and never moves to a branch that
forks below its newest checkpoint that it has, caught up or not. The testnet's go in `rules.js`
(`TESTNET_CHECKPOINTS`), which is empty for now. Checkpoints are a node rule too: they aren't part of the genesis id,
and a block is never valid because of one.

**Mining pause.** On the testnet (`pauseAlone`), a node's miner, and the work it hands to web miners, stop while the
node has no other node to talk to, so a cut-off miner doesn't build a branch of its own. The local and test networks
don't pause. When the chain changes, payments from blocks that left it go back to the
queue if they're still valid.

## 8. Rewards

`reward(height)`, for heights 1 and up, from the network's schedule `{ first, halving, tail }`:

```
if halving = 0: reward = first
else:           era = floor((height - 1) / halving)
                halved = first >> era   (0 once era >= 64)
                reward = max(halved, tail)
```

| | first | halving | tail |
|---|---|---|---|
| Testnet | 10 SPHR | none | none |
| Mainnet (decided 5 Dec 2026, not yet live) | 118.91171993 SPHR (11,891,171,993 units) | 2,102,400 blocks (4 years of 60 s) | 2 SPHR |

On mainnet the halvings would make about 500 million SPHR if they ran forever. In the seventh era (from block
12,614,401) the halved reward, 1.86 SPHR, is below 2, so from there every block pays 2 SPHR forever: about 1 million
SPHR a year. About 492.2 million SPHR are mined before the tail starts. All fees go to the miner, and none are burned.

## 9. Node rules (not consensus)

These keep a node fair and safe. Blocks don't check them, and nodes may differ.

- **Lowest fee:** `ceil(size × 10,000 / 1,000)` units, so 0.0001 SPHR for each 1,000 bytes (10 units a byte): 132,100
  for version 1, 112,580 for 2, 132,060 for 3, 151,580 for 4.
- **Queue:** at most 1,000 waiting, 10 per sender, counters in order. Best fee per byte first; when full, a better fee
  per byte pushes out the cheapest last payment of another sender. No payments from an account while its key change
  waits, and no key change while its payments wait. Blocks are filled by bytes.
- **Replacing a waiting payment** (nodes 0.3.5 and later; `replace` in `/api/status` `features`): a payment with the
  same sender and counter as one in the queue takes its place, in the same spot in the sender's line, if its fee is at
  least the old fee plus the lowest fee for its own size. Key changes never replace and are never replaced. Wallets use
  this to cancel: 1 unit back to the sender, same counter. Whichever a miner puts in a block first wins.
- **Peers:** messages are `type (1) || length (4) || body`. Types: 1 hello (genesis id 32, chain work 32, random 8),
  2 get headers (up to 64 ids), 3 headers (up to 500), 4 get block (id), 5 block (at most 1,000,000), 6 payment (at most
  15,158), 7 tip (work 32). A node asks for headers first and downloads blocks only from a chain with more work. While catching up it
  asks for up to 16 blocks ahead of the one it is checking; the answers must come back in the order asked.
  A node that breaks a rule is disconnected and banned for a day (nodes on the same computer only disconnected).
  At most 64 incoming connections (`--places` changes it), 3 from one visitor on a public node. Addresses given with `--reserve` (and the IP
  addresses given with `--peer`) always get in and are never pushed out. When every place is taken, a newcomer pushes
  out the incoming node that has gone longest without sending anything useful (a new header, block or payment; tip
  announcements don't count), if that is more than 60 seconds. When more than half the places are taken, incoming
  nodes that sent nothing useful for 15 minutes are dropped.
- **Payments from nodes:** at most 20 a second from one node (a burst of 200 is allowed), the rest ignored. A payment
  whose signatures fail is remembered by the hash of all its bytes, so a repeat costs no new check (the memory is
  cleared when the chain changes). A node that sends 5 payments with bad signatures is banned for a day.
- **API:** request bodies at most 64 KB; per visitor and minute: 60 payments or key changes, 120 work requests, 20 work
  answers, 120 searches, 60 signed-payment reads. Faucet: one gift a day for each address, three a day for each visitor, and 20 faucet requests a minute. After a
  restart the node reads from the chain which addresses had a gift in the last day.

## 10. Checks of the signature code

`chain/test/acvp.test.js` runs NIST's ACVP signature-verification cases (usnistgov/ACVP-Server, pinned commit) for
ML-DSA-65 (30 cases) and SLH-DSA-SHA2-128s (28 cases), valid and invalid, and the code gives NIST's answer for each.

## 11. Not in version 1

Encrypted post-quantum links between nodes (ML-KEM-768 + X25519), RandomX mining, mainnet genesis, the swap reserve
(500 million SPHR, 2 $SPHR = 1 SPHR), smart contracts and bridges.
