import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { probe, annotate, pick, classify } from '../src/probe.mjs';
import { checkDevice, listProjectsFrom, printable, twoSources } from '../src/ioid.mjs';

const HEAD = 1_000_000;
async function node(t, over = {}) {
  const srv = http.createServer((q, s) => {
    let b = ''; q.on('data', (d) => (b += d)).on('end', () => {
      const { method, params } = JSON.parse(b);
      const base = {
        eth_chainId: () => ({ result: '0x1251' }),
        eth_getBlockByNumber: () => ({ result: { number: '0x' + HEAD.toString(16), timestamp: '0x' + Math.floor(Date.now() / 1000).toString(16) } }),
        eth_getBalance: () => ({ result: '0x0' }),
        eth_getLogs: () => ({ result: [] }),
      };
      const r = (over[method] ?? base[method])(params);
      s.writeHead(r.status ?? 200); s.end(r.raw ?? JSON.stringify({ jsonrpc: '2.0', id: 1, ...r }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  return { url: `http://127.0.0.1:${srv.address().port}`, provider: 'mock', listedAs: over.listedAs ?? 'full' };
}
const err = (message, code = 13) => () => ({ error: { code, message } });
const PRUNED = 'history is pruned, only supported for latest 3000 blocks, but requested height 500000: not supported';

test('archive node answers old state and every log range', async (t) => {
  const r = await probe(await node(t, { listedAs: 'archive' }), 4689);
  assert.equal(r.up, true); assert.equal(r.archive, true); assert.equal(r.maxLogRange, 10000);
});
test('pruned node is archive=false', async (t) => {
  const [r] = annotate([await probe(await node(t, { listedAs: 'archive', eth_getBalance: err(PRUNED) }), 4689)]);
  assert.equal(r.archive, false); assert.equal(r.healthy, true); assert.equal(r.matchesListing, false);
});
test('rate limiting leaves the answer unknown, not "no"', async (t) => {
  const r = await probe(await node(t, { eth_getBalance: () => ({ status: 429, error: { code: -32029, message: 'Too Many Requests, apply for an API key' } }) }), 4689);
  assert.equal(r.archive, null); assert.match(r.notes[0], /limited/);
});
test('log range limit is found', async (t) => {
  const over = { eth_getLogs: ([f]) => (Number(f.toBlock) - Number(f.fromBlock) > 1000 ? err('range exceeds the limit', 3)() : { result: [] }) };
  const r = await probe(await node(t, over), 4689);
  assert.equal(r.maxLogRange, 1000); assert.deepEqual(r.logRangeStop, { range: 2000, refused: true });
});
test('wrong chain, key wall, html page and dead port are all down', async (t) => {
  const eps = [await node(t, { eth_chainId: () => ({ result: '0x1' }) }),
    await node(t, { eth_chainId: () => ({ status: 403, raw: '{"error":"message: API key is not allowed to access blockchain"}' }) }),
    await node(t, { eth_chainId: () => ({ raw: '<html>' }) }), { url: 'http://127.0.0.1:1', listedAs: 'full' }];
  const rs = annotate(await Promise.all(eps.map((e) => probe(e, 4689))));
  assert.deepEqual(rs.map((r) => r.healthy), [false, false, false, false]);
  assert.match(rs[0].notes[0], /wrong chain/); assert.match(rs[1].notes[0], /^auth/);
  assert.match(rs[2].notes[0], /not JSON/); assert.match(rs[3].notes[0], /unreachable/);
});
test('stale and lagging heads are unhealthy', () => {
  const row = (head, headAgeSec) => ({ up: true, head, headAgeSec, listedAs: 'full' });
  assert.deepEqual(annotate([row(1000, 5), row(900, 5), row(1000, 600)]).map((r) => r.healthy), [true, false, false]);
});
test('pick honours requirements and never treats unknown as archive', () => {
  const r = (url, latencyMs, archive, maxLogRange, healthy = true) => ({ url, latencyMs, archive, maxLogRange, healthy });
  const rows = [r('https://a', 10, null, 100), r('https://b', 50, true, 1000), r('wss://c', 5, true, 1000), r('https://d', 1, true, 10000, false)];
  assert.equal(pick(rows).url, 'https://a'); assert.equal(pick(rows, { archive: true }).url, 'https://b');
  assert.equal(pick(rows, { ws: true }).url, 'wss://c'); assert.equal(pick(rows, { logRange: 5000 }), null);
});
test('classify', () => {
  assert.equal(classify(200, '', { message: 'range exceeds the limit' }), 'range');
  assert.equal(classify(200, '', { message: 'Log response size exceeded. Maximum allowed number of requested blocks is 1000' }), 'range');
  assert.equal(classify(200, '', { message: 'execution reverted' }), 'rpc');
});

test('exact mode finds the last accepted log range; a single range can be asked for', async (t) => {
  const over = { eth_getLogs: ([f]) => (Number(f.toBlock) - Number(f.fromBlock) > 2345 ? err('range exceeds the limit', 3)() : { result: [] }) };
  const ep = await node(t, over);
  const r = await probe(ep, 4689, { exact: true, pauseMs: 0 });
  assert.equal(r.maxLogRange, 2345); assert.deepEqual(r.logRangeStop, { range: 2346, refused: true });
  assert.equal((await probe(ep, 4689, { logRanges: [2345] })).maxLogRange, 2345);
  assert.equal((await probe(ep, 4689, { logRanges: [2346] })).maxLogRange, null);
});
test('websocket endpoints are probed too', async (t) => {
  const reply = { eth_chainId: '0x1251', eth_getBlockByNumber: { number: '0x64', timestamp: '0x' + Math.floor(Date.now() / 1000).toString(16) } };
  const srv = http.createServer().on('upgrade', (q, sock) => {
    const key = createHash('sha1').update(q.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${key}\r\n\r\n`);
    sock.on('error', () => {}).on('data', (d) => {
      if ((d[0] & 15) !== 1) return sock.end();
      const body = Buffer.from(d.subarray(6, 6 + (d[1] & 127)).map((x, i) => x ^ d[2 + (i % 4)]));
      const out = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, result: reply[JSON.parse(body).method] }));
      sock.write(Buffer.concat([Buffer.from([0x81, out.length]), out]));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r)); t.after(() => srv.close());
  const r = await probe({ url: `ws://127.0.0.1:${srv.address().port}`, listedAs: 'full' }, 4689, { state: false, logRanges: [] });
  assert.equal(r.up, true); assert.equal(r.head, 100);
});

const w = (x) => BigInt(x).toString(16).padStart(64, '0');
const s = (x) => w(Buffer.byteLength(x)) + Buffer.from(x).toString('hex').padEnd(Math.ceil(Buffer.byteLength(x) / 32) * 64, '0');
const DEV = '0x' + 'ab'.repeat(20), OWNER = '0x' + '11'.repeat(20), WALLET = '0x' + '22'.repeat(20);
const C = { project: '0x' + '01'.repeat(20), ioIDStore: '0x' + '02'.repeat(20), ioID: '0x' + '03'.repeat(20), ioIDRegistry: '0x' + '04'.repeat(20) };
const registry = (owner, registered = 1) => ({ eth_call: ([{ to, data }]) => ({ result: '0x' + {
  [C.ioIDRegistry + '0xf6a3d24e']: w(registered), [C.ioIDRegistry + '0x4965c7e1']: w(7), [C.ioID + '0x7ba0ef27']: w(3),
  [C.ioID + '0x6352211e']: w(owner), [C.ioID + '0xa2781335']: w(WALLET) + w(64) + s('did:io:' + DEV), [C.project + '0x00ad800c']: w(32) + s('Demo'),
}[to + data.slice(0, 10)] }) });
const pair = async (t, a, b) => {
  const eps = [{ ...(await node(t, a)), provider: 'A' }, { ...(await node(t, b)), provider: 'B' }];
  return annotate(await Promise.all(eps.map((e) => probe(e, 4689, { state: false, logRanges: [] }))));
};
test('device lookup decodes the registry and both sources agree', async (t) => {
  const r = await checkDevice(await pair(t, registry(OWNER), registry(OWNER)), C, DEV);
  assert.equal(r.agree, true); assert.equal(r.independent, true);
  assert.deepEqual(r.answers[0], { registered: true, did: 'did:io:' + DEV, ioID: 7, owner: OWNER, wallet: WALLET, projectId: 3, project: 'Demo' });
});
test('one lying endpoint is reported, unknown device is not registered', async (t) => {
  assert.equal((await checkDevice(await pair(t, registry(OWNER), registry(WALLET)), C, DEV)).agree, false);
  const r = await checkDevice(await pair(t, registry(OWNER, 0), registry(OWNER, 0)), C, DEV);
  assert.equal(r.agree, true); assert.equal(r.answers[0].registered, false);
});
test('a rate-limited endpoint is replaced, not counted', async (t) => {
  const limited = { eth_call: () => ({ status: 429, raw: 'slow down' }) };
  const rows = await pair(t, registry(OWNER), limited);
  await assert.rejects(checkDevice(rows, C, DEV), /429/);
  rows.push({ ...rows[0], provider: 'C', latencyMs: 9999 });
  const r = await checkDevice(rows, C, DEV);
  assert.equal(r.agree, true); assert.ok(!r.sources.includes(rows[1].url));
});
test('project list falls back to the next endpoint', async (t) => {
  const list = { eth_call: ([{ to, data }]) => ({ result: '0x' + (data === '0x06661abd' ? w(1) : to === C.project ? w(32) + s('Demo') : data.startsWith('0x3ad9adde') ? w(0) : w(5)) }) };
  const rows = await pair(t, { eth_call: () => ({ status: 429, raw: 'slow down' }) }, list);
  rows[0].latencyMs = 0;
  const r = await listProjectsFrom(rows, C, { limit: 5 });
  assert.equal(r.source, rows[1].url);
  assert.deepEqual(r.projects, [{ id: 1, name: 'Demo', applied: 5, activated: 5, registered: 5, deviceNFT: null }]);
});
test('sources prefer different providers; names lose control characters', () => {
  const r = (url, provider, latencyMs) => ({ url, provider, latencyMs, healthy: true });
  assert.deepEqual(twoSources([r('http://a', 'X', 1), r('http://b', 'X', 2), r('http://c', 'Y', 9)]).map((x) => x.url), ['http://a', 'http://c']);
  assert.deepEqual(twoSources([]), []);
  assert.equal(printable('a\u001b[31mb'), 'a\uFFFD[31mb');
});
