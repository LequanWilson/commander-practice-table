/**
 * Card rendering.
 *
 * One function builds every card element in the app, so a card looks the same
 * in hand, on the battlefield, in a prompt picker and in the graveyard viewer.
 * Art comes from the local image proxy (/img), which caches to disk, so the
 * second game is instant and works offline.
 */

const CARD_BACK = 'card--back';

/** Scryfall image, via our caching proxy. */
export function imageUrl(objView, size = 'normal') {
  const id = objView?.scryfallId ?? objView?.cardId;
  if (id) return `/img?id=${id}&size=${size}`;
  // The engine ships the full Scryfall URL; rewrite it to go through the proxy
  // so we get disk caching and don't hammer their CDN.
  const direct = size === 'small' ? objView?.imageSmall : objView?.image;
  if (!direct) return null;
  const match = /\/([a-f0-9]{1})\/([a-f0-9]{1})\/([a-f0-9-]{36})\./i.exec(direct);
  if (match) return `/img?id=${match[3]}&size=${size}`;
  return direct;
}

/**
 * Builds a card element.
 *
 * @param {object} obj the object view from the server
 * @param {object} [opts]
 * @param {'battlefield'|'hand'|'pile'|'picker'|'stack'} [opts.context]
 * @param {boolean} [opts.small] use the small art
 * @returns {HTMLElement}
 */
export function renderCard(obj, opts = {}) {
  const { context = 'battlefield', small = false } = opts;
  const el = document.createElement('div');
  el.className = 'card';
  el.dataset.id = obj.id;
  el.dataset.context = context;

  if (obj.hidden) {
    el.classList.add(CARD_BACK);
    el.append(buildFace({ name: '', typeLine: '' }));
    return el;
  }

  el.dataset.name = obj.name ?? '';

  // Face-down permanents show the back but are still a known object.
  if (obj.faceDown) {
    el.classList.add(CARD_BACK);
    el.append(buildFace({ name: '', typeLine: '' }));
  } else {
    const url = imageUrl(obj, small ? 'small' : 'normal');
    if (url) {
      const img = document.createElement('img');
      img.className = 'card__img';
      img.loading = 'lazy';
      img.decoding = 'async';
      img.alt = obj.name ?? '';
      img.src = url;
      // If the art can't load we still want a readable card.
      img.addEventListener('error', () => {
        img.remove();
        el.append(buildFace(obj));
      });
      el.append(img);
    } else {
      el.append(buildFace(obj));
    }
  }

  applyState(el, obj, context);
  return el;
}

/** The text-only fallback face. */
function buildFace(obj) {
  const face = document.createElement('div');
  face.className = 'card__face';
  if (obj.name) {
    const name = document.createElement('div');
    name.className = 'card__name';
    name.textContent = obj.name;
    face.append(name);
  }
  if (obj.typeLine) {
    const type = document.createElement('div');
    type.className = 'card__type';
    type.textContent = obj.typeLine;
    face.append(type);
  }
  if (obj.manaCost) {
    const cost = document.createElement('div');
    cost.className = 'card__cost';
    cost.textContent = obj.manaCost;
    face.append(cost);
  }
  return face;
}

/** Status classes and the badges that sit on top of the art. */
export function applyState(el, obj, context = 'battlefield') {
  el.classList.toggle('is-tapped', Boolean(obj.tapped));
  el.classList.toggle('is-attacking', Boolean(obj.attacking));
  el.classList.toggle('is-blocking', Boolean(obj.blocking?.length));
  el.classList.toggle('is-summoning-sick', Boolean(obj.summoningSick));

  if (context !== 'battlefield' && context !== 'picker' && context !== 'pile') return;

  // Counters.
  for (const old of el.querySelectorAll('.card__counters, .card__pt, .card__damage')) old.remove();

  const counters = Object.entries(obj.counters ?? {}).filter(([, n]) => n > 0);
  if (counters.length) {
    const wrap = document.createElement('div');
    wrap.className = 'card__counters';
    for (const [type, n] of counters) {
      const badge = document.createElement('span');
      badge.className = 'counter';
      if (type === '+1/+1') badge.classList.add('counter--plus');
      else if (type === '-1/-1') badge.classList.add('counter--minus');
      else if (type === 'loyalty' || type === 'defense') badge.classList.add('counter--loyalty');
      badge.textContent = type === '+1/+1' || type === '-1/-1' ? `${n}${type}` : `${n} ${type}`;
      wrap.append(badge);
    }
    el.append(wrap);
  }

  // Power/toughness, loyalty, or defense.
  const pt = ptLabel(obj);
  if (pt) {
    const box = document.createElement('div');
    box.className = 'card__pt';
    box.textContent = pt.text;
    if (pt.buffed) box.classList.add('is-buffed');
    if (pt.debuffed) box.classList.add('is-debuffed');
    el.append(box);
  }

  // Marked damage.
  if (obj.damage > 0) {
    const dmg = document.createElement('div');
    dmg.className = 'card__damage';
    dmg.textContent = obj.damage;
    el.append(dmg);
  }
}

function ptLabel(obj) {
  if (obj.loyalty !== null && obj.loyalty !== undefined) {
    return { text: String(obj.loyalty) };
  }
  if (obj.defense !== null && obj.defense !== undefined) {
    return { text: String(obj.defense) };
  }
  if (obj.power === null || obj.power === undefined) return null;
  // Compare against printed values so buffs show in green.
  const base = obj.basePower ?? null;
  const buffed = base !== null && obj.power > base;
  const debuffed = base !== null && obj.power < base;
  return { text: `${obj.power}/${obj.toughness}`, buffed, debuffed };
}

/** Human-readable card text for the hover preview. */
export function previewText(obj) {
  if (!obj || obj.hidden) return '';
  const lines = [];
  if (obj.name) lines.push(obj.name);
  if (obj.manaCost) lines[0] += `   ${obj.manaCost}`;
  if (obj.typeLine) lines.push(obj.typeLine);
  if (obj.oracleText) lines.push('', obj.oracleText);

  const extras = [];
  if (obj.power !== null && obj.power !== undefined) extras.push(`${obj.power}/${obj.toughness}`);
  const counters = Object.entries(obj.counters ?? {}).filter(([, n]) => n > 0);
  if (counters.length) extras.push(counters.map(([t, n]) => `${n} ${t}`).join(', '));
  if (obj.damage > 0) extras.push(`${obj.damage} damage marked`);
  if (obj.keywords?.length) extras.push(obj.keywords.join(', '));
  if (extras.length) lines.push('', extras.join('  ·  '));

  return lines.join('\n');
}

/** Sorts battlefield permanents so the board reads consistently. */
export function sortPermanents(objects) {
  const weight = (o) => {
    if (o.typeLine?.includes('Creature')) return 0;
    if (o.typeLine?.includes('Planeswalker')) return 1;
    if (o.typeLine?.includes('Battle')) return 2;
    return 3;
  };
  return [...objects].sort((a, b) => weight(a) - weight(b) || (a.name ?? '').localeCompare(b.name ?? ''));
}

/** True when a permanent belongs in the back (land) row. */
export function isBackRow(obj) {
  const type = obj.typeLine ?? '';
  if (type.includes('Creature')) return false;
  if (type.includes('Planeswalker')) return false;
  if (type.includes('Battle')) return false;
  return true;
}
