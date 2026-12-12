/** A player and the zones they own (CR 102, 400). */

import { ManaPool } from './mana.js';

export class Player {
  constructor({ id, name, seat, startingLife = 40 }) {
    this.id = id;
    this.name = name;
    this.seat = seat;

    this.startingLife = startingLife;
    this.life = startingLife;
    this.poison = 0;
    /** Non-mana resource counters: energy, experience, rad, etc. (CR 122.1b) */
    this.counters = {};

    this.manaPool = new ManaPool();

    /** Owned, ordered zones. Library index 0 is the top. */
    /** @type {import('./object.js').GameObject[]} */
    this.library = [];
    /** @type {import('./object.js').GameObject[]} */
    this.hand = [];
    /** @type {import('./object.js').GameObject[]} */
    this.graveyard = [];
    /** @type {import('./object.js').GameObject[]} */
    this.exile = [];
    /** @type {import('./object.js').GameObject[]} */
    this.command = [];

    /** Commander-specific state (CR 903). */
    /** @type {string[]} object ids of this player's commanders */
    this.commanderIds = [];
    /** @type {Record<string, number>} commander object id -> times cast from command zone */
    this.commanderCasts = {};
    /** @type {Record<string, number>} attacking commander object id -> damage taken */
    this.commanderDamage = {};

    this.landsPlayedThisTurn = 0;
    this.spellsCastThisTurn = 0;
    this.creaturesEnteredThisTurn = 0;
    this.lifeGainedThisTurn = 0;
    this.lifeLostThisTurn = 0;
    this.damageTakenThisTurn = 0;
    this.cardsDrawnThisTurn = 0;
    this.turnsTaken = 0;

    /** Set when a draw from an empty library happens (CR 104.3c). */
    this.triedToDrawFromEmpty = false;
    this.hasLost = false;
    this.hasWon = false;
    this.lossReason = null;
    this.conceded = false;

    /** Mulligan bookkeeping (CR 103.5). */
    this.mulligans = 0;
    this.keptHand = false;

    /** Extra turns owed to this player (CR 500.7). */
    this.extraTurns = 0;
    this.skipNextTurn = 0;

    this.resetDerived();
  }

  /** Values the layer system recomputes from scratch each pass. */
  resetDerived() {
    this.maxHandSize = 7;
    this.landsPerTurn = 1;
    this.drawsPerTurn = 1;
    this.cantLoseLife = false;
    this.cantGainLife = false;
    this.cantBeAttacked = false;
    this.cantBeTargeted = false;
    this.hexproof = false;
    this.canPlayLandsFromGraveyard = false;
    this.skipDrawStep = false;
    this.skipUntapStep = false;
    this.extraCombats = 0;
    this.costModifiers = [];
    this.replacementNotes = [];
  }

  zone(name) {
    switch (name) {
      case 'library':
        return this.library;
      case 'hand':
        return this.hand;
      case 'graveyard':
        return this.graveyard;
      case 'exile':
        return this.exile;
      case 'command':
        return this.command;
      default:
        return null;
    }
  }

  counter(name) {
    return this.counters[name] ?? 0;
  }
  addCounters(name, n = 1) {
    this.counters[name] = Math.max(0, (this.counters[name] ?? 0) + n);
    return this.counters[name];
  }

  get commanders() {
    return this.command.filter((o) => this.commanderIds.includes(o.id));
  }

  /** CR 903.8 -- additional {2} per previous cast from the command zone. */
  commanderTax(objId) {
    return (this.commanderCasts[objId] ?? 0) * 2;
  }

  /** Highest commander damage from any single commander (CR 903.10). */
  get worstCommanderDamage() {
    const vals = Object.values(this.commanderDamage);
    return vals.length ? Math.max(...vals) : 0;
  }

  resetTurnCounters() {
    this.landsPlayedThisTurn = 0;
    this.spellsCastThisTurn = 0;
    this.creaturesEnteredThisTurn = 0;
    this.lifeGainedThisTurn = 0;
    this.lifeLostThisTurn = 0;
    this.damageTakenThisTurn = 0;
    this.cardsDrawnThisTurn = 0;
  }

  view({ self = false } = {}) {
    return {
      id: this.id,
      name: this.name,
      seat: this.seat,
      life: this.life,
      poison: this.poison,
      counters: { ...this.counters },
      manaPool: this.manaPool.toJSON(),
      handSize: this.hand.length,
      librarySize: this.library.length,
      graveyardSize: this.graveyard.length,
      exileSize: this.exile.length,
      commanderIds: [...this.commanderIds],
      commanderDamage: { ...this.commanderDamage },
      commanderTax: Object.fromEntries(
        this.commanderIds.map((id) => [id, this.commanderTax(id)])
      ),
      landsPlayedThisTurn: this.landsPlayedThisTurn,
      landsPerTurn: this.landsPerTurn,
      maxHandSize: this.maxHandSize,
      hasLost: this.hasLost,
      hasWon: this.hasWon,
      lossReason: this.lossReason,
      mulligans: this.mulligans,
      self,
    };
  }
}
