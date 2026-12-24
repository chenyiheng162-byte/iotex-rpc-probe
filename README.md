# iotex-rpc-probe

Before a device gateway accepts data, it has to ask the chain two things: is this device registered, and can I believe the node that told me? This tool answers both for IoTeX, read-only:

- `device` looks a device up in the [ioID](https://docs.iotex.io/ioid/technical-specification/ioid-registry) registry on two endpoints, from different providers where possible, at the same block. It reports the DID, owner, machine wallet and project, or says that the endpoints disagree.
- `projects` lists ioID projects with how many device identities each applied for, activated and ever registered (the contract does not lower that count when a device is removed).
- `check` tests the public RPC endpoints underneath: up, right chain, near the head, old state or only recent blocks, and how many blocks one `eth_getLogs` call can cover.
- `pick` prints the fastest endpoint that meets a requirement, for scripts and indexers.

It uses plain JSON-RPC over HTTP and WebSocket. There are no dependencies, keys, wallets or transactions. Node 22 or newer is required.

## Use

```sh
git clone https://github.com/chenyiheng162-byte/iotex-rpc-probe && cd iotex-rpc-probe

node src/cli.mjs device 0xbfd217a0c31d9f2d4c829fdf4f17b8cd782f467e
node src/cli.mjs projects --limit 10
node src/cli.mjs check                        # mainnet table
node src/cli.mjs check --exact                # exact eth_getLogs limit, slower
node src/cli.mjs check --network testnet
node src/cli.mjs check --format json          # or md
node src/cli.mjs pick --archive               # prints one URL, fastest that qualifies
node src/cli.mjs pick --log-range 2000 --ws
npm test                                      # local mock servers only, no network
```

A lookup looks like this (mainnet, 24 December 2026):

```text
$ node src/cli.mjs device 0xbfd217a0c31d9f2d4c829fdf4f17b8cd782f467e
asked https://4689.rpc.thirdweb.com and https://babel-api.mainnet.iotex.io at block 55783335
registered true
did        did:io:0xbfd217a0c31d9f2d4c829fdf4f17b8cd782f467e
ioID       2
owner      0xc1d26b1b104e356749b7d9efcbd810b34dbe3454
wallet     0xafb22b165faceadedd778b88baceeb715dff3ba9
projectId  2
project    First Mainnet Project
```

Exit code 0 means yes, so it works in CI, cron or a gateway script. `device` exits 1 when the device is not registered, the endpoints disagree or the lookup failed. `check` exits 1 when any endpoint is unhealthy, or is listed as archive but does not serve old state. `pick` exits 1 when nothing qualifies. Usage errors exit 2.

In code:

```js
import { readFileSync } from 'node:fs';
import { probe, annotate, pick } from './src/probe.mjs';
import { checkDevice } from './src/ioid.mjs';

const { chainId, endpoints, ioid } = JSON.parse(readFileSync('endpoints.json')).networks.mainnet;
const rows = annotate(await Promise.all(endpoints.map((e) => probe(e, chainId))));
const url = pick(rows, { archive: true })?.url;
const { agree, answers } = await checkDevice(rows, ioid, '0xbfd217a0c31d9f2d4c829fdf4f17b8cd782f467e');
const accept = agree && answers[0].registered;
```

## What `check` measures

| Column | Method | Meaning |
| --- | --- | --- |
| latency | first request, including the TLS and WebSocket handshake | compare HTTP with HTTP |
| healthy | `eth_chainId`, latest block | right chain, at most 20 blocks behind the best endpoint, head under 60 s old |
| archive state | `eth_getBalance` at half the current height | `yes`, `no` (node says it is pruned), `?` (rate limit or other error, so not known) |
| getLogs range | `eth_getLogs` for an address with no logs, over 100, 1000, 2000, 5000, 10000 blocks (`toBlock - fromBlock`) | largest range accepted, smallest refused; `--exact` narrows the gap to one block |

An unanswered question is reported as `?`, never as "no". `pick` treats it as not qualifying.

## What it found

The endpoint list is copied from the [IoTeX docs](https://docs.iotex.io/blockchain/build/web3-development/rpc-endpoints). Full output from one run on 24 December 2026 (UTC) is in [reports/](reports/). ioID addresses come from the [ioID-contracts README](https://github.com/iotexproject/ioID-contracts#deployment). In that run:

- On mainnet, only `archive-mainnet.iotex.io` served old state. Every other endpoint that answered said it supports only the latest 3000 blocks.
- `eth_getLogs` accepted a range of exactly 2000 blocks and refused 2001 on every IoTeX Foundation endpoint on both networks, and on Fastblocks. Thirdweb states a limit of 1000 in its error. The RPC Endpoints page mentions neither, so indexers have to find out by failing.
- `babel-api.testnet.iotex.one` serves old state although it is listed as a full node.
- Mainnet ioID had 23 projects; 10 of them had registered at least one device, 12,211 registrations in total, 9,510 of those in Network3.
- `rpc.ankr.com/iotex` is listed without a note but returned HTTP 403 without an API key.
- The docs print the second testnet WebSocket URL as `https://babel-api.testnet.iotex.one/wss`. It works as `wss://`.
- The `eth_getBalance` example on the same docs page passes `""` as the block tag. The mainnet endpoint rejects that with `empty hex string`; `"latest"` is the standard value. (Checked by hand, not by the tool.)

## Limits

One run from one location is a snapshot, not an uptime record. Latency depends on where you run it. "Archive" is inferred from one old block, not from every height. Two agreeing endpoints are stronger evidence than one, but not a proof: providers may share upstream nodes. On testnet both sources belong to the IoTeX Foundation, and the output says so. "Registered" means the identity exists on chain. It does not show that a message was signed by that device, so a gateway must still check the signature. The tool deploys no contract and has not been tried with physical hardware.

## Status and next step

Version 0.1.0 is one person's proof of concept, with no users yet. The next pieces would be a pull request to the IoTeX docs for the points above, and a scheduled run that publishes 30 days of endpoint results as a static page and then stops.

Written with AI assistance. MIT licence.
