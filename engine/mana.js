/**
 * Mana costs, mana pools, and payment solving (CR 106, 107.4, 202, 601.2g-h).
 *
 * A cost is parsed into an ordered list of symbols; each symbol knows what can
 * pay it. Payment is a small backtracking search so the UI can offer Arena-style
 * auto-tapping instead of making players hand-assign every pip.
 */

import { COLORS } from './types.js';

/** @typedef {{kind:string, generic?:number, colors?:string[], phyrexian?:boolean, snow?:boolean}} ManaSymbol */

const SYMBOL_CACHE = new Map();

/**
 * Parses "{3}{W/U}{B/P}{X}" into symbols.
 * @param {string} cost
 * @returns {ManaSymbol[]}
 */
export function parseManaCost(cost) {
  if (!cost) return [];
  const cached = SYMBOL_CACHE.get(cost);
  if (cached) return cached;

  const symbols = [];
  for (const raw of cost.matchAll(/\{([^}]+)\}/g)) {
    const body = raw[1].toUpperCase();
    symbols.push(parseSymbol(body));
  }
  SYMBOL_CACHE.set(cost, symbols);
  return symbols;
}

function parseSymbol(body) {
  // Numeric generic: {3}
  if (/^\d+$/.test(body)) return { kind: 'generic', generic: parseInt(body, 10) };
  if (body === 'X') return { kind: 'x' };
  if (body === 'Y' || body === 'Z') return { kind: 'x', label: body };
  if (body === 'C') return { kind: 'colorless' };
  if (body === 'S') return { kind: 'snow' };
  if (body === 'E') return { kind: 'energy' };
  if (body === 'HALF' || body === 'H') return { kind: 'generic', generic: 1 };

  const parts = body.split('/');
  // Phyrexian: {W/P}, {2/P}, or plain {P}
  const phyrexian = parts.includes('P');
  const rest = parts.filter((p) => p !== 'P');

  if (phyrexian && rest.length === 0) return { kind: 'hybrid', colors: [...COLORS], phyrexian: true };

  const colors = rest.filter((p) => COLORS.includes(p));
  const generics = rest.filter((p) => /^\d+$/.test(p)).map(Number);

  if (colors.length === 1 && generics.length === 0 && !phyrexian) {
    return { kind: 'colored', colors };
  }
  if (colors.length >= 1 || generics.length >= 1) {
    return {
      kind: 'hybrid',
      colors,
      generic: generics.length ? Math.min(...generics) : undefined,
      phyrexian,
    };
  }
  // Unknown symbol (e.g. a future mechanic) -- treat as 1 generic so the card
  // is still castable rather than silently free.
  return { kind: 'generic', generic: 1, unknown: body };
}

/** Converted mana cost / mana value (CR 202.3). X counts as 0 on the stack-less card. */
export function manaValue(cost) {
  let total = 0;
  for (const s of parseManaCost(cost)) {
    if (s.kind === 'generic') total += s.generic;
    else if (s.kind === 'colored' || s.kind === 'colorless' || s.kind === 'snow') total += 1;
    else if (s.kind === 'hybrid') total += s.generic ?? 1;
  }
  return total;
}

/** Colors in a mana cost (CR 202.2) -- hybrid counts as all its colors. */
export function costColors(cost) {
  const out = new Set();
  for (const s of parseManaCost(cost)) {
    for (const c of s.colors ?? []) out.add(c);
  }
  return [...out];
}

/** The generic portion of a cost, with X resolved. */
export function genericAmount(cost, x = 0) {
  let n = 0;
  for (const s of parseManaCost(cost)) {
    if (s.kind === 'generic') n += s.generic;
    if (s.kind === 'x') n += x;
  }
  return n;
}

/**
 * A mana pool is a list of individual mana, so restrictions ("spend only to
 * cast creature spells") and snow-ness survive until it's spent (CR 106.6).
 */
export class ManaPool {
  constructor() {
    /** @type {Array<{color:string, snow?:boolean, restriction?:function, note?:string, sourceId?:string}>} */
    this.mana = [];
  }

  add(color, opts = {}) {
    const n = opts.amount ?? 1;
    for (let i = 0; i < n; i++) {
      this.mana.push({ color, snow: opts.snow, restriction: opts.restriction, note: opts.note, sourceId: opts.sourceId });
    }
    return this;
  }

  /** Adds from a shorthand like "WUBRGC" or {W:1,G:2}. */
  addMany(spec, opts = {}) {
    if (typeof spec === 'string') for (const c of spec) this.add(c, opts);
    else for (const [c, n] of Object.entries(spec)) this.add(c, { ...opts, amount: n });
    return this;
  }

  get size() {
    return this.mana.length;
  }

  counts() {
    const out = { W: 0, U: 0, B: 0, R: 0, G: 0, C: 0 };
    for (const m of this.mana) out[m.color] = (out[m.color] ?? 0) + 1;
    return out;
  }

  /** CR 500.4 -- pools empty as each step and phase ends. */
  empty() {
    const lost = this.mana.length;
    this.mana = [];
    return lost;
  }

  clone() {
    const p = new ManaPool();
    p.mana = this.mana.map((m) => ({ ...m }));
    return p;
  }

  toJSON() {
    return this.mana.map((m) => ({ color: m.color, note: m.note, restricted: Boolean(m.restriction) }));
  }
}

/** Can one unit of mana pay this symbol? */
export function manaFitsSymbol(mana, symbol, ctx = {}) {
  if (mana.restriction && !mana.restriction(ctx)) return false;
  switch (symbol.kind) {
    case 'generic':
    case 'x':
      return true;
    case 'colored':
      return symbol.colors.includes(mana.color);
    case 'colorless':
      return mana.color === 'C';
    case 'snow':
      return Boolean(mana.snow);
    case 'hybrid':
      // The generic half of {2/W} is paid with any 2 mana, handled by the solver
      // as a separate branch; here we only answer the colored half.
      return symbol.colors.includes(mana.color);
    default:
      return false;
  }
}

/**
 * Flattens a cost into the atomic requirements a payment must satisfy, after
 * the controller has picked X and hybrid/phyrexian branches.
 *
 * @param {string} cost
 * @param {{x?:number, hybridChoices?:Record<number,string>, lifeForPhyrexian?:Set<number>}} opts
 * @returns {{pips: ManaSymbol[], generic: number, life: number}}
 */
export function resolveCost(cost, opts = {}) {
  const { x = 0, hybridChoices = {}, lifeForPhyrexian = new Set() } = opts;
  const pips = [];
  let generic = 0;
  let life = 0;

  parseManaCost(cost).forEach((s, i) => {
    switch (s.kind) {
      case 'generic':
        generic += s.generic;
        break;
      case 'x':
        generic += x;
        break;
      case 'colored':
      case 'colorless':
      case 'snow':
        pips.push(s);
        break;
      case 'hybrid': {
        if (s.phyrexian && lifeForPhyrexian.has(i)) {
          life += 2;
          break;
        }
        const choice = hybridChoices[i];
        if (choice === 'generic' && s.generic !== undefined) generic += s.generic;
        else if (choice && COLORS.includes(choice)) pips.push({ kind: 'colored', colors: [choice] });
        else if (s.colors.length === 1) pips.push({ kind: 'colored', colors: s.colors });
        else pips.push({ kind: 'hybrid-open', colors: s.colors, generic: s.generic, index: i });
        break;
      }
      case 'energy':
        // Paid from energy counters, not mana.
        break;
      default:
        generic += 1;
    }
  });

  return { pips, generic, life };
}

/**
 * Finds an assignment of pool mana to a cost, or null if the pool can't pay.
 * Colored pips are matched first (most constrained), then generic.
 *
 * @returns {{spend: number[], leftover: object[]}|null} indices into pool.mana
 */
export function solvePayment(pool, cost, opts = {}) {
  const { pips, generic } = resolveCost(cost, opts);
  const available = pool.mana.map((m, i) => ({ m, i }));
  const used = new Set();
  const ctx = opts.ctx ?? {};

  // Open hybrids ({W/U} with no choice made) are flexible; sort them last.
  const ordered = [...pips].sort((a, b) => fitCount(a, available, ctx) - fitCount(b, available, ctx));

  const assign = (k) => {
    if (k >= ordered.length) return true;
    const symbol = ordered[k];
    for (const { m, i } of available) {
      if (used.has(i)) continue;
      const fits =
        symbol.kind === 'hybrid-open'
          ? symbol.colors.includes(m.color) && (!m.restriction || m.restriction(ctx))
          : manaFitsSymbol(m, symbol, ctx);
      if (!fits) continue;
      used.add(i);
      if (assign(k + 1)) return true;
      used.delete(i);
    }
    return false;
  };

  if (!assign(0)) return null;

  // Pay generic with whatever's left, spending the least flexible mana first so
  // colored mana stays available for later spells in the same priority window.
  const leftoverIdx = available.filter(({ i }) => !used.has(i)).map(({ i }) => i);
  if (leftoverIdx.length < generic) return null;
  leftoverIdx.sort((a, b) => flexibility(pool.mana[a]) - flexibility(pool.mana[b]));
  for (let n = 0; n < generic; n++) used.add(leftoverIdx[n]);

  return {
    spend: [...used],
    leftover: pool.mana.filter((_, i) => !used.has(i)),
  };
}

function fitCount(symbol, available, ctx) {
  let n = 0;
  for (const { m } of available) {
    const fits =
      symbol.kind === 'hybrid-open'
        ? symbol.colors.includes(m.color)
        : manaFitsSymbol(m, symbol, ctx);
    if (fits) n++;
  }
  return n;
}

/** Colorless mana is least flexible for colored costs, so spend it on generic first. */
function flexibility(m) {
  return m.color === 'C' ? 0 : 1;
}

/** Removes the chosen mana from the pool. */
export function spend(pool, indices) {
  const set = new Set(indices);
  const spent = pool.mana.filter((_, i) => set.has(i));
  pool.mana = pool.mana.filter((_, i) => !set.has(i));
  return spent;
}

/** True if `cost` has an {X} in it. */
export function hasX(cost) {
  return parseManaCost(cost).some((s) => s.kind === 'x');
}

/** Symbol indices that need a hybrid/phyrexian decision. */
export function openChoices(cost) {
  const out = [];
  parseManaCost(cost).forEach((s, i) => {
    if (s.kind === 'hybrid' && (s.colors.length > 1 || s.generic !== undefined || s.phyrexian)) {
      out.push({ index: i, symbol: s });
    }
  });
  return out;
}

/** Renders a cost for logs. */
export function formatCost(cost) {
  return cost || '{0}';
}
