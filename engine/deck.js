/**
 * Decklist parsing.
 *
 * Handles the export formats people actually paste in:
 *
 *   Moxfield       1 Sol Ring (LTC) 284 *CMDR*        (also *F* for foil)
 *   Archidekt      1x Sol Ring (ltc) 284 [Ramp]
 *   MTGO / Arena   1 Sol Ring (LTC) 284
 *   Plain          1 Sol Ring   /   Sol Ring   /   1x Sol Ring
 *
 * Section headers ("Commander", "Deck", "Sideboard", "Maybeboard", with or
 * without leading // or trailing :) route cards to the right pile. Anything the
 * card pool doesn't recognize comes back in `errors` rather than silently
 * vanishing, because a 99-card deck that quietly became 97 is worse than a
 * loud failure.
 */

import { normalizeName } from './cardpool.js';

const SECTION_ALIASES = {
  commander: 'commanders',
  commanders: 'commanders',
  companion: 'companion',
  deck: 'main',
  mainboard: 'main',
  main: 'main',
  creatures: 'main',
  lands: 'main',
  spells: 'main',
  sideboard: 'sideboard',
  side: 'sideboard',
  maybeboard: 'maybeboard',
  maybe: 'maybeboard',
  considering: 'maybeboard',
  tokens: 'ignore',
};

/**
 * A line is a section header if, stripped of decoration, it names a known
 * section and carries no quantity. Moxfield writes bare "Commander"; Archidekt
 * writes "Commander (1)".
 */
function parseSectionHeader(line) {
  const bare = line
    .replace(/^[/#]+\s*/, '')
    .replace(/[:]+$/, '')
    .replace(/\s*\(\d+\)\s*$/, '')
    .trim()
    .toLowerCase();
  return SECTION_ALIASES[bare] ?? null;
}

const CARD_LINE =
  /^(?:(?<qty>\d+)\s*[xX]?\s+)?(?<name>.+?)(?:\s+\((?<set>[A-Za-z0-9]{2,6})\)(?:\s+(?<cn>[A-Za-z0-9-★]+))?)?(?<tags>(?:\s*(?:\*[^*]+\*|\[[^\]]*\]|\{[^}]*\}|\#[^\s#]+))*)\s*$/;

/**
 * @param {string} text raw decklist
 * @param {import('./cardpool.js').CardPool} pool
 * @returns {{commanders: Array, main: Array, sideboard: Array, errors: Array, warnings: Array, counts: object}}
 */
export function parseDecklist(text, pool) {
  const result = {
    name: null,
    commanders: [],
    main: [],
    sideboard: [],
    errors: [],
    warnings: [],
  };

  let section = 'main';
  let sawExplicitCommanderSection = false;
  const lines = String(text ?? '').split(/\r?\n/);

  lines.forEach((raw, i) => {
    const lineNo = i + 1;
    let line = raw.trim();
    if (!line) return;

    // A leading comment may still name a section ("// Commander").
    const asSection = parseSectionHeader(line);
    if (asSection) {
      section = asSection;
      if (asSection === 'commanders') sawExplicitCommanderSection = true;
      return;
    }
    if (/^(?:\/\/|#)/.test(line)) {
      const label = line.replace(/^(?:\/\/|#)\s*/, '').trim();
      if (!result.name && label) result.name = label;
      return;
    }
    if (section === 'ignore' || section === 'maybeboard') return;

    const m = CARD_LINE.exec(line);
    if (!m?.groups?.name) {
      result.errors.push({ line: lineNo, text: line, reason: 'unparseable line' });
      return;
    }

    const qty = m.groups.qty ? parseInt(m.groups.qty, 10) : 1;
    const tags = m.groups.tags ?? '';
    // Moxfield marks the commander inline; this wins over section placement.
    const isCommanderTag = /\*CMDR\*/i.test(tags) || /\bcommander\b/i.test(tags);

    const printedName = m.groups.name.trim().replace(/\s+/g, ' ');
    const card = pool.get(printedName);
    if (!card) {
      result.errors.push({ line: lineNo, text: line, name: printedName, reason: 'unknown card' });
      return;
    }

    const entry = {
      name: card.name,
      oracle_id: card.oracle_id,
      qty,
      // Preserve the requested printing so we can show the art they chose.
      set: m.groups.set ? m.groups.set.toLowerCase() : null,
      collector_number: m.groups.cn ?? null,
    };

    if (isCommanderTag || section === 'commanders') result.commanders.push(entry);
    else if (section === 'sideboard') result.sideboard.push(entry);
    else result.main.push(entry);
  });

  // Moxfield's plain-text export sometimes omits the Commander section and
  // relies on the *CMDR* tag; if neither is present we can often still infer it.
  if (result.commanders.length === 0 && !sawExplicitCommanderSection) {
    const inferred = inferCommander(result, pool);
    if (inferred) {
      result.commanders.push(inferred);
      result.main = result.main.filter((e) => e !== inferred);
      result.warnings.push(
        `No commander was tagged; guessed "${inferred.name}". Change it in the lobby if that's wrong.`
      );
    }
  }

  result.counts = {
    commanders: total(result.commanders),
    main: total(result.main),
    sideboard: total(result.sideboard),
  };
  result.counts.deck = result.counts.commanders + result.counts.main;
  return result;
}

function total(entries) {
  return entries.reduce((n, e) => n + e.qty, 0);
}

/** Can this card legally head a Commander deck? */
export function canBeCommander(card) {
  if (!card) return false;
  const type = card.type_line ?? '';
  if (/\bLegendary\b/.test(type) && /\bCreature\b/.test(type)) return true;
  // "<Name> can be your commander." covers planeswalker commanders, Grist, etc.
  if (/can be your commander/i.test(card.oracle_text ?? '')) return true;
  if (card.faces?.some((f) => /can be your commander/i.test(f.oracle_text ?? ''))) return true;
  if (/\bBackground\b/.test(type)) return true;
  return false;
}

/**
 * Heuristic for untagged lists: the deck's first legal commander candidate,
 * preferring a singleton legendary creature in a 100-card list.
 */
function inferCommander(result, pool) {
  const candidates = result.main.filter((e) => e.qty === 1 && canBeCommander(pool.get(e.name)));
  if (candidates.length === 0) return null;
  // Moxfield and Archidekt both emit the commander first.
  return candidates[0];
}

/**
 * Expands a parsed list into the flat 99/100 card array the engine shuffles,
 * and reports Commander-format problems without refusing to play -- house rules
 * and in-progress brews are normal at a practice table.
 */
export function buildDeck(parsed, pool, { format = 'commander' } = {}) {
  const library = [];
  for (const e of parsed.main) {
    for (let i = 0; i < e.qty; i++) library.push(e.name);
  }
  const commanders = parsed.commanders.flatMap((e) => Array(e.qty).fill(e.name));

  const issues = [];
  if (format === 'commander') {
    if (commanders.length === 0) issues.push('No commander selected.');
    if (commanders.length > 2) issues.push(`${commanders.length} commanders (max 2, via Partner).`);
    const size = library.length + commanders.length;
    if (size !== 100) issues.push(`Deck is ${size} cards; Commander wants exactly 100.`);

    // Singleton rule, ignoring basic lands and cards that opt out.
    const seen = new Map();
    for (const name of library) {
      const card = pool.get(name);
      const type = card?.type_line ?? '';
      if (/\bBasic\b/.test(type) && /\bLand\b/.test(type)) continue;
      if (/A deck can have any number of cards named/i.test(card?.oracle_text ?? '')) continue;
      seen.set(name, (seen.get(name) ?? 0) + 1);
    }
    for (const [name, n] of seen) if (n > 1) issues.push(`${n}x ${name} breaks singleton.`);

    // Color identity: every card must fit inside the commanders' identity.
    const identity = new Set();
    for (const name of commanders) {
      for (const c of pool.get(name)?.color_identity ?? []) identity.add(c);
    }
    if (commanders.length > 0) {
      const offenders = new Set();
      for (const name of library) {
        const ci = pool.get(name)?.color_identity ?? [];
        if (ci.some((c) => !identity.has(c))) offenders.add(name);
      }
      for (const name of offenders) issues.push(`${name} is outside your commander's color identity.`);
    }

    for (const name of [...library, ...commanders]) {
      if (pool.get(name)?.commander_legal === 0) issues.push(`${name} is banned or not legal in Commander.`);
    }
  }

  return {
    name: parsed.name,
    commanders,
    library,
    sideboard: parsed.sideboard.flatMap((e) => Array(e.qty).fill(e.name)),
    issues,
    colorIdentity: [...new Set(commanders.flatMap((n) => pool.get(n)?.color_identity ?? []))],
  };
}

/** Pulls a Moxfield deck id out of any of its URL shapes. */
export function moxfieldDeckId(url) {
  const m = /moxfield\.com\/decks\/([A-Za-z0-9_-]+)/.exec(String(url ?? ''));
  return m ? m[1] : null;
}

export { normalizeName };
