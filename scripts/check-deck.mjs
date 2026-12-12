#!/usr/bin/env node
/**
 * Reports how much of a decklist the rules engine can run unaided.
 *
 *   node scripts/check-deck.mjs my-deck.txt
 *   node scripts/check-deck.mjs my-deck.txt --verbose
 *
 * "Automatic" means every line of the card's text is scripted. "Needs a click"
 * means the card is still fully playable, but one or more of its lines will
 * prompt you to apply the effect by hand.
 */

import fs from 'node:fs/promises';
import { getCardPool } from '../engine/cardpool.js';
import { parseDecklist, buildDeck } from '../engine/deck.js';
import { GameObject } from '../engine/object.js';
import { buildScript, hasHandwrittenScript } from '../engine/cards/registry.js';
import { seedSubtypes } from '../engine/cards/effects.js';
import '../engine/cards/index.js';

const file = process.argv[2];
const verbose = process.argv.includes('--verbose');

if (!file) {
  console.error('usage: node scripts/check-deck.mjs <decklist.txt> [--verbose]');
  process.exit(1);
}

const pool = await getCardPool();
seedSubtypes(pool);

const text = await fs.readFile(file, 'utf8');
const parsed = parseDecklist(text, pool);
const deck = buildDeck(parsed, pool);

console.log(`Deck: ${parsed.name ?? file}`);
console.log(`Commander(s): ${deck.commanders.join(', ') || '(none)'}`);
console.log(`Cards: ${deck.library.length + deck.commanders.length}`);
if (deck.colorIdentity.length) console.log(`Color identity: ${deck.colorIdentity.join('')}`);

if (parsed.errors.length) {
  console.log(`\nCould not read ${parsed.errors.length} line(s):`);
  for (const e of parsed.errors) console.log(`  line ${e.line}: ${e.text}  (${e.reason})`);
}
for (const w of parsed.warnings) console.log(`\nNote: ${w}`);
if (deck.issues.length) {
  console.log('\nFormat notes:');
  for (const i of deck.issues) console.log(`  - ${i}`);
}

// Build a script for one copy of each distinct card.
const distinct = [...new Set([...deck.commanders, ...deck.library])];
const auto = [];
const manual = [];

for (const name of distinct) {
  const card = pool.get(name);
  if (!card) continue;
  const obj = new GameObject({ card, owner: 'p1' });
  obj.script = buildScript(obj, null);
  const unscripted = obj.script.unscripted ?? [];
  const entry = {
    name: card.name,
    handwritten: hasHandwrittenScript(card.name),
    lines: unscripted,
    copies: [...deck.library, ...deck.commanders].filter((n) => n === name).length,
  };
  if (unscripted.length === 0) auto.push(entry);
  else manual.push(entry);
}

const totalCopies = (list) => list.reduce((n, e) => n + e.copies, 0);
const autoCopies = totalCopies(auto);
const manualCopies = totalCopies(manual);
const all = autoCopies + manualCopies;

console.log('\n--- Engine coverage ---');
console.log(`Fully automatic:  ${autoCopies}/${all} cards (${pct(autoCopies, all)})`);
console.log(`Needs a click:    ${manualCopies}/${all} cards (${pct(manualCopies, all)})`);
console.log(`Hand-written:     ${auto.filter((e) => e.handwritten).length + manual.filter((e) => e.handwritten).length} distinct cards`);

if (manual.length) {
  console.log(`\nCards that will prompt you (${manual.length} distinct):`);
  const sorted = [...manual].sort((a, b) => b.copies - a.copies || a.name.localeCompare(b.name));
  for (const e of sorted) {
    console.log(`  ${e.copies}x ${e.name}`);
    if (verbose) for (const line of e.lines) console.log(`       - ${line}`);
  }
  if (!verbose) console.log('\n  (run with --verbose to see which text lines need help)');
}

function pct(a, b) {
  return b === 0 ? '0%' : `${((100 * a) / b).toFixed(0)}%`;
}
