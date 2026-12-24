#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { probe, annotate, pick } from './probe.mjs';
import { checkDevice, listProjectsFrom } from './ioid.mjs';

const HELP = `iotex-rpc-probe [command] [options]
  check             probe every endpoint (default)
  pick              print the fastest endpoint that meets the requirements
  device ADDRESS    look a device up in the ioID registry on two endpoints and compare
  projects          list ioID projects, newest first, with their device counts
options
  --network mainnet|testnet   default mainnet
  --endpoints FILE            alternative endpoint list
  --format table|md|json      default table (md: check only)
  --timeout MS                per request, default 12000
  --archive --log-range N --ws   requirements for "pick"
  --exact                     find the exact eth_getLogs limit (check, about 12 more requests per endpoint)
  --limit N                   how many projects to list, default 50
Exit codes: 0 ok, 2 usage error, 1 check: an endpoint is unhealthy or not as listed;
  pick: nothing qualifies; device: not registered, or the endpoints disagree; any lookup that failed`;

let v, cmd, device;
try {
  const a = parseArgs({ allowPositionals: true, options: {
    network: { type: 'string', default: 'mainnet' }, endpoints: { type: 'string' }, format: { type: 'string', default: 'table' },
    timeout: { type: 'string', default: '12000' }, archive: { type: 'boolean' }, 'log-range': { type: 'string', default: '0' },
    ws: { type: 'boolean' }, exact: { type: 'boolean' }, limit: { type: 'string', default: '50' }, help: { type: 'boolean' } } });
  v = a.values; cmd = a.positionals[0] ?? 'check';
  if (v.help) { console.log(HELP); process.exit(0); }
  if (!['check', 'pick', 'device', 'projects'].includes(cmd) || !['table', 'md', 'json'].includes(v.format)) throw new Error('unknown command or format');
  if (!(Number(v.timeout) > 0) || !/^\d+$/.test(v['log-range']) || !/^[1-9]\d*$/.test(v.limit)) throw new Error('numbers must be positive, whole for --log-range and --limit');
  if (a.positionals.length > (cmd === 'device' ? 2 : 1)) throw new Error('too many arguments');
  device = a.positionals[1];
  if (cmd === 'device' && !/^0x[0-9a-f]{40}$/i.test(device ?? '')) throw new Error('device needs a 0x address');
} catch (e) { console.error(`${e.message}\n\n${HELP}`); process.exit(2); }

let net;
try {
  net = JSON.parse(readFileSync(v.endpoints ?? new URL('../endpoints.json', import.meta.url), 'utf8')).networks[v.network];
  if (!net) throw new Error(`no network "${v.network}" in the endpoint list`);
} catch (e) { console.error(e.message); process.exit(2); }

const timeout = Number(v.timeout), range = Number(v['log-range']);
// Only ask each endpoint what the command needs to know.
const scope = { check: { exact: v.exact }, pick: { state: Boolean(v.archive), logRanges: range ? [range] : [] } }[cmd] ?? { state: false, logRanges: [] };
const rows = annotate(await Promise.all(net.endpoints.map((e) => probe(e, net.chainId, { timeout, ...scope }))));

if (cmd === 'pick') {
  const r = pick(rows, { archive: v.archive, logRange: range, ws: Boolean(v.ws) });
  if (!r) { console.error('no healthy endpoint meets these requirements'); process.exitCode = 1; } else console.log(r.url);
} else if (cmd === 'device' || cmd === 'projects') {
  try { await (cmd === 'device' ? showDevice() : showProjects()); } catch (e) { console.error(`lookup failed: ${e.message}`); process.exitCode = 1; }
} else {
  const yn = (x) => (x === true ? 'yes' : x === false ? 'no' : '?');
  const head = ['endpoint', 'listed as', 'healthy', 'latency', 'lag', 'archive state', 'getLogs range', 'notes'];
  const cells = rows.map((r) => [r.url, r.listedAs, yn(r.healthy), r.latencyMs == null ? '-' : `${r.latencyMs} ms`, r.lag ?? '-', r.up ? yn(r.archive) : '-',
    !r.up || r.maxLogRange == null ? '-' : r.logRangeStop ? `${r.maxLogRange} ok, ${r.logRangeStop.range} ${r.logRangeStop.refused ? 'refused' : '?'}` : `>= ${r.maxLogRange}`,
    r.notes.join('; ')].map(String));
  if (v.format === 'json') console.log(JSON.stringify({ network: v.network, checkedAt: new Date().toISOString(), rows }, null, 2));
  else if (v.format === 'md') {
    console.log(`Checked ${new Date().toISOString()} (${v.network}, chain ${net.chainId})\n`);
    for (const c of [head, head.map(() => '---'), ...cells]) console.log(`| ${c.map((x) => x.replaceAll('|', '\\|')).join(' | ')} |`);
  } else {
    const w = head.map((h, i) => Math.max(h.length, ...cells.map((c) => c[i].length)));
    for (const c of [head, ...cells]) console.log(c.map((x, i) => (i === c.length - 1 ? x : x.padEnd(w[i]))).join('  '));
  }
  process.exitCode = rows.every((r) => r.healthy && r.matchesListing === true) ? 0 : 1;
}

async function showDevice() {
  if (!net.ioid) throw new Error('no ioID contracts in the endpoint list');
  const r = await checkDevice(rows, net.ioid, device, { timeout });
  const [a, b] = r.answers;
  if (v.format === 'json') console.log(JSON.stringify(r, null, 2));
  else {
    console.log(`asked ${r.sources.join(' and ')} at block ${r.block}${r.independent ? '' : ' (same provider)'}`);
    if (!r.agree) console.log(`DISAGREE\n  ${JSON.stringify(a)}\n  ${JSON.stringify(b)}`);
    else if (!a.registered) console.log(`${r.device} is not registered`);
    else for (const [k, x] of Object.entries(a)) console.log(`${k.padEnd(11)}${x}`);
  }
  process.exitCode = r.agree && a.registered ? 0 : 1;
}

async function showProjects() {
  if (!net.ioid) throw new Error('no ioID contracts in the endpoint list');
  const r = await listProjectsFrom(rows, net.ioid, { limit: Number(v.limit), timeout });
  if (v.format === 'json') return console.log(JSON.stringify(r, null, 2));
  console.log(`${r.total} projects at block ${r.block}, from ${r.source}\n${'id'.padStart(5)} ${'applied'.padStart(9)} ${'activated'.padStart(9)} ${'registered'.padStart(10)}  name`);
  for (const p of r.projects) console.log(`${String(p.id).padStart(5)} ${String(p.applied).padStart(9)} ${String(p.activated).padStart(9)} ${String(p.registered).padStart(10)}  ${p.name}`);
}
