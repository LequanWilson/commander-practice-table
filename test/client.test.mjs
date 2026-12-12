/**
 * Client tests.
 *
 * These load the real index.html into jsdom, run a real game in-process, and
 * feed its views through the real renderers. The point is to catch the class of
 * bug that turns the page blank -- a missing element id, a bad property name, a
 * renderer that throws on a shape the engine actually produces.
 *
 * Note: jsdom leaves a handle open that keeps the test runner alive after the
 * suite finishes, which is why `npm test` passes `--test-force-exit`. Results
 * and exit codes are unaffected; only teardown is.
 */

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

import { makeGame, simpleDeck, DEFAULT_RESPONDERS } from './harness.mjs';
import { Req, Phase, Step } from '../engine/types.js';
import { seedSubtypes } from '../engine/cards/effects.js';
import { getCardPool } from '../engine/cardpool.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pool = await getCardPool();
seedSubtypes(pool);

/**
 * Every jsdom window we open, so they can be closed when the suite ends.
 * An unclosed window keeps timers alive and the test runner never exits.
 */
const openWindows = [];

after(() => {
  for (const win of openWindows) {
    try {
      win.close();
    } catch {
      /* already gone */
    }
  }
  openWindows.length = 0;
});

/** Boots index.html in jsdom and returns the renderers bound to that document. */
async function mountClient() {
  const html = await fs.readFile(path.join(ROOT, 'client', 'index.html'), 'utf8');
  const dom = new JSDOM(html, { url: 'http://localhost:3000/' });
  openWindows.push(dom.window);

  // Expose the globals the client modules expect, then import them. The modules
  // read `document` at call time, not import time, so this is enough.
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  // Node exposes `navigator` as a getter-only global, so define it instead.
  Object.defineProperty(globalThis, 'navigator', {
    value: dom.window.navigator,
    configurable: true,
    writable: true,
  });
  globalThis.localStorage = dom.window.localStorage;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.Element = dom.window.Element;
  globalThis.requestAnimationFrame = (fn) => setTimeout(() => fn(0), 0);
  globalThis.matchMedia ??= () => ({ matches: false, addEventListener() {} });
  dom.window.matchMedia ??= globalThis.matchMedia;
  // jsdom has no layout, so every rect is zero; the FLIP pass must cope.
  dom.window.Element.prototype.getBoundingClientRect = function () {
    return { left: 0, top: 0, width: 100, height: 140, right: 100, bottom: 140, x: 0, y: 0 };
  };
  dom.window.Element.prototype.animate ??= function () {
    return { addEventListener() {}, finished: Promise.resolve() };
  };

  const render = await import('../client/render.js');
  const prompts = await import('../client/prompts.js');
  const cards = await import('../client/cards.js');
  const animate = await import('../client/animate.js');

  return { dom, document: dom.window.document, render, prompts, cards, animate };
}

/** A no-op prompt API that records what the renderer asked for. */
function fakeApi(view) {
  const calls = [];
  return {
    calls,
    view,
    respond: (r) => calls.push(['respond', r]),
    concede: () => calls.push(['concede']),
    hoverObject: () => {},
    refreshSelection: () => {},
    rerender: () => {},
  };
}

function driveUntil(game, stopWhen, { responders = {}, maxSteps = 2000 } = {}) {
  const all = { ...DEFAULT_RESPONDERS, ...responders };
  if (!game.request) game.start();
  let steps = 0;
  while (game.request && steps++ < maxSteps) {
    if (stopWhen(game, game.request)) return game;
    const req = game.request;
    const result = game.submit(req.player, all[req.kind](req, game));
    assert.ok(result.ok, `submit failed (${req.kind}): ${result.error}`);
  }
  return game;
}

/** Puts named cards onto the battlefield, untapped and not summoning sick. */
function putOnBattlefield(game, playerId, names) {
  const player = game.player(playerId);
  const made = [];
  for (const name of names) {
    const card =
      player.library.find((o) => o.chars.name === name) ?? player.hand.find((o) => o.chars.name === name);
    assert.ok(card, `${name} not found in ${playerId}'s deck`);
    player.library = player.library.filter((o) => o !== card);
    player.hand = player.hand.filter((o) => o !== card);
    card.zone = 'battlefield';
    card.tapped = false;
    card.turnEntered = -5;
    card.enteredThisTurn = false;
    card.timestamp = game.nextTimestamp();
    game.battlefield.push(card);
    made.push(card);
  }
  game.touch();
  return made;
}

/** Stops on a priority request addressed to a specific player in their main. */
const atMyMain = (playerId) => (game, req) =>
  req.kind === Req.PRIORITY &&
  req.player === playerId &&
  game.activePlayerId === playerId &&
  game.phase === Phase.PRECOMBAT_MAIN &&
  game.step === Step.MAIN;

const atMain = (game, req) =>
  req.kind === Req.PRIORITY &&
  req.player === game.activePlayerId &&
  game.phase === Phase.PRECOMBAT_MAIN &&
  game.step === Step.MAIN;

// ---------------------------------------------------------------- tests ---

test('index.html has every element the client reaches for', async () => {
  const { document } = await mountClient();
  const required = [
    'lobby',
    'lobby-status',
    'seat-list',
    'player-name',
    'start-game',
    'reset-table',
    'start-hint',
    'deck-input',
    'load-deck',
    'load-example',
    'deck-report',
    'table',
    'opponents',
    'phase-bar',
    'stack',
    'me',
    'arrows',
    'floaters',
    'flight',
    'preview',
    'preview-img',
    'preview-text',
    'prompt',
    'prompt-title',
    'prompt-waiting',
    'prompt-body',
    'prompt-actions',
    'side',
    'log-pane',
    'chat-pane',
    'chat-list',
    'chat-form',
    'chat-input',
    'side-collapse',
    'zone-viewer',
    'zone-viewer-title',
    'zone-viewer-body',
    'zone-viewer-close',
    'toast',
  ];
  for (const id of required) {
    assert.ok(document.getElementById(id), `#${id} is missing from index.html`);
  }
});

test('renderTable draws a four-player board from a real game view', async () => {
  const client = await mountClient();
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', cards: ['Sol Ring', 'Grizzly Bears'], basic: 'Mountain', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', basic: 'Forest', size: 40 }) },
    { deck: simpleDeck({ commander: 'Talrand, Sky Summoner', basic: 'Island', size: 40 }) },
    { deck: simpleDeck({ commander: 'Oloro, Ageless Ascetic', basic: 'Swamp', size: 40 }) },
  ]);
  driveUntil(game, atMain, { maxSteps: 300 });

  const view = game.view('p1');
  client.render.renderTable(view, {});

  const doc = client.document;
  // Three opponents above, you below.
  assert.equal(doc.querySelectorAll('#opponents .board').length, 3, 'three opponent boards');
  assert.equal(doc.querySelectorAll('#me .board').length, 1, 'your own board');
  assert.equal(doc.querySelectorAll('#me .hand').length, 1, 'your hand');

  // Your hand is rendered as real cards; opponents' hands are not rendered.
  // (The count is 7 or 8 depending on whether this seat has drawn yet, so
  // compare against the view rather than hard-coding it.)
  const handCards = doc.querySelectorAll('#me .hand .card');
  assert.equal(handCards.length, view.zones.hands.p1.length, 'every card in hand is rendered');
  assert.ok(handCards.length >= 7, 'at least an opening hand');
  for (const card of handCards) {
    assert.ok(card.dataset.name, 'you can read your own cards');
  }

  // Every board has a nameplate with a life total.
  const plates = doc.querySelectorAll('.nameplate');
  assert.equal(plates.length, 4);
  for (const plate of plates) {
    assert.match(plate.querySelector('.nameplate__life').textContent, /^\d+$/);
  }

  // The phase bar marks exactly one current phase.
  assert.equal(doc.querySelectorAll('#phase-bar .phase.is-current').length, 1);
  // The active player's board is highlighted.
  assert.equal(doc.querySelectorAll('.board.is-active').length, 1);
});

test('an opponent board never renders a readable hand card', async () => {
  const client = await mountClient();
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', basic: 'Mountain', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', basic: 'Forest', size: 40 }) },
  ]);
  driveUntil(game, atMain, { maxSteps: 300 });

  const view = game.view('p1');
  client.render.renderTable(view, {});

  // The only hand rendered is yours, and it is inside #me.
  const allHands = client.document.querySelectorAll('.hand');
  assert.equal(allHands.length, 1);
  assert.ok(client.document.getElementById('me').contains(allHands[0]));

  // Belt and braces: no element anywhere carries an opponent's card name.
  const opponentHandIds = view.zones.hands.p2;
  for (const id of opponentHandIds) {
    assert.equal(view.objects[id].hidden, true);
    assert.equal(client.document.querySelector(`.card[data-id="${id}"]`), null);
  }
});

test('battlefield permanents render with P/T, counters and tapped state', async () => {
  const client = await mountClient();
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', cards: ['Grizzly Bears'], basic: 'Forest', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', basic: 'Forest', size: 40 }) },
  ]);
  driveUntil(game, atMain, { maxSteps: 300 });
  const me = game.activePlayerId;

  // Put a creature out, tap it, and give it a counter.
  const player = game.player(me);
  const bears = player.library.find((o) => o.chars.name === 'Grizzly Bears');
  player.library = player.library.filter((o) => o !== bears);
  bears.zone = 'battlefield';
  bears.turnEntered = -5;
  bears.tapped = true;
  bears.addCounters('+1/+1', 2);
  bears.damage = 1;
  game.battlefield.push(bears);
  game.touch();

  client.render.renderTable(game.view(me), {});
  const el = client.document.querySelector(`.card[data-id="${bears.id}"]`);
  assert.ok(el, 'the creature is on the board');
  assert.ok(el.classList.contains('is-tapped'), 'tapped permanents get the tapped class');
  assert.equal(el.querySelector('.card__pt').textContent, '4/4', '2/2 plus two +1/+1 counters');
  assert.match(el.querySelector('.counter').textContent, /\+1\/\+1/);
  assert.equal(el.querySelector('.card__damage').textContent, '1');
});

test('every prompt renderer handles its real request shape', async () => {
  const client = await mountClient();
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', cards: ['Lightning Bolt', 'Grizzly Bears'], basic: 'Mountain', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', cards: ['Grizzly Bears'], basic: 'Forest', size: 40 }) },
  ]);

  // Walk a whole game and render the prompt for every request that appears,
  // asserting that none of them throws and all produce a visible panel.
  const seen = new Set();
  let steps = 0;
  game.start();
  while (game.request && steps++ < 1200) {
    const req = game.request;
    const view = game.view(req.player);

    // Render the real board and the real prompt for this request.
    client.render.renderTable(view, {});
    const api = fakeApi(view);
    const selection = client.prompts.showPrompt(view.request, api);
    assert.ok(selection && typeof selection === 'object', `${req.kind} returned no selection object`);
    assert.equal(
      client.document.getElementById('prompt').classList.contains('hidden'),
      false,
      `${req.kind} left the prompt panel hidden`
    );
    assert.ok(
      client.document.getElementById('prompt-title').textContent.length > 0,
      `${req.kind} rendered no title`
    );
    seen.add(req.kind);

    const responders = {
      [Req.PRIORITY]: (r) =>
        r.actions.find((a) => a.type === 'playLand') ??
        r.actions.find((a) => a.type === 'cast' && !a.needsX) ?? { type: 'pass' },
      [Req.DECLARE_ATTACKERS]: (r) => ({
        attackers: r.candidates.map((c) => ({ attacker: c.id, defender: r.defenders[0].id })),
      }),
      [Req.DECLARE_BLOCKERS]: (r) => ({
        blocks: r.candidates.length && r.attackers.length
          ? [{ blocker: r.candidates[0].id, attackers: [r.attackers[0].id] }]
          : [],
      }),
    };
    const responder = responders[req.kind] ?? DEFAULT_RESPONDERS[req.kind];
    const result = game.submit(req.player, responder(req, game));
    assert.ok(result.ok, `submit failed (${req.kind}): ${result.error}`);
    if (game.turnNumber > 7) break;
  }

  // The game should have exercised a decent spread of prompts.
  assert.ok(seen.has(Req.MULLIGAN), 'mulligan prompt rendered');
  assert.ok(seen.has(Req.PRIORITY), 'priority prompt rendered');
  assert.ok(seen.size >= 3, `expected several prompt kinds, saw ${[...seen].join(', ')}`);
});

test('the priority prompt lists playable actions and can pass', async () => {
  const client = await mountClient();
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', basic: 'Mountain', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', basic: 'Forest', size: 40 }) },
  ]);
  driveUntil(game, atMain, { maxSteps: 300 });

  const view = game.view(game.activePlayerId);
  const api = fakeApi(view);
  const selection = client.prompts.showPrompt(view.request, api);

  const actions = client.document.querySelectorAll('#prompt-body .action');
  assert.ok(actions.length > 0, 'the land in hand is offered as an action');
  assert.ok(selection.playableObjects.size > 0, 'and the card itself is marked playable');

  // Clicking the pass button sends a pass.
  const pass = [...client.document.querySelectorAll('#prompt-actions .btn')].find((b) =>
    /pass/i.test(b.textContent)
  );
  assert.ok(pass, 'a pass button is rendered');
  pass.dispatchEvent(new client.dom.window.Event('click'));
  assert.deepEqual(api.calls[0], ['respond', { type: 'pass' }]);
});

test('the targeting prompt lights up legal targets and nothing else', async () => {
  const client = await mountClient();
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', cards: ['Lightning Bolt'], basic: 'Mountain', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', basic: 'Forest', size: 40 }) },
  ]);
  driveUntil(game, atMain, { maxSteps: 300 });
  const me = game.activePlayerId;

  // Put a Mountain out and Bolt in hand, then cast it.
  const player = game.player(me);
  const bolt = player.library.find((o) => o.chars.name === 'Lightning Bolt');
  player.library = player.library.filter((o) => o !== bolt);
  bolt.zone = 'hand';
  player.hand.push(bolt);
  for (let i = 0; i < 2; i++) {
    const mountain = player.library.find((o) => o.chars.name === 'Mountain');
    player.library = player.library.filter((o) => o !== mountain);
    mountain.zone = 'battlefield';
    mountain.turnEntered = -5;
    game.battlefield.push(mountain);
  }
  game.touch();

  driveUntil(game, (g, req) => req.kind === Req.TARGETS, {
    responders: {
      [Req.PRIORITY]: (r) => r.actions.find((a) => a.label === 'Cast Lightning Bolt') ?? { type: 'pass' },
    },
    maxSteps: 300,
  });
  assert.equal(game.request.kind, Req.TARGETS, 'Bolt asked for a target');

  const view = game.view(me);
  const selection = client.prompts.showPrompt(view.request, fakeApi(view));
  client.render.renderTable(view, selection);

  // Both players are legal targets for "any target".
  assert.equal(selection.targetablePlayers.size, 2);
  const lit = client.document.querySelectorAll('.nameplate.is-targetable');
  assert.equal(lit.length, 2, 'both nameplates light up as targets');
});

test('the stack renders spells with their targets', async () => {
  const client = await mountClient();
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', cards: ['Lightning Bolt'], basic: 'Mountain', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', basic: 'Forest', size: 40 }) },
  ]);
  // Full control: stop on every step so the engine doesn't auto-resolve the
  // spell before we get to look at the stack.
  for (const p of game.players) game.setStops(p.id, ['all']);
  driveUntil(game, atMain, { maxSteps: 300 });
  const me = game.activePlayerId;
  const player = game.player(me);
  const bolt = player.library.find((o) => o.chars.name === 'Lightning Bolt');
  player.library = player.library.filter((o) => o !== bolt);
  bolt.zone = 'hand';
  player.hand.push(bolt);
  const mountain = player.library.find((o) => o.chars.name === 'Mountain');
  player.library = player.library.filter((o) => o !== mountain);
  mountain.zone = 'battlefield';
  mountain.turnEntered = -5;
  game.battlefield.push(mountain);
  game.touch();

  // The pending priority request was built before we injected these cards, so
  // pass once to get a fresh action list that includes the Bolt.
  game.submit(game.request.player, { type: 'pass' });
  driveUntil(game, (g, req) => req.kind === Req.PRIORITY && req.actions.some((a) => a.label === 'Cast Lightning Bolt'), {
    maxSteps: 300,
  });

  // Cast it and choose a target, stopping while it's still on the stack.
  driveUntil(game, (g) => g.stack.length > 0 && g.request?.kind === Req.PRIORITY, {
    responders: {
      [Req.PRIORITY]: (r) => r.actions.find((a) => a.label === 'Cast Lightning Bolt') ?? { type: 'pass' },
      [Req.TARGETS]: (r) => ({ targets: [{ type: r.options[0].type, id: r.options[0].id }] }),
    },
    maxSteps: 300,
  });
  assert.equal(game.stack.length, 1, 'Bolt is on the stack');

  client.render.renderTable(game.view(me), {});
  const items = client.document.querySelectorAll('#stack .stack__item');
  assert.equal(items.length, 1);
  assert.match(items[0].querySelector('.stack__name').textContent, /Lightning Bolt/);
  assert.ok(items[0].querySelector('.stack__targets'), 'the target is shown on the stack entry');
  assert.ok(items[0].classList.contains('is-top'));
});

test('the FLIP pass survives a layout-less document', async () => {
  const client = await mountClient();
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', basic: 'Mountain', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', basic: 'Forest', size: 40 }) },
  ]);
  driveUntil(game, atMain, { maxSteps: 300 });
  const view = game.view(game.activePlayerId);

  client.render.renderTable(view, {});
  const before = client.animate.snapshotPositions(client.document);
  assert.ok(before.size > 0, 'positions were captured');
  // Must not throw even though jsdom reports identical rects for everything.
  client.animate.playFlip(before);
  client.animate.drawArrows([]);
  for (const cue of [
    { type: 'damage', targetPlayer: 'p2', amount: 3 },
    { type: 'life', player: 'p1', delta: -2 },
    { type: 'tap', objectId: view.zones.battlefield[0], tapped: true },
    { type: 'zone_change', objectId: 'nope', from: 'battlefield', to: 'graveyard' },
  ]) {
    client.animate.playCue(cue, view);
  }
});

test('the waiting panel names whoever the engine is waiting on', async () => {
  const client = await mountClient();
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', basic: 'Mountain', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', basic: 'Forest', size: 40 }) },
  ]);
  driveUntil(game, atMain, { maxSteps: 300 });

  // Ask for the view of a player who is *not* being asked to act.
  const other = game.players.find((p) => p.id !== game.request.player);
  const view = game.view(other.id);
  assert.equal(view.request, null);

  client.prompts.showPrompt(view.request, fakeApi(view));
  const title = client.document.getElementById('prompt-title').textContent;
  assert.match(title, /Waiting for/);
  assert.ok(title.includes(game.player(game.request.player).name));
});

// ------------------------------------------------------- Arena-feel details ---

test('cards you cannot act on are dimmed while you hold priority', async () => {
  const client = await mountClient();
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', cards: ['Serra Angel'], basic: 'Mountain', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', basic: 'Forest', size: 40 }) },
  ]);
  driveUntil(game, atMain, { maxSteps: 300 });
  const me = game.activePlayerId;

  // Serra Angel costs {3}{W}; with no lands out it can't be cast.
  const player = game.player(me);
  const angel = player.library.find((o) => o.chars.name === 'Serra Angel');
  player.library = player.library.filter((o) => o !== angel);
  angel.zone = 'hand';
  player.hand.push(angel);
  game.touch();

  // Refresh the action list: pass, then wait until it is this player's main
  // phase again (passing here ends their turn).
  game.submit(game.request.player, { type: 'pass' });
  driveUntil(game, atMyMain(me), { maxSteps: 600 });

  const view = game.view(me);
  const selection = client.prompts.showPrompt(view.request, fakeApi(view));
  client.render.renderTable(view, { ...selection, holdingPriority: true });

  const angelEl = client.document.querySelector(`.hand .card[data-id="${angel.id}"]`);
  assert.ok(angelEl, 'the uncastable card is still rendered');
  assert.ok(angelEl.classList.contains('is-unaffordable'), 'and is dimmed');

  // A land in hand is playable, so it must not be dimmed.
  const land = player.hand.find((o) => o.isLand);
  const landEl = client.document.querySelector(`.hand .card[data-id="${land.id}"]`);
  assert.ok(landEl.classList.contains('is-playable'), 'the land reads as playable');
  assert.ok(!landEl.classList.contains('is-unaffordable'));
});

test('nothing is dimmed when it is not your turn to act', async () => {
  const client = await mountClient();
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', basic: 'Mountain', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', basic: 'Forest', size: 40 }) },
  ]);
  driveUntil(game, atMain, { maxSteps: 300 });

  const other = game.players.find((p) => p.id !== game.request.player);
  const view = game.view(other.id);
  client.render.renderTable(view, { holdingPriority: false });

  assert.equal(
    client.document.querySelectorAll('.hand .card.is-unaffordable').length,
    0,
    'dimming only applies while you hold priority'
  );
});

test('creatures in combat are staged forward', async () => {
  const client = await mountClient();
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', cards: ['Grizzly Bears'], basic: 'Forest', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', cards: ['Grizzly Bears'], basic: 'Forest', size: 40 }) },
  ]);
  driveUntil(game, atMain, { maxSteps: 300 });
  const me = game.activePlayerId;
  const them = game.players.find((p) => p.id !== me).id;
  const [attacker] = putOnBattlefield(game, me, ['Grizzly Bears']);
  const [blocker] = putOnBattlefield(game, them, ['Grizzly Bears']);

  // Without a stop the engine auto-passes the whole combat inside a single
  // submit, so there is no moment to observe. Ask to be stopped after blockers.
  game.setStops(me, [Step.DECLARE_BLOCKERS]);

  // Pause once blockers are declared so both staging classes are live.
  driveUntil(game, (g) => g.combat?.blockers.size > 0, {
    responders: {
      [Req.DECLARE_ATTACKERS]: (r) => ({
        attackers: r.candidates.map((c) => ({ attacker: c.id, defender: them })),
      }),
      [Req.DECLARE_BLOCKERS]: () => ({ blocks: [{ blocker: blocker.id, attackers: [attacker.id] }] }),
    },
    maxSteps: 500,
  });

  client.render.renderTable(game.view(me), {});
  const attackerEl = client.document.querySelector(`.card[data-id="${attacker.id}"]`);
  const blockerEl = client.document.querySelector(`.card[data-id="${blocker.id}"]`);
  assert.ok(attackerEl.classList.contains('is-staged-attack'), 'the attacker steps forward');
  assert.ok(attackerEl.classList.contains('is-attacking'), 'and reads as attacking');
  assert.ok(blockerEl.classList.contains('is-staged-block'), 'the blocker steps up to meet it');
});

test('the phase bar renders stop toggles that report back', async () => {
  const client = await mountClient();
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', basic: 'Mountain', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', basic: 'Forest', size: 40 }) },
  ]);
  driveUntil(game, atMain, { maxSteps: 300 });
  const me = game.activePlayerId;
  game.setStops(me, ['upkeep']);

  const toggled = [];
  client.render.renderTable(game.view(me), { onToggleStop: (key) => toggled.push(key) });

  const pills = [...client.document.querySelectorAll('.phase--stoppable')];
  assert.ok(pills.length >= 5, 'most phases can carry a stop');

  const on = client.document.querySelectorAll('.phase__stop.is-on');
  assert.equal(on.length, 1, 'the upkeep stop shows as on');

  // Clicking a different phase reports its key.
  const drawPill = pills.find((p) => /Draw/.test(p.textContent));
  drawPill.dispatchEvent(new client.dom.window.Event('click'));
  assert.deepEqual(toggled, ['draw'], 'clicking a pill toggles that step');
});

test('a stop on an opponent turn uses a separate key', async () => {
  const client = await mountClient();
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', basic: 'Mountain', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', basic: 'Forest', size: 40 }) },
  ]);
  driveUntil(game, atMain, { maxSteps: 300 });

  // Look at the bar as the player whose turn it is *not*.
  const other = game.players.find((p) => p.id !== game.activePlayerId);
  const toggled = [];
  client.render.renderTable(game.view(other.id), { onToggleStop: (key) => toggled.push(key) });

  const pill = [...client.document.querySelectorAll('.phase--stoppable')].find((p) => /Upkeep/.test(p.textContent));
  pill.dispatchEvent(new client.dom.window.Event('click'));
  assert.deepEqual(toggled, ['opp:upkeep'], "an opponent's upkeep is a different stop from your own");
});

test('the life total rolls instead of snapping', async () => {
  const client = await mountClient();
  const game = await makeGame([
    { deck: simpleDeck({ commander: 'Krenko, Mob Boss', basic: 'Mountain', size: 40 }) },
    { deck: simpleDeck({ commander: 'Azusa, Lost but Seeking', basic: 'Forest', size: 40 }) },
  ]);
  driveUntil(game, atMain, { maxSteps: 300 });
  const me = game.activePlayerId;

  // First render seeds the remembered total.
  client.render.renderTable(game.view(me), {});
  const victim = game.players.find((p) => p.id !== me);
  const plateBefore = client.document.querySelector(`.nameplate[data-player="${victim.id}"] .nameplate__life`);
  assert.equal(plateBefore.textContent, '40');

  // Now drop their life and re-render.
  victim.life = 33;
  game.touch();
  client.render.renderTable(game.view(me), {});

  const plate = client.document.querySelector(`.nameplate[data-player="${victim.id}"] .nameplate__life`);
  assert.ok(plate.classList.contains('is-losing'), 'the total flashes in the direction it moved');
  // It starts at the old value and tweens; jsdom has no rAF loop running here,
  // so assert the starting point rather than the destination.
  assert.equal(plate.textContent, '40', 'the roll begins from the previous total');
});
