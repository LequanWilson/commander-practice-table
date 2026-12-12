/**
 * Casting spells, activating abilities, playing lands (CR 601, 602, 605, 115).
 *
 * Also home to the auto-tap solver, which is what makes the table feel like
 * Arena: you click a spell and the engine works out which lands to tap.
 */

import { CardType, Req, Timing, Zone, Ev, Phase, Step } from './types.js';
import { StackObject } from './object.js';
import {
  parseManaCost,
  resolveCost,
  solvePayment,
  spend,
  hasX,
  openChoices,
  manaValue,
} from './mana.js';
import { chooseTargetsFor, legalTargets } from './targeting.js';
import { decideEntersTapped } from './cards/auto.js';

// ------------------------------------------------------------ cost parsing ---

/**
 * Splits an activation cost string into its mana and symbolic parts.
 * "{1}{T}" -> { mana: '{1}', tap: true }
 */
export function parseActivationCost(cost) {
  const out = { mana: '', tap: false, untap: false, energy: 0 };
  if (!cost) return out;
  const manaParts = [];
  for (const m of String(cost).matchAll(/\{([^}]+)\}/g)) {
    const sym = m[1].toUpperCase();
    if (sym === 'T') out.tap = true;
    else if (sym === 'Q') out.untap = true;
    else if (sym === 'E') out.energy++;
    else manaParts.push(`{${m[1]}}`);
  }
  out.mana = manaParts.join('');
  return out;
}

// --------------------------------------------------------- legal actions ---

/**
 * Everything `playerId` could legally do with priority right now.
 * Used both to drive the UI and to validate what comes back.
 */
export function legalActions(game, playerId) {
  const player = game.player(playerId);
  if (!player || player.hasLost) return [];
  const actions = [];
  const sorceryTiming = canTakeSorceryAction(game, playerId);

  // --- Play a land (CR 305.1, a special action, not a spell) ---
  if (sorceryTiming && player.landsPlayedThisTurn < player.landsPerTurn) {
    for (const obj of player.hand) {
      if (!obj.printed.types.includes(CardType.LAND)) continue;
      actions.push({ type: 'playLand', objectId: obj.id, label: `Play ${obj.chars.name}` });
    }
  }

  // --- Cast a spell from hand ---
  for (const obj of player.hand) {
    const options = castOptionsFor(game, obj, playerId, { sorceryTiming });
    actions.push(...options);
  }

  // --- Cast a commander from the command zone (CR 903.8) ---
  for (const obj of player.command) {
    if (!player.commanderIds.includes(obj.id)) continue;
    actions.push(
      ...castOptionsFor(game, obj, playerId, {
        sorceryTiming,
        fromZone: Zone.COMMAND,
        extraGeneric: player.commanderTax(obj.id),
      })
    );
  }

  // --- Cast from anywhere else a script allows (flashback, adventure, etc.) ---
  for (const zone of [Zone.GRAVEYARD, Zone.EXILE]) {
    for (const obj of player.zone(zone) ?? []) {
      if (!obj.script?.alternateCasts?.length) continue;
      for (const [i, alt] of obj.script.alternateCasts.entries()) {
        if (alt.zone !== zone) continue;
        if (alt.condition && !alt.condition({ game, self: obj, controller: playerId })) continue;
        const timing = alt.timing ?? Timing.SORCERY;
        if (timing === Timing.SORCERY && !sorceryTiming) continue;
        actions.push({
          type: 'castAlternate',
          objectId: obj.id,
          abilityIndex: i,
          label: `${alt.label ?? 'Cast'} ${obj.chars.name}`,
          manaCost: alt.cost ?? obj.chars.manaCost,
        });
      }
    }
  }

  // --- Activated abilities ---
  for (const obj of game.battlefield) {
    if (obj.controller !== playerId) continue;
    actions.push(...activatedActionsFor(game, obj, playerId, sorceryTiming));
  }
  // Abilities that work from other zones (cycling, channel, graveyard abilities).
  for (const zone of [Zone.HAND, Zone.GRAVEYARD, Zone.EXILE, Zone.COMMAND]) {
    for (const obj of player.zone(zone) ?? []) {
      actions.push(...activatedActionsFor(game, obj, playerId, sorceryTiming, zone));
    }
  }

  // --- Special actions (CR 115) ---
  for (const obj of game.battlefield) {
    if (obj.controller !== playerId) continue;
    if (obj.faceDown && obj.script?.morphCost) {
      actions.push({
        type: 'turnFaceUp',
        objectId: obj.id,
        label: `Turn ${obj.chars.name || 'face-down creature'} face up`,
      });
    }
  }

  return actions;
}

/** CR 307.1, 608 -- can this player take a sorcery-speed action? */
export function canTakeSorceryAction(game, playerId) {
  return (
    game.activePlayerId === playerId &&
    (game.phase === Phase.PRECOMBAT_MAIN || game.phase === Phase.POSTCOMBAT_MAIN) &&
    game.step === Step.MAIN &&
    game.stack.length === 0
  );
}

function castOptionsFor(game, obj, playerId, { sorceryTiming, fromZone = Zone.HAND, extraGeneric = 0 }) {
  const out = [];
  const printed = obj.printed;
  // Lands aren't cast; they're played as a special action.
  if (printed.types.includes(CardType.LAND) && obj.faces.length === 1) return out;

  for (const [faceIndex, face] of obj.faces.entries()) {
    if (face.types.includes(CardType.LAND)) continue;
    // Only the front face of a transforming card can be cast (CR 712.6);
    // modal double-faced cards can cast either (CR 712.2).
    const layout = obj.card?.layout;
    if (faceIndex > 0 && !['modal_dfc', 'split', 'adventure'].includes(layout)) continue;

    const instantSpeed =
      face.types.includes(CardType.INSTANT) ||
      face.keywords.includes('flash') ||
      obj.script?.hasFlash;
    if (!instantSpeed && !sorceryTiming) continue;

    const cost = face.manaCost ?? '';
    if (!canAffordAtAll(game, playerId, cost, extraGeneric)) continue;
    // CR 601.2c -- a spell with a target needs a legal one to be cast at all.
    // Offering it anyway meant clicking it, watching the cast rewind, and
    // filling the log with "can't be cast".
    if (!hasLegalTargets(game, playerId, obj, obj.script?.spell)) continue;

    out.push({
      type: 'cast',
      objectId: obj.id,
      faceIndex,
      fromZone,
      extraGeneric,
      manaCost: cost,
      label: `Cast ${face.name}`,
      needsX: hasX(cost),
    });
  }
  return out;
}

function activatedActionsFor(game, obj, playerId, sorceryTiming, zone = Zone.BATTLEFIELD) {
  const out = [];
  const list = obj.script?.activated ?? [];
  for (const [i, ability] of list.entries()) {
    const abilityZones = ability.zones ?? [Zone.BATTLEFIELD];
    if (!abilityZones.includes(zone)) continue;
    if (zone === Zone.BATTLEFIELD && obj.controller !== playerId) continue;
    if (zone !== Zone.BATTLEFIELD && obj.owner !== playerId) continue;
    if (obj.faceDown && !ability.worksFaceDown) continue;
    if (obj.chars.abilitiesRemoved) continue;

    const timing = ability.timing ?? Timing.INSTANT;
    if (timing === Timing.SORCERY && !sorceryTiming) continue;

    // Loyalty abilities: once per turn, sorcery timing (CR 606.3).
    if (ability.loyalty !== undefined) {
      if (!sorceryTiming) continue;
      if (obj.memory.loyaltyUsedTurn === game.turnNumber) continue;
      if (ability.loyalty < 0 && obj.counter('loyalty') < -ability.loyalty) continue;
    }

    const cost = parseActivationCost(ability.cost ?? '');
    if (cost.tap) {
      if (obj.tapped) continue;
      // CR 302.6 -- a creature with summoning sickness can't use {T} abilities.
      if (obj.isCreature && obj.summoningSick) continue;
    }
    if (cost.untap && !obj.tapped) continue;
    if (cost.energy > 0 && game.player(playerId).counter('energy') < cost.energy) continue;

    if (ability.oncePerTurn && obj.memory[`used:${i}`] === game.turnNumber) continue;
    if (ability.condition) {
      let ok = false;
      try {
        ok = ability.condition({ game, self: obj, controller: playerId });
      } catch (err) {
        game.warn(`ability condition threw on ${obj.chars.name}: ${err.message}`);
      }
      if (!ok) continue;
    }
    if (ability.additional && !canPayAdditional(game, playerId, obj, ability.additional)) continue;
    if (!hasLegalTargets(game, playerId, obj, ability)) continue;
    if (!ability.isManaAbility && !canAffordAtAll(game, playerId, cost.mana, 0)) continue;
    // A mana ability still needs its own non-mana costs to be payable.
    if (ability.isManaAbility && cost.mana && !canAffordAtAll(game, playerId, cost.mana, 0)) continue;

    out.push({
      type: 'activate',
      objectId: obj.id,
      abilityIndex: i,
      manaAbility: Boolean(ability.isManaAbility),
      label: `${obj.chars.name}: ${ability.text ?? ability.cost ?? 'ability'}`,
      cost: ability.cost ?? '',
      needsX: hasX(cost.mana),
    });
  }
  return out;
}

/**
 * Can this spell or ability find the targets it requires right now?
 *
 * Modal abilities are exempt: which modes get chosen decides what they target,
 * and that choice hasn't been made yet.
 */
export function hasLegalTargets(game, playerId, obj, ability) {
  const specs = ability?.targets;
  if (!specs || typeof specs === 'function' || specs.length === 0) return true;
  if (ability.modes) return true;

  // A stand-in for the real stack object, which doesn't exist until you cast.
  const probe = {
    controller: playerId,
    source: obj,
    card: obj,
    ability,
    targets: [],
    id: `probe:${obj.id}`,
  };

  for (const spec of specs) {
    if (spec.upTo || spec.optional) continue;
    const needed = typeof spec.count === 'function' ? 1 : (spec.count ?? 1);
    let available = 0;
    try {
      available = legalTargets(game, probe, spec).length;
    } catch (err) {
      game.warn(`target check failed for ${obj.chars.name}: ${err.message}`);
      return true; // never hide a card because our own check threw
    }
    if (available < needed) return false;
  }
  return true;
}

/** Trims an action to what the client needs. */
export function describeAction(action) {
  const { objectId, abilityIndex, type, label, manaCost, needsX, cost, faceIndex, manaAbility } = action;
  return { type, objectId, abilityIndex, label, manaCost, needsX, cost, faceIndex, manaAbility };
}

// --------------------------------------------------------- affordability ---

/**
 * Cheap feasibility test: could the player conceivably pay this mana cost with
 * their pool plus untapped sources? Keeps unaffordable spells out of the UI
 * without running the full solver on every card every priority pass.
 */
export function canAffordAtAll(game, playerId, manaCost, extraGeneric = 0) {
  if (!manaCost && extraGeneric === 0) return true;
  const player = game.player(playerId);
  const sources = manaSources(game, playerId);

  // X costs are always "affordable" (X can be 0).
  const needed = manaValue(manaCost) + extraGeneric;
  let availableTotal = player.manaPool.size;
  for (const s of sources) availableTotal += s.maxProduced;
  if (availableTotal < needed) return false;

  // Colored requirements must be producible.
  const { pips } = resolveCost(manaCost, { x: 0 });
  const producible = new Set(player.manaPool.mana.map((m) => m.color));
  for (const s of sources) for (const c of s.colors) producible.add(c);
  for (const pip of pips) {
    if (pip.kind === 'colorless') {
      if (!producible.has('C')) return false;
      continue;
    }
    if (pip.kind === 'snow') continue; // rare; let the real solver judge
    const colors = pip.colors ?? [];
    if (colors.length && !colors.some((c) => producible.has(c))) return false;
  }
  return true;
}

/**
 * Every mana ability the player could use right now.
 * @returns {Array<{obj, abilityIndex, options: string[][], colors: Set<string>, maxProduced: number}>}
 */
export function manaSources(game, playerId) {
  const out = [];
  const player = game.player(playerId);
  const consider = (obj, zone) => {
    const list = obj.script?.activated ?? [];
    for (const [i, ability] of list.entries()) {
      if (!ability.isManaAbility) continue;
      const zones = ability.zones ?? [Zone.BATTLEFIELD];
      if (!zones.includes(zone)) continue;
      if (obj.chars.abilitiesRemoved) continue;
      const cost = parseActivationCost(ability.cost ?? '');
      if (cost.tap && (obj.tapped || (obj.isCreature && obj.summoningSick))) continue;
      if (cost.untap && !obj.tapped) continue;
      if (cost.energy > 0 && player.counter('energy') < cost.energy) continue;
      if (cost.mana) continue; // filter-lands need the real solver; skip in planning
      if (ability.additional && !canPayAdditional(game, playerId, obj, ability.additional)) continue;
    if (!hasLegalTargets(game, playerId, obj, ability)) continue;
      if (ability.condition) {
        try {
          if (!ability.condition({ game, self: obj, controller: playerId })) continue;
        } catch {
          continue;
        }
      }
      const options = resolveManaOptions(ability, { game, self: obj, controller: playerId });
      if (options.length === 0) continue;
      const colors = new Set(options.flat());
      out.push({
        obj,
        objectId: obj.id,
        abilityIndex: i,
        ability,
        options,
        colors,
        maxProduced: Math.max(...options.map((o) => o.length)),
      });
    }
  };

  for (const obj of game.battlefield) {
    if (obj.controller !== playerId) continue;
    consider(obj, Zone.BATTLEFIELD);
  }
  return out;
}

/** A mana ability declares `produces` as colors, or a function for variable output. */
function resolveManaOptions(ability, ctx) {
  const produces = ability.produces;
  if (!produces) return [];
  const raw = typeof produces === 'function' ? produces(ctx) : produces;
  // Normalize to a list of options, each an array of color letters.
  if (!Array.isArray(raw)) return [];
  if (raw.length === 0) return [];
  if (typeof raw[0] === 'string' && raw[0].length === 1) {
    // ['W','U'] means "choose one of these colors" when `choose` is set,
    // otherwise it means "produce all of them".
    return ability.chooseOne === false ? [raw] : raw.map((c) => [c]);
  }
  return raw.map((o) => (Array.isArray(o) ? o : [o]));
}

/**
 * The auto-tap solver: which mana abilities to activate to pay `manaCost`.
 * @returns {Array<{objectId:string, abilityIndex:number, produce:string[]}>|null}
 */
export function solveAutoTap(game, playerId, manaCost, { x = 0, extraGeneric = 0, exclude = [] } = {}) {
  const player = game.player(playerId);
  const { pips, generic: baseGeneric } = resolveCost(manaCost, { x });
  const generic = baseGeneric + extraGeneric;

  // Mana already floating counts first.
  const pool = player.manaPool.clone();
  const preSolved = solvePayment(pool, '', {});
  void preSolved;

  const sources = manaSources(game, playerId).filter((s) => !exclude.includes(s.objectId));
  const chosen = [];
  const usedSources = new Set();
  let nodes = 0;

  /** Mana currently available: pool contents plus whatever we've decided to tap. */
  const produced = () => [...pool.mana.map((m) => m.color), ...chosen.flatMap((c) => c.produce)];

  const canCoverGeneric = () => {
    const have = produced();
    // Pips are satisfied separately; count leftovers for generic.
    const leftovers = have.length - pips.length;
    let extra = 0;
    for (const s of sources) {
      if (usedSources.has(s.objectId)) continue;
      extra += s.maxProduced;
    }
    return leftovers + extra >= generic;
  };

  const assignPip = (index) => {
    if (++nodes > 200000) return false; // bail rather than hang the server
    if (index >= pips.length) return canCoverGeneric();

    const pip = pips[index];
    const wanted = pipColors(pip);

    // Prefer mana already in the pool.
    const poolMatch = pool.mana.findIndex((m) => !m.__reserved && wanted.includes(m.color));
    if (poolMatch >= 0) {
      pool.mana[poolMatch].__reserved = true;
      if (assignPip(index + 1)) return true;
      pool.mana[poolMatch].__reserved = false;
    }

    // Then tap a source, least flexible first so duals stay open.
    const candidates = sources
      .filter((s) => !usedSources.has(s.objectId) && s.options.some((o) => o.some((c) => wanted.includes(c))))
      .sort((a, b) => a.colors.size - b.colors.size || b.maxProduced - a.maxProduced);

    for (const s of candidates) {
      for (const option of s.options) {
        if (!option.some((c) => wanted.includes(c))) continue;
        usedSources.add(s.objectId);
        chosen.push({ objectId: s.objectId, abilityIndex: s.abilityIndex, produce: option });
        if (assignPip(index + 1)) return true;
        chosen.pop();
        usedSources.delete(s.objectId);
      }
    }
    return false;
  };

  if (!assignPip(0)) {
    for (const m of pool.mana) delete m.__reserved;
    return null;
  }

  // Now cover the generic portion with the cheapest remaining sources.
  let stillNeeded = generic - (produced().length - pips.length);
  const remaining = sources
    .filter((s) => !usedSources.has(s.objectId))
    .sort((a, b) => b.maxProduced - a.maxProduced || a.colors.size - b.colors.size);
  for (const s of remaining) {
    if (stillNeeded <= 0) break;
    const option = s.options.reduce((best, o) => (o.length > best.length ? o : best), s.options[0]);
    chosen.push({ objectId: s.objectId, abilityIndex: s.abilityIndex, produce: option });
    usedSources.add(s.objectId);
    stillNeeded -= option.length;
  }

  for (const m of pool.mana) delete m.__reserved;
  if (stillNeeded > 0) return null;
  return chosen;
}

function pipColors(pip) {
  if (pip.kind === 'colorless') return ['C'];
  if (pip.kind === 'snow') return ['W', 'U', 'B', 'R', 'G', 'C'];
  return pip.colors ?? [];
}

/** Can the player pay non-mana additional costs? */
export function canPayAdditional(game, playerId, self, additional) {
  const player = game.player(playerId);
  for (const cost of additional) {
    switch (cost.type) {
      case 'sacrifice': {
        const candidates = sacrificeCandidates(game, playerId, self, cost);
        if (candidates.length < (cost.count ?? 1)) return false;
        break;
      }
      case 'discard':
        if (player.hand.length < (cost.count ?? 1)) return false;
        break;
      case 'life':
        // You may pay life only if your life total is at least that much (CR 118.4).
        if (player.life < (cost.amount ?? 1)) return false;
        break;
      case 'removeCounter': {
        const target = cost.from === 'self' ? self : null;
        if (target && target.counter(cost.counterType ?? '+1/+1') < (cost.count ?? 1)) return false;
        break;
      }
      case 'tapOther': {
        const n = game.battlefield.filter(
          (o) => o.controller === playerId && !o.tapped && o !== self && (!cost.filter || cost.filter(o))
        ).length;
        if (n < (cost.count ?? 1)) return false;
        break;
      }
      case 'exileFromGraveyard':
        if (player.graveyard.length < (cost.count ?? 1)) return false;
        break;
      case 'returnToHand': {
        const n = game.battlefield.filter(
          (o) => o.controller === playerId && (!cost.filter || cost.filter(o))
        ).length;
        if (n < (cost.count ?? 1)) return false;
        break;
      }
      case 'energy':
        if (player.counter('energy') < (cost.amount ?? 1)) return false;
        break;
      default:
        break;
    }
  }
  return true;
}

function sacrificeCandidates(game, playerId, self, cost) {
  return game.battlefield.filter((o) => {
    if (o.controller !== playerId) return false;
    if (cost.excludeSelf && o === self) return false;
    if (cost.self) return o === self;
    if (cost.filter) {
      try {
        return cost.filter(o, { game, self });
      } catch {
        return false;
      }
    }
    return true;
  });
}

// ------------------------------------------------------------ performing ---

/** Routes a validated priority action to its handler. */
export function* performAction(game, playerId, action) {
  switch (action.type) {
    case 'playLand':
      yield* playLand(game, playerId, action);
      break;
    case 'cast':
      yield* castSpell(game, playerId, action);
      break;
    case 'castAlternate':
      yield* castSpell(game, playerId, { ...action, alternate: true });
      break;
    case 'activate':
      yield* activateAbility(game, playerId, action);
      break;
    case 'turnFaceUp':
      yield* turnFaceUp(game, playerId, action);
      break;
    default:
      game.warn(`unknown action type: ${action.type}`);
  }
}

/** CR 305 -- playing a land uses no stack and can't be responded to. */
export function* playLand(game, playerId, action) {
  const player = game.player(playerId);
  const obj = game.object(action.objectId);
  if (!obj || obj.zone !== Zone.HAND) return;

  // An MDFC land face is chosen here.
  if (action.faceIndex !== undefined && action.faceIndex !== obj.faceIndex) {
    obj.faceIndex = action.faceIndex;
  }
  player.landsPlayedThisTurn++;
  game.logEvent(`${player.name} plays ${obj.chars.name}.`);
  obj.zone = Zone.HAND;
  const entersTapped = yield* decideEntersTapped(game, playerId, obj);
  yield* game.move(obj, Zone.BATTLEFIELD, { cause: 'play_land', tapped: entersTapped });
  game.emitClient({ type: 'land_played', objectId: obj.id, player: playerId });
}

/** CR 601 -- the full casting process, in rules order. */
export function* castSpell(game, playerId, action) {
  const player = game.player(playerId);
  const obj = game.object(action.objectId);
  if (!obj) return;

  const fromZone = obj.zone;
  const faceIndex = action.faceIndex ?? 0;
  const face = obj.faces[faceIndex] ?? obj.printed;
  const script = obj.script;

  // 601.2a -- the card moves to the stack. This bypasses game.move() because a
  // spell on the stack isn't in a player-owned zone and must not fire the
  // zone-change triggers that moving to a real zone would.
  const previousZone = obj.zone;
  removeFromZone(game, obj, previousZone);
  obj.zone = Zone.STACK;
  obj.faceIndex = faceIndex;
  game.touch();

  const stackObj = new StackObject({
    kind: 'spell',
    source: obj,
    controller: playerId,
    card: obj,
    ability: script?.spell ?? { effect: null },
  });
  stackObj.fromZone = previousZone;
  stackObj.faceIndex = faceIndex;
  stackObj.timestamp = game.nextTimestamp();
  // Permanent spells resolve onto the battlefield, not the graveyard.
  stackObj.replacementZone = face.types.some((t) =>
    [CardType.CREATURE, CardType.ARTIFACT, CardType.ENCHANTMENT, CardType.LAND, CardType.PLANESWALKER, CardType.BATTLE].includes(t)
  )
    ? null
    : Zone.GRAVEYARD;
  game.stack.push(stackObj);
  game.emitClient({ type: 'stack_push', object: stackObj.view() });

  // 601.2b -- choose modes, then X.
  if (script?.spell?.modes) {
    const picked = yield* chooseModes(game, stackObj, script.spell.modes);
    stackObj.modes = picked;
  }

  const costString = action.alternate
    ? obj.script.alternateCasts[action.abilityIndex].cost ?? face.manaCost
    : face.manaCost ?? '';
  const extraGeneric = action.extraGeneric ?? 0;

  if (hasX(costString)) {
    const max = maxAffordableX(game, playerId, costString, extraGeneric);
    const answer = yield game.req(Req.CHOOSE_X, playerId, {
      prompt: `Choose a value for X (you can pay up to ${max})`,
      min: 0,
      max,
      sourceId: obj.id,
      check: (res) =>
        (Number.isInteger(res?.value) && res.value >= 0 && res.value <= max) || {
          error: `X must be between 0 and ${max}`,
        },
    });
    stackObj.x = answer.value;
  }

  // 601.2c -- choose targets.
  const targetsOk = yield* chooseTargetsFor(game, stackObj);
  if (!targetsOk) {
    // The cast is rewound (CR 601.2c): the card goes back where it came from.
    game.stack = game.stack.filter((s) => s !== stackObj);
    obj.zone = Zone.STACK;
    yield* game.move(obj, previousZone, { cause: 'cast_rewound' });
    game.logEvent(`${obj.chars.name} can't be cast: no legal targets.`);
    return;
  }

  // 601.2f-h -- determine total cost and pay it.
  const paid = yield* payCosts(game, playerId, {
    manaCost: costString,
    x: stackObj.x,
    extraGeneric,
    additional: script?.spell?.additional ?? [],
    self: obj,
    stackObj,
    label: `cast ${face.name}`,
  });
  if (!paid) {
    game.stack = game.stack.filter((s) => s !== stackObj);
    obj.zone = Zone.STACK;
    yield* game.move(obj, previousZone, { cause: 'cast_rewound' });
    game.logEvent(`${player.name} can't pay for ${obj.chars.name}; the cast is rewound.`);
    return;
  }

  // Commander tax goes up each time it's cast from the command zone (CR 903.8).
  if (previousZone === Zone.COMMAND && player.commanderIds.includes(obj.id)) {
    player.commanderCasts[obj.id] = (player.commanderCasts[obj.id] ?? 0) + 1;
  }

  player.spellsCastThisTurn++;
  game.logEvent(`${player.name} casts ${face.name}.`, { sourceId: obj.id });
  game.emitClient({ type: 'cast', objectId: obj.id, player: playerId, stackObjectId: stackObj.id });
  game.touch();

  // 601.2i -- the spell becomes cast; triggers fire now.
  yield* game.emit({
    type: Ev.CAST,
    stackObject: stackObj,
    object: obj,
    controller: playerId,
    fromZone,
    manaValue: manaValue(costString) + stackObj.x,
    types: face.types,
  });
}

/** CR 602 -- activating an activated ability. */
export function* activateAbility(game, playerId, action) {
  const obj = game.object(action.objectId);
  if (!obj) return;
  const ability = obj.script?.activated?.[action.abilityIndex];
  if (!ability) return;
  const player = game.player(playerId);
  const cost = parseActivationCost(ability.cost ?? '');

  // Mana abilities don't use the stack and resolve immediately (CR 605.3a).
  if (ability.isManaAbility) {
    const ok = yield* payActivationCost(game, playerId, obj, ability, cost, action);
    if (!ok) return;
    yield* runManaAbility(game, playerId, obj, ability, action);
    return;
  }

  const stackObj = new StackObject({
    kind: 'activated',
    source: obj,
    controller: playerId,
    ability,
    description: ability.text ?? '',
  });
  stackObj.timestamp = game.nextTimestamp();
  game.stack.push(stackObj);
  game.emitClient({ type: 'stack_push', object: stackObj.view() });

  if (ability.modes) stackObj.modes = yield* chooseModes(game, stackObj, ability.modes);

  if (hasX(cost.mana)) {
    const max = maxAffordableX(game, playerId, cost.mana, 0);
    const answer = yield game.req(Req.CHOOSE_X, playerId, {
      prompt: `Choose a value for X (up to ${max})`,
      min: 0,
      max,
      sourceId: obj.id,
      check: (res) => (Number.isInteger(res?.value) && res.value >= 0 && res.value <= max) || { error: 'invalid X' },
    });
    stackObj.x = answer.value;
  }

  const targetsOk = yield* chooseTargetsFor(game, stackObj);
  if (!targetsOk) {
    game.stack = game.stack.filter((s) => s !== stackObj);
    game.logEvent(`${obj.chars.name}'s ability can't be activated: no legal targets.`);
    return;
  }

  const ok = yield* payActivationCost(game, playerId, obj, ability, cost, action, stackObj);
  if (!ok) {
    game.stack = game.stack.filter((s) => s !== stackObj);
    return;
  }

  if (ability.oncePerTurn) obj.memory[`used:${action.abilityIndex}`] = game.turnNumber;
  if (ability.loyalty !== undefined) obj.memory.loyaltyUsedTurn = game.turnNumber;

  game.logEvent(`${player.name} activates ${obj.chars.name}'s ability.`, { sourceId: obj.id });
  game.emitClient({ type: 'activate', objectId: obj.id, player: playerId, stackObjectId: stackObj.id });
  game.touch();
  yield* game.emit({
    type: Ev.ABILITY_ACTIVATED,
    stackObject: stackObj,
    object: obj,
    controller: playerId,
  });
}

function* payActivationCost(game, playerId, obj, ability, cost, action, stackObj = null) {
  const player = game.player(playerId);

  // Loyalty abilities put or remove loyalty counters as a cost (CR 606.3).
  if (ability.loyalty !== undefined) {
    if (ability.loyalty > 0) obj.addCounters('loyalty', ability.loyalty);
    else if (ability.loyalty < 0) {
      if (obj.counter('loyalty') < -ability.loyalty) return false;
      obj.removeCounters('loyalty', -ability.loyalty);
    }
    game.touch();
  }

  if (cost.tap) {
    if (obj.tapped) return false;
    game.tap(obj);
  }
  if (cost.untap) {
    if (!obj.tapped) return false;
    game.untap(obj);
  }
  if (cost.energy > 0) {
    if (player.counter('energy') < cost.energy) return false;
    player.addCounters('energy', -cost.energy);
  }

  return yield* payCosts(game, playerId, {
    manaCost: cost.mana,
    x: stackObj?.x ?? 0,
    additional: ability.additional ?? [],
    self: obj,
    stackObj,
    label: `activate ${obj.chars.name}`,
  });
}

/** CR 605.3 -- a mana ability resolves immediately without using the stack. */
function* runManaAbility(game, playerId, obj, ability, action) {
  const ctx = {
    game,
    self: obj,
    controller: playerId,
    controllerId: playerId,
    you: game.player(playerId),
    addMana: (color, opts) => game.addMana(game.player(playerId), color, opts),
    log: (t) => game.logEvent(t, { sourceId: obj.id }),
  };

  // When the ability can make several colors, the chosen one comes from the
  // action (the auto-tapper picks) or from a prompt.
  let produce = action.produce ?? null;
  const options = resolveManaOptions(ability, ctx);
  if (!produce && options.length > 1) {
    const answer = yield game.req(Req.CHOOSE_OPTION, playerId, {
      prompt: `${obj.chars.name}: choose which mana to add`,
      options: options.map((o, i) => ({ id: String(i), label: o.join('') })),
      sourceId: obj.id,
      check: (res) => options.some((_, i) => String(i) === res?.id) || { error: 'invalid option' },
    });
    produce = options[Number(answer.id)];
  }
  produce ??= options[0] ?? [];

  if (ability.effect) {
    const gen = ability.effect(ctx);
    if (gen && typeof gen.next === 'function') yield* gen;
  } else {
    for (const color of produce) {
      game.addMana(game.player(playerId), color, { sourceId: obj.id, snow: obj.hasSupertype('Snow') });
    }
  }
  game.logEvent(`${game.player(playerId).name} taps ${obj.chars.name} for ${produce.join('') || 'mana'}.`, {
    sourceId: obj.id,
  });
  yield* game.emit({ type: Ev.ABILITY_ACTIVATED, object: obj, controller: playerId, mana: true });
}

/**
 * Pays a total cost: additional costs first (they can need choices), then mana.
 * @returns {Generator<any, boolean>}
 */
export function* payCosts(game, playerId, { manaCost, x = 0, extraGeneric = 0, additional = [], self, stackObj, label }) {
  const player = game.player(playerId);

  for (const cost of additional) {
    const ok = yield* payAdditionalCost(game, playerId, self, cost, stackObj);
    if (!ok) return false;
  }

  const needsMana = Boolean(manaCost) || extraGeneric > 0 || x > 0;
  if (!needsMana) return true;

  // Hybrid and phyrexian pips need a decision before we can solve the cost.
  const choices = openChoices(manaCost);
  const hybridChoices = {};
  const lifeForPhyrexian = new Set();
  for (const { index, symbol } of choices) {
    const options = [];
    for (const c of symbol.colors) options.push({ id: c, label: `{${c}}` });
    if (symbol.generic !== undefined) options.push({ id: 'generic', label: `{${symbol.generic}}` });
    if (symbol.phyrexian && player.life > 2) options.push({ id: 'life', label: 'Pay 2 life' });
    if (options.length === 1) {
      hybridChoices[index] = options[0].id;
      continue;
    }
    const answer = yield game.req(Req.CHOOSE_OPTION, playerId, {
      prompt: `Choose how to pay this cost (${label})`,
      options,
      sourceId: self?.id ?? null,
      check: (res) => options.some((o) => o.id === res?.id) || { error: 'invalid choice' },
    });
    if (answer.id === 'life') lifeForPhyrexian.add(index);
    else hybridChoices[index] = answer.id;
  }

  const resolved = resolveCost(manaCost, { x, hybridChoices, lifeForPhyrexian });
  const totalGeneric = resolved.generic + extraGeneric;
  const effectiveCost =
    (totalGeneric > 0 ? `{${totalGeneric}}` : '') +
    resolved.pips.map((p) => `{${p.colors ? p.colors.join('/') : p.kind === 'colorless' ? 'C' : 'S'}}`).join('');

  if (resolved.life > 0) {
    yield* game.changeLife(player, -resolved.life, self);
  }

  // Already enough floating mana?
  let solution = solvePayment(player.manaPool, effectiveCost, { ctx: { stackObj, self } });

  if (!solution) {
    const plan = solveAutoTap(game, playerId, effectiveCost, {});
    const answer = yield game.req(Req.PAY_MANA, playerId, {
      prompt: `Pay ${effectiveCost} to ${label}`,
      cost: effectiveCost,
      pool: player.manaPool.toJSON(),
      autoTapPlan: plan,
      canAutoTap: Boolean(plan),
      sources: manaSources(game, playerId).map((s) => ({
        objectId: s.objectId,
        abilityIndex: s.abilityIndex,
        name: s.obj.chars.name,
        options: s.options,
      })),
      sourceId: self?.id ?? null,
      check: (res) => {
        if (res?.cancel) return true;
        if (res?.auto) return plan ? true : { error: 'cannot auto-tap for this cost' };
        if (Array.isArray(res?.taps)) return true;
        return { error: 'expected { auto: true } or { taps: [...] } or { cancel: true }' };
      },
    });

    if (answer.cancel) return false;

    const taps = answer.auto ? plan : answer.taps;
    for (const tap of taps ?? []) {
      const sourceObj = game.object(tap.objectId);
      const ability = sourceObj?.script?.activated?.[tap.abilityIndex];
      if (!sourceObj || !ability?.isManaAbility) continue;
      const tapCost = parseActivationCost(ability.cost ?? '');
      const ok = yield* payActivationCost(game, playerId, sourceObj, ability, tapCost, tap);
      if (!ok) continue;
      yield* runManaAbility(game, playerId, sourceObj, ability, tap);
    }

    solution = solvePayment(player.manaPool, effectiveCost, { ctx: { stackObj, self } });
    if (!solution) {
      game.logEvent(`${player.name} could not produce ${effectiveCost}.`);
      return false;
    }
  }

  const spent = spend(player.manaPool, solution.spend);
  if (stackObj) stackObj.manaSpent = spent;
  game.touch();
  yield* game.emit({ type: Ev.MANA_SPENT, player: playerId, mana: spent, stackObject: stackObj });
  return true;
}

function* payAdditionalCost(game, playerId, self, cost, stackObj) {
  const player = game.player(playerId);
  switch (cost.type) {
    case 'sacrifice': {
      const candidates = sacrificeCandidates(game, playerId, self, cost);
      const n = cost.count ?? 1;
      if (candidates.length < n) return false;
      let chosen = candidates;
      if (candidates.length > n) {
        const answer = yield game.req(Req.CHOOSE_CARDS, playerId, {
          prompt: cost.prompt ?? `Sacrifice ${n} permanent(s)`,
          from: candidates.map((o) => o.id),
          min: n,
          max: n,
          reason: 'sacrifice_cost',
          check: (res) =>
            (res?.ids?.length === n && res.ids.every((id) => candidates.some((o) => o.id === id))) || {
              error: `choose ${n} to sacrifice`,
            },
        });
        chosen = answer.ids.map((id) => game.object(id));
      }
      for (const obj of chosen) yield* game.sacrifice(obj, 'cost');
      return true;
    }
    case 'discard': {
      const n = cost.count ?? 1;
      if (player.hand.length < n) return false;
      const answer = yield game.req(Req.CHOOSE_CARDS, playerId, {
        prompt: cost.prompt ?? `Discard ${n} card(s)`,
        from: player.hand.map((o) => o.id),
        min: n,
        max: n,
        reason: 'discard_cost',
        check: (res) =>
          (res?.ids?.length === n && res.ids.every((id) => player.hand.some((o) => o.id === id))) || {
            error: `choose ${n} to discard`,
          },
      });
      for (const id of answer.ids) {
        const obj = game.object(id);
        if (!obj) continue;
        yield* game.move(obj, Zone.GRAVEYARD, { cause: 'discard' });
        yield* game.emit({ type: Ev.DISCARDS, player: playerId, object: obj });
      }
      return true;
    }
    case 'life': {
      const amount = typeof cost.amount === 'function' ? cost.amount({ game, self }) : cost.amount ?? 1;
      if (player.life < amount) return false;
      yield* game.changeLife(player, -amount, self);
      return true;
    }
    case 'removeCounter': {
      const target = cost.from === 'self' ? self : self;
      const n = cost.count ?? 1;
      const type = cost.counterType ?? '+1/+1';
      if (target.counter(type) < n) return false;
      yield* game.removeCounters(target, type, n);
      return true;
    }
    case 'tapOther': {
      const n = cost.count ?? 1;
      const candidates = game.battlefield.filter(
        (o) => o.controller === playerId && !o.tapped && o !== self && (!cost.filter || cost.filter(o))
      );
      if (candidates.length < n) return false;
      const answer = yield game.req(Req.CHOOSE_CARDS, playerId, {
        prompt: cost.prompt ?? `Tap ${n} untapped creature(s) you control`,
        from: candidates.map((o) => o.id),
        min: n,
        max: n,
        reason: 'tap_cost',
        check: (res) => res?.ids?.length === n || { error: `choose ${n}` },
      });
      for (const id of answer.ids) {
        const obj = game.object(id);
        if (obj) game.tap(obj);
      }
      return true;
    }
    case 'energy': {
      const amount = cost.amount ?? 1;
      if (player.counter('energy') < amount) return false;
      player.addCounters('energy', -amount);
      game.touch();
      return true;
    }
    case 'exileFromGraveyard': {
      const n = cost.count ?? 1;
      const candidates = player.graveyard.filter((o) => !cost.filter || cost.filter(o));
      if (candidates.length < n) return false;
      const answer = yield game.req(Req.CHOOSE_CARDS, playerId, {
        prompt: cost.prompt ?? `Exile ${n} card(s) from your graveyard`,
        from: candidates.map((o) => o.id),
        min: n,
        max: n,
        reason: 'exile_cost',
        check: (res) => res?.ids?.length === n || { error: `choose ${n}` },
      });
      for (const id of answer.ids) {
        const obj = game.object(id);
        if (obj) yield* game.exile(obj, 'cost');
      }
      return true;
    }
    case 'returnToHand': {
      const n = cost.count ?? 1;
      const candidates = game.battlefield.filter(
        (o) => o.controller === playerId && (!cost.filter || cost.filter(o))
      );
      if (candidates.length < n) return false;
      const answer = yield game.req(Req.CHOOSE_CARDS, playerId, {
        prompt: cost.prompt ?? `Return ${n} permanent(s) you control to your hand`,
        from: candidates.map((o) => o.id),
        min: n,
        max: n,
        reason: 'return_cost',
        check: (res) => res?.ids?.length === n || { error: `choose ${n}` },
      });
      for (const id of answer.ids) {
        const obj = game.object(id);
        if (obj) yield* game.bounce(obj, 'cost');
      }
      return true;
    }
    case 'custom':
      if (cost.pay) {
        const gen = cost.pay({ game, self, controllerId: playerId, stackObj });
        if (gen && typeof gen.next === 'function') return (yield* gen) !== false;
      }
      return true;
    default:
      game.warn(`unknown additional cost type: ${cost.type}`);
      return true;
  }
}

/** The largest X the player could pay for right now. */
function maxAffordableX(game, playerId, manaCost, extraGeneric) {
  const player = game.player(playerId);
  let available = player.manaPool.size;
  for (const s of manaSources(game, playerId)) available += s.maxProduced;
  const fixed = manaValue(manaCost) + extraGeneric;
  return Math.max(0, available - fixed);
}

export function* chooseModes(game, stackObj, modeSpec) {
  const modes = typeof modeSpec.options === 'function' ? modeSpec.options(stackObj) : modeSpec.options;
  const count = modeSpec.count ?? 1;
  const upTo = Boolean(modeSpec.upTo);
  const answer = yield game.req(Req.CHOOSE_MODE, stackObj.controller, {
    prompt: modeSpec.prompt ?? `Choose ${upTo ? 'up to ' : ''}${count} mode${count === 1 ? '' : 's'}`,
    options: modes.map((m, i) => ({ id: String(i), label: m.label ?? m.text ?? `Mode ${i + 1}` })),
    min: upTo ? 0 : count,
    max: count,
    allowRepeats: Boolean(modeSpec.allowRepeats),
    sourceId: stackObj.sourceId,
    check: (res) => {
      const ids = res?.ids ?? [];
      if (ids.length < (upTo ? 0 : count) || ids.length > count) return { error: 'wrong number of modes' };
      if (!ids.every((id) => modes[Number(id)])) return { error: 'unknown mode' };
      if (!modeSpec.allowRepeats && new Set(ids).size !== ids.length) return { error: 'cannot repeat a mode' };
      return true;
    },
  });
  return answer.ids.map((id) => ({ index: Number(id), ...modes[Number(id)] }));
}

/** CR 701.28 -- turning a face-down permanent face up is a special action. */
function* turnFaceUp(game, playerId, action) {
  const obj = game.object(action.objectId);
  if (!obj?.faceDown) return;
  const cost = parseActivationCost(obj.script.morphCost ?? '');
  const paid = yield* payCosts(game, playerId, {
    manaCost: cost.mana,
    self: obj,
    label: `turn ${obj.chars.name} face up`,
  });
  if (!paid) return;
  obj.faceDown = false;
  game.touch();
  game.logEvent(`${game.player(playerId).name} turns ${obj.chars.name} face up.`);
  yield* game.emit({ type: Ev.TRANSFORMED, object: obj, faceUp: true });
}

function removeFromZone(game, obj, zone) {
  if (zone === Zone.BATTLEFIELD) {
    game.battlefield = game.battlefield.filter((o) => o !== obj);
    return;
  }
  const owner = game.player(obj.owner);
  const arr = owner?.zone(zone);
  if (arr) {
    const i = arr.indexOf(obj);
    if (i >= 0) arr.splice(i, 1);
  }
}
