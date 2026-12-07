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

const LOG_CHUNK = 10_000;          // blocks per eth_getLogs call
const FIRST_RUN_LOOKBACK = 0;      // first run starts at the current block: never backfills old mints
const MAX_LOOKBACK = 302_400;      // ~7 days; caps catch-up after a long outage
const CONFIRMATIONS = 2;
const MAX_POSTS_PER_RUN = 25;
const IMAGE_WIDTH = 800;           // 1200x2000 art -> 800x1333 PNG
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

function renderPng(meta) {
  const svg = decodeDataUri(meta.image);
  const resvg = new Resvg(svg, { fitTo: { mode: 'width', value: IMAGE_WIDTH } });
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
    payload: {
      username: 're:zarape',
      allowed_mentions: { parse: [] },
      embeds: [embed],
      attachments: [{ id: 0, filename: file }],
    },
  };
}

async function send({ file, payload }, png) {
  const form = new FormData();
  form.append('payload_json', JSON.stringify(payload));
  form.append('files[0]', new Blob([png], { type: 'image/png' }), file);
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

function writePreview({ file, payload }, png) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, file), png);
  fs.writeFileSync(path.join(OUT_DIR, file.replace('.png', '.json')), JSON.stringify(payload, null, 2));
  console.log(`preview written to ${OUT_DIR}/${file}`);
}

// ---------- state ----------

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return null; }
}
function saveState(state) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state));
}

async function rebuildTierCounts(upTo) {
  const counts = {};
  for (let id = 1; id <= upTo; id++) {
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

async function testMode() {
  const tokenId = Number(TEST_TOKEN);
  const meta = await getMetadata(tokenId);
  const collector = await ownerOf(tokenId);
  const [holdings, supply] = await Promise.all([balanceOf(collector), totalSupply()]);
  const post = buildPost({ tokenId, meta, collector, holdings, pricePaid: null, supply, tierCount: null, txHash: null, timestamp: null, test: true });
  const png = renderPng(meta);
  writePreview(post, png);
  if (SEND_TEST) {
    if (!WEBHOOK) throw new Error('DISCORD_WEBHOOK_URL secret is not set');
    await send(post, png);
    console.log(`sent test post for #${tokenId}`);
  }
}

async function watchMode() {
  if (!WEBHOOK) throw new Error('DISCORD_WEBHOOK_URL secret is not set');

  const head = Number(BigInt(await rpc('eth_blockNumber', []))) - CONFIRMATIONS;
  let state = loadState();

  if (!state) {
    const supply = await totalSupply();
    state = { lastBlock: head - FIRST_RUN_LOOKBACK, tierCounts: await rebuildTierCounts(supply), posted: [] };
    console.log(`first run: starting at block ${state.lastBlock}, ${supply} zarapes already woven`);
    saveState(state);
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
    .map((l) => ({ ...l, tokenId: Number(BigInt(l.topics[3])), block: Number(BigInt(l.blockNumber)) }))
    .filter((m) => !state.posted.includes(m.tokenId))
    .sort((a, b) => a.block - b.block || a.tokenId - b.tokenId);

  console.log(`blocks ${from}-${head}: ${mints.length} new mint(s)`);
  if (!mints.length) {
    state.lastBlock = head;
    return saveState(state);
  }

  const txCache = new Map();
  const blockCache = new Map();
  const supply = await totalSupply();
  let posted = 0;

  for (const m of mints) {
    if (posted >= MAX_POSTS_PER_RUN) break; // the rest go out next run

    // Mints land on a relay first and are forwarded to the buyer in the same tx.
    const forward = logs.find((l) => l.transactionHash === m.transactionHash && l.topics[1] !== ZERO_TOPIC && Number(BigInt(l.topics[3])) === m.tokenId);
    const collector = topicToAddress((forward || m).topics[2]);

    if (!txCache.has(m.transactionHash)) {
      const tx = await rpc('eth_getTransactionByHash', [m.transactionHash]);
      const count = mints.filter((x) => x.transactionHash === m.transactionHash).length;
      txCache.set(m.transactionHash, { value: BigInt(tx.value), count });
    }
    if (!blockCache.has(m.block)) {
      const b = await rpc('eth_getBlockByNumber', [hex(m.block), false]);
      blockCache.set(m.block, Number(BigInt(b.timestamp)));
    }
    const { value, count } = txCache.get(m.transactionHash);

    const meta = await getMetadata(m.tokenId);
    const tier = attrs(meta).map.Tier;
    const tierCount = tier ? (state.tierCounts[tier] || 0) + 1 : null;
    const holdings = await balanceOf(collector);

    const post = buildPost({
      tokenId: m.tokenId, meta, collector, holdings,
      pricePaid: value / BigInt(count), supply, tierCount,
      txHash: m.transactionHash, timestamp: blockCache.get(m.block), test: false,
    });
    await send(post, renderPng(meta));
    console.log(`posted #${m.tokenId}`);

    if (tier) state.tierCounts[tier] = tierCount;
    state.posted = [...state.posted, m.tokenId].slice(-500);
    state.lastBlock = m.block - 1; // re-scan this block next time; `posted` prevents repeats
    saveState(state);
    posted++;
    await sleep(1200);
  }

  if (posted === mints.length) {
    state.lastBlock = head;
    saveState(state);
  }
}

export { buildPost, renderPng, decodeDataUri, colorFor, watchMode, testMode };

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  (TEST_TOKEN ? testMode() : watchMode()).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
