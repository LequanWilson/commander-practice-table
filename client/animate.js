/**
 * Animation.
 *
 * Two mechanisms:
 *
 *  1. FLIP for card movement. Before a re-render we measure every card's
 *     rectangle; after the re-render we measure again and animate the
 *     difference. A card that moves from hand to battlefield therefore *flies*
 *     there, without any zone-specific animation code. Cards that appear from a
 *     hidden zone (a draw, a token) fly out of the pile they came from.
 *
 *  2. Effect cues. The engine emits events ("damage", "tap", "combat_damage")
 *     and each gets a short, readable flourish: damage numbers pop and the
 *     target shakes, attackers lunge, triggers flash gold, dying permanents
 *     desaturate and shrink.
 *
 * Everything respects prefers-reduced-motion.
 */

const REDUCED = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const FLIGHT = () => document.getElementById('flight');
const FLOATERS = () => document.getElementById('floaters');

/** Speed multiplier, so the whole table can be slowed down or sped up. */
export const settings = { speed: 1, enabled: !REDUCED };

const dur = (ms) => (settings.enabled ? ms / settings.speed : 0);

// ------------------------------------------------------------------ FLIP ---

/**
 * Snapshots the position of every card currently on screen.
 * @returns {Map<string, DOMRect>}
 */
export function snapshotPositions(root = document) {
  const map = new Map();
  for (const el of root.querySelectorAll('.card[data-id]')) {
    const rect = el.getBoundingClientRect();
    if (rect.width > 0) map.set(el.dataset.id, rect);
  }
  return map;
}

/**
 * Animates cards from their old positions to their new ones.
 *
 * @param {Map<string, DOMRect>} before snapshot taken before the re-render
 * @param {object} [opts]
 * @param {Map<string, DOMRect>} [opts.origins] fallback origin per card id,
 *        used for cards that weren't on screen before (draws, tokens)
 */
export function playFlip(before, { origins = new Map() } = {}) {
  if (!settings.enabled) return;

  for (const el of document.querySelectorAll('.card[data-id]')) {
    const id = el.dataset.id;
    const now = el.getBoundingClientRect();
    if (now.width === 0) continue;

    const old = before.get(id) ?? origins.get(id);
    if (!old) continue;

    const dx = old.left - now.left;
    const dy = old.top - now.top;
    const sx = old.width / now.width;
    const sy = old.height / now.height;

    // Ignore sub-pixel noise and in-place re-renders.
    if (Math.abs(dx) < 2 && Math.abs(dy) < 2 && Math.abs(sx - 1) < 0.03) continue;

    const distance = Math.hypot(dx, dy);
    const ms = dur(Math.min(560, 190 + distance * 0.42));
    // A card that stays tapped must keep its rotation through the flight.
    const resting = el.classList.contains('is-tapped') ? 'rotate(14deg) scale(0.97)' : '';

    el.style.zIndex = '70';
    el.animate(
      [
        {
          transform: `translate(${dx}px, ${dy}px) scale(${sx.toFixed(3)}, ${sy.toFixed(3)})`,
          offset: 0,
        },
        // A slight overshoot gives the motion weight, like Arena's card snap.
        {
          transform: `translate(${(dx * 0.04).toFixed(1)}px, ${(dy * 0.04).toFixed(1)}px) scale(1.03)`,
          offset: 0.82,
        },
        { transform: resting || 'none', offset: 1 },
      ],
      { duration: ms, easing: 'cubic-bezier(0.22, 0.95, 0.3, 1)', fill: 'none' }
    ).addEventListener('finish', () => {
      el.style.zIndex = '';
    });
  }
}

/**
 * Where a card should appear to come from when it wasn't on screen before.
 * @returns {Map<string, DOMRect>}
 */
export function pileOrigins(ids, pileSelector) {
  const pile = document.querySelector(pileSelector);
  const map = new Map();
  if (!pile) return map;
  const rect = pile.getBoundingClientRect();
  for (const id of ids) map.set(id, rect);
  return map;
}

// ------------------------------------------------------------- flourishes ---

/** The on-screen element for a game object, if it's rendered. */
function elementFor(objectId) {
  return document.querySelector(`.card[data-id="${cssEscape(objectId)}"]`);
}

function playerElement(playerId) {
  return document.querySelector(`.nameplate[data-player="${cssEscape(playerId)}"]`);
}

function cssEscape(value) {
  return String(value).replace(/["\\]/g, '\\$&');
}

function centerOf(el) {
  const r = el.getBoundingClientRect();
  const table = document.getElementById('table').getBoundingClientRect();
  return { x: r.left + r.width / 2 - table.left, y: r.top + r.height / 2 - table.top };
}

/**
 * Counts an element's text from one number to another. Life totals that tick
 * read far better than ones that snap, and the motion draws the eye to the
 * player who just took damage.
 */
export function rollNumber(el, from, to, ms = 420) {
  if (!settings.enabled || from === to) {
    el.textContent = to;
    return;
  }
  const duration = dur(ms);
  if (duration === 0) {
    el.textContent = to;
    return;
  }
  const start = performance.now();
  const step = (now) => {
    const t = Math.min(1, (now - start) / duration);
    // Ease out, so it slows as it lands on the final value.
    const eased = 1 - (1 - t) ** 3;
    el.textContent = Math.round(from + (to - from) * eased);
    if (t < 1) requestAnimationFrame(step);
    else el.textContent = to;
  };
  requestAnimationFrame(step);
}

/** A number that rises and fades above a target. */
export function floatNumber(target, text, kind = 'damage') {
  if (!settings.enabled || !target) return;
  const layer = FLOATERS();
  if (!layer) return;
  const { x, y } = centerOf(target);
  const node = document.createElement('div');
  node.className = `floater floater--${kind}`;
  node.textContent = text;
  node.style.left = `${x}px`;
  node.style.top = `${y}px`;
  layer.append(node);
  setTimeout(() => node.remove(), dur(1200) + 60);
}

function shake(el) {
  if (!settings.enabled || !el) return;
  el.classList.remove('shake');
  // Force a reflow so the class re-triggers the animation.
  void el.offsetWidth;
  el.classList.add('shake');
  setTimeout(() => el.classList.remove('shake'), dur(360) + 40);
}

function flash(el, className, ms) {
  if (!settings.enabled || !el) return;
  el.classList.add(className);
  setTimeout(() => el.classList.remove(className), dur(ms) + 60);
}

/**
 * Plays the flourish for one engine cue.
 * @param {object} cue
 * @param {object} view the current game view, for names and numbers
 */
export function playCue(cue, view) {
  if (!settings.enabled) return;

  switch (cue.type) {
    case 'damage': {
      if (cue.targetPlayer) {
        const plate = playerElement(cue.targetPlayer);
        floatNumber(plate, `-${cue.amount}`, 'damage');
        shake(plate);
      } else if (cue.targetObject) {
        const el = elementFor(cue.targetObject);
        floatNumber(el, `-${cue.amount}`, 'damage');
        shake(el);
      }
      break;
    }

    case 'life': {
      const plate = playerElement(cue.player);
      floatNumber(plate, cue.delta > 0 ? `+${cue.delta}` : `${cue.delta}`, cue.delta > 0 ? 'life' : 'damage');
      break;
    }

    case 'counters': {
      const el = elementFor(cue.objectId);
      floatNumber(el, `+${cue.amount} ${cue.counterType}`, 'counter');
      break;
    }

    case 'combat_damage': {
      // Lunge every attacker toward whatever it hit, then let the damage cues
      // that follow draw the numbers.
      for (const hit of cue.hits ?? []) {
        const el = elementFor(hit.sourceId);
        if (el) flash(el, 'lunge', 440);
      }
      break;
    }

    case 'attackers_declared': {
      for (const attackerId of Object.keys(cue.attackers ?? {})) {
        const el = elementFor(attackerId);
        if (el) flash(el, 'lunge', 440);
      }
      break;
    }

    case 'stack_push': {
      const el = elementFor(cue.object?.sourceId);
      if (el) flash(el, 'trigger-flash', 600);
      break;
    }

    case 'zone_change': {
      // A permanent leaving the battlefield for the graveyard gets the death
      // treatment; the FLIP pass then carries it to the pile.
      if (cue.from === 'battlefield' && (cue.to === 'graveyard' || cue.to === 'exile')) {
        const el = elementFor(cue.objectId);
        if (el) flash(el, 'dying', 420);
      }
      break;
    }

    case 'tap': {
      const el = elementFor(cue.objectId);
      // The CSS transition on .is-tapped handles the rotation; nudge the
      // element so the change is noticeable even when it's off to one side.
      if (el && cue.tapped) flash(el, 'trigger-flash', 350);
      break;
    }

    case 'token_created': {
      const el = elementFor(cue.objectId);
      if (el) {
        el.animate(
          [
            { transform: 'scale(0.2) rotate(-12deg)', opacity: 0 },
            { transform: 'scale(1.08)', opacity: 1, offset: 0.75 },
            { transform: 'none', opacity: 1 },
          ],
          { duration: dur(340), easing: 'cubic-bezier(0.22, 0.95, 0.3, 1)' }
        );
      }
      break;
    }

    case 'player_lost': {
      const plate = playerElement(cue.player);
      if (plate) floatNumber(plate, 'OUT', 'damage');
      break;
    }

    default:
      break;
  }
  void view;
}

/**
 * Draws targeting and combat arrows between elements.
 * @param {Array<{from:string, to:string, kind:string}>} links element selectors
 */
export function drawArrows(links) {
  const svg = document.getElementById('arrows');
  if (!svg) return;
  svg.innerHTML = '';
  if (!links.length) return;

  const table = document.getElementById('table').getBoundingClientRect();
  svg.setAttribute('viewBox', `0 0 ${table.width} ${table.height}`);
  svg.setAttribute('width', table.width);
  svg.setAttribute('height', table.height);

  for (const link of links) {
    const fromEl = document.querySelector(link.from);
    const toEl = document.querySelector(link.to);
    if (!fromEl || !toEl) continue;

    const a = centerOf(fromEl);
    const b = centerOf(toEl);
    // A quadratic curve bowed perpendicular to the line reads better than a
    // straight line when several arrows overlap.
    const mx = (a.x + b.x) / 2;
    const my = (a.y + b.y) / 2;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy) || 1;
    const bow = Math.min(70, len * 0.22);
    const cx = mx - (dy / len) * bow;
    const cy = my + (dx / len) * bow;

    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', `M ${a.x} ${a.y} Q ${cx} ${cy} ${b.x} ${b.y}`);
    path.setAttribute('class', `arrow-path arrow-path--${link.kind}`);
    svg.append(path);

    // Arrowhead, rotated along the curve's final tangent.
    const angle = (Math.atan2(b.y - cy, b.x - cx) * 180) / Math.PI;
    const head = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
    head.setAttribute('points', '0,-5 11,0 0,5');
    head.setAttribute('class', 'arrow-head');
    head.setAttribute('transform', `translate(${b.x} ${b.y}) rotate(${angle})`);
    head.style.color =
      link.kind === 'attack' ? 'var(--danger)' : link.kind === 'block' ? 'var(--info)' : 'var(--gold)';
    svg.append(head);
  }
}

export function clearArrows() {
  const svg = document.getElementById('arrows');
  if (svg) svg.innerHTML = '';
}
