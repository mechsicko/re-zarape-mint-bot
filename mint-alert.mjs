// re:zarape mint alerts
// Watches the re:zarape contract on Base for new mints and posts each one to a
// Discord webhook with the zarape's own art (rendered from its onchain SVG) and stats.

import { Resvg } from '@resvg/resvg-js';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const CONTRACT = (process.env.CONTRACT || '0x157c6aca942b02acfc31a942570e337e11821d66').toLowerCase();
const RPC = process.env.BASE_RPC_URL || 'https://base-rpc.publicnode.com';
const WEBHOOK = process.env.DISCORD_WEBHOOK_URL || '';
const STATE_FILE = process.env.STATE_FILE || 'state/state.json';
const OUT_DIR = process.env.OUT_DIR || 'out';
const TEST_TOKEN = (process.env.TEST_TOKEN_ID || '').trim();
const SEND_TEST = process.env.SEND_TEST === 'true';
const OPENSEA_SLUG = process.env.OPENSEA_SLUG || 're-zarape';

// Base makes a block every 0.2 seconds (~18,000 an hour).
const LOG_CHUNK = 10_000;          // blocks per eth_getLogs call
const START_BLOCK = Number(process.env.START_BLOCK || 0); // first run starts here (else at the current block)
const MAX_LOOKBACK = 3_024_000;    // ~7 days; caps catch-up after a long outage
const REPOST_TOKEN = (process.env.REPOST_TOKEN_ID || '').trim();
const CONFIRMATIONS = 2;
const MAX_POSTS_PER_RUN = 25;
const IMAGE_WIDTH = 800;           // 1200x2000 art -> 800x1333 PNG
const BATCH_IMAGE_WIDTH = 600;     // smaller for the batch grid, keeps 4 images well under Discord's upload cap
const BATCH_CHUNK = 4;             // Discord shows at most 4 images as one grid
const SIGNATURE_GREEN = 0x649685;

const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const ZERO_TOPIC = '0x' + '0'.repeat(64);

// ---------- helpers ----------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (n) => '0x' + BigInt(n).toString(16);
const pad32 = (v) => BigInt(v).toString(16).padStart(64, '0');
const topicToAddress = (t) => '0x' + t.slice(-40);
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;

async function rpc(method, params, attempt = 0) {
  try {
    const res = await fetch(RPC, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const body = await res.json();
    if (body.error) throw new Error(`${method}: ${body.error.message}`);
    return body.result;
  } catch (err) {
    if (attempt >= 4) throw err;
    await sleep(1000 * 2 ** attempt);
    return rpc(method, params, attempt + 1);
  }
}

const ethCall = (data, block = 'latest') => rpc('eth_call', [{ to: CONTRACT, data }, block]);

function decodeString(result) {
  const len = parseInt(result.slice(66, 130), 16);
  return Buffer.from(result.slice(130, 130 + len * 2), 'hex').toString('utf8');
}

function decodeDataUri(uri) {
  const comma = uri.indexOf(',');
  const meta = uri.slice(0, comma);
  const payload = uri.slice(comma + 1);
  return meta.endsWith(';base64')
    ? Buffer.from(payload, 'base64').toString('utf8')
    : decodeURIComponent(payload);
}

async function getMetadata(tokenId) {
  const uri = decodeString(await ethCall('0xc87b56dd' + pad32(tokenId)));
  if (!uri.startsWith('data:')) throw new Error(`token ${tokenId}: unexpected tokenURI ${uri.slice(0, 40)}`);
  return JSON.parse(decodeDataUri(uri));
}

const totalSupply = async () => Number(BigInt(await ethCall('0x18160ddd')));
const balanceOf = async (addr) => Number(BigInt(await ethCall('0x70a08231' + pad32(addr))));
const ownerOf = async (id) => topicToAddress(await ethCall('0x6352211e' + pad32(id)));

function attrs(meta) {
  const map = {};
  const traits = [];
  for (const a of meta.attributes || []) {
    if (a.trait_type === 'Trait') traits.push(String(a.value));
    else map[a.trait_type] = a.value;
  }
  return { map, traits };
}

function renderPng(meta, width = IMAGE_WIDTH) {
  const svg = decodeDataUri(meta.image);
  const resvg = new Resvg(svg, { fitTo: { mode: 'width', value: width } });
  return resvg.render().asPng();
}

// Embed colour follows the zarape's thread, falling back to mechsicko green.
const THREAD_COLORS = {
  pink: 0xe8789a, red: 0xc8323c, rose: 0xd9667f, magenta: 0xc2338a, fuchsia: 0xd13fa0,
  orange: 0xe07a2e, coral: 0xec7a5c, yellow: 0xe8c33a, gold: 0xc9a227, mustard: 0xc79a2b,
  green: 0x4f9a5a, teal: 0x2f8f8a, turquoise: 0x3bb3b0, blue: 0x3b6fc2, indigo: 0x4b3f9e,
  purple: 0x7d4bb0, violet: 0x8a5cc7, brown: 0x8a5a3b, black: 0x2b2b2b, white: 0xf2efe6,
  cream: 0xeee3c8, natural: 0xd8c9a8, grey: 0x9a9a9a, gray: 0x9a9a9a, silver: 0xb9bcc0,
};
function colorFor(thread) {
  const key = String(thread || '').toLowerCase();
  for (const [name, color] of Object.entries(THREAD_COLORS)) if (key.includes(name)) return color;
  return SIGNATURE_GREEN;
}

function ordinal(n) {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

function formatEth(wei) {
  // A zero-value tx means it was paid some other way (relay, bridge), so show nothing.
  if (wei == null || wei === 0n) return null;
  const eth = Number(wei) / 1e18;
  return `${eth.toLocaleString('en-US', { maximumFractionDigits: 6 })} ETH`;
}

// ---------- the post ----------

function buildPost({ tokenId, meta, collector, holdings, pricePaid, supply, tierCount, txHash, timestamp, test }) {
  const { map, traits } = attrs(meta);
  const file = `re-zarape-${tokenId}.png`;

  const hour = map['Hour (Mexico City)'];
  const moment = [
    hour != null ? `at ${String(hour).padStart(2, '0')}:00 in Mexico City` : null,
    map.Weekday ? `on a ${map.Weekday}` : null,
  ].filter(Boolean).join(' ');
  const sky = [map.Sky ? `${String(map.Sky).toLowerCase()} sky` : null, map['Moon day'] != null ? `moon day ${map['Moon day']}` : null]
    .filter(Boolean).join(', ');

  const lines = [
    `woven for [${short(collector)}](https://basescan.org/address/${collector})${moment ? ' ' + moment : ''}.`,
    sky ? `${sky}.` : null,
    traits.length ? `\n*${traits.join(' · ')}*` : null,
  ].filter(Boolean);

  const tierLine = map.Tier
    ? `**${map.Tier}**${tierCount ? `\n${ordinal(tierCount)} ${map.Tier} woven` : ''}`
    : null;

  const fields = [
    tierLine && { name: 'tier', value: tierLine, inline: true },
    map.Style && { name: 'style', value: String(map.Style), inline: true },
    map.Colorway && map.Colorway !== 'None' && { name: 'colorway', value: String(map.Colorway), inline: true },
    map.Center && { name: 'center', value: String(map.Center), inline: true },
    map.Thread && { name: 'thread', value: String(map.Thread), inline: true },
    map.Fringe && { name: 'fringe', value: String(map.Fringe), inline: true },
    map.Film && { name: 'film', value: String(map.Film), inline: true },
    map.Grain && { name: 'grain', value: String(map.Grain), inline: true },
    map.Age && { name: 'age', value: String(map.Age), inline: true },
    {
      name: 'collector',
      value: `[${short(collector)}](https://opensea.io/${collector})\nholds ${holdings} zarape${holdings === 1 ? '' : 's'}`,
      inline: true,
    },
    {
      name: 'mint',
      value: [formatEth(pricePaid), supply ? `#${tokenId} of ${supply} woven` : null].filter(Boolean).join('\n') || `#${tokenId}`,
      inline: true,
    },
    {
      name: 'links',
      value: [
        `[opensea](https://opensea.io/item/base/${CONTRACT}/${tokenId})`,
        txHash ? `[tx](https://basescan.org/tx/${txHash})` : null,
      ].filter(Boolean).join(' · '),
      inline: true,
    },
  ].filter(Boolean);

  const embed = {
    title: `${meta.name || `re:zarape #${tokenId}`} just got woven`,
    url: `https://opensea.io/item/base/${CONTRACT}/${tokenId}`,
    description: lines.join('\n'),
    color: colorFor(map.Thread),
    fields,
    image: { url: `attachment://${file}` },
    footer: { text: test ? 're:zarape · test preview' : 're:zarape · woven onchain on base' },
    timestamp: new Date((timestamp || Date.now() / 1000) * 1000).toISOString(),
  };

  return {
    file,
    files: [file],
    payload: {
      username: 're:zarape',
      allowed_mentions: { parse: [] },
      embeds: [embed],
      attachments: [{ id: 0, filename: file }],
    },
  };
}

// One post for several zarapes woven in the same transaction (up to BATCH_CHUNK per post).
// Discord shows up to 4 embeds that share a url as one image grid, so the first embed carries
// the summary and each zarape's line, and the art of every zarape fills the grid.
// items: [{ tokenId, meta, tierCount }]
function buildBatchPost({ items, collector, holdings, pricePaidEach, batchSize, supply, txHash, timestamp, part = 1, parts = 1, test }) {
  const first = attrs(items[0].meta).map;
  const hour = first['Hour (Mexico City)'];
  const moment = [
    hour != null ? `at ${String(hour).padStart(2, '0')}:00 in Mexico City` : null,
    first.Weekday ? `on a ${first.Weekday}` : null,
  ].filter(Boolean).join(' ');
  const totalPaid = pricePaidEach != null && pricePaidEach !== 0n ? pricePaidEach * BigInt(batchSize) : null;

  const lines = [
    `woven together for [${short(collector)}](https://basescan.org/address/${collector})${moment ? ' ' + moment : ''}.`,
    [`${batchSize} zarapes in one weave`, formatEth(totalPaid) && `${formatEth(totalPaid)} total`].filter(Boolean).join(' · ') + '.',
    parts > 1 ? `\n*part ${part} of ${parts}*` : null,
  ].filter(Boolean);

  const zarapeFields = items.map(({ tokenId, meta, tierCount }) => {
    const { map, traits } = attrs(meta);
    const look = [
      map.Style,
      map.Center && `${String(map.Center).toLowerCase()} center`,
      map.Thread && `${map.Thread} thread`,
      map.Colorway && map.Colorway !== 'None' && map.Colorway,
    ].filter(Boolean).join(' · ');
    const rank = map.Tier && tierCount ? `${ordinal(tierCount)} ${map.Tier} woven` : null;
    return {
      name: `#${tokenId}${map.Tier ? ` · ${map.Tier}` : ''}`,
      value: [look, rank, traits.length ? `*${traits.join(' · ')}*` : null, `[opensea](https://opensea.io/item/base/${CONTRACT}/${tokenId})`]
        .filter(Boolean).join('\n').slice(0, 1024),
      inline: false,
    };
  });

  const ids = items.map((i) => i.tokenId);
  const fields = [
    ...zarapeFields,
    {
      name: 'collector',
      value: `[${short(collector)}](https://opensea.io/${collector})\nholds ${holdings} zarape${holdings === 1 ? '' : 's'}`,
      inline: true,
    },
    {
      name: 'mint',
      value: [formatEth(pricePaidEach) && `${formatEth(pricePaidEach)} each`, supply ? `#${Math.min(...ids)}–${Math.max(...ids)} of ${supply} woven` : null]
        .filter(Boolean).join('\n') || `#${Math.min(...ids)}–${Math.max(...ids)}`,
      inline: true,
    },
    txHash && { name: 'links', value: `[tx](https://basescan.org/tx/${txHash})`, inline: true },
  ].filter(Boolean);

  const files = items.map((i) => `re-zarape-${i.tokenId}.png`);
  const groupUrl = txHash ? `https://basescan.org/tx/${txHash}` : `https://opensea.io/collection/${OPENSEA_SLUG}`;
  const main = {
    title: `${batchSize} re:zarapes just got woven${parts > 1 ? ` (${part}/${parts})` : ''}`,
    url: groupUrl,
    description: lines.join('\n'),
    color: colorFor(first.Thread),
    fields,
    image: { url: `attachment://${files[0]}` },
    footer: { text: test ? 're:zarape · test preview' : 're:zarape · woven onchain on base' },
    timestamp: new Date((timestamp || Date.now() / 1000) * 1000).toISOString(),
  };
  const gallery = files.slice(1).map((f) => ({ url: groupUrl, image: { url: `attachment://${f}` } }));

  return {
    file: files[0],
    files,
    payload: {
      username: 're:zarape',
      allowed_mentions: { parse: [] },
      embeds: [main, ...gallery],
      attachments: files.map((filename, id) => ({ id, filename })),
    },
  };
}

// pngs: one PNG buffer per entry in post.files, same order.
async function send({ files, payload }, pngs) {
  const form = new FormData();
  form.append('payload_json', JSON.stringify(payload));
  files.forEach((name, i) => form.append(`files[${i}]`, new Blob([pngs[i]], { type: 'image/png' }), name));
  const url = WEBHOOK + (WEBHOOK.includes('?') ? '&' : '?') + 'wait=true';
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetch(url, { method: 'POST', body: form });
    if (res.ok) return;
    if (res.status === 429) {
      const body = await res.json().catch(() => ({}));
      await sleep(Math.ceil((body.retry_after || 2) * 1000) + 250);
      continue;
    }
    throw new Error(`discord webhook ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
  throw new Error('discord webhook kept rate-limiting');
}

function writePreview({ files, payload }, pngs) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  files.forEach((name, i) => fs.writeFileSync(path.join(OUT_DIR, name), pngs[i]));
  fs.writeFileSync(path.join(OUT_DIR, files[0].replace('.png', '.json')), JSON.stringify(payload, null, 2));
  console.log(`preview written to ${OUT_DIR}/${files.join(', ')}`);
}

// ---------- state ----------

// State lives in a local file by default (GitHub Actions cache); Netlify swaps in Blobs.
let stateStore = {
  load: async () => { try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return null; } },
  save: async (state) => {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(state));
  },
};
function useStateStore(store) { stateStore = store; }
const loadState = () => stateStore.load();
const saveState = (state) => stateStore.save(state);

async function rebuildTierCounts(upTo, skip = new Set()) {
  const counts = {};
  for (let id = 1; id <= upTo; id++) {
    if (skip.has(id)) continue;
    try {
      const tier = attrs(await getMetadata(id)).map.Tier;
      if (tier) counts[tier] = (counts[tier] || 0) + 1;
    } catch (err) {
      console.warn(`skipping token ${id} while counting tiers: ${err.message}`);
    }
  }
  return counts;
}

// ---------- modes ----------

const toMint = (l) => ({ ...l, tokenId: Number(BigInt(l.topics[3])), block: Number(BigInt(l.blockNumber)) });

// Mints land on a relay first and are forwarded to the buyer in the same tx.
function collectorFor(m, logs) {
  const forward = logs.find((l) => l.transactionHash === m.transactionHash && l.topics[1] !== ZERO_TOPIC && Number(BigInt(l.topics[3])) === m.tokenId);
  return topicToAddress((forward || m).topics[2]);
}

// Every mint in the same tx, in token order. `logs` must hold all Transfer logs of that tx.
const txMints = (txHash, logs) => logs
  .filter((l) => l.transactionHash === txHash && l.topics[1] === ZERO_TOPIC)
  .map(toMint)
  .sort((a, b) => a.tokenId - b.tokenId);

async function txFacts(m, logs, caches) {
  if (!caches.tx.has(m.transactionHash)) {
    const tx = await rpc('eth_getTransactionByHash', [m.transactionHash]);
    caches.tx.set(m.transactionHash, { value: BigInt(tx.value), count: txMints(m.transactionHash, logs).length || 1 });
  }
  if (!caches.block.has(m.block)) {
    const b = await rpc('eth_getBlockByNumber', [hex(m.block), false]);
    caches.block.set(m.block, Number(BigInt(b.timestamp)));
  }
  return { ...caches.tx.get(m.transactionHash), timestamp: caches.block.get(m.block) };
}

// Splits mints into the posts they belong in: a lone mint is one post; a tx with several mints
// becomes batch posts of up to BATCH_CHUNK, numbered by their place in the whole batch.
function planPosts(mints, logs) {
  const plans = [];
  const seenTx = new Set();
  for (const m of mints) {
    if (seenTx.has(m.transactionHash)) continue;
    seenTx.add(m.transactionHash);
    const all = txMints(m.transactionHash, logs);
    const wanted = new Set(mints.filter((x) => x.transactionHash === m.transactionHash).map((x) => x.tokenId));
    if (all.length <= 1) { plans.push({ kind: 'single', mints: [m], batchSize: 1 }); continue; }
    const parts = Math.ceil(all.length / BATCH_CHUNK);
    for (let p = 0; p < parts; p++) {
      const chunk = all.slice(p * BATCH_CHUNK, (p + 1) * BATCH_CHUNK).filter((x) => wanted.has(x.tokenId));
      if (chunk.length) plans.push({ kind: 'batch', mints: chunk, batchSize: all.length, part: p + 1, parts });
    }
  }
  return plans;
}

// Builds and sends one planned post. nextTierCount(tier) returns that tier's running count
// for the next zarape (and records it).
async function sendPlan(plan, logs, nextTierCount, supply, caches, test = false) {
  const lead = plan.mints[0];
  const collector = collectorFor(lead, logs);
  const { value, count, timestamp } = await txFacts(lead, logs, caches);
  const pricePaidEach = value / BigInt(count);
  const holdings = await balanceOf(collector);

  const items = [];
  for (const m of plan.mints) {
    const meta = await getMetadata(m.tokenId);
    const tier = attrs(meta).map.Tier;
    items.push({ tokenId: m.tokenId, meta, tierCount: tier ? nextTierCount(tier) : null });
  }

  if (plan.kind === 'single') {
    const { tokenId, meta, tierCount } = items[0];
    const post = buildPost({ tokenId, meta, collector, holdings, pricePaid: pricePaidEach, supply, tierCount, txHash: lead.transactionHash, timestamp, test });
    await send(post, [renderPng(meta)]);
  } else {
    const post = buildBatchPost({
      items, collector, holdings, pricePaidEach, batchSize: plan.batchSize, supply,
      txHash: lead.transactionHash, timestamp, part: plan.part, parts: plan.parts, test,
    });
    await send(post, items.map((i) => renderPng(i.meta, BATCH_IMAGE_WIDTH)));
  }
  console.log(`posted ${plan.kind === 'batch' ? `batch (${plan.part}/${plan.parts}) ` : ''}#${plan.mints.map((m) => m.tokenId).join(', #')}`);
}

// Preview: one token id, or several comma-separated ids to preview a batch post.
async function testMode() {
  const ids = TEST_TOKEN.split(',').map((x) => Number(x.trim())).filter(Boolean);
  const metas = await Promise.all(ids.map((id) => getMetadata(id)));
  const collector = await ownerOf(ids[0]);
  const [holdings, supply] = await Promise.all([balanceOf(collector), totalSupply()]);
  let post, pngs;
  if (ids.length === 1) {
    post = buildPost({ tokenId: ids[0], meta: metas[0], collector, holdings, pricePaid: null, supply, tierCount: null, txHash: null, timestamp: null, test: true });
    pngs = [renderPng(metas[0])];
  } else {
    const items = ids.slice(0, BATCH_CHUNK).map((tokenId, i) => ({ tokenId, meta: metas[i], tierCount: null }));
    post = buildBatchPost({ items, collector, holdings, pricePaidEach: null, batchSize: ids.length, supply, txHash: null, timestamp: null, part: 1, parts: Math.ceil(ids.length / BATCH_CHUNK), test: true });
    pngs = items.map((i) => renderPng(i.meta, BATCH_IMAGE_WIDTH));
  }
  writePreview(post, pngs);
  if (SEND_TEST) {
    if (!WEBHOOK) throw new Error('DISCORD_WEBHOOK_URL secret is not set');
    await send(post, pngs);
    console.log(`sent test post for #${ids.join(', #')}`);
  }
}

// Posts a mint the bot missed exactly like a live one. If that token was part of a batch,
// the whole batch is posted.
async function repostMode() {
  if (!WEBHOOK) throw new Error('DISCORD_WEBHOOK_URL secret is not set');
  const tokenId = Number(REPOST_TOKEN);
  const head = Number(BigInt(await rpc('eth_blockNumber', [])));

  let mintLog = null;
  for (let end = head; end > head - MAX_LOOKBACK && !mintLog; end -= LOG_CHUNK) {
    const found = await rpc('eth_getLogs', [{ address: CONTRACT, topics: [TRANSFER_TOPIC, ZERO_TOPIC, null, '0x' + pad32(tokenId)], fromBlock: hex(Math.max(end - LOG_CHUNK + 1, 0)), toBlock: hex(end) }]);
    mintLog = found[0] || null;
  }
  if (!mintLog) throw new Error(`no mint found for #${tokenId} in the last ~7 days`);

  const receipt = await rpc('eth_getTransactionReceipt', [mintLog.transactionHash]);
  const txLogs = receipt.logs
    .filter((l) => l.address.toLowerCase() === CONTRACT && l.topics[0] === TRANSFER_TOPIC)
    .map((l) => ({ ...l, blockNumber: l.blockNumber || mintLog.blockNumber, transactionHash: l.transactionHash || mintLog.transactionHash }));
  const mints = txMints(mintLog.transactionHash, txLogs);

  const counts = await rebuildTierCounts(Math.min(...mints.map((m) => m.tokenId)) - 1);
  const nextTierCount = (tier) => (counts[tier] = (counts[tier] || 0) + 1);
  const supply = await totalSupply();
  const caches = { tx: new Map(), block: new Map() };
  for (const plan of planPosts(mints, txLogs)) {
    await sendPlan(plan, txLogs, nextTierCount, supply, caches);
    await sleep(1200);
  }
}

// maxZarapes caps how many zarapes one run posts (renders); the rest go out next run.
async function watchMode({ startBlock = START_BLOCK, maxZarapes, maxPosts } = {}) {
  if (!WEBHOOK) throw new Error('DISCORD_WEBHOOK_URL secret is not set');
  const budget = maxZarapes ?? maxPosts ?? MAX_POSTS_PER_RUN;

  const head = Number(BigInt(await rpc('eth_blockNumber', []))) - CONFIRMATIONS;
  let state = await loadState();

  if (!state) {
    const start = startBlock && startBlock <= head ? startBlock : head;
    state = { lastBlock: start - 1, tierCounts: null, posted: [] };
    console.log(`first run: starting at block ${start}`);
  }

  let from = Math.max(state.lastBlock + 1, head - MAX_LOOKBACK);
  if (from > head) return console.log('no new blocks');

  const logs = [];
  for (let start = from; start <= head; start += LOG_CHUNK) {
    const end = Math.min(start + LOG_CHUNK - 1, head);
    const chunk = await rpc('eth_getLogs', [{ address: CONTRACT, topics: [TRANSFER_TOPIC], fromBlock: hex(start), toBlock: hex(end) }]);
    logs.push(...chunk);
  }

  const mints = logs
    .filter((l) => l.topics[1] === ZERO_TOPIC)
    .map(toMint)
    .filter((m) => !state.posted.includes(m.tokenId))
    .sort((a, b) => a.block - b.block || a.tokenId - b.tokenId);

  if (!state.tierCounts) {
    // Count every zarape that existed before this window; the ones in it get counted as they post.
    const supplyNow = await totalSupply();
    state.tierCounts = await rebuildTierCounts(supplyNow, new Set(mints.map((m) => m.tokenId)));
    await saveState(state);
  }

  console.log(`blocks ${from}-${head}: ${mints.length} new mint(s)`);
  if (!mints.length) {
    state.lastBlock = head;
    return await saveState(state);
  }

  const caches = { tx: new Map(), block: new Map() };
  const supply = await totalSupply();
  let done = 0;

  for (const plan of planPosts(mints, logs)) {
    if (done > 0 && done + plan.mints.length > budget) break; // the rest go out next run

    const counts = { ...state.tierCounts };
    await sendPlan(plan, logs, (tier) => (counts[tier] = (counts[tier] || 0) + 1), supply, caches);

    state.tierCounts = counts;
    state.posted = [...state.posted, ...plan.mints.map((m) => m.tokenId)].slice(-500);
    state.lastBlock = Math.min(...plan.mints.map((m) => m.block)) - 1; // re-scan from here; `posted` prevents repeats
    await saveState(state);
    done += plan.mints.length;
    await sleep(1200);
  }

  if (done === mints.length) {
    state.lastBlock = head;
    await saveState(state);
  }
}

export { buildPost, buildBatchPost, planPosts, renderPng, decodeDataUri, colorFor, watchMode, testMode, repostMode, useStateStore };

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  (REPOST_TOKEN ? repostMode() : TEST_TOKEN ? testMode() : watchMode()).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
