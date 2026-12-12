/**
 * The Game: all mutable state, the mutation primitives every card script goes
 * through, and the request/response plumbing that lets the engine run without
 * blocking.
 *
 * Control flow is generator-based. The whole game is one root generator that
 * delegates into phases, priority rounds, and spell resolution. When a decision
 * is needed it `yield`s a request; the server hands the answer to `submit()`,
 * which resumes the generator exactly where it left off. Nothing in the engine
 * ever waits on I/O, and the server stays a thin transport.
 */

import { GameObject, StackObject, resetIds } from './object.js';
import { Player } from './player.js';
import { recompute, expireEffects, addFloatingEffect } from './layers.js';
import { Zone, Phase, Step, Ev, Req, CardType, Duration, COLORS } from './types.js';
import { Rng } from './rng.js';
import { runGame } from './flow.js';
import { buildScript } from './cards/registry.js';
// Must come after registry.js: importing this registers the hand-written cards.
import './cards/index.js';

export class Game {
  /**
   * @param {object} opts
   * @param {Array<{id:string,name:string,deck:object}>} opts.players
   * @param {import('./cardpool.js').CardPool} opts.pool
   * @param {number} [opts.seed]
   */
  constructor({ players, pool, seed = 1, startingLife = 40, format = 'commander' }) {
    resetIds();
    this.pool = pool;
    this.format = format;
    this.rng = new Rng(seed);
    this.seed = seed;

    /** @type {Map<string, GameObject>} every card/token in the game */
    this.objects = new Map();
    /** @type {Player[]} in seat order */
    this.players = [];
    /** @type {string[]} turn order, decided at setup */
    this.turnOrder = [];

    this.activePlayerId = null;
    this.phase = Phase.BEGINNING;
    this.step = Step.UNTAP;
    this.turnNumber = 0;
    /** The player who currently has priority, or null. */
    this.priorityPlayerId = null;

    /** @type {StackObject[]} index 0 is the bottom of the stack */
    this.stack = [];

    /** @type {object[]} floating continuous effects */
    this.continuousEffects = [];
    /** @type {object[]} one-shot delayed triggers ("at end of turn, ...") */
    this.delayedTriggers = [];
    /** @type {object[]} triggers that fired and are waiting to go on the stack */
    this.pendingTriggers = [];
    /** @type {object[]} replacement effects not attached to a permanent */
    this.floatingReplacements = [];

    this.nextEffectId = 1;
    this.timestampCounter = 0;
    this.version = 0;

    /** Combat state for the current turn. */
    this.combat = null;

    /** @type {object[]} human-readable game log */
    this.log = [];
    /** @type {string[]} engine warnings (unimplemented corners, script errors) */
    this.warnings = [];

    /** The decision the engine is currently waiting on. */
    this.request = null;
    this.finished = false;
    this.winners = [];

    /** Incremented whenever anything changes, so views can be diffed cheaply. */
    this.revision = 0;

    /**
     * Per-player priority stops: playerId -> Set of step keys (see hasStopOn in
     * flow.js). Empty means "only ask me when I have something to do".
     * @type {Record<string, Set<string>>}
     */
    this.stops = {};

    /** @type {Array<(ev:object)=>void>} observers (the server pushes to clients) */
    this.listeners = [];

    for (const [i, p] of players.entries()) {
      const player = new Player({ id: p.id, name: p.name, seat: i, startingLife });
      this.players.push(player);
      this.#loadDeck(player, p.deck);
    }

    this.#runner = null;
  }

  // ---------------------------------------------------------------- setup ---

  #loadDeck(player, deck) {
    for (const name of deck.library) {
      const card = this.pool.get(name);
      if (!card) {
        this.warn(`unknown card in ${player.name}'s deck: ${name}`);
        continue;
      }
      this.#createObject(card, player, Zone.LIBRARY);
    }
    for (const name of deck.commanders) {
      const card = this.pool.get(name);
      if (!card) {
        this.warn(`unknown commander for ${player.name}: ${name}`);
        continue;
      }
      const obj = this.#createObject(card, player, Zone.COMMAND);
      obj.isCommander = true;
      player.commanderIds.push(obj.id);
      player.commanderCasts[obj.id] = 0;
    }
  }

  #createObject(card, player, zone) {
    const obj = new GameObject({ card, owner: player.id, zone });
    obj.script = buildScript(obj, this);
    obj.controllerOverride = null;
    this.objects.set(obj.id, obj);
    this.#zoneArray(zone, player).push(obj);
    return obj;
  }

  #zoneArray(zone, player) {
    if (zone === Zone.BATTLEFIELD) return this.battlefield;
    if (zone === Zone.STACK) return this.stack;
    return player.zone(zone);
  }

  /** @type {GameObject[]} shared battlefield (CR 403.1) */
  battlefield = [];

  // ------------------------------------------------------------ iteration ---

  *allObjects() {
    yield* this.battlefield;
    for (const p of this.players) {
      yield* p.library;
      yield* p.hand;
      yield* p.graveyard;
      yield* p.exile;
      yield* p.command;
    }
  }

  player(id) {
    return this.players.find((p) => p.id === id) ?? null;
  }

  object(id) {
    return this.objects.get(id) ?? null;
  }

  get activePlayer() {
    return this.player(this.activePlayerId);
  }

  /** Players still in the game (CR 800.4). */
  get livePlayers() {
    return this.players.filter((p) => !p.hasLost);
  }

  /** Turn order starting from the active player (APNAP, CR 101.4). */
  apnapOrder(startFrom = this.activePlayerId) {
    const order = this.turnOrder.filter((id) => !this.player(id).hasLost);
    const i = order.indexOf(startFrom);
    if (i < 0) return order;
    return [...order.slice(i), ...order.slice(0, i)];
  }

  nextPlayerId(afterId) {
    const order = this.turnOrder.filter((id) => !this.player(id).hasLost);
    if (order.length === 0) return null;
    const i = order.indexOf(afterId);
    return order[(i + 1) % order.length];
  }

  /** Permanents of a given controller, optionally filtered. */
  permanents(filter) {
    return this.battlefield.filter((o) => (filter ? filter(o) : true));
  }

  creatures(controllerId = null) {
    return this.battlefield.filter(
      (o) => o.isCreature && (controllerId === null || o.controller === controllerId)
    );
  }

  // -------------------------------------------------------------- plumbing ---

  nextTimestamp() {
    return ++this.timestampCounter;
  }

  /** Marks state dirty and recomputes derived characteristics. */
  touch() {
    this.revision++;
    recompute(this);
  }

  warn(message) {
    this.warnings.push(message);
    this.emitClient({ type: 'warning', message });
  }

  /**
   * Appends to the game log.
   * @param {string} text already-formatted, player-visible
   */
  logEvent(text, meta = {}) {
    const entry = { n: this.log.length + 1, turn: this.turnNumber, text, ...meta };
    this.log.push(entry);
    this.emitClient({ type: 'log', entry });
    return entry;
  }

  /** Pushes a UI notification (animation cue) to observers. */
  emitClient(payload) {
    for (const fn of this.listeners) {
      try {
        fn(payload);
      } catch {
        /* a broken observer must not break the game */
      }
    }
  }

  onUpdate(fn) {
    this.listeners.push(fn);
    return () => {
      this.listeners = this.listeners.filter((f) => f !== fn);
    };
  }

  // ------------------------------------------------- generator driving ---

  #runner = null;

  /** Starts the game and runs until the first decision is needed. */
  start() {
    this.touch();
    this.#runner = runGame(this);
    this.#pump(undefined);
    return this;
  }

  /**
   * Builds a request object. Yielding this from any generator suspends the
   * engine until `submit()` supplies an answer.
   */
  req(kind, playerId, payload = {}) {
    return { __request: true, kind, player: playerId, ...payload };
  }

  #pump(value) {
    let next = value;
    for (let guard = 0; guard < 1e6; guard++) {
      const res = this.#runner.next(next);
      if (res.done) {
        this.finished = true;
        this.request = null;
        this.emitClient({ type: 'game_over', winners: this.winners });
        return;
      }
      const yielded = res.value;
      if (yielded && yielded.__request) {
        this.request = yielded;
        this.priorityPlayerId = yielded.kind === Req.PRIORITY ? yielded.player : this.priorityPlayerId;
        this.emitClient({ type: 'request', request: this.requestView(yielded) });
        return;
      }
      // A generator yielded something that isn't a request: treat as a no-op
      // tick so a buggy script can't wedge the engine.
      next = undefined;
    }
    throw new Error('engine did not settle: possible infinite loop in a card script');
  }

  /**
   * Feeds a player's answer back into the engine.
   * @returns {{ok:boolean, error?:string}}
   */
  submit(playerId, response) {
    if (this.finished) return { ok: false, error: 'game is over' };
    if (!this.request) return { ok: false, error: 'engine is not waiting for input' };
    if (this.request.player !== playerId) {
      return { ok: false, error: `waiting on ${this.request.player}, not ${playerId}` };
    }
    const validation = this.validate(this.request, response);
    if (!validation.ok) return validation;

    this.request = null;
    try {
      this.#pump(validation.value);
    } catch (err) {
      this.warn(`engine error: ${err.message}`);
      return { ok: false, error: err.message };
    }
    return { ok: true };
  }

  /**
   * Validates a response against its request. Each request carries its own
   * `check(response, game)` so validation lives next to the thing being asked.
   */
  validate(request, response) {
    if (typeof request.check === 'function') {
      try {
        const result = request.check(response, this);
        if (result === true || result === undefined) return { ok: true, value: response };
        if (result && result.ok) return { ok: true, value: result.value ?? response };
        return { ok: false, error: (result && result.error) || 'invalid response' };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    }
    return { ok: true, value: response };
  }

  /** Strips functions so a request can be sent over the wire. */
  requestView(request = this.request) {
    if (!request) return null;
    const out = {};
    for (const [k, v] of Object.entries(request)) {
      if (typeof v === 'function' || k === '__request') continue;
      out[k] = v;
    }
    return out;
  }

  // ---------------------------------------------------- zone movement ---

  /**
   * Moves an object between zones (CR 400.7, 603.6a). This is the single
   * chokepoint for zone changes, so triggers and the "new object" rule are
   * handled in one place.
   *
   * @param {GameObject} obj
   * @param {string} toZone
   * @param {object} [opts]
   * @returns {Generator<any, GameObject|null>}
   */
  *move(obj, toZone, opts = {}) {
    const { toPlayer = null, position = 'top', cause = null, tapped = false, attachTo = null } = opts;
    const fromZone = obj.zone;
    const owner = this.player(toPlayer ?? obj.owner);

    // Replacement effects can redirect or prevent the move (CR 614.1c).
    const event = yield* this.replace({
      type: Ev.ZONE_CHANGE,
      object: obj,
      from: fromZone,
      to: toZone,
      toPlayer: owner.id,
      cause,
      tapped,
      position,
    });
    if (event.canceled) return null;
    const dest = event.to;
    const destOwner = this.player(event.toPlayer ?? owner.id);

    // Remove from the old zone.
    this.#removeFrom(obj, fromZone);

    // Leaving the battlefield resets permanent status and attachments.
    if (fromZone === Zone.BATTLEFIELD) {
      yield* this.#onLeaveBattlefield(obj);
    }

    // A token or copy that leaves the battlefield ceases to exist (CR 111.7).
    if (obj.token && dest !== Zone.BATTLEFIELD) {
      obj.zone = dest;
      this.objects.delete(obj.id);
      this.touch();
      yield* this.emit({ type: Ev.LEAVES, object: obj, from: fromZone, to: dest, cause });
      if (fromZone === Zone.BATTLEFIELD) {
        yield* this.emit({ type: Ev.DIES, object: obj, cause, wasToken: true });
      }
      return null;
    }

    obj.zone = dest;
    obj.owner = destOwner.id;

    if (dest === Zone.BATTLEFIELD) {
      this.battlefield.push(obj);
      this.#onEnterBattlefield(obj, { tapped: event.tapped, attachTo });
    } else {
      const arr = destOwner.zone(dest);
      if (!arr) throw new Error(`no such zone: ${dest}`);
      if (dest === Zone.LIBRARY && event.position === 'bottom') arr.push(obj);
      else if (dest === Zone.LIBRARY) arr.unshift(obj);
      else arr.push(obj);
      // Objects outside the battlefield lose their on-battlefield state.
      obj.tapped = false;
      obj.damage = 0;
      obj.counters = {};
      obj.attacking = null;
      obj.blocking = [];
      obj.blockedBy = [];
      obj.faceDown = false;
      obj.faceIndex = 0;
      obj.transformed = false;
      obj.controllerOverride = null;
      obj.memory = {};
    }

    this.touch();

    yield* this.emit({ type: Ev.LEAVES, object: obj, from: fromZone, to: dest, cause });
    if (dest === Zone.BATTLEFIELD) {
      yield* this.emit({ type: Ev.ENTERS, object: obj, from: fromZone, cause });
    }
    if (fromZone === Zone.BATTLEFIELD && dest === Zone.GRAVEYARD) {
      yield* this.emit({ type: Ev.DIES, object: obj, cause });
    }
    this.emitClient({
      type: 'zone_change',
      objectId: obj.id,
      from: fromZone,
      to: dest,
      owner: destOwner.id,
    });
    return obj;
  }

  #removeFrom(obj, zone) {
    if (zone === Zone.BATTLEFIELD) {
      this.battlefield = this.battlefield.filter((o) => o !== obj);
      return;
    }
    if (zone === Zone.STACK) return; // the stack holds StackObjects, not cards
    const owner = this.player(obj.owner);
    const arr = owner?.zone(zone);
    if (arr) {
      const i = arr.indexOf(obj);
      if (i >= 0) arr.splice(i, 1);
    }
  }

  #onEnterBattlefield(obj, { tapped, attachTo }) {
    obj.tapped = Boolean(tapped);
    obj.enteredThisTurn = true;
    obj.turnEntered = this.turnNumber;
    obj.timestamp = this.nextTimestamp();
    obj.damage = 0;
    obj.controllerOverride = obj.enteringController ?? null;
    obj.enteringController = null;

    // Planeswalkers and battles enter with their starting counters (CR 306.5b).
    const loyalty = obj.printed.loyalty;
    if (obj.printed.types.includes(CardType.PLANESWALKER) && loyalty != null) {
      obj.counters.loyalty = parseInt(loyalty, 10) || 0;
    }
    const defense = obj.printed.defense;
    if (obj.printed.types.includes(CardType.BATTLE) && defense != null) {
      obj.counters.defense = parseInt(defense, 10) || 0;
    }
    // CR 614.1c -- "enters with N counters on it" is a replacement effect, so
    // the counters are there the moment it arrives rather than being added after.
    for (const spec of obj.script?.entersWithCounters ?? []) {
      const n = spec.count === 'X' ? (obj.enteringX ?? 0) : spec.count;
      if (n > 0) obj.addCounters(spec.type, n);
    }
    obj.enteringX = 0;

    if (attachTo) {
      const host = this.object(attachTo);
      if (host) this.attach(obj, host);
    }
    const controller = this.player(obj.controller);
    if (obj.printed.types.includes(CardType.CREATURE)) controller.creaturesEnteredThisTurn++;
  }

  *#onLeaveBattlefield(obj) {
    // Unattach anything on it, and detach it from its host. Attachments
    // remember what they fell off, so "whenever equipped creature dies"
    // triggers can still tell which creature it was.
    for (const id of [...obj.attachments]) {
      const att = this.object(id);
      if (att) {
        att.memory.lastHost = obj.id;
        this.unattach(att);
      }
    }
    if (obj.attachedTo) this.unattach(obj);
    obj.attacking = null;
    obj.blocking = [];
    obj.blockedBy = [];
    if (this.combat) this.combat.remove(obj.id);
    // Effects that only last while the source is on the battlefield end now.
    expireEffects(this, 'source_left');
  }

  attach(att, host) {
    if (att.attachedTo) this.unattach(att);
    att.attachedTo = host.id;
    if (!host.attachments.includes(att.id)) host.attachments.push(att.id);
    att.timestamp = this.nextTimestamp();
    this.touch();
  }

  unattach(att) {
    const host = att.attachedTo ? this.object(att.attachedTo) : null;
    if (host) host.attachments = host.attachments.filter((id) => id !== att.id);
    att.attachedTo = null;
    this.touch();
  }

  // ------------------------------------------------ mutation primitives ---

  /** CR 121 -- drawing. Returns the objects actually drawn. */
  *draw(player, n = 1, cause = null) {
    const drawn = [];
    for (let i = 0; i < n; i++) {
      const event = yield* this.replace({ type: Ev.DRAWS, player: player.id, cause });
      if (event.canceled) continue;
      if (player.library.length === 0) {
        // CR 104.3c -- you don't lose immediately; a state-based action catches it.
        player.triedToDrawFromEmpty = true;
        this.logEvent(`${player.name} tried to draw from an empty library.`);
        continue;
      }
      const card = player.library[0];
      const moved = yield* this.move(card, Zone.HAND, { cause: cause ?? 'draw' });
      if (moved) {
        drawn.push(moved);
        player.cardsDrawnThisTurn++;
      }
    }
    if (drawn.length) {
      this.emitClient({ type: 'draw', player: player.id, count: drawn.length });
      yield* this.emit({ type: Ev.DRAWS, player: player.id, cards: drawn, count: drawn.length, cause });
    }
    return drawn;
  }

  /** CR 701.13 -- milling. */
  *mill(player, n = 1, cause = null) {
    const milled = [];
    for (let i = 0; i < n && player.library.length > 0; i++) {
      const moved = yield* this.move(player.library[0], Zone.GRAVEYARD, { cause: cause ?? 'mill' });
      if (moved) milled.push(moved);
    }
    if (milled.length) {
      this.logEvent(`${player.name} mills ${milled.length} card${milled.length === 1 ? '' : 's'}.`);
      yield* this.emit({ type: Ev.MILLED, player: player.id, cards: milled, count: milled.length });
    }
    return milled;
  }

  /** CR 119 -- life total changes. */
  *changeLife(player, delta, source = null) {
    if (delta === 0) return 0;
    if (delta > 0 && player.cantGainLife) return 0;
    if (delta < 0 && player.cantLoseLife) return 0;

    const event = yield* this.replace({
      type: delta > 0 ? Ev.LIFE_GAINED : Ev.LIFE_LOST,
      player: player.id,
      amount: Math.abs(delta),
      source,
    });
    if (event.canceled) return 0;
    const applied = delta > 0 ? event.amount : -event.amount;

    player.life += applied;
    if (applied > 0) player.lifeGainedThisTurn += applied;
    else player.lifeLostThisTurn += -applied;

    this.emitClient({ type: 'life', player: player.id, delta: applied, life: player.life });
    this.logEvent(
      applied > 0
        ? `${player.name} gains ${applied} life (${player.life}).`
        : `${player.name} loses ${-applied} life (${player.life}).`
    );
    this.touch();
    yield* this.emit({
      type: applied > 0 ? Ev.LIFE_GAINED : Ev.LIFE_LOST,
      player: player.id,
      amount: Math.abs(applied),
      source,
    });
    return applied;
  }

  /**
   * CR 120 -- damage. Handles protection, prevention, infect/wither, lifelink,
   * deathtouch marking and commander damage in one place.
   *
   * @param {GameObject|StackObject|null} source
   * @param {GameObject|Player} target
   */
  *dealDamage(source, target, amount, opts = {}) {
    if (amount <= 0) return 0;
    const { combat = false, sourceController = null } = opts;
    const controllerId = sourceController ?? source?.controller ?? null;

    const event = yield* this.replace({
      type: Ev.DAMAGE_DEALT,
      source,
      sourceId: source?.id ?? null,
      sourceController: controllerId,
      target,
      targetId: target?.id ?? null,
      amount,
      combat,
      prevented: 0,
    });
    if (event.canceled || event.amount <= 0) return 0;
    const dealt = event.amount;
    const isPlayer = target instanceof Player;

    const deathtouch = source instanceof GameObject && source.hasKeyword('deathtouch');
    const infect = source instanceof GameObject && source.hasKeyword('infect');
    const wither = source instanceof GameObject && source.hasKeyword('wither');

    if (isPlayer) {
      if (infect) {
        target.poison += dealt;
        this.logEvent(`${sourceName(source)} gives ${target.name} ${dealt} poison counter(s).`);
      } else {
        target.life -= dealt;
        target.lifeLostThisTurn += dealt;
        target.damageTakenThisTurn += dealt;
        this.logEvent(`${sourceName(source)} deals ${dealt} damage to ${target.name}.`);
      }
      // CR 903.10 -- commander damage.
      if (combat && source instanceof GameObject && source.isCommander) {
        target.commanderDamage[source.id] = (target.commanderDamage[source.id] ?? 0) + dealt;
      }
      this.emitClient({ type: 'damage', targetPlayer: target.id, amount: dealt, sourceId: source?.id ?? null });
    } else {
      if (infect || wither) {
        target.addCounters('-1/-1', dealt);
        this.logEvent(`${sourceName(source)} puts ${dealt} -1/-1 counter(s) on ${target.name}.`);
      } else {
        target.damage += dealt;
        this.logEvent(`${sourceName(source)} deals ${dealt} damage to ${target.name}.`);
      }
      if (deathtouch) target.dealtDeathtouchDamage = true;
      target.memory.damagedThisTurn = true;
      this.emitClient({ type: 'damage', targetObject: target.id, amount: dealt, sourceId: source?.id ?? null });
    }

    // Lifelink (CR 702.15).
    if (source instanceof GameObject && source.hasKeyword('lifelink') && controllerId) {
      const controller = this.player(controllerId);
      if (controller) yield* this.changeLife(controller, dealt, source);
    }

    this.touch();
    yield* this.emit({
      type: Ev.DAMAGE_DEALT,
      source,
      sourceId: source?.id ?? null,
      sourceController: controllerId,
      target,
      targetId: target?.id ?? null,
      amount: dealt,
      combat,
      toPlayer: isPlayer,
    });
    if (combat) {
      yield* this.emit({
        type: Ev.DEALS_COMBAT_DAMAGE,
        source,
        sourceId: source?.id ?? null,
        target,
        amount: dealt,
        toPlayer: isPlayer,
      });
    }
    return dealt;
  }

  /** CR 701.7 -- destroy, respecting indestructible and regeneration. */
  *destroy(obj, cause = null) {
    if (obj.zone !== Zone.BATTLEFIELD) return false;
    if (obj.hasKeyword('indestructible')) {
      this.logEvent(`${obj.name} is indestructible and isn't destroyed.`);
      return false;
    }
    if (obj.memory.regenerationShields > 0) {
      obj.memory.regenerationShields--;
      obj.tapped = true;
      obj.damage = 0;
      obj.removedFromCombat = true;
      if (this.combat) this.combat.remove(obj.id);
      this.logEvent(`${obj.name} regenerates.`);
      this.touch();
      return false;
    }
    yield* this.move(obj, Zone.GRAVEYARD, { cause: cause ?? 'destroy' });
    return true;
  }

  /** CR 701.17 -- sacrifice. Indestructible does not help. */
  *sacrifice(obj, cause = null) {
    if (obj.zone !== Zone.BATTLEFIELD) return false;
    this.logEvent(`${this.player(obj.controller).name} sacrifices ${obj.name}.`);
    yield* this.emit({ type: Ev.SACRIFICED, object: obj, cause });
    yield* this.move(obj, Zone.GRAVEYARD, { cause: cause ?? 'sacrifice' });
    return true;
  }

  *exile(obj, cause = null) {
    return yield* this.move(obj, Zone.EXILE, { cause: cause ?? 'exile' });
  }

  *bounce(obj, cause = null) {
    return yield* this.move(obj, Zone.HAND, { toPlayer: obj.owner, cause: cause ?? 'bounce' });
  }

  tap(obj) {
    if (obj.tapped || obj.zone !== Zone.BATTLEFIELD) return false;
    obj.tapped = true;
    this.touch();
    this.emitClient({ type: 'tap', objectId: obj.id, tapped: true });
    this.queueEvent({ type: Ev.TAPPED, object: obj });
    return true;
  }

  untap(obj) {
    if (!obj.tapped || obj.zone !== Zone.BATTLEFIELD) return false;
    // Stun counters replace untapping (CR 122.1c).
    if (obj.counter('stun') > 0) {
      obj.removeCounters('stun', 1);
      this.logEvent(`${obj.name} stays tapped and a stun counter is removed.`);
      this.touch();
      return false;
    }
    obj.tapped = false;
    this.touch();
    this.emitClient({ type: 'tap', objectId: obj.id, tapped: false });
    this.queueEvent({ type: Ev.UNTAPPED, object: obj });
    return true;
  }

  /** CR 121 -- counters on permanents and players. */
  *addCounters(obj, type, n = 1, source = null) {
    if (n <= 0) return 0;
    const event = yield* this.replace({
      type: Ev.COUNTER_ADDED,
      object: obj,
      counterType: type,
      amount: n,
      source,
    });
    if (event.canceled || event.amount <= 0) return 0;
    obj.addCounters(event.counterType, event.amount);
    this.touch();
    this.emitClient({ type: 'counters', objectId: obj.id, counterType: event.counterType, amount: event.amount });
    this.logEvent(`${obj.name} gets ${event.amount} ${event.counterType} counter(s).`);
    yield* this.emit({
      type: Ev.COUNTER_ADDED,
      object: obj,
      counterType: event.counterType,
      amount: event.amount,
      source,
    });
    return event.amount;
  }

  *removeCounters(obj, type, n = 1) {
    const removed = obj.removeCounters(type, n);
    if (removed > 0) {
      this.touch();
      yield* this.emit({ type: Ev.COUNTER_REMOVED, object: obj, counterType: type, amount: removed });
    }
    return removed;
  }

  /** CR 111 -- token creation. */
  *createToken(controllerId, spec, { count = 1, tapped = false, attacking = null } = {}) {
    const made = [];
    for (let i = 0; i < count; i++) {
      const obj = new GameObject({
        card: spec.card ?? null,
        owner: controllerId,
        zone: Zone.BATTLEFIELD,
        token: true,
        overrides: spec.card ? null : tokenOverrides(spec),
      });
      obj.script = buildScript(obj, this, spec.script);
      obj.controllerOverride = null;
      this.objects.set(obj.id, obj);
      this.battlefield.push(obj);
      this.#onEnterBattlefield(obj, { tapped, attachTo: null });
      made.push(obj);
      this.touch();
      this.emitClient({ type: 'token_created', objectId: obj.id, controller: controllerId });
      if (attacking && this.combat) this.combat.addAttacker(obj, attacking);
      yield* this.emit({ type: Ev.ENTERS, object: obj, from: null, cause: 'token' });
    }
    if (made.length) {
      this.logEvent(
        `${this.player(controllerId).name} creates ${made.length} ${made[0].chars.name || 'token'} token(s).`
      );
    }
    return made;
  }

  shuffle(player) {
    this.rng.shuffle(player.library);
    this.touch();
    this.emitClient({ type: 'shuffle', player: player.id });
    this.queueEvent({ type: Ev.SHUFFLES, player: player.id });
  }

  /** Adds mana to a player's pool. */
  addMana(player, color, opts = {}) {
    player.manaPool.add(color, opts);
    this.touch();
    this.emitClient({ type: 'mana', player: player.id, color, amount: opts.amount ?? 1 });
    return player.manaPool;
  }

  // ------------------------------------------------- events & triggers ---

  /**
   * Fires an event: collects every triggered ability that saw it, so they can be
   * put on the stack the next time a player would receive priority (CR 603.3).
   */
  *emit(event) {
    this.collectTriggers(event);
    // Emitting is a generator so scripts can `yield*` it uniformly, and so a
    // future "triggers that need an immediate choice" path has somewhere to go.
    return event;
  }

  /** Non-generator event for mutations that can't yield (tap/untap/shuffle). */
  queueEvent(event) {
    this.collectTriggers(event);
  }

  collectTriggers(event) {
    for (const obj of this.allObjects()) {
      const script = obj.script;
      if (!script?.triggered?.length) continue;
      for (const trig of script.triggered) {
        const zones = trig.zones ?? [Zone.BATTLEFIELD];
        if (!zones.includes(obj.zone)) continue;
        if (obj.faceDown && !trig.worksFaceDown) continue;
        if (trig.event !== event.type) continue;
        const ctx = { game: this, self: obj, controller: obj.controller, event };
        let matched = false;
        try {
          matched = !trig.condition || trig.condition(event, ctx);
        } catch (err) {
          this.warn(`trigger condition on ${obj.chars.name} threw: ${err.message}`);
        }
        if (!matched) continue;
        this.pendingTriggers.push({
          id: `tr${this.nextEffectId++}`,
          source: obj,
          sourceId: obj.id,
          controller: obj.controller,
          ability: trig,
          event,
          // Snapshot "intervening if" state at trigger time (CR 603.4).
          snapshot: trig.snapshot ? trig.snapshot(event, ctx) : null,
        });
      }
    }

    // Delayed triggers set up by earlier effects (CR 603.7).
    for (const d of this.delayedTriggers) {
      if (d.used || d.event !== event.type) continue;
      const ctx = { game: this, self: d.source, controller: d.controller, event };
      if (d.condition && !d.condition(event, ctx)) continue;
      d.used = true;
      this.pendingTriggers.push({
        id: `tr${this.nextEffectId++}`,
        source: d.source,
        sourceId: d.sourceId,
        controller: d.controller,
        ability: d,
        event,
        delayed: true,
      });
    }
    this.delayedTriggers = this.delayedTriggers.filter((d) => !d.used);
  }

  /** CR 603.7 -- registers a one-shot delayed trigger. */
  addDelayedTrigger(spec) {
    this.delayedTriggers.push({
      id: `dt${this.nextEffectId++}`,
      used: false,
      ...spec,
      sourceId: spec.source?.id ?? null,
      controller: spec.controller ?? spec.source?.controller ?? null,
    });
  }

  // ----------------------------------------------- replacement effects ---

  /**
   * Applies replacement and prevention effects to an event (CR 614, 615).
   * Each effect applies at most once per event; when several could apply, the
   * affected player chooses the order.
   */
  *replace(event) {
    const applied = new Set();
    let current = { ...event, canceled: false };

    for (let guard = 0; guard < 50; guard++) {
      const candidates = this.#replacementCandidates(current, applied);
      if (candidates.length === 0) break;

      let chosen = candidates[0];
      if (candidates.length > 1) {
        const chooserId = this.#affectedPlayer(current) ?? this.activePlayerId;
        const answer = yield this.req(Req.CHOOSE_OPTION, chooserId, {
          prompt: 'Choose which replacement effect to apply first',
          options: candidates.map((c) => ({ id: c.id, label: c.text ?? c.sourceName ?? 'Replacement effect' })),
          check: (res) => candidates.some((c) => c.id === res?.id) || { error: 'unknown option' },
        });
        chosen = candidates.find((c) => c.id === answer.id) ?? candidates[0];
      }

      applied.add(chosen.id);
      const ctx = { game: this, self: chosen.source, controller: chosen.controller, event: current };
      let result;
      try {
        result = chosen.replace(current, ctx);
        // A replacement may itself be a generator (needs a choice).
        if (result && typeof result.next === 'function') result = yield* result;
      } catch (err) {
        this.warn(`replacement effect from ${chosen.sourceId} threw: ${err.message}`);
        continue;
      }
      if (result === false || result?.canceled) {
        current = { ...current, canceled: true };
        break;
      }
      current = { ...current, ...(result ?? {}) };
    }
    return current;
  }

  #replacementCandidates(event, applied) {
    const out = [];
    const consider = (spec, obj) => {
      if (applied.has(spec.__id)) return;
      const zones = spec.zones ?? [Zone.BATTLEFIELD];
      if (obj && !zones.includes(obj.zone)) return;
      const ctx = { game: this, self: obj, controller: obj?.controller ?? spec.controller, event };
      let matched = false;
      try {
        matched = spec.matches(event, ctx);
      } catch (err) {
        this.warn(`replacement matcher threw: ${err.message}`);
      }
      if (!matched) return;
      out.push({
        id: spec.__id,
        source: obj ?? spec.source ?? null,
        sourceId: obj?.id ?? spec.sourceId ?? null,
        sourceName: obj?.chars.name ?? spec.text,
        controller: obj?.controller ?? spec.controller ?? null,
        replace: spec.replace,
        text: spec.text,
      });
    };

    for (const obj of this.allObjects()) {
      const list = obj.script?.replacement;
      if (!list?.length) continue;
      for (const [i, spec] of list.entries()) {
        spec.__id ??= `${obj.id}:rep${i}`;
        consider(spec, obj);
      }
    }
    for (const [i, spec] of this.floatingReplacements.entries()) {
      spec.__id ??= `floating:rep${i}:${spec.id ?? i}`;
      consider(spec, spec.source ?? null);
    }
    return out;
  }

  /** Who chooses when several replacements compete (CR 616.1). */
  #affectedPlayer(event) {
    if (event.player) return event.player;
    if (event.target instanceof Player) return event.target.id;
    if (event.target?.controller) return event.target.controller;
    if (event.object?.controller) return event.object.controller;
    return null;
  }

  addFloatingReplacement(spec) {
    const record = { id: `frep${this.nextEffectId++}`, ...spec };
    this.floatingReplacements.push(record);
    return record;
  }

  removeFloatingReplacement(id) {
    this.floatingReplacements = this.floatingReplacements.filter((r) => r.id !== id);
  }

  addFloatingEffect(effect) {
    return addFloatingEffect(this, effect);
  }

  // ------------------------------------------------ state-based actions ---

  /**
   * CR 704 -- checks and performs every applicable state-based action,
   * repeating until the board is stable. All SBAs in one pass happen
   * simultaneously, which is why we gather first and act second.
   */
  *checkStateBasedActions() {
    for (let pass = 0; pass < 100; pass++) {
      const actions = this.#findStateBasedActions();
      if (actions.length === 0) return;
      yield* this.#performStateBasedActions(actions);
    }
    this.warn('state-based actions did not stabilize after 100 passes');
  }

  #findStateBasedActions() {
    const actions = [];

    // 704.5a/b/c -- players lose.
    for (const p of this.livePlayers) {
      if (p.life <= 0) actions.push({ kind: 'lose', player: p, reason: 'life total is 0 or less' });
      else if (p.triedToDrawFromEmpty)
        actions.push({ kind: 'lose', player: p, reason: 'drew from an empty library' });
      else if (p.poison >= 10) actions.push({ kind: 'lose', player: p, reason: 'ten or more poison counters' });
      else if (p.worstCommanderDamage >= 21)
        actions.push({ kind: 'lose', player: p, reason: '21 or more commander damage' });
    }

    for (const obj of this.battlefield) {
      // 704.5f -- toughness 0 or less.
      if (obj.isCreature && obj.chars.toughness !== null && obj.toughness <= 0) {
        actions.push({ kind: 'bury', object: obj, reason: 'toughness 0 or less' });
        continue;
      }
      // 704.5g -- lethal damage.
      if (obj.isCreature && obj.hasLethalDamage) {
        actions.push({ kind: 'destroy', object: obj, reason: 'lethal damage' });
        continue;
      }
      // 704.5h -- damage from a deathtouch source.
      if (obj.isCreature && obj.dealtDeathtouchDamage && obj.damage > 0) {
        actions.push({ kind: 'destroy', object: obj, reason: 'deathtouch damage' });
        continue;
      }
      // 704.5i -- planeswalker with no loyalty.
      if (obj.is(CardType.PLANESWALKER) && obj.counter('loyalty') <= 0) {
        actions.push({ kind: 'bury', object: obj, reason: 'no loyalty counters' });
        continue;
      }
      // 704.5q -- battle with no defense.
      if (obj.is(CardType.BATTLE) && obj.counter('defense') <= 0) {
        actions.push({ kind: 'bury', object: obj, reason: 'no defense counters' });
        continue;
      }
      // 704.5m -- Aura attached to an illegal object or nothing.
      if (obj.is(CardType.ENCHANTMENT) && obj.hasSubtype('Aura')) {
        const host = obj.attachedTo ? this.object(obj.attachedTo) : null;
        const illegal = !host || host.zone !== Zone.BATTLEFIELD || !this.auraCanEnchant(obj, host);
        if (illegal) actions.push({ kind: 'bury', object: obj, reason: 'Aura is not legally attached' });
      }
      // 704.5n/p -- Equipment and Fortifications fall off illegal hosts.
      if (obj.hasSubtype('Equipment') && obj.attachedTo) {
        const host = this.object(obj.attachedTo);
        if (!host || host.zone !== Zone.BATTLEFIELD || !host.isCreature) {
          actions.push({ kind: 'unattach', object: obj, reason: 'Equipment host is not a creature' });
        }
      }
      // 704.5j -- creature attached to something it can't be attached to.
      if (obj.isCreature && obj.attachedTo && !obj.hasSubtype('Equipment') && !obj.hasSubtype('Aura')) {
        actions.push({ kind: 'unattach', object: obj, reason: 'creatures cannot be attached' });
      }
      // 704.5e -- a token that somehow left the battlefield.
      if (obj.token && obj.zone !== Zone.BATTLEFIELD) {
        actions.push({ kind: 'cease', object: obj, reason: 'token outside the battlefield' });
      }
    }

    // 704.5j -- the "legend rule": one legendary permanent per name per player.
    for (const player of this.livePlayers) {
      const byName = new Map();
      for (const obj of this.battlefield) {
        if (obj.controller !== player.id) continue;
        if (!obj.hasSupertype('Legendary')) continue;
        if (!obj.chars.name) continue;
        const list = byName.get(obj.chars.name) ?? [];
        list.push(obj);
        byName.set(obj.chars.name, list);
      }
      for (const [name, list] of byName) {
        if (list.length > 1) actions.push({ kind: 'legend_rule', player, name, objects: list });
      }
    }

    // 704.5s -- a Saga with no lore counters left and no chapter on the stack.
    for (const obj of this.battlefield) {
      if (!obj.hasSubtype('Saga')) continue;
      const max = obj.script?.sagaChapters ?? 0;
      const onStack = this.stack.some((s) => s.sourceId === obj.id);
      if (max > 0 && obj.counter('lore') >= max && !onStack) {
        actions.push({ kind: 'sacrifice', object: obj, reason: 'Saga is finished' });
      }
    }

    return actions;
  }

  *#performStateBasedActions(actions) {
    // Losses first: a player leaving the game removes their objects (CR 800.4a).
    for (const a of actions.filter((x) => x.kind === 'lose')) {
      yield* this.playerLoses(a.player, a.reason);
    }

    const legendChoices = actions.filter((x) => x.kind === 'legend_rule');
    for (const a of legendChoices) {
      const keepable = a.objects.filter((o) => o.zone === Zone.BATTLEFIELD);
      if (keepable.length <= 1) continue;
      const answer = yield this.req(Req.CHOOSE_CARDS, a.player.id, {
        prompt: `Legend rule: choose which ${a.name} to keep`,
        from: keepable.map((o) => o.id),
        min: 1,
        max: 1,
        reason: 'legend_rule',
        check: (res) =>
          (Array.isArray(res?.ids) && res.ids.length === 1 && keepable.some((o) => o.id === res.ids[0])) || {
            error: 'pick exactly one permanent to keep',
          },
      });
      for (const obj of keepable) {
        if (obj.id !== answer.ids[0]) {
          this.logEvent(`Legend rule: ${a.player.name} puts ${obj.name} into the graveyard.`);
          yield* this.move(obj, Zone.GRAVEYARD, { cause: 'legend_rule' });
        }
      }
    }

    for (const a of actions) {
      switch (a.kind) {
        case 'destroy':
          if (a.object.zone === Zone.BATTLEFIELD) {
            this.logEvent(`${a.object.name} is destroyed (${a.reason}).`);
            yield* this.destroy(a.object, a.reason);
          }
          break;
        case 'bury':
          if (a.object.zone === Zone.BATTLEFIELD) {
            this.logEvent(`${a.object.name} is put into the graveyard (${a.reason}).`);
            yield* this.move(a.object, Zone.GRAVEYARD, { cause: a.reason });
          }
          break;
        case 'sacrifice':
          if (a.object.zone === Zone.BATTLEFIELD) yield* this.sacrifice(a.object, a.reason);
          break;
        case 'unattach':
          this.unattach(a.object);
          break;
        case 'cease':
          this.objects.delete(a.object.id);
          this.touch();
          break;
        default:
          break;
      }
    }
  }

  /** CR 303.4 -- can this Aura legally enchant that object? */
  auraCanEnchant(aura, host) {
    const check = aura.script?.enchantFilter;
    if (check) {
      try {
        return check(host, { game: this, self: aura });
      } catch {
        return true;
      }
    }
    // Fall back to the "Enchant <thing>" line in the text.
    const m = /^Enchant (.+)$/im.exec(aura.chars.oracleText ?? '');
    if (!m) return true;
    return matchesEnchantPhrase(m[1].trim().toLowerCase(), host, aura, this);
  }

  /** CR 104.3, 800.4 -- a player leaves the game. */
  *playerLoses(player, reason) {
    if (player.hasLost) return;
    player.hasLost = true;
    player.lossReason = reason;
    this.logEvent(`${player.name} loses the game (${reason}).`);
    this.emitClient({ type: 'player_lost', player: player.id, reason });
    yield* this.emit({ type: Ev.LOSES_GAME, player: player.id, reason });

    // 800.4a -- objects they own leave; spells and abilities they control cease.
    for (const obj of [...this.battlefield]) {
      if (obj.owner === player.id) {
        this.#removeFrom(obj, Zone.BATTLEFIELD);
        this.objects.delete(obj.id);
      } else if (obj.controller === player.id) {
        obj.controllerOverride = null;
      }
    }
    this.stack = this.stack.filter((s) => s.controller !== player.id);
    this.continuousEffects = this.continuousEffects.filter((f) => f.controller !== player.id);
    this.pendingTriggers = this.pendingTriggers.filter((t) => t.controller !== player.id);
    this.touch();

    if (this.livePlayers.length <= 1) {
      this.winners = this.livePlayers.map((p) => p.id);
      for (const w of this.livePlayers) w.hasWon = true;
      this.gameOver = true;
    }
  }

  /**
   * Sets a player's priority stops.
   * @param {string} playerId
   * @param {string[]} keys step keys, or ['all'] for full control
   */
  setStops(playerId, keys) {
    this.stops[playerId] = new Set(Array.isArray(keys) ? keys : []);
  }

  concede(playerId) {
    const player = this.player(playerId);
    if (!player || player.hasLost) return;
    player.conceded = true;
    // Conceding is immediate and doesn't use the state-based action loop,
    // but we route through the same bookkeeping.
    const gen = this.playerLoses(player, 'conceded');
    let res = gen.next();
    while (!res.done) res = gen.next(); // concession needs no player choices
    this.touch();
  }

  // --------------------------------------------------------------- views ---

  /**
   * The game as one player sees it: their hand and anything else revealed to
   * them, with hidden zones reduced to counts.
   */
  view(forPlayerId) {
    const me = this.player(forPlayerId);
    // Anything the engine is currently asking *this* player to choose among is
    // revealed to them for as long as the question stands. Searching your own
    // library has to show you the cards, and this keeps that rule in one place
    // instead of in every card script that can raise a choice.
    const askedAbout = new Set();
    if (this.request?.player === forPlayerId) {
      for (const id of this.request.from ?? []) askedAbout.add(id);
      for (const id of this.request.cards ?? []) askedAbout.add(id);
      for (const option of this.request.options ?? []) {
        if (option && typeof option === 'object' && option.id) askedAbout.add(option.id);
      }
    }

    // Must return a strict boolean: `view({revealed: undefined})` would hit the
    // parameter default of `true` and leak the card.
    const visible = (obj) => {
      if (askedAbout.has(obj.id)) return true;
      const revealedToMe = Array.isArray(obj.revealedTo) && obj.revealedTo.includes(forPlayerId);
      if (obj.zone === Zone.BATTLEFIELD) return !obj.faceDown || obj.controller === forPlayerId;
      if (obj.zone === Zone.GRAVEYARD || obj.zone === Zone.EXILE) return true;
      if (obj.zone === Zone.COMMAND) return true;
      if (obj.zone === Zone.HAND) return obj.owner === forPlayerId || revealedToMe;
      if (obj.zone === Zone.LIBRARY) return revealedToMe;
      return false;
    };

    const objects = {};
    for (const obj of this.allObjects()) {
      objects[obj.id] = obj.view({ revealed: visible(obj) === true });
    }

    return {
      revision: this.revision,
      format: this.format,
      turnNumber: this.turnNumber,
      activePlayer: this.activePlayerId,
      priorityPlayer: this.priorityPlayerId,
      phase: this.phase,
      step: this.step,
      finished: this.finished,
      winners: [...this.winners],
      players: this.players.map((p) => p.view({ self: p.id === forPlayerId })),
      turnOrder: [...this.turnOrder],
      zones: {
        battlefield: this.battlefield.map((o) => o.id),
        hands: Object.fromEntries(this.players.map((p) => [p.id, p.hand.map((o) => o.id)])),
        graveyards: Object.fromEntries(this.players.map((p) => [p.id, p.graveyard.map((o) => o.id)])),
        exiles: Object.fromEntries(this.players.map((p) => [p.id, p.exile.map((o) => o.id)])),
        commands: Object.fromEntries(this.players.map((p) => [p.id, p.command.map((o) => o.id)])),
        libraries: Object.fromEntries(this.players.map((p) => [p.id, p.library.length])),
      },
      objects,
      stack: this.stack.map((s) => s.view()),
      combat: this.combat?.view() ?? null,
      request: this.request?.player === forPlayerId ? this.requestView() : null,
      stops: me ? [...(this.stops[me.id] ?? [])] : [],
      waitingOn: this.request?.player ?? null,
      waitingFor: this.request?.kind ?? null,
      log: this.log.slice(-60),
      me: me ? me.id : null,
    };
  }
}

function sourceName(source) {
  if (!source) return 'Something';
  return source.chars?.name || source.name || 'Something';
}

/** Builds printed characteristics for a token from a compact spec. */
function tokenOverrides(spec) {
  const types = spec.types ?? ['Creature'];
  const subtypes = spec.subtypes ?? [];
  const supertypes = spec.supertypes ?? [];
  const typeLine = [
    [...supertypes, ...types].join(' '),
    subtypes.length ? subtypes.join(' ') : null,
  ]
    .filter(Boolean)
    .join(' — ');
  return {
    name: spec.name ?? 'Token',
    mana_cost: '',
    type_line: typeLine,
    oracle_text: spec.text ?? '',
    power: spec.power ?? null,
    toughness: spec.toughness ?? null,
    colors: spec.colors ?? [],
    color_identity: spec.colors ?? [],
    image: spec.image ?? null,
  };
}

/** Rough matcher for "Enchant creature", "Enchant land you control", etc. */
function matchesEnchantPhrase(phrase, host, aura, game) {
  if (/^permanent/.test(phrase)) return host.isPermanent;
  const youControl = /you control\b/.test(phrase);
  const opponentControls = /an opponent controls\b/.test(phrase);
  if (youControl && host.controller !== aura.controller) return false;
  if (opponentControls && host.controller === aura.controller) return false;

  const typeWords = phrase
    .replace(/\byou control\b|\ban opponent controls\b|\bor planeswalker\b/g, '')
    .trim()
    .split(/\s+or\s+|\s+/)
    .filter(Boolean);

  const canonical = (w) => w.replace(/s$/, '');
  for (const word of typeWords) {
    const w = canonical(word);
    const asType = w.charAt(0).toUpperCase() + w.slice(1);
    if (host.is(asType) || host.hasSubtype(asType)) return true;
  }
  // Unparsed phrase: allow it rather than wrongly killing the Aura.
  if (typeWords.length === 0) return true;
  game.warn(`could not verify Aura legality for "${aura.chars.name}" (enchant ${phrase})`);
  return true;
}

export { Zone, Phase, Step, Ev, Req, Duration, COLORS };
