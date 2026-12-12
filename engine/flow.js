/**
 * Turn structure, priority, and stack resolution (CR 103, 117, 500s, 603, 608).
 *
 * `runGame` is the root generator. Everything below delegates with `yield*`, so
 * a request raised deep inside a card script bubbles all the way out to the
 * server without any callbacks.
 */

import { Phase, Step, Ev, Req, Zone, NO_PRIORITY_STEPS } from './types.js';
import { expireEffects } from './layers.js';
import { StackObject } from './object.js';
import { chooseTargetsFor, allTargetsIllegal, targetStillLegal } from './targeting.js';
import { legalActions, performAction, describeAction, chooseModes } from './casting.js';
import { runCombatPhase } from './combat.js';

const STEPS_BY_PHASE = {
  [Phase.BEGINNING]: [Step.UNTAP, Step.UPKEEP, Step.DRAW],
  [Phase.PRECOMBAT_MAIN]: [Step.MAIN],
  [Phase.POSTCOMBAT_MAIN]: [Step.MAIN],
  [Phase.ENDING]: [Step.END, Step.CLEANUP],
};

export function* runGame(game) {
  yield* setup(game);

  // A one-player table is a goldfish: there is nobody to beat, so the game
  // runs until that player loses or quits rather than ending on turn one.
  const playersNeeded = game.players.length === 1 ? 1 : 2;

  let guard = 0;
  while (!game.gameOver && game.livePlayers.length >= playersNeeded) {
    if (guard++ > 2000) {
      game.warn('turn limit reached; ending the game');
      break;
    }
    yield* takeTurn(game, game.activePlayerId);
    if (game.gameOver) break;
    yield* advanceToNextTurn(game);
  }

  if (game.winners.length === 0) {
    game.winners = game.livePlayers.map((p) => p.id);
    for (const p of game.livePlayers) p.hasWon = true;
  }
  game.logEvent(
    game.winners.length === 1
      ? `${game.player(game.winners[0]).name} wins the game!`
      : 'The game ends in a draw.'
  );
}

// ------------------------------------------------------------------ setup ---

function* setup(game) {
  // CR 103.1 -- turn order. Seat order is the table order; the first player is
  // chosen at random from the seed so it's reproducible.
  const ids = game.players.map((p) => p.id);
  const firstIndex = game.rng.int(ids.length);
  game.turnOrder = [...ids.slice(firstIndex), ...ids.slice(0, firstIndex)];
  game.activePlayerId = game.turnOrder[0];
  game.logEvent(`${game.player(game.activePlayerId).name} goes first.`);

  for (const player of game.players) {
    game.shuffle(player);
  }

  yield* openingHands(game);

  game.turnNumber = 1;
  game.player(game.activePlayerId).turnsTaken = 1;
  game.touch();
}

/** CR 103.5 -- the London mulligan. */
function* openingHands(game) {
  const HAND_SIZE = 7;
  for (const player of game.players) {
    yield* game.draw(player, HAND_SIZE, 'opening_hand');
  }

  let round = 0;
  while (round++ < 12) {
    const undecided = game.players.filter((p) => !p.keptHand);
    if (undecided.length === 0) break;

    for (const playerId of game.apnapOrder(game.turnOrder[0])) {
      const player = game.player(playerId);
      if (player.keptHand) continue;
      // A player who has mulliganed down to zero must keep (CR 103.5c).
      if (player.mulligans >= HAND_SIZE) {
        player.keptHand = true;
        continue;
      }
      const answer = yield game.req(Req.MULLIGAN, player.id, {
        prompt: `Keep this hand? (${player.mulligans} mulligan${player.mulligans === 1 ? '' : 's'} so far)`,
        handSize: player.hand.length,
        mulligans: player.mulligans,
        cardsToBottom: player.mulligans,
        check: (res) => typeof res?.keep === 'boolean' || { error: 'expected { keep: boolean }' },
      });
      if (answer.keep) {
        player.keptHand = true;
        continue;
      }
      player.mulligans++;
      game.logEvent(`${player.name} takes a mulligan (${player.mulligans}).`);
      for (const card of [...player.hand]) {
        yield* game.move(card, Zone.LIBRARY, { position: 'bottom', cause: 'mulligan' });
      }
      game.shuffle(player);
      yield* game.draw(player, HAND_SIZE, 'mulligan');
    }
  }

  // Each player who mulliganed puts that many cards on the bottom.
  for (const playerId of game.apnapOrder(game.turnOrder[0])) {
    const player = game.player(playerId);
    const n = Math.min(player.mulligans, player.hand.length);
    if (n === 0) continue;
    const answer = yield game.req(Req.CHOOSE_CARDS, player.id, {
      prompt: `Put ${n} card${n === 1 ? '' : 's'} from your hand on the bottom of your library`,
      from: player.hand.map((o) => o.id),
      min: n,
      max: n,
      reason: 'mulligan_bottom',
      check: (res) => {
        const ids = res?.ids ?? [];
        if (ids.length !== n) return { error: `choose exactly ${n}` };
        if (!ids.every((id) => player.hand.some((o) => o.id === id))) return { error: 'card not in hand' };
        return true;
      },
    });
    for (const id of answer.ids) {
      const obj = game.object(id);
      if (obj) yield* game.move(obj, Zone.LIBRARY, { position: 'bottom', cause: 'mulligan' });
    }
    game.logEvent(`${player.name} puts ${n} card(s) on the bottom.`);
  }
}

// ------------------------------------------------------------------ turns ---

function* takeTurn(game, playerId) {
  const player = game.player(playerId);
  game.logEvent(`--- Turn ${game.turnNumber}: ${player.name} ---`, { marker: 'turn' });
  game.emitClient({ type: 'turn_begin', player: playerId, turn: game.turnNumber });

  player.resetTurnCounters();
  game.extraCombatsThisTurn = 0;
  for (const obj of game.battlefield) obj.enteredThisTurn = obj.turnEntered === game.turnNumber;

  yield* game.emit({ type: Ev.TURN_BEGIN, player: playerId, turn: game.turnNumber });

  yield* beginningPhase(game);
  if (game.gameOver) return;

  yield* mainPhase(game, Phase.PRECOMBAT_MAIN);
  if (game.gameOver) return;

  yield* runCombatPhase(game);
  if (game.gameOver) return;

  yield* mainPhase(game, Phase.POSTCOMBAT_MAIN);
  if (game.gameOver) return;

  // CR 500.7 -- extra combat phases granted this turn.
  let extras = 0;
  while (player.extraCombats > 0 && extras++ < 10) {
    player.extraCombats--;
    yield* runCombatPhase(game);
    if (game.gameOver) return;
    yield* mainPhase(game, Phase.POSTCOMBAT_MAIN);
    if (game.gameOver) return;
  }

  yield* endingPhase(game);
}

function* beginningPhase(game) {
  yield* beginPhase(game, Phase.BEGINNING);

  // --- Untap step (CR 502): no priority, nothing can be done. ---
  yield* beginStep(game, Step.UNTAP);
  const player = game.activePlayer;
  if (!player.skipUntapStep) {
    for (const obj of game.battlefield) {
      if (obj.controller === player.id && obj.tapped) game.untap(obj);
    }
  }
  // Phasing happens here too (CR 502.1); phased-out permanents return.
  for (const obj of game.battlefield) {
    if (obj.phasedOut && obj.controller === player.id) {
      obj.phasedOut = false;
      game.touch();
    }
  }
  yield* endStep(game, Step.UNTAP);

  // --- Upkeep step (CR 503) ---
  yield* runStep(game, Step.UPKEEP);
  if (game.gameOver) return;

  // --- Draw step (CR 504) ---
  yield* beginStep(game, Step.DRAW);
  // CR 103.7a -- only in a two-player game does the starting player skip it.
  const skipFirstDraw =
    game.players.length === 2 && game.turnNumber === 1 && player.id === game.turnOrder[0];
  if (!player.skipDrawStep && !skipFirstDraw) {
    yield* game.draw(player, player.drawsPerTurn, 'draw_step');
  }
  yield* priorityLoop(game);
  yield* endStep(game, Step.DRAW);
}

function* mainPhase(game, phase) {
  yield* beginPhase(game, phase);
  yield* runStep(game, Step.MAIN);
  yield* endPhase(game, phase);
}

function* endingPhase(game) {
  yield* beginPhase(game, Phase.ENDING);

  // --- End step (CR 513) ---
  yield* runStep(game, Step.END);
  if (game.gameOver) return;

  // --- Cleanup step (CR 514) ---
  yield* cleanupStep(game);
  yield* endPhase(game, Phase.ENDING);
}

/** CR 514 -- discard to hand size, remove damage, end "until end of turn". */
function* cleanupStep(game) {
  yield* beginStep(game, Step.CLEANUP);

  let repeat = true;
  let guard = 0;
  while (repeat && guard++ < 10) {
    repeat = false;

    const player = game.activePlayer;
    const excess = player.hand.length - player.maxHandSize;
    if (excess > 0) {
      const answer = yield game.req(Req.CHOOSE_CARDS, player.id, {
        prompt: `Discard ${excess} card${excess === 1 ? '' : 's'} (hand size limit)`,
        from: player.hand.map((o) => o.id),
        min: excess,
        max: excess,
        reason: 'discard_to_hand_size',
        check: (res) => {
          const ids = res?.ids ?? [];
          if (ids.length !== excess) return { error: `discard exactly ${excess}` };
          if (!ids.every((id) => player.hand.some((o) => o.id === id))) return { error: 'card not in hand' };
          return true;
        },
      });
      for (const id of answer.ids) {
        const obj = game.object(id);
        if (!obj) continue;
        yield* game.move(obj, Zone.GRAVEYARD, { cause: 'discard' });
        yield* game.emit({ type: Ev.DISCARDS, player: player.id, object: obj });
      }
      game.logEvent(`${player.name} discards ${excess} card(s) to hand size.`);
    }

    // Damage wears off and "until end of turn" effects end, simultaneously.
    for (const obj of game.battlefield) obj.cleanupEndOfTurn();
    expireEffects(game, 'end_of_turn');
    game.touch();

    // CR 514.3a -- if anything triggered, players get priority and we repeat.
    yield* game.checkStateBasedActions();
    if (game.pendingTriggers.length > 0) {
      yield* priorityLoop(game);
      repeat = true;
    }
  }

  yield* endStep(game, Step.CLEANUP);
}

function* advanceToNextTurn(game) {
  const player = game.activePlayer;

  // CR 500.7 -- extra turns.
  if (player && player.extraTurns > 0) {
    player.extraTurns--;
    game.turnNumber++;
    player.turnsTaken++;
    game.logEvent(`${player.name} takes an extra turn.`);
    return;
  }

  let nextId = game.nextPlayerId(game.activePlayerId);
  let guard = 0;
  while (nextId && game.player(nextId).skipNextTurn > 0 && guard++ < 8) {
    game.player(nextId).skipNextTurn--;
    game.logEvent(`${game.player(nextId).name} skips their turn.`);
    nextId = game.nextPlayerId(nextId);
  }
  game.activePlayerId = nextId;
  game.turnNumber++;
  const next = game.player(nextId);
  if (next) next.turnsTaken++;
}

// ------------------------------------------------------- phases and steps ---

function* beginPhase(game, phase) {
  game.phase = phase;
  game.touch();
  game.emitClient({ type: 'phase', phase, step: game.step });
  yield* game.emit({ type: Ev.PHASE_BEGIN, phase, player: game.activePlayerId });
}

function* endPhase(game, phase) {
  // CR 500.4 -- mana pools empty as the phase ends.
  emptyManaPools(game);
  yield* game.emit({ type: Ev.STEP_END, phase, player: game.activePlayerId });
}

export function* beginStep(game, step) {
  game.step = step;
  game.touch();
  game.emitClient({ type: 'step', phase: game.phase, step });
  yield* game.emit({ type: Ev.STEP_BEGIN, step, phase: game.phase, player: game.activePlayerId });
}

export function* endStep(game, step) {
  emptyManaPools(game);
  yield* game.emit({ type: Ev.STEP_END, step, phase: game.phase, player: game.activePlayerId });
}

/** A step with a normal priority round. */
export function* runStep(game, step) {
  yield* beginStep(game, step);
  if (!NO_PRIORITY_STEPS.has(step)) {
    yield* priorityLoop(game);
  }
  yield* endStep(game, step);
}

function emptyManaPools(game) {
  let lost = 0;
  for (const p of game.players) lost += p.manaPool.empty();
  if (lost > 0) game.touch();
}

// ----------------------------------------------------------- priority ---

/**
 * CR 117 -- the priority round that drives every step.
 * Returns when all players have passed in succession with an empty stack.
 */
export function* priorityLoop(game) {
  let passes = 0;
  let current = game.activePlayerId;

  for (let guard = 0; guard < 100000; guard++) {
    yield* game.checkStateBasedActions();
    if (game.gameOver) return;

    // CR 603.3b -- waiting triggers go on the stack before anyone gets priority.
    const added = yield* putTriggersOnStack(game);
    if (added) passes = 0;

    if (!game.player(current) || game.player(current).hasLost) {
      current = game.nextPlayerId(current) ?? game.activePlayerId;
    }
    if (game.livePlayers.length <= 1) return;

    const action = yield* getAction(game, current);

    if (action.type === 'pass') {
      passes++;
      if (passes >= game.livePlayers.length) {
        if (game.stack.length === 0) {
          game.priorityPlayerId = null;
          return;
        }
        yield* resolveTop(game);
        passes = 0;
        // CR 117.3b -- the active player gets priority after a resolution.
        current = game.activePlayerId;
      } else {
        current = game.nextPlayerId(current);
      }
      continue;
    }

    if (action.type === 'concede') {
      game.concede(current);
      current = game.nextPlayerId(current) ?? game.activePlayerId;
      passes = 0;
      continue;
    }

    yield* performAction(game, current, action);
    passes = 0;
    // CR 117.3c -- the player who took the action retains priority.
  }
  game.warn('priority loop guard tripped');
}

/**
 * Asks a player what they want to do, after filtering to legal actions.
 *
 * Auto-passing is what keeps a four-player game from being an endless sequence
 * of "pass". A player is only asked when one of these holds:
 *
 *   - they have a real action available (not just tapping for mana), or
 *   - they have set a *stop* on this step, or
 *   - they are holding priority after casting something.
 *
 * Stops are per-player and per-step, so you can say "always stop in my upkeep
 * and before blockers" without being asked about every untap step.
 */
function* getAction(game, playerId) {
  const player = game.player(playerId);
  const actions = legalActions(game, playerId);

  const nothingToDo = actions.length === 0;
  const onlyManaAbilities = actions.length > 0 && actions.every((a) => a.manaAbility);
  const noRealChoice = nothingToDo || onlyManaAbilities;

  if (noRealChoice && !hasStopOn(game, playerId)) {
    return { type: 'pass', auto: true };
  }

  game.priorityPlayerId = playerId;
  const answer = yield game.req(Req.PRIORITY, playerId, {
    prompt: 'You have priority',
    phase: game.phase,
    step: game.step,
    stackSize: game.stack.length,
    actions: actions.map(describeAction),
    check: (res) => {
      if (!res?.type) return { error: 'expected an action' };
      if (res.type === 'pass' || res.type === 'concede') return true;
      const match = actions.find((a) => sameAction(a, res));
      if (!match) return { error: 'that action is not legal right now' };
      return { ok: true, value: { ...res, __action: match } };
    },
  });
  return answer;
}

/**
 * Has this player asked to be stopped here?
 *
 * `game.stops[playerId]` is a Set of step keys. The key for a step in your own
 * turn is the bare step name; the key for someone else's turn is prefixed with
 * `opp:`, because wanting to act in your own upkeep is a different preference
 * from wanting to act in everyone's.
 */
export function hasStopOn(game, playerId) {
  const stops = game.stops?.[playerId];
  if (!stops || stops.size === 0) return false;
  if (stops.has('all')) return true;
  const mine = game.activePlayerId === playerId;
  return stops.has(mine ? game.step : `opp:${game.step}`);
}

/** The step keys a client can set stops on. */
export const STOP_KEYS = [
  Step.UPKEEP,
  Step.DRAW,
  Step.MAIN,
  Step.BEGIN_COMBAT,
  Step.DECLARE_ATTACKERS,
  Step.DECLARE_BLOCKERS,
  Step.COMBAT_DAMAGE,
  Step.END,
];

function sameAction(legal, chosen) {
  return (
    legal.type === chosen.type &&
    (legal.objectId ?? null) === (chosen.objectId ?? null) &&
    (legal.abilityIndex ?? null) === (chosen.abilityIndex ?? null)
  );
}

// --------------------------------------------------------- triggers ---

/**
 * CR 603.3 -- puts waiting triggered abilities on the stack in APNAP order,
 * letting each player order their own simultaneous triggers.
 * @returns {Generator<any, boolean>} whether anything was added
 */
export function* putTriggersOnStack(game) {
  if (game.pendingTriggers.length === 0) return false;

  const batch = game.pendingTriggers;
  game.pendingTriggers = [];
  let added = false;

  for (const playerId of game.apnapOrder()) {
    const mine = batch.filter((t) => t.controller === playerId);
    if (mine.length === 0) continue;

    let ordered = mine;
    if (mine.length > 1) {
      const answer = yield game.req(Req.ORDER_TRIGGERS, playerId, {
        prompt: 'Order your triggered abilities (first chosen resolves last)',
        triggers: mine.map((t) => ({
          id: t.id,
          sourceId: t.sourceId,
          name: t.source?.chars?.name ?? 'Ability',
          text: t.ability.text ?? '',
        })),
        check: (res) => {
          const ids = res?.order ?? [];
          if (ids.length !== mine.length) return { error: 'order every trigger' };
          if (!ids.every((id) => mine.some((t) => t.id === id))) return { error: 'unknown trigger' };
          return true;
        },
      });
      ordered = answer.order.map((id) => mine.find((t) => t.id === id));
    }

    for (const trig of ordered) {
      // CR 603.4 -- an "intervening if" clause is checked again here.
      if (trig.ability.intervening) {
        const ctx = { game, self: trig.source, controller: trig.controller, event: trig.event };
        let ok = false;
        try {
          ok = trig.ability.intervening(trig.event, ctx);
        } catch (err) {
          game.warn(`intervening-if check threw: ${err.message}`);
        }
        if (!ok) continue;
      }

      // Optional triggers ("you may") ask before going on the stack.
      if (trig.ability.optional) {
        const answer = yield game.req(Req.YES_NO, trig.controller, {
          prompt: trig.ability.text
            ? `${trig.source?.chars?.name ?? 'Ability'}: ${trig.ability.text}`
            : 'Use this triggered ability?',
          sourceId: trig.sourceId,
          check: (res) => typeof res?.yes === 'boolean' || { error: 'expected { yes: boolean }' },
        });
        if (!answer.yes) continue;
      }

      const stackObj = yield* pushTriggeredAbility(game, trig);
      if (stackObj) added = true;
    }
  }
  if (added) game.touch();
  return added;
}

function* pushTriggeredAbility(game, trig) {
  const stackObj = new StackObject({
    kind: 'triggered',
    source: trig.source,
    controller: trig.controller,
    ability: trig.ability,
    description: trig.ability.text ?? '',
  });
  stackObj.triggerEvent = trig.event;
  stackObj.snapshot = trig.snapshot;
  stackObj.timestamp = game.nextTimestamp();
  game.stack.push(stackObj);
  game.logEvent(
    `${game.player(trig.controller).name}'s ${trig.source?.chars?.name ?? 'ability'} triggers.`,
    { sourceId: trig.sourceId }
  );
  game.emitClient({ type: 'stack_push', object: stackObj.view() });

  // Modes are chosen first, since they decide what the ability targets
  // (CR 603.3c-d).
  if (trig.ability.modes) {
    stackObj.modes = yield* chooseModes(game, stackObj, trig.ability.modes);
  }

  // Targets are chosen as the ability is put on the stack (CR 603.3d).
  const ok = yield* chooseTargetsFor(game, stackObj);
  if (!ok) {
    // No legal targets: the ability is removed from the stack.
    game.stack = game.stack.filter((s) => s !== stackObj);
    game.logEvent(`${stackObj.name}'s ability is removed (no legal targets).`);
    game.touch();
    return null;
  }
  // Costs that are part of the trigger ("sacrifice a creature, if you do...")
  // are paid on resolution, not here.
  game.touch();
  return stackObj;
}

// ------------------------------------------------------- stack resolution ---

/** CR 608 -- resolves the top object on the stack. */
export function* resolveTop(game) {
  const stackObj = game.stack[game.stack.length - 1];
  if (!stackObj) return;

  game.priorityPlayerId = null;

  // CR 608.2b -- a spell or ability whose targets are all illegal fizzles.
  if (stackObj.targets.length > 0 && allTargetsIllegal(game, stackObj)) {
    game.stack.pop();
    game.logEvent(`${stackObj.name} is countered on resolution (all targets illegal).`);
    stackObj.fizzled = true;
    game.emitClient({ type: 'fizzle', objectId: stackObj.id });
    yield* afterResolution(game, stackObj);
    return;
  }

  game.stack.pop();
  game.emitClient({ type: 'resolve_begin', object: stackObj.view() });
  game.logEvent(`${stackObj.name} resolves.`, { sourceId: stackObj.sourceId });
  game.touch();

  const effect = stackObj.ability?.effect;
  if (effect) {
    const ctx = makeEffectContext(game, stackObj);
    try {
      const gen = effect(ctx);
      if (gen && typeof gen.next === 'function') yield* gen;
    } catch (err) {
      game.warn(`${stackObj.name} failed while resolving: ${err.message}`);
      game.logEvent(`${stackObj.name} could not finish resolving: ${err.message}`);
    }
  } else if (stackObj.kind === 'spell') {
    game.warn(`${stackObj.name} has no scripted effect`);
  }

  yield* afterResolution(game, stackObj);
}

function* afterResolution(game, stackObj) {
  // A resolved permanent spell has already been moved to the battlefield by its
  // effect; an instant or sorcery goes to its owner's graveyard (CR 608.2m).
  const card = stackObj.card;
  if (card && card.zone === Zone.STACK) {
    const destination = stackObj.replacementZone ?? Zone.GRAVEYARD;
    card.zone = Zone.STACK; // move() needs a consistent starting point
    yield* game.move(card, destination, { cause: 'resolved' });
  }
  game.touch();
  yield* game.emit({
    type: Ev.SPELL_RESOLVED,
    stackObject: stackObj,
    controller: stackObj.controller,
    spell: stackObj.kind === 'spell',
    fizzled: stackObj.fizzled,
  });
  game.emitClient({ type: 'resolve_end', objectId: stackObj.id });
}

/** CR 701.5 -- counter a spell or ability. */
export function* counterStackObject(game, stackObj, { exile = false } = {}) {
  const index = game.stack.indexOf(stackObj);
  if (index < 0) return false;
  game.stack.splice(index, 1);
  stackObj.countered = true;
  game.logEvent(`${stackObj.name} is countered.`);
  game.emitClient({ type: 'countered', objectId: stackObj.id });
  if (stackObj.card && stackObj.card.zone === Zone.STACK) {
    yield* game.move(stackObj.card, exile ? Zone.EXILE : Zone.GRAVEYARD, { cause: 'countered' });
  }
  game.touch();
  yield* game.emit({ type: Ev.COUNTERED, stackObject: stackObj, controller: stackObj.controller });
  return true;
}

// -------------------------------------------------- effect context ---

/**
 * The `ctx` every card script effect receives. Generator helpers are bound to
 * the game so a script reads like the card: `yield* ctx.draw(2)`.
 */
export function makeEffectContext(game, stackObj) {
  const controllerId = stackObj.controller;
  const self = stackObj.source;

  const ctx = {
    game,
    stackObject: stackObj,
    self,
    controllerId,
    get controller() {
      return game.player(controllerId);
    },
    get you() {
      return game.player(controllerId);
    },
    x: stackObj.x,
    targets: stackObj.targets,
    modes: stackObj.modes,
    choices: stackObj.choices,
    event: stackObj.triggerEvent ?? null,
    snapshot: stackObj.snapshot ?? null,

    /** Resolved target objects/players, skipping any that became illegal. */
    targetObjects() {
      return stackObj.targets
        .filter((t) => t.type === 'object')
        .map((t) => game.object(t.id))
        .filter((o) => o && isStillLegalTarget(game, stackObj, o));
    },
    targetPlayers() {
      return stackObj.targets
        .filter((t) => t.type === 'player')
        .map((t) => game.player(t.id))
        .filter((p) => p && !p.hasLost);
    },
    firstTarget() {
      const t = stackObj.targets[0];
      if (!t) return null;
      return t.type === 'player' ? game.player(t.id) : game.object(t.id);
    },

    opponents() {
      return game.livePlayers.filter((p) => p.id !== controllerId);
    },
    allPlayers() {
      return game.apnapOrder().map((id) => game.player(id));
    },

    // --- mutation helpers, all generators so scripts can yield uniformly ---
    draw: (n = 1, player = null) => game.draw(player ?? game.player(controllerId), n, 'effect'),
    mill: (n = 1, player = null) => game.mill(player ?? game.player(controllerId), n, 'effect'),
    gainLife: (n, player = null) => game.changeLife(player ?? game.player(controllerId), n, self),
    loseLife: (n, player = null) => game.changeLife(player ?? game.player(controllerId), -n, self),
    damage: (target, n, opts) => game.dealDamage(self, target, n, opts),
    destroy: (obj) => game.destroy(obj, 'effect'),
    exileObject: (obj) => game.exile(obj, 'effect'),
    sacrifice: (obj) => game.sacrifice(obj, 'effect'),
    bounce: (obj) => game.bounce(obj, 'effect'),
    move: (obj, zone, opts) => game.move(obj, zone, opts),
    addCounters: (obj, type, n = 1) => game.addCounters(obj, type, n, self),
    removeCounters: (obj, type, n = 1) => game.removeCounters(obj, type, n),
    createToken: (spec, opts) => game.createToken(controllerId, spec, opts),
    tap: (obj) => game.tap(obj),
    untap: (obj) => game.untap(obj),
    addMana: (color, opts) => game.addMana(game.player(controllerId), color, opts),
    shuffle: (player = null) => game.shuffle(player ?? game.player(controllerId)),

    /** Registers a floating continuous effect. */
    addEffect: (effect) =>
      game.addFloatingEffect({ source: self, controller: controllerId, ...effect }),
    addDelayedTrigger: (spec) =>
      game.addDelayedTrigger({ source: self, controller: controllerId, ...spec }),

    log: (text) => game.logEvent(text, { sourceId: self?.id }),

    // --- player choices ---
    *ask(prompt) {
      const answer = yield game.req(Req.YES_NO, controllerId, {
        prompt,
        sourceId: self?.id ?? null,
        check: (res) => typeof res?.yes === 'boolean' || { error: 'expected { yes: boolean }' },
      });
      return answer.yes;
    },

    *chooseCards({ from, min = 0, max = 1, prompt = 'Choose cards', player = controllerId, reason = 'effect' }) {
      const ids = from.map((o) => (typeof o === 'string' ? o : o.id));
      if (ids.length === 0) return [];
      const limit = Math.min(max, ids.length);
      const floor = Math.min(min, ids.length);
      if (floor === ids.length && limit === ids.length) return ids.map((id) => game.object(id));
      const answer = yield game.req(Req.CHOOSE_CARDS, player, {
        prompt,
        from: ids,
        min: floor,
        max: limit,
        reason,
        check: (res) => {
          const chosen = res?.ids ?? [];
          if (chosen.length < floor || chosen.length > limit) {
            return { error: `choose between ${floor} and ${limit} cards` };
          }
          if (!chosen.every((id) => ids.includes(id))) return { error: 'invalid choice' };
          return true;
        },
      });
      return answer.ids.map((id) => game.object(id)).filter(Boolean);
    },

    *choosePlayer({ prompt = 'Choose a player', from = null, player = controllerId } = {}) {
      const options = (from ?? game.livePlayers.map((p) => p.id)).map((p) =>
        typeof p === 'string' ? p : p.id
      );
      if (options.length === 1) return game.player(options[0]);
      const answer = yield game.req(Req.CHOOSE_PLAYER, player, {
        prompt,
        options,
        check: (res) => options.includes(res?.id) || { error: 'invalid player' },
      });
      return game.player(answer.id);
    },

    *chooseOption({ prompt = 'Choose one', options, player = controllerId }) {
      const answer = yield game.req(Req.CHOOSE_OPTION, player, {
        prompt,
        options: options.map((o, i) => (typeof o === 'string' ? { id: String(i), label: o } : o)),
        check: (res) => options.some((o, i) => (typeof o === 'string' ? String(i) : o.id) === res?.id) || {
          error: 'invalid option',
        },
      });
      return answer.id;
    },

    *chooseNumber({ prompt = 'Choose a number', min = 0, max = 10, player = controllerId }) {
      const answer = yield game.req(Req.CHOOSE_X, player, {
        prompt,
        min,
        max,
        check: (res) =>
          (Number.isInteger(res?.value) && res.value >= min && res.value <= max) || {
            error: `choose a number between ${min} and ${max}`,
          },
      });
      return answer.value;
    },

    *orderCards({ cards, prompt = 'Choose an order', player = controllerId }) {
      const ids = cards.map((c) => (typeof c === 'string' ? c : c.id));
      if (ids.length <= 1) return ids.map((id) => game.object(id));
      const answer = yield game.req(Req.ORDER_CARDS, player, {
        prompt,
        cards: ids,
        check: (res) => {
          const order = res?.order ?? [];
          if (order.length !== ids.length) return { error: 'order every card' };
          if (!order.every((id) => ids.includes(id))) return { error: 'unknown card' };
          return true;
        },
      });
      return answer.order.map((id) => game.object(id));
    },

    /** The manual-resolve escape hatch for cards we haven't scripted. */
    *manualResolve(text) {
      const answer = yield game.req(Req.MANUAL_RESOLVE, controllerId, {
        prompt: 'This card is not scripted yet -- apply its effect by hand, then confirm.',
        text,
        sourceId: self?.id ?? null,
        check: () => true,
      });
      return answer;
    },
  };

  return ctx;
}

function isStillLegalTarget(game, stackObj, obj) {
  return targetStillLegal(game, stackObj, { type: 'object', id: obj.id });
}
