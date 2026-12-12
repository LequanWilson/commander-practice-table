/**
 * Keyword abilities (CR 702).
 *
 * Scryfall's `keywords` field is unreliable for "does *this* object have
 * flying?" -- a card reading "Creatures you control gain flying" lists Flying
 * too. So we parse the object's own text: a keyword ability appears either
 * alone on its line or in a comma-separated run of keywords, optionally
 * followed by reminder text in parentheses.
 */

/** Keywords with no argument. */
export const SIMPLE_KEYWORDS = [
  'deathtouch',
  'defender',
  'double strike',
  'first strike',
  'flash',
  'flying',
  'haste',
  'hexproof',
  'indestructible',
  'intimidate',
  'lifelink',
  'menace',
  'reach',
  'shadow',
  'shroud',
  'skulk',
  'trample',
  'vigilance',
  'changeling',
  'devoid',
  'fear',
  'horsemanship',
  'infect',
  'wither',
  'persist',
  'undying',
  'exalted',
  'flanking',
  'battle cry',
  'myriad',
  'melee',
  'training',
  'mentor',
  'daybound',
  'nightbound',
  'decayed',
  'toxic',
  'for mirrodin!',
  'living weapon',
  'phasing',
  'convoke',
  'delve',
  'improvise',
  'cascade',
  'storm',
  'split second',
  'rebound',
  'retrace',
  'conspire',
  'epic',
  'haunt',
  'provoke',
  'soulbond',
  'unleash',
  'evolve',
  'extort',
  'dethrone',
  'prowess',
  'ingest',
  'myriad',
  'crew',
  'partner',
  'mutate',
  'companion',
  'demonstrate',
  'casualty',
  'blitz',
  'connive',
  'hideaway',
  'backup',
  'bargain',
  'disguise',
  'cloak',
  'plot',
  'saddle',
  'freerunning',
  'gift',
  'max speed',
  'start your engines!',
  'exhaust',
  'harmonize',
  'eerie',
  'survival',
  'job select',
  'tiered',
  'station',
  'warp',
];

/** Keywords that take a numeric or cost argument. */
export const PARAM_KEYWORDS = [
  'ward',
  'annihilator',
  'absorb',
  'afflict',
  'afterlife',
  'amplify',
  'bushido',
  'cumulative upkeep',
  'dredge',
  'echo',
  'fabricate',
  'fading',
  'graft',
  'modular',
  'poisonous',
  'rampage',
  'renown',
  'ripple',
  'soulshift',
  'sunburst',
  'suspend',
  'vanishing',
  'tribute',
  'crew',
  'reinforce',
  'scavenge',
  'transmute',
  'awaken',
  'bloodthirst',
  'devour',
  'evoke',
  'kicker',
  'multikicker',
  'madness',
  'miracle',
  'morph',
  'megamorph',
  'ninjutsu',
  'outlast',
  'overload',
  'prowl',
  'recover',
  'reconfigure',
  'replicate',
  'spectacle',
  'surge',
  'unearth',
  'embalm',
  'eternalize',
  'escape',
  'flashback',
  'foretell',
  'prototype',
  'equip',
  'fortify',
  'level up',
  'monstrosity',
  'adapt',
  'bestow',
  'buyback',
  'champion',
  'cycling',
  'entwine',
  'splice',
  'tiered',
  'impending',
  'spree',
  'offspring',
  'squad',
  'toxic',
  'mobilize',
  'behold',
];

/** "protection from X" and "landwalk" need special handling. */
const PROTECTION = /^protection from (.+)$/;
const LANDWALK = /^(\w+)walk$/;

const ALL = new Set([...SIMPLE_KEYWORDS, ...PARAM_KEYWORDS]);

/** Keywords that matter to combat and targeting; used for filtering. */
export const COMBAT_KEYWORDS = new Set([
  'flying',
  'reach',
  'trample',
  'first strike',
  'double strike',
  'deathtouch',
  'lifelink',
  'vigilance',
  'haste',
  'defender',
  'menace',
  'indestructible',
  'hexproof',
  'shroud',
  'protection',
  'infect',
  'wither',
  'intimidate',
  'fear',
  'shadow',
  'horsemanship',
  'skulk',
  'flanking',
  'banding',
]);

/** Removes "(reminder text)" so keyword runs parse cleanly. */
export function stripReminderText(line) {
  let out = '';
  let depth = 0;
  for (const ch of line) {
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (depth === 0) out += ch;
  }
  return out.replace(/\s+/g, ' ').trim();
}

/**
 * @param {string} line one ability line
 * @returns {Array<{keyword:string, arg?:string}>|null} null if the line isn't a keyword run
 */
export function parseKeywordLine(line) {
  const clean = stripReminderText(line);
  if (!clean) return null;
  // A keyword run never contains a period or a colon (that'd be a real ability).
  if (/[.:]/.test(clean.replace(/\{[^}]*\}/g, ''))) return null;

  const parts = clean.split(/,\s*/).map((p) => p.trim()).filter(Boolean);
  const found = [];
  for (const part of parts) {
    const kw = matchKeyword(part);
    if (!kw) return null; // one non-keyword means the whole line isn't a keyword run
    found.push(kw);
  }
  return found.length ? found : null;
}

function matchKeyword(text) {
  const lower = text.toLowerCase().trim().replace(/\s+/g, ' ');

  if (ALL.has(lower)) return { keyword: lower };

  const prot = PROTECTION.exec(lower);
  if (prot) return { keyword: 'protection', arg: prot[1] };

  const walk = LANDWALK.exec(lower);
  if (walk) return { keyword: 'landwalk', arg: walk[1] };

  // "ward {2}", "annihilator 2", "cycling {1}{G}", "equip {3}"
  const withArg = /^([a-z!' ]+?)\s+(\{.*\}|\d+|—.*)$/.exec(lower);
  if (withArg) {
    const base = withArg[1].trim();
    if (PARAM_KEYWORDS.includes(base)) return { keyword: base, arg: withArg[2] };
  }

  // "ward—Pay 3 life."
  const emDash = /^([a-z!' ]+?)\s*[—–]\s*(.+)$/.exec(lower);
  if (emDash) {
    const base = emDash[1].trim();
    if (PARAM_KEYWORDS.includes(base)) return { keyword: base, arg: emDash[2] };
  }

  return null;
}

/**
 * All keyword abilities an object has from its own printed text.
 * @param {string} oracleText
 * @returns {Array<{keyword:string, arg?:string}>}
 */
export function extractKeywords(oracleText) {
  const out = [];
  for (const line of String(oracleText ?? '').split('\n')) {
    const kws = parseKeywordLine(line);
    if (kws) out.push(...kws);
  }
  return out;
}

/** Just the keyword names, for `chars.keywords`. */
export function extractKeywordNames(oracleText) {
  return [...new Set(extractKeywords(oracleText).map((k) => k.keyword))];
}
