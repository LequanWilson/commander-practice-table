import test from 'node:test';
import assert from 'node:assert/strict';
import { getCardPool } from '../engine/cardpool.js';
import { parseDecklist, buildDeck, canBeCommander } from '../engine/deck.js';

const pool = await getCardPool();

test('moxfield export with CMDR tag and set codes', () => {
  const r = parseDecklist(`1 Atraxa, Praetors' Voice (CMM) 234 *CMDR*
1 Sol Ring (LTC) 284
1 Arcane Signet (ELD) 331 *F*
2 Forest (UNF) 235`, pool);
  assert.equal(r.errors.length, 0, JSON.stringify(r.errors));
  assert.deepEqual(r.commanders.map(e => e.name), ["Atraxa, Praetors' Voice"]);
  assert.equal(r.counts.main, 4);
  assert.equal(r.main.find(e => e.name === 'Sol Ring').set, 'ltc');
});

test('moxfield section-header style', () => {
  const r = parseDecklist(`Commander
1 Krenko, Mob Boss

Deck
1 Goblin Bushwhacker
30 Mountain

Sideboard
1 Lightning Bolt`, pool);
  assert.equal(r.errors.length, 0, JSON.stringify(r.errors));
  assert.deepEqual(r.commanders.map(e => e.name), ['Krenko, Mob Boss']);
  assert.equal(r.counts.main, 31);
  assert.equal(r.counts.sideboard, 1);
});

test('archidekt style with categories and x-quantities', () => {
  const r = parseDecklist(`1x Sol Ring (ltc) 284 [Ramp]
3x Mountain (unf) 244 [Lands]
1x Krenko, Mob Boss (jmp) 352 [Commander{top}]`, pool);
  assert.equal(r.errors.length, 0, JSON.stringify(r.errors));
  assert.deepEqual(r.commanders.map(e => e.name), ['Krenko, Mob Boss']);
  assert.equal(r.counts.main, 4);
});

test('plain list, no quantities, accents and apostrophes', () => {
  const r = parseDecklist(`Sol Ring
Lim-Dul the Necromancer
Atraxa, Praetors’ Voice`, pool);
  assert.equal(r.errors.length, 0, JSON.stringify(r.errors));
  assert.equal(r.counts.deck, 3);
});

test('maybeboard is skipped, unknown cards are reported', () => {
  const r = parseDecklist(`1 Sol Ring
1 Definitely Not A Card

Maybeboard
1 Black Lotus`, pool);
  assert.equal(r.counts.main, 1);
  assert.equal(r.errors.length, 1);
  assert.equal(r.errors[0].name, 'Definitely Not A Card');
});

test('split and modal cards resolve from either face', () => {
  const r = parseDecklist(`1 Wear
1 Reflection of Kiki-Jiki`, pool);
  assert.equal(r.errors.length, 0, JSON.stringify(r.errors));
  assert.equal(r.main[0].name, 'Wear // Tear');
});

test('commander legality checks', () => {
  assert.equal(canBeCommander(pool.get("Atraxa, Praetors' Voice")), true);
  assert.equal(canBeCommander(pool.get('Sol Ring')), false);
  assert.equal(canBeCommander(pool.get('Rograkh, Son of Rohgahh')), true);
});

test('buildDeck flags size, singleton and color identity', () => {
  const parsed = parseDecklist(`Commander
1 Krenko, Mob Boss

Deck
2 Sol Ring
1 Counterspell
10 Mountain`, pool);
  const deck = buildDeck(parsed, pool);
  assert.equal(deck.library.length, 13);
  assert.ok(deck.issues.some(i => /exactly 100/.test(i)));
  assert.ok(deck.issues.some(i => /singleton/.test(i)));
  assert.ok(deck.issues.some(i => /color identity/.test(i)), JSON.stringify(deck.issues));
  // Basics are exempt from singleton.
  assert.ok(!deck.issues.some(i => /Mountain breaks/.test(i)));
});
