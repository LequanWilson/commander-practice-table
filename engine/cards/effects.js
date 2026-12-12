/**
 * Oracle-text effect parser.
 *
 * This is what makes a card play itself. Each entry in RULES matches one
 * templated sentence of Magic rules text and returns an executable effect plus
 * the target specs it needs. A sentence we don't recognize becomes a
 * `manualResolve` step, so an unscripted card still plays -- it just asks the
 * controller to apply that line by hand.
 *
 * Patterns are written against *normalized* text: the card's own name is
 * replaced with `~`, reminder text is stripped, and whitespace is collapsed.
 */

import { CardType, Zone, Duration, Ev, COLORS } from '../types.js';
import { fx } from '../layers.js';
import { counterStackObject } from '../flow.js';

// ----------------------------------------------------------- text helpers ---

const NUMBER_WORDS = {
  a: 1,
  an: 1,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  twenty: 20,
};

/** Parses "three", "3", "X" into a number or an x-marker. */
export function num(word, fallback = 1) {
  if (word === undefined || word === null) return fallback;
  const w = String(word).trim().toLowerCase();
  if (/^-?\d+$/.test(w)) return parseInt(w, 10);
  if (w === 'x') return 'X';
  return NUMBER_WORDS[w] ?? fallback;
}

/** Resolves a parsed amount against the live context (X comes from the spell). */
export function amount(value, ctx) {
  if (value === 'X') return ctx.x ?? 0;
  if (typeof value === 'function') return value(ctx);
  return value ?? 0;
}

const NUM = '(?:\\d+|x|a|an|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|twenty)';

/** Strips "(reminder text)". */
export function stripReminders(text) {
  let out = '';
  let depth = 0;
  for (const ch of String(text ?? '')) {
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (depth === 0) out += ch;
  }
  return out;
}

/**
 * Normalizes an ability line: self-references become `~`, reminder text goes,
 * and whitespace collapses. Keeps mana symbols intact.
 */
export function normalizeText(text, cardName = '') {
  let out = stripReminders(text);
  if (cardName) {
    // Full name, then the short name before the comma ("Krenko" for "Krenko, Mob Boss").
    const short = cardName.split(',')[0].trim();
    for (const name of [cardName, short].filter(Boolean)) {
      out = out.split(name).join('~');
    }
  }
  out = out
    .replace(/\bthis creature\b/gi, '~')
    .replace(/\bthis permanent\b/gi, '~')
    .replace(/\bthis artifact\b/gi, '~')
    .replace(/\bthis enchantment\b/gi, '~')
    .replace(/\bthis land\b/gi, '~')
    .replace(/\bthis Vehicle\b/gi, '~')
    .replace(/\bthis spell\b/gi, '~')
    .replace(/\s+/g, ' ')
    .trim();
  return out;
}

/** Splits an ability line into sentences, respecting mana symbols and quotes. */
export function splitSentences(text) {
  const out = [];
  let current = '';
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '{') depth++;
    if (ch === '}') depth--;
    current += ch;
    if (ch === '.' && depth === 0) {
      // Don't split on a decimal or an abbreviation we care about.
      out.push(current.trim());
      current = '';
    }
  }
  if (current.trim()) out.push(current.trim());
  return out.filter(Boolean);
}

// ------------------------------------------------------------ type filters ---

const TYPE_WORDS = {
  creature: (o) => o.isCreature,
  artifact: (o) => o.is(CardType.ARTIFACT),
  enchantment: (o) => o.is(CardType.ENCHANTMENT),
  land: (o) => o.isLand,
  planeswalker: (o) => o.is(CardType.PLANESWALKER),
  permanent: (o) => o.isPermanent,
  battle: (o) => o.is(CardType.BATTLE),
  instant: (o) => o.is(CardType.INSTANT),
  sorcery: (o) => o.is(CardType.SORCERY),
};

/**
 * Builds a predicate from a noun phrase like
 * "nonland permanent", "artifact or enchantment", "creature you control",
 * "Goblin creature an opponent controls", "tapped creature".
 */
export function parseFilter(phrase, { selfId = null } = {}) {
  const raw = String(phrase ?? '').toLowerCase().trim();
  const youControl = /\byou control\b/.test(raw);
  const opponentControls = /\b(?:an opponent|another player|an opponent's)\b.*\bcontrols?\b/.test(raw) ||
    /\bopponents? controls?\b/.test(raw);
  const other = /^other\b/.test(raw) || /\banother\b/.test(raw);
  const tapped = /\btapped\b/.test(raw) && !/\buntapped\b/.test(raw);
  const untapped = /\buntapped\b/.test(raw);
  const attacking = /\battacking\b/.test(raw);
  const blocking = /\bblocking\b/.test(raw);
  const token = /\btoken\b/.test(raw);
  const nontoken = /\bnontoken\b/.test(raw);
  const legendary = /\blegendary\b/.test(raw);

  // "nonland", "noncreature", "nonartifact"
  const negatedTypes = [...raw.matchAll(/\bnon-?([a-z]+)\b/g)].map((m) => m[1]);

  // Types and subtypes mentioned, ignoring the modifier words.
  const words = raw
    .replace(/\byou control\b|\ban opponent controls\b|\bopponents? control\b|\bother\b|\banother\b/g, '')
    .replace(/\bnon-?[a-z]+\b/g, '')
    .replace(/\btapped\b|\buntapped\b|\battacking\b|\bblocking\b|\btoken\b|\bnontoken\b|\blegendary\b/g, '')
    .replace(/\bcards?\b|\bspells?\b/g, '')
    .split(/\s+or\s+|,\s*|\s+/)
    .map((w) => w.trim())
    .filter(Boolean);

  const typeChecks = [];
  const subtypeWords = [];
  for (const w of words) {
    const singular = w.replace(/s$/, '');
    if (TYPE_WORDS[singular]) typeChecks.push(TYPE_WORDS[singular]);
    else if (/^[a-z-]+$/.test(singular) && singular.length > 2) subtypeWords.push(singular);
  }

  const colorWords = { white: 'W', blue: 'U', black: 'B', red: 'R', green: 'G' };
  const colorChecks = [];
  for (const w of words) if (colorWords[w]) colorChecks.push(colorWords[w]);

  return (obj, ctx = {}) => {
    const controllerId = ctx.controller ?? ctx.controllerId ?? null;
    if (other && selfId && obj.id === selfId) return false;
    if (other && ctx.self && obj.id === ctx.self.id) return false;
    if (youControl && controllerId && obj.controller !== controllerId) return false;
    if (opponentControls && controllerId && obj.controller === controllerId) return false;
    if (tapped && !obj.tapped) return false;
    if (untapped && obj.tapped) return false;
    if (attacking && !obj.attacking) return false;
    if (blocking && obj.blocking.length === 0) return false;
    if (token && !obj.token) return false;
    if (nontoken && obj.token) return false;
    if (legendary && !obj.hasSupertype('Legendary')) return false;

    for (const t of negatedTypes) {
      const check = TYPE_WORDS[t.replace(/s$/, '')];
      if (check && check(obj)) return false;
      const asSub = t.charAt(0).toUpperCase() + t.slice(1);
      if (!check && obj.hasSubtype(asSub)) return false;
    }

    if (colorChecks.length && !colorChecks.some((c) => obj.chars.colors.includes(c))) return false;

    // Types are alternatives ("artifact or enchantment").
    if (typeChecks.length && !typeChecks.some((fn) => fn(obj))) return false;

    if (subtypeWords.length) {
      const ok = subtypeWords.some((s) => {
        const cap = s.charAt(0).toUpperCase() + s.slice(1);
        return obj.hasSubtype(cap) || obj.chars.subtypes.some((x) => x.toLowerCase() === s);
      });
      // A subtype word we don't recognize shouldn't make the filter impossible.
      if (!ok && subtypeWords.every((s) => isKnownSubtype(s))) return false;
    }
    return true;
  };
}

const KNOWN_SUBTYPES = new Set();
/** Seeded lazily from the card pool so unknown words don't over-filter. */
export function seedSubtypes(pool) {
  for (const card of pool.cards) {
    const line = card.type_line ?? '';
    const right = line.split(/\s+[—–-]\s+/)[1];
    if (!right) continue;
    for (const w of right.split(/\s+/)) KNOWN_SUBTYPES.add(w.toLowerCase());
  }
}
function isKnownSubtype(word) {
  return KNOWN_SUBTYPES.has(word);
}


/**
 * Parses a counting phrase into a function of the game state. Covers the
 * templates that show up in characteristic-defining abilities and "for each"
 * clauses.
 *
 * @returns {((ctx:object)=>number)|null}
 */
export function parseCountExpression(phrase) {
  const raw = String(phrase ?? '').toLowerCase().trim().replace(/\.$/, '');

  let m = /^the number of cards in your hand$/.exec(raw);
  if (m) return (ctx) => ctx.game.player(ctx.controller ?? ctx.controllerId).hand.length;

  m = /^the number of cards in your graveyard$/.exec(raw);
  if (m) return (ctx) => ctx.game.player(ctx.controller ?? ctx.controllerId).graveyard.length;

  m = /^your life total$/.exec(raw);
  if (m) return (ctx) => ctx.game.player(ctx.controller ?? ctx.controllerId).life;

  m = /^the number of (.+?) in your graveyard$/.exec(raw);
  if (m) {
    const filter = parseFilter(m[1]);
    return (ctx) => {
      const p = ctx.game.player(ctx.controller ?? ctx.controllerId);
      return p.graveyard.filter((o) => filter(o, ctx)).length;
    };
  }

  m = /^the number of (.+?) you control$/.exec(raw);
  if (m) {
    const filter = parseFilter(`${m[1]} you control`);
    return (ctx) => ctx.game.battlefield.filter((o) => filter(o, ctx)).length;
  }

  m = /^the number of (.+?) on the battlefield$/.exec(raw);
  if (m) {
    const filter = parseFilter(m[1]);
    return (ctx) => ctx.game.battlefield.filter((o) => filter(o, ctx)).length;
  }

  m = /^the number of (?:\+1\/\+1 )counters on ~$/.exec(raw);
  if (m) return (ctx) => ctx.self?.counter('+1/+1') ?? 0;

  m = /^the number of ([a-z+/0-9-]+) counters on ~$/.exec(raw);
  if (m) return (ctx) => ctx.self?.counter(m[1]) ?? 0;

  m = /^the number of opponents you have$/.exec(raw);
  if (m) return (ctx) => ctx.game.livePlayers.filter((p) => p.id !== (ctx.controller ?? ctx.controllerId)).length;

  return null;
}

// ------------------------------------------------------------ target specs ---

/** Maps a "target ..." phrase to a target spec. */
export function targetSpecFor(phrase, opts = {}) {
  const raw = String(phrase).toLowerCase().trim();
  if (/^any target$/.test(raw)) return { type: 'any', prompt: 'any target' };
  if (/^player|^opponent|^target player|^each player/.test(raw)) {
    const opponentsOnly = /opponent/.test(raw);
    return {
      type: 'player',
      prompt: raw,
      playerFilter: opponentsOnly ? (p, ctx) => p.id !== (ctx.controller ?? ctx.controllerId) : undefined,
    };
  }
  if (/^spell/.test(raw) || /\bspell\b/.test(raw)) {
    return { type: 'spell', prompt: raw, spellFilter: spellFilterFor(raw) };
  }
  if (/creature or player/.test(raw)) return { type: 'any', prompt: raw };
  return { type: 'object', prompt: raw, filter: parseFilter(raw, opts) };
}

function spellFilterFor(raw) {
  if (/creature spell/.test(raw)) return (s) => s.card?.isCreature;
  if (/noncreature spell/.test(raw)) return (s) => !s.card?.isCreature;
  if (/instant or sorcery/.test(raw)) {
    return (s) => s.card?.is(CardType.INSTANT) || s.card?.is(CardType.SORCERY);
  }
  return undefined;
}

// ---------------------------------------------------------------- rules ---

/**
 * Each rule: a regex over a normalized sentence, and a builder that returns
 * `{ targets, run }`. `run` is a generator factory receiving (ctx, picks)
 * where `picks` resolves this rule's own targets.
 */
const RULES = [
  // ---------------------------------------------------------------- damage ---
  {
    name: 'damage_to_target',
    re: new RegExp(`^(?:~ deals|deals) (${NUM}) damage to (any target|target [^.]+?)\\.?$`, 'i'),
    build: (m) => ({
      targets: [targetSpecFor(m[2].replace(/^target /, ''))],
      *run(ctx, picks) {
        const n = amount(num(m[1]), ctx);
        for (const t of picks(0)) yield* ctx.damage(t, n);
      },
    }),
  },
  {
    name: 'damage_divided',
    re: new RegExp(`^~ deals (${NUM}) damage divided as you choose among (${NUM}|any number of) target ([^.]+?)\\.?$`, 'i'),
    build: (m) => ({
      targets: [{ ...targetSpecFor(m[3]), count: num(m[2], 1) === 'X' ? (s) => s.x : num(m[2], 1), upTo: true }],
      *run(ctx, picks) {
        const total = amount(num(m[1]), ctx);
        const targets = picks(0);
        if (targets.length === 0) return;
        const split = yield* divide(ctx, total, targets);
        for (const [t, n] of split) if (n > 0) yield* ctx.damage(t, n);
      },
    }),
  },
  {
    name: 'damage_each_opponent',
    re: new RegExp(`^~ deals (${NUM}) damage to each opponent\\.?$`, 'i'),
    build: (m) => ({
      targets: [],
      *run(ctx) {
        const n = amount(num(m[1]), ctx);
        for (const p of ctx.opponents()) yield* ctx.damage(p, n);
      },
    }),
  },
  {
    name: 'damage_each_creature',
    re: new RegExp(`^~ deals (${NUM}) damage to each ([^.]*?creature[^.]*?)\\.?$`, 'i'),
    build: (m) => ({
      targets: [],
      *run(ctx) {
        const n = amount(num(m[1]), ctx);
        const filter = parseFilter(m[2]);
        for (const obj of [...ctx.game.battlefield]) {
          if (obj.isCreature && filter(obj, ctx)) yield* ctx.damage(obj, n);
        }
      },
    }),
  },

  // ----------------------------------------------------------------- draw ---
  {
    name: 'draw',
    re: new RegExp(`^draw (${NUM}) cards?\\.?$`, 'i'),
    build: (m) => ({
      targets: [],
      *run(ctx) {
        yield* ctx.draw(amount(num(m[1]), ctx));
      },
    }),
  },
  {
    name: 'target_player_draws',
    re: new RegExp(`^target player draws (${NUM}) cards?\\.?$`, 'i'),
    build: (m) => ({
      targets: [{ type: 'player', prompt: 'target player' }],
      *run(ctx, picks) {
        for (const p of picks(0)) yield* ctx.draw(amount(num(m[1]), ctx), p);
      },
    }),
  },
  {
    name: 'each_player_draws',
    re: new RegExp(`^each player draws (${NUM}) cards?\\.?$`, 'i'),
    build: (m) => ({
      targets: [],
      *run(ctx) {
        for (const p of ctx.allPlayers()) yield* ctx.draw(amount(num(m[1]), ctx), p);
      },
    }),
  },

  // ----------------------------------------------------------------- life ---
  {
    name: 'you_gain_life',
    re: new RegExp(`^you gain (${NUM}) life\\.?$`, 'i'),
    build: (m) => ({
      targets: [],
      *run(ctx) {
        yield* ctx.gainLife(amount(num(m[1]), ctx));
      },
    }),
  },
  {
    name: 'you_lose_life',
    re: new RegExp(`^you lose (${NUM}) life\\.?$`, 'i'),
    build: (m) => ({
      targets: [],
      *run(ctx) {
        yield* ctx.loseLife(amount(num(m[1]), ctx));
      },
    }),
  },
  {
    name: 'each_opponent_loses_life',
    re: new RegExp(`^each opponent loses (${NUM}) life\\.?$`, 'i'),
    build: (m) => ({
      targets: [],
      *run(ctx) {
        for (const p of ctx.opponents()) yield* ctx.loseLife(amount(num(m[1]), ctx), p);
      },
    }),
  },
  {
    name: 'target_player_gains_life',
    re: new RegExp(`^target (player|opponent) (gains|loses) (${NUM}) life\\.?$`, 'i'),
    build: (m) => ({
      targets: [targetSpecFor(m[1])],
      *run(ctx, picks) {
        const n = amount(num(m[3]), ctx);
        for (const p of picks(0)) {
          if (/gain/i.test(m[2])) yield* ctx.gainLife(n, p);
          else yield* ctx.loseLife(n, p);
        }
      },
    }),
  },

  // -------------------------------------------------------------- removal ---
  {
    name: 'destroy_target',
    re: /^destroy target ([^.]+?)\.?$/i,
    build: (m) => ({
      targets: [targetSpecFor(m[1])],
      *run(ctx, picks) {
        for (const t of picks(0)) yield* ctx.destroy(t);
      },
    }),
  },
  {
    name: 'destroy_all',
    re: /^destroy (all|each) ([^.]+?)\.?$/i,
    build: (m) => ({
      targets: [],
      *run(ctx) {
        const filter = parseFilter(m[2]);
        for (const obj of [...ctx.game.battlefield]) {
          if (filter(obj, ctx)) yield* ctx.destroy(obj);
        }
      },
    }),
  },
  {
    name: 'exile_target',
    re: /^exile target ([^.]+?)\.?$/i,
    build: (m) => ({
      targets: [targetSpecFor(m[1])],
      *run(ctx, picks) {
        for (const t of picks(0)) yield* ctx.exileObject(t);
      },
    }),
  },
  {
    name: 'exile_all',
    re: /^exile (all|each) ([^.]+?)\.?$/i,
    build: (m) => ({
      targets: [],
      *run(ctx) {
        const filter = parseFilter(m[2]);
        for (const obj of [...ctx.game.battlefield]) {
          if (filter(obj, ctx)) yield* ctx.exileObject(obj);
        }
      },
    }),
  },
  {
    name: 'counter_target_spell',
    re: /^counter target ([^.]*spell[^.]*?)\.?$/i,
    build: (m) => ({
      targets: [targetSpecFor(m[1])],
      *run(ctx, picks) {
        for (const t of picks(0)) {
          if (t) yield* counterStackObject(ctx.game, t);
        }
      },
    }),
  },
  {
    name: 'return_to_hand',
    re: /^return target ([^.]+?) to (?:its|their) owner'?s? hands?\.?$/i,
    build: (m) => ({
      targets: [targetSpecFor(m[1])],
      *run(ctx, picks) {
        for (const t of picks(0)) yield* ctx.bounce(t);
      },
    }),
  },
  {
    name: 'return_from_graveyard',
    re: /^return target ([^.]+?) card from your graveyard to your hand\.?$/i,
    build: (m) => ({
      targets: [{ ...targetSpecFor(m[1]), zones: [Zone.GRAVEYARD], ownedByYou: true }],
      *run(ctx, picks) {
        for (const t of picks(0)) yield* ctx.move(t, Zone.HAND);
      },
    }),
  },
  {
    name: 'reanimate',
    re: /^return target ([^.]+?) card from your graveyard to the battlefield\.?$/i,
    build: (m) => ({
      targets: [{ ...targetSpecFor(m[1]), zones: [Zone.GRAVEYARD] }],
      *run(ctx, picks) {
        for (const t of picks(0)) yield* ctx.move(t, Zone.BATTLEFIELD);
      },
    }),
  },
  {
    name: 'sacrifice_self',
    re: /^sacrifice ~\.?$/i,
    build: () => ({
      targets: [],
      *run(ctx) {
        if (ctx.self) yield* ctx.sacrifice(ctx.self);
      },
    }),
  },
  {
    name: 'each_player_sacrifices',
    re: /^each (player|opponent) sacrifices (?:a|an|one) ([^.]+?)\.?$/i,
    build: (m) => ({
      targets: [],
      *run(ctx) {
        const filter = parseFilter(m[2]);
        const players = /opponent/i.test(m[1]) ? ctx.opponents() : ctx.allPlayers();
        for (const p of players) {
          const options = ctx.game.battlefield.filter((o) => o.controller === p.id && filter(o, { controller: p.id }));
          if (options.length === 0) continue;
          const chosen = yield* ctx.chooseCards({
            from: options,
            min: 1,
            max: 1,
            player: p.id,
            prompt: `Sacrifice ${m[2]}`,
          });
          for (const obj of chosen) yield* ctx.sacrifice(obj);
        }
      },
    }),
  },

  // ----------------------------------------------------------------- pump ---
  {
    name: 'target_gets_pt',
    re: new RegExp(`^target ([^.]+?) gets ([+-]\\d+|[+-]x)/([+-]\\d+|[+-]x) until end of turn\\.?$`, 'i'),
    build: (m) => ({
      targets: [targetSpecFor(m[1])],
      *run(ctx, picks) {
        const p = signedAmount(m[2], ctx);
        const t = signedAmount(m[3], ctx);
        for (const obj of picks(0)) {
          const id = obj.id;
          ctx.addEffect(
            fx.modifyPT({
              power: p,
              toughness: t,
              duration: Duration.END_OF_TURN,
              affects: (o) => o.id === id,
              text: `${m[2]}/${m[3]} until end of turn`,
            })
          );
        }
      },
    }),
  },
  {
    name: 'group_gets_pt',
    re: new RegExp(`^(creatures you control|all creatures|[^.]*?creatures you control) get ([+-]\\d+|[+-]x)/([+-]\\d+|[+-]x) until end of turn\\.?$`, 'i'),
    build: (m) => ({
      targets: [],
      *run(ctx) {
        const p = signedAmount(m[2], ctx);
        const t = signedAmount(m[3], ctx);
        const filter = parseFilter(m[1]);
        const controllerId = ctx.controllerId;
        ctx.addEffect(
          fx.modifyPT({
            power: p,
            toughness: t,
            duration: Duration.END_OF_TURN,
            affects: (o) => o.isCreature && filter(o, { controller: controllerId }),
            text: `${m[2]}/${m[3]} until end of turn`,
          })
        );
      },
    }),
  },
  {
    name: 'target_gains_keyword',
    re: /^target ([^.]+?) gains? ([a-z, ]+?) until end of turn\.?$/i,
    build: (m) => {
      const keywords = m[2].split(/,\s*|\s+and\s+/).map((k) => k.trim().toLowerCase()).filter(Boolean);
      return {
        targets: [targetSpecFor(m[1])],
        *run(ctx, picks) {
          for (const obj of picks(0)) {
            const id = obj.id;
            ctx.addEffect(
              fx.grantKeywords(keywords, {
                duration: Duration.END_OF_TURN,
                affects: (o) => o.id === id,
                text: `gains ${keywords.join(', ')} until end of turn`,
              })
            );
          }
        },
      };
    },
  },

  // ------------------------------------------------------------- counters ---
  {
    name: 'put_counters_on_target',
    re: new RegExp(`^put (${NUM}) ([+-]\\d/[+-]\\d|[a-z ]+?) counters? on target ([^.]+?)\\.?$`, 'i'),
    build: (m) => ({
      targets: [targetSpecFor(m[3])],
      *run(ctx, picks) {
        const n = amount(num(m[1]), ctx);
        const type = counterName(m[2]);
        for (const obj of picks(0)) yield* ctx.addCounters(obj, type, n);
      },
    }),
  },
  {
    name: 'put_counters_on_self',
    re: new RegExp(`^put (${NUM}) ([+-]\\d/[+-]\\d|[a-z ]+?) counters? on ~\\.?$`, 'i'),
    build: (m) => ({
      targets: [],
      *run(ctx) {
        if (!ctx.self) return;
        yield* ctx.addCounters(ctx.self, counterName(m[2]), amount(num(m[1]), ctx));
      },
    }),
  },
  {
    name: 'put_counters_on_each',
    re: new RegExp(`^put (${NUM}) ([+-]\\d/[+-]\\d|[a-z ]+?) counters? on each ([^.]+?)\\.?$`, 'i'),
    build: (m) => ({
      targets: [],
      *run(ctx) {
        const n = amount(num(m[1]), ctx);
        const type = counterName(m[2]);
        const filter = parseFilter(m[3]);
        for (const obj of [...ctx.game.battlefield]) {
          if (filter(obj, ctx)) yield* ctx.addCounters(obj, type, n);
        }
      },
    }),
  },

  // --------------------------------------------------------------- tokens ---
  {
    name: 'create_token',
    re: new RegExp(
      `^create (${NUM}) (?:tapped )?(\\d+|x)/(\\d+|x) ([a-z, ]*?) ?([A-Za-z][A-Za-z' -]*?) (?:creature )?tokens?(?: with ([^.]+?))?\\.?$`,
      'i'
    ),
    build: (m) => ({
      targets: [],
      *run(ctx) {
        const count = amount(num(m[1]), ctx);
        const power = m[2].toLowerCase() === 'x' ? ctx.x : parseInt(m[2], 10);
        const toughness = m[3].toLowerCase() === 'x' ? ctx.x : parseInt(m[3], 10);
        const colors = parseColorWords(m[4]);
        const subtypes = m[5]
          .split(/\s+/)
          .map((w) => w.trim())
          .filter(Boolean)
          .map((w) => w.charAt(0).toUpperCase() + w.slice(1));
        const keywords = (m[6] ?? '')
          .split(/,\s*|\s+and\s+/)
          .map((k) => k.trim().toLowerCase())
          .filter(Boolean);
        yield* ctx.createToken(
          {
            name: `${subtypes.join(' ')} Token`,
            power,
            toughness,
            colors,
            types: ['Creature'],
            subtypes,
            text: keywords.join(', '),
          },
          { count, tapped: /^create \d+ tapped/i.test(m[0]) }
        );
      },
    }),
  },
  {
    name: 'create_treasure',
    re: new RegExp(`^create (${NUM}) Treasure tokens?\\.?$`, 'i'),
    build: (m) => ({
      targets: [],
      *run(ctx) {
        yield* ctx.createToken(TREASURE_SPEC, { count: amount(num(m[1]), ctx) });
      },
    }),
  },

  // ------------------------------------------------------------- tap/untap ---
  {
    name: 'tap_target',
    re: /^(tap|untap) target ([^.]+?)\.?$/i,
    build: (m) => ({
      targets: [targetSpecFor(m[2])],
      *run(ctx, picks) {
        for (const obj of picks(0)) {
          if (/^tap$/i.test(m[1])) ctx.tap(obj);
          else ctx.untap(obj);
        }
      },
    }),
  },
  {
    name: 'tap_all',
    re: /^(tap|untap) all ([^.]+?)\.?$/i,
    build: (m) => ({
      targets: [],
      *run(ctx) {
        const filter = parseFilter(m[2]);
        for (const obj of ctx.game.battlefield) {
          if (!filter(obj, ctx)) continue;
          if (/^tap$/i.test(m[1])) ctx.tap(obj);
          else ctx.untap(obj);
        }
      },
    }),
  },

  // ------------------------------------------------- library manipulation ---
  {
    name: 'scry',
    re: new RegExp(`^scry (${NUM})\\.?$`, 'i'),
    build: (m) => ({
      targets: [],
      *run(ctx) {
        yield* scry(ctx, amount(num(m[1]), ctx));
      },
    }),
  },
  {
    name: 'surveil',
    re: new RegExp(`^surveil (${NUM})\\.?$`, 'i'),
    build: (m) => ({
      targets: [],
      *run(ctx) {
        yield* surveil(ctx, amount(num(m[1]), ctx));
      },
    }),
  },
  {
    name: 'mill',
    re: new RegExp(`^(?:target player|each player|each opponent|you) mills? (${NUM}) cards?\\.?$`, 'i'),
    build: (m) => {
      const who = /target player/i.test(m[0])
        ? 'target'
        : /each player/i.test(m[0])
          ? 'all'
          : /each opponent/i.test(m[0])
            ? 'opponents'
            : 'you';
      return {
        targets: who === 'target' ? [{ type: 'player', prompt: 'target player' }] : [],
        *run(ctx, picks) {
          const n = amount(num(m[1]), ctx);
          const players =
            who === 'target' ? picks(0) : who === 'all' ? ctx.allPlayers() : who === 'opponents' ? ctx.opponents() : [ctx.you];
          for (const p of players) yield* ctx.mill(n, p);
        },
      };
    },
  },
  {
    name: 'search_basic_land_to_battlefield',
    re: /^search your library for (?:a|up to (\w+)) basic land cards?,? (?:and )?put (?:it|them) onto the battlefield( tapped)?(?:,? then shuffle)?\.?$/i,
    build: (m) => ({
      targets: [],
      *run(ctx) {
        const max = m[1] ? num(m[1]) : 1;
        yield* searchLibrary(ctx, {
          count: max,
          filter: (o) => o.printed.supertypes.includes('Basic') && o.printed.types.includes(CardType.LAND),
          destination: Zone.BATTLEFIELD,
          tapped: Boolean(m[2]),
          prompt: 'Choose basic land card(s)',
        });
      },
    }),
  },
  {
    name: 'search_to_hand',
    re: /^search your library for (?:a|an) ([^.]+?) card,? (?:reveal it,? )?(?:and )?put it into your hand(?:,? then shuffle)?\.?$/i,
    build: (m) => ({
      targets: [],
      *run(ctx) {
        const filter = parseFilter(m[1]);
        yield* searchLibrary(ctx, {
          count: 1,
          filter: (o) => filter(o, ctx),
          destination: Zone.HAND,
          prompt: `Choose ${m[1]} card`,
        });
      },
    }),
  },

  // ------------------------------------------------------------- discard ---
  {
    name: 'discard',
    re: new RegExp(`^(?:target player|each player|each opponent|you) discards? (${NUM}|all) cards?\\.?$`, 'i'),
    build: (m) => {
      const who = /target player/i.test(m[0])
        ? 'target'
        : /each player/i.test(m[0])
          ? 'all'
          : /each opponent/i.test(m[0])
            ? 'opponents'
            : 'you';
      return {
        targets: who === 'target' ? [{ type: 'player', prompt: 'target player' }] : [],
        *run(ctx, picks) {
          const players =
            who === 'target' ? picks(0) : who === 'all' ? ctx.allPlayers() : who === 'opponents' ? ctx.opponents() : [ctx.you];
          for (const p of players) {
            const n = m[1].toLowerCase() === 'all' ? p.hand.length : amount(num(m[1]), ctx);
            yield* discard(ctx, p, n);
          }
        },
      };
    },
  },

  // ----------------------------------------------------------------- mana ---
  {
    name: 'add_mana',
    re: /^add ((?:\{[^}]+\})+)\.?$/i,
    build: (m) => ({
      targets: [],
      isManaEffect: true,
      *run(ctx) {
        for (const sym of m[1].matchAll(/\{([^}]+)\}/g)) {
          const s = sym[1].toUpperCase();
          if (COLORS.includes(s) || s === 'C') ctx.addMana(s, { sourceId: ctx.self?.id });
          else if (/^\d+$/.test(s)) {
            for (let i = 0; i < parseInt(s, 10); i++) ctx.addMana('C', { sourceId: ctx.self?.id });
          }
        }
      },
    }),
  },
  {
    name: 'add_mana_any_color',
    re: new RegExp(`^add (${NUM}) mana of any (?:one )?colors?\\.?$`, 'i'),
    build: (m) => ({
      targets: [],
      isManaEffect: true,
      *run(ctx) {
        const n = amount(num(m[1]), ctx);
        for (let i = 0; i < n; i++) {
          const color = yield* ctx.chooseOption({
            prompt: 'Choose a color',
            options: COLORS.map((c) => ({ id: c, label: c })),
          });
          ctx.addMana(color, { sourceId: ctx.self?.id });
        }
      },
    }),
  },

  // ---------------------------------------------------------- misc common ---
  {
    name: 'gain_control',
    re: /^gain control of target ([^.]+?)(?: until end of turn)?\.?$/i,
    build: (m) => {
      const untilEot = /until end of turn/i.test(m[0]);
      return {
        targets: [targetSpecFor(m[1])],
        *run(ctx, picks) {
          for (const obj of picks(0)) {
            const id = obj.id;
            ctx.addEffect(
              fx.gainControl(ctx.controllerId, {
                duration: untilEot ? Duration.END_OF_TURN : Duration.PERMANENT,
                affects: (o) => o.id === id,
                text: 'gain control',
              })
            );
          }
        },
      };
    },
  },
  {
    name: 'extra_turn',
    re: /^take an extra turn after this one\.?$/i,
    build: () => ({
      targets: [],
      *run(ctx) {
        ctx.you.extraTurns++;
        ctx.log(`${ctx.you.name} will take an extra turn.`);
      },
    }),
  },
  {
    name: 'untap_all_lands',
    re: /^untap all lands you control\.?$/i,
    build: () => ({
      targets: [],
      *run(ctx) {
        for (const obj of ctx.game.battlefield) {
          if (obj.isLand && obj.controller === ctx.controllerId) ctx.untap(obj);
        }
      },
    }),
  },
  {
    name: 'you_may_draw_then_discard',
    re: new RegExp(`^draw (${NUM}) cards?,? then discard (${NUM}) cards?\\.?$`, 'i'),
    build: (m) => ({
      targets: [],
      *run(ctx) {
        yield* ctx.draw(amount(num(m[1]), ctx));
        yield* discard(ctx, ctx.you, amount(num(m[2]), ctx));
      },
    }),
  },

  // ------------------------------------------- self-referential effects ---
  {
    name: 'self_pump',
    re: new RegExp(`^~ gets ([+-]\\d+|[+-]x)/([+-]\\d+|[+-]x) until end of turn\\.?$`, 'i'),
    build: (m) => ({
      targets: [],
      *run(ctx) {
        if (!ctx.self) return;
        const id = ctx.self.id;
        ctx.addEffect(
          fx.modifyPT({
            power: signedAmount(m[1], ctx),
            toughness: signedAmount(m[2], ctx),
            duration: Duration.END_OF_TURN,
            affects: (o) => o.id === id,
            text: `${m[1]}/${m[2]} until end of turn`,
          })
        );
      },
    }),
  },
  {
    name: 'self_gains_keywords',
    re: /^~ gains? ([a-z, ]+?(?:and [a-z ]+)?) until end of turn\.?$/i,
    build: (m) => {
      const keywords = splitKeywordList(m[1]);
      return {
        targets: [],
        *run(ctx) {
          if (!ctx.self || keywords.length === 0) return;
          const id = ctx.self.id;
          ctx.addEffect(
            fx.grantKeywords(keywords, {
              duration: Duration.END_OF_TURN,
              affects: (o) => o.id === id,
              text: `gains ${keywords.join(', ')} until end of turn`,
            })
          );
        },
      };
    },
  },
  {
    // "It gains haste until end of turn." -- refers to whatever the previous
    // sentence acted on, which we track in ctx.it.
    name: 'it_gains_keywords',
    re: /^(?:it|that creature|that permanent|they) gains? ([a-z, ]+?(?:and [a-z ]+)?) until end of turn\.?$/i,
    build: (m) => {
      const keywords = splitKeywordList(m[1]);
      return {
        targets: [],
        *run(ctx) {
          for (const obj of ctx.it ?? []) {
            const id = obj.id;
            ctx.addEffect(
              fx.grantKeywords(keywords, {
                duration: Duration.END_OF_TURN,
                affects: (o) => o.id === id,
                text: `gains ${keywords.join(', ')} until end of turn`,
              })
            );
          }
        },
      };
    },
  },
  {
    name: 'it_gets_pt',
    re: new RegExp(`^(?:it|that creature|they) gets? ([+-]\\d+|[+-]x)/([+-]\\d+|[+-]x) until end of turn\\.?$`, 'i'),
    build: (m) => ({
      targets: [],
      *run(ctx) {
        for (const obj of ctx.it ?? []) {
          const id = obj.id;
          ctx.addEffect(
            fx.modifyPT({
              power: signedAmount(m[1], ctx),
              toughness: signedAmount(m[2], ctx),
              duration: Duration.END_OF_TURN,
              affects: (o) => o.id === id,
              text: `${m[1]}/${m[2]} until end of turn`,
            })
          );
        }
      },
    }),
  },
  {
    name: 'untap_or_tap_it',
    re: /^(tap|untap) (?:it|that creature|that permanent|that land)\.?$/i,
    build: (m) => ({
      targets: [],
      *run(ctx) {
        for (const obj of ctx.it ?? []) {
          if (/^tap$/i.test(m[1])) ctx.tap(obj);
          else ctx.untap(obj);
        }
      },
    }),
  },
  {
    name: 'exile_self',
    re: /^exile ~\.?$/i,
    build: () => ({
      targets: [],
      *run(ctx) {
        if (ctx.self) yield* ctx.exileObject(ctx.self);
      },
    }),
  },
  {
    name: 'regenerate_self',
    re: /^regenerate ~\.?$/i,
    build: () => ({
      targets: [],
      *run(ctx) {
        if (!ctx.self) return;
        // CR 701.15 -- a regeneration shield replaces the next destruction.
        ctx.self.memory.regenerationShields = (ctx.self.memory.regenerationShields ?? 0) + 1;
        ctx.log(`${ctx.self.chars.name} gains a regeneration shield.`);
      },
    }),
  },
  {
    name: 'regenerate_target',
    re: /^regenerate target ([^.]+?)\.?$/i,
    build: (m) => ({
      targets: [targetSpecFor(m[1])],
      *run(ctx, picks) {
        for (const obj of picks(0)) {
          obj.memory.regenerationShields = (obj.memory.regenerationShields ?? 0) + 1;
          ctx.log(`${obj.chars.name} gains a regeneration shield.`);
        }
      },
    }),
  },
  {
    name: 'transform_self',
    re: /^transform ~\.?$/i,
    build: () => ({
      targets: [],
      *run(ctx) {
        if (!ctx.self) return;
        if (ctx.self.turnOver()) {
          ctx.game.touch();
          ctx.log(`${ctx.self.chars.name} transforms.`);
          yield* ctx.game.emit({ type: Ev.TRANSFORMED, object: ctx.self });
        }
      },
    }),
  },
  {
    name: 'self_discard',
    re: new RegExp(`^discard (${NUM}|your hand) cards?\\.?$`, 'i'),
    build: (m) => ({
      targets: [],
      *run(ctx) {
        const n = /your hand/i.test(m[1]) ? ctx.you.hand.length : amount(num(m[1]), ctx);
        yield* discard(ctx, ctx.you, n);
      },
    }),
  },
  {
    name: 'damage_to_you',
    re: new RegExp(`^~ deals (${NUM}) damage to you\\.?$`, 'i'),
    build: (m) => ({
      targets: [],
      *run(ctx) {
        yield* ctx.damage(ctx.you, amount(num(m[1]), ctx));
      },
    }),
  },
  {
    name: 'exile_top_of_library',
    re: new RegExp(`^exile the top (${NUM}) cards? of your library\\.?$`, 'i'),
    build: (m) => ({
      targets: [],
      *run(ctx) {
        const n = amount(num(m[1]), ctx);
        const cards = ctx.you.library.slice(0, n);
        for (const card of cards) yield* ctx.exileObject(card);
        remember(ctx, cards);
      },
    }),
  },
  {
    name: 'add_mana_choice',
    re: /^add ((?:\{[WUBRGC]\})(?:,? (?:or )?\{[WUBRGC]\})+)\.?$/i,
    build: (m) => ({
      targets: [],
      isManaEffect: true,
      *run(ctx) {
        const colors = [...m[1].matchAll(/\{([WUBRGC])\}/gi)].map((x) => x[1].toUpperCase());
        const chosen = yield* ctx.chooseOption({
          prompt: 'Choose which mana to add',
          options: colors.map((c) => ({ id: c, label: `{${c}}` })),
        });
        ctx.addMana(chosen, { sourceId: ctx.self?.id });
      },
    }),
  },
  {
    name: 'you_sacrifice',
    re: /^sacrifice (?:a|an|one|another) ([a-z ,'-]+?)\.?$/i,
    build: (m) => ({
      targets: [],
      *run(ctx) {
        const filter = parseFilter(m[1]);
        const options = ctx.game.battlefield.filter(
          (o) => o.controller === ctx.controllerId && filter(o, ctx)
        );
        if (options.length === 0) return;
        const chosen = yield* ctx.chooseCards({
          from: options,
          min: 1,
          max: 1,
          prompt: `Sacrifice ${m[1]}`,
        });
        for (const obj of chosen) yield* ctx.sacrifice(obj);
      },
    }),
  },
  {
    name: 'put_counters_on_it',
    re: new RegExp(`^put (${NUM}) ([+-]\\d/[+-]\\d|[a-z ]+?) counters? on (?:it|that creature|that permanent)\\.?$`, 'i'),
    build: (m) => ({
      targets: [],
      *run(ctx) {
        const n = amount(num(m[1]), ctx);
        const type = counterName(m[2]);
        for (const obj of ctx.it ?? []) yield* ctx.addCounters(obj, type, n);
      },
    }),
  },
  {
    name: 'proliferate_noop',
    re: /^(?:it can't be regenerated|this ability triggers only once each turn)\.?$/i,
    build: () => ({ targets: [], *run() {} }),
  },

  {
    name: 'exile_top_card_no_count',
    re: /^exile the top card of your library\.?$/i,
    build: () => ({
      targets: [],
      *run(ctx) {
        const card = ctx.you.library[0];
        if (!card) return;
        yield* ctx.exileObject(card);
        remember(ctx, [card]);
      },
    }),
  },
  {
    name: 'untap_self',
    re: /^untap ~\.?$/i,
    build: () => ({
      targets: [],
      *run(ctx) {
        if (ctx.self) ctx.untap(ctx.self);
      },
    }),
  },
  {
    name: 'tap_self',
    re: /^tap ~\.?$/i,
    build: () => ({
      targets: [],
      *run(ctx) {
        if (ctx.self) ctx.tap(ctx.self);
      },
    }),
  },
  {
    name: 'return_self_from_graveyard',
    re: /^return (?:this card|~) from your graveyard to your hand\.?$/i,
    build: () => ({
      targets: [],
      *run(ctx) {
        if (ctx.self && ctx.self.zone === Zone.GRAVEYARD) yield* ctx.move(ctx.self, Zone.HAND);
      },
    }),
  },
  {
    name: 'return_self_from_graveyard_to_bf',
    re: /^return (?:this card|~) from your graveyard to the battlefield( tapped)?\.?$/i,
    build: (m) => ({
      targets: [],
      *run(ctx) {
        if (ctx.self && ctx.self.zone === Zone.GRAVEYARD) {
          yield* ctx.move(ctx.self, Zone.BATTLEFIELD, { tapped: Boolean(m[1]) });
        }
      },
    }),
  },
  {
    name: 'opponent_reveals_hand',
    re: /^target opponent reveals their hand\.?$/i,
    build: () => ({
      targets: [{ type: 'player', prompt: 'target opponent', playerFilter: (p, ctx) => p.id !== (ctx.controller ?? ctx.controllerId) }],
      *run(ctx, picks) {
        for (const p of picks(0)) {
          for (const card of p.hand) {
            card.revealedTo = [...new Set([...(card.revealedTo ?? []), ...ctx.game.players.map((x) => x.id)])];
          }
          ctx.game.touch();
          ctx.log(`${p.name} reveals their hand.`);
        }
      },
    }),
  },
  {
    name: 'it_deals_damage',
    re: new RegExp(`^it deals (${NUM}) damage to (any target|target [^.]+?)\\.?$`, 'i'),
    build: (m) => ({
      targets: [targetSpecFor(m[2].replace(/^target /, ''))],
      *run(ctx, picks) {
        const n = amount(num(m[1]), ctx);
        const source = (ctx.it ?? [])[0] ?? ctx.self;
        for (const t of picks(0)) yield* ctx.game.dealDamage(source, t, n);
      },
    }),
  },
  {
    name: 'become_monarch',
    re: /^you become the monarch\.?$/i,
    build: () => ({
      targets: [],
      *run(ctx) {
        ctx.game.monarch = ctx.controllerId;
        ctx.game.touch();
        ctx.log(`${ctx.you.name} becomes the monarch.`);
      },
    }),
  },
  {
    name: 'goad_noop',
    re: /^if you do, (.+)$/i,
    build: (m) => {
      // "If you do, ..." follows an optional cost we already paid, so the
      // consequence simply happens.
      const inner = parseEffectText(m[1], {});
      return {
        targets: inner.targets,
        *run(ctx) {
          const gen = inner.effect(ctx);
          if (gen && typeof gen.next === 'function') yield* gen;
        },
      };
    },
  },

  // ---------------------------------------------------------------- lands ---
  {
    name: 'fetchland_search',
    re: /^search your library for (?:a|an) ([^.]+?) card,? (?:and )?put it onto the battlefield( tapped)?(?:,? then shuffle)?\.?$/i,
    build: (m) => ({
      targets: [],
      *run(ctx) {
        const wanted = landTypePhrase(m[1]);
        yield* searchLibrary(ctx, {
          count: 1,
          filter: (o) => wanted(o),
          destination: Zone.BATTLEFIELD,
          tapped: Boolean(m[2]),
          prompt: `Choose ${m[1]} card`,
          shuffle: false,
        });
      },
    }),
  },
  {
    name: 'then_shuffle',
    re: /^then shuffle\.?$/i,
    build: () => ({
      targets: [],
      *run(ctx) {
        ctx.shuffle();
      },
    }),
  },
  {
    name: 'shuffle_your_library',
    re: /^shuffle(?: your library)?\.?$/i,
    build: () => ({
      targets: [],
      *run(ctx) {
        ctx.shuffle();
      },
    }),
  },
  {
    name: 'add_mana_of_any_type_a_land_could_produce',
    re: /^add one mana of any type that a land (you control|an opponent controls) could produce\.?$/i,
    build: (m) => ({
      targets: [],
      isManaEffect: true,
      *run(ctx) {
        const colors = colorsProducibleByLands(ctx, /opponent/i.test(m[1]));
        if (colors.length === 0) {
          ctx.log('No mana could be produced.');
          return;
        }
        const chosen =
          colors.length === 1
            ? colors[0]
            : yield* ctx.chooseOption({
                prompt: 'Choose which mana to add',
                options: colors.map((c) => ({ id: c, label: `{${c}}` })),
              });
        ctx.addMana(chosen, { sourceId: ctx.self?.id });
      },
    }),
  },

  {
    name: 'proliferate',
    re: /^proliferate(?: (twice|three times))?\.?$/i,
    build: (m) => {
      const times = m[1] === 'twice' ? 2 : m[1] === 'three times' ? 3 : 1;
      return {
        targets: [],
        *run(ctx) {
          for (let i = 0; i < times; i++) yield* proliferate(ctx);
        },
      };
    },
  },
  {
    // "Until end of turn, creatures you control get +1/+1 and gain trample."
    name: 'until_eot_group_pump',
    re: new RegExp(
      `^until end of turn, ([a-z ,'-]*?) (?:get|gets) ([+-]\\\\d+|[+-]x)/([+-]\\\\d+|[+-]x)(?: and gain (?:and )?([a-z, ]+?))?\\\\.?$`,
      'i'
    ),
    build: (m) => ({
      targets: [],
      *run(ctx) {
        yield* groupPumpAndGrant(ctx, m[1], m[2], m[3], m[4]);
      },
    }),
  },
  {
    // "...creatures you control gain trample and get +X/+X until end of turn,
    //  where X is the number of creatures you control."
    name: 'group_gain_and_pump',
    re: new RegExp(
      `^([a-z ,'-]*?) gain ([a-z, ]+?) and get ([+-]\\\\d+|[+-]x)/([+-]\\\\d+|[+-]x) until end of turn(?:, where x is (.+?))?\\\\.?$`,
      'i'
    ),
    build: (m) => ({
      targets: [],
      *run(ctx) {
        const xFn = m[5] ? parseCountExpression(m[5]) : null;
        const xValue = xFn ? xFn(ctx) : ctx.x;
        yield* groupPumpAndGrant(ctx, m[1], m[3], m[4], m[2], xValue);
      },
    }),
  },
  {
    name: 'it_deals_damage_to_you',
    re: new RegExp(`^it deals (${NUM}) damage to you\\.?$`, 'i'),
    build: (m) => ({
      targets: [],
      *run(ctx) {
        const source = (ctx.it ?? [])[0] ?? ctx.self;
        yield* ctx.game.dealDamage(source, ctx.you, amount(num(m[1]), ctx));
      },
    }),
  },
  {
    name: 'its_controller_gains_life',
    re: new RegExp(`^its (?:controller|owner) (gains|loses) (${NUM}) life\\.?$`, 'i'),
    build: (m) => ({
      targets: [],
      *run(ctx) {
        const subject = (ctx.it ?? [])[0];
        const player = subject ? ctx.game.player(subject.controller ?? subject.owner) : null;
        if (!player) return;
        const n = amount(num(m[2]), ctx);
        if (/gains/i.test(m[1])) yield* ctx.gainLife(n, player);
        else yield* ctx.loseLife(n, player);
      },
    }),
  },
  {
    name: 'its_controller_searches_basic',
    re: /^its controller (?:may )?search(?:es)? their library for a basic land card,? puts? it onto the battlefield( tapped)?,? then shuffles?\.?$/i,
    build: (m) => ({
      targets: [],
      *run(ctx) {
        const subject = (ctx.it ?? [])[0];
        const player = subject ? ctx.game.player(subject.controller ?? subject.owner) : null;
        if (!player) return;
        const basics = player.library.filter(
          (o) => o.printed.supertypes.includes('Basic') && o.printed.types.includes(CardType.LAND)
        );
        if (basics.length) {
          const chosen = yield* ctx.chooseCards({
            from: basics,
            min: 0,
            max: 1,
            player: player.id,
            prompt: 'You may search for a basic land card',
            reason: 'search',
          });
          for (const card of chosen) {
            yield* ctx.move(card, Zone.BATTLEFIELD, { tapped: Boolean(m[1]), cause: 'search' });
          }
        }
        ctx.shuffle(player);
      },
    }),
  },
  {
    name: 'target_player_searches_basic',
    re: /^target player searches their library for a basic land card, puts it onto the battlefield( tapped)?, then shuffles\.?$/i,
    build: (m) => ({
      targets: [{ type: 'player', prompt: 'target player' }],
      *run(ctx, picks) {
        for (const player of picks(0)) {
          const basics = player.library.filter(
            (o) => o.printed.supertypes.includes('Basic') && o.printed.types.includes(CardType.LAND)
          );
          if (basics.length) {
            const chosen = yield* ctx.chooseCards({
              from: basics,
              min: 0,
              max: 1,
              player: player.id,
              prompt: 'Search for a basic land card',
              reason: 'search',
            });
            for (const card of chosen) {
              yield* ctx.move(card, Zone.BATTLEFIELD, { tapped: Boolean(m[1]), cause: 'search' });
            }
          }
          ctx.shuffle(player);
        }
      },
    }),
  },
  {
    name: 'create_token_for_each',
    re: new RegExp(
      `^create a (\\\\d+)/(\\\\d+) ([a-z, ]*?) ?([A-Za-z][A-Za-z' -]*?) (?:creature )?token for each (.+?)\\\\.?$`,
      'i'
    ),
    build: (m) => ({
      targets: [],
      *run(ctx) {
        const counter = parseCountExpression(`the number of ${m[5]}`);
        const count = counter ? counter(ctx) : 1;
        if (count <= 0) return;
        const subtypes = m[4].split(/\s+/).filter(Boolean).map((w) => w.charAt(0).toUpperCase() + w.slice(1));
        yield* ctx.createToken(
          {
            name: `${subtypes.join(' ')} Token`,
            power: parseInt(m[1], 10),
            toughness: parseInt(m[2], 10),
            colors: parseColorWords(m[3]),
            types: ['Creature'],
            subtypes,
          },
          { count }
        );
      },
    }),
  },
];

// -------------------------------------------------------------- utilities ---


/**
 * "Plains or Swamp", "basic land", "Forest" -> a predicate over library cards.
 * Used by fetchlands, which name land *types* rather than card types.
 */
export function landTypePhrase(phrase) {
  const raw = String(phrase).toLowerCase();
  const basic = /\bbasic\b/.test(raw);
  const typeWords = raw
    .replace(/\bbasic\b|\bland\b|\bcards?\b/g, '')
    .split(/\s+or\s+|,\s*|\s+/)
    .map((w) => w.trim())
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1));

  return (obj) => {
    const printed = obj.printed ?? obj;
    const types = printed.types ?? [];
    const subtypes = printed.subtypes ?? [];
    const supertypes = printed.supertypes ?? [];
    if (!types.includes(CardType.LAND)) return false;
    if (basic && !supertypes.includes('Basic')) return false;
    if (typeWords.length === 0) return true;
    return typeWords.some((t) => subtypes.includes(t));
  };
}

/** The union of colors the relevant lands on the battlefield can make. */
export function colorsProducibleByLands(ctx, opponentsLands) {
  const out = new Set();
  const controllerId = ctx.controllerId ?? ctx.controller;
  for (const obj of ctx.game.battlefield) {
    if (!obj.isLand) continue;
    const isOpponents = obj.controller !== controllerId;
    if (opponentsLands !== isOpponents) continue;
    for (const ability of obj.script?.activated ?? []) {
      if (!ability.isManaAbility) continue;
      const produces = typeof ability.produces === 'function'
        ? ability.produces({ game: ctx.game, self: obj, controller: obj.controller })
        : ability.produces;
      for (const option of produces ?? []) {
        for (const color of Array.isArray(option) ? option : [option]) out.add(color);
      }
    }
  }
  return [...out];
}


/** CR 701.33 -- proliferate. */
export function* proliferate(ctx) {
  const candidates = ctx.game.battlefield.filter((o) => Object.keys(o.counters).length > 0);
  const playersWithCounters = ctx.game.livePlayers.filter(
    (p) => p.poison > 0 || Object.keys(p.counters).length > 0
  );
  if (candidates.length === 0 && playersWithCounters.length === 0) return;

  const chosen = yield* ctx.chooseCards({
    from: candidates,
    min: 0,
    max: candidates.length,
    prompt: 'Proliferate: choose any number of permanents with counters',
    reason: 'proliferate',
  });
  for (const obj of chosen) {
    for (const [type, n] of Object.entries({ ...obj.counters })) {
      if (n > 0) yield* ctx.addCounters(obj, type, 1);
    }
  }
  // Players with counters can be chosen too; keep it to poison, which is the
  // only kind that regularly matters at a Commander table.
  for (const player of playersWithCounters) {
    const alsoThem = yield* ctx.ask(`Proliferate: give ${player.name} another poison counter?`);
    if (alsoThem && player.poison > 0) {
      player.poison++;
      ctx.game.touch();
      ctx.log(`${player.name} gets another poison counter (${player.poison}).`);
    }
  }
}

/** Shared by the several "group gets +N/+N and gains <keywords>" templates. */
export function* groupPumpAndGrant(ctx, groupPhrase, powerTok, toughnessTok, keywordList, xOverride) {
  const filter = parseFilter(groupPhrase || 'creatures you control');
  const controllerId = ctx.controllerId;
  const xCtx = xOverride === undefined ? ctx : { ...ctx, x: xOverride };
  const affects = (o) => o.zone === Zone.BATTLEFIELD && filter(o, { controller: controllerId });

  if (powerTok) {
    ctx.addEffect(
      fx.modifyPT({
        power: signedAmount(powerTok, xCtx),
        toughness: signedAmount(toughnessTok, xCtx),
        duration: Duration.END_OF_TURN,
        affects,
        text: `${powerTok}/${toughnessTok} until end of turn`,
      })
    );
  }
  const keywords = keywordList
    ? String(keywordList)
        .split(/,\s*|\s+and\s+/)
        .map((k) => k.trim().toLowerCase())
        .filter(Boolean)
    : [];
  if (keywords.length) {
    ctx.addEffect(
      fx.grantKeywords(keywords, {
        duration: Duration.END_OF_TURN,
        affects,
        text: `gains ${keywords.join(', ')} until end of turn`,
      })
    );
  }
}

/** Remembers the objects a sentence acted on, for "it"/"that creature". */
export function remember(ctx, objs) {
  ctx.it = (Array.isArray(objs) ? objs : [objs]).filter(Boolean);
  return ctx.it;
}

function splitKeywordList(text) {
  return String(text)
    .split(/,\s*|\s+and\s+/)
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean);
}

function signedAmount(token, ctx) {
  const t = String(token).toLowerCase();
  const sign = t.startsWith('-') ? -1 : 1;
  const body = t.replace(/^[+-]/, '');
  if (body === 'x') return sign * (ctx.x ?? 0);
  return sign * (parseInt(body, 10) || 0);
}

function counterName(word) {
  const w = String(word).trim().toLowerCase();
  if (/^[+-]\d\/[+-]\d$/.test(w)) return w;
  return w.replace(/\s+counters?$/, '');
}

function parseColorWords(text) {
  const map = { white: 'W', blue: 'U', black: 'B', red: 'R', green: 'G' };
  const out = [];
  for (const w of String(text ?? '').toLowerCase().split(/[\s,]+/)) {
    if (map[w]) out.push(map[w]);
  }
  return out;
}

export const TREASURE_SPEC = {
  name: 'Treasure',
  types: ['Artifact'],
  subtypes: ['Treasure'],
  colors: [],
  power: null,
  toughness: null,
  text: '{T}, Sacrifice this artifact: Add one mana of any color.',
  script: {
    activated: [
      {
        cost: '{T}',
        isManaAbility: true,
        produces: COLORS,
        additional: [{ type: 'sacrifice', self: true }],
        text: '{T}, Sacrifice: Add one mana of any color.',
      },
    ],
  },
};

/** CR 701.18 -- scry. */
export function* scry(ctx, n) {
  const player = ctx.you;
  const cards = player.library.slice(0, n);
  if (cards.length === 0) return;
  const toBottom = yield* ctx.chooseCards({
    from: cards,
    min: 0,
    max: cards.length,
    prompt: `Scry ${n}: choose any number to put on the bottom`,
    reason: 'scry',
  });
  const bottomIds = new Set(toBottom.map((c) => c.id));
  const top = cards.filter((c) => !bottomIds.has(c.id));
  for (const card of toBottom) yield* ctx.move(card, Zone.LIBRARY, { position: 'bottom' });
  if (top.length > 1) {
    const ordered = yield* ctx.orderCards({ cards: top, prompt: 'Order the cards on top of your library' });
    for (const card of [...ordered].reverse()) yield* ctx.move(card, Zone.LIBRARY, { position: 'top' });
  }
  ctx.log(`${player.name} scries ${n}.`);
  yield* ctx.game.emit({ type: Ev.SCRYED, player: player.id, count: n });
}

/** CR 701.42 -- surveil. */
export function* surveil(ctx, n) {
  const player = ctx.you;
  const cards = player.library.slice(0, n);
  if (cards.length === 0) return;
  const toGraveyard = yield* ctx.chooseCards({
    from: cards,
    min: 0,
    max: cards.length,
    prompt: `Surveil ${n}: choose any number to put into your graveyard`,
    reason: 'surveil',
  });
  for (const card of toGraveyard) yield* ctx.move(card, Zone.GRAVEYARD);
  ctx.log(`${player.name} surveils ${n}.`);
  yield* ctx.game.emit({ type: Ev.SURVEILLED, player: player.id, count: n });
}

export function* discard(ctx, player, n) {
  const count = Math.min(n, player.hand.length);
  if (count <= 0) return;
  const chosen = yield* ctx.chooseCards({
    from: player.hand,
    min: count,
    max: count,
    player: player.id,
    prompt: `Discard ${count} card${count === 1 ? '' : 's'}`,
    reason: 'discard',
  });
  for (const card of chosen) {
    yield* ctx.move(card, Zone.GRAVEYARD, { cause: 'discard' });
    yield* ctx.game.emit({ type: Ev.DISCARDS, player: player.id, object: card });
  }
}

export function* searchLibrary(ctx, { count, filter, destination, tapped = false, prompt, shuffle = true, player = null }) {
  const p = player ?? ctx.you;
  const options = p.library.filter((o) => {
    try {
      return filter(o);
    } catch {
      return false;
    }
  });
  yield* ctx.game.emit({ type: Ev.SEARCHES, player: p.id, zone: Zone.LIBRARY });
  if (options.length > 0) {
    const chosen = yield* ctx.chooseCards({
      from: options,
      min: 0,
      max: Math.min(count, options.length),
      player: p.id,
      prompt: prompt ?? 'Search your library',
      reason: 'search',
    });
    for (const card of chosen) {
      yield* ctx.move(card, destination, { tapped, cause: 'search' });
    }
    ctx.log(`${p.name} searches their library and finds ${chosen.length} card(s).`);
  } else {
    ctx.log(`${p.name} searches their library and finds nothing.`);
  }
  if (shuffle) ctx.shuffle(p);
}

/** Asks the controller to divide `total` among `targets`. */
function* divide(ctx, total, targets) {
  if (targets.length === 1) return [[targets[0], total]];
  const answer = yield* ctx.chooseOption({
    prompt: `Divide ${total} damage`,
    options: [{ id: 'even', label: 'Divide as evenly as possible' }, { id: 'first', label: 'All to the first target' }],
  });
  if (answer === 'first') return targets.map((t, i) => [t, i === 0 ? total : 0]);
  const base = Math.floor(total / targets.length);
  let extra = total - base * targets.length;
  return targets.map((t) => {
    const n = base + (extra-- > 0 ? 1 : 0);
    return [t, n];
  });
}

// ------------------------------------------------------------ the parser ---

/**
 * Parses one ability's effect text into an executable effect.
 *
 * @param {string} text normalized ability text (self = `~`)
 * @param {object} opts
 * @returns {{targets: object[], effect: Function, unmatched: string[], coverage: number}}
 */
export function parseEffectText(text, opts = {}) {
  const sentences = splitSentences(text);
  const targets = [];
  const parts = [];
  const unmatched = [];

  for (const sentence of sentences) {
    const clean = sentence.trim();
    if (!clean) continue;
    const parsed = matchSentence(clean, opts);
    if (!parsed) {
      unmatched.push(clean);
      parts.push({ manual: clean });
      continue;
    }
    const offset = targets.length;
    targets.push(...(parsed.targets ?? []));
    parts.push({ run: parsed.run, offset, count: parsed.targets?.length ?? 0, text: clean });
  }

  const effect = function* (ctx) {
    for (const part of parts) {
      if (part.manual) {
        yield* ctx.manualResolve(part.manual);
        continue;
      }
      // `picks(i)` gives the live targets chosen for this part's i-th spec.
      const picks = (i) => {
        const specIndex = part.offset + i;
        return ctx.stackObject.targets
          .filter((t) => t.specIndex === specIndex)
          .map((t) => (t.type === 'player' ? ctx.game.player(t.id) : t.type === 'spell' ? ctx.game.stack.find((s) => s.id === t.id) : ctx.game.object(t.id)))
          .filter(Boolean);
      };
      const gen = part.run(ctx, picks);
      if (gen && typeof gen.next === 'function') yield* gen;
      // Whatever this sentence targeted becomes the referent for a following
      // "it" / "that creature".
      if (part.count > 0) {
        const acted = [];
        for (let i = 0; i < part.count; i++) acted.push(...picks(i));
        if (acted.length) remember(ctx, acted);
      }
    }
  };

  const matchedCount = parts.filter((p) => !p.manual).length;
  return {
    targets,
    effect,
    unmatched,
    coverage: parts.length === 0 ? 1 : matchedCount / parts.length,
  };
}

function matchSentence(sentence, opts) {
  for (const rule of RULES) {
    const m = rule.re.exec(sentence);
    if (!m) continue;
    try {
      return rule.build(m, opts);
    } catch {
      return null;
    }
  }
  return null;
}

/** Exposed for tests and for the coverage report. */
export const EFFECT_RULES = RULES;
