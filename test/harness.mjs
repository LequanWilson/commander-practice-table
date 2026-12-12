/**
 * Headless auto-player for testing the engine.
 *
 * Answers every request with a simple, legal default so a whole game can run
 * without a human. Tests override individual responders to script a scenario.
 */

import { Game } from '../engine/game.js';
import { Req } from '../engine/types.js';
import { getCardPool } from '../engine/cardpool.js';
import { buildDeck, parseDecklist } from '../engine/deck.js';

export async function pool() {
  return getCardPool();
}

/** Builds a deck object straight from a card-name list. */
export function deckOf(commanders, cards) {
  return {
    commanders: Array.isArray(commanders) ? commanders : [commanders].filter(Boolean),
    library: cards,
    sideboard: [],
    issues: [],
  };
}

/** A library of `n` copies of each name, padded with basics. */
export function simpleDeck({ commander = null, cards = [], basic = 'Forest', size = 40 }) {
  const library = [...cards];
  while (library.length < size) library.push(basic);
  return deckOf(commander, library);
}

export const DEFAULT_RESPONDERS = {
  [Req.PRIORITY]: (req) => ({ type: 'pass' }),
  [Req.MULLIGAN]: () => ({ keep: true }),
  [Req.TARGETS]: (req) => ({ targets: req.options.slice(0, Math.max(req.min, 1)).map((o) => ({ type: o.type, id: o.id })) }),
  [Req.PAY_MANA]: (req) => (req.canAutoTap ? { auto: true } : { cancel: true }),
  [Req.CHOOSE_CARDS]: (req) => ({ ids: req.from.slice(0, req.min) }),
  [Req.CHOOSE_PLAYER]: (req) => ({ id: req.options[0] }),
  [Req.CHOOSE_OPTION]: (req) => ({ id: req.options[0].id }),
  [Req.CHOOSE_MODE]: (req) => ({ ids: req.options.slice(0, Math.max(req.min, 1)).map((o) => o.id) }),
  [Req.CHOOSE_X]: (req) => ({ value: req.min }),
  [Req.YES_NO]: () => ({ yes: false }),
  [Req.ORDER_TRIGGERS]: (req) => ({ order: req.triggers.map((t) => t.id) }),
  [Req.ORDER_CARDS]: (req) => ({ order: req.cards }),
  [Req.ORDER_BLOCKERS]: (req) => ({ order: req.blockers.map((b) => b.id) }),
  [Req.DECLARE_ATTACKERS]: () => ({ attackers: [] }),
  [Req.DECLARE_BLOCKERS]: () => ({ blocks: [] }),
  [Req.ASSIGN_DAMAGE]: (req) => req.suggestion,
  [Req.DISTRIBUTE]: (req) => ({
    assignments: req.targets.map((t, i) => ({ id: t.id, amount: i === 0 ? req.total : 0 })),
  }),
  [Req.MANUAL_RESOLVE]: () => ({ done: true }),
};

/**
 * Runs a game to completion (or until `maxSteps` decisions), answering requests
 * from `responders` with DEFAULT_RESPONDERS as the fallback.
 */
export function runAuto(game, { responders = {}, maxSteps = 5000, onRequest = null, trace = false } = {}) {
  const all = { ...DEFAULT_RESPONDERS, ...responders };
  let steps = 0;

  game.start();
  while (game.request && steps++ < maxSteps) {
    const req = game.request;
    if (onRequest) onRequest(req, game);
    const responder = all[req.kind];
    if (!responder) throw new Error(`no responder for request kind: ${req.kind}`);
    const response = responder(req, game);
    if (trace) {
      console.log(`[${steps}] ${req.kind} -> ${req.player}`, JSON.stringify(response)?.slice(0, 120));
    }
    const result = game.submit(req.player, response);
    if (!result.ok) {
      throw new Error(`submit rejected (${req.kind}): ${result.error}\nrequest: ${JSON.stringify(game.requestView(req))?.slice(0, 400)}`);
    }
  }
  if (steps >= maxSteps) throw new Error(`game did not finish within ${maxSteps} decisions`);
  return game;
}

/** Builds a 2-4 player game from simple deck specs. */
export async function makeGame(specs, opts = {}) {
  const cardPool = await getCardPool();
  const players = specs.map((s, i) => ({
    id: s.id ?? `p${i + 1}`,
    name: s.name ?? `Player ${i + 1}`,
    deck: s.deck,
  }));
  return new Game({ players, pool: cardPool, seed: opts.seed ?? 42, ...opts });
}

export { Req, Game, parseDecklist, buildDeck };
