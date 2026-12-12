import test from 'node:test';
import assert from 'node:assert/strict';
import { getCardPool } from '../engine/cardpool.js';
import { extractKeywordNames, extractKeywords } from '../engine/keywords.js';

const pool = await getCardPool();
const kws = (name) => extractKeywordNames(pool.get(name).oracle_text ?? pool.get(name).faces?.[0]?.oracle_text);

test('simple keyword lines', () => {
  assert.deepEqual(kws('Serra Angel').sort(), ['flying','vigilance']);
  assert.deepEqual(kws('Birds of Paradise'), ['flying']);
});

test('does NOT give the granter the keyword it grants', () => {
  // Levitation: "Creatures you control have flying." -- Levitation itself doesn't.
  assert.deepEqual(kws('Levitation'), []);
  // Akroma's Memorial grants a pile of keywords to others.
  assert.deepEqual(kws("Akroma's Memorial"), []);
});

test('keyword with argument', () => {
  const k = extractKeywords('Ward {2}');
  assert.deepEqual(k, [{ keyword: 'ward', arg: '{2}' }]);
  assert.deepEqual(extractKeywords('Annihilator 2'), [{ keyword: 'annihilator', arg: '2' }]);
});

test('protection and landwalk', () => {
  assert.deepEqual(extractKeywords('Protection from red'), [{ keyword: 'protection', arg: 'red' }]);
  assert.deepEqual(extractKeywords('Islandwalk'), [{ keyword: 'landwalk', arg: 'island' }]);
});

test('reminder text is ignored', () => {
  assert.deepEqual(extractKeywordNames('Deathtouch (Any amount of damage this deals to a creature is enough to destroy it.)'), ['deathtouch']);
});

test('real cards with mixed keyword and non-keyword lines', () => {
  const a = kws('Archangel Avacyn // Avacyn, the Purifier');
  assert.ok(a.includes('flash'));
  assert.ok(a.includes('flying'));
  assert.ok(a.includes('vigilance'));
  const sliver = kws('Sliver Hivelord');
  assert.deepEqual(sliver, []); // its text only grants indestructible
});

test('abilities with periods are not keywords', () => {
  assert.deepEqual(extractKeywordNames('When this creature dies, draw a card.'), []);
  assert.deepEqual(extractKeywordNames('{T}: Add {G}.'), []);
});

test('keyword extraction over the whole card pool is sane', () => {
  let flyers = 0;
  const falsePositives = [];
  for (const c of pool.cards) {
    const text = c.oracle_text ?? '';
    const k = extractKeywordNames(text);
    if (k.includes('flying')) flyers++;
    // A card that only ever mentions flying as a grant to others must not have it.
    const grants = /creatures you control (?:have|gain) flying/i.test(text);
    const ownsIt = text.split('\n').some((l) => /^flying\b/i.test(l.trim()));
    if (grants && !ownsIt && k.includes('flying')) falsePositives.push(c.name);
  }
  assert.ok(flyers > 2000, `expected many flyers, got ${flyers}`);
  assert.deepEqual(falsePositives, [], 'granters must not acquire the keyword themselves');
});
