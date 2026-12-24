// Read-only lookups in the ioID contracts (https://github.com/iotexproject/ioID-contracts).
import { call, hex } from './probe.mjs';

const SEL = {
  count: '0x06661abd', name: '0x00ad800c', applied: '0x58e8bdc7', activated: '0x1b6d7d30', deviceContract: '0x3ad9adde',
  deviceCount: '0xf62ce247', deviceProject: '0x7ba0ef27', exists: '0xf6a3d24e', deviceTokenId: '0x4965c7e1', wallet: '0xa2781335', ownerOf: '0x6352211e',
};
const NO_ADDRESS = '0x' + '0'.repeat(40);
const arg = (v) => BigInt(v).toString(16).padStart(64, '0');

const word = (data, i = 0) => {
  const w = data.slice(2 + i * 64, 2 + (i + 1) * 64);
  if (w.length !== 64) throw new Error('unexpected contract reply');
  return w;
};
const num = (data, i) => Number(BigInt('0x' + word(data, i)));
const addr = (data, i) => '0x' + word(data, i).slice(24);
const str = (data, i = 0) => {
  const at = num(data, i) / 32, len = num(data, at);
  return Buffer.from(data.slice(2 + (at + 1) * 64, 2 + (at + 1) * 64 + len * 2), 'hex').toString('utf8');
};
// Project names are free text chosen by strangers: keep control characters out of the terminal.
export const printable = (s) => s.replace(/[\p{Cc}\p{Cf}]/gu, '\uFFFD');

const reader = (url, block, timeout) => (to, sel, ...args) =>
  call(url, 'eth_call', [{ to, data: sel + args.map(arg).join('') }, hex(block)], timeout);

export async function readProject(read, c, id) {
  const [name, applied, activated, contract, devices] = await Promise.all([
    read(c.project, SEL.name, id), read(c.ioIDStore, SEL.applied, id), read(c.ioIDStore, SEL.activated, id),
    read(c.ioIDStore, SEL.deviceContract, id), read(c.ioID, SEL.deviceCount, id)]);
  const nft = addr(contract);
  return { id, name: printable(str(name)), applied: num(applied), activated: num(activated), registered: num(devices), deviceNFT: nft === NO_ADDRESS ? null : nft };
}

// Try healthy HTTP endpoints, fastest first, until one completes the listing.
export async function listProjectsFrom(rows, c, opts) {
  let error = new Error('no healthy HTTP endpoint');
  for (const r of rows.filter((r) => r.healthy && r.url.startsWith('http')).sort((a, b) => a.latencyMs - b.latencyMs)) {
    try { return { source: r.url, ...(await listProjects(r.url, c, r.head, opts)) }; } catch (e) { error = e; }
  }
  throw error;
}

// Newest projects first. One project at a time, so a public endpoint is not flooded.
async function listProjects(url, c, block, { limit = 50, timeout } = {}) {
  const read = reader(url, block, timeout);
  const total = num(await read(c.project, SEL.count));
  const projects = [];
  for (let id = total; id > 0 && projects.length < limit; id--) projects.push(await readProject(read, c, id));
  return { block, total, projects };
}

export async function readDevice(url, c, device, block, { timeout } = {}) {
  const read = reader(url, block, timeout);
  if (num(await read(c.ioIDRegistry, SEL.exists, device)) !== 1) return { registered: false };
  const [token, project] = await Promise.all([read(c.ioIDRegistry, SEL.deviceTokenId, device), read(c.ioID, SEL.deviceProject, device)]);
  const tokenId = num(token), projectId = num(project);
  const [owner, wallet, name] = await Promise.all([read(c.ioID, SEL.ownerOf, tokenId), read(c.ioID, SEL.wallet, tokenId), read(c.project, SEL.name, projectId)]);
  return { registered: true, did: str(wallet, 1), ioID: tokenId, owner: addr(owner), wallet: addr(wallet, 0), projectId, project: printable(str(name)) };
}

// Up to two healthy HTTP endpoints, fastest first, from different providers where possible.
export function twoSources(rows) {
  const up = rows.filter((r) => r.healthy && r.url.startsWith('http')).sort((a, b) => a.latencyMs - b.latencyMs);
  const second = up.find((r) => r.provider !== up[0].provider) ?? up[1];
  return [up[0], second].filter(Boolean);
}

// Ask two endpoints about the same block, so a single wrong or stale node cannot decide the answer.
export async function checkDevice(rows, c, device, opts = {}) {
  const src = twoSources(rows);
  if (src.length < 2) throw new Error('need two healthy HTTP endpoints to cross-check a device');
  const block = Math.min(...src.map((r) => r.head));
  const got = await Promise.allSettled(src.map((r) => readDevice(r.url, c, device, block, opts)));
  // An endpoint that could not answer (rate limit, timeout) is replaced, never counted as a vote.
  const failed = src.filter((_, i) => got[i].status === 'rejected');
  if (failed.length) {
    const rest = rows.filter((r) => !failed.includes(r));
    if (twoSources(rest).length < 2) throw got.find((g) => g.status === 'rejected').reason;
    return checkDevice(rest, c, device, opts);
  }
  const [a, b] = got.map((g) => g.value);
  return { device: device.toLowerCase(), block, agree: JSON.stringify(a) === JSON.stringify(b),
    independent: src[0].provider !== src[1].provider, sources: src.map((r) => r.url), answers: [a, b] };
}
