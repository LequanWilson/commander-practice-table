/**
 * The card pool: an in-memory index of every playable Magic card, loaded from
 * data/cards.min.jsonl (produced by scripts/fetch-cards.mjs).
 *
 * Lookup is forgiving on purpose -- decklists in the wild spell cards with
 * missing accents, ASCII apostrophes, only the front face of a modal card, or
 * the full "Front // Back" name. All of those resolve to the same entry.
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const JSONL = path.join(ROOT, 'data', 'cards.min.jsonl');

/** Strip diacritics, unify punctuation, collapse whitespace, lowercase. */
export function normalizeName(name) {
  return String(name)
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[‘’ʼ`]/g, "'")
    .replace(/[–—−]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** Layouts where the two halves live on one physical card. */
const MULTIFACE = new Set([
  'transform',
  'modal_dfc',
  'split',
  'flip',
  'adventure',
  'meld',
  'prototype',
  'reversible_card',
]);

export class CardPool {
  constructor() {
    /** @type {Map<string, object>} normalized name (and aliases) -> card */
    this.byName = new Map();
    /** @type {Map<string, object>} scryfall oracle id -> card */
    this.byOracleId = new Map();
    this.cards = [];
    this.loaded = false;
  }

  #index(card) {
    const keys = [card.name];
    if (MULTIFACE.has(card.layout) && card.faces?.length) {
      // "Front // Back" is the canonical name; also accept each face alone.
      for (const f of card.faces) if (f.name) keys.push(f.name);
      const [front] = card.faces;
      if (front?.name) keys.push(front.name);
    }
    for (const k of keys) {
      const key = normalizeName(k);
      // First writer wins so the canonical full name never loses to a face.
      if (!this.byName.has(key)) this.byName.set(key, card);
    }
    this.byOracleId.set(card.oracle_id, card);
  }

  /** Streams the JSONL so we never hold the raw 27 MB text in memory. */
  async load(file = JSONL) {
    if (!fs.existsSync(file)) {
      throw new Error(
        `Card data not found at ${file}\nRun:  npm run cards`
      );
    }
    const rl = readline.createInterface({
      input: fs.createReadStream(file, { encoding: 'utf8' }),
      crlfDelay: Infinity,
    });
    for await (const line of rl) {
      if (!line) continue;
      const card = JSON.parse(line);
      this.cards.push(card);
      this.#index(card);
    }
    this.loaded = true;
    return this;
  }

  /** @returns {object|null} */
  get(name) {
    if (!name) return null;
    const key = normalizeName(name);
    const hit = this.byName.get(key);
    if (hit) return hit;
    // Decklists sometimes carry only one half of a split/adventure card.
    const half = key.split(' // ')[0];
    return this.byName.get(half) ?? null;
  }

  has(name) {
    return this.get(name) !== null;
  }

  /** Cheap prefix/substring search for the UI's card picker. */
  search(query, limit = 20) {
    const q = normalizeName(query);
    if (!q) return [];
    const starts = [];
    const contains = [];
    for (const card of this.cards) {
      const n = normalizeName(card.name);
      if (n.startsWith(q)) starts.push(card);
      else if (n.includes(q)) contains.push(card);
      if (starts.length >= limit) break;
    }
    return [...starts, ...contains].slice(0, limit);
  }

  get size() {
    return this.cards.length;
  }
}

let shared = null;

/** Process-wide singleton; the server loads this once at boot. */
export async function getCardPool() {
  if (!shared) {
    shared = new CardPool();
    await shared.load();
  }
  return shared;
}
