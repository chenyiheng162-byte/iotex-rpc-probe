# iotex-rpc-probe

A small read-only checker for public IoTeX RPC endpoints. It answers the questions a device gateway, indexer or dApp has before it trusts a URL:

- Is it up, on the right chain, and close to the newest head?
- Does it hold old state, or only recent blocks?
- How many blocks can one `eth_getLogs` call cover?

It uses plain JSON-RPC over HTTP and WebSocket. There are no dependencies, keys, wallets or transactions. Node 22 or newer is required.

## Use

```sh
git clone https://github.com/chenyiheng162-byte/iotex-rpc-probe && cd iotex-rpc-probe

node src/cli.mjs check                        # mainnet table
node src/cli.mjs check --network testnet
node src/cli.mjs check --format json          # or md
node src/cli.mjs pick --archive               # prints one URL, fastest that qualifies
node src/cli.mjs pick --log-range 1000 --ws
npm test                                      # local mock servers only, no network
```

`check` exits 1 when any endpoint is unhealthy, or is listed as archive but does not serve old state, so it can run in CI or cron. `pick` exits 1 when nothing qualifies. Usage errors exit 2.

In code:

```js
import { probe, annotate, pick } from './src/probe.mjs';
const rows = annotate(await Promise.all(endpoints.map((e) => probe(e, 4689))));
const url = pick(rows, { archive: true })?.url;
```

## What each check does

| Column | Method | Meaning |
| --- | --- | --- |
| healthy | `eth_chainId`, latest block | right chain, at most 20 blocks behind the best endpoint, head under 60 s old |
| archive state | `eth_getBalance` at half the current height | `yes`, `no` (node says it is pruned), `?` (rate limit or other error, so not known) |
| getLogs range | `eth_getLogs` over 100, 1000, 5000, 10000 blocks for an address with no logs | largest step accepted, first step refused |

An unanswered question is reported as `?`, never as "no". `pick` treats it as not qualifying.

## What it found

The endpoint list is copied from the [IoTeX docs](https://docs.iotex.io/blockchain/build/web3-development/rpc-endpoints). Full output from one run on 24 December 2026 (UTC) is in [reports/](reports/). In that run:

- On mainnet, only `archive-mainnet.iotex.io` served old state. Every other endpoint that answered said it supports only the latest 3000 blocks.
- No endpoint accepted a 5000-block `eth_getLogs` query. 1000 blocks worked everywhere, so indexers need to page.
- `rpc.ankr.com/iotex` is listed without a note but returned HTTP 403 without an API key.
- The docs print the second testnet WebSocket URL as `https://babel-api.testnet.iotex.one/wss`. It works as `wss://`.
- The `eth_getBalance` example on the same docs page passes `""` as the block tag. The mainnet endpoint rejects that with `empty hex string`; `"latest"` is the standard value. (Checked by hand, not by the tool.)

## Limits

One run from one location is a snapshot, not an uptime record. Latency depends on where you run it. "Archive" is inferred from one old block, not from every height. No contract is deployed and no device is involved yet.

Written with AI assistance. MIT licence.
