import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { probe, annotate, pick, classify } from '../src/probe.mjs';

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
  assert.equal(r.maxLogRange, 1000); assert.deepEqual(r.logRangeStop, { range: 5000, refused: true });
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
