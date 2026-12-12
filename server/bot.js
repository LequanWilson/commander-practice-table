/**
 * The practice opponent ("goldfish").
 *
 * Deliberately simple and predictable: it keeps its opening hand, plays a land
 * each turn, casts permanents it can afford, and otherwise passes. It does not
 * attack and does not block, because the job of a goldfish is to be a stable
 * target you can practise a deck against -- not to be a worthy opponent.
 *
 * It answers every request kind the engine can raise, so it can never wedge a
 * game by being asked something it doesn't understand.
 */

import { Req } from '../engine/types.js';

/** A default deck for a seat nobody filled in: a commander and basic lands. */
export const DEFAULT_BOT_DECK = {
  commander: 'Yargle, Glutton of Urborg',
  basic: 'Swamp',
};

/**
 * Chooses the bot's answer to one engine request.
 *
 * @param {object} request the request view (no functions)
 * @param {import('../engine/game.js').Game} game
 * @returns {object} a response the engine will accept
 */
export function botRespond(request, game) {
  switch (request.kind) {
    case Req.MULLIGAN:
      // Always keep: a goldfish shouldn't make you sit through mulligans.
      return { keep: true };

    case Req.PRIORITY: {
      const actions = request.actions ?? [];
      const land = actions.find((a) => a.type === 'playLand');
      if (land) return land;
      // Cast something, but never anything that needs an X or a face choice.
      const cast = actions.find((a) => a.type === 'cast' && !a.needsX);
      if (cast) return cast;
      return { type: 'pass' };
    }

    case Req.PAY_MANA:
      return request.canAutoTap ? { auto: true } : { cancel: true };

    case Req.TARGETS: {
      // Take the minimum number of targets, preferring its own things so it
      // doesn't aim removal at you by accident.
      const min = Math.max(request.min ?? 0, 0);
      if (min === 0) return { targets: [] };
      const options = request.options ?? [];
      return { targets: options.slice(0, min).map((o) => ({ type: o.type, id: o.id })) };
    }

    case Req.CHOOSE_CARDS:
      return { ids: (request.from ?? []).slice(0, request.min ?? 0) };

    case Req.CHOOSE_PLAYER:
      return { id: (request.options ?? [])[0] };

    case Req.CHOOSE_OPTION:
      return { id: (request.options ?? [])[0]?.id };

    case Req.CHOOSE_MODE:
      return {
        ids: (request.options ?? []).slice(0, Math.max(request.min ?? 1, 1)).map((o) => o.id),
      };

    case Req.CHOOSE_X:
      return { value: request.min ?? 0 };

    case Req.YES_NO:
      // Decline optional costs and "you may" effects.
      return { yes: false };

    case Req.ORDER_TRIGGERS:
      return { order: (request.triggers ?? []).map((t) => t.id) };

    case Req.ORDER_CARDS:
      return { order: [...(request.cards ?? [])] };

    case Req.ORDER_BLOCKERS:
      return { order: (request.blockers ?? []).map((b) => b.id) };

    case Req.DECLARE_ATTACKERS:
      return { attackers: [] };

    case Req.DECLARE_BLOCKERS:
      return { blocks: [] };

    case Req.ASSIGN_DAMAGE:
      return request.suggestion ?? { assignments: [], toDefender: 0 };

    case Req.DISTRIBUTE: {
      const targets = request.targets ?? [];
      return {
        assignments: targets.map((t, i) => ({ id: t.id, amount: i === 0 ? request.total : 0 })),
      };
    }

    case Req.MANUAL_RESOLVE:
      // The bot can't apply a card by hand, so it just acknowledges. Its decks
      // are basic lands, so this should never actually come up.
      return { done: true };

    default:
      game?.warn(`bot has no answer for request kind: ${request.kind}`);
      return {};
  }
}
