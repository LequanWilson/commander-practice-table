/**
 * Rules-engine tests. Each one drives a real game through the harness and
 * asserts on observable state, so these double as regression cover for the
 * turn structure, layers, combat and commander rules.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { makeGame, simpleDeck, DEFAULT_RESPONDERS } from './harness.mjs';
import { Zone, Step, Phase, Req } from '../engine/types.js';
import { seedSubtypes } from '../engine/cards/effects.js';
import { getCardPool } from '../engine/cardpool.js';
import { legalActions } from '../engine/casting.js';

const pool = await getCardPool();
seedSubtypes(pool);

/**
 * Drives a game, answering requests, until `stopWhen(game, req)` is true or the
 * step budget runs out. Returns the game paused at that request.
 */
function driveUntil(game, stopWhen, { responders = {}, maxSteps = 3000 } = {}) {
  const all = { ...DEFAULT_RESPONDERS, ...responders };
  if (!game.request) game.start();
  let steps = 0;
  while (game.request && steps++ < maxSteps) {
    if (stopWhen(game, game.request)) return game;
    const req = game.request;
    const responder = all[req.kind];
    assert.ok(responder, `no responder for ${req.kind}`);
    const result = game.submit(req.player, responder(req, game));
    assert.ok(result.ok, `submit failed (${req.kind}): ${result.error}`);
  }
  if (!game.request) return game;
  throw new Error(`stop condition never reached within ${maxSteps} steps`);
}

/** A responder that plays every land it can, then passes. */
const playLands = {
  [Req.PRIORITY]: (req) => req.actions.find((a) => a.type === 'playLand') ?? { type: 'pass' },
};

/**
 * Pauses at the active player's precombat main phase. Turn order is decided
 * inside start(), so callers can't know who goes first beforehand -- this
 * returns the id of whoever it stopped on.
 */
const atAnyMainPhase = (game, req) =>
  req.kind === Req.PRIORITY &&
  req.player === game.activePlayerId &&
  game.phase === Phase.PRECOMBAT_MAIN &&
  game.step === Step.MAIN;

/** Starts a game and drives it to the first player's main phase. */
function startAtMainPhase(game, opts = {}) {
  driveUntil(game, atAnyMainPhase, { maxSteps: 200, ...opts });
  return game.request.player;
}

function findInHand(game, playerId, name) {
  return game.player(playerId).hand.find((o) => o.chars.name === name);
}
function onBattlefield(game, name, controllerId = null) {
  return game.battlefield.find(
    (o) => o.chars.name === name && (controllerId === null || o.controller === controllerId)
  );
}

/** Puts named cards straight into a player's hand, for deterministic setups. */
function stackHand(game, playerId, names) {
  const player = game.player(playerId);
  for (const name of names) {
    const card = player.library.find((o) => o.chars.name === name);
    assert.ok(card, `${name} is not in ${playerId}'s library`);
    player.library = player.library.filter((o) => o !== card);
    card.zone = Zone.HAND;
    player.hand.push(card);
  }
  game.touch();
}

/** Puts named cards onto the battlefield untapped and not summoning sick. */
function putOnBattlefield(game, playerId, names, { tapped = false, sick = false } = {}) {
  const player = game.player(playerId);
  const made = [];
  for (const name of names) {
    const card =
      player.library.find((o) => o.chars.name === name) ?? player.hand.find((o) => o.chars.name === name);
    assert.ok(card, `${name} not found in ${playerId}'s deck`);
    player.library = player.library.filter((o) => o !== card);
    player.hand = player.hand.filter((o) => o !== card);
    card.zone = Zone.BATTLEFIELD;
    card.tapped = tapped;
    card.turnEntered = sick ? game.turnNumber : -5;
    card.enteredThisTurn = sick;
    card.timestamp = game.nextTimestamp();
    game.battlefield.push(card);
    made.push(card);
  }
  game.touch();
  return made;
}

// ------------------------------------------------------------- basic flow ---

test('a game starts, deals opening hands, and reaches turn 1', async () => {
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', basic: 'Mountain', size: 30 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', basic: 'Forest', size: 30 }) },
  ]);
  startAtMainPhase(game);
  assert.equal(game.turnNumber, 1);
  for (const p of game.players) assert.equal(p.hand.length, 7, `${p.name} should have 7 cards`);
  assert.equal(game.players[0].life, 40, 'Commander starts at 40 life');
});

test('mulligan draws a fresh seven and bottoms one card', async () => {
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', basic: 'Mountain', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', basic: 'Forest', size: 40 }) },
  ]);
  let mulliganed = false;
  driveUntil(game, (g) => g.turnNumber === 1 && g.phase === Phase.PRECOMBAT_MAIN, {
    responders: {
      [Req.MULLIGAN]: (req) => {
        if (req.player === 'p1' && !mulliganed) {
          mulliganed = true;
          return { keep: false };
        }
        return { keep: true };
      },
    },
    maxSteps: 200,
  });
  assert.equal(game.player('p1').mulligans, 1);
  assert.equal(game.player('p1').hand.length, 6, 'one card goes to the bottom after one mulligan');
  assert.equal(game.player('p2').hand.length, 7);
});

test('playing a land is limited to one per turn', async () => {
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', basic: 'Mountain', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', basic: 'Forest', size: 40 }) },
  ]);
  const me = startAtMainPhase(game);
  const lands = game.request.actions.filter((a) => a.type === 'playLand');
  assert.ok(lands.length > 0, 'should be able to play a land');
  game.submit(me, lands[0]);
  assert.equal(game.player(me).landsPlayedThisTurn, 1);
  // The land limit is now reached, so no further land action is legal. (The
  // engine may well have auto-passed priority already, since a Mountains-only
  // deck leaves nothing else to do -- so check the action list directly.)
  assert.equal(
    legalActions(game, me).filter((a) => a.type === 'playLand').length,
    0,
    'a second land is not offered in the same turn'
  );
  assert.ok(game.battlefield.some((o) => o.controller === me && o.isLand));
});

// ------------------------------------------------------- casting and stack ---

test('casting a creature uses the stack and resolves onto the battlefield', async () => {
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', cards: ['Grizzly Bears'], basic: 'Forest', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', basic: 'Forest', size: 40 }) },
  ]);
  const me = startAtMainPhase(game);
  stackHand(game, me, ['Grizzly Bears']);
  putOnBattlefield(game, me, ['Forest', 'Forest']);

  // Re-ask for priority so the action list includes the new options.
  game.submit(game.request.player, { type: 'pass' });
  driveUntil(game, (g, req) => req.kind === Req.PRIORITY && req.actions.some((a) => a.label === 'Cast Grizzly Bears'), {
    maxSteps: 200,
  });
  const cast = game.request.actions.find((a) => a.label === 'Cast Grizzly Bears');
  assert.ok(cast, 'Grizzly Bears should be castable with two Forests');

  game.submit(game.request.player, cast);
  // Auto-tap pays, then the spell sits on the stack until priority passes.
  driveUntil(game, (g) => g.battlefield.some((o) => o.chars.name === 'Grizzly Bears'), { maxSteps: 200 });
  const bears = onBattlefield(game, 'Grizzly Bears');
  assert.ok(bears, 'Grizzly Bears resolved onto the battlefield');
  assert.equal(bears.power, 2);
  assert.equal(bears.toughness, 2);
  assert.ok(bears.summoningSick, 'a freshly cast creature has summoning sickness');
});

test('a commander is cast from the command zone and taxes 2 more each time', async () => {
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', basic: 'Mountain', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', basic: 'Forest', size: 40 }) },
  ]);
  const me = startAtMainPhase(game);
  const player = game.player(me);
  const commanderId = player.commanderIds[0];
  assert.equal(player.commanderTax(commanderId), 0);

  putOnBattlefield(game, me, Array(4).fill('Mountain'));
  game.submit(game.request.player, { type: 'pass' });
  driveUntil(game, (g, req) => req.kind === Req.PRIORITY && req.actions.some((a) => a.label.includes('Krenko')), {
    maxSteps: 300,
  });
  const cast = game.request.actions.find((a) => a.label.includes('Krenko'));
  assert.ok(cast, 'commander should be castable from the command zone');
  game.submit(game.request.player, cast);
  driveUntil(game, (g) => g.battlefield.some((o) => o.chars.name === 'Krenko, Mob Boss'), { maxSteps: 200 });

  assert.equal(player.commanderTax(commanderId), 2, 'tax rises by {2} per cast from the command zone');
  const krenko = onBattlefield(game, 'Krenko, Mob Boss');
  assert.ok(krenko.isCommander);
});

// --------------------------------------------------------------- layers ---

test('an anthem pumps other creatures but is recomputed when it leaves', async () => {
  const game = await makeGame([
    {
      deck: simpleDeck({
        commander: 'Krenko, Mob Boss',
        cards: ['Glorious Anthem', 'Grizzly Bears'],
        basic: 'Plains',
        size: 40,
      }),
    },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', basic: 'Forest', size: 40 }) },
  ]);
  const me = startAtMainPhase(game);

  const [bears] = putOnBattlefield(game, me, ['Grizzly Bears']);
  assert.equal(bears.power, 2, 'base power');

  const [anthem] = putOnBattlefield(game, me, ['Glorious Anthem']);
  assert.equal(bears.power, 3, 'Glorious Anthem gives +1/+1');
  assert.equal(bears.toughness, 3);

  // Remove the anthem: the derived characteristics must snap back.
  game.battlefield = game.battlefield.filter((o) => o !== anthem);
  anthem.zone = Zone.GRAVEYARD;
  game.touch();
  assert.equal(bears.power, 2, 'power returns to base once the anthem is gone');
});

test('+1/+1 counters stack with an anthem', async () => {
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', cards: ['Glorious Anthem', 'Grizzly Bears'], basic: 'Plains', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', basic: 'Forest', size: 40 }) },
  ]);
  const me = startAtMainPhase(game);
  const [bears] = putOnBattlefield(game, me, ['Grizzly Bears']);
  putOnBattlefield(game, me, ['Glorious Anthem']);
  bears.addCounters('+1/+1', 2);
  game.touch();
  assert.equal(bears.power, 5, '2 base + 1 anthem + 2 counters');
  assert.equal(bears.toughness, 5);
});

test('keyword granting flows through the layer system', async () => {
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', cards: ['Levitation', 'Grizzly Bears'], basic: 'Island', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', basic: 'Forest', size: 40 }) },
  ]);
  const me = startAtMainPhase(game);
  const [bears] = putOnBattlefield(game, me, ['Grizzly Bears']);
  assert.equal(bears.hasKeyword('flying'), false);
  putOnBattlefield(game, me, ['Levitation']);
  assert.equal(bears.hasKeyword('flying'), true, 'Levitation grants flying to your creatures');
});

// ------------------------------------------------- state-based actions ---

test('a creature with lethal damage is destroyed by a state-based action', async () => {
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', cards: ['Grizzly Bears'], basic: 'Forest', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', basic: 'Forest', size: 40 }) },
  ]);
  const me = startAtMainPhase(game);
  const [bears] = putOnBattlefield(game, me, ['Grizzly Bears']);
  bears.damage = 2;
  game.touch();
  // The next priority pass runs the state-based action check.
  game.submit(game.request.player, { type: 'pass' });
  driveUntil(game, (g) => !g.battlefield.includes(bears), { maxSteps: 300 });
  assert.equal(bears.zone, Zone.GRAVEYARD, 'lethal damage puts it in the graveyard');
});

test('a creature with toughness 0 is put into the graveyard', async () => {
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', cards: ['Grizzly Bears'], basic: 'Forest', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', basic: 'Forest', size: 40 }) },
  ]);
  const me = startAtMainPhase(game);
  const [bears] = putOnBattlefield(game, me, ['Grizzly Bears']);
  bears.addCounters('-1/-1', 2);
  game.touch();
  assert.equal(bears.toughness, 0);
  game.submit(game.request.player, { type: 'pass' });
  driveUntil(game, (g) => !g.battlefield.includes(bears), { maxSteps: 300 });
  assert.equal(bears.zone, Zone.GRAVEYARD);
});

test('the legend rule makes you keep only one', async () => {
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', cards: ['Llanowar Elves'], basic: 'Forest', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', basic: 'Forest', size: 40 }) },
  ]);
  const me = startAtMainPhase(game);

  // Two copies of the same legend under one controller.
  const player = game.player(me);
  const commander = player.command[0];
  player.command = [];
  commander.zone = Zone.BATTLEFIELD;
  commander.turnEntered = -5;
  game.battlefield.push(commander);
  const clone = structuredCloneLegend(game, commander, me);
  game.touch();

  assert.equal(game.battlefield.filter((o) => o.chars.name === 'Krenko, Mob Boss').length, 2);
  game.submit(game.request.player, { type: 'pass' });
  driveUntil(
    game,
    (g) => g.battlefield.filter((o) => o.chars.name === 'Krenko, Mob Boss').length === 1,
    { maxSteps: 300 }
  );
  assert.equal(
    game.battlefield.filter((o) => o.chars.name === 'Krenko, Mob Boss').length,
    1,
    'the legend rule leaves exactly one'
  );
  void clone;
});

function structuredCloneLegend(game, original, ownerId) {
  const { GameObject } = original.constructor === Object ? {} : { GameObject: original.constructor };
  const copy = new GameObject({ card: original.card, owner: ownerId, zone: Zone.BATTLEFIELD });
  copy.script = original.script;
  copy.turnEntered = -5;
  copy.timestamp = game.nextTimestamp();
  game.objects.set(copy.id, copy);
  game.battlefield.push(copy);
  return copy;
}

test('a player at 0 life loses the game', async () => {
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', basic: 'Mountain', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', basic: 'Forest', size: 40 }) },
  ]);
  driveUntil(game, (g) => g.turnNumber === 1 && g.phase === Phase.PRECOMBAT_MAIN, { maxSteps: 60 });
  const victim = game.players.find((p) => p.id !== game.request.player) ?? game.players[1];
  victim.life = 0;
  game.submit(game.request.player, { type: 'pass' });
  driveUntil(game, (g) => g.finished || victim.hasLost, { maxSteps: 400 });
  assert.ok(victim.hasLost, 'a player at 0 or less life loses');
  assert.match(victim.lossReason, /life total/);
});

// --------------------------------------------------------------- combat ---

test('an unblocked attacker damages the defending player', async () => {
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', cards: ['Grizzly Bears'], basic: 'Forest', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', basic: 'Forest', size: 40 }) },
  ]);
  const me = startAtMainPhase(game);
  putOnBattlefield(game, me, ['Grizzly Bears']);
  const defender = game.players.find((p) => p.id !== me);
  const lifeBefore = defender.life;

  driveUntil(game, (g) => g.players.some((p) => p.life < lifeBefore), {
    responders: {
      [Req.DECLARE_ATTACKERS]: (req) => ({
        attackers: req.candidates.map((c) => ({ attacker: c.id, defender: req.defenders[0].id })),
      }),
    },
    maxSteps: 400,
  });
  assert.equal(defender.life, lifeBefore - 2, 'a 2/2 deals 2 to the player it attacked');
});

test('a blocked attacker and its blocker trade damage, and both die', async () => {
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', cards: ['Grizzly Bears'], basic: 'Forest', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', cards: ['Grizzly Bears'], basic: 'Forest', size: 40 }) },
  ]);
  const me = startAtMainPhase(game);
  const them = game.players.find((p) => p.id !== me).id;
  const [attacker] = putOnBattlefield(game, me, ['Grizzly Bears']);
  const [blocker] = putOnBattlefield(game, them, ['Grizzly Bears']);

  driveUntil(game, (g) => attacker.zone === Zone.GRAVEYARD && blocker.zone === Zone.GRAVEYARD, {
    responders: {
      [Req.DECLARE_ATTACKERS]: (req) => ({
        attackers: req.candidates.map((c) => ({ attacker: c.id, defender: them })),
      }),
      [Req.DECLARE_BLOCKERS]: (req) => ({
        blocks: req.candidates.length
          ? [{ blocker: req.candidates[0].id, attackers: [req.attackers[0].id] }]
          : [],
      }),
    },
    maxSteps: 500,
  });
  assert.equal(attacker.zone, Zone.GRAVEYARD);
  assert.equal(blocker.zone, Zone.GRAVEYARD);
  assert.equal(game.player(them).life, 40, 'a blocked attacker deals no damage to the player');
});

test('flying cannot be blocked by a ground creature', async () => {
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', cards: ['Serra Angel'], basic: 'Plains', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', cards: ['Grizzly Bears'], basic: 'Forest', size: 40 }) },
  ]);
  const me = startAtMainPhase(game);
  const them = game.players.find((p) => p.id !== me).id;
  putOnBattlefield(game, me, ['Serra Angel']);
  putOnBattlefield(game, them, ['Grizzly Bears']);

  let rejection = null;
  driveUntil(
    game,
    (g) => g.player(them).life < 40,
    {
      responders: {
        [Req.DECLARE_ATTACKERS]: (req) => ({
          attackers: req.candidates.map((c) => ({ attacker: c.id, defender: them })),
        }),
        [Req.DECLARE_BLOCKERS]: (req, g) => {
          // Try the illegal block once; the engine must refuse it.
          if (!rejection) {
            const result = g.validate(g.request, {
              blocks: [{ blocker: req.candidates[0].id, attackers: [req.attackers[0].id] }],
            });
            rejection = result;
          }
          return { blocks: [] };
        },
      },
      maxSteps: 500,
    }
  );
  assert.ok(rejection && !rejection.ok, 'blocking a flyer with a ground creature must be rejected');
  assert.match(rejection.error, /cannot block/);
  assert.equal(game.player(them).life, 36, 'Serra Angel connects for 4');
});

test('first strike kills before the blocker can hit back', async () => {
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', cards: ['White Knight'], basic: 'Plains', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', cards: ['Grizzly Bears'], basic: 'Forest', size: 40 }) },
  ]);
  const me = startAtMainPhase(game);
  const them = game.players.find((p) => p.id !== me).id;
  const [knight] = putOnBattlefield(game, me, ['White Knight']);
  const [bears] = putOnBattlefield(game, them, ['Grizzly Bears']);
  assert.ok(knight.hasKeyword('first strike'));

  driveUntil(game, () => bears.zone === Zone.GRAVEYARD, {
    responders: {
      [Req.DECLARE_ATTACKERS]: (req) => ({
        attackers: req.candidates.map((c) => ({ attacker: c.id, defender: them })),
      }),
      [Req.DECLARE_BLOCKERS]: (req) => ({
        blocks: [{ blocker: bears.id, attackers: [knight.id] }],
      }),
    },
    maxSteps: 500,
  });
  assert.equal(bears.zone, Zone.GRAVEYARD, 'the 2/2 blocker dies to first strike');
  assert.equal(knight.zone, Zone.BATTLEFIELD, 'and deals no damage back');
  assert.equal(knight.damage, 0);
});

test('commander damage is tracked and 21 is lethal', async () => {
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', basic: 'Mountain', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', basic: 'Forest', size: 40 }) },
  ]);
  const me = startAtMainPhase(game);
  const them = game.players.find((p) => p.id !== me);

  // Put the commander on the battlefield and pre-load 18 commander damage.
  const player = game.player(me);
  const commander = player.command[0];
  player.command = [];
  commander.zone = Zone.BATTLEFIELD;
  commander.turnEntered = -5;
  game.battlefield.push(commander);
  them.commanderDamage[commander.id] = 18;
  them.life = 30;
  game.touch();

  driveUntil(game, (g) => them.hasLost || g.finished, {
    responders: {
      [Req.DECLARE_ATTACKERS]: (req) => ({
        attackers: req.candidates.map((c) => ({ attacker: c.id, defender: them.id })),
      }),
    },
    maxSteps: 2000,
  });
  assert.ok(them.commanderDamage[commander.id] >= 21, 'commander damage accumulated');
  assert.ok(them.hasLost, 'and 21 commander damage ends the game');
  assert.match(them.lossReason, /commander damage/);
});

// ---------------------------------------------------------- card scripts ---

test('Sol Ring taps for two colorless', async () => {
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', cards: ['Sol Ring'], basic: 'Mountain', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', basic: 'Forest', size: 40 }) },
  ]);
  const me = startAtMainPhase(game);
  const [sol] = putOnBattlefield(game, me, ['Sol Ring']);

  game.submit(game.request.player, { type: 'pass' });
  driveUntil(
    game,
    (g, req) => req.kind === Req.PRIORITY && req.actions.some((a) => a.objectId === sol.id),
    { maxSteps: 300 }
  );
  const tapIt = game.request.actions.find((a) => a.objectId === sol.id);
  assert.ok(tapIt, "Sol Ring's mana ability should be available");
  game.submit(game.request.player, tapIt);
  assert.equal(game.player(me).manaPool.size, 2, 'Sol Ring adds {C}{C}');
  assert.deepEqual(game.player(me).manaPool.counts().C, 2);
});

test('Lightning Bolt deals 3 to a chosen target', async () => {
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', cards: ['Lightning Bolt'], basic: 'Mountain', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', basic: 'Forest', size: 40 }) },
  ]);
  const me = startAtMainPhase(game);
  const them = game.players.find((p) => p.id !== me);
  stackHand(game, me, ['Lightning Bolt']);
  putOnBattlefield(game, me, ['Mountain']);

  game.submit(game.request.player, { type: 'pass' });
  driveUntil(game, (g, req) => req.kind === Req.PRIORITY && req.actions.some((a) => a.label === 'Cast Lightning Bolt'), {
    maxSteps: 300,
  });
  game.submit(game.request.player, game.request.actions.find((a) => a.label === 'Cast Lightning Bolt'));

  driveUntil(game, (g) => them.life < 40, {
    responders: {
      [Req.TARGETS]: (req) => {
        const opponent = req.options.find((o) => o.type === 'player' && o.id === them.id);
        return { targets: [{ type: opponent.type, id: opponent.id }] };
      },
    },
    maxSteps: 300,
  });
  assert.equal(them.life, 37, 'Lightning Bolt deals 3');
});

test('a triggered ability goes on the stack and resolves', async () => {
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', cards: ['Solemn Simulacrum'], basic: 'Forest', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', basic: 'Forest', size: 40 }) },
  ]);
  const me = startAtMainPhase(game);
  const landsBefore = game.battlefield.filter((o) => o.isLand && o.controller === me).length;
  stackHand(game, me, ['Solemn Simulacrum']);
  putOnBattlefield(game, me, Array(4).fill('Forest'));

  game.submit(game.request.player, { type: 'pass' });
  driveUntil(game, (g, req) => req.kind === Req.PRIORITY && req.actions.some((a) => a.label.includes('Solemn')), {
    maxSteps: 300,
  });
  game.submit(game.request.player, game.request.actions.find((a) => a.label.includes('Solemn')));

  // Say yes to the optional ETB trigger and fetch a basic land.
  driveUntil(
    game,
    (g) => g.battlefield.filter((o) => o.isLand && o.controller === me).length > landsBefore + 4,
    {
      responders: {
        [Req.YES_NO]: () => ({ yes: true }),
        [Req.CHOOSE_CARDS]: (req) => ({ ids: req.from.slice(0, Math.max(req.min, 1)) }),
      },
      maxSteps: 400,
    }
  );
  assert.ok(
    game.battlefield.filter((o) => o.isLand && o.controller === me).length > landsBefore + 4,
    "Solemn Simulacrum's trigger fetched a land"
  );
});

test('an unscripted card still resolves via the manual-resolve hatch', async () => {
  const game = await makeGame([
    // Living Death has text the parser does not fully model.
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', cards: ['Living Death'], basic: 'Swamp', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', basic: 'Forest', size: 40 }) },
  ]);
  const me = startAtMainPhase(game);
  stackHand(game, me, ['Living Death']);
  putOnBattlefield(game, me, Array(5).fill('Swamp'));

  game.submit(game.request.player, { type: 'pass' });
  driveUntil(game, (g, req) => req.kind === Req.PRIORITY && req.actions.some((a) => a.label.includes('Living Death')), {
    maxSteps: 300,
  });
  game.submit(game.request.player, game.request.actions.find((a) => a.label.includes('Living Death')));

  let manualPrompt = null;
  driveUntil(game, (g, req) => {
    if (req.kind === Req.MANUAL_RESOLVE) {
      manualPrompt = req;
      return true;
    }
    return false;
  }, { maxSteps: 400 });
  assert.ok(manualPrompt, 'an unscripted line prompts the controller instead of being skipped');
  assert.ok(manualPrompt.text.length > 0);
  // Confirming lets the game continue.
  assert.ok(game.submit(manualPrompt.player, { done: true }).ok);
});

// ---------------------------------------------------- multiplayer, 4 seats ---

test('a four-player game runs and each player gets a turn', async () => {
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', basic: 'Mountain', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', basic: 'Forest', size: 40 }) },
    { deck: simpleDeck({ commander: 'Talrand, Sky Summoner', basic: 'Island', size: 40 }) },
    { deck: simpleDeck({ commander: 'Oloro, Ageless Ascetic', basic: 'Swamp', size: 40 }) },
  ]);
  assert.equal(game.players.length, 4);
  driveUntil(game, (g) => g.turnNumber === 5, { responders: playLands, maxSteps: 2000 });
  for (const p of game.players) {
    assert.ok(p.turnsTaken >= 1, `${p.name} should have taken a turn`);
    assert.equal(p.life, 40);
  }
  assert.equal(game.turnOrder.length, 4);
});

test('attacking in multiplayer lets you choose which opponent', async () => {
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', cards: ['Grizzly Bears'], basic: 'Forest', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', basic: 'Forest', size: 40 }) },
    { deck: simpleDeck({ commander: 'Talrand, Sky Summoner', basic: 'Island', size: 40 }) },
    { deck: simpleDeck({ commander: 'Oloro, Ageless Ascetic', basic: 'Swamp', size: 40 }) },
  ]);
  const me = startAtMainPhase(game);
  putOnBattlefield(game, me, ['Grizzly Bears']);

  // Pick the third seat specifically.
  const victim = game.players.find((p) => p.id !== me && p.seat === 2) ?? game.players.find((p) => p.id !== me);
  let defenderOptions = 0;
  driveUntil(game, () => victim.life < 40, {
    responders: {
      [Req.DECLARE_ATTACKERS]: (req) => {
        defenderOptions = req.defenders.length;
        return { attackers: req.candidates.map((c) => ({ attacker: c.id, defender: victim.id })) };
      },
    },
    maxSteps: 600,
  });
  assert.equal(defenderOptions, 3, 'all three opponents are legal defenders');
  assert.equal(victim.life, 38, 'damage landed on the chosen opponent');
  for (const p of game.players) {
    if (p !== victim) assert.equal(p.life, 40, `${p.name} took no damage`);
  }
});

// --------------------------------------------------------------- privacy ---

test('a player view never exposes another player\'s hand or library', async () => {
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', basic: 'Mountain', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', basic: 'Forest', size: 40 }) },
    { deck: simpleDeck({ commander: 'Talrand, Sky Summoner', basic: 'Island', size: 40 }) },
  ]);
  startAtMainPhase(game);

  for (const viewer of game.players) {
    const view = game.view(viewer.id);
    for (const other of game.players) {
      if (other.id === viewer.id) continue;

      for (const id of view.zones.hands[other.id]) {
        const seen = view.objects[id];
        assert.equal(seen.hidden, true, `${viewer.id} must not see ${other.id}'s hand card`);
        assert.equal(seen.name, undefined, 'a hidden card carries no name');
        assert.equal(seen.oracleText, undefined, 'a hidden card carries no text');
      }
    }
    // Libraries are counts only, never card lists.
    for (const [playerId, size] of Object.entries(view.zones.libraries)) {
      assert.equal(typeof size, 'number', `${playerId}'s library is a count, not a list`);
    }
    // Your own hand, though, must be fully readable.
    for (const id of view.zones.hands[viewer.id]) {
      assert.ok(view.objects[id].name, 'you can read your own hand');
    }
    // And no library card leaks into the object map in readable form.
    const libraryObjects = [...game.allObjects()].filter((o) => o.zone === 'library');
    for (const obj of libraryObjects) {
      assert.equal(view.objects[obj.id].hidden, true, 'library cards are hidden from everyone');
    }
  }
});

test('a spectator sees no hands at all', async () => {
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', basic: 'Mountain', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', basic: 'Forest', size: 40 }) },
  ]);
  startAtMainPhase(game);
  const view = game.view('__spectator__');
  for (const player of game.players) {
    for (const id of view.zones.hands[player.id]) {
      assert.equal(view.objects[id].hidden, true);
    }
  }
  assert.equal(view.request, null, 'a spectator is never asked to act');
});

// ---------------------------------------------------------- priority stops ---

test('auto-pass skips steps where a player has nothing to do', async () => {
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', basic: 'Mountain', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', basic: 'Forest', size: 40 }) },
  ]);
  const asked = [];
  driveUntil(game, (g) => g.turnNumber >= 3, {
    responders: {
      [Req.PRIORITY]: (req, g) => {
        asked.push(`${g.step}:${req.player}`);
        return { type: 'pass' };
      },
    },
    maxSteps: 400,
  });
  // With a deck of nothing but lands, nobody should be asked in the upkeep.
  assert.ok(!asked.some((a) => a.startsWith('upkeep')), `was asked in upkeep: ${asked.join(', ')}`);
  assert.ok(asked.some((a) => a.startsWith('main')), 'but is asked in the main phase');
});

test('a stop makes the engine ask on that step even with nothing to do', async () => {
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', basic: 'Mountain', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', basic: 'Forest', size: 40 }) },
  ]);
  game.start();
  // Set a stop for p1 on their own upkeep only.
  game.setStops('p1', [Step.UPKEEP]);

  const asked = [];
  driveUntil(game, (g) => g.turnNumber >= 4, {
    responders: {
      [Req.PRIORITY]: (req, g) => {
        asked.push({ step: g.step, player: req.player, active: g.activePlayerId });
        return { type: 'pass' };
      },
    },
    maxSteps: 500,
  });

  const upkeeps = asked.filter((a) => a.step === Step.UPKEEP);
  assert.ok(upkeeps.length > 0, 'p1 is asked during upkeep because of the stop');
  assert.ok(
    upkeeps.every((a) => a.player === 'p1' && a.active === 'p1'),
    'and only on their own upkeep, not everyone else\'s'
  );
});

test('an opponent-turn stop is separate from your own', async () => {
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', basic: 'Mountain', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', basic: 'Forest', size: 40 }) },
  ]);
  game.start();
  game.setStops('p1', [`opp:${Step.DECLARE_ATTACKERS}`]);

  const asked = [];
  driveUntil(game, (g) => g.turnNumber >= 4, {
    responders: {
      [Req.PRIORITY]: (req, g) => {
        asked.push({ step: g.step, player: req.player, active: g.activePlayerId });
        return { type: 'pass' };
      },
    },
    maxSteps: 500,
  });

  const stopped = asked.filter((a) => a.step === Step.DECLARE_ATTACKERS && a.player === 'p1');
  assert.ok(stopped.length > 0, 'p1 gets priority in declare attackers on an opponent turn');
  assert.ok(stopped.every((a) => a.active !== 'p1'), 'only when it is not their own turn');
});

// ------------------------------------------- searching and target legality ---

test('cards you are asked to choose from are revealed to you', async () => {
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', cards: ["Nature's Lore"], basic: 'Forest', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', basic: 'Forest', size: 40 }) },
  ]);
  const me = startAtMainPhase(game);
  stackHand(game, me, ["Nature's Lore"]);
  putOnBattlefield(game, me, ['Forest', 'Forest']);

  game.submit(game.request.player, { type: 'pass' });
  driveUntil(game, (g, req) => req.kind === Req.PRIORITY && req.actions.some((a) => /Nature's Lore/.test(a.label)), {
    maxSteps: 300,
  });
  game.submit(game.request.player, game.request.actions.find((a) => /Nature's Lore/.test(a.label)));

  // Stop at the "choose a Forest card" search prompt.
  driveUntil(game, (g, req) => req.kind === Req.CHOOSE_CARDS && req.reason === 'search', { maxSteps: 300 });
  const request = game.request;
  assert.ok(request.from.length > 0, 'the search offers some cards');

  const view = game.view(me);
  for (const id of request.from) {
    const seen = view.objects[id];
    assert.equal(seen.hidden, undefined, 'a card you must choose among cannot be face-down');
    assert.ok(seen.name, `you can read ${id} while choosing it`);
  }

  // It is still hidden from everyone else, and from you once the choice ends.
  const opponentView = game.view('p2');
  for (const id of request.from) {
    assert.equal(opponentView.objects[id].hidden, true, 'your search is private');
  }
});

test('a spell with no legal target is not offered', async () => {
  const game = await makeGame([
    {
      deck: simpleDeck({
        commander: 'Krenko, Mob Boss',
        cards: ['Swords to Plowshares', 'Grizzly Bears'],
        basic: 'Plains',
        size: 40,
      }),
    },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', basic: 'Forest', size: 40 }) },
  ]);
  const me = startAtMainPhase(game);
  stackHand(game, me, ['Swords to Plowshares']);
  putOnBattlefield(game, me, ['Plains']);
  game.touch();

  // No creatures anywhere, so it cannot legally be cast.
  assert.equal(game.creatures().length, 0);
  let actions = legalActions(game, me);
  assert.equal(
    actions.filter((a) => /Swords to Plowshares/.test(a.label ?? '')).length,
    0,
    'an untargetable removal spell is not offered'
  );

  // Put a creature out and it becomes castable.
  putOnBattlefield(game, me, ['Grizzly Bears']);
  actions = legalActions(game, me);
  assert.equal(
    actions.filter((a) => /Swords to Plowshares/.test(a.label ?? '')).length,
    1,
    'once there is a creature, it is offered'
  );
});

test('an "up to" target spell is still offered with no targets', async () => {
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', cards: ['Cyclonic Rift'], basic: 'Island', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', basic: 'Forest', size: 40 }) },
  ]);
  const me = startAtMainPhase(game);
  stackHand(game, me, ['Cyclonic Rift']);
  putOnBattlefield(game, me, ['Island', 'Island']);
  game.touch();

  // Cyclonic Rift's target is optional, so it stays castable either way.
  const actions = legalActions(game, me);
  assert.equal(
    actions.filter((a) => /Cyclonic Rift/.test(a.label ?? '')).length,
    1,
    'optional targets do not gate castability'
  );
});
