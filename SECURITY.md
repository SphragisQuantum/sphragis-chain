# Security

Sphragis is testnet software. Testnet SPHR are for testing only, and the code has had no outside review yet.

## Reporting a problem

If you find a way to forge a payment, spend N twice, make N from nothing, crash nodes, split the network or
reverse a confirmed payment, please tell us privately first with GitHub's "Report a vulnerability" button (the
Security tab of this repository), rather than in a public issue.
Say what you found and, if you can, how to reproduce it. We will reply, fix it, and credit you if you wish.

Bugs that don't put the network at risk can go in a normal issue.

## What is protected, and what isn't yet

Protected today:

- Every payment needs two valid signatures: ML-DSA-65 (FIPS 204) and SLH-DSA-SHA2-128s (FIPS 205). Both are checked
  against NIST's ACVP test values in `chain/test/acvp.test.js`.
- Signatures cover the network name and its genesis id, so nothing signed on one network works on another, and
  payments can expire.
- A node that stays connected never rewrites more than 6 of its own blocks, so a private miner can't reverse a payment
  with 7 confirmations.
- Limits on peers, message sizes, payments from peers and API requests, and bans for nodes that break the rules.
- Blocks are written with checksums, so a node killed mid-write starts again from its last whole block.

Not protected yet:

- **Links between nodes are not encrypted.** Anyone on the path can read the messages, though they can't change a
  payment or block without breaking its signatures or work. Encrypted post-quantum links (ML-KEM-768 + X25519) are
  planned.
- **No outside review.** The consensus rules are written out in `docs/protocol.md` to make one easy.
- A node that was cut off from every other node, or that has just started, follows the chain with the most work until
  it has caught up. Starter nodes and minimum-work checkpoints written into the code are planned.
- The lowest fee is a node rule, not yet a block rule.
