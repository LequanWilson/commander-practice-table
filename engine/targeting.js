/**
 * Targeting (CR 115), including the protection / hexproof / shroud checks and
 * the "all targets illegal" fizzle rule (CR 608.2b).
 *
 * A card script declares what it targets as a list of specs:
 *
 *   targets: [{ type: 'creature', prompt: 'target creature' }]
 *   targets: [{ type: 'any' }]                       // creature, player, PW, battle
 *   targets: [{ type: 'object', count: 2, filter: (o) => o.isLand }]
 *   targets: [{ type: 'player', upTo: true }]
 */

import { CardType, Req, Zone } from './types.js';
import { Player } from './player.js';

/** Expands the shorthand `type` into a concrete filter. */
function specFilter(spec) {
  if (spec.filter) return spec.filter;
  switch (spec.type) {
    case 'creature':
      return (o) => o.isCreature;
    case 'artifact':
      return (o) => o.is(CardType.ARTIFACT);
    case 'enchantment':
      return (o) => o.is(CardType.ENCHANTMENT);
    case 'land':
      return (o) => o.isLand;
    case 'planeswalker':
      return (o) => o.is(CardType.PLANESWALKER);
    case 'permanent':
      return (o) => o.isPermanent;
    case 'nonland_permanent':
      return (o) => o.isPermanent && !o.isLand;
    case 'creature_or_planeswalker':
      return (o) => o.isCreature || o.is(CardType.PLANESWALKER);
    default:
      return () => true;
  }
}

/** Which kinds of thing a spec can point at. */
function specAccepts(spec) {
  if (spec.accepts) return spec.accepts;
  switch (spec.type) {
    case 'player':
      return ['player'];
    case 'any':
      // "Any target" means creature, player, planeswalker or battle (CR 115.4).
      return ['player', 'object'];
    case 'spell':
      return ['spell'];
    default:
      return ['object'];
  }
}

/**
 * Every legal target for one spec.
 * @returns {Array<{type:string,id:string,label:string}>}
 */
export function legalTargets(game, stackObj, spec) {
  const out = [];
  const accepts = specAccepts(spec);
  const filter = specFilter(spec);
  const ctx = { game, self: stackObj.source, controller: stackObj.controller, stackObject: stackObj };

  if (accepts.includes('player')) {
    for (const player of game.livePlayers) {
      if (spec.playerFilter && !spec.playerFilter(player, ctx)) continue;
      if (!playerTargetable(game, player, stackObj)) continue;
      out.push({ type: 'player', id: player.id, label: player.name });
    }
  }

  if (accepts.includes('object')) {
    const zones = spec.zones ?? [Zone.BATTLEFIELD];
    const pool = [];
    for (const zone of zones) {
      if (zone === Zone.BATTLEFIELD) pool.push(...game.battlefield);
      else for (const p of game.players) pool.push(...(p.zone(zone) ?? []));
    }
    for (const obj of pool) {
      if (spec.type === 'any' && !(obj.isCreature || obj.is(CardType.PLANESWALKER) || obj.is(CardType.BATTLE))) {
        continue;
      }
      let ok = false;
      try {
        ok = filter(obj, ctx);
      } catch (err) {
        game.warn(`target filter threw: ${err.message}`);
      }
      if (!ok) continue;
      if (!objectTargetable(game, obj, stackObj)) continue;
      out.push({ type: 'object', id: obj.id, label: obj.chars.name });
    }
  }

  if (accepts.includes('spell')) {
    for (const s of game.stack) {
      if (s === stackObj) continue;
      if (spec.spellFilter && !spec.spellFilter(s, ctx)) continue;
      if (s.kind !== 'spell' && !spec.allowAbilities) continue;
      out.push({ type: 'spell', id: s.id, label: s.name });
    }
  }

  return out;
}

/** CR 702.11, 702.18, 702.16 -- hexproof, shroud, protection. */
export function objectTargetable(game, obj, stackObj) {
  if (obj.zone !== Zone.BATTLEFIELD && obj.zone !== Zone.GRAVEYARD && obj.zone !== Zone.EXILE) {
    // Cards in hand/library can only be targeted when a spec says so, and those
    // specs pass explicit zones; being here means it's on the battlefield-ish.
  }
  const sourceController = stackObj.controller;
  if (obj.hasKeyword('shroud')) return false;
  if (obj.hasKeyword('hexproof') && sourceController !== obj.controller) return false;
  if (hasProtectionFrom(obj, stackObj, game)) return false;
  if (obj.phasedOut) return false;
  return true;
}

export function playerTargetable(game, player, stackObj) {
  if (player.hasLost) return false;
  if (player.cantBeTargeted) return false;
  if (player.hexproof && stackObj.controller !== player.id) return false;
  return true;
}

/**
 * CR 702.16 -- protection from a quality stops targeting by sources with it.
 * We understand colors, "everything", and common type words.
 */
export function hasProtectionFrom(obj, stackObj, game) {
  const protections = obj.chars.protections ?? [];
  if (protections.length === 0) return false;
  const source = stackObj.card ?? stackObj.source;
  if (!source) return false;

  for (const raw of protections) {
    const quality = String(raw ?? '').toLowerCase();
    if (!quality) continue;
    if (quality === 'everything') return true;
    if (quality === 'all colors' && (source.chars?.colors?.length ?? 0) > 0) return true;

    const colorWords = { white: 'W', blue: 'U', black: 'B', red: 'R', green: 'G' };
    let matched = false;
    for (const word of quality.split(/\s+and\s+|\s+or\s+|,\s*/)) {
      const w = word.trim();
      if (colorWords[w] && source.chars?.colors?.includes(colorWords[w])) matched = true;
      if (w === 'monocolored' && source.chars?.colors?.length === 1) matched = true;
      if (w === 'multicolored' && (source.chars?.colors?.length ?? 0) > 1) matched = true;
      if (w === 'colorless' && (source.chars?.colors?.length ?? 0) === 0) matched = true;
      const asType = w.charAt(0).toUpperCase() + w.slice(1).replace(/s$/, '');
      if (source.chars?.types?.includes(asType)) matched = true;
      if (source.chars?.subtypes?.includes(asType)) matched = true;
      if (quality.startsWith('opponent') && source.controller !== obj.controller) matched = true;
    }
    if (matched) return true;
  }
  return false;
}

/**
 * Walks a stack object's target specs and asks its controller to choose.
 * @returns {Generator<any, boolean>} false if a required target has no legal choice
 */
export function* chooseTargetsFor(game, stackObj) {
  const specs = targetSpecsOf(stackObj);
  if (specs.length === 0) return true;

  stackObj.targets = [];
  const alreadyChosen = new Set();

  for (const [i, spec] of specs.entries()) {
    const count = typeof spec.count === 'function' ? spec.count(stackObj) : (spec.count ?? 1);
    const upTo = Boolean(spec.upTo);
    // CR 115.3 -- a spell can't target the same object twice for one instance.
    const options = legalTargets(game, stackObj, spec).filter((t) => !alreadyChosen.has(key(t)));

    const min = upTo ? 0 : Math.min(count, options.length);
    if (!upTo && options.length < count) {
      // CR 601.2c -- an illegal number of targets means the spell can't be cast.
      if (spec.optional) continue;
      return false;
    }
    if (options.length === 0) {
      if (upTo || spec.optional) continue;
      return false;
    }

    // Only one possibility and it's mandatory: skip the prompt.
    let chosen;
    if (!upTo && options.length === count) {
      chosen = options.map((o) => ({ type: o.type, id: o.id }));
    } else {
      const answer = yield game.req(Req.TARGETS, stackObj.controller, {
        prompt: spec.prompt ?? `Choose ${upTo ? 'up to ' : ''}${count} target${count === 1 ? '' : 's'}`,
        specIndex: i,
        min,
        max: count,
        options,
        sourceId: stackObj.sourceId,
        stackObjectId: stackObj.id,
        check: (res) => {
          const picks = res?.targets ?? [];
          if (picks.length < min || picks.length > count) {
            return { error: `choose ${upTo ? 'up to ' : ''}${count} target(s)` };
          }
          const seen = new Set();
          for (const p of picks) {
            const k = key(p);
            if (seen.has(k)) return { error: 'cannot choose the same target twice' };
            seen.add(k);
            if (!options.some((o) => o.type === p.type && o.id === p.id)) {
              return { error: 'illegal target' };
            }
          }
          return true;
        },
      });
      chosen = answer.targets.map((t) => ({ type: t.type, id: t.id }));
    }

    for (const t of chosen) {
      alreadyChosen.add(key(t));
      stackObj.targets.push({ ...t, specIndex: i });
    }
  }

  if (stackObj.targets.length > 0) {
    game.logEvent(`${stackObj.name} targets ${stackObj.targets.map((t) => describeTarget(game, t)).join(', ')}.`);
    game.emitClient({
      type: 'targets_chosen',
      objectId: stackObj.id,
      sourceId: stackObj.sourceId,
      targets: stackObj.targets,
    });
    yield* fireWardTriggers(game, stackObj);
  }
  return true;
}

function key(t) {
  return `${t.type}:${t.id}`;
}

/**
 * A stack object's target specs. Modal spells compute theirs from the modes
 * that were already chosen, so this may be a function.
 */
export function targetSpecsOf(stackObj) {
  const specs = stackObj.ability?.targets;
  if (typeof specs === 'function') {
    try {
      return specs(stackObj) ?? [];
    } catch {
      return [];
    }
  }
  return specs ?? [];
}

export function describeTarget(game, t) {
  if (t.type === 'player') return game.player(t.id)?.name ?? 'a player';
  if (t.type === 'spell') return game.stack.find((s) => s.id === t.id)?.name ?? 'a spell';
  return game.object(t.id)?.chars.name ?? 'something';
}

/** CR 702.21 -- ward triggers when an opponent targets the permanent. */
function* fireWardTriggers(game, stackObj) {
  for (const t of stackObj.targets) {
    if (t.type !== 'object') continue;
    const obj = game.object(t.id);
    if (!obj?.chars.ward) continue;
    if (obj.controller === stackObj.controller) continue;
    yield* game.emit({
      type: 'warded',
      object: obj,
      stackObject: stackObj,
      ward: obj.chars.ward,
      controller: obj.controller,
    });
  }
}

/** Is this one target still legal (CR 608.2b)? */
export function targetStillLegal(game, stackObj, target) {
  if (target.type === 'player') {
    const player = game.player(target.id);
    return Boolean(player) && playerTargetable(game, player, stackObj);
  }
  if (target.type === 'spell') {
    return game.stack.some((s) => s.id === target.id);
  }
  const obj = game.object(target.id);
  if (!obj) return false;
  const spec = targetSpecsOf(stackObj)[target.specIndex ?? 0];
  const zones = spec?.zones ?? [Zone.BATTLEFIELD];
  if (!zones.includes(obj.zone)) return false;
  if (!objectTargetable(game, obj, stackObj)) return false;
  if (spec) {
    const ctx = { game, self: stackObj.source, controller: stackObj.controller, stackObject: stackObj };
    try {
      if (!specFilter(spec)(obj, ctx)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/** CR 608.2b -- true when *every* target is illegal, so the spell fizzles. */
export function allTargetsIllegal(game, stackObj) {
  if (stackObj.targets.length === 0) return false;
  return stackObj.targets.every((t) => !targetStillLegal(game, stackObj, t));
}

/** Resolves a target entry to the live object or player. */
export function resolveTarget(game, t) {
  if (!t) return null;
  if (t.type === 'player') return game.player(t.id);
  if (t.type === 'spell') return game.stack.find((s) => s.id === t.id) ?? null;
  return game.object(t.id);
}

export { Player };
