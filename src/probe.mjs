// Read-only JSON-RPC probing for IoTeX endpoints. No keys, no signing, no dependencies.

export class RpcError extends Error {
  constructor(kind, message) { super(message); this.kind = kind; }
}

// "limited" and "unreachable" mean "we could not find out", never "the feature is missing".
export function classify(status, text, error) {
  const m = `${error?.message ?? ''} ${text ?? ''}`.toLowerCase();
  if (status === 429 || /too many requests|rate limit/.test(m)) return 'limited';
  if (status === 401 || status === 403 || /api key/.test(m)) return 'auth';
  if (/history is pruned|missing trie node|only supported for latest/.test(m)) return 'pruned';
  if (/range exceeds|range is too|block range|limited to|maximum allowed number of requested blocks/.test(m)) return 'range';
  return 'rpc';
}

function parse(status, text) {
  let body;
  try { body = JSON.parse(text); } catch { throw new RpcError(classify(status, text) === 'rpc' ? 'unreachable' : classify(status, text), `HTTP ${status}, body is not JSON`); }
  if (body && typeof body === 'object' && 'result' in body && !body.error) return body.result;
  const e = body?.error;
  throw new RpcError(classify(status, text, typeof e === 'object' ? e : { message: String(e) }), String(e?.message ?? e ?? `HTTP ${status}`).slice(0, 160));
}

async function httpCall(url, method, params, timeout) {
  let res, text;
  try {
    res = await fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(timeout),
    });
    text = await res.text();
  } catch (e) { throw new RpcError('unreachable', String(e.cause?.code ?? e.name)); }
  return parse(res.status, text);
}

function wsCall(url, method, params, timeout) {
  return new Promise((ok, no) => {
    let ws;
    const end = (f, v) => { clearTimeout(t); try { ws?.close(); } catch {} f(v); };
    const t = setTimeout(() => end(no, new RpcError('unreachable', 'timeout')), timeout);
    try { ws = new WebSocket(url); } catch (e) { return end(no, new RpcError('unreachable', e.message)); }
    ws.onopen = () => ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }));
    ws.onmessage = (m) => { try { end(ok, parse(200, String(m.data))); } catch (e) { end(no, e); } };
    ws.onerror = () => end(no, new RpcError('unreachable', 'websocket handshake failed'));
    ws.onclose = () => end(no, new RpcError('unreachable', 'closed before reply'));
  });
}

export const call = (url, method, params = [], timeout = 12000) =>
  (url.startsWith('ws') ? wsCall : httpCall)(url, method, params, timeout);

export const hex = (n) => '0x' + n.toString(16);
const ZERO = '0x0000000000000000000000000000000000000000';
const QUIET = '0x0000000000000000000000000000000000000001';
// A range is toBlock - fromBlock, which is how IoTeX nodes count it.
export const LOG_RANGES = [100, 1000, 2000, 5000, 10000];

// true / false when the node answered the question, null when it did not.
async function ask(fn, noKinds) {
  try { await fn(); return { value: true }; }
  catch (e) { return noKinds.includes(e.kind) ? { value: false, why: e.message } : { value: null, why: `${e.kind}: ${e.message}` }; }
}

export async function probe(ep, chainId, { timeout = 12000, now = () => Date.now(), state = true, logRanges = LOG_RANGES, exact = false, pauseMs = 1000 } = {}) {
  const out = { url: ep.url, provider: ep.provider, listedAs: ep.listedAs, up: false, notes: [] };
  const rpc = (m, p) => call(ep.url, m, p, timeout);
  const t0 = performance.now();
  try {
    const id = Number(await rpc('eth_chainId'));
    out.latencyMs = Math.round(performance.now() - t0);
    if (id !== chainId) { out.notes.push(`wrong chain id ${id}, expected ${chainId}`); return out; }
    const block = await rpc('eth_getBlockByNumber', ['latest', false]);
    out.head = Number(block.number);
    out.headAgeSec = Math.round(now() / 1000 - Number(block.timestamp));
    if (!Number.isSafeInteger(out.head) || !Number.isFinite(out.headAgeSec)) throw new RpcError('rpc', 'malformed latest block');
    out.up = true;
  } catch (e) { out.notes.push(`${e.kind ?? 'error'}: ${e.message}`); return out; }

  if (state) {
    // Ask for state half way back in the chain: an archive node has it, a pruned one does not.
    const old = Math.floor(out.head / 2);
    const st = await ask(() => rpc('eth_getBalance', [ZERO, hex(old)]), ['pruned']);
    out.archive = st.value;
    if (st.why) out.notes.push(`state at block ${old}: ${st.why}`);
  }

  out.maxLogRange = null;
  const logs = (r) => ask(() => rpc('eth_getLogs', [{ fromBlock: hex(out.head - r), toBlock: hex(out.head), address: QUIET }]), ['range']);
  for (const r of logRanges) {
    if (r > out.head) break;
    const g = await logs(r);
    if (g.value) { out.maxLogRange = r; continue; }
    out.logRangeStop = { range: r, refused: g.value === false };
    if (g.value === null) out.notes.push(`eth_getLogs over ${r} blocks: ${g.why}`);
    break;
  }
  // Narrow the gap between the last accepted and first refused range down to one block.
  while (exact && out.maxLogRange != null && out.logRangeStop?.refused && out.logRangeStop.range - out.maxLogRange > 1) {
    const mid = Math.floor((out.maxLogRange + out.logRangeStop.range) / 2);
    await new Promise((r) => setTimeout(r, pauseMs)); // public endpoints rate-limit bursts
    const g = await logs(mid);
    if (g.value === null) { out.notes.push(`eth_getLogs over ${mid} blocks: ${g.why}`); break; }
    if (g.value) out.maxLogRange = mid; else out.logRangeStop = { range: mid, refused: true };
  }
  return out;
}

export function annotate(rows, { maxLag = 20, maxAgeSec = 60 } = {}) {
  const best = Math.max(0, ...rows.filter((r) => r.up).map((r) => r.head));
  for (const r of rows) {
    r.lag = r.up ? best - r.head : null;
    r.healthy = r.up && r.lag <= maxLag && r.headAgeSec <= maxAgeSec;
    r.matchesListing = !r.up ? false : r.listedAs === 'archive' ? r.archive : true;
  }
  return rows;
}

export function pick(rows, { archive = false, logRange = 0, ws = false } = {}) {
  return rows
    .filter((r) => r.healthy && r.url.startsWith('ws') === ws && (!archive || r.archive === true) && (r.maxLogRange ?? 0) >= logRange)
    .sort((a, b) => a.latencyMs - b.latencyMs)[0] ?? null;
}
