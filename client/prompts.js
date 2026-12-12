/**
 * The prompt panel: one renderer per request kind the engine can raise.
 *
 * Every renderer gets `(request, api)` and must eventually call
 * `api.respond(response)`. Requests that point at things on the board (targets,
 * attackers, blockers) expose a `selection` describing what should light up, so
 * you click the actual cards rather than picking from a list.
 */

import { renderCard } from './cards.js';

const PANEL = () => document.getElementById('prompt');
const TITLE = () => document.getElementById('prompt-title');
const WAITING = () => document.getElementById('prompt-waiting');
const BODY = () => document.getElementById('prompt-body');
const ACTIONS = () => document.getElementById('prompt-actions');

/**
 * Shows the prompt for the engine's current request.
 *
 * @param {object|null} request the request addressed to this player
 * @param {object} api { respond, view, concede, setSelection, rerender }
 * @returns {object} selection hints for the board renderer
 */
export function showPrompt(request, api) {
  const panel = PANEL();

  if (!request) {
    return showWaiting(api);
  }

  panel.classList.remove('hidden', 'is-waiting');
  WAITING().textContent = '';
  TITLE().textContent = request.prompt ?? titleFor(request.kind);
  BODY().replaceChildren();
  ACTIONS().replaceChildren();

  const renderer = RENDERERS[request.kind];
  if (!renderer) {
    BODY().textContent = `Unhandled request: ${request.kind}`;
    addButton('Pass', () => api.respond({ type: 'pass' }));
    return {};
  }
  return renderer(request, api) ?? {};
}

function showWaiting(api) {
  const panel = PANEL();
  const view = api.view;
  if (!view || view.finished) {
    if (view?.finished) {
      panel.classList.remove('hidden', 'is-waiting');
      const winners = view.winners.map((id) => view.players.find((p) => p.id === id)?.name).filter(Boolean);
      TITLE().textContent = winners.length === 1 ? `${winners[0]} wins!` : 'The game is a draw.';
      BODY().replaceChildren();
      ACTIONS().replaceChildren();
      return {};
    }
    panel.classList.add('hidden');
    return {};
  }

  // Someone else is deciding: show who, so nobody wonders why nothing moves.
  const waitingOn = view.waitingOn ? view.players.find((p) => p.id === view.waitingOn) : null;
  if (!waitingOn) {
    panel.classList.add('hidden');
    return {};
  }
  panel.classList.remove('hidden');
  panel.classList.add('is-waiting');
  TITLE().textContent = `Waiting for ${waitingOn.name}…`;
  WAITING().textContent = describeWaiting(view.waitingFor);
  BODY().replaceChildren();
  ACTIONS().replaceChildren();
  addButton('Concede', () => api.concede(), 'btn--ghost btn--small');
  return {};
}

function describeWaiting(kind) {
  return (
    {
      priority: 'taking an action',
      targets: 'choosing targets',
      pay_mana: 'paying mana',
      declare_attackers: 'declaring attackers',
      declare_blockers: 'declaring blockers',
      assign_damage: 'assigning combat damage',
      order_triggers: 'ordering triggers',
      choose_cards: 'choosing cards',
      mulligan: 'deciding on their opening hand',
      manual_resolve: 'resolving a card by hand',
    }[kind] ?? ''
  );
}

function titleFor(kind) {
  return (
    {
      priority: 'Your move',
      targets: 'Choose targets',
      pay_mana: 'Pay mana',
      declare_attackers: 'Declare attackers',
      declare_blockers: 'Declare blockers',
      assign_damage: 'Assign combat damage',
      mulligan: 'Opening hand',
    }[kind] ?? 'Choose'
  );
}

// ------------------------------------------------------------- utilities ---

function addButton(label, onClick, className = 'btn') {
  const btn = document.createElement('button');
  btn.className = className.includes('btn') ? className : `btn ${className}`;
  btn.textContent = label;
  btn.addEventListener('click', onClick);
  ACTIONS().append(btn);
  return btn;
}

function note(text) {
  const el = document.createElement('p');
  el.style.margin = '4px 0';
  el.textContent = text;
  BODY().append(el);
  return el;
}

function nameOf(view, target) {
  if (target.type === 'player') return view.players.find((p) => p.id === target.id)?.name ?? 'player';
  if (target.type === 'spell') return view.stack.find((s) => s.id === target.id)?.name ?? 'spell';
  return view.objects[target.id]?.name ?? 'card';
}

// ------------------------------------------------------------- renderers ---

const RENDERERS = {
  // ------------------------------------------------------------ priority ---
  priority(request, api) {
    const byKind = {
      playLand: [],
      cast: [],
      activate: [],
      mana: [],
      other: [],
    };
    for (const action of request.actions) {
      if (action.type === 'playLand') byKind.playLand.push(action);
      else if (action.type === 'cast' || action.type === 'castAlternate') byKind.cast.push(action);
      else if (action.manaAbility) byKind.mana.push(action);
      else if (action.type === 'activate') byKind.activate.push(action);
      else byKind.other.push(action);
    }

    const list = document.createElement('div');
    list.className = 'action-list';
    const add = (action, extra) => {
      const btn = document.createElement('button');
      btn.className = `action ${extra ?? ''}`.trim();
      btn.append(document.createTextNode(action.label));
      if (action.manaCost) {
        const cost = document.createElement('span');
        cost.className = 'action__cost';
        cost.textContent = action.manaCost;
        btn.append(cost);
      }
      btn.addEventListener('click', () => api.respond(action));
      btn.addEventListener('mouseenter', () => {
        if (action.objectId) api.hoverObject(action.objectId);
      });
      btn.addEventListener('mouseleave', () => api.hoverObject(null));
      list.append(btn);
    };

    for (const a of byKind.playLand) add(a, 'action--land');
    for (const a of byKind.cast) add(a);
    for (const a of byKind.activate) add(a);
    for (const a of byKind.mana) add(a, 'action--mana');
    for (const a of byKind.other) add(a);

    if (request.actions.length === 0) note('Nothing you can do right now.');
    else BODY().append(list);

    if (request.stackSize > 0) {
      note(`${request.stackSize} object${request.stackSize === 1 ? '' : 's'} on the stack.`);
    }

    const pass = addButton(
      request.stackSize > 0 ? 'Resolve (pass priority)' : 'Pass',
      () => api.respond({ type: 'pass' }),
      'btn btn--primary'
    );
    pass.title = 'Space';
    addButton('Concede', () => api.concede(), 'btn btn--ghost btn--small');

    // Clicking cards on the board is equivalent to picking from the list.
    const playable = new Map();
    for (const action of request.actions) {
      if (!action.objectId) continue;
      if (!playable.has(action.objectId)) playable.set(action.objectId, []);
      playable.get(action.objectId).push(action);
    }
    return {
      playableObjects: new Set(playable.keys()),
      onPlayFromHand: (id) => pickAction(playable.get(id), api),
      onActivate: (id) => pickAction(playable.get(id), api),
      hotkeys: { ' ': () => api.respond({ type: 'pass' }) },
    };
  },

  // ------------------------------------------------------------- targets ---
  targets(request, api) {
    const chosen = [];
    const objectIds = new Set(request.options.filter((o) => o.type === 'object').map((o) => o.id));
    const playerIds = new Set(request.options.filter((o) => o.type === 'player').map((o) => o.id));
    const spells = request.options.filter((o) => o.type === 'spell');

    const status = note('');
    const update = () => {
      status.textContent =
        chosen.length === 0
          ? `Click ${request.min === 0 ? 'up to ' : ''}${request.max} target${request.max === 1 ? '' : 's'} on the board.`
          : `Chosen: ${chosen.map((t) => nameOf(api.view, t)).join(', ')}`;
      ACTIONS().replaceChildren();
      if (chosen.length >= request.min) {
        addButton('Confirm', () => api.respond({ targets: chosen }), 'btn btn--primary');
      }
      if (chosen.length > 0) {
        addButton('Clear', () => {
          chosen.length = 0;
          api.refreshSelection();
          update();
        }, 'btn btn--ghost btn--small');
      }
      api.refreshSelection();
    };

    const pick = (target) => {
      const i = chosen.findIndex((t) => t.type === target.type && t.id === target.id);
      if (i >= 0) chosen.splice(i, 1);
      else if (chosen.length < request.max) chosen.push(target);
      if (chosen.length === request.max && request.max === 1) {
        api.respond({ targets: chosen });
        return;
      }
      update();
    };

    // Spells can't be clicked on the board, so list them.
    if (spells.length) {
      const grid = document.createElement('div');
      grid.className = 'choice-grid';
      for (const spell of spells) {
        const btn = document.createElement('button');
        btn.className = 'choice';
        btn.textContent = spell.label;
        btn.addEventListener('click', () => pick({ type: 'spell', id: spell.id }));
        grid.append(btn);
      }
      BODY().append(grid);
    }

    update();

    return {
      targetableObjects: objectIds,
      targetablePlayers: playerIds,
      dimUnselectable: true,
      chosen: new Set(chosen.map((t) => t.id)),
      arrowsFrom: request.sourceId,
      arrowTargets: chosen,
      onTargetObject: (id) => pick({ type: 'object', id }),
      onTargetPlayer: (id) => pick({ type: 'player', id }),
      getChosen: () => chosen,
    };
  },

  // ------------------------------------------------------------ pay mana ---
  pay_mana(request, api) {
    note(`Cost: ${request.cost}`);
    if (request.pool.length) note(`Floating: ${request.pool.map((m) => m.color).join('')}`);

    if (request.canAutoTap) {
      const plan = request.autoTapPlan ?? [];
      const names = plan
        .map((t) => request.sources.find((s) => s.objectId === t.objectId)?.name)
        .filter(Boolean);
      note(`Auto-tap will use: ${names.join(', ')}`);
      addButton('Auto-tap and pay', () => api.respond({ auto: true }), 'btn btn--primary');
    } else {
      note("You can't produce this cost with what's available.");
    }

    // Manual payment: pick sources one at a time.
    const manual = [];
    if (request.sources.length) {
      const grid = document.createElement('div');
      grid.className = 'choice-grid';
      for (const source of request.sources) {
        const btn = document.createElement('button');
        btn.className = 'choice';
        btn.textContent = source.name;
        btn.addEventListener('click', () => {
          manual.push({ objectId: source.objectId, abilityIndex: source.abilityIndex, produce: source.options[0] });
          btn.classList.add('is-chosen');
          btn.disabled = true;
          payLabel.textContent = `Pay with ${manual.length} source${manual.length === 1 ? '' : 's'}`;
          payLabel.disabled = false;
        });
        grid.append(btn);
      }
      const label = document.createElement('p');
      label.textContent = 'Or tap sources yourself:';
      label.style.margin = '8px 0 2px';
      BODY().append(label, grid);
    }

    const payLabel = addButton('Pay with chosen sources', () => api.respond({ taps: manual }), 'btn');
    payLabel.disabled = true;
    addButton('Cancel', () => api.respond({ cancel: true }), 'btn btn--ghost');
    return {};
  },

  // --------------------------------------------------- declare attackers ---
  declare_attackers(request, api) {
    /** @type {Map<string, string>} attacker id -> defender id */
    const declared = new Map();
    let pendingAttacker = null;

    const status = note('');
    const defenderRow = document.createElement('div');
    defenderRow.className = 'choice-grid';
    BODY().append(defenderRow);

    const mustAttack = request.candidates.filter((c) => c.mustAttack).map((c) => c.id);

    const update = () => {
      status.textContent = pendingAttacker
        ? `Choose who ${request.candidates.find((c) => c.id === pendingAttacker)?.name} attacks.`
        : declared.size === 0
          ? 'Click your creatures to attack, then pick a defender for each.'
          : `${declared.size} attacker${declared.size === 1 ? '' : 's'} declared.`;

      defenderRow.replaceChildren();
      if (pendingAttacker) {
        for (const def of request.defenders) {
          const btn = document.createElement('button');
          btn.className = 'choice';
          btn.textContent = def.type === 'player' ? def.label : `${def.label} (${def.type})`;
          btn.addEventListener('click', () => {
            declared.set(pendingAttacker, def.id);
            pendingAttacker = null;
            update();
          });
          defenderRow.append(btn);
        }
      } else {
        for (const [attackerId, defenderId] of declared) {
          const chip = document.createElement('button');
          chip.className = 'choice is-chosen';
          const attacker = request.candidates.find((c) => c.id === attackerId);
          const defender = request.defenders.find((d) => d.id === defenderId);
          chip.textContent = `${attacker?.name} → ${defender?.label}`;
          chip.title = 'Click to remove';
          chip.addEventListener('click', () => {
            declared.delete(attackerId);
            update();
          });
          defenderRow.append(chip);
        }
      }

      ACTIONS().replaceChildren();
      const missing = mustAttack.filter((id) => !declared.has(id));
      if (missing.length === 0) {
        addButton(
          declared.size ? `Attack with ${declared.size}` : 'No attacks',
          () =>
            api.respond({
              attackers: [...declared].map(([attacker, defender]) => ({ attacker, defender })),
            }),
          'btn btn--primary'
        );
      } else {
        const names = missing.map((id) => request.candidates.find((c) => c.id === id)?.name);
        note(`${names.join(', ')} must attack if able.`);
      }
      if (declared.size) {
        addButton('Clear', () => {
          declared.clear();
          pendingAttacker = null;
          update();
        }, 'btn btn--ghost btn--small');
      }
      api.refreshSelection();
    };

    update();

    return {
      selectableObjects: new Set(request.candidates.map((c) => c.id)),
      attackablePlayers: new Set(request.defenders.filter((d) => d.type === 'player').map((d) => d.id)),
      chosen: new Set(declared.keys()),
      onSelectObject: (id) => {
        if (declared.has(id)) {
          declared.delete(id);
          update();
          return;
        }
        // With one opponent there's no choice to make; attack them directly.
        if (request.defenders.length === 1) {
          declared.set(id, request.defenders[0].id);
          update();
          return;
        }
        pendingAttacker = id;
        update();
      },
      onPickDefender: (playerId) => {
        if (!pendingAttacker) return;
        declared.set(pendingAttacker, playerId);
        pendingAttacker = null;
        update();
      },
      attackLinks: () =>
        [...declared].map(([attacker, defender]) => ({
          from: `.card[data-id="${attacker}"]`,
          to: request.defenders.find((d) => d.id === defender)?.type === 'player'
            ? `.nameplate[data-player="${defender}"]`
            : `.card[data-id="${defender}"]`,
          kind: 'attack',
        })),
    };
  },

  // ---------------------------------------------------- declare blockers ---
  declare_blockers(request, api) {
    /** @type {Map<string, string[]>} blocker id -> attacker ids */
    const blocks = new Map();
    let pendingBlocker = null;

    const status = note('');
    const attackerRow = document.createElement('div');
    attackerRow.className = 'choice-grid';
    BODY().append(attackerRow);

    const update = () => {
      status.textContent = pendingBlocker
        ? `Choose which attacker ${request.candidates.find((c) => c.id === pendingBlocker)?.name} blocks.`
        : 'Click your creatures to block, or take the damage.';

      attackerRow.replaceChildren();
      if (pendingBlocker) {
        for (const attacker of request.attackers) {
          const btn = document.createElement('button');
          btn.className = 'choice';
          btn.textContent = `${attacker.name} ${attacker.power}/${attacker.toughness}${
            attacker.menace ? ' (menace)' : ''
          }`;
          btn.addEventListener('click', () => {
            const list = blocks.get(pendingBlocker) ?? [];
            list.push(attacker.id);
            blocks.set(pendingBlocker, list);
            pendingBlocker = null;
            update();
          });
          attackerRow.append(btn);
        }
      } else {
        for (const [blockerId, attackerIds] of blocks) {
          const chip = document.createElement('button');
          chip.className = 'choice is-chosen';
          const blocker = request.candidates.find((c) => c.id === blockerId);
          chip.textContent = `${blocker?.name} blocks ${attackerIds
            .map((id) => request.attackers.find((a) => a.id === id)?.name)
            .join(' & ')}`;
          chip.addEventListener('click', () => {
            blocks.delete(blockerId);
            update();
          });
          attackerRow.append(chip);
        }
      }

      ACTIONS().replaceChildren();
      addButton(
        blocks.size ? `Block with ${blocks.size}` : 'No blocks',
        () =>
          api.respond({
            blocks: [...blocks].map(([blocker, attackers]) => ({ blocker, attackers })),
          }),
        'btn btn--primary'
      );
      if (blocks.size) {
        addButton('Clear', () => {
          blocks.clear();
          pendingBlocker = null;
          update();
        }, 'btn btn--ghost btn--small');
      }
      api.refreshSelection();
    };

    update();

    return {
      selectableObjects: new Set(request.candidates.map((c) => c.id)),
      chosen: new Set(blocks.keys()),
      onSelectObject: (id) => {
        if (blocks.has(id)) {
          blocks.delete(id);
          update();
          return;
        }
        if (request.attackers.length === 1) {
          blocks.set(id, [request.attackers[0].id]);
          update();
          return;
        }
        pendingBlocker = id;
        update();
      },
      blockLinks: () =>
        [...blocks].flatMap(([blocker, attackers]) =>
          attackers.map((attacker) => ({
            from: `.card[data-id="${blocker}"]`,
            to: `.card[data-id="${attacker}"]`,
            kind: 'block',
          }))
        ),
    };
  },

  // ------------------------------------------------------- order blockers ---
  order_blockers(request, api) {
    return renderOrdering(
      request.blockers.map((b) => ({ id: b.id, label: `${b.name} ${b.power}/${b.toughness}` })),
      'Damage is assigned in this order',
      (order) => api.respond({ order }),
      api
    );
  },

  order_triggers(request, api) {
    return renderOrdering(
      request.triggers.map((t) => ({ id: t.id, label: `${t.name}: ${t.text}`.slice(0, 90) })),
      'First in the list resolves last',
      (order) => api.respond({ order }),
      api
    );
  },

  order_cards(request, api) {
    return renderOrdering(
      request.cards.map((id) => ({ id, label: api.view.objects[id]?.name ?? id })),
      'Top of the library first',
      (order) => api.respond({ order }),
      api
    );
  },

  // -------------------------------------------------------- assign damage ---
  assign_damage(request, api) {
    const values = new Map();
    for (const a of request.suggestion?.assignments ?? []) values.set(a.blockerId, a.amount);
    let toDefender = request.suggestion?.toDefender ?? 0;

    const totalLabel = document.createElement('div');
    totalLabel.className = 'assign-total';

    const rows = [];
    for (const blocker of request.blockers) {
      const row = document.createElement('div');
      row.className = 'assign-row';
      const label = document.createElement('span');
      label.style.flex = '1';
      label.textContent = `${blocker.name} (${blocker.toughness - blocker.damage} to kill)`;
      const input = document.createElement('input');
      input.type = 'number';
      input.min = '0';
      input.max = String(request.power);
      input.value = String(values.get(blocker.id) ?? 0);
      input.addEventListener('input', () => {
        values.set(blocker.id, Math.max(0, parseInt(input.value, 10) || 0));
        refresh();
      });
      row.append(label, input);
      BODY().append(row);
      rows.push({ blocker, input });
    }

    if (request.trample) {
      const row = document.createElement('div');
      row.className = 'assign-row';
      const label = document.createElement('span');
      label.style.flex = '1';
      label.textContent = 'Trample over to the defender';
      const input = document.createElement('input');
      input.type = 'number';
      input.min = '0';
      input.max = String(request.power);
      input.value = String(toDefender);
      input.addEventListener('input', () => {
        toDefender = Math.max(0, parseInt(input.value, 10) || 0);
        refresh();
      });
      row.append(label, input);
      BODY().append(row);
    }

    BODY().append(totalLabel);

    const confirm = addButton('Assign', () => {
      api.respond({
        assignments: [...values].map(([blockerId, amount]) => ({ blockerId, amount })),
        toDefender,
      });
    }, 'btn btn--primary');

    addButton('Use suggestion', () => api.respond(request.suggestion), 'btn btn--ghost');

    function refresh() {
      const total = [...values.values()].reduce((a, b) => a + b, 0) + toDefender;
      totalLabel.textContent = `Assigned ${total} of ${request.power}`;
      const ok = total === request.power;
      totalLabel.classList.toggle('is-bad', !ok);
      confirm.disabled = !ok;
    }
    refresh();
    return {};
  },

  distribute(request, api) {
    const values = new Map(request.targets.map((t, i) => [t.id, i === 0 ? request.total : 0]));
    const totalLabel = document.createElement('div');
    totalLabel.className = 'assign-total';

    for (const target of request.targets) {
      const row = document.createElement('div');
      row.className = 'assign-row';
      const label = document.createElement('span');
      label.style.flex = '1';
      label.textContent = target.name;
      const input = document.createElement('input');
      input.type = 'number';
      input.min = '0';
      input.value = String(values.get(target.id));
      input.addEventListener('input', () => {
        values.set(target.id, Math.max(0, parseInt(input.value, 10) || 0));
        refresh();
      });
      row.append(label, input);
      BODY().append(row);
    }
    BODY().append(totalLabel);

    const confirm = addButton('Divide', () => {
      api.respond({ assignments: [...values].map(([id, amount]) => ({ id, amount })) });
    }, 'btn btn--primary');

    function refresh() {
      const total = [...values.values()].reduce((a, b) => a + b, 0);
      totalLabel.textContent = `Assigned ${total} of ${request.total}`;
      const ok = total === request.total;
      totalLabel.classList.toggle('is-bad', !ok);
      confirm.disabled = !ok;
    }
    refresh();
    return {};
  },

  // -------------------------------------------------------- choose cards ---
  choose_cards(request, api) {
    const chosen = new Set();
    const picker = document.createElement('div');
    picker.className = 'card-picker';

    for (const id of request.from) {
      const obj = api.view.objects[id];
      const el = renderCard(obj ?? { id, hidden: true }, { context: 'picker', small: true });
      el.addEventListener('click', () => {
        if (chosen.has(id)) chosen.delete(id);
        else if (chosen.size < request.max) chosen.add(id);
        el.classList.toggle('is-chosen', chosen.has(id));
        refresh();
        // A single mandatory pick submits immediately.
        if (request.min === request.max && chosen.size === request.max) {
          api.respond({ ids: [...chosen] });
        }
      });
      el.addEventListener('mouseenter', () => api.hoverObject(id));
      el.addEventListener('mouseleave', () => api.hoverObject(null));
      picker.append(el);
    }
    BODY().append(picker);

    const status = note('');
    const confirm = addButton('Confirm', () => api.respond({ ids: [...chosen] }), 'btn btn--primary');
    if (request.min === 0) addButton('None', () => api.respond({ ids: [] }), 'btn btn--ghost');

    function refresh() {
      status.textContent =
        request.min === request.max
          ? `Choose exactly ${request.min} (${chosen.size} chosen)`
          : `Choose ${request.min}–${request.max} (${chosen.size} chosen)`;
      confirm.disabled = chosen.size < request.min || chosen.size > request.max;
    }
    refresh();
    return {};
  },

  // ----------------------------------------------------- simple questions ---
  yes_no(request, api) {
    addButton('Yes', () => api.respond({ yes: true }), 'btn btn--primary');
    addButton('No', () => api.respond({ yes: false }), 'btn btn--ghost');
    if (request.sourceId) {
      const obj = api.view.objects[request.sourceId];
      if (obj?.oracleText) note(obj.oracleText);
    }
    return {};
  },

  choose_option(request, api) {
    const grid = document.createElement('div');
    grid.className = 'choice-grid';
    for (const option of request.options) {
      const btn = document.createElement('button');
      btn.className = 'choice';
      btn.textContent = option.label;
      btn.addEventListener('click', () => api.respond({ id: option.id }));
      grid.append(btn);
    }
    BODY().append(grid);
    return {};
  },

  choose_player(request, api) {
    const grid = document.createElement('div');
    grid.className = 'choice-grid';
    for (const id of request.options) {
      const player = api.view.players.find((p) => p.id === id);
      const btn = document.createElement('button');
      btn.className = 'choice';
      btn.textContent = player?.name ?? id;
      btn.addEventListener('click', () => api.respond({ id }));
      grid.append(btn);
    }
    BODY().append(grid);
    return {
      targetablePlayers: new Set(request.options),
      onTargetPlayer: (id) => api.respond({ id }),
    };
  },

  choose_mode(request, api) {
    const chosen = [];
    const grid = document.createElement('div');
    grid.className = 'choice-grid';
    for (const option of request.options) {
      const btn = document.createElement('button');
      btn.className = 'choice';
      btn.textContent = option.label;
      btn.addEventListener('click', () => {
        const i = chosen.indexOf(option.id);
        if (i >= 0) chosen.splice(i, 1);
        else if (chosen.length < request.max) chosen.push(option.id);
        btn.classList.toggle('is-chosen', chosen.includes(option.id));
        refresh();
        if (request.max === 1 && chosen.length === 1) api.respond({ ids: chosen });
      });
      grid.append(btn);
    }
    BODY().append(grid);

    const status = note('');
    const confirm = addButton('Confirm', () => api.respond({ ids: chosen }), 'btn btn--primary');
    function refresh() {
      status.textContent = `${chosen.length} of ${request.max} chosen`;
      confirm.disabled = chosen.length < request.min || chosen.length > request.max;
    }
    refresh();
    return {};
  },

  choose_x(request, api) {
    const row = document.createElement('div');
    row.className = 'assign-row';
    const input = document.createElement('input');
    input.type = 'number';
    input.min = String(request.min);
    input.max = String(request.max);
    input.value = String(request.min);
    row.append(input);
    BODY().append(row);

    // Quick buttons for the common choices.
    const grid = document.createElement('div');
    grid.className = 'choice-grid';
    for (let v = request.min; v <= Math.min(request.max, request.min + 9); v++) {
      const btn = document.createElement('button');
      btn.className = 'choice';
      btn.textContent = String(v);
      btn.addEventListener('click', () => api.respond({ value: v }));
      grid.append(btn);
    }
    if (request.max > request.min + 9) {
      const btn = document.createElement('button');
      btn.className = 'choice';
      btn.textContent = `Max (${request.max})`;
      btn.addEventListener('click', () => api.respond({ value: request.max }));
      grid.append(btn);
    }
    BODY().append(grid);

    addButton('Confirm', () => {
      const value = Math.min(request.max, Math.max(request.min, parseInt(input.value, 10) || 0));
      api.respond({ value });
    }, 'btn btn--primary');
    return {};
  },

  mulligan(request, api) {
    note(
      request.cardsToBottom > 0
        ? `If you keep, you will put ${request.cardsToBottom} card${
            request.cardsToBottom === 1 ? '' : 's'
          } on the bottom.`
        : 'A free keep: no cards go to the bottom.'
    );
    addButton('Keep', () => api.respond({ keep: true }), 'btn btn--primary');
    addButton(`Mulligan (${request.mulligans} so far)`, () => api.respond({ keep: false }), 'btn btn--ghost');
    return {};
  },

  manual_resolve(request, api) {
    const box = document.createElement('div');
    box.style.whiteSpace = 'pre-wrap';
    box.style.padding = '8px 10px';
    box.style.borderRadius = '8px';
    box.style.background = 'rgba(0,0,0,0.3)';
    box.style.border = '1px solid var(--border)';
    box.textContent = request.text;
    BODY().append(box);
    note('The engine does not script this line yet. Apply it by hand (adjust life, move cards, etc.), then confirm.');
    addButton('Done', () => api.respond({ done: true }), 'btn btn--primary');
    return {};
  },
};

function pickAction(actions, api) {
  if (!actions?.length) return;
  if (actions.length === 1) {
    api.respond(actions[0]);
    return;
  }
  // Several options for the same card (two abilities, two faces): ask which.
  TITLE().textContent = 'Which one?';
  BODY().replaceChildren();
  ACTIONS().replaceChildren();
  const grid = document.createElement('div');
  grid.className = 'choice-grid';
  for (const action of actions) {
    const btn = document.createElement('button');
    btn.className = 'choice';
    btn.textContent = action.label;
    btn.addEventListener('click', () => api.respond(action));
    grid.append(btn);
  }
  BODY().append(grid);
  addButton('Back', () => api.rerender(), 'btn btn--ghost btn--small');
}

function renderOrdering(items, hint, submit, api) {
  const order = items.map((i) => i.id);
  const list = document.createElement('div');
  list.className = 'ordering';
  BODY().append(list);
  note(hint);

  const draw = () => {
    list.replaceChildren();
    order.forEach((id, index) => {
      const item = items.find((i) => i.id === id);
      const row = document.createElement('div');
      row.className = 'ordering__item';
      const num = document.createElement('span');
      num.className = 'ordering__index';
      num.textContent = String(index + 1);
      const label = document.createElement('span');
      label.textContent = item.label;
      row.append(num, label);
      if (index > 0) {
        const up = document.createElement('button');
        up.className = 'btn btn--small btn--ghost';
        up.textContent = '↑';
        up.addEventListener('click', () => {
          [order[index - 1], order[index]] = [order[index], order[index - 1]];
          draw();
        });
        row.append(up);
      }
      list.append(row);
    });
  };
  draw();
  addButton('Confirm order', () => submit(order), 'btn btn--primary');
  void api;
  return {};
}

export { RENDERERS };
