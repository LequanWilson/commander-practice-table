/**
 * Application glue: the socket, the lobby, and the render loop.
 *
 * The render loop is deliberately simple. The server sends a complete per-player
 * view on every change; we snapshot card positions, rebuild the board, then let
 * FLIP animate the difference. That means no zone-specific animation code and
 * no chance of the view drifting out of sync with the server's authority.
 */

import { renderTable } from './render.js';
import { renderCard, previewText, imageUrl } from './cards.js';
import { showPrompt } from './prompts.js';
import * as animate from './animate.js';

// ------------------------------------------------------------------ state ---

const state = {
  socket: null,
  clientId: null,
  seat: null,
  token: localStorage.getItem('cgm.token'),
  name: localStorage.getItem('cgm.name') ?? '',
  lobby: null,
  view: null,
  /** Selection hints returned by the active prompt renderer. */
  selection: {},
  hovered: null,
  connected: false,
  reconnectDelay: 500,
};

const $ = (id) => document.getElementById(id);

// ----------------------------------------------------------------- socket ---

function connect() {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(`${protocol}//${location.host}`);
  state.socket = socket;

  socket.addEventListener('open', () => {
    state.connected = true;
    state.reconnectDelay = 500;
    setStatus('connected', 'is-ok');
    if (state.name) send({ t: 'setName', name: state.name });
    // Reclaim our seat after a refresh.
    if (state.token) send({ t: 'takeSeat', seat: state.seat ?? 0, token: state.token, name: state.name });
  });

  socket.addEventListener('message', (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    handle(msg);
  });

  socket.addEventListener('close', () => {
    state.connected = false;
    setStatus('disconnected — retrying…', 'is-bad');
    setTimeout(connect, state.reconnectDelay);
    state.reconnectDelay = Math.min(8000, state.reconnectDelay * 1.8);
  });

  socket.addEventListener('error', () => setStatus('connection error', 'is-bad'));
}

function send(payload) {
  if (state.socket?.readyState === WebSocket.OPEN) {
    state.socket.send(JSON.stringify(payload));
  }
}

function handle(msg) {
  switch (msg.t) {
    case 'welcome':
      state.clientId = msg.clientId;
      state.lobby = msg.lobby;
      setStatus(`connected · ${msg.cards.toLocaleString()} cards loaded`, 'is-ok');
      renderLobby();
      for (const entry of msg.chat ?? []) appendChat(entry);
      break;

    case 'lobby':
      state.lobby = msg.state;
      state.seat = msg.state.yourSeat;
      renderLobby();
      break;

    case 'seated':
      state.seat = msg.seat;
      state.token = msg.token;
      localStorage.setItem('cgm.token', msg.token);
      break;

    case 'deckReport':
      renderDeckReport(msg.report);
      break;

    case 'state':
      if (msg.lobby) {
        state.lobby = msg.lobby;
        state.seat = msg.lobby.yourSeat;
      }
      applyView(msg.view, msg.cues ?? []);
      break;

    case 'stops':
      if (state.view) {
        state.view.stops = msg.keys;
        renderTable(state.view, renderContext());
      }
      break;

    case 'chat':
      appendChat(msg.entry);
      break;

    case 'error':
      toast(msg.message);
      // Deck problems belong next to the deck box, not only in a toast that
      // fades before you look up.
      if (msg.context === 'loadDeck' || msg.context === 'start') {
        $('start-hint').textContent = msg.message;
      }
      break;

    case 'pong':
      break;

    default:
      break;
  }
}

// ------------------------------------------------------------------ lobby ---

function setStatus(text, cls = '') {
  const el = $('lobby-status');
  el.textContent = text;
  el.className = `lobby__status ${cls}`.trim();
}

function renderLobby() {
  const lobby = state.lobby;
  if (!lobby) return;

  // Once the game starts, the lobby gives way to the table.
  $('lobby').classList.toggle('hidden', lobby.started);
  $('table').classList.toggle('hidden', !lobby.started);
  if (lobby.started) return;

  const list = $('seat-list');
  list.replaceChildren(
    ...lobby.seats.map((seat) => {
      const row = document.createElement('div');
      row.className = 'seat';
      if (seat.index === lobby.yourSeat) row.classList.add('is-you');

      const num = document.createElement('span');
      num.className = 'seat__num';
      num.textContent = seat.index + 1;

      const info = document.createElement('div');
      info.className = 'seat__info';
      const name = document.createElement('div');
      name.className = 'seat__name';
      name.textContent = seat.taken ? seat.name : 'Empty';
      const deck = document.createElement('div');
      deck.className = 'seat__deck';
      if (seat.isBot) {
        deck.textContent = `${seat.deck?.commanders.join(' & ') ?? ''} · plays lands, never attacks or blocks`;
      } else if (seat.deck) {
        deck.textContent = `${seat.deck.commanders.join(' & ') || 'no commander'} · ${
          seat.deck.cardCount
        } cards · ${seat.deck.coverage.automatic}/${seat.deck.coverage.total} automatic`;
      } else {
        deck.textContent = seat.taken ? 'no deck loaded — paste a list on the right' : '';
      }
      info.append(name, deck);

      const badge = document.createElement('span');
      badge.className = `seat__badge ${seat.ready ? 'is-ready' : ''}`.trim();
      if (seat.isBot) badge.textContent = 'practice';
      else badge.textContent = seat.ready ? 'ready' : seat.taken ? 'no deck' : 'open';

      row.append(num, info, badge);

      const buttons = document.createElement('div');
      buttons.className = 'seat__buttons';

      const sitHere = () => send({ t: 'takeSeat', seat: seat.index, name: state.name });

      if (!seat.taken) {
        if (lobby.yourSeat === null) {
          buttons.append(seatButton('Sit here', 'btn btn--small btn--primary', sitHere));
        }
        // Any empty seat can be filled with a practice opponent, which is how
        // you get a game going on your own.
        buttons.append(
          seatButton('Add opponent', 'btn btn--small btn--ghost', () =>
            send({ t: 'addBot', seat: seat.index })
          )
        );
      } else if (seat.isBot) {
        // A goldfish never blocks a human out of the table.
        if (lobby.yourSeat === null) {
          buttons.append(seatButton('Sit here', 'btn btn--small btn--primary', sitHere));
        }
        buttons.append(
          seatButton('Remove', 'btn btn--small btn--ghost', () =>
            send({ t: 'removeBot', seat: seat.index })
          )
        );
      } else if (seat.index === lobby.yourSeat) {
        buttons.append(
          seatButton('Stand up', 'btn btn--small btn--ghost', () => {
            localStorage.removeItem('cgm.token');
            state.token = null;
            send({ t: 'leaveSeat' });
          })
        );
      }

      if (buttons.childElementCount) row.append(buttons);
      return row;
    })
  );

  const fullControl = $('full-control');
  fullControl.checked = lobby.settings?.autoPass === false;
  fullControl.disabled = !lobby.youAreHost;

  // The deck box is useless until you have a seat to attach it to, so say so
  // rather than letting Load deck fail silently.
  const seated = lobby.yourSeat !== null;
  $('deck-input').disabled = !seated;
  $('load-deck').disabled = !seated;
  $('load-example').disabled = !seated;
  $('deck-gate').classList.toggle('hidden', seated);

  $('start-game').disabled = !(seated && lobby.canStart.ok);
  if (!seated) {
    $('start-hint').textContent =
      lobby.freeSeats > 0
        ? 'Take a seat to play — click "Sit here".'
        : 'Every seat is taken. Click "Sit here" on a practice opponent to take its place.';
  } else if (lobby.canStart.ok) {
    $('start-hint').textContent = lobby.canStart.solo
      ? 'Ready — this will be a solo goldfish. Add an opponent if you want something to attack.'
      : 'Everyone is ready.';
  } else {
    $('start-hint').textContent = lobby.canStart.error;
  }
  $('reset-table').classList.toggle('hidden', !seated);
}

function seatButton(label, className, onClick) {
  const btn = document.createElement('button');
  btn.className = className;
  btn.textContent = label;
  btn.addEventListener('click', onClick);
  return btn;
}

function renderDeckReport(report) {
  const box = $('deck-report');
  box.replaceChildren();

  const rows = [
    ['Commander', report.commanders.join(' & ') || '— none found —'],
    ['Cards', String(report.cardCount)],
    ['Color identity', report.colorIdentity.join('') || 'colorless'],
  ];
  for (const [label, value] of rows) {
    const row = document.createElement('div');
    row.className = 'deck-report__row';
    const l = document.createElement('span');
    l.textContent = label;
    const v = document.createElement('strong');
    v.textContent = value;
    row.append(l, v);
    box.append(row);
  }

  const { automatic, total, manual } = report.coverage;
  const bar = document.createElement('div');
  bar.className = 'deck-report__bar';
  const fill = document.createElement('span');
  fill.style.width = `${total ? (100 * automatic) / total : 0}%`;
  bar.append(fill);
  box.append(bar);

  const summary = document.createElement('div');
  summary.textContent = `${automatic} of ${total} cards play themselves; ${manual} will ask you to apply an effect by hand.`;
  box.append(summary);

  if (report.errors.length) {
    const h = document.createElement('div');
    h.className = 'deck-report__error';
    h.textContent = `${report.errors.length} line(s) could not be read:`;
    const ul = document.createElement('ul');
    ul.className = 'deck-report__list';
    for (const e of report.errors.slice(0, 25)) {
      const li = document.createElement('li');
      li.textContent = `line ${e.line}: ${e.text} (${e.reason})`;
      ul.append(li);
    }
    box.append(h, ul);
  }

  for (const warning of report.warnings) {
    const el = document.createElement('div');
    el.className = 'deck-report__issue';
    el.textContent = warning;
    box.append(el);
  }

  if (report.issues.length) {
    const h = document.createElement('div');
    h.className = 'deck-report__issue';
    h.textContent = 'Format notes (you can still play):';
    const ul = document.createElement('ul');
    ul.className = 'deck-report__list';
    for (const issue of report.issues.slice(0, 25)) {
      const li = document.createElement('li');
      li.textContent = issue;
      ul.append(li);
    }
    box.append(h, ul);
  }

  if (report.coverage.needsHelp.length) {
    const details = document.createElement('details');
    const sum = document.createElement('summary');
    sum.textContent = `${report.coverage.needsHelp.length} cards will prompt you`;
    sum.style.cursor = 'pointer';
    sum.style.marginTop = '8px';
    const ul = document.createElement('ul');
    ul.className = 'deck-report__list';
    for (const card of report.coverage.needsHelp) {
      const li = document.createElement('li');
      li.textContent = `${card.copies}x ${card.name}`;
      ul.append(li);
    }
    details.append(sum, ul);
    box.append(details);
  }
}

// -------------------------------------------------------------- game view ---

/** Applies a new server view: snapshot, render, animate, prompt. */
function applyView(view, cues) {
  const previous = state.view;
  state.view = view;

  $('lobby').classList.add('hidden');
  $('table').classList.remove('hidden');

  // 1. Where is every card right now?
  const before = animate.snapshotPositions();

  // 2. Rebuild the board. The prompt renderer tells us what should light up, so
  //    we run it first (against the new view) and feed its hints into render.
  state.selection = showPrompt(view.request, promptApi());
  renderTable(view, renderContext());

  // 3. Animate what moved. Cards that appeared from a hidden zone fly out of
  //    the pile they came from.
  const origins = originsForNewCards(previous, view);
  animate.playFlip(before, { origins });

  // 4. Effect flourishes, after the layout has settled.
  requestAnimationFrame(() => {
    for (const cue of cues) animate.playCue(cue, view);
    drawCombatArrows();
  });

  renderLog(view);
  renderHoverPreview();
}

/**
 * For each card that is newly visible, the pile it most likely came from, so
 * a draw flies out of the library rather than fading in place.
 */
function originsForNewCards(previous, view) {
  const origins = new Map();
  if (!previous) return origins;

  for (const [id, obj] of Object.entries(view.objects)) {
    if (obj.hidden) continue;
    const old = previous.objects[id];
    const wasVisible = old && !old.hidden;
    if (wasVisible) continue;

    // A card appearing in hand came off the top of that player's library.
    const inHand = Object.entries(view.zones.hands).find(([, ids]) => ids.includes(id));
    if (inHand) {
      const rect = rectOf(`#library-${inHand[0]}`);
      if (rect) origins.set(id, rect);
      continue;
    }
    // Anything else new on the battlefield (a token, a reanimated creature)
    // grows in place; the token_created cue handles that.
  }
  return origins;
}

function rectOf(selector) {
  const el = document.querySelector(selector);
  return el ? el.getBoundingClientRect() : null;
}

/** Handlers and selection hints handed to the board renderer. */
function renderContext() {
  const selection = state.selection ?? {};
  return {
    ...selection,
    // Used to dim cards you can't act on, but only while you actually hold
    // priority -- dimming everything on an opponent's turn would be noise.
    holdingPriority: state.view?.request?.kind === 'priority',
    onHover: (obj) => {
      state.hovered = obj;
      renderHoverPreview();
    },
    onViewZone: (zone, playerId) => openZoneViewer(zone, playerId),
    onToggleStop: (key) => {
      const stops = new Set(state.view?.stops ?? []);
      if (stops.has(key)) stops.delete(key);
      else stops.add(key);
      send({ t: 'stops', keys: [...stops] });
    },
  };
}

/** The API the prompt renderers use to talk back. */
function promptApi() {
  return {
    get view() {
      return state.view;
    },
    respond(response) {
      send({ t: 'action', response });
      // Clear the prompt immediately so a double-click can't double-submit.
      $('prompt').classList.add('is-waiting');
      $('prompt-title').textContent = 'Sending…';
      $('prompt-actions').replaceChildren();
    },
    concede() {
      if (confirm('Concede this game?')) send({ t: 'concede' });
    },
    hoverObject(id) {
      state.hovered = id ? state.view.objects[id] : null;
      renderHoverPreview();
    },
    /** Re-run the prompt and board with the current selection. */
    refreshSelection() {
      renderTable(state.view, renderContext());
      drawCombatArrows();
    },
    rerender() {
      applyView(state.view, []);
    },
  };
}

// ------------------------------------------------------------------ arrows ---

function drawCombatArrows() {
  const view = state.view;
  if (!view) return;
  const links = [];

  // Live combat, from the engine's own state.
  const combat = view.combat;
  if (combat) {
    for (const [attackerId, info] of Object.entries(combat.attackers ?? {})) {
      const to =
        info.defenderType === 'player'
          ? `.nameplate[data-player="${info.defender}"]`
          : `.card[data-id="${info.defender}"]`;
      links.push({ from: `.card[data-id="${attackerId}"]`, to, kind: 'attack' });
    }
    for (const [blockerId, attackerIds] of Object.entries(combat.blockers ?? {})) {
      for (const attackerId of attackerIds) {
        links.push({
          from: `.card[data-id="${blockerId}"]`,
          to: `.card[data-id="${attackerId}"]`,
          kind: 'block',
        });
      }
    }
  }

  // Arrows for what's on the stack.
  for (const obj of view.stack) {
    for (const target of obj.targets ?? []) {
      const to =
        target.type === 'player'
          ? `.nameplate[data-player="${target.id}"]`
          : `.card[data-id="${target.id}"]`;
      links.push({ from: `.stack__item[data-stack-id="${obj.id}"]`, to, kind: 'target' });
    }
  }

  // Arrows for choices in progress (declaring attackers/blockers, targeting).
  const sel = state.selection ?? {};
  if (sel.attackLinks) links.push(...sel.attackLinks());
  if (sel.blockLinks) links.push(...sel.blockLinks());
  if (sel.arrowsFrom && sel.getChosen) {
    for (const target of sel.getChosen()) {
      const to =
        target.type === 'player'
          ? `.nameplate[data-player="${target.id}"]`
          : `.card[data-id="${target.id}"]`;
      links.push({ from: `.card[data-id="${sel.arrowsFrom}"]`, to, kind: 'target' });
    }
  }

  animate.drawArrows(links);
}

// ----------------------------------------------------------------- preview ---

function renderHoverPreview() {
  const preview = $('preview');
  const obj = state.hovered;
  if (!obj || obj.hidden) {
    preview.classList.add('hidden');
    return;
  }
  preview.classList.remove('hidden');
  const img = $('preview-img');
  const url = imageUrl(obj, 'normal');
  if (url && img.src !== url) img.src = url;
  img.classList.toggle('hidden', !url);

  const text = $('preview-text');
  text.replaceChildren();
  const body = document.createElement('div');
  body.textContent = previewText(obj);
  text.append(body);

  // Flag any text the engine can't run, so nobody is surprised mid-resolution.
  if (obj.unscripted?.length) {
    const warn = document.createElement('div');
    warn.style.marginTop = '6px';
    warn.style.color = 'var(--gold)';
    warn.textContent = `Resolves by hand: ${obj.unscripted.join(' / ')}`;
    text.append(warn);
  }
}

// --------------------------------------------------------------- zone view ---

function openZoneViewer(zone, playerId) {
  const view = state.view;
  const viewer = $('zone-viewer');
  const player = view.players.find((p) => p.id === playerId);

  const idsByZone = {
    graveyard: view.zones.graveyards[playerId] ?? [],
    exile: view.zones.exiles[playerId] ?? [],
    command: view.zones.commands[playerId] ?? [],
    library: [],
  };
  const ids = idsByZone[zone] ?? [];

  $('zone-viewer-title').textContent =
    zone === 'library'
      ? `${player.name}'s library — ${player.librarySize} cards (hidden)`
      : `${player.name}'s ${zone} — ${ids.length} cards`;

  const body = $('zone-viewer-body');
  body.replaceChildren();
  if (ids.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'zone-viewer__empty';
    empty.textContent = zone === 'library' ? 'A library is not something you get to look at.' : 'Empty.';
    body.append(empty);
  } else {
    for (const id of ids) {
      const obj = view.objects[id];
      const el = renderCard(obj, { context: 'pile' });
      el.addEventListener('mouseenter', () => {
        state.hovered = obj;
        renderHoverPreview();
      });
      body.append(el);
    }
  }
  viewer.classList.remove('hidden');
}

$('zone-viewer-close').addEventListener('click', () => $('zone-viewer').classList.add('hidden'));

// --------------------------------------------------------------- log & chat ---

let lastLogIndex = 0;

function renderLog(view) {
  const pane = $('log-pane');
  const entries = view.log ?? [];
  // The view carries a rolling window; only append what's new.
  const fresh = entries.filter((e) => e.n > lastLogIndex);
  if (fresh.length === 0 && pane.childElementCount > 0) return;
  if (pane.childElementCount === 0) {
    for (const entry of entries) pane.append(logLine(entry));
  } else {
    for (const entry of fresh) pane.append(logLine(entry));
  }
  lastLogIndex = entries.length ? entries[entries.length - 1].n : lastLogIndex;
  pane.scrollTop = pane.scrollHeight;
  // Keep the DOM from growing without bound over a long game.
  while (pane.childElementCount > 400) pane.firstElementChild.remove();
}

function logLine(entry) {
  const el = document.createElement('div');
  el.className = `log-line ${entry.marker === 'turn' ? 'log-line--turn' : ''}`.trim();
  el.textContent = entry.text;
  return el;
}

function appendChat(entry) {
  const list = $('chat-list');
  const el = document.createElement('div');
  el.className = 'chat__line';
  const from = document.createElement('span');
  from.className = 'chat__from';
  from.textContent = `${entry.from}: `;
  el.append(from, document.createTextNode(entry.text));
  list.append(el);
  list.scrollTop = list.scrollHeight;
}

// ------------------------------------------------------------------- toast ---

let toastTimer = null;

function toast(message, kind = '') {
  const el = $('toast');
  el.textContent = message;
  el.className = `toast ${kind}`.trim();
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 5000);
}

// ------------------------------------------------------------------- wiring ---

$('player-name').value = state.name;
$('player-name').addEventListener('change', (e) => {
  state.name = e.target.value.trim();
  localStorage.setItem('cgm.name', state.name);
  send({ t: 'setName', name: state.name });
});

$('load-deck').addEventListener('click', () => {
  if (state.lobby && state.lobby.yourSeat === null) return toast('Take a seat first.');
  const text = $('deck-input').value;
  if (!text.trim()) return toast('Paste a decklist first, or press "Use example deck".');
  send({ t: 'loadDeck', text });
});

$('load-example').addEventListener('click', async () => {
  try {
    const res = await fetch('/example-deck.txt');
    if (!res.ok) throw new Error('no example deck on the server');
    const text = await res.text();
    $('deck-input').value = text;
    send({ t: 'loadDeck', text });
  } catch (err) {
    toast(err.message);
  }
});

$('full-control').addEventListener('change', (e) => {
  // "Full control" means the engine stops auto-passing empty priority windows.
  send({ t: 'setting', key: 'autoPass', value: !e.target.checked });
});

$('start-game').addEventListener('click', () => send({ t: 'start' }));
$('reset-table').addEventListener('click', () => {
  if (confirm('Reset the table and return everyone to the lobby?')) send({ t: 'reset' });
});

$('chat-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $('chat-input');
  if (!input.value.trim()) return;
  send({ t: 'chat', text: input.value });
  input.value = '';
});

for (const tab of document.querySelectorAll('.side__tab')) {
  tab.addEventListener('click', () => {
    for (const t of document.querySelectorAll('.side__tab')) t.classList.toggle('is-active', t === tab);
    $('log-pane').classList.toggle('hidden', tab.dataset.tab !== 'log');
    $('chat-pane').classList.toggle('hidden', tab.dataset.tab !== 'chat');
  });
}

$('side-collapse').addEventListener('click', () => {
  const collapsed = $('side').classList.toggle('is-collapsed');
  // Reclaim the space the panel was reserving on the table.
  $('table').classList.toggle('side-collapsed', collapsed);
  if (state.view) {
    renderTable(state.view, renderContext());
    drawCombatArrows();
  }
});

// Keyboard: space passes priority, escape closes overlays.
window.addEventListener('keydown', (e) => {
  if (e.target.matches('input, textarea')) return;
  if (e.key === 'Escape') {
    $('zone-viewer').classList.add('hidden');
    return;
  }
  if (e.key === ' ' && state.selection?.hotkeys?.[' ']) {
    e.preventDefault();
    state.selection.hotkeys[' ']();
  }
});

// Redraw arrows when the window resizes, since they're absolutely positioned.
let resizeTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (state.view) {
      renderTable(state.view, renderContext());
      drawCombatArrows();
    }
  }, 120);
});

connect();
