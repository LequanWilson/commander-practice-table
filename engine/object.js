/**
 * Game objects (CR 109) -- cards, permanents, tokens, and stack objects.
 *
 * Every object carries its *printed* characteristics plus a `chars` snapshot of
 * its current ones. `chars` is recomputed by the layer system (layers.js)
 * whenever game state changes; nothing else should write to it.
 */

import { CardType, PERMANENT_TYPES, Zone } from './types.js';
import { manaValue, costColors } from './mana.js';
import { extractKeywords } from './keywords.js';

const SUPERTYPES = new Set(['Basic', 'Legendary', 'Ongoing', 'Snow', 'World', 'Host', 'Elite']);

let nextId = 1;
export function freshId(prefix = 'o') {
  return `${prefix}${nextId++}`;
}
/** Test hook so ids are deterministic across runs. */
export function resetIds() {
  nextId = 1;
}

/**
 * Splits "Legendary Artifact Creature — Phyrexian Horror" into its three parts.
 * The em dash is the official separator; a plain hyphen-minus shows up in some
 * data sources, so accept both.
 */
export function parseTypeLine(typeLine) {
  const result = { supertypes: [], types: [], subtypes: [] };
  if (!typeLine) return result;

  const [left, right] = String(typeLine).split(/\s+[—–-]{1,2}\s+/, 2);
  for (const word of left.trim().split(/\s+/)) {
    if (!word) continue;
    if (SUPERTYPES.has(word)) result.supertypes.push(word);
    else result.types.push(word);
  }
  if (right) result.subtypes = right.trim().split(/\s+/).filter(Boolean);
  return result;
}

/** Oracle text -> individual ability lines (CR 113.2). */
export function splitAbilityLines(text) {
  if (!text) return [];
  return String(text)
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

/**
 * Builds the printed characteristics of one face of a card.
 * @param {object} face card or card_face data from the pool
 * @param {object} card the whole card (for fields faces don't carry)
 */
export function printedCharacteristics(face, card = face) {
  const typeLine = face.type_line ?? card.type_line ?? '';
  const { supertypes, types, subtypes } = parseTypeLine(typeLine);
  const manaCost = face.mana_cost ?? card.mana_cost ?? '';
  const oracleText = face.oracle_text ?? card.oracle_text ?? '';
  // Parsed from this face's own text -- see keywords.js for why we don't trust
  // the bulk data's flat `keywords` list.
  const ownKeywords = extractKeywords(oracleText);

  return {
    name: face.name ?? card.name,
    manaCost,
    manaValue: card.cmc ?? manaValue(manaCost),
    // CR 202.2 -- a card's color comes from its mana cost plus color indicators.
    colors: face.colors ?? card.colors ?? costColors(manaCost),
    colorIdentity: card.color_identity ?? [],
    typeLine,
    supertypes,
    types,
    subtypes,
    oracleText,
    power: parsePT(face.power ?? card.power),
    toughness: parsePT(face.toughness ?? card.toughness),
    loyalty: face.loyalty ?? card.loyalty ?? null,
    defense: face.defense ?? card.defense ?? null,
    keywords: [...new Set(ownKeywords.map((k) => k.keyword))],
    /** @type {Array<{keyword:string, arg?:string}>} keywords with their arguments. */
    keywordArgs: ownKeywords,
    abilities: [],
    image: face.image ?? card.image ?? null,
    imageSmall: face.image_small ?? card.image_small ?? null,
  };
}

/** "*" and "1+*" become 0 with a flag; CDAs set the real value in layer 7a. */
export function parsePT(v) {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v === 'number') return v;
  const s = String(v);
  if (/^[-+]?\d+$/.test(s)) return parseInt(s, 10);
  return { variable: true, text: s, base: parseInt(s, 10) || 0 };
}

export function ptNumber(v) {
  if (v === null || v === undefined) return 0;
  if (typeof v === 'number') return v;
  return v.base ?? 0;
}

export class GameObject {
  /**
   * @param {object} opts
   * @param {object} opts.card card data from the pool (null for tokens/copies)
   * @param {string} opts.owner player id
   * @param {string} opts.zone
   */
  constructor({ card, owner, zone = Zone.LIBRARY, token = false, faceIndex = 0, overrides = null }) {
    this.id = freshId(token ? 't' : 'c');
    this.card = card;
    this.owner = owner;
    this.controller = owner;
    this.zone = zone;
    this.token = token;
    this.isCopy = false;

    /** Which face is up, for transform/MDFC/flip cards. */
    this.faceIndex = faceIndex;
    this.faceDown = false;
    this.transformed = false;

    // Permanent status (CR 110.5).
    this.tapped = false;
    this.flipped = false;
    this.phasedOut = false;
    /** Entered the battlefield this turn -- drives summoning sickness (CR 302.6). */
    this.enteredThisTurn = false;
    this.turnEntered = -1;

    /** @type {Record<string, number>} counter name -> count (CR 122). */
    this.counters = {};
    /** Damage marked this turn (CR 120.3). */
    this.damage = 0;
    /** Non-combat-damage-based deathtouch tracking. */
    this.dealtDeathtouchDamage = false;

    /** Attachments (CR 301.5, 303.4): what this is attached to and what's on it. */
    this.attachedTo = null;
    /** @type {string[]} ids of equipment/auras/fortifications attached to this. */
    this.attachments = [];

    /** CR 613.7 -- timestamp for layer ordering. */
    this.timestamp = 0;

    /** Combat state. */
    this.attacking = null; // player id or battle/planeswalker object id
    this.blocking = []; // attacker ids
    this.blockedBy = []; // blocker ids
    this.removedFromCombat = false;

    /** Set by scripts for per-object memory ("this creature has dealt damage"). */
    this.memory = {};

    /** Printed chars for each face. */
    this.faces = buildFaces(card, overrides);
    /** @type {object} current characteristics; owned by the layer system. */
    this.chars = { ...this.faces[this.faceIndex] };
  }

  /** The face whose characteristics apply right now (CR 711, 712). */
  get printed() {
    return this.faces[Math.min(this.faceIndex, this.faces.length - 1)];
  }

  get name() {
    return this.faceDown ? 'face-down creature' : this.chars.name;
  }

  is(type) {
    return this.chars.types.includes(type);
  }
  isAny(...types) {
    return types.some((t) => this.is(t));
  }
  hasSubtype(sub) {
    return this.chars.subtypes.some((s) => s.toLowerCase() === String(sub).toLowerCase());
  }
  hasSupertype(sup) {
    return this.chars.supertypes.includes(sup);
  }
  get isPermanent() {
    return this.chars.types.some((t) => PERMANENT_TYPES.has(t));
  }
  get isCreature() {
    return this.is(CardType.CREATURE);
  }
  get isLand() {
    return this.is(CardType.LAND);
  }

  /** CR 702 -- keyword check against current characteristics. */
  hasKeyword(kw) {
    const k = String(kw).toLowerCase();
    return this.chars.keywords.includes(k);
  }

  get power() {
    return ptNumber(this.chars.power);
  }
  get toughness() {
    return ptNumber(this.chars.toughness);
  }

  /** CR 704.5g -- lethal damage check. */
  get hasLethalDamage() {
    return this.toughness > 0 && this.damage >= this.toughness;
  }

  counter(name) {
    return this.counters[name] ?? 0;
  }

  addCounters(name, n = 1) {
    this.counters[name] = (this.counters[name] ?? 0) + n;
    return this.counters[name];
  }

  removeCounters(name, n = 1) {
    const have = this.counters[name] ?? 0;
    const removed = Math.min(have, n);
    this.counters[name] = have - removed;
    if (this.counters[name] <= 0) delete this.counters[name];
    return removed;
  }

  /** CR 302.6 -- can this creature attack or use {T} abilities? */
  get summoningSick() {
    return this.isCreature && this.enteredThisTurn && !this.hasKeyword('haste');
  }

  /** True if the object can be the target of spells/abilities an opponent controls. */
  canBeTargetedBy(sourceController) {
    if (this.hasKeyword('shroud')) return false;
    if (this.hasKeyword('hexproof') && sourceController !== this.controller) return false;
    return true;
  }

  /** Resets the "new this turn" and damage bookkeeping. */
  cleanupEndOfTurn() {
    this.damage = 0;
    this.dealtDeathtouchDamage = false;
    this.enteredThisTurn = false;
    this.memory.damagedThisTurn = false;
  }

  /** Flips to the other face (CR 701.28). */
  turnOver() {
    if (this.faces.length < 2) return false;
    this.faceIndex = this.faceIndex === 0 ? 1 : 0;
    this.transformed = this.faceIndex !== 0;
    return true;
  }

  /** What the client needs to draw this object. */
  view({ revealed = true } = {}) {
    if (!revealed) {
      return { id: this.id, hidden: true, zone: this.zone, owner: this.owner, controller: this.controller };
    }
    return {
      id: this.id,
      zone: this.zone,
      owner: this.owner,
      controller: this.controller,
      token: this.token,
      name: this.chars.name,
      manaCost: this.chars.manaCost,
      manaValue: this.chars.manaValue,
      typeLine: this.chars.typeLine,
      oracleText: this.chars.oracleText,
      colors: this.chars.colors,
      power: this.chars.power === null ? null : this.power,
      toughness: this.chars.toughness === null ? null : this.toughness,
      loyalty: this.is(CardType.PLANESWALKER) ? this.counter('loyalty') : null,
      defense: this.is(CardType.BATTLE) ? this.counter('defense') : null,
      keywords: this.chars.keywords,
      tapped: this.tapped,
      faceDown: this.faceDown,
      phasedOut: this.phasedOut,
      transformed: this.transformed,
      counters: { ...this.counters },
      damage: this.damage,
      attachedTo: this.attachedTo,
      attachments: [...this.attachments],
      summoningSick: this.summoningSick,
      attacking: this.attacking,
      blocking: [...this.blocking],
      blockedBy: [...this.blockedBy],
      image: this.chars.image,
      imageSmall: this.chars.imageSmall,
      /** Scryfall id, so the client can hit the image proxy directly. */
      scryfallId: this.card?.id ?? null,
      /** Printed P/T, so the UI can colour buffs and debuffs. */
      basePower: typeof this.printed.power === 'number' ? this.printed.power : null,
      baseToughness: typeof this.printed.toughness === 'number' ? this.printed.toughness : null,
      /** Text lines the engine could not script, surfaced so players know. */
      unscripted: this.script?.unscripted ?? [],
      isCommander: Boolean(this.isCommander),
      // So the UI can show "front // back" and offer a peek at the other side.
      faceCount: this.faces.length,
      faceIndex: this.faceIndex,
    };
  }
}

/**
 * Split/adventure cards have two faces but only ever one "side" on the
 * battlefield; transform and MDFC cards genuinely swap. We store printed
 * characteristics per face either way and let the card script decide.
 */
function buildFaces(card, overrides) {
  if (overrides) return [{ ...printedCharacteristics(overrides, overrides), ...overrides }];
  if (!card) return [printedCharacteristics({ name: 'Unknown', type_line: '' })];
  if (Array.isArray(card.faces) && card.faces.length) {
    return card.faces.map((f) => printedCharacteristics(f, card));
  }
  return [printedCharacteristics(card, card)];
}

/**
 * A spell or ability on the stack (CR 111, 113.7). Spells wrap the card object;
 * abilities exist only on the stack and have no card.
 */
export class StackObject {
  constructor({ kind, source, controller, ability = null, card = null, description = '' }) {
    this.id = freshId('s');
    this.kind = kind; // 'spell' | 'activated' | 'triggered' | 'delayed'
    this.source = source; // GameObject that produced it (may have left play)
    this.sourceId = source?.id ?? null;
    this.controller = controller;
    this.ability = ability;
    this.card = card; // the physical card, for spells
    this.description = description;

    /** @type {Array<{type:string, id:string}>} chosen targets (CR 601.2c). */
    this.targets = [];
    /** Modes chosen for modal spells (CR 700.2). */
    this.modes = [];
    /** The value chosen for X (CR 601.2b). */
    this.x = 0;
    /** Additional/alternative costs and kicker-style choices. */
    this.choices = {};
    /** Mana actually spent, for "spend mana as though" and Kari Zev style checks. */
    this.manaSpent = [];
    this.copy = false;
    this.countered = false;
    this.fizzled = false;
    this.timestamp = 0;
  }

  get name() {
    return this.card?.chars.name ?? this.source?.chars.name ?? 'Ability';
  }

  view() {
    return {
      id: this.id,
      kind: this.kind,
      controller: this.controller,
      name: this.name,
      description: this.description || this.ability?.text || '',
      targets: this.targets.map((t) => ({ ...t })),
      x: this.x,
      sourceId: this.sourceId,
      image: this.card?.chars.image ?? this.source?.chars.image ?? null,
      typeLine: this.card?.chars.typeLine ?? '',
      oracleText: this.card?.chars.oracleText ?? this.ability?.text ?? '',
      manaCost: this.card?.chars.manaCost ?? '',
      copy: this.copy,
    };
  }
}
