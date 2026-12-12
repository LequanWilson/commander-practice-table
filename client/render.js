/**
 * Board rendering.
 *
 * Each player gets a strip: nameplate on the left, two battlefield rows in the
 * middle (creatures in front, lands and other permanents behind), and the
 * library / graveyard / exile / command piles on the right -- the same reading
 * order Arena uses. Your own strip sits at the bottom with your hand fanned
 * beneath it.
 */

import { renderCard, sortPermanents, isBackRow } from './cards.js';
import { rollNumber } from './animate.js';

/**
 * Last rendered life total per player, so a change can be tweened rather than
 * snapping. Arena rolls the number and flashes it; so do we.
 */
const lastLife = new Map();
let lastRevision = -1;

const PHASES = [
  { key: 'untap', label: 'Untap', steps: ['untap'] },
  { key: 'upkeep', label: 'Upkeep', steps: ['upkeep'] },
  { key: 'draw', label: 'Draw', steps: ['draw'] },
  { key: 'main1', label: 'Main 1', phases: ['precombat_main'] },
  { key: 'combat', label: 'Combat', phases: ['combat'] },
  { key: 'main2', label: 'Main 2', phases: ['postcombat_main'] },
  { key: 'end', label: 'End', phases: ['ending'] },
];

const STEP_LABELS = {
  untap: 'Untap',
  upkeep: 'Upkeep',
  draw: 'Draw',
  main: 'Main phase',
  begin_combat: 'Beginning of combat',
  declare_attackers: 'Declare attackers',
  declare_blockers: 'Declare blockers',
  first_strike_damage: 'First-strike damage',
  combat_damage: 'Combat damage',
  end_of_combat: 'End of combat',
  end: 'End step',
  cleanup: 'Cleanup',
};

/**
 * Renders every board.
 * @param {object} view the game view
 * @param {object} ctx rendering context (handlers, selection state)
 */
export function renderTable(view, ctx) {
  const meId = view.me;
  // The revision counter only ever climbs within a game, so a lower one means
  // the table was reset and last game's life totals should be forgotten.
  if (view.revision < lastRevision) lastLife.clear();
  lastRevision = view.revision;

  const order = seatingOrder(view, meId);

  // Opponents, in turn order starting after you.
  const opponents = document.getElementById('opponents');
  opponents.replaceChildren(
    ...order.opponents.map((playerId) => renderBoard(view, playerId, ctx, { isSelf: false }))
  );

  // Your strip plus your hand.
  const me = document.getElementById('me');
  const children = [];
  if (order.self) {
    children.push(renderBoard(view, order.self, ctx, { isSelf: true }));
    children.push(renderHand(view, order.self, ctx));
  }
  me.replaceChildren(...children);

  renderPhaseBar(view, ctx);
  renderStack(view, ctx);
}

/**
 * Turn order rotated so you are last (bottom of the screen) and the player
 * whose turn comes after you is on top.
 */
function seatingOrder(view, meId) {
  const order = view.turnOrder.length ? view.turnOrder : view.players.map((p) => p.id);
  const self = order.includes(meId) ? meId : null;
  if (!self) return { self: null, opponents: order };
  const i = order.indexOf(self);
  const rotated = [...order.slice(i + 1), ...order.slice(0, i)];
  return { self, opponents: rotated };
}

function renderBoard(view, playerId, ctx, { isSelf }) {
  const player = view.players.find((p) => p.id === playerId);
  const board = document.createElement('div');
  board.className = 'board';
  board.dataset.player = playerId;
  if (view.activePlayer === playerId) board.classList.add('is-active');
  if (view.priorityPlayer === playerId) board.classList.add('has-priority');
  if (player?.hasLost) board.classList.add('is-dead');

  board.append(renderNameplate(view, player, ctx, { isSelf }));
  board.append(renderRows(view, playerId, ctx));
  board.append(renderPiles(view, player, ctx, { isSelf }));
  return board;
}

// ------------------------------------------------------------- nameplate ---

function renderNameplate(view, player, ctx, { isSelf }) {
  const plate = document.createElement('div');
  plate.className = 'nameplate';
  plate.dataset.player = player.id;

  if (ctx.targetablePlayers?.has(player.id)) {
    plate.classList.add('is-targetable');
    plate.addEventListener('click', () => ctx.onTargetPlayer?.(player.id));
  } else if (ctx.attackablePlayers?.has(player.id)) {
    plate.classList.add('is-targetable');
    plate.addEventListener('click', () => ctx.onPickDefender?.(player.id));
  }

  const top = document.createElement('div');
  top.className = 'nameplate__top';

  const name = document.createElement('span');
  name.className = 'nameplate__name';
  name.textContent = isSelf ? `${player.name} (you)` : player.name;
  top.append(name);

  const life = document.createElement('span');
  life.className = 'nameplate__life';
  if (player.life <= 10) life.classList.add('is-low');

  const previous = lastLife.get(player.id);
  if (previous !== undefined && previous !== player.life) {
    // Count from the old value to the new one, and flash the direction.
    life.textContent = previous;
    life.classList.add(player.life > previous ? 'is-gaining' : 'is-losing');
    rollNumber(life, previous, player.life);
  } else {
    life.textContent = player.life;
  }
  lastLife.set(player.id, player.life);

  top.append(life);
  plate.append(top);

  const meta = document.createElement('div');
  meta.className = 'nameplate__meta';

  // Floating mana.
  if (player.manaPool.length) {
    const pool = document.createElement('div');
    pool.className = 'mana-pool';
    for (const mana of player.manaPool) {
      const pip = document.createElement('span');
      pip.className = `pip pip--${mana.color}`;
      pip.textContent = mana.color;
      pip.title = mana.restricted ? 'restricted mana' : 'floating mana';
      pool.append(pip);
    }
    meta.append(pool);
  }

  meta.append(chip(`${player.handSize} in hand`));
  meta.append(chip(`${player.librarySize} left`, player.librarySize <= 5 ? 'is-danger' : ''));

  if (player.poison > 0) meta.append(chip(`${player.poison} poison`, player.poison >= 7 ? 'is-danger' : 'is-warn'));
  for (const [kind, n] of Object.entries(player.counters ?? {})) {
    if (n > 0) meta.append(chip(`${n} ${kind}`));
  }

  // Commander damage taken, which decides a lot of Commander games.
  const cmdDamage = Object.entries(player.commanderDamage ?? {}).filter(([, n]) => n > 0);
  for (const [commanderId, n] of cmdDamage) {
    const source = view.objects[commanderId];
    const label = `${n} from ${source?.name ?? 'commander'}`;
    meta.append(chip(label, n >= 16 ? 'is-danger' : 'is-warn'));
  }

  if (player.landsPerTurn > 1) meta.append(chip(`${player.landsPlayedThisTurn}/${player.landsPerTurn} lands`));
  if (player.hasLost) meta.append(chip(player.lossReason ?? 'out', 'is-danger'));

  plate.append(meta);
  return plate;
}

function chip(text, extra = '') {
  const el = document.createElement('span');
  el.className = `chip ${extra}`.trim();
  el.textContent = text;
  return el;
}

// ---------------------------------------------------------- battlefield ---

function renderRows(view, playerId, ctx) {
  const wrap = document.createElement('div');
  wrap.className = 'rows';

  const permanents = view.zones.battlefield
    .map((id) => view.objects[id])
    .filter((obj) => obj && obj.controller === playerId);

  const front = sortPermanents(permanents.filter((o) => !isBackRow(o)));
  const back = sortPermanents(permanents.filter(isBackRow));

  wrap.append(renderRow(front, ctx, 'row--creatures', 'no creatures'));
  wrap.append(renderRow(back, ctx, 'row--lands', 'no lands'));
  return wrap;
}

function renderRow(objects, ctx, extraClass, emptyLabel) {
  const row = document.createElement('div');
  row.className = `row ${extraClass}`;
  if (objects.length === 0) {
    const empty = document.createElement('span');
    empty.className = 'row__empty';
    empty.textContent = emptyLabel;
    row.append(empty);
    return row;
  }
  for (const obj of objects) {
    row.append(wireCard(renderCard(obj, { context: 'battlefield' }), obj, ctx));
  }
  return row;
}

/**
 * Attaches hover/click behaviour and the selection classes that reflect what
 * the current prompt is asking for.
 */
function wireCard(el, obj, ctx) {
  el.addEventListener('mouseenter', () => ctx.onHover?.(obj));
  el.addEventListener('mouseleave', () => ctx.onHover?.(null));

  // Creatures in combat step out of the line, toward whoever they're fighting.
  // Your own board is at the bottom of the screen, so "forward" is up.
  if (obj.attacking) el.classList.add('is-staged-attack');
  else if (obj.blocking?.length) el.classList.add('is-staged-block');

  if (ctx.targetableObjects?.has(obj.id)) {
    el.classList.add('is-targetable');
    el.addEventListener('click', (ev) => {
      ev.stopPropagation();
      ctx.onTargetObject?.(obj.id);
    });
  } else if (ctx.selectableObjects?.has(obj.id)) {
    el.classList.add('is-targetable');
    el.addEventListener('click', (ev) => {
      ev.stopPropagation();
      ctx.onSelectObject?.(obj.id);
    });
  } else if (ctx.playableObjects?.has(obj.id)) {
    el.classList.add('is-playable');
    el.addEventListener('click', (ev) => {
      ev.stopPropagation();
      ctx.onActivate?.(obj.id);
    });
  } else if (ctx.dimUnselectable) {
    el.classList.add('is-dimmed');
  }

  if (ctx.chosen?.has(obj.id)) el.classList.add('is-selected');
  return el;
}

// ------------------------------------------------------------------ piles ---

function renderPiles(view, player, ctx, { isSelf }) {
  const piles = document.createElement('div');
  piles.className = 'piles';

  piles.append(
    pile('Library', player.librarySize, `library-${player.id}`, () =>
      ctx.onViewZone?.('library', player.id)
    )
  );
  piles.append(
    pile('Grave', player.graveyardSize, `graveyard-${player.id}`, () =>
      ctx.onViewZone?.('graveyard', player.id)
    )
  );
  piles.append(
    pile('Exile', player.exileSize, `exile-${player.id}`, () => ctx.onViewZone?.('exile', player.id))
  );

  // The command zone shows the commander's art, since it matters constantly.
  const commandIds = view.zones.commands[player.id] ?? [];
  const commandPile = pile('Cmd', commandIds.length, `command-${player.id}`, () =>
    ctx.onViewZone?.('command', player.id)
  );
  if (commandIds.length) {
    const commander = view.objects[commandIds[0]];
    if (commander && !commander.hidden) {
      commandPile.title = `${commander.name}${
        player.commanderTax?.[commander.id] ? ` (tax +{${player.commanderTax[commander.id]}})` : ''
      }`;
    }
  }
  piles.append(commandPile);

  void isSelf;
  return piles;
}

function pile(label, count, id, onClick) {
  const el = document.createElement('div');
  el.className = 'pile';
  el.id = id;
  el.addEventListener('click', onClick);
  const n = document.createElement('span');
  n.className = 'pile__count';
  n.textContent = count;
  const l = document.createElement('span');
  l.className = 'pile__label';
  l.textContent = label;
  el.append(n, l);
  return el;
}

// ------------------------------------------------------------------- hand ---

function renderHand(view, playerId, ctx) {
  const hand = document.createElement('div');
  hand.className = 'hand';

  const ids = view.zones.hands[playerId] ?? [];
  const cards = ids.map((id) => view.objects[id]).filter(Boolean);
  const n = cards.length;

  cards.forEach((obj, i) => {
    const el = renderCard(obj, { context: 'hand' });
    // Fan the hand: spread and rotate around the centre, tighter as it grows.
    const spread = Math.min(62, 420 / Math.max(n, 1));
    const offset = (i - (n - 1) / 2) * spread;
    const rotation = (i - (n - 1) / 2) * Math.min(3.6, 26 / Math.max(n, 1));
    const lift = Math.abs(i - (n - 1) / 2) * 1.6;
    el.style.left = `calc(50% + ${offset}px - var(--hand-card-w) / 2)`;
    el.style.transform = `rotate(${rotation.toFixed(2)}deg) translateY(${lift.toFixed(1)}px)`;
    el.style.zIndex = String(10 + i);

    el.addEventListener('mouseenter', () => ctx.onHover?.(obj));
    el.addEventListener('mouseleave', () => ctx.onHover?.(null));

    if (ctx.selectableObjects?.has(obj.id)) {
      el.classList.add('is-targetable');
      el.addEventListener('click', (ev) => {
        ev.stopPropagation();
        ctx.onSelectObject?.(obj.id);
      });
    } else if (ctx.playableObjects?.has(obj.id)) {
      el.classList.add('is-playable');
      el.addEventListener('click', (ev) => {
        ev.stopPropagation();
        ctx.onPlayFromHand?.(obj.id);
      });
    } else if (ctx.holdingPriority) {
      // While it's your turn to act, anything you can't cast right now is
      // dimmed -- the fastest way to read your real options at a glance.
      el.classList.add('is-unaffordable');
    }
    if (ctx.chosen?.has(obj.id)) el.classList.add('is-selected');

    hand.append(el);
  });

  return hand;
}

// -------------------------------------------------------------- phase bar ---

/**
 * Which engine step each phase pill sets a stop on. Clicking a pill toggles
 * "ask me here" -- Arena's priority stops, which is what makes auto-pass
 * tolerable without giving up the ability to respond.
 */
const PHASE_STOP_STEP = {
  upkeep: 'upkeep',
  draw: 'draw',
  main1: 'main',
  combat: 'declare_blockers',
  main2: 'main',
  end: 'end',
};

function renderPhaseBar(view, ctx = {}) {
  const bar = document.getElementById('phase-bar');
  const current = currentPhaseKey(view);
  const currentIndex = PHASES.findIndex((p) => p.key === current);
  const stops = new Set(view.stops ?? []);
  // On someone else's turn a stop is recorded under an `opp:` key, so the
  // toggle you see always matches the turn you're looking at.
  const yourTurn = view.activePlayer === view.me;
  const keyFor = (step) => (yourTurn ? step : `opp:${step}`);

  bar.replaceChildren(
    ...PHASES.map((phase, i) => {
      const el = document.createElement('span');
      el.className = 'phase';
      if (phase.key === current) {
        el.classList.add('is-current');
        // Show the precise step inside combat and the beginning phase.
        el.textContent = STEP_LABELS[view.step] ?? phase.label;
      } else {
        if (i < currentIndex) el.classList.add('is-past');
        el.textContent = phase.label;
      }

      const step = PHASE_STOP_STEP[phase.key];
      if (step && ctx.onToggleStop) {
        const key = keyFor(step);
        el.classList.add('phase--stoppable');
        el.title = stops.has(key)
          ? 'Stop here is on — click to turn it off'
          : 'Click to always get priority here';
        const dot = document.createElement('span');
        dot.className = `phase__stop ${stops.has(key) ? 'is-on' : ''}`.trim();
        el.append(dot);
        el.addEventListener('click', () => ctx.onToggleStop(key));
      }
      return el;
    })
  );

  const turn = document.createElement('span');
  turn.className = 'phase';
  turn.textContent = `T${view.turnNumber}`;
  bar.prepend(turn);
}

function currentPhaseKey(view) {
  if (view.phase === 'beginning') {
    if (view.step === 'untap') return 'untap';
    if (view.step === 'upkeep') return 'upkeep';
    return 'draw';
  }
  if (view.phase === 'precombat_main') return 'main1';
  if (view.phase === 'combat') return 'combat';
  if (view.phase === 'postcombat_main') return 'main2';
  return 'end';
}

// ------------------------------------------------------------------ stack ---

function renderStack(view, ctx) {
  const stack = document.getElementById('stack');
  if (!view.stack.length) {
    stack.replaceChildren();
    return;
  }

  // Top of the stack first, since that's what resolves next.
  const items = [...view.stack].reverse();
  stack.replaceChildren(
    ...items.map((obj, i) => {
      const el = document.createElement('div');
      el.className = 'stack__item';
      el.dataset.stackId = obj.id;
      if (i === 0) el.classList.add('is-top');

      if (obj.image) {
        const img = document.createElement('img');
        img.className = 'stack__thumb';
        img.src = imageProxy(obj.image);
        img.alt = '';
        el.append(img);
      }

      const info = document.createElement('div');
      info.className = 'stack__info';
      const name = document.createElement('div');
      name.className = 'stack__name';
      name.textContent = obj.name;
      info.append(name);

      const by = document.createElement('div');
      by.className = 'stack__by';
      const controller = view.players.find((p) => p.id === obj.controller);
      by.textContent = `${obj.kind === 'spell' ? 'Spell' : 'Ability'} · ${controller?.name ?? ''}`;
      info.append(by);

      if (obj.targets?.length) {
        const targets = document.createElement('div');
        targets.className = 'stack__targets';
        targets.textContent = `→ ${obj.targets
          .map((t) => (t.type === 'player' ? view.players.find((p) => p.id === t.id)?.name : view.objects[t.id]?.name))
          .filter(Boolean)
          .join(', ')}`;
        info.append(targets);
      }

      el.append(info);
      el.addEventListener('mouseenter', () => ctx.onHover?.({ ...obj, hidden: false }));
      el.addEventListener('mouseleave', () => ctx.onHover?.(null));
      return el;
    })
  );
}

/** Routes a Scryfall URL through the local caching proxy. */
function imageProxy(url) {
  const match = /\/([a-f0-9])\/([a-f0-9])\/([a-f0-9-]{36})\./i.exec(url ?? '');
  return match ? `/img?id=${match[3]}&size=small` : url;
}

export { STEP_LABELS };
