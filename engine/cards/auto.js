/**
 * Automatic card scripting from oracle text.
 *
 * Every card gets a script built here unless a hand-written one exists. The
 * work splits into four jobs:
 *
 *   1. intrinsic abilities that come from rules, not text (land types -> mana)
 *   2. classifying each ability line: keyword / activated / triggered / static
 *   3. parsing the effect half of that line (effects.js)
 *   4. anything left over becomes a manual-resolve prompt
 *
 * The goal is that a real Commander deck is fully playable: the common 90% runs
 * itself, and the long tail still functions with one extra click.
 */

import { CardType, Zone, Duration, Ev, Step, Timing, COLORS, Layer } from '../types.js';
import { fx } from '../layers.js';
import { parseKeywordLine, stripReminderText } from '../keywords.js';
import {
  parseEffectText,
  normalizeText,
  parseFilter,
  targetSpecFor,
  num,
  splitSentences,
  parseCountExpression,
} from './effects.js';
import { counterStackObject } from '../flow.js';

// ------------------------------------------------- intrinsic land abilities ---

/** CR 305.6 -- the basic land types grant their mana abilities intrinsically. */
const LAND_TYPE_MANA = {
  Plains: 'W',
  Island: 'U',
  Swamp: 'B',
  Mountain: 'R',
  Forest: 'G',
  Wastes: 'C',
};

function intrinsicLandAbilities(face) {
  const out = [];
  if (!face.types.includes(CardType.LAND)) return out;
  for (const sub of face.subtypes) {
    const color = LAND_TYPE_MANA[sub];
    if (!color) continue;
    out.push({
      cost: '{T}',
      isManaAbility: true,
      produces: [color],
      intrinsic: true,
      text: `{T}: Add {${color}}.`,
    });
  }
  return out;
}

// ------------------------------------------------------------ cost parsing ---

/**
 * Splits the left side of "cost: effect" into a mana cost plus additional
 * costs. Returns null if it doesn't look like a cost at all, which is how we
 * tell an activated ability from a sentence that merely contains a colon.
 */
function parseCostPhrase(phrase, { selfName = '~' } = {}) {
  const parts = phrase
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;

  let mana = '';
  const additional = [];
  let sawSomething = false;

  for (const part of parts) {
    const lower = part.toLowerCase();

    // Pure symbol runs: {2}{R}, {T}, {Q}, {E}
    if (/^(\{[^}]+\})+$/.test(part)) {
      mana += part;
      sawSomething = true;
      continue;
    }
    if (/^sacrifice ~$/i.test(part) || /^sacrifice this\b/i.test(part)) {
      additional.push({ type: 'sacrifice', self: true });
      sawSomething = true;
      continue;
    }
    let m = /^sacrifice (?:a|an|another|one) ([a-z ,'-]+)$/i.exec(part);
    if (m) {
      additional.push({
        type: 'sacrifice',
        count: 1,
        filter: parseFilter(m[1]),
        excludeSelf: /another/i.test(part),
        prompt: `Sacrifice ${m[1]}`,
      });
      sawSomething = true;
      continue;
    }
    m = /^discard (a|an|one|two|three|\d+) cards?$/i.exec(part);
    if (m) {
      additional.push({ type: 'discard', count: num(m[1]) });
      sawSomething = true;
      continue;
    }
    m = /^pay (\d+) life$/i.exec(part);
    if (m) {
      additional.push({ type: 'life', amount: parseInt(m[1], 10) });
      sawSomething = true;
      continue;
    }
    m = /^remove (a|an|one|two|three|\d+) ([+-]\d\/[+-]\d|[a-z ]+?) counters? from ~$/i.exec(part);
    if (m) {
      additional.push({
        type: 'removeCounter',
        from: 'self',
        count: num(m[1]),
        counterType: m[2].trim().replace(/\s*counters?$/, ''),
      });
      sawSomething = true;
      continue;
    }
    m = /^tap (?:an|a|one|two|three|\d+) untapped ([a-z ,'-]+?) you control$/i.exec(part);
    if (m) {
      additional.push({ type: 'tapOther', count: 1, filter: parseFilter(`${m[1]} you control`) });
      sawSomething = true;
      continue;
    }
    m = /^exile (?:a|an|one|two|three|\d+) ([a-z ,'-]+?) from your graveyard$/i.exec(part);
    if (m) {
      additional.push({ type: 'exileFromGraveyard', count: 1, filter: parseFilter(m[1]) });
      sawSomething = true;
      continue;
    }
    m = /^return (?:a|an|another) ([a-z ,'-]+?) you control to (?:its|your) owner'?s? hand$/i.exec(part);
    if (m) {
      additional.push({ type: 'returnToHand', count: 1, filter: parseFilter(`${m[1]} you control`) });
      sawSomething = true;
      continue;
    }

    // Anything else on the cost side we can't model: bail out so the line
    // doesn't become a free ability.
    if (lower.length > 0) return null;
  }

  if (!sawSomething) return null;
  return { mana, additional };
}

// ---------------------------------------------------------- trigger specs ---

/** Maps a trigger phrase to an event + condition. */
function parseTriggerPhrase(phrase, face) {
  const raw = phrase.toLowerCase().trim();
  const isSelf = (event, ctx) => event.object?.id === ctx.self.id;

  // --- Turn-structure triggers ---
  let m = /^at the beginning of (your|each|each player's|the) (upkeep|draw step|end step|first main phase|precombat main phase|postcombat main phase)$/.exec(
    raw
  );
  if (m) {
    const stepMap = {
      upkeep: Step.UPKEEP,
      'draw step': Step.DRAW,
      'end step': Step.END,
      'first main phase': Step.MAIN,
      'precombat main phase': Step.MAIN,
      'postcombat main phase': Step.MAIN,
    };
    const step = stepMap[m[2]];
    const yours = m[1] === 'your';
    return {
      event: Ev.STEP_BEGIN,
      condition: (event, ctx) => {
        if (event.step !== step) return false;
        if (m[2] === 'precombat main phase' && event.phase !== 'precombat_main') return false;
        if (m[2] === 'postcombat main phase' && event.phase !== 'postcombat_main') return false;
        if (m[2] === 'first main phase' && event.phase !== 'precombat_main') return false;
        return yours ? ctx.game.activePlayerId === ctx.controller : true;
      },
    };
  }
  if (/^at the beginning of combat on your turn$/.test(raw)) {
    return {
      event: Ev.STEP_BEGIN,
      condition: (event, ctx) => event.step === Step.BEGIN_COMBAT && ctx.game.activePlayerId === ctx.controller,
    };
  }
  if (/^at the beginning of your (next )?end step$/.test(raw)) {
    return {
      event: Ev.STEP_BEGIN,
      condition: (event, ctx) => event.step === Step.END && ctx.game.activePlayerId === ctx.controller,
    };
  }

  // --- Self zone-change triggers ---
  if (/^(when|whenever) ~ enters(?: the battlefield)?$/.test(raw)) {
    return { event: Ev.ENTERS, condition: isSelf };
  }
  if (/^(when|whenever) ~ dies$/.test(raw)) {
    return { event: Ev.DIES, condition: isSelf };
  }
  if (/^(when|whenever) ~ enters or dies$/.test(raw)) {
    return { event: Ev.ENTERS, condition: isSelf, alsoEvents: [Ev.DIES] };
  }
  if (/^(when|whenever) ~ leaves the battlefield$/.test(raw)) {
    return { event: Ev.LEAVES, condition: isSelf };
  }
  if (/^(when|whenever) ~ is put into a graveyard from anywhere$/.test(raw)) {
    return { event: Ev.DIES, condition: isSelf };
  }

  // --- Self combat triggers ---
  if (/^(when|whenever) ~ attacks$/.test(raw)) {
    return { event: Ev.ATTACKS, condition: isSelf };
  }
  if (/^(when|whenever) ~ attacks or blocks$/.test(raw)) {
    return { event: Ev.ATTACKS, condition: isSelf, alsoEvents: [Ev.BLOCKS] };
  }
  if (/^(when|whenever) ~ blocks$/.test(raw)) {
    return { event: Ev.BLOCKS, condition: isSelf };
  }
  if (/^(when|whenever) ~ becomes blocked$/.test(raw)) {
    return { event: Ev.BLOCKED, condition: isSelf };
  }
  if (/^(when|whenever) ~ deals combat damage to a player$/.test(raw)) {
    return {
      event: Ev.DEALS_COMBAT_DAMAGE,
      condition: (event, ctx) => event.sourceId === ctx.self.id && event.toPlayer,
    };
  }
  if (/^(when|whenever) ~ deals damage to a player$/.test(raw)) {
    return {
      event: Ev.DAMAGE_DEALT,
      condition: (event, ctx) => event.sourceId === ctx.self.id && event.toPlayer,
    };
  }
  if (/^(when|whenever) ~ becomes tapped$/.test(raw)) {
    return { event: Ev.TAPPED, condition: isSelf };
  }
  if (/^(when|whenever) ~ becomes untapped$/.test(raw)) {
    return { event: Ev.UNTAPPED, condition: isSelf };
  }
  if (/^(when|whenever) ~ is dealt damage$/.test(raw)) {
    return { event: Ev.DAMAGE_DEALT, condition: (event, ctx) => event.targetId === ctx.self.id };
  }

  // --- Other permanents entering or dying ---
  m = /^(?:when|whenever) (another |a |an )?([a-z ,'-]*?) (?:you control )?enters(?: the battlefield)?$/.exec(raw);
  if (m) {
    const phrase = `${m[1] ?? ''}${m[2]}${/you control/.test(raw) ? ' you control' : ''}`;
    const filter = parseFilter(phrase);
    return {
      event: Ev.ENTERS,
      condition: (event, ctx) => {
        if (!event.object) return false;
        if (/another/.test(raw) && event.object.id === ctx.self.id) return false;
        return filter(event.object, ctx);
      },
    };
  }
  m = /^(?:when|whenever) (another |a |an )?([a-z ,'-]*?) (?:you control )?dies$/.exec(raw);
  if (m) {
    const phrase = `${m[1] ?? ''}${m[2]}${/you control/.test(raw) ? ' you control' : ''}`;
    const filter = parseFilter(phrase);
    return {
      event: Ev.DIES,
      condition: (event, ctx) => {
        if (!event.object) return false;
        if (/another/.test(raw) && event.object.id === ctx.self.id) return false;
        return filter(event.object, ctx);
      },
    };
  }

  // --- Casting triggers ---
  m = /^(?:when|whenever) (you|an opponent|a player|each player) cast(?:s)? (?:a|an|your) ([a-z ,'-]*?) ?spell$/.exec(raw);
  if (m) {
    const who = m[1];
    const filter = m[2] ? parseFilter(m[2]) : null;
    return {
      event: Ev.CAST,
      condition: (event, ctx) => {
        if (who === 'you' && event.controller !== ctx.controller) return false;
        if (who === 'an opponent' && event.controller === ctx.controller) return false;
        if (filter && event.object && !filter(event.object, ctx)) return false;
        return true;
      },
    };
  }

  // --- Life and card triggers ---
  if (/^(when|whenever) you gain life$/.test(raw)) {
    return { event: Ev.LIFE_GAINED, condition: (event, ctx) => event.player === ctx.controller };
  }
  if (/^(when|whenever) you lose life$/.test(raw)) {
    return { event: Ev.LIFE_LOST, condition: (event, ctx) => event.player === ctx.controller };
  }
  if (/^(when|whenever) an opponent loses life$/.test(raw)) {
    return { event: Ev.LIFE_LOST, condition: (event, ctx) => event.player !== ctx.controller };
  }
  if (/^(when|whenever) you draw a card$/.test(raw)) {
    return { event: Ev.DRAWS, condition: (event, ctx) => event.player === ctx.controller };
  }
  m = /^(?:when|whenever) (you|an opponent) attacks?(?: with [a-z ]+)?$/.exec(raw);
  if (m) {
    return {
      event: Ev.ATTACKED_PLAYER,
      condition: (event, ctx) =>
        m[1] === 'you' ? event.attackingPlayer === ctx.controller : event.attackingPlayer !== ctx.controller,
    };
  }
  if (/^(when|whenever) a land you control enters$/.test(raw) || /^landfall$/.test(raw)) {
    return {
      event: Ev.ENTERS,
      condition: (event, ctx) => event.object?.isLand && event.object.controller === ctx.controller,
    };
  }

  return null;
}

// ------------------------------------------------------- static abilities ---

/** The creature an Equipment or Aura is attached to. */
function attachedHost(ctx) {
  const self = ctx.self;
  if (!self?.attachedTo) return null;
  return ctx.game.object(self.attachedTo);
}

/** Recognizes the common continuous-effect templates. */
function parseStaticLine(line, face, selfName) {
  const raw = line.trim();

  // "Equipped creature gets +2/+2." / "Enchanted creature gets -1/-1."
  let host = /^(Equipped|Enchanted) ([a-z]+) gets ([+-]\d+)\/([+-]\d+)\.?$/.exec(raw);
  if (host) {
    const power = parseInt(host[3], 10);
    const toughness = parseInt(host[4], 10);
    return [
      fx.modifyPT({
        power,
        toughness,
        affects: (obj, ctx) => obj.id === attachedHost(ctx)?.id,
        text: raw,
      }),
    ];
  }

  // "Equipped creature has flying." / "Enchanted creature gains trample."
  host = /^(Equipped|Enchanted) ([a-z]+) (?:has|have|gains?) ([a-z, ]+?(?:and [a-z ]+)?)\.?$/.exec(raw);
  if (host) {
    const keywords = host[3]
      .split(/,\s*|\s+and\s+/)
      .map((k) => k.trim().toLowerCase())
      .filter(Boolean);
    if (keywords.length && keywords.every((k) => parseKeywordLine(k))) {
      return [
        fx.grantKeywords(keywords, {
          affects: (obj, ctx) => obj.id === attachedHost(ctx)?.id,
          text: raw,
        }),
      ];
    }
  }

  // "Enchanted creature can't attack or block."
  host = /^(Equipped|Enchanted) ([a-z]+) can't (attack|block|attack or block)\.?$/.exec(raw);
  if (host) {
    const noAttack = /attack/.test(host[3]);
    const noBlock = /block/.test(host[3]);
    return [
      {
        layer: Layer.RULES,
        text: raw,
        affects: (obj, ctx) => obj.id === attachedHost(ctx)?.id,
        apply: (obj) => {
          if (noAttack) obj.chars.cantAttack = true;
          if (noBlock) obj.chars.cantBlock = true;
        },
      },
    ];
  }

  // "Enchanted permanent doesn't untap during its controller's untap step."
  host = /^(Equipped|Enchanted) ([a-z]+) doesn't untap during (?:its controller's|your) untap step\.?$/.exec(raw);
  if (host) {
    return [
      {
        layer: Layer.RULES,
        text: raw,
        affects: (obj, ctx) => obj.id === attachedHost(ctx)?.id,
        apply: (obj) => {
          obj.chars.doesNotUntap = true;
        },
      },
    ];
  }

  // Self restrictions.
  let m2 = /^~ can't (attack|block|attack or block)\.?$/.exec(raw);
  if (m2) {
    const noAttack = /attack/.test(m2[1]);
    const noBlock = /block/.test(m2[1]);
    return [
      {
        layer: Layer.RULES,
        text: raw,
        affects: (obj, ctx) => obj.id === ctx.self.id,
        apply: (obj) => {
          if (noAttack) obj.chars.cantAttack = true;
          if (noBlock) obj.chars.cantBlock = true;
        },
      },
    ];
  }
  if (/^~ attacks each combat if able\.?$/.test(raw)) {
    return [
      {
        layer: Layer.RULES,
        text: raw,
        affects: (obj, ctx) => obj.id === ctx.self.id,
        apply: (obj) => {
          obj.chars.attacksEachCombatIfAble = true;
        },
      },
    ];
  }
  if (/^~ can't be blocked\.?$/.test(raw)) {
    return [
      {
        layer: Layer.RULES,
        text: raw,
        affects: (obj, ctx) => obj.id === ctx.self.id,
        apply: (obj) => {
          obj.chars.cantBeBlocked = true;
        },
      },
    ];
  }
  if (/^~ doesn't untap during your untap step\.?$/.test(raw)) {
    return [
      {
        layer: Layer.RULES,
        text: raw,
        affects: (obj, ctx) => obj.id === ctx.self.id,
        apply: (obj) => {
          obj.chars.doesNotUntap = true;
        },
      },
    ];
  }
  if (/^~ can't be countered\.?$/.test(raw)) {
    return [
      {
        layer: Layer.RULES,
        text: raw,
        affects: (obj, ctx) => obj.id === ctx.self.id,
        apply: (obj) => {
          obj.chars.cantBeCountered = true;
        },
      },
    ];
  }
  if (/^~ can block (?:any number of|an additional) creatures?\.?$/.test(raw)) {
    const anyNumber = /any number/.test(raw);
    return [
      {
        layer: Layer.RULES,
        text: raw,
        affects: (obj, ctx) => obj.id === ctx.self.id,
        apply: (obj) => {
          obj.chars.canBlockAdditional = anyNumber ? 99 : (obj.chars.canBlockAdditional ?? 0) + 1;
        },
      },
    ];
  }
  if (/^it's still a land\.?$/i.test(raw) || /^~ is still a land\.?$/i.test(raw)) {
    return [];
  }

  // Anthems: "Creatures you control get +1/+1." / "Other Goblins you control get +1/+0."
  let m = /^([A-Za-z][a-zA-Z ,'-]*?) get ([+-]\d+)\/([+-]\d+)\.?$/.exec(raw);
  if (m && !/until end of turn/i.test(raw)) {
    const filter = parseFilter(m[1]);
    const power = parseInt(m[2], 10);
    const toughness = parseInt(m[3], 10);
    return [
      fx.modifyPT({
        power,
        toughness,
        affects: (obj, ctx) => obj.zone === Zone.BATTLEFIELD && filter(obj, ctx),
        text: raw,
      }),
    ];
  }

  // Keyword granting: "Creatures you control have flying." / "... have flying and vigilance."
  m = /^([A-Za-z][a-zA-Z ,'-]*?) (?:have|has|gain|gains) ([a-z, ]+?(?:and [a-z ]+)?)\.?$/.exec(raw);
  if (m && !/until end of turn/i.test(raw)) {
    const keywords = m[2]
      .split(/,\s*|\s+and\s+/)
      .map((k) => k.trim().toLowerCase())
      .filter(Boolean);
    const known = keywords.every((k) => parseKeywordLine(k));
    if (known && keywords.length > 0) {
      const filter = parseFilter(m[1]);
      return [
        fx.grantKeywords(keywords, {
          affects: (obj, ctx) => obj.zone === Zone.BATTLEFIELD && filter(obj, ctx),
          text: raw,
        }),
      ];
    }
  }

  // "~ gets +1/+1 for each ..." -- characteristic-defining-ish pump.
  m = /^~ gets \+1\/\+1 for each ([a-z ,'-]+?)\.?$/.exec(raw);
  if (m) {
    const filter = parseFilter(m[1]);
    return [
      fx.modifyPT({
        power: (obj, ctx) => ctx.game.battlefield.filter((o) => filter(o, ctx)).length,
        toughness: (obj, ctx) => ctx.game.battlefield.filter((o) => filter(o, ctx)).length,
        affects: (obj, ctx) => obj.id === ctx.self.id,
        text: raw,
      }),
    ];
  }

  // Cost reduction: "<Type> spells you cast cost {1} less to cast."
  m = /^([A-Za-z][a-zA-Z ,'-]*?) (?:spells )?you cast cost \{(\d+)\} less to cast\.?$/.exec(raw);
  if (m) {
    const filter = parseFilter(m[1]);
    const reduction = parseInt(m[2], 10);
    return [
      {
        layer: Layer.RULES,
        text: raw,
        applyGlobal: (ctx) => {
          ctx.game.player(ctx.controller)?.costModifiers.push({
            amount: -reduction,
            applies: (obj) => filter(obj, ctx),
            sourceId: ctx.self?.id,
          });
        },
      },
    ];
  }

  // Player-level statics.
  if (/^you have hexproof\.?$/i.test(raw)) {
    return [
      {
        layer: Layer.RULES,
        text: raw,
        applyGlobal: (ctx) => {
          const p = ctx.game.player(ctx.controller);
          if (p) p.hexproof = true;
        },
      },
    ];
  }
  m = /^(?:you|each player) (?:may )?play(?:s)? (?:an )?additional land(?:s)? (?:on each of your turns|each turn)\.?$/i.exec(raw);
  if (m) {
    return [
      {
        layer: Layer.RULES,
        text: raw,
        applyGlobal: (ctx) => {
          const targets = /each player/i.test(raw) ? ctx.game.players : [ctx.game.player(ctx.controller)];
          for (const p of targets) if (p) p.landsPerTurn += 1;
        },
      },
    ];
  }
  if (/^(?:you have no maximum hand size|there is no maximum hand size)\.?$/i.test(raw)) {
    return [
      {
        layer: Layer.RULES,
        text: raw,
        applyGlobal: (ctx) => {
          const p = ctx.game.player(ctx.controller);
          if (p) p.maxHandSize = Infinity;
        },
      },
    ];
  }

  return null;
}

// ------------------------------------------------------------ modal spells ---

const MODE_HEADER = /^choose (one|two|three|one or both|one or more|up to one|up to two|up to three)\b.*$/i;
const MODE_COUNTS = {
  one: { count: 1, upTo: false },
  two: { count: 2, upTo: false },
  three: { count: 3, upTo: false },
  'one or both': { count: 2, upTo: true, min: 1 },
  'one or more': { count: 99, upTo: true, min: 1 },
  'up to one': { count: 1, upTo: true },
  'up to two': { count: 2, upTo: true },
  'up to three': { count: 3, upTo: true },
};

/**
 * Presents a chosen mode with its own target numbering, so an effect parsed in
 * isolation can read `ctx.stackObject.targets` without knowing its offset.
 */
function modeContext(ctx, offset, count) {
  const shifted = ctx.stackObject.targets
    .filter((t) => t.specIndex >= offset && t.specIndex < offset + count)
    .map((t) => ({ ...t, specIndex: t.specIndex - offset }));
  const fakeStack = Object.create(ctx.stackObject);
  fakeStack.targets = shifted;
  const sub = Object.create(ctx);
  sub.stackObject = fakeStack;
  sub.targets = shifted;
  return sub;
}

/**
 * Builds the `{modes, targets, effect}` trio for any modal ability -- a spell,
 * a triggered ability, or an activated one.
 */
function buildModalEffect(modal, extraText) {
  const { modeSpec } = modal;
  return {
    modes: modeSpec,
    targets: (stackObj) => {
      const specs = [];
      for (const mode of stackObj.modes ?? []) specs.push(...(mode.targets ?? []));
      return specs;
    },
    text: `${modeSpec.prompt} ${modeSpec.options.map((o) => `• ${o.text}`).join(' ')}`,
    *effect(ctx) {
      let offset = 0;
      for (const mode of ctx.stackObject.modes ?? []) {
        const count = mode.targets?.length ?? 0;
        const sub = modeContext(ctx, offset, count);
        offset += count;
        const gen = mode.effect(sub);
        if (gen && typeof gen.next === 'function') yield* gen;
      }
      if (extraText) {
        const parsed = parseEffectText(extraText, {});
        const gen = parsed.effect(ctx);
        if (gen && typeof gen.next === 'function') yield* gen;
      }
    },
  };
}


/** Groups "• ..." continuation lines under the line that introduces them. */
function groupBulletLines(lines) {
  const groups = [];
  for (const line of lines) {
    if (/^[\u2022*]/.test(line.trim()) && groups.length > 0) {
      groups[groups.length - 1].bullets.push(line.trim().replace(/^[\u2022*]\s*/, ''));
      continue;
    }
    groups.push({ line, bullets: [] });
  }
  return groups;
}

/** Builds a mode spec from already-extracted bullet texts. */
function modeSpecFromBullets(headerText, bullets, cardName) {
  const header = normalizeText(headerText, cardName);
  const m = MODE_HEADER.exec(header.replace(/^.*?(choose )/i, '$1'));
  const which = (m?.[1] ?? 'one').toLowerCase();
  const counts = MODE_COUNTS[which] ?? { count: 1, upTo: false };
  const options = bullets.map((text) => {
    const clean = normalizeText(text, cardName);
    const parsed = parseEffectText(clean, {});
    return { label: clean, text: clean, targets: parsed.targets, effect: parsed.effect, unmatched: parsed.unmatched };
  });
  return {
    modeSpec: {
      prompt: header.replace(/[\u2014-]\s*$/, '').trim(),
      count: counts.count === 99 ? options.length : counts.count,
      upTo: counts.upTo,
      options,
    },
    options,
  };
}

function recordModalCoverage(script, options) {
  for (const option of options) script.unscripted.push(...option.unmatched);
  script.coverage.total += options.length;
  script.coverage.matched += options.filter((o) => o.unmatched.length === 0).length;
}

function buildModalTriggered(spec, effectText, bullets, cardName, script) {
  const modal = modeSpecFromBullets(effectText, bullets, cardName);
  recordModalCoverage(script, modal.options);
  const built = buildModalEffect(modal, '');
  return {
    event: spec.event,
    condition: spec.condition,
    optional: /^you may /i.test(effectText),
    modes: built.modes,
    targets: built.targets,
    text: `${effectText} ${bullets.map((b) => `\u2022 ${b}`).join(' ')}`,
    effect: built.effect,
  };
}

function buildModalActivated(effectText, cost, bullets, cardName, script) {
  const modal = modeSpecFromBullets(effectText, bullets, cardName);
  recordModalCoverage(script, modal.options);
  const built = buildModalEffect(modal, '');
  return {
    cost: cost.mana,
    additional: cost.additional,
    modes: built.modes,
    targets: built.targets,
    timing: Timing.INSTANT,
    text: `${cost.mana || ''}: ${effectText} ${bullets.map((b) => `\u2022 ${b}`).join(' ')}`,
    effect: built.effect,
  };
}

/** A modal instant/sorcery: the "Choose one" line sits at the top level. */
function findSpellModal(groups, cardName, script) {
  for (const group of groups) {
    if (group.bullets.length < 2) continue;
    const header = normalizeText(group.line, cardName);
    if (!/choose /i.test(header)) continue;
    // A trigger or activated ability already consumed its own bullets.
    if (/^(when|whenever|at)\b/i.test(header)) continue;
    if (header.includes(':')) continue;
    const modal = modeSpecFromBullets(group.line, group.bullets, cardName);
    recordModalCoverage(script, modal.options);
    return modal;
  }
  return null;
}

// ------------------------------------------------------------ the builder ---

/**
 * Builds a script for one face of a card.
 * @param {object} face printed characteristics
 * @param {object} card raw card data
 * @returns {object} script
 */
export function autoScriptFace(face, card) {
  const script = {
    activated: [],
    triggered: [],
    static: [],
    replacement: [],
    alternateCasts: [],
    unscripted: [],
    coverage: { total: 0, matched: 0 },
  };

  const name = face.name ?? card?.name ?? '';
  const isPermanent = face.types.some((t) =>
    [CardType.CREATURE, CardType.ARTIFACT, CardType.ENCHANTMENT, CardType.LAND, CardType.PLANESWALKER, CardType.BATTLE].includes(t)
  );

  script.activated.push(...intrinsicLandAbilities(face));

  let lines = String(face.oracleText ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  // Bullet lines belong to the line above them ("... choose one —" / "• ...").
  const groups = groupBulletLines(lines);

  const spellSentences = [];

  for (const group of groups) {
    const rawLine = group.line;
    const line = normalizeText(rawLine, name);
    if (!line) continue;
    const bullets = group.bullets;

    // --- Keyword runs: already reflected in chars.keywords ---
    const keywords = parseKeywordLine(rawLine);
    if (keywords) {
      applyKeywordMechanics(script, keywords, face);
      continue;
    }

    // --- "Enchant creature" is the Aura's attach restriction ---
    let m = /^Enchant (.+)$/i.exec(line);
    if (m) {
      const filter = parseFilter(m[1]);
      script.enchantFilter = (host, ctx) => filter(host, ctx);
      script.enchantTarget = targetSpecFor(m[1]);
      continue;
    }

    // --- "As an additional cost to cast ~, <cost>." (CR 601.2b) ---
    let addCost = /^As an additional cost to cast ~, (.+?)\.?$/i.exec(line);
    if (addCost) {
      const parsedCost = parseCostPhrase(capitalizeVerb(addCost[1]), { selfName: name });
      if (parsedCost) {
        script.spellAdditional = [...(script.spellAdditional ?? []), ...parsedCost.additional];
        script.coverage.total++;
        script.coverage.matched++;
        continue;
      }
    }

    // --- "~ enters with N <kind> counters on it." (CR 614.1c) ---
    let entersWith = /^~ enters with (\w+) ([+-]\d\/[+-]\d|[a-z ]+?) counters? on it\.?$/i.exec(line);
    if (entersWith) {
      const count = num(entersWith[1]);
      const type = entersWith[2].trim().replace(/\s*counters?$/, '');
      script.entersWithCounters = [
        ...(script.entersWithCounters ?? []),
        // "with X counters" takes X from the spell that put it there.
        { type, count: count === 'X' ? 'X' : count },
      ];
      script.coverage.total++;
      script.coverage.matched++;
      continue;
    }

    // --- Characteristic-defining power/toughness (CR 604.3) ---
    let cda = /^~'s power and toughness are each equal to (.+?)\.?$/i.exec(line);
    if (cda) {
      const counter = parseCountExpression(cda[1]);
      script.coverage.total++;
      if (counter) {
        script.coverage.matched++;
        script.static.push(
          fx.setPT({
            layer: Layer.PT_CDA,
            power: (obj, ctx) => counter(ctx),
            toughness: (obj, ctx) => counter(ctx),
            affects: (obj, ctx) => obj.id === ctx.self.id,
            text: line,
          })
        );
        continue;
      }
    }

    // --- Shocklands: "As ~ enters, you may pay 2 life. If you don't, it
    //     enters tapped." (two sentences on one line) ---
    let shock = /^As ~ enters, you may pay (\d+) life\. If you don't, it enters tapped\.?$/i.exec(line);
    if (shock) {
      script.entersTappedUnlessPayLife = parseInt(shock[1], 10);
      script.coverage.total++;
      script.coverage.matched++;
      continue;
    }

    // --- "~ enters tapped." ---
    if (/^~ enters tapped\.?$/i.test(line)) {
      script.entersTapped = true;
      continue;
    }
    if (/^~ enters tapped unless you control (.+)\.$/i.test(line)) {
      const cond = /unless you control (.+)\./i.exec(line)[1];
      const filter = parseFilter(cond);
      script.entersTappedUnless = (ctx) => ctx.game.battlefield.some((o) => o.controller === ctx.controller && filter(o, ctx));
      script.entersTapped = true;
      continue;
    }

    // --- Activated abilities: "cost: effect" ---
    const colon = splitOnFirstColon(line);
    if (colon) {
      const cost = parseCostPhrase(colon.left, { selfName: name });
      if (cost) {
        const ability = bullets.length
          ? buildModalActivated(colon.right, cost, bullets, name, script)
          : buildActivated(colon.right, cost, face, script);
        if (ability) {
          script.activated.push(ability);
          continue;
        }
      }
    }

    // --- Triggered abilities: "When/Whenever/At <trigger>, <effect>" ---
    const trig = splitTrigger(line);
    if (trig) {
      const spec = parseTriggerPhrase(trig.trigger, face);
      if (spec) {
        const built = bullets.length
          ? buildModalTriggered(spec, trig.effect, bullets, name, script)
          : buildTriggered(spec, trig.effect, face, script);
        script.triggered.push(built);
        if (spec.alsoEvents) {
          for (const ev of spec.alsoEvents) {
            script.triggered.push({ ...built, event: ev });
          }
        }
        continue;
      }
      // We recognized the shape but not the trigger: still make it playable.
      script.triggered.push({
        event: Ev.STEP_BEGIN,
        condition: () => false,
        text: rawLine,
        unscripted: true,
        effect: function* (ctx) {
          yield* ctx.manualResolve(rawLine);
        },
      });
      script.unscripted.push(rawLine);
      script.coverage.total++;
      continue;
    }

    // --- Static abilities ---
    const statics = parseStaticLine(line, face, name);
    if (statics) {
      script.static.push(...statics);
      script.coverage.total++;
      script.coverage.matched++;
      continue;
    }

    // --- Otherwise it's spell text (instant/sorcery) or an unparsed static ---
    if (isPermanent) {
      script.unscripted.push(rawLine);
      script.coverage.total++;
      // A permanent's unparsed static text gets surfaced in the UI rather than
      // silently ignored; players apply it by agreement.
      script.static.push({
        layer: Layer.RULES,
        text: rawLine,
        unscripted: true,
        applyGlobal: () => {},
      });
    } else {
      spellSentences.push(line);
    }
  }

  // --- Instants and sorceries: the whole text is the spell's effect ---
  const spellModal = !isPermanent ? findSpellModal(groups, name, script) : null;
  if (spellModal) {
    script.spell = {
      ...buildModalEffect(spellModal, spellSentences.join(' ')),
      additional: script.spellAdditional ?? [],
    };
  } else if (!isPermanent) {
    const text = spellSentences.join(' ');
    const parsed = parseEffectText(text, { selfId: null });
    script.spell = {
      targets: parsed.targets,
      effect: parsed.effect,
      additional: script.spellAdditional ?? [],
      text,
    };
    script.coverage.total += splitSentences(text).length || 1;
    script.coverage.matched += Math.round((splitSentences(text).length || 1) * parsed.coverage);
    script.unscripted.push(...parsed.unmatched);
  } else {
    // A permanent spell resolves by entering the battlefield (CR 608.3).
    script.spell = {
      targets: script.enchantTarget ? [script.enchantTarget] : [],
      additional: script.spellAdditional ?? [],
      *effect(ctx) {
        const card = ctx.stackObject.card;
        if (!card) return;
        const attachTo = ctx.stackObject.targets[0]?.id ?? null;
        card.zone = Zone.STACK;
        // "enters with X counters" reads X from the spell that cast it.
        card.enteringX = ctx.stackObject.x ?? 0;
        const tapped = yield* decideEntersTapped(ctx.game, ctx.controllerId, card);
        yield* ctx.game.move(card, Zone.BATTLEFIELD, {
          cause: 'resolve',
          tapped,
          attachTo,
        });
      },
      text: 'resolves onto the battlefield',
    };
  }

  return script;
}

/**
 * Decides whether a permanent enters tapped, asking the controller when the
 * card offers a choice (shocklands) -- which is why it's a generator.
 *
 * @returns {Generator<any, boolean>}
 */
export function* decideEntersTapped(game, controllerId, card) {
  const script = card.script;
  if (!script) return false;

  if (script.entersTappedUnlessPayLife !== undefined) {
    const cost = script.entersTappedUnlessPayLife;
    const player = game.player(controllerId);
    if (player.life <= cost) return true; // can't pay, so it must come in tapped
    const answer = yield game.req('yes_no', controllerId, {
      prompt: `Pay ${cost} life to have ${card.chars.name} enter untapped?`,
      sourceId: card.id,
      check: (res) => typeof res?.yes === 'boolean' || { error: 'expected { yes: boolean }' },
    });
    if (!answer.yes) return true;
    yield* game.changeLife(player, -cost, card);
    return false;
  }

  if (!script.entersTapped) return false;
  if (script.entersTappedUnless) {
    try {
      return !script.entersTappedUnless({ game, controller: controllerId, self: card });
    } catch {
      return true;
    }
  }
  return true;
}

/** Keywords that need engine wiring beyond `chars.keywords`. */
function applyKeywordMechanics(script, keywords, face) {
  for (const { keyword, arg } of keywords) {
    switch (keyword) {
      case 'flash':
        script.hasFlash = true;
        break;
      case 'equip':
        script.activated.push({
          cost: arg ?? '{0}',
          timing: Timing.SORCERY,
          text: `Equip ${arg ?? ''}`,
          targets: [{ type: 'creature', prompt: 'target creature you control', filter: (o, ctx) => o.isCreature && o.controller === ctx.controller }],
          *effect(ctx) {
            const host = ctx.firstTarget();
            if (host && ctx.self) ctx.game.attach(ctx.self, host);
          },
        });
        break;
      case 'cycling':
        script.activated.push({
          cost: arg ?? '{2}',
          zones: [Zone.HAND],
          timing: Timing.INSTANT,
          text: `Cycling ${arg ?? ''}`,
          additional: [{ type: 'custom', *pay(c) {
            // Discarding this card is part of the cost.
            yield* c.game.move(c.self, Zone.GRAVEYARD, { cause: 'cycling' });
            return true;
          } }],
          *effect(ctx) {
            yield* ctx.draw(1);
          },
        });
        break;
      case 'ward':
        script.triggered.push({
          event: 'warded',
          condition: (event, ctx) => event.object?.id === ctx.self.id,
          text: `Ward ${arg ?? ''}`,
          *effect(ctx) {
            const target = ctx.event?.stackObject;
            if (!target) return;
            const opponent = ctx.game.player(target.controller);
            const wardCost = ctx.self.chars.ward ?? arg ?? '{0}';
            const pay = yield* ctx.ask(`Pay ${wardCost} or ${target.name} is countered?`);
            if (!pay) yield* counterStackObject(ctx.game, target);
            void opponent;
          },
        });
        break;
      case 'crew':
        script.activated.push({
          cost: '{0}',
          timing: Timing.INSTANT,
          text: `Crew ${arg ?? ''}`,
          additional: [
            {
              type: 'custom',
              *pay(c) {
                const needed = parseInt(arg ?? '1', 10) || 1;
                const candidates = c.game.battlefield.filter(
                  (o) => o.isCreature && o.controller === c.controllerId && !o.tapped
                );
                let total = 0;
                const used = [];
                for (const obj of candidates) {
                  if (total >= needed) break;
                  used.push(obj);
                  total += obj.power;
                }
                if (total < needed) return false;
                for (const obj of used) c.game.tap(obj);
                return true;
              },
            },
          ],
          *effect(ctx) {
            ctx.addEffect(
              fx.addTypes({
                types: [CardType.CREATURE],
                duration: Duration.END_OF_TURN,
                affects: (o) => o.id === ctx.self.id,
                text: 'crewed',
              })
            );
          },
        });
        break;
      case 'defender':
        // Nothing to wire; combat.js reads the keyword.
        break;
      default:
        break;
    }
  }
}

function splitOnFirstColon(line) {
  // A colon inside a mana symbol or quoted text doesn't count.
  let depth = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    else if (ch === ':' && depth === 0) {
      return { left: line.slice(0, i).trim(), right: line.slice(i + 1).trim() };
    }
  }
  return null;
}

function splitTrigger(line) {
  const m = /^((?:When|Whenever|At)\b[^,]*(?:,[^,]*?)??),\s*(.+)$/i.exec(line);
  if (!m) return null;
  // Pull off an "intervening if" clause.
  const effect = m[2];
  const ifMatch = /^if ([^,]+), (.+)$/i.exec(effect);
  if (ifMatch) {
    return { trigger: m[1], effect: ifMatch[2], intervening: ifMatch[1] };
  }
  return { trigger: m[1], effect };
}

/**
 * Pulls the "Activate only ..." restriction sentences off an ability's effect
 * text; they govern when it can be used rather than doing anything on
 * resolution (CR 602.5).
 */
function extractActivationRestrictions(effectText) {
  const sentences = splitSentences(effectText);
  const kept = [];
  const restrictions = {};
  for (const sentence of sentences) {
    const raw = sentence.trim();
    const m = /^Activate only (.+?)\.?$/i.exec(raw);
    if (!m) {
      kept.push(raw);
      continue;
    }
    const clause = m[1].toLowerCase();
    if (/as a sorcery/.test(clause)) restrictions.timing = Timing.SORCERY;
    if (/once each turn/.test(clause)) restrictions.oncePerTurn = true;
    if (/during your turn/.test(clause)) {
      restrictions.condition = (ctx) => ctx.game.activePlayerId === ctx.controller;
    }
    if (/during your upkeep/.test(clause)) {
      restrictions.condition = (ctx) =>
        ctx.game.activePlayerId === ctx.controller && ctx.game.step === Step.UPKEEP;
    }
    if (/before attackers are declared/.test(clause)) {
      restrictions.condition = (ctx) =>
        ctx.game.activePlayerId === ctx.controller &&
        ['beginning', 'precombat_main'].includes(ctx.game.phase);
    }
    if (/during combat/.test(clause)) {
      restrictions.condition = (ctx) => ctx.game.phase === 'combat';
    }
    if (/any time you could cast an instant/.test(clause)) restrictions.timing = Timing.INSTANT;
    if (restrictions.timing === undefined && restrictions.condition === undefined && !restrictions.oncePerTurn) {
      // A restriction we don't model: keep the sentence so the player sees it.
      restrictions.note = raw;
    }
  }
  return { text: kept.join(' '), restrictions };
}

function buildActivated(rawEffectText, cost, face, script) {
  const { text: effectText, restrictions } = extractActivationRestrictions(rawEffectText);
  const parsed = parseEffectText(effectText, {});
  const isMana = /^add /i.test(effectText.trim());
  script.coverage.total++;
  if (parsed.coverage >= 1) script.coverage.matched++;

  const ability = {
    cost: cost.mana,
    additional: cost.additional,
    targets: parsed.targets,
    text: `${cost.mana || ''}: ${effectText}`,
    timing: Timing.INSTANT,
    effect: parsed.effect,
  };

  if (restrictions.timing) ability.timing = restrictions.timing;
  if (restrictions.oncePerTurn) ability.oncePerTurn = true;
  if (restrictions.condition) ability.condition = restrictions.condition;

  if (isMana) {
    ability.produces = manaProducedBy(effectText);
    ability.isManaAbility = Boolean(ability.produces);
    // With a known output the engine adds the mana itself; the parsed effect
    // would only duplicate it (or fall back to a manual prompt).
    if (ability.isManaAbility) delete ability.effect;
  }

  // The tap symbol lives in the cost string, which casting.js parses.
  if (/\{T\}/.test(cost.mana)) ability.cost = cost.mana;

  if (parsed.unmatched.length) script.unscripted.push(...parsed.unmatched);
  return ability;
}

/** What colors a mana ability can produce, for the auto-tapper. */
function manaProducedBy(effectText) {
  const text = effectText.trim();
  let m = /^add ((?:\{[^}]+\})+)\.?$/i.exec(text);
  if (m) {
    const produced = [];
    for (const sym of m[1].matchAll(/\{([^}]+)\}/g)) {
      const s = sym[1].toUpperCase();
      if (COLORS.includes(s) || s === 'C') produced.push(s);
      else if (/^\d+$/.test(s)) for (let i = 0; i < parseInt(s, 10); i++) produced.push('C');
      else return null; // hybrid or unknown: let the player decide manually
    }
    return produced.length ? [produced] : null;
  }
  m = /^add (?:one mana of any color|\{W\}, \{U\}, \{B\}, \{R\}, or \{G\})\.?$/i.exec(text);
  if (m) return COLORS.map((c) => [c]);
  m = /^add (?:\{([WUBRGC])\} or \{([WUBRGC])\})\.?$/i.exec(text);
  if (m) return [[m[1]], [m[2]]];
  m = /^add (\w+) mana of any one color\.?$/i.exec(text);
  if (m) {
    const n = num(m[1]);
    if (typeof n === 'number') return COLORS.map((c) => Array(n).fill(c));
  }
  m = /^add one mana of any color in your commander'?s? color identity\.?$/i.exec(text);
  if (m) return COLORS.map((c) => [c]);
  return null;
}

function buildTriggered(spec, effectText, face, script) {
  // "you may" makes the trigger optional.
  let text = effectText;
  let optional = false;
  const mayMatch = /^you may (.+)$/i.exec(text);
  if (mayMatch) {
    optional = true;
    text = capitalizeVerb(mayMatch[1]);
  }

  const parsed = parseEffectText(text, {});
  script.coverage.total++;
  if (parsed.coverage >= 1) script.coverage.matched++;
  if (parsed.unmatched.length) script.unscripted.push(...parsed.unmatched);

  return {
    event: spec.event,
    condition: spec.condition,
    optional,
    targets: parsed.targets,
    text: effectText,
    effect: parsed.effect,
  };
}

/** "draw a card" stays as-is; this just keeps parsing consistent. */
function capitalizeVerb(text) {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * Builds the full script for a card object, merging per-face scripts.
 */
export function autoScript(obj) {
  const card = obj.card;
  const faces = obj.faces;
  const primary = autoScriptFace(faces[0], card);

  if (faces.length > 1) {
    // Keep the back face's abilities available once it's turned over. We build
    // them now and swap on transform.
    primary.faceScripts = faces.map((f) => autoScriptFace(f, card));
    const active = primary.faceScripts[obj.faceIndex] ?? primary.faceScripts[0];
    return { ...active, faceScripts: primary.faceScripts };
  }
  return primary;
}
