#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { probe, annotate, pick } from './probe.mjs';

const HELP = `iotex-rpc-probe [check|pick] [options]
  --network mainnet|testnet   default mainnet
  --endpoints FILE            alternative endpoint list
  --format table|md|json      default table (check only)
  --timeout MS                per request, default 12000
  --archive --log-range N --ws   requirements for "pick"
Exit codes: 0 ok, 1 an endpoint is unhealthy or not as listed / nothing to pick, 2 usage error`;

let v, cmd;
try {
  const a = parseArgs({ allowPositionals: true, options: {
    network: { type: 'string', default: 'mainnet' }, endpoints: { type: 'string' }, format: { type: 'string', default: 'table' },
    timeout: { type: 'string', default: '12000' }, archive: { type: 'boolean' }, 'log-range': { type: 'string', default: '0' },
    ws: { type: 'boolean' }, help: { type: 'boolean' } } });
  v = a.values; cmd = a.positionals[0] ?? 'check';
  if (v.help) { console.log(HELP); process.exit(0); }
  if (!['check', 'pick'].includes(cmd) || !['table', 'md', 'json'].includes(v.format)) throw new Error('unknown command or format');
  if (!(Number(v.timeout) > 0) || !(Number(v['log-range']) >= 0)) throw new Error('numbers must be positive');
} catch (e) { console.error(`${e.message}\n\n${HELP}`); process.exit(2); }

let net;
try {
  net = JSON.parse(readFileSync(v.endpoints ?? new URL('../endpoints.json', import.meta.url), 'utf8')).networks[v.network];
  if (!net) throw new Error(`no network "${v.network}" in the endpoint list`);
} catch (e) { console.error(e.message); process.exit(2); }

const rows = annotate(await Promise.all(net.endpoints.map((e) => probe(e, net.chainId, { timeout: Number(v.timeout) }))));

if (cmd === 'pick') {
  const r = pick(rows, { archive: v.archive, logRange: Number(v['log-range']), ws: Boolean(v.ws) });
  if (!r) { console.error('no healthy endpoint meets these requirements'); process.exitCode = 1; } else console.log(r.url);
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
