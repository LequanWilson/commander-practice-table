import test from 'node:test';
import assert from 'node:assert/strict';
import { parseManaCost, manaValue, costColors, ManaPool, solvePayment, resolveCost, openChoices, hasX } from '../engine/mana.js';

test('mana value', () => {
  assert.equal(manaValue('{3}{W}{U}'), 5);
  assert.equal(manaValue('{X}{R}'), 1);
  assert.equal(manaValue('{2/W}{2/W}'), 4);
  assert.equal(manaValue('{W/U}{B/P}'), 2);
  assert.equal(manaValue('{C}{C}'), 2);
  assert.equal(manaValue(''), 0);
});

test('cost colors include hybrid halves', () => {
  assert.deepEqual(costColors('{W/U}{3}').sort(), ['U','W']);
  assert.deepEqual(costColors('{B/P}'), ['B']);
  assert.deepEqual(costColors('{3}{C}'), []);
});

test('pays simple colored + generic cost', () => {
  const p = new ManaPool().addMany('GGRW');
  const sol = solvePayment(p, '{2}{R}');
  assert.ok(sol);
  assert.equal(sol.spend.length, 3);
  assert.equal(sol.leftover.length, 1);
});

test('fails when colors are missing', () => {
  const p = new ManaPool().addMany('GGG');
  assert.equal(solvePayment(p, '{2}{R}'), null);
});

test('spends colorless on generic before colored', () => {
  const p = new ManaPool().addMany('CG');
  const sol = solvePayment(p, '{1}{G}');
  assert.ok(sol);
  // The G must pay the green pip; C must cover the generic.
  const spentColors = sol.spend.map(i => p.mana[i].color).sort();
  assert.deepEqual(spentColors, ['C','G']);
});

test('colorless pip cannot be paid by colored mana', () => {
  assert.equal(solvePayment(new ManaPool().addMany('GG'), '{C}'), null);
  assert.ok(solvePayment(new ManaPool().addMany('CG'), '{C}'));
});

test('open hybrid picks whichever color is available', () => {
  assert.ok(solvePayment(new ManaPool().addMany('U'), '{W/U}'));
  assert.ok(solvePayment(new ManaPool().addMany('W'), '{W/U}'));
  assert.equal(solvePayment(new ManaPool().addMany('G'), '{W/U}'), null);
});

test('hybrid 2-or-color resolves both ways', () => {
  // {2/W}: pay W...
  let r = resolveCost('{2/W}', { hybridChoices: { 0: 'W' } });
  assert.equal(r.generic, 0);
  assert.equal(r.pips.length, 1);
  // ...or pay 2 generic.
  r = resolveCost('{2/W}', { hybridChoices: { 0: 'generic' } });
  assert.equal(r.generic, 2);
  assert.equal(r.pips.length, 0);
});

test('phyrexian can be paid with life', () => {
  const r = resolveCost('{B/P}', { lifeForPhyrexian: new Set([0]) });
  assert.equal(r.life, 2);
  assert.equal(r.pips.length, 0);
});

test('X is resolved into generic', () => {
  assert.ok(hasX('{X}{R}'));
  assert.equal(resolveCost('{X}{R}', { x: 3 }).generic, 3);
  assert.ok(solvePayment(new ManaPool().addMany('RRRR'), '{X}{R}', { x: 3 }));
  assert.equal(solvePayment(new ManaPool().addMany('RRR'), '{X}{R}', { x: 3 }), null);
});

test('snow mana', () => {
  const p = new ManaPool();
  p.add('G', { snow: true }).add('G');
  assert.ok(solvePayment(p, '{S}'));
  assert.equal(solvePayment(new ManaPool().addMany('GG'), '{S}'), null);
});

test('restricted mana is rejected when the restriction fails', () => {
  const p = new ManaPool();
  p.add('G', { restriction: (ctx) => ctx.isCreature });
  assert.equal(solvePayment(p, '{G}', { ctx: { isCreature: false } }), null);
  assert.ok(solvePayment(p, '{G}', { ctx: { isCreature: true } }));
});

test('hard case: tight multicolor cost solved by backtracking', () => {
  // Pool has exactly the mana needed but only if hybrids pick correctly.
  const p = new ManaPool().addMany('WUB');
  assert.ok(solvePayment(p, '{W/U}{U/B}{B/W}'));
  const p2 = new ManaPool().addMany('WWW');
  assert.equal(solvePayment(p2, '{W/U}{U/B}{B/W}'), null);
});

test('openChoices reports pips needing a decision', () => {
  assert.equal(openChoices('{W/U}').length, 1);
  assert.equal(openChoices('{2/W}').length, 1);
  assert.equal(openChoices('{B/P}').length, 1);
  assert.equal(openChoices('{3}{G}').length, 0);
});
