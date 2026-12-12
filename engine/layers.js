/**
 * Continuous effects and the layer system (CR 613).
 *
 * Every object's current characteristics are *derived*: we reset to printed
 * values, collect every continuous effect that applies, sort them by layer and
 * then timestamp, and apply them in that order. Nothing caches a modified
 * characteristic across a state change, which is what keeps "Humility plus a
 * lord" style interactions honest.
 *
 * Known simplification: CR 613.8 dependency reordering is not implemented.
 * Effects apply in strict timestamp order within a layer. This differs from
 * paper rules only in a handful of famous corner cases (e.g. Opalescence +
 * Humility, Blood Moon + Urborg), and the engine logs a warning when it detects
 * two effects in the same layer where one modifies what the other depends on.
 */

import { Layer, Zone, CardType, Duration } from './types.js';
import { ptNumber } from './object.js';

/** Zones where an object's static abilities function by default. */
const DEFAULT_STATIC_ZONES = [Zone.BATTLEFIELD];

/**
 * Collects every continuous effect currently in force.
 * @param {import('./game.js').Game} game
 */
export function collectEffects(game) {
  const effects = [];

  // 1. Static abilities of objects, mostly from the battlefield.
  for (const obj of game.allObjects()) {
    const script = obj.script;
    if (!script?.static?.length) continue;
    for (const sa of script.static) {
      const zones = sa.zones ?? DEFAULT_STATIC_ZONES;
      if (!zones.includes(obj.zone)) continue;
      if (obj.phasedOut) continue;
      // Face-down permanents have no abilities from their printed text.
      if (obj.faceDown && !sa.worksFaceDown) continue;
      const ctx = { game, self: obj, controller: obj.controller, effect: sa };
      if (sa.condition && !sa.condition(ctx)) continue;
      effects.push({
        id: `${obj.id}:${sa.key ?? effects.length}`,
        layer: sa.layer ?? Layer.RULES,
        timestamp: sa.timestamp ?? obj.timestamp,
        source: obj,
        sourceId: obj.id,
        controller: obj.controller,
        affects: sa.affects,
        apply: sa.apply,
        applyGlobal: sa.applyGlobal,
        text: sa.text,
      });
    }
  }

  // 2. Floating effects from resolved spells/abilities ("until end of turn").
  for (const fx of game.continuousEffects) {
    if (fx.expired) continue;
    const ctx = { game, self: fx.source, controller: fx.controller, effect: fx };
    if (fx.condition && !fx.condition(ctx)) continue;
    effects.push(fx);
  }

  effects.sort((a, b) => a.layer - b.layer || a.timestamp - b.timestamp || cmpId(a.id, b.id));
  return effects;
}

function cmpId(a, b) {
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
}

/**
 * Recomputes `chars` for every object, and resets derived per-player values.
 * Call after any state mutation; the Game does this automatically.
 */
export function recompute(game) {
  const objects = [...game.allObjects()];

  // --- Reset to printed values ---
  for (const obj of objects) {
    const printed = obj.printed;
    obj.chars = {
      ...printed,
      colors: [...printed.colors],
      supertypes: [...printed.supertypes],
      types: [...printed.types],
      subtypes: [...printed.subtypes],
      keywords: [...printed.keywords],
      keywordArgs: printed.keywordArgs.map((k) => ({ ...k })),
      // Scratch space effects can write to.
      cantAttack: false,
      cantBlock: false,
      cantBeBlocked: false,
      mustAttack: false,
      attacksEachCombatIfAble: false,
      protections: printed.keywordArgs.filter((k) => k.keyword === 'protection').map((k) => k.arg),
      ptSwitched: false,
      ward: printed.keywordArgs.find((k) => k.keyword === 'ward')?.arg ?? null,
      canBlockAdditional: 0,
      extraCombatDamage: 0,
    };
    // Face-down permanents are 2/2 colorless nameless creatures (CR 708.2).
    if (obj.faceDown && obj.zone === Zone.BATTLEFIELD) {
      Object.assign(obj.chars, {
        name: '',
        manaCost: '',
        manaValue: 0,
        colors: [],
        typeLine: 'Creature',
        supertypes: [],
        types: [CardType.CREATURE],
        subtypes: [],
        oracleText: '',
        power: 2,
        toughness: 2,
        keywords: [],
        keywordArgs: [],
        protections: [],
      });
    }
    obj.controller = obj.controllerOverride ?? obj.owner;
  }

  for (const player of game.players) player.resetDerived();

  // --- Apply effects, layer by layer ---
  const effects = collectEffects(game);
  for (const fx of effects) {
    const ctx = { game, self: fx.source, controller: fx.controller, effect: fx };
    if (fx.applyGlobal) {
      try {
        fx.applyGlobal(ctx);
      } catch (err) {
        game.warn(`global effect from ${fx.sourceId} failed: ${err.message}`);
      }
    }
    if (!fx.apply) continue;
    for (const obj of objects) {
      if (fx.affects && !safe(game, fx, () => fx.affects(obj, ctx))) continue;
      if (!fx.affects && obj.id !== fx.sourceId) continue; // self-only by default
      safe(game, fx, () => fx.apply(obj, ctx));
    }
  }

  // --- Counters that change P/T, applied in layer 7d order (CR 613.4d) ---
  for (const obj of objects) {
    if (obj.zone !== Zone.BATTLEFIELD) continue;
    applyCounterPT(obj);
    if (obj.chars.ptSwitched) {
      const p = obj.chars.power;
      obj.chars.power = obj.chars.toughness;
      obj.chars.toughness = p;
    }
    // Keep the keyword list unique after all the granting.
    obj.chars.keywords = [...new Set(obj.chars.keywords)];
  }

  // Loyalty and defense live as counters (CR 306.5b, 310.4).
  for (const obj of objects) {
    if (obj.zone !== Zone.BATTLEFIELD) continue;
    if (obj.is(CardType.PLANESWALKER)) obj.chars.loyaltyCounters = obj.counter('loyalty');
    if (obj.is(CardType.BATTLE)) obj.chars.defenseCounters = obj.counter('defense');
  }
}

/** +1/+1 and -1/-1 counters; other counter types are handled by card scripts. */
function applyCounterPT(obj) {
  const plus = obj.counter('+1/+1');
  const minus = obj.counter('-1/-1');
  if (!plus && !minus) return;
  if (obj.chars.power === null && obj.chars.toughness === null) return;
  obj.chars.power = ptNumber(obj.chars.power) + plus - minus;
  obj.chars.toughness = ptNumber(obj.chars.toughness) + plus - minus;
}

function safe(game, fx, fn) {
  try {
    return fn();
  } catch (err) {
    game.warn(`effect from ${fx.sourceId} threw: ${err.message}`);
    return false;
  }
}

/** Helpers card scripts use to build continuous effects. */
export const fx = {
  /**
   * A pump/anthem style effect.
   * @param {object} opts
   */
  modifyPT(opts) {
    const { power = 0, toughness = 0 } = opts;
    return {
      layer: Layer.PT_MODIFY,
      ...opts,
      apply(obj, ctx) {
        if (obj.chars.power === null && obj.chars.toughness === null) return;
        const p = typeof power === 'function' ? power(obj, ctx) : power;
        const t = typeof toughness === 'function' ? toughness(obj, ctx) : toughness;
        obj.chars.power = ptNumber(obj.chars.power) + p;
        obj.chars.toughness = ptNumber(obj.chars.toughness) + t;
      },
    };
  },

  /** Sets base P/T, e.g. "becomes a 4/4". */
  setPT(opts) {
    const { power, toughness } = opts;
    return {
      layer: Layer.PT_SET,
      ...opts,
      apply(obj, ctx) {
        obj.chars.power = typeof power === 'function' ? power(obj, ctx) : power;
        obj.chars.toughness = typeof toughness === 'function' ? toughness(obj, ctx) : toughness;
      },
    };
  },

  /** Grants keyword abilities. */
  grantKeywords(keywords, opts = {}) {
    const list = (Array.isArray(keywords) ? keywords : [keywords]).map((k) => k.toLowerCase());
    return {
      layer: Layer.ABILITY,
      ...opts,
      apply(obj) {
        for (const k of list) {
          obj.chars.keywords.push(k);
          obj.chars.keywordArgs.push({ keyword: k });
        }
      },
    };
  },

  /** Removes all abilities (Humility, Merfolk Trickster). */
  loseAbilities(opts = {}) {
    return {
      layer: Layer.ABILITY,
      ...opts,
      apply(obj) {
        obj.chars.keywords = [];
        obj.chars.keywordArgs = [];
        obj.chars.oracleText = '';
        obj.chars.abilitiesRemoved = true;
      },
    };
  },

  /** Adds types/subtypes, e.g. "becomes an artifact creature". */
  addTypes({ types = [], subtypes = [], supertypes = [], replaceSubtypes = false, ...opts }) {
    return {
      layer: Layer.TYPE,
      ...opts,
      apply(obj) {
        for (const t of types) if (!obj.chars.types.includes(t)) obj.chars.types.push(t);
        for (const t of supertypes) if (!obj.chars.supertypes.includes(t)) obj.chars.supertypes.push(t);
        if (replaceSubtypes) obj.chars.subtypes = [...subtypes];
        else for (const t of subtypes) if (!obj.chars.subtypes.includes(t)) obj.chars.subtypes.push(t);
        obj.chars.typeLine = renderTypeLine(obj.chars);
      },
    };
  },

  /** Changes color. */
  setColors(colors, opts = {}) {
    return {
      layer: Layer.COLOR,
      ...opts,
      apply(obj) {
        obj.chars.colors = [...colors];
      },
    };
  },

  /** Takes control of a permanent (CR 613.1b). */
  gainControl(playerId, opts = {}) {
    return {
      layer: Layer.CONTROL,
      ...opts,
      apply(obj) {
        obj.controller = typeof playerId === 'function' ? playerId(obj) : playerId;
      },
    };
  },

  /** A rules-level effect with no characteristic change (cost reduction, restrictions). */
  rule(applyGlobal, opts = {}) {
    return { layer: Layer.RULES, applyGlobal, ...opts };
  },
};

export function renderTypeLine(chars) {
  const left = [...chars.supertypes, ...chars.types].join(' ');
  return chars.subtypes.length ? `${left} — ${chars.subtypes.join(' ')}` : left;
}

/**
 * Registers a floating continuous effect with a duration (CR 611.2).
 * @param {import('./game.js').Game} game
 */
export function addFloatingEffect(game, effect) {
  const record = {
    id: `fx${game.nextEffectId++}`,
    duration: effect.duration ?? Duration.END_OF_TURN,
    layer: effect.layer ?? Layer.RULES,
    timestamp: game.nextTimestamp(),
    sourceId: effect.source?.id ?? null,
    controller: effect.controller ?? effect.source?.controller ?? null,
    expired: false,
    ...effect,
  };
  game.continuousEffects.push(record);
  game.touch();
  return record;
}

/** Expires floating effects whose duration has run out. */
export function expireEffects(game, when) {
  let changed = false;
  for (const fxr of game.continuousEffects) {
    if (fxr.expired) continue;
    if (when === 'end_of_turn' && fxr.duration === Duration.END_OF_TURN) {
      fxr.expired = true;
      changed = true;
    }
    if (when === 'end_of_combat' && fxr.duration === Duration.END_OF_COMBAT) {
      fxr.expired = true;
      changed = true;
    }
    if (fxr.duration === Duration.WHILE_SOURCE_ON_BATTLEFIELD) {
      const src = game.objects.get(fxr.sourceId);
      if (!src || src.zone !== Zone.BATTLEFIELD) {
        fxr.expired = true;
        changed = true;
      }
    }
  }
  if (changed) {
    game.continuousEffects = game.continuousEffects.filter((f) => !f.expired);
    game.touch();
  }
}
