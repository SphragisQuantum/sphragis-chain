# sphragis-chain

Sphragis's own proof-of-work layer 1, where every payment needs two post-quantum signatures. This is the node, the
miner, a command-line wallet and their tests, as they run on the public testnet `sphragis-testnet-1`.

```sh
curl -fsSL https://sphragis.sbs/install.sh | sh     # Mac and Linux (Windows: irm https://sphragis.sbs/install.ps1 | iex)
sphragis mine <address>                            # mine testnet SPHR (sphragis wallet new makes an address)
sphragis node --public                             # or run a node that helps the network grow
```

**Testnet software.** Testnet SPHR are for testing only. Links between testnet nodes are not encrypted, and the code has
had no outside review. See [SECURITY.md](SECURITY.md).

Version 0.4.0. Node.js 22 or later, nothing else. The mainnet and the rehearsal need Node.js 26 or later: their encrypted links need ML-KEM-768 and ML-DSA-65.

New in 0.4.0:

- **The mainnet**, `sphragis-mainnet-1`: `sphragis mine --network mainnet` joins `seed.sphragis.sbs:4400` over
  encrypted links. Genesis id `ce7f0fd52575f0a7f18869997d1370fe1e93c50ddea3c7ee00a98c804dca5b67`.

New in 0.3.9:

- `sphragis wallet send` to the node on this computer no longer fails with "No node answers" when unlocking and
  signing take more than 5 seconds: the node keeps an idle connection open for 60 seconds.
- The rehearsal, `sphragis-testnet-2`, has its inputs: `sphragis mine --network rehearsal` joins
  `seed.sphragis.sbs:4600`.
- `sphragis bridge scan` writes release proposals from the vault's deposits, and the API answers
  `/api/deposits/<hash>:<index>`.

New in 0.3.8:

- `sphragis doctor` checks the node on this computer: Node.js, free disk, the network and its first block, the
  rules it follows, the newest block, sync, peers and mining. Each check is PASS, WARN, FAIL or INFO; `--json` for
  scripts, and it exits with 1 when a check fails.

New in 0.3.7:

- `sphragis send` and `sphragis tx` link a payment to the explorer at `https://sphragis.sbs/explorer`.

New in 0.3.6:

- **Its own domain.** The testnet is at `https://sphragis.sbs` and the seed node at `seed.sphragis.sbs:4300`. Older
  installs keep working: the old address still answers their API calls, and the server didn't move.

New in 0.3.5:

- **Replacing a waiting payment.** A payment with the same sender and counter as one still waiting takes its place if
  its fee is at least the old fee plus the minimum fee for its own size. Wallets use it to cancel a payment: 1 unit
  back to yourself, same counter. Key changes are never replaced. `/status` lists `replace` in `features`, and
  `/payments/<id>` shows the block a waiting payment expires at.

New in 0.3.4:

- **A public testnet.** The seed node is `seed.sphragis.sbs:4300`, and the API, the installer and the releases are at
  `https://sphragis.sbs`. A new install finds the network by itself.

New in 0.3.3:

- **Terminal wallet.** Several named wallets, an overview of all of them, a send that shows the payment and follows
  it into a block, `sphragis tx <id>` to look up any payment and check both of its signatures on your own computer,
  and `--json` on every command for scripts.
- **Checkpoints.** The testnet's block ids at five heights are in the code. A node refuses any chain that differs
  from them, however much work it carries.
- **Faster catching up.** A new node asks for 16 blocks ahead of the one it is checking.
- **More places.** A public node takes 64 nodes connecting in (`--places` changes it).
- **Faucet limits survive a restart.** The node reads who had a gift today from the chain itself.

## Two signatures on every payment

Every payment is signed twice, with two different kinds of maths:

- **ML-DSA-65** (FIPS 204), lattice-based.
- **SLH-DSA-SHA2-128s** (FIPS 205), hash-based: its security rests on SHA-256 alone.

A payment is valid only if both signatures are. Forging one means breaking both schemes at once. Both signatures
cover the network name and its genesis id, so a payment signed for the testnet is invalid on any other network.

An address is `0x` and 64 hex characters: the SHA-256 fingerprint of the account's first pair of public keys. It is
Sphragis's own chain, not EVM. An account can change both keys later and keep its address.

## The testnet in numbers

| | |
|---|---|
| Network | `sphragis-testnet-1` |
| Genesis id | `868a6a5046c2bc772e8fa57154a2ddd20c6d2e867b65a1d30596d8eef283ec3e` |
| Block time | 60 seconds, aimed for. Difficulty follows the last 90 blocks (LWMA), and eases for a block 20 minutes or more late |
| Mining | Proof of work, scrypt (N=4096, r=8, p=1) |
| Reward | 10 testnet SPHR a block, spendable after 20 blocks |
| Block size | 1 MB at most |
| Payment sizes | 13,210 bytes with the public keys (an account's first payment), 11,258 bytes once the keys are on chain; key changes 13,206 or 15,158 |
| Lowest fee | 0.0001 SPHR for each 1,000 bytes. Blocks take the best fee per byte first, and every fee goes to the miner |
| Confirmations | A connected node never rewrites more than 6 of its own blocks, so 7 confirmations are final |
| Checkpoints | Block ids at heights 500, 1,000, 1,500, 2,000 and 2,300 are fixed in `chain/rules.js`. A chain that differs there is refused |
| Ports | 4300 for other nodes, 4310 for the local API (it only listens on `127.0.0.1`) |
| Seed node | `seed.sphragis.sbs:4300` |

The mainnet reward schedule (halvings every 2,102,400 blocks, then 2 SPHR a block forever) is in the code as
`MAINNET_REWARD` and tested, but the testnet doesn't use it. The full consensus rules are in
[docs/protocol.md](docs/protocol.md).

## Mine on the testnet

You need Node.js 22 or later ([nodejs.org](https://nodejs.org), or `brew install node` on a Mac). Then, on a Mac or
Linux:

```sh
curl -fsSL https://sphragis.sbs/install.sh | sh
```

On Windows, in PowerShell:

```powershell
irm https://sphragis.sbs/install.ps1 | iex
```

The installer checks your Node.js, downloads the release archive, prints its SHA-256 and refuses it if it doesn't
match, and puts it in `~/sphragis`. It also downloads the RandomX helper for your computer (Mac, Windows or Linux, on
x64 or arm64) and refuses it unless its SHA-256 is the one in the release's `chain/randomx-sums.js`. Open a new terminal, then make a wallet (it asks for a password of at least 16
characters, which encrypts its keys) and start mining:

```sh
sphragis wallet new
sphragis mine
```

`sphragis mine` mines to your wallet; `sphragis mine <address>` mines to any address. It joins the testnet through the
seed node `seed.sphragis.sbs:4300`, mines with all cores but one (`sphragis mine --threads 1` to use one), and keeps the chain in
`~/sphragis/data`. Ctrl+C stops it and the next start continues from there. If it stops because of an error, it starts
again by itself after 10 seconds.

In a terminal, mining shows a live screen right away, with a progress bar while it syncs: the Sphragis mark, hashrate
with a graph of the last 30 minutes, height, peers, difficulty, the expected time to your next block, payments
waiting, SPHR earned and spendable, the next reward to unlock, the block being mined, the newest blocks sliding into
the chain, and a log where every block and event has its time. Blocks your node mined say **★ this node**; blocks
from another node mining to the same address say **same address**. Add `--plain` for plain log lines (they're also
used automatically under systemd or when the output goes to a file).

Mining pauses by itself while your node has no other node to talk to, so you never mine a branch of your own.

```sh
sphragis wallet overview                # every wallet on this computer, with its balance
sphragis wallet balance                 # what you have, and what you can spend now
sphragis wallet send <address> <amount> # shows the payment, asks first, then follows it into a block
sphragis wallet receive                 # your address, with a QR code
sphragis wallet history                 # payments in and out, each with its id
sphragis tx <id>                        # one payment, with both signatures checked on your computer
sphragis wallet new --name savings      # a second wallet (sphragis wallet list, sphragis wallet use savings)
sphragis wallet export-backup --words   # your 24 backup words, to write down
sphragis watch                          # the live screen of a node that's already running
sphragis doctor                         # checks the node on this computer and says what's wrong
```

Add `--json` to any wallet command for output a script can read. Every command and option is in
[chain/README.md](chain/README.md).

The wallet works without a node of your own. When no node runs on this computer, or yours is still catching up,
it asks the public testnet API at `sphragis.sbs`. Your keys never leave your computer: every payment is signed
here with both post-quantum signatures (ML-DSA-65 and SLH-DSA), and only the signed payment is sent.

```sh
sphragis wallet restore                 # bring a wallet back from its 24 words
sphragis wallet balance --api public    # always ask the network's public API (the testnet's by default)
sphragis wallet balance --api 4310      # ask the node on this computer, on that API port
```

## Run a node

A node that doesn't mine still helps the network grow: it keeps a full copy of the chain, checks every block and
payment, and passes them on to other nodes. It needs no wallet:

```sh
sphragis node --public
```

`--public` lets nodes on other computers connect to yours: open port 4300 (TCP) in your router or firewall. Without it,
your node only connects out. The live screen shows peers, height, whether it's synced, the blocks it has passed on
and uptime. A public node takes up to 64 nodes connecting in; `--places 200` raises that. On a server, the guide at
[The docs](https://sphragis.sbs/docs#on-a-server) show how to keep it running with systemd.

Networks that set `links: 'pq'` (not today's testnet) encrypt every link between nodes: a handshake with ML-KEM-768
and X25519, then each message sealed with ChaCha20-Poly1305. Someone watching the line can't read the messages or
change one unnoticed, and can't record them now to decrypt later with a quantum computer. The sizes and timing of
messages still show, and payments are public once passed on, so a watcher can still tell when a node sent a payment
first; padding messages to hide that is not decided yet. Such a network needs a Node.js with ML-KEM-768 and ML-DSA-65,
such as the current one from nodejs.org; on an older one the node refuses to start and `sphragis doctor` says why.

### Node identities

On a `links: 'pq'` network every node has an identity: an ML-DSA-65 key made on its first start and kept in its data
folder as `identity.pem`. A node signs each link it accepts with it, so a node that connects out can check it reached
the node it meant to, not an attacker in the middle. The start screen and `sphragis doctor` show the identity as a
fingerprint: `This node's identity: <64 letters and digits>`. Plain networks, today's testnet among them, have none.
`sphragis identity [--folder <dir>]` makes `identity.pem` in a folder if there is none and shows the same line, with no network
needed: how a seed's identity is known before its network exists. Back the file up off the computer.

What it protects, and what not:

- The seed nodes' identities ship with each release, so a new node's first link already can't be intercepted.
- A node you name with `--peer host:4300#<fingerprint>` is pinned: any other identity is refused.
- A `--peer` without a fingerprint trusts whatever answers its first link, then remembers that identity in
  `known-nodes.json` in the data folder ("Remembered … Check it with the node's owner if you can.") and holds the
  node to it from then on. An attacker already in the middle at that first link would be remembered instead.
- Nodes that connect in to yours show no identity: they stay anonymous, and the link is still encrypted.

To pin a node, ask its owner for the fingerprint their node shows, and start with `--peer host:4300#<fingerprint>`
(or `4300#<fingerprint>` for a port on this computer). A `#` on a plain network is refused at start.

If a node shows another identity than expected, yours drops the link (without banning it) and says, at most once an
hour, `<peer> showed a different identity (…) than expected (…)`. Either someone is in the middle, or that node got a
new identity. Ask its owner; only if they confirm the new fingerprint, start with `--peer <peer>#<new fingerprint>`,
which replaces the remembered one.

`identity.pem` is this node's identity: back it up with the rest of the data folder. If it's lost or deleted, the node
makes a new one, and every node that pinned or remembered the old one refuses it until told the new fingerprint. A
damaged one stops the node at start rather than being replaced. Seed operators especially: keep a copy of each seed's
`identity.pem` somewhere safe, since a new seed identity means a new release.

### Without the installer

The same code runs straight from this repository, with nothing to install:

```sh
git clone https://github.com/SphragisQuantum/sphragis-chain.git
cd sphragis-chain/chain
node wallet.js new
node start.js --mine <your address>
```

On a RandomX network the node also needs its RandomX helper, which isn't in git: put
`https://sphragis.sbs/releases/sphragis-randomx-<version>-<platform>` (`.exe` on Windows) in
`chain/bin/<platform>/sphragis-randomx`, where `<platform>` is `mac-arm64`, `mac-x64`, `windows-x64`, `linux-x64` or
`linux-arm64`. The node runs it only if its SHA-256 is the one in `chain/randomx-sums.js`.

The testnet and its seed node are the defaults. Check a node with `curl -s http://127.0.0.1:4310/api/status`:
`network` must be `sphragis-testnet-1`, `genesis` must be the id above, and `synced` turns `true` once it has caught up.

To let other nodes connect to yours, add `--public` and open port 4300. Every option, the wallet commands and the API
routes are listed in [chain/README.md](chain/README.md). To try it on one computer without the testnet, add
`--network local` (5-second blocks on a private local network).

## Reserve signers

On the mainnet and the rehearsal, coins leave the reserve only when 3 of its 5 signers sign. A signer's keys are an
ordinary wallet's, so the 24 words are the backup, and `sphragis signer` uses them on a computer that is never online.
The private keys stay in the wallet file; the tool writes only public keys, proposals and signatures. The ceremony:

1. On an offline computer, make a wallet (`sphragis wallet new --file signer.json`) and write down the 24 words.
2. Show its signer key: `sphragis signer key signer.json`. Read the check aloud; the 5 key lines go into the
   network's inputs file (`node/chain/networks/<network>.js`).
3. Someone writes a proposal, which makes no signature:
   `sphragis signer release --network mainnet --deposit <tx hash>:<log index> --to <address> --amount <coins> --set 0 --out release.json`
   (or `sphragis signer change --network mainnet --set 1 --next next-keys.txt --out change.json` for new signers).
4. Each signer carries the proposal to their offline computer and runs
   `sphragis signer sign release.json --network mainnet --wallet signer.json --out sig-<name>.json`. It shows the
   amount, address, deposit and network, and signs only after a yes. It refuses a proposal for another network, one
   over the daily limit or cap, one whose fields were changed, and a wallet that isn't a signer.
5. Any 3 signature files are combined, and sent from an online computer:
   `sphragis signer combine release.json sig-a.json sig-b.json sig-c.json --network mainnet --send https://<node>/api`.
   It checks each signature against the set's keys first.

The proposals for vault deposits come from the bridge watcher, run on an online computer (it never signs or sends):
`sphragis bridge scan --network mainnet --rpc <Robinhood Chain RPC> --vault <0x vault address> --node https://<node>/api --out proposals --set 0 --from-block <the vault's deploy block>`.
It reads the vault's `Deposit` events up to Robinhood Chain's `finalized` block, and for each deposit the node has
neither released nor queued writes `proposals/release-<tx hash>-<log index>.json`: the deposit's $SPHR at 2 for 1 coin,
less the lowest release fee. `proposals/scan-state.json` remembers where it stopped, so the next run needs no
`--from-block`. A deposit it can't propose (under the fee, or over the daily limit or the cap) is printed as
`NOT PROPOSED` and kept under `refused` in `scan-state.json`: every scan names it again and fails until it is proposed
by hand and removed from there by hand. `sphragis bridge help` lists every option.

Set 0's keys come from the network definition. After a signer change, give the set in force with
`--keys <file with 5 key lines>` (offline) or `--node <api address>`: `https://<host>/api`, or a bare `host:port` only
for a node on this computer (127.0.0.1, localhost, ::1). `sphragis signer help` lists every option.

The limit check when signing looks at one proposal only: that it fits under the daily limit and the cap by itself.
It doesn't know what was already released today. Before signing, check the reserve's `releasedToday` on a node
(`GET /api/reserve`); the chain refuses a release over the limit anyway, but only once it is sent.

## Run the tests

From the repository folder:

```sh
npm test
```

154 tests, about 9 minutes. They cover the payment formats and both signatures, NIST's ACVP known answers for
ML-DSA-65 and SLH-DSA-SHA2-128s, fuzzed payments, blocks and peer messages, replay across networks, double spends,
reorganisations and the private-miner attack, difficulty, fees, the faucet, the API, the wallet commands, several
nodes talking to each other on this computer (splits, bans, connection limits, a miner that is cut off and rejoins),
checkpoints, catching up from a far-away node, the command line, and the live screen. The node tests use ports 4300
to 4400 on `127.0.0.1`, so stop a local node first.

## Layout

- `chain/`: the node (`start.js`), wallet (`wallet.js`), live screen (`watch.js`), consensus code and tests.
- `sphragis`, `sphragis.cmd`: the `sphragis` command for Mac and Linux, and for Windows.
- `vendor/`: the signature and hash code, copied unchanged from Paul Miller's noble libraries (MIT). See
  [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
- `docs/protocol.md`: the consensus rules.

## Licence

MIT. See [LICENSE](LICENSE).
