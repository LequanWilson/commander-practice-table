#!/usr/bin/env node
/**
 * Downloads Scryfall's `oracle_cards` bulk data and distills it into
 * data/cards.min.jsonl -- one JSON object per line, holding only the fields the
 * rules engine and renderer actually need.
 *
 * Scryfall asks for a descriptive User-Agent and <=10 req/s; we make 2 requests
 * total, so we're well inside that.
 *
 *   node scripts/fetch-cards.mjs            # skip if cache is fresh (<7 days)
 *   node scripts/fetch-cards.mjs --force    # always re-download
 */

import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createGunzip } from 'node:zlib';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = path.join(ROOT, 'data');
const OUT = path.join(DATA_DIR, 'cards.min.jsonl');
const META = path.join(DATA_DIR, 'cards.meta.json');
const UA = 'CardGameMagic/0.1 (local commander practice app)';
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** Face-level fields. MDFCs/split cards carry these per face instead of top-level. */
function slimFace(f) {
  return compact({
    name: f.name,
    mana_cost: f.mana_cost,
    type_line: f.type_line,
    oracle_text: f.oracle_text,
    power: f.power,
    toughness: f.toughness,
    loyalty: f.loyalty,
    defense: f.defense,
    colors: f.colors,
    produced_mana: f.produced_mana,
    image: f.image_uris?.normal,
    image_small: f.image_uris?.small,
  });
}

function compact(o) {
  for (const k of Object.keys(o)) {
    const v = o[k];
    if (v === undefined || v === null || (Array.isArray(v) && v.length === 0)) delete o[k];
  }
  return o;
}

function slimCard(c) {
  const out = compact({
    id: c.id,
    oracle_id: c.oracle_id,
    name: c.name,
    mana_cost: c.mana_cost,
    cmc: c.cmc,
    type_line: c.type_line,
    oracle_text: c.oracle_text,
    power: c.power,
    toughness: c.toughness,
    loyalty: c.loyalty,
    defense: c.defense,
    colors: c.colors,
    color_identity: c.color_identity,
    keywords: c.keywords,
    produced_mana: c.produced_mana,
    layout: c.layout,
    set: c.set,
    collector_number: c.collector_number,
    rarity: c.rarity,
    image: c.image_uris?.normal,
    image_small: c.image_uris?.small,
    commander_legal: c.legalities?.commander === 'legal' ? 1 : 0,
    // Flagged so the engine knows a card has two halves to track.
    faces: Array.isArray(c.card_faces) ? c.card_faces.map(slimFace) : undefined,
  });
  return out;
}

// Layouts that aren't real playable cards.
const SKIP_LAYOUTS = new Set(['art_series', 'double_faced_token', 'emblem', 'planar_deprecated']);

function isPlayable(c) {
  if (SKIP_LAYOUTS.has(c.layout)) return false;
  if (c.type_line?.startsWith('Card //')) return false;
  if (c.set_type === 'memorabilia' && c.layout !== 'normal') return false;
  return true;
}

async function fetchJson(url) {
  const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' } });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.json();
}

async function isFresh() {
  try {
    const meta = JSON.parse(await fs.readFile(META, 'utf8'));
    await fs.access(OUT);
    return Date.now() - new Date(meta.fetched_at).getTime() < MAX_AGE_MS;
  } catch {
    return false;
  }
}

async function main() {
  const force = process.argv.includes('--force');
  await fs.mkdir(DATA_DIR, { recursive: true });

  if (!force && (await isFresh())) {
    const meta = JSON.parse(await fs.readFile(META, 'utf8'));
    console.log(`Card cache is fresh (${meta.cards} cards, fetched ${meta.fetched_at}). Use --force to refresh.`);
    return;
  }

  console.log('Looking up Scryfall bulk data...');
  const bulk = await fetchJson('https://api.scryfall.com/bulk-data');
  const entry = bulk.data.find((d) => d.type === 'oracle_cards');
  if (!entry) throw new Error('Scryfall bulk-data has no oracle_cards entry');

  const url = entry.jsonl_download_uri || entry.download_uri;
  const mb = (entry.compressed_size / 1e6).toFixed(0);
  console.log(`Downloading oracle_cards (~${mb} MB compressed, updated ${entry.updated_at})...`);

  const res = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);

  const tmp = `${OUT}.tmp`;
  const sink = createWriteStream(tmp);
  const isJsonl = Boolean(entry.jsonl_download_uri);

  let kept = 0;
  let seen = 0;
  let pending = '';
  const write = (chunk) =>
    sink.write(chunk) ? Promise.resolve() : new Promise((r) => sink.once('drain', r));

  const handle = async (card) => {
    seen++;
    if (!isPlayable(card)) return;
    kept++;
    await write(JSON.stringify(slimCard(card)) + '\n');
    if (kept % 5000 === 0) process.stdout.write(`\r  ${kept} cards distilled...`);
  };

  if (isJsonl) {
    // Scryfall serves a literal .gz *file* (content-type application/gzip, no
    // Content-Encoding), so fetch won't inflate it for us.
    let source = Readable.fromWeb(res.body);
    if (url.endsWith('.gz')) source = source.pipe(createGunzip());

    const decoder = new TextDecoder();
    for await (const chunk of source) {
      pending += decoder.decode(chunk, { stream: true });
      let nl;
      while ((nl = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, nl).trim();
        pending = pending.slice(nl + 1);
        if (line) await handle(JSON.parse(line));
      }
    }
    if (pending.trim()) await handle(JSON.parse(pending.trim()));
  } else {
    // Fallback: the legacy endpoint serves one giant JSON array.
    const all = await res.json();
    for (const card of all) await handle(card);
  }

  await new Promise((r) => sink.end(r));
  await fs.rename(tmp, OUT);

  const meta = {
    fetched_at: new Date().toISOString(),
    scryfall_updated_at: entry.updated_at,
    source: url,
    cards: kept,
    scanned: seen,
  };
  await fs.writeFile(META, JSON.stringify(meta, null, 2));

  const { size } = await fs.stat(OUT);
  console.log(`\nWrote ${kept} cards (${(size / 1e6).toFixed(1)} MB) to data/cards.min.jsonl`);
}

main().catch((err) => {
  console.error('\nCard fetch failed:', err.message);
  process.exit(1);
});
