# Sphragis's blockchain (test version)

A proof-of-work blockchain where every payment needs two post-quantum signatures, ML-DSA-65 and SLH-DSA-SHA2-128s. They're built on different maths, and a payment with only one is refused.

This is for testing: testnet SPHR are for trying it out, and nobody outside the team has checked the code yet.

## Mine on the testnet

On a Mac or Linux, install it with one line. It checks for Node.js 22 or later, downloads the release, checks its SHA-256 and puts it in `~/sphragis`:

```bash
curl -fsSL https://sphragis.sbs/install.sh | sh
```

On Windows, in PowerShell:

```powershell
irm https://sphragis.sbs/install.ps1 | iex
```

Then open a new terminal, make a wallet and start mining:

```bash
sphragis wallet new
```

```bash
sphragis mine
```

`sphragis mine` mines to your wallet. `sphragis mine 0x…` mines to any address. It joins the testnet through `seed.sphragis.sbs:4300`, mines with all cores but one, and shows the live screen. Ctrl+C stops it, and the next start continues from where it stopped. If it stops because of an error, it starts again by itself after 10 seconds.

| Command | What it does |
|---|---|
| `sphragis mine [0x…]` | Mines to the address, or to your wallet. Any option below can follow, like `--threads 4` |
| `sphragis node` | Runs a full node that helps the network, without mining. Add `--public` so other nodes can connect |
| `sphragis wallet new` | Makes a wallet. Also `list`, `overview`, `balance`, `receive`, `send`, `history`, `restore` and `export-backup` (see below) |
| `sphragis tx <id>` | Shows one payment and checks both of its signatures on this computer |
| `sphragis watch` | The live screen of a node that's already running |
| `sphragis doctor` | Checks the node on this computer and says what's wrong: Node.js, free disk, network and first block, rules, newest block, sync, peers, mining. `--json` for scripts, `--api 4311` for another node, `--network <name>` for a node of another network. Exits with 1 when a check fails |
| `sphragis version` | The installed version |

The chain is kept in `~/sphragis/data` and the wallet in `~/sphragis/wallet.json`, so an update never touches them. Wallets with a name of their own are kept in a `wallets` folder next to it. Running the install line again updates it.

## The wallet

The wallet is a file locked with your password. The keys inside never leave this computer, and the only secret it ever shows is your 24 backup words, when you ask for them. It is the same file and the same 24 words as the Sphragis wallet app, so a wallet made here opens there, and the other way round.

| Command | What it does |
|---|---|
| `sphragis wallet new` | Makes a wallet: a password of at least 16 characters, then it offers to show the 24 words to write down |
| `sphragis wallet create --name savings` | Makes another wallet, with a name. The first wallet is called `main` |
| `sphragis wallet list` | Every wallet on this computer, with its address. Needs no node and no password |
| `sphragis wallet use savings` | Makes `savings` the default wallet. For one command, add `--wallet savings` (or `-w savings`) |
| `sphragis wallet overview` | One table of every wallet: balance, what can be spent now, and what is on its way in or out |
| `sphragis wallet address` | Your address |
| `sphragis wallet receive [amount]` | Your address with a QR code. With an amount, the code holds a payment link (`sphragis:0x…?amount=1.5`) |
| `sphragis wallet balance` | The balance, what can be spent now, payments waiting and blocks mined |
| `sphragis wallet send <address> <amount>` | Shows the payment, the fee, the total and what's left, and sends only after you say yes. Then it watches until the payment is in a block. The address can be a payment link. `transfer` is the same |
| `sphragis wallet history` | Payments in and out, newest first, each with the start of its id. `--all` for every one the node lists |
| `sphragis wallet tx <id>` | One payment: its status, block and confirmations, who paid whom, the fee, and both signatures checked on this computer. The first characters of the id are enough. `sphragis tx <id>` is the same |
| `sphragis wallet restore` | Brings a wallet back from its 24 words. Any case, and the first four letters of each word, are fine. `--name` gives it a name |
| `sphragis wallet export-backup [file]` | Saves a copy of the locked wallet file, after checking the password opens it |
| `sphragis wallet export-backup --words` | Shows the 24 words, on a screen of its own that's cleared afterwards |
| `sphragis wallet change-keys` | New keys for the same address. They come from the same 24 words, so the file doesn't change |

Every key the wallet will ever use comes from the 24 words, so they bring back the address, its SPHR and every key change. Anyone with them can spend your SPHR: write them on paper and never type them into a website.

**Two signatures.** Every payment is signed on this computer with ML-DSA-65 and SLH-DSA-SHA2-128s, two post-quantum signatures, and a node takes it only if both are valid. `tx` checks both again from the signed payment itself, so you don't have to take a node's word for it.

**Several wallets.** The first wallet stays where it always was and is called `main`. Each other wallet is one locked file in the `wallets` folder next to it, named after the wallet. Every command works on the default wallet unless `--wallet <name>` names another. `--file <path>` still takes a wallet file anywhere.

**Sending.** In a terminal, `send` shows where the payment goes, the amount, the fee, the total and what's left, and asks. After a yes it signs, sends, and shows a live line until the payment is in a block, then the block and, on the testnet and the mainnet, a link to that network's explorer. Ctrl+C only stops the watching: the payment is already with the node. `--no-wait` skips the watching.

**Scripts.** `--json` gives the answer as JSON on `list`, `overview`, `address`, `receive`, `balance`, `history`, `tx` and `send`. Amounts are text like `"2.5"`, in SPHR. `send --yes` sends without asking and returns the payment's id at once, or with `--wait` once it's in a block. With `--json`, a problem is one line of JSON on the error output, like `{"error":"…"}`, and the exit code is 1. The password can come from `SPHRAGIS_PASSWORD`.

```bash
sphragis wallet overview --json
```

```bash
sphragis wallet send 0x… 2.5 --wallet savings --yes --wait --json
```

**When something is wrong** it says so in plain words and sends nothing: no node answers, the password is wrong, there isn't enough SPHR (with how much is short), the address isn't a Sphragis address, or the node is on another network.

A wallet file from before 0.3.1 still works for everything except the 24 words, which it doesn't have.

## Run a node

A node that doesn't mine still helps the network grow: it keeps a full copy of the chain, checks every block and payment, and passes them on. It needs no wallet:

```bash
sphragis node --public
```

`--public` lets nodes on other computers connect to yours. Open port 4300 (TCP) in your router or firewall so they can reach it. Without `--public`, your node only connects out. The live screen shows peers, height, whether it's synced, the blocks it has passed on, and uptime. The API stays on this computer either way.

A public node takes up to 64 nodes connecting in. `--places 200` raises that, and `--places 16` lowers it.

A new node catches up fast: it asks for 16 blocks ahead of the one it is checking. A version of the node can also carry checkpoints for the testnet: the ids of the blocks at fixed heights. A node refuses any chain that has other blocks there, and never leaves a checkpoint block it has, however much work another chain shows. So nobody can rewrite the chain up to the newest checkpoint, also not for a node that is new or was cut off. This testnet started again from a new genesis block, so this version carries none yet.

Without the installer, from this folder, the same is `node start.js --mine <address>` and `node wallet.js new`.

## Try it on your own computer: three nodes, two wallets, one payment

This uses the `local` practice network, which aims for a block every 5 seconds and never talks to other computers. Run every command from the `chain` folder.

**1. Make two wallets.** Each one asks for a password of at least 16 characters.

```bash
node wallet.js new --file ana.json --network local
```

```bash
node wallet.js new --file ben.json --network local
```

**2. Start three nodes,** each in its own terminal window. The first one mines, and Ana gets the rewards.

```bash
node start.js --network local --port 4301 --api 4311 --mine $(node wallet.js address --file ana.json)
```

```bash
node start.js --network local --port 4302 --api 4312 --peer 4301
```

```bash
node start.js --network local --port 4303 --api 4313 --peer 4302
```

**3. Wait for 20 blocks.** A mining reward can be spent after 20 blocks, which takes less than a minute at first. Check Ana's balance in a fourth window:

```bash
node wallet.js balance --file ana.json --api 4311 --network local
```

**4. Pay Ben** through the third node. The payment travels to the node that mines. The wallet shows the payment and asks, then watches until it is in a block.

```bash
node wallet.js send $(node wallet.js address --file ben.json) 2.5 --file ana.json --api 4313 --network local
```

**5. Check Ben's balance** after the next block:

```bash
node wallet.js balance --file ben.json --api 4312 --network local
```

**6. Look at the payment.** `history` lists Ana's payments, each with the start of its id. `tx` shows one in full and checks both signatures:

```bash
node wallet.js history --file ana.json --api 4311 --network local
```

```bash
node wallet.js tx <the id> --file ana.json --api 4312 --network local
```

**7. Change Ana's keys.** Her address and SPHR stay the same, and the old keys stop working once the change is in a block. The new keys come from the same 24 words, so the wallet file doesn't change.

```bash
node wallet.js change-keys --file ana.json --api 4311 --network local
```

Press Ctrl+C in each window to stop. Blocks are saved in `data/local-<port>`, so a node continues where it stopped. To start over, stop every node and delete `data/`.

## The live mining screen

A node started with `--mine` in a terminal draws a live screen: the Sphragis mark, hashrate with a graph of the last 30
minutes, height, peers, difficulty, whether it is synced or its mining is paused, the expected time to this node's
next block at its share of the network, payments waiting, SPHR earned and spendable, the next reward to unlock, a
block being mined, the newest blocks sliding into the chain, and a log with the time of every block and event. Ctrl+C
stops the node. With `--plain`, under systemd, or piped into a file, it prints plain log lines instead.

Blocks are marked **★ this node** when this node mined them, and **same address** when another node mining to the same
address did. The panel counts both. (This node's own count starts again when the node restarts.)

`watch.js` shows the same screen for a node that's already running, such as a service or one in another window. It
only reads the node's API, so you can start and stop it at any time (Ctrl+C) without touching the node. Piped into a
file, or with `--plain`, it prints one plain line for each block and event.

```bash
node watch.js                 # the node whose API is on port 4310
node watch.js --api 4311      # another port
node watch.js --network local # a node of another network, on that network's port
```

`--address 0x…` shows the SPHR that address mined, for a node older than 0.2.0-rc.2, which doesn't say which
address it mines to. `--frame 80` prints one screen, 80 columns wide, and stops. Colour follows the terminal
(`NO_COLOR=1` turns it off).

## Run a faucet

A faucet gives free testnet SPHR to anyone who asks. A network with a reserve, like the mainnet, has real coins, so a node there refuses `--faucet`. It has its own wallet, filled by mining. The node asks for the wallet's password when it starts.

```bash
node wallet.js new --file faucet.json
```

```bash
node start.js --faucet faucet.json --mine $(node wallet.js address --file faucet.json)
```

The mining can also happen on another computer, as long as the rewards go to the faucet's address. Each request gives 2 SPHR. An address can ask once a day, and a visitor three times. IP addresses are never saved: they're scrambled with a random key, kept in memory for about a day, and forgotten when the node stops. The limit for each address survives a restart: the node reads from the chain which addresses had a gift in the last day.

Behind a web server, such as Caddy, the faucet reads the visitor from the `X-Forwarded-For` header. Without that header, everyone shares the same three requests a day.

## Options

| Command | Option | What it does | Normally |
|---|---|---|---|
| `start.js` | `--network` | `testnet` aims for a block every 60 seconds. `local` aims for 5, starts faster and is only for this computer | `testnet` |
| | `--port` | Where other nodes connect | 4300 (4400 on the mainnet) |
| | `--api` | Where the API answers | 4310 (4410 on the mainnet) |
| | `--peer` | Another node: a port on this computer, or an address like `node.example.org:4300`. Can be used more than once | `seed.sphragis.sbs:4300` on the testnet |
| | `--public` | Lets nodes on other computers connect. Messages between nodes aren't encrypted | off |
| | `--reserve` | The IP address of a known node: it always gets a place and is never pushed out. Can be used more than once. Nodes given with `--peer` by IP address get one too | none |
| | `--places` | How many nodes may connect in at once, when `--public` is on | 64 |
| | `--mine` | Mines, and sends the rewards to this address | off |
| | `--threads` | How many threads mine | All cores but one |
| | `--faucet` | A wallet file whose SPHR are given away | off |
| | `--site` | A website that may read the API, like `https://example.com` | none |
| | `--plain` | Log lines instead of the live screen when mining in a terminal | off |
| | `--folder` | Where blocks are saved | `data/<network>-<port>` |
| | `--randomx-helper` | A RandomX helper built by hand, for a platform without a built-in one. It runs with a warning, since this version can't vouch for it | the built-in helper |
| `wallet.js` | `--wallet`, `-w` | Which wallet, by its name | the default wallet |
| | `--file` | A wallet file by its path, instead of a name. It's encrypted with your password | `wallet.json` |
| | `--api` | Which node to use: a port on this computer, an https address, or `public` | the network's own port (4310, 4410 on the mainnet), or its public API when no node runs here |
| | `--network` | Must be the same as the node's | `testnet` |
| | `--fee` | The fee, in SPHR | The lowest for the payment's size |
| | `--yes` | `send`: don't ask first | off |
| | `--wait`, `--no-wait` | `send`: watch until the payment is in a block, or don't | watches in a terminal |
| | `--json` | The answer as JSON | off |

For scripts, the wallet also reads the password from `SPHRAGIS_PASSWORD`. `SPHRAGIS_DATA` changes the folder that holds the chain, `SPHRAGIS_WALLET` the main wallet's file and `SPHRAGIS_WALLETS` the folder for wallets with a name (the `sphragis` command sets the first two inside `~/sphragis`).

On a RandomX network a node runs the RandomX helper from `bin/<platform>`, and won't start if it is missing or isn't the one this version was built with. It needs about 256 MB more memory than a scrypt node (512 MB around a key change), and about 2.3 GB free to mine in fast mode; with less, the helper mines in light mode, which is much slower. Web pages can't mine there. `sphragis doctor` checks the helper.

If a node can't start, it says why in plain words: a Node.js older than 22, a port that's already in use, an address that isn't right, or no answer from the seed node. It exits with 1 when it couldn't start and 2 when it stopped because of an error, so a service manager knows when to start it again.

## API

Amounts and difficulty are strings. Amounts are in the smallest unit: 1 SPHR is 100,000,000. Times are seconds since 1970. Errors look like `{ "error": "..." }`. Web pages can read it only from `localhost`, or from the website set with `--site`.

| Request | Answer |
|---|---|
| `GET /api/status` | `{ network, genesis, height, tip, difficulty, peers, sync, synced, miningPaused, waiting, relayed, public, minFee, feePerKB, features, mining, uptime }`. `sync` is `{ work, best }`: this node's chain work and the most any peer reports, for the sync bar. `relayed` is `{ in, out }`: blocks downloaded from peers and sent to peers since the start. `public` says whether other computers may connect. `mining` is `{ address, hashrate, average, history, threads, blocks, thisNode, earned, spendable, nextUnlock }` when the node mines, else `null`: `blocks` counts every block paying the address, `thisNode` the ones this node mined since it started, and `history` is the hashrate for each of the last 30 minutes. Blocks in `/api/blocks` this node mined have `thisNode: true`. `minFee` is the lowest fee for a payment with keys. `features` is `{ keyChange, keysOnce }` |
| `GET /api/blocks?before=<height>&limit=20` | Newest first: `[{ height, id, time, miner, payments, size, difficulty, reward, took }]`, where `payments` is a count and `took` is the seconds since the block before |
| `GET /api/blocks/:heightOrId` | The same, where `payments` is the list, plus `{ previous, paymentsHash, number }` |
| `GET /api/payments/:id` | `{ id, kind, from, to, amount, fee, nonce, generation, height, time, confirmations, expires }`. `expires` is the last block it may go into, or 0 for never. `kind` is `payment`, `keyChange`, `release` or `signerChange`; a release and a signer change have their own fields (see `GET /api/reserve` below). `generation` is the key generation that signed it, once it's in a block. `height` and `time` are `null` while it waits |
| `GET /api/payments?page=1&limit=20` | `{ total, waiting, payments }`, newest first |
| `GET /api/signed/:id` | `{ payment: "<hex>" }`, exactly as it was signed, so anyone can check both signatures. Short forms also get `keys: { lattice, hash }`, the public keys that signed them |
| `GET /api/accounts?page=1&limit=20` | `{ total, accounts: [{ address, balance, payments, mined }] }`, biggest balance first |
| `GET /api/accounts/:address` | `{ address, balance, spendable, nonce, nextNonce, keysStored, generation, keyChangeWaiting, payments, count, mined, balances }`, with the newest 50 payments, and waiting ones first. Once `keysStored` is true, sign the short form |
| `GET /api/stats` | Mining power, block time, miners and totals for the explorer |
| `GET /api/charts/day` | Points for the explorer's charts. Also `week` and `all` |
| `GET /api/daily` | One row per calendar day (UTC), the last 30: blocks, payments, fees, new addresses, average block time and difficulty |
| `GET /api/reserve` | `{ cap, released, releasedToday, dailyLimit, windowEnds, blocksLeft, set, signers, waiting, changes }` on a network with a reserve, else 404. `releasedToday` counts the last `dailyBlocks` blocks, the daily limit's span. `windowEnds` is the last block that may release coins, and `blocksLeft` how many are left until then. `signers` are the 5 `{ lattice, hash }` keys of signer set `set`, in hex. `waiting` is the signer change waiting to take effect, as in payment lists, else `null`. `changes` lists every signer change on the chain, oldest first, as `{ id, set, height, takesEffect }`. In payment lists, a release is `{ kind: 'release', to, amount, fee, deposit: { hash, index }, set, expires }` with no `from`, and a signer change `{ kind: 'signerChange', set, signers, takesEffect }`, each of its signers `{ lattice, hash, kept }`: `kept` is true for keys that stay from the set it replaces. Both are sent to `POST /api/payments` |
| `GET /api/search?q=` | Blocks, payments and addresses that match |
| `POST /api/payments` | Send `{ "payment": "<hex>" }`. Answers `{ id }` |
| `POST /api/keys` | Send `{ "change": "<hex>" }`, a signed key change. Answers `{ id, generation }` |
| `GET /api/network` | `{ name, id, prefix, blockTime, mining, reward, fees, signatures, unit, blockSize, features, version }`, written for people |
| `GET /api/work?miner=<address>` | `{ header, target }` as hex, so a web page can mine one block. Change only the last 8 bytes of the header |
| `POST /api/work` | Send `{ "header": "<hex>" }`. Answers `{ height, id }`. The node adds the payments itself |
| `POST /api/faucet` | Send `{ "address": "0x..." }` as `application/json`. Answers `{ id, amount }` |

A visitor can ask for work 120 times a minute, and send it 20 times. Mining hashes the header with `scrypt` (N=4096, r=8, p=1), using the header as both password and salt. The result must be at or below the target.

To make a payment in a web page, use `signPayment` in `payment.js` with the account's `nextNonce`, and add `from: <address>` once `keysStored` is true. For a key change, use `signKeyChange`. Neither needs Node features.

## Payments and key changes

Each starts with a version byte that sets its form and size. Every form has both signatures, and nodes refuse it unless both are valid. The signed message starts with a label and the network's name, so nothing signed for the testnet works anywhere else.

| Version | What | Size |
|---|---|---|
| 1 | A payment that carries both public keys. An account's first payment must be this one: it stores the keys on the chain | 13,210 bytes |
| 2 | A payment that names the address instead. The node checks it against the keys the chain keeps | 11,258 bytes |
| 3 | A key change: new keys for the same address, signed by both current keys | 13,206 bytes |
| 4 | A key change that carries the first keys, for an account that never paid | 15,158 bytes |

The lowest fee a node takes is priced by size: 0.0001 SPHR for each 1,000 bytes, rounded up. When blocks are full, the best fee per byte goes first. Every fee goes to the miner.

From the block that holds a key change, anything signed by the old keys is refused. Each key change says which key generation it replaces, and it uses the same counter as payments, so it can't be sent twice. A node takes no other payment from an account while its key change waits.

## Files

| File | What's in it |
|---|---|
| `rules.js` | The numbers every node must agree on |
| `payment.js`, `address.js` | Payments, key changes, their two signatures, and addresses |
| `block.js`, `difficulty.js` | Blocks and mining difficulty |
| `chain.js` | Balances, the keys each account uses, and which chain wins |
| `store.js` | Saving to disk |
| `queue.js` | Payments waiting for a block |
| `miner.js`, `miner-thread.js` | Mining |
| `peers.js` | Nodes talking to each other |
| `faucet.js`, `faucet-thread.js` | Free testnet SPHR |
| `work.js` | Mining from a web page |
| `limits.js` | How often a visitor can ask, without saving who they are |
| `api.js`, `node.js`, `start.js`, `wallet.js`, `wallet-file.js`, `wallet-store.js`, `screen.js`, `watch.js`, `style.js` | The API, the node, the commands and the live screen |
| `phrase.js`, `words.js`, `vault.js`, `qr.js` | The 24 backup words, the locked wallet file and the QR code, the same as the wallet app's |

Run the tests with `npm test` (about nine minutes). They use ports 4300 to 4400 and 4500 to 4540 on `127.0.0.1`, so stop a local node first. The RandomX tests need the helper: build it first with `sh tools/randomx/build.sh` from the top folder. Measure a full block with `node measure.js`.

## Versions

Every payment and every block starts with a version number. Blocks are on 1, payments on 1 to 4. Nodes refuse numbers they don't know, so a later version can add things like smart contracts without old nodes misreading them.

## Limits

- With few miners, someone could rent enough computers to rewrite recent blocks. Checkpoints would keep older blocks safe from that, and this testnet has none yet.
- Nodes talk without encryption, and don't find each other by themselves. A node that breaks a rule is banned for a day.
- A serious break of SHA-256 would hurt this blockchain, like most others.
- If most miners leave at once, blocks are slow for some hours until the difficulty adjusts.
- A node keeps every balance and payment record in memory, and reads all its blocks again when it starts.
- A block on a losing branch waits in memory, not on disk, until its branch wins.
- Payments waiting for a block are lost if every node that has them stops.
- A waiting payment can be replaced (a speed-up or a cancel is a replacement), but only nodes from 0.3.5 take one, and it loses if the original is already in a block.
- Signing isn't protected against someone who can measure the computer closely while it signs.
