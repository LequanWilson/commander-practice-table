/**
 * Card script registry.
 *
 * Resolution order for any card:
 *   1. a hand-written script registered for that exact name
 *   2. the oracle-text auto-scripter (auto.js)
 *
 * Hand-written scripts exist for cards whose templating the parser can't
 * reasonably reach, and for staples where getting it exactly right matters.
 */

import { autoScript } from './auto.js';
import { normalizeName } from '../cardpool.js';

/** @type {Map<string, object|function>} normalized card name -> script or factory */
const SCRIPTS = new Map();

/**
 * Registers a hand-written script.
 * @param {string|string[]} names card name(s)
 * @param {object|function} script a script object, or (obj, game) => script
 */
export function registerCard(names, script) {
  for (const name of Array.isArray(names) ? names : [names]) {
    SCRIPTS.set(normalizeName(name), script);
  }
}

export function hasHandwrittenScript(name) {
  return SCRIPTS.has(normalizeName(name));
}

export function handwrittenCount() {
  return SCRIPTS.size;
}

const EMPTY = {
  activated: [],
  triggered: [],
  static: [],
  replacement: [],
  alternateCasts: [],
  unscripted: [],
};

/**
 * Builds the script for a game object.
 * @param {import('../object.js').GameObject} obj
 * @param {import('../game.js').Game} game
 * @param {object} [override] explicit script (tokens)
 */
export function buildScript(obj, game, override = null) {
  if (override) return { ...EMPTY, ...override };

  const name = obj.card?.name ?? obj.chars?.name ?? obj.faces?.[0]?.name;
  const handwritten = name ? SCRIPTS.get(normalizeName(name)) : null;

  let script;
  if (handwritten) {
    script = typeof handwritten === 'function' ? handwritten(obj, game) : handwritten;
    // A hand-written script may only cover part of a card; fill the rest in
    // from the auto-scripter so e.g. its land types still make mana.
    const auto = safeAuto(obj, game);
    script = mergeScripts(auto, script);
  } else {
    script = safeAuto(obj, game);
  }

  return { ...EMPTY, ...script, handwritten: Boolean(handwritten) };
}

function safeAuto(obj, game) {
  try {
    return autoScript(obj);
  } catch (err) {
    game?.warn(`could not auto-script ${obj.card?.name ?? 'a card'}: ${err.message}`);
    return {
      ...EMPTY,
      unscripted: [obj.faces?.[0]?.oracleText ?? ''],
      spell: {
        targets: [],
        *effect(ctx) {
          yield* ctx.manualResolve(obj.faces?.[0]?.oracleText ?? '');
        },
      },
    };
  }
}

/** Hand-written entries win; arrays are replaced, not concatenated, when given. */
function mergeScripts(auto, manual) {
  const out = { ...auto };
  // A hand-written script is authoritative: whatever the text parser failed to
  // read doesn't matter any more, so the card is no longer "needs a click"
  // unless the script says so itself.
  out.unscripted = manual.unscripted ?? [];
  out.static = (auto.static ?? []).filter((s) => !s.unscripted);
  for (const [key, value] of Object.entries(manual)) {
    if (value === undefined) continue;
    if (key === 'activated' && auto.activated?.length) {
      // Keep intrinsic land mana abilities, which never appear in a script.
      const intrinsic = auto.activated.filter((a) => a.intrinsic);
      out.activated = [...intrinsic, ...value];
      continue;
    }
    out[key] = value;
  }
  return out;
}

/** Reports how much of a deck the engine can run unaided. */
export function coverageReport(objs) {
  let full = 0;
  let partial = 0;
  const needsHelp = [];
  for (const obj of objs) {
    const script = obj.script;
    const unscripted = script?.unscripted ?? [];
    if (unscripted.length === 0) full++;
    else {
      partial++;
      needsHelp.push({ name: obj.chars.name, lines: unscripted });
    }
  }
  return { full, partial, total: full + partial, needsHelp };
}
