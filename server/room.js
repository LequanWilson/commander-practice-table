/**
 * A room: the lobby, the seats, and the game once it starts.
 *
 * The room owns all authority. Clients send intents; the room validates them
 * against the engine and broadcasts the resulting per-player views. A client
 * never sees another player's hand because the view is built per recipient.
 */

import { Game } from '../engine/game.js';
import { parseDecklist, buildDeck } from '../engine/deck.js';
import { GameObject } from '../engine/object.js';
import { buildScript, hasHandwrittenScript } from '../engine/cards/registry.js';
import { Req } from '../engine/types.js';
import { botRespond, DEFAULT_BOT_DECK } from './bot.js';

const MAX_SEATS = 4;

let nextClientId = 1;

export class Room {
  /**
   * @param {object} opts
   * @param {import('../engine/cardpool.js').CardPool} opts.pool
   */
  constructor({ pool, code = 'table', seats = MAX_SEATS }) {
    this.pool = pool;
    this.code = code;
    this.seatCount = Math.min(Math.max(seats, 2), MAX_SEATS);

    /** @type {Array<{index:number, clientId:string|null, name:string, deck:object|null, deckReport:object|null, ready:boolean, token:string|null, connected:boolean}>} */
    this.seats = Array.from({ length: this.seatCount }, (_, i) => ({
      index: i,
      clientId: null,
      name: `Seat ${i + 1}`,
      deck: null,
      deckReport: null,
      ready: false,
      token: null,
      connected: false,
      isBot: false,
    }));

    /** @type {Map<string, {id:string, send:Function, seat:number|null, name:string}>} */
    this.clients = new Map();

    /** @type {Game|null} */
    this.game = null;
    this.gameSeed = Math.floor(Math.random() * 1e9);
    this.chat = [];
    /** Animation/UI cues since the last broadcast, per flush. */
    this.pendingCues = [];
    this.hostClientId = null;
    /** How long a practice opponent waits before acting, so you can follow it. */
    this.botDelayMs = 220;
    this.settings = { startingLife: 40, autoPass: true };
    /** Priority stops chosen in the lobby, applied when the game starts. */
    this.stopsBySeat = {};
  }

  // ------------------------------------------------------------- clients ---

  addClient(send) {
    const id = `c${nextClientId++}`;
    const client = { id, send, seat: null, name: 'Spectator' };
    this.clients.set(id, client);
    if (!this.hostClientId) this.hostClientId = id;
    return client;
  }

  removeClient(id) {
    const client = this.clients.get(id);
    if (!client) return;
    if (client.seat !== null) {
      const seat = this.seats[client.seat];
      // Keep the seat and its deck so the player can reconnect mid-game.
      seat.connected = false;
      seat.clientId = null;
    }
    this.clients.delete(id);
    if (this.hostClientId === id) {
      this.hostClientId = this.clients.keys().next().value ?? null;
    }
    this.broadcastLobby();
  }

  isHost(clientId) {
    return this.hostClientId === clientId;
  }

  seatOf(clientId) {
    const client = this.clients.get(clientId);
    return client?.seat ?? null;
  }

  /** The engine player id for a seat. */
  playerIdForSeat(index) {
    return `p${index + 1}`;
  }

  seatForPlayerId(playerId) {
    const n = parseInt(String(playerId).replace(/^p/, ''), 10);
    return Number.isFinite(n) ? n - 1 : null;
  }

  // ---------------------------------------------------------------- seats ---

  /**
   * Claims a seat. A matching reconnect token reclaims the player's old seat
   * along with their deck, which is what makes refreshing the page safe.
   */
  takeSeat(clientId, index, { name, token } = {}) {
    const client = this.clients.get(clientId);
    if (!client) return { ok: false, error: 'unknown client' };

    if (token) {
      const existing = this.seats.find((s) => s.token === token);
      if (existing && (!existing.clientId || existing.clientId === clientId)) {
        return this.#assign(client, existing, name);
      }
    }

    const seat = this.seats[index];
    if (!seat) return { ok: false, error: 'no such seat' };
    if (seat.clientId && seat.clientId !== clientId) return { ok: false, error: 'that seat is taken' };
    if (this.game && !seat.token) return { ok: false, error: 'the game has already started' };

    // A seat held by a practice opponent can always be claimed by a human --
    // otherwise filling every seat with goldfish locks the table.
    if (seat.isBot) {
      seat.isBot = false;
      seat.deck = null;
      seat.deckReport = null;
      seat.ready = false;
    }
    return this.#assign(client, seat, name);
  }

  #assign(client, seat, name) {
    // Vacate any seat this client already held.
    for (const s of this.seats) {
      if (s.clientId === client.id && s !== seat) {
        s.clientId = null;
        s.connected = false;
      }
    }
    seat.clientId = client.id;
    seat.connected = true;
    if (name) seat.name = name;
    seat.token ??= `t${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
    client.seat = seat.index;
    client.name = seat.name;
    this.broadcastLobby();
    return { ok: true, seat: seat.index, token: seat.token, name: seat.name };
  }

  leaveSeat(clientId) {
    const client = this.clients.get(clientId);
    if (!client || client.seat === null) return { ok: false, error: 'not seated' };
    if (this.game) return { ok: false, error: 'cannot leave a seat mid-game' };
    const seat = this.seats[client.seat];
    seat.clientId = null;
    seat.connected = false;
    seat.ready = false;
    seat.token = null;
    client.seat = null;
    this.broadcastLobby();
    return { ok: true };
  }

  /**
   * Fills an empty seat with a practice opponent. Bots need no client; the
   * room answers on their behalf whenever the engine asks them something.
   */
  addBot(clientId, index, { deckText = null } = {}) {
    if (this.game) return { ok: false, error: 'the game has already started' };
    const seat = this.seats[index];
    if (!seat) return { ok: false, error: 'no such seat' };
    if (seat.clientId) return { ok: false, error: 'that seat is taken' };

    seat.isBot = true;
    seat.name = `Goldfish ${index + 1}`;
    seat.connected = true;

    const text = deckText ?? this.#defaultBotDeckText();
    const parsed = parseDecklist(text, this.pool);
    const deck = buildDeck(parsed, this.pool, { format: 'commander' });
    seat.deck = deck;
    seat.deckReport = {
      name: 'Practice opponent',
      commanders: deck.commanders,
      cardCount: deck.library.length + deck.commanders.length,
      colorIdentity: deck.colorIdentity,
      errors: parsed.errors,
      warnings: [],
      issues: deck.issues,
      coverage: { total: 0, automatic: 0, manual: 0, needsHelp: [] },
    };
    seat.ready = deck.commanders.length > 0 && deck.library.length > 0;
    this.broadcastLobby();
    void clientId;
    return { ok: true, seat: index };
  }

  removeBot(clientId, index) {
    if (this.game) return { ok: false, error: 'the game has already started' };
    const seat = this.seats[index];
    if (!seat?.isBot) return { ok: false, error: 'that seat is not a practice opponent' };
    seat.isBot = false;
    seat.name = `Seat ${index + 1}`;
    seat.deck = null;
    seat.deckReport = null;
    seat.ready = false;
    seat.connected = false;
    this.broadcastLobby();
    void clientId;
    return { ok: true };
  }

  #defaultBotDeckText() {
    const { commander, basic } = DEFAULT_BOT_DECK;
    return [`1 ${commander} *CMDR*`, `99 ${basic}`].join('\n');
  }

  /** Is this engine player a bot? */
  isBotPlayer(playerId) {
    const seat = this.seatForPlayerId(playerId);
    return seat !== null && Boolean(this.seats[seat]?.isBot);
  }

  setName(clientId, name) {
    const client = this.clients.get(clientId);
    if (!client) return { ok: false, error: 'unknown client' };
    const clean = String(name ?? '').slice(0, 24).trim() || 'Player';
    client.name = clean;
    if (client.seat !== null) this.seats[client.seat].name = clean;
    if (this.game && client.seat !== null) {
      const player = this.game.player(this.playerIdForSeat(client.seat));
      if (player) player.name = clean;
    }
    this.broadcastLobby();
    return { ok: true, name: clean };
  }

  // ---------------------------------------------------------------- decks ---

  /**
   * Parses a decklist for a seat and reports what the engine can automate.
   */
  loadDeck(clientId, text) {
    const client = this.clients.get(clientId);
    if (!client || client.seat === null) return { ok: false, error: 'take a seat first' };
    if (this.game) return { ok: false, error: 'the game has already started' };

    const parsed = parseDecklist(text, this.pool);
    const deck = buildDeck(parsed, this.pool, { format: 'commander' });
    const coverage = this.#coverage(deck);

    const seat = this.seats[client.seat];
    seat.deck = deck;
    seat.deckReport = {
      name: parsed.name,
      commanders: deck.commanders,
      cardCount: deck.library.length + deck.commanders.length,
      colorIdentity: deck.colorIdentity,
      errors: parsed.errors,
      warnings: parsed.warnings,
      issues: deck.issues,
      coverage,
    };
    seat.ready = deck.commanders.length > 0 && deck.library.length > 0;
    this.broadcastLobby();
    return { ok: true, report: seat.deckReport };
  }

  /** How many cards in this deck the engine can run with no manual prompts. */
  #coverage(deck) {
    const names = [...deck.commanders, ...deck.library];
    const distinct = [...new Set(names)];
    let autoCopies = 0;
    const needsHelp = [];

    for (const name of distinct) {
      const card = this.pool.get(name);
      if (!card) continue;
      const copies = names.filter((n) => n === name).length;
      const obj = new GameObject({ card, owner: 'preview' });
      obj.script = buildScript(obj, null);
      const unscripted = obj.script.unscripted ?? [];
      if (unscripted.length === 0) autoCopies += copies;
      else needsHelp.push({ name: card.name, copies, lines: unscripted, handwritten: hasHandwrittenScript(card.name) });
    }
    needsHelp.sort((a, b) => b.copies - a.copies || a.name.localeCompare(b.name));
    return {
      total: names.length,
      automatic: autoCopies,
      manual: names.length - autoCopies,
      needsHelp: needsHelp.slice(0, 120),
    };
  }

  /** A quick deck of basics, so someone can sit down and play without a list. */
  loadStarterDeck(clientId, { commander, basic }) {
    const client = this.clients.get(clientId);
    if (!client || client.seat === null) return { ok: false, error: 'take a seat first' };
    const commanderCard = this.pool.get(commander);
    if (!commanderCard) return { ok: false, error: `unknown commander: ${commander}` };
    const lines = [`1 ${commanderCard.name} *CMDR*`, `99 ${basic ?? 'Wastes'}`];
    return this.loadDeck(clientId, lines.join('\n'));
  }

  // ----------------------------------------------------------------- game ---

  /** Host-only table settings. */
  setSetting(clientId, key, value) {
    if (this.seatOf(clientId) === null) return { ok: false, error: 'take a seat first' };
    if (key === 'autoPass') {
      this.settings.autoPass = Boolean(value);
    } else if (key === 'startingLife') {
      const life = parseInt(value, 10);
      if (!Number.isFinite(life) || life < 1 || life > 200) return { ok: false, error: 'bad life total' };
      if (this.game) return { ok: false, error: 'cannot change life mid-game' };
      this.settings.startingLife = life;
    } else {
      return { ok: false, error: `unknown setting: ${key}` };
    }
    this.broadcastLobby();
    return { ok: true, settings: this.settings };
  }

  canStart() {
    const occupied = this.seats.filter((s) => s.clientId || s.isBot);
    const seated = occupied.filter((s) => s.deck);

    if (occupied.length === 0) return { ok: false, error: 'take a seat to begin' };

    const missingDecks = occupied.filter((s) => !s.deck);
    if (missingDecks.length) {
      const who = missingDecks.map((s) => s.name).join(', ');
      return { ok: false, error: `${who} still needs a deck — paste a list and press Load deck` };
    }
    const notReady = seated.filter((s) => !s.ready);
    if (notReady.length) {
      return { ok: false, error: `${notReady.map((s) => s.name).join(', ')} has no commander` };
    }
    // One player is a legitimate goldfish; anything more is a real game.
    return { ok: true, seated, solo: seated.length === 1 };
  }

  start(clientId) {
    if (this.game) return { ok: false, error: 'already started' };
    // Any seated player may start. Gating this on "host" meant a forgotten tab
    // holding the host slot could stop everyone else from playing.
    if (this.seatOf(clientId) === null) return { ok: false, error: 'take a seat first' };
    const check = this.canStart();
    if (!check.ok) return check;

    // Seats keep their numbering so p1 is always seat 1.
    const players = check.seated.map((seat) => ({
      id: this.playerIdForSeat(seat.index),
      name: seat.name,
      deck: seat.deck,
    }));

    this.game = new Game({
      players,
      pool: this.pool,
      seed: this.gameSeed,
      startingLife: this.settings.startingLife,
      format: 'commander',
    });
    // Full control is just a stop on every step.
    for (const seat of check.seated) {
      const playerId = this.playerIdForSeat(seat.index);
      this.game.setStops(
        playerId,
        this.settings.autoPass ? (this.stopsBySeat[seat.index] ?? []) : ['all']
      );
    }

    // Engine cues drive the client's animations.
    this.game.onUpdate((payload) => {
      this.pendingCues.push(payload);
    });

    this.game.start();
    this.flush();
    this.#runBots();
    return { ok: true };
  }

  /** Applies a player's answer to the engine's pending request. */
  submit(clientId, response) {
    if (!this.game) return { ok: false, error: 'no game in progress' };
    const seat = this.seatOf(clientId);
    if (seat === null) return { ok: false, error: 'spectators cannot act' };
    const playerId = this.playerIdForSeat(seat);

    const pending = this.game.request;
    if (!pending) return { ok: false, error: 'the engine is not waiting for input' };
    if (pending.player !== playerId) {
      return { ok: false, error: `waiting on ${this.game.player(pending.player)?.name ?? pending.player}` };
    }

    const result = this.game.submit(playerId, response);
    this.flush();
    this.#runBots();
    return result;
  }

  /** A player's own priority stops; everyone sets their own. */
  setStops(clientId, keys) {
    const seat = this.seatOf(clientId);
    if (seat === null) return { ok: false, error: 'take a seat first' };
    this.stopsBySeat[seat] = Array.isArray(keys) ? keys.slice(0, 32) : [];
    if (this.game) {
      this.game.setStops(this.playerIdForSeat(seat), this.stopsBySeat[seat]);
      this.flush();
    }
    return { ok: true, stops: this.stopsBySeat[seat] };
  }

  /**
   * Answers for every bot the engine is currently waiting on.
   *
   * Runs on a short timer rather than in a tight loop so a human can watch the
   * board move, and so a bug in bot logic can't lock up the request handler.
   */
  #runBots(depth = 0) {
    if (!this.game || this.game.finished || depth > 400) return;
    const pending = this.game.request;
    if (!pending || !this.isBotPlayer(pending.player)) return;

    clearTimeout(this.#botTimer);
    this.#botTimer = setTimeout(() => {
      // The board may have moved on while the timer was pending.
      const request = this.game?.request;
      if (!request || !this.isBotPlayer(request.player)) return;

      const response = botRespond(this.game.requestView(request), this.game);
      const result = this.game.submit(request.player, response);
      if (!result.ok) {
        // Never let a bad bot answer stall the table: pass instead.
        this.game.warn(`bot answer rejected (${request.kind}): ${result.error}`);
        this.game.submit(request.player, { type: 'pass' });
      }
      this.flush();
      this.#runBots(depth + 1);
    }, this.botDelayMs);
  }

  #botTimer = null;

  concede(clientId) {
    if (!this.game) return { ok: false, error: 'no game in progress' };
    const seat = this.seatOf(clientId);
    if (seat === null) return { ok: false, error: 'spectators cannot concede' };
    this.game.concede(this.playerIdForSeat(seat));
    // Conceding can unblock the engine if it was waiting on that player.
    if (this.game.request && this.game.request.player === this.playerIdForSeat(seat)) {
      this.game.submit(this.playerIdForSeat(seat), { type: 'pass' });
    }
    this.flush();
    return { ok: true };
  }

  reset(clientId) {
    if (this.seatOf(clientId) === null && this.clients.size > 1) {
      return { ok: false, error: 'take a seat first' };
    }
    clearTimeout(this.#botTimer);
    this.game = null;
    this.gameSeed = Math.floor(Math.random() * 1e9);
    this.pendingCues = [];
    for (const seat of this.seats) seat.ready = Boolean(seat.deck);
    this.broadcastLobby();
    return { ok: true };
  }

  // ------------------------------------------------------------ broadcast ---

  lobbyState(forClientId = null) {
    return {
      code: this.code,
      started: Boolean(this.game),
      host: this.hostClientId,
      youAreHost: forClientId === this.hostClientId,
      yourSeat: forClientId !== null ? this.seatOf(forClientId) : null,
      youAreSeated: forClientId !== null && this.seatOf(forClientId) !== null,
      freeSeats: this.seats.filter((s) => !s.clientId).length,
      settings: this.settings,
      canStart: this.canStart(),
      spectators: [...this.clients.values()].filter((c) => c.seat === null).length,
      seats: this.seats.map((s) => ({
        index: s.index,
        name: s.name,
        taken: Boolean(s.clientId) || s.isBot,
        isBot: s.isBot,
        connected: s.connected,
        ready: s.ready,
        hasDeck: Boolean(s.deck),
        deck: s.deckReport
          ? {
              name: s.deckReport.name,
              commanders: s.deckReport.commanders,
              cardCount: s.deckReport.cardCount,
              colorIdentity: s.deckReport.colorIdentity,
              coverage: {
                total: s.deckReport.coverage.total,
                automatic: s.deckReport.coverage.automatic,
                manual: s.deckReport.coverage.manual,
              },
              issueCount: s.deckReport.issues.length,
              errorCount: s.deckReport.errors.length,
            }
          : null,
      })),
    };
  }

  broadcastLobby() {
    for (const client of this.clients.values()) {
      client.send({ t: 'lobby', state: this.lobbyState(client.id) });
    }
  }

  /** Sends every client its own view of the game, plus any queued cues. */
  flush() {
    if (!this.game) {
      this.broadcastLobby();
      return;
    }
    const cues = this.pendingCues;
    this.pendingCues = [];

    for (const client of this.clients.values()) {
      const seat = client.seat;
      // Spectators watch from a seat-less perspective: nobody's hand.
      const playerId = seat === null ? '__spectator__' : this.playerIdForSeat(seat);
      client.send({
        t: 'state',
        view: this.game.view(playerId),
        cues,
        lobby: this.lobbyState(client.id),
      });
    }
  }

  postChat(clientId, text) {
    const client = this.clients.get(clientId);
    if (!client) return;
    const clean = String(text ?? '').slice(0, 300).trim();
    if (!clean) return;
    const entry = { from: client.name, text: clean, at: this.chat.length + 1 };
    this.chat.push(entry);
    if (this.chat.length > 200) this.chat.shift();
    for (const c of this.clients.values()) c.send({ t: 'chat', entry });
  }

  /** The whole chat log, for a client that just connected. */
  chatHistory() {
    return this.chat.slice(-50);
  }
}

export { Req, MAX_SEATS };
