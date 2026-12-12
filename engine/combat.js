/**
 * The combat phase (CR 506-511) with multiplayer attack declaration (CR 802).
 *
 * Attackers choose a defender per creature -- any opponent, or a planeswalker or
 * battle that opponent controls -- which is what makes Commander combat feel
 * different from a duel.
 */

import { Phase, Step, Ev, Req, Zone, CardType } from './types.js';
import { expireEffects } from './layers.js';
import { beginStep, endStep, priorityLoop, runStep } from './flow.js';
import { hasProtectionFrom } from './targeting.js';

export class CombatState {
  constructor() {
    /** @type {Map<string, {defender:string, defenderType:string}>} attacker id -> defender */
    this.attackers = new Map();
    /** @type {Map<string, string[]>} blocker id -> attacker ids it blocks */
    this.blockers = new Map();
    /** @type {Map<string, string[]>} attacker id -> ordered blocker ids */
    this.damageOrder = new Map();
    /** Attackers that were blocked, even if all blockers later left combat. */
    this.wasBlocked = new Set();
    this.firstStrikeDone = false;
  }

  addAttacker(obj, defender, defenderType = 'player') {
    this.attackers.set(obj.id, { defender, defenderType });
    obj.attacking = defender;
  }

  remove(objId) {
    this.attackers.delete(objId);
    this.blockers.delete(objId);
    this.damageOrder.delete(objId);
    for (const [blockerId, list] of this.blockers) {
      const next = list.filter((id) => id !== objId);
      if (next.length !== list.length) this.blockers.set(blockerId, next);
    }
    for (const [attackerId, list] of this.damageOrder) {
      this.damageOrder.set(
        attackerId,
        list.filter((id) => id !== objId)
      );
    }
  }

  blockersOf(attackerId) {
    return this.damageOrder.get(attackerId) ?? [];
  }

  isBlocked(attackerId) {
    return this.wasBlocked.has(attackerId);
  }

  view() {
    return {
      attackers: Object.fromEntries(this.attackers),
      blockers: Object.fromEntries([...this.blockers].map(([k, v]) => [k, [...v]])),
      damageOrder: Object.fromEntries([...this.damageOrder].map(([k, v]) => [k, [...v]])),
      blocked: [...this.wasBlocked],
    };
  }
}

export function* runCombatPhase(game) {
  game.phase = Phase.COMBAT;
  game.combat = new CombatState();
  game.touch();
  game.emitClient({ type: 'phase', phase: Phase.COMBAT, step: Step.BEGIN_COMBAT });
  yield* game.emit({ type: Ev.PHASE_BEGIN, phase: Phase.COMBAT, player: game.activePlayerId });

  // --- Beginning of combat step (CR 507) ---
  yield* runStep(game, Step.BEGIN_COMBAT);
  if (game.gameOver) return;

  // --- Declare attackers (CR 508) ---
  yield* declareAttackersStep(game);
  if (game.gameOver) return;

  if (game.combat.attackers.size > 0) {
    // --- Declare blockers (CR 509) ---
    yield* declareBlockersStep(game);
    if (game.gameOver) return;

    // --- Combat damage, with a first-strike step if needed (CR 510) ---
    yield* combatDamageSteps(game);
    if (game.gameOver) return;
  }

  // --- End of combat step (CR 511) ---
  yield* beginStep(game, Step.END_OF_COMBAT);
  yield* priorityLoop(game);
  yield* endStep(game, Step.END_OF_COMBAT);

  // CR 511.3 -- creatures are removed from combat as the step ends.
  for (const obj of game.battlefield) {
    obj.attacking = null;
    obj.blocking = [];
    obj.blockedBy = [];
    obj.removedFromCombat = false;
  }
  expireEffects(game, 'end_of_combat');
  game.combat = null;
  game.touch();
}

// ------------------------------------------------------ declare attackers ---

function* declareAttackersStep(game) {
  yield* beginStep(game, Step.DECLARE_ATTACKERS);
  const attackerId = game.activePlayerId;
  const player = game.player(attackerId);

  const candidates = game.battlefield.filter((o) => canAttack(game, o, attackerId));
  const defenders = legalDefenders(game, attackerId);

  if (candidates.length > 0 && defenders.length > 0) {
    const answer = yield game.req(Req.DECLARE_ATTACKERS, attackerId, {
      prompt: 'Declare attackers',
      candidates: candidates.map((o) => ({
        id: o.id,
        name: o.chars.name,
        power: o.power,
        toughness: o.toughness,
        mustAttack: Boolean(o.chars.mustAttack || o.chars.attacksEachCombatIfAble),
        vigilance: o.hasKeyword('vigilance'),
      })),
      defenders,
      check: (res) => validateAttackers(game, attackerId, res, candidates, defenders),
    });

    for (const decl of answer.attackers ?? []) {
      const obj = game.object(decl.attacker);
      const def = defenders.find((d) => d.id === decl.defender);
      game.combat.addAttacker(obj, decl.defender, def.type);
      // CR 508.1f -- attacking taps the creature unless it has vigilance.
      if (!obj.hasKeyword('vigilance')) game.tap(obj);
    }

    if (game.combat.attackers.size > 0) {
      const names = [...game.combat.attackers.keys()].map((id) => game.object(id).chars.name);
      game.logEvent(`${player.name} attacks with ${names.join(', ')}.`);
      game.emitClient({ type: 'attackers_declared', attackers: game.combat.view().attackers });
      game.touch();

      // CR 508.2 -- "whenever a creature attacks" triggers, all at once.
      for (const [objId, { defender, defenderType }] of game.combat.attackers) {
        const obj = game.object(objId);
        yield* game.emit({
          type: Ev.ATTACKS,
          object: obj,
          attacker: obj,
          defender,
          defenderType,
          controller: obj.controller,
        });
      }
      // "Whenever you attack" / "whenever one or more creatures attack a player".
      const attackedPlayers = new Set(
        [...game.combat.attackers.values()].filter((v) => v.defenderType === 'player').map((v) => v.defender)
      );
      for (const defenderId of attackedPlayers) {
        yield* game.emit({
          type: Ev.ATTACKED_PLAYER,
          player: defenderId,
          attackingPlayer: attackerId,
          attackers: [...game.combat.attackers.keys()]
            .filter((id) => game.combat.attackers.get(id).defender === defenderId)
            .map((id) => game.object(id)),
        });
      }
    }
  }

  yield* priorityLoop(game);
  yield* endStep(game, Step.DECLARE_ATTACKERS);
}

/** CR 508.1a-c -- attack legality. */
export function canAttack(game, obj, attackerId) {
  if (obj.controller !== attackerId) return false;
  if (!obj.isCreature) return false;
  if (obj.zone !== Zone.BATTLEFIELD) return false;
  if (obj.tapped) return false;
  if (obj.phasedOut) return false;
  if (obj.summoningSick) return false;
  if (obj.hasKeyword('defender') && !obj.chars.canAttackWithDefender) return false;
  if (obj.chars.cantAttack) return false;
  return true;
}

/** Opponents, plus the planeswalkers and battles they control (CR 506.2, 508.1). */
export function legalDefenders(game, attackerId) {
  const out = [];
  for (const p of game.livePlayers) {
    if (p.id === attackerId) continue;
    if (p.cantBeAttacked) continue;
    out.push({ id: p.id, type: 'player', label: p.name });
  }
  for (const obj of game.battlefield) {
    if (obj.controller === attackerId) continue;
    if (obj.is(CardType.PLANESWALKER)) {
      out.push({ id: obj.id, type: 'planeswalker', label: obj.chars.name, controller: obj.controller });
    }
    // Battles are attacked by the player who doesn't protect them (CR 310.6).
    if (obj.is(CardType.BATTLE) && obj.protector !== attackerId) {
      out.push({ id: obj.id, type: 'battle', label: obj.chars.name, controller: obj.controller });
    }
  }
  return out;
}

function validateAttackers(game, attackerId, res, candidates, defenders) {
  const decls = res?.attackers;
  if (!Array.isArray(decls)) return { error: 'expected { attackers: [{attacker, defender}] }' };

  const seen = new Set();
  for (const d of decls) {
    const obj = candidates.find((o) => o.id === d.attacker);
    if (!obj) return { error: `${d.attacker} cannot attack` };
    if (seen.has(d.attacker)) return { error: 'a creature can only attack once' };
    seen.add(d.attacker);
    if (!defenders.some((def) => def.id === d.defender)) return { error: 'illegal defender' };
  }

  // CR 508.1d -- attack requirements ("attacks each combat if able") must be met.
  for (const obj of candidates) {
    if ((obj.chars.mustAttack || obj.chars.attacksEachCombatIfAble) && !seen.has(obj.id)) {
      return { error: `${obj.chars.name} must attack this combat if able` };
    }
  }
  return true;
}

// ------------------------------------------------------- declare blockers ---

function* declareBlockersStep(game) {
  yield* beginStep(game, Step.DECLARE_BLOCKERS);
  const combat = game.combat;

  // Each defending player declares blockers, in turn order (CR 509.1).
  const defendingPlayers = new Set();
  for (const { defender, defenderType } of combat.attackers.values()) {
    if (defenderType === 'player') defendingPlayers.add(defender);
    else {
      const obj = game.object(defender);
      if (obj) defendingPlayers.add(obj.controller);
    }
  }

  for (const defenderId of game.apnapOrder().filter((id) => defendingPlayers.has(id))) {
    const attackersAgainstThem = [...combat.attackers.entries()].filter(([, v]) => {
      if (v.defenderType === 'player') return v.defender === defenderId;
      return game.object(v.defender)?.controller === defenderId;
    });
    const candidates = game.battlefield.filter((o) => canBlock(game, o, defenderId));
    if (candidates.length === 0 || attackersAgainstThem.length === 0) continue;

    const answer = yield game.req(Req.DECLARE_BLOCKERS, defenderId, {
      prompt: 'Declare blockers',
      attackers: attackersAgainstThem.map(([id, v]) => ({
        id,
        name: game.object(id).chars.name,
        power: game.object(id).power,
        toughness: game.object(id).toughness,
        keywords: game.object(id).chars.keywords,
        defender: v.defender,
        defenderType: v.defenderType,
        menace: game.object(id).hasKeyword('menace'),
      })),
      candidates: candidates.map((o) => ({
        id: o.id,
        name: o.chars.name,
        power: o.power,
        toughness: o.toughness,
        keywords: o.chars.keywords,
        canBlockCount: 1 + (o.chars.canBlockAdditional ?? 0),
      })),
      check: (res) => validateBlockers(game, defenderId, res, candidates, attackersAgainstThem),
    });

    for (const decl of answer.blocks ?? []) {
      const blocker = game.object(decl.blocker);
      combat.blockers.set(decl.blocker, decl.attackers);
      blocker.blocking = [...decl.attackers];
      for (const attackerId of decl.attackers) {
        const attacker = game.object(attackerId);
        attacker.blockedBy.push(decl.blocker);
        combat.wasBlocked.add(attackerId);
      }
    }
  }

  // CR 509.2 -- the attacking player orders the blockers of each attacker.
  for (const attackerId of combat.attackers.keys()) {
    const attacker = game.object(attackerId);
    if (!attacker) continue;
    const blockers = attacker.blockedBy;
    if (blockers.length === 0) continue;
    if (blockers.length === 1) {
      combat.damageOrder.set(attackerId, [...blockers]);
      continue;
    }
    const answer = yield game.req(Req.ORDER_BLOCKERS, attacker.controller, {
      prompt: `Order the creatures blocking ${attacker.chars.name} (damage is assigned in this order)`,
      attackerId,
      blockers: blockers.map((id) => ({
        id,
        name: game.object(id).chars.name,
        power: game.object(id).power,
        toughness: game.object(id).toughness,
      })),
      check: (res) => {
        const order = res?.order ?? [];
        if (order.length !== blockers.length) return { error: 'order every blocker' };
        if (!order.every((id) => blockers.includes(id))) return { error: 'unknown blocker' };
        return true;
      },
    });
    combat.damageOrder.set(attackerId, answer.order);
  }

  if (combat.blockers.size > 0) {
    game.emitClient({ type: 'blockers_declared', blockers: combat.view().blockers });
    for (const [blockerId, attackerIds] of combat.blockers) {
      const blocker = game.object(blockerId);
      game.logEvent(
        `${blocker.chars.name} blocks ${attackerIds.map((id) => game.object(id).chars.name).join(' and ')}.`
      );
      yield* game.emit({ type: Ev.BLOCKS, object: blocker, blocker, attackers: attackerIds.map((id) => game.object(id)) });
    }
    for (const attackerId of combat.wasBlocked) {
      const attacker = game.object(attackerId);
      if (attacker) {
        yield* game.emit({ type: Ev.BLOCKED, object: attacker, attacker, blockers: attacker.blockedBy });
      }
    }
  }
  game.touch();

  yield* priorityLoop(game);
  yield* endStep(game, Step.DECLARE_BLOCKERS);
}

/** CR 509.1a -- block legality. */
export function canBlock(game, obj, defenderId) {
  if (obj.controller !== defenderId) return false;
  if (!obj.isCreature) return false;
  if (obj.zone !== Zone.BATTLEFIELD) return false;
  if (obj.tapped) return false;
  if (obj.phasedOut) return false;
  if (obj.chars.cantBlock) return false;
  if (obj.attacking) return false;
  return true;
}

/** CR 509.1b -- evasion checks for one attacker/blocker pair. */
export function canBlockAttacker(game, blocker, attacker) {
  if (attacker.chars.cantBeBlocked) return false;
  if (attacker.hasKeyword('flying') && !blocker.hasKeyword('flying') && !blocker.hasKeyword('reach')) {
    return false;
  }
  if (attacker.hasKeyword('shadow') !== blocker.hasKeyword('shadow')) return false;
  if (attacker.hasKeyword('horsemanship') && !blocker.hasKeyword('horsemanship')) return false;
  if (attacker.hasKeyword('fear')) {
    const ok = blocker.chars.colors.includes('B') || blocker.is(CardType.ARTIFACT);
    if (!ok) return false;
  }
  if (attacker.hasKeyword('intimidate')) {
    const shared = attacker.chars.colors.some((c) => blocker.chars.colors.includes(c));
    if (!shared && !blocker.is(CardType.ARTIFACT)) return false;
  }
  if (attacker.hasKeyword('skulk') && blocker.power > attacker.power) return false;
  // Protection stops blocking too (CR 702.16e).
  if (hasProtectionFrom(attacker, { controller: blocker.controller, source: blocker, card: blocker }, game)) {
    return false;
  }
  if (blocker.script?.blockRestriction) {
    try {
      if (!blocker.script.blockRestriction(attacker, { game, self: blocker })) return false;
    } catch {
      /* ignore a broken restriction rather than forbid the block */
    }
  }
  return true;
}

function validateBlockers(game, defenderId, res, candidates, attackersAgainstThem) {
  const blocks = res?.blocks;
  if (!Array.isArray(blocks)) return { error: 'expected { blocks: [{blocker, attackers}] }' };

  const attackerIds = new Set(attackersAgainstThem.map(([id]) => id));
  const usedBlockers = new Set();
  const blockCount = new Map();

  for (const b of blocks) {
    const blocker = candidates.find((o) => o.id === b.blocker);
    if (!blocker) return { error: `${b.blocker} cannot block` };
    if (usedBlockers.has(b.blocker)) return { error: 'a creature can only be declared as a blocker once' };
    usedBlockers.add(b.blocker);

    const list = b.attackers ?? [];
    if (list.length === 0) return { error: 'a blocker must block something' };
    const allowed = 1 + (blocker.chars.canBlockAdditional ?? 0);
    if (list.length > allowed) {
      return { error: `${blocker.chars.name} can only block ${allowed} creature(s)` };
    }
    for (const attackerId of list) {
      if (!attackerIds.has(attackerId)) return { error: 'that creature is not attacking you' };
      const attacker = game.object(attackerId);
      if (!canBlockAttacker(game, blocker, attacker)) {
        return { error: `${blocker.chars.name} cannot block ${attacker.chars.name}` };
      }
      blockCount.set(attackerId, (blockCount.get(attackerId) ?? 0) + 1);
    }
  }

  // CR 702.110 -- menace needs two or more blockers.
  for (const [attackerId, n] of blockCount) {
    const attacker = game.object(attackerId);
    if (attacker.hasKeyword('menace') && n < 2) {
      return { error: `${attacker.chars.name} has menace and must be blocked by two or more creatures` };
    }
  }
  return true;
}

// ----------------------------------------------------------- damage steps ---

function* combatDamageSteps(game) {
  const needsFirstStrike = [...allCombatants(game)].some(
    (o) => o.hasKeyword('first strike') || o.hasKeyword('double strike')
  );

  if (needsFirstStrike) {
    yield* beginStep(game, Step.FIRST_STRIKE_DAMAGE);
    yield* dealCombatDamage(game, { firstStrike: true });
    yield* game.checkStateBasedActions();
    yield* priorityLoop(game);
    yield* endStep(game, Step.FIRST_STRIKE_DAMAGE);
    if (game.gameOver) return;
  }

  yield* beginStep(game, Step.COMBAT_DAMAGE);
  yield* dealCombatDamage(game, { firstStrike: false });
  yield* game.checkStateBasedActions();
  yield* priorityLoop(game);
  yield* endStep(game, Step.COMBAT_DAMAGE);
}

function* allCombatants(game) {
  for (const id of game.combat.attackers.keys()) {
    const obj = game.object(id);
    if (obj) yield obj;
  }
  for (const id of game.combat.blockers.keys()) {
    const obj = game.object(id);
    if (obj) yield obj;
  }
}

/**
 * CR 510.1 -- all combat damage is dealt simultaneously, so we gather every
 * assignment first and apply it afterwards.
 */
function* dealCombatDamage(game, { firstStrike }) {
  const combat = game.combat;
  const assignments = [];

  const dealsNow = (obj) => {
    if (!obj || obj.zone !== Zone.BATTLEFIELD) return false;
    if (obj.removedFromCombat) return false;
    const fs = obj.hasKeyword('first strike');
    const ds = obj.hasKeyword('double strike');
    return firstStrike ? fs || ds : !fs || ds;
  };

  // --- Attackers ---
  for (const [attackerId, { defender, defenderType }] of combat.attackers) {
    const attacker = game.object(attackerId);
    if (!dealsNow(attacker)) continue;
    const power = attacker.power;
    if (power <= 0) continue;

    const blockers = combat
      .blockersOf(attackerId)
      .map((id) => game.object(id))
      .filter((o) => o && o.zone === Zone.BATTLEFIELD && !o.removedFromCombat);

    if (!combat.isBlocked(attackerId)) {
      // Unblocked: all damage to the defending player, planeswalker or battle.
      const target = defenderType === 'player' ? game.player(defender) : game.object(defender);
      if (target) assignments.push({ source: attacker, target, amount: power });
      continue;
    }

    if (blockers.length === 0) {
      // Blocked but every blocker left combat: a blocked creature deals no
      // damage unless it has trample (CR 510.1a).
      if (attacker.hasKeyword('trample')) {
        const target = defenderType === 'player' ? game.player(defender) : game.object(defender);
        if (target) assignments.push({ source: attacker, target, amount: power });
      }
      continue;
    }

    const plan = yield* assignAttackerDamage(game, attacker, blockers, power, defender, defenderType);
    assignments.push(...plan);
  }

  // --- Blockers ---
  for (const [blockerId, attackerIds] of combat.blockers) {
    const blocker = game.object(blockerId);
    if (!dealsNow(blocker)) continue;
    const power = blocker.power;
    if (power <= 0) continue;
    const live = attackerIds
      .map((id) => game.object(id))
      .filter((o) => o && o.zone === Zone.BATTLEFIELD && !o.removedFromCombat);
    if (live.length === 0) continue;
    if (live.length === 1) {
      assignments.push({ source: blocker, target: live[0], amount: power });
      continue;
    }
    // A creature blocking several attackers divides its damage (CR 510.1d).
    const plan = yield* distributeDamage(game, blocker, live, power);
    assignments.push(...plan);
  }

  if (assignments.length === 0) return;

  game.emitClient({
    type: 'combat_damage',
    firstStrike,
    hits: assignments.map((a) => ({
      sourceId: a.source.id,
      targetId: a.target.id,
      amount: a.amount,
      toPlayer: !a.target.chars,
    })),
  });

  for (const a of assignments) {
    yield* game.dealDamage(a.source, a.target, a.amount, { combat: true });
  }
}

/**
 * CR 510.1c -- the attacking player assigns damage among blockers in order,
 * and must assign lethal damage to each before moving to the next.
 */
function* assignAttackerDamage(game, attacker, blockers, power, defender, defenderType) {
  const trample = attacker.hasKeyword('trample');
  const deathtouch = attacker.hasKeyword('deathtouch');
  const lethalFor = (b) => {
    // Deathtouch makes 1 damage lethal (CR 702.2b).
    const needed = deathtouch ? 1 : Math.max(1, b.toughness - b.damage);
    return Math.max(0, needed);
  };

  // No choice to make: one blocker and no trample.
  if (blockers.length === 1 && !trample) {
    return [{ source: attacker, target: blockers[0], amount: power }];
  }

  const autoPlan = [];
  let remaining = power;
  for (const b of blockers) {
    if (remaining <= 0) break;
    const give = Math.min(remaining, lethalFor(b));
    autoPlan.push({ blockerId: b.id, amount: give });
    remaining -= give;
  }
  const excess = remaining;

  const answer = yield game.req(Req.ASSIGN_DAMAGE, attacker.controller, {
    prompt: `Assign ${attacker.chars.name}'s ${power} combat damage`,
    attackerId: attacker.id,
    power,
    trample,
    deathtouch,
    defender,
    defenderType,
    blockers: blockers.map((b) => ({
      id: b.id,
      name: b.chars.name,
      toughness: b.toughness,
      damage: b.damage,
      lethal: lethalFor(b),
    })),
    suggestion: { assignments: autoPlan, toDefender: trample ? excess : 0 },
    check: (res) => validateDamageAssignment(res, { blockers, power, trample, lethalFor }),
  });

  const out = [];
  for (const a of answer.assignments ?? []) {
    const blocker = blockers.find((b) => b.id === a.blockerId);
    if (blocker && a.amount > 0) out.push({ source: attacker, target: blocker, amount: a.amount });
  }
  if (trample && answer.toDefender > 0) {
    const target = defenderType === 'player' ? game.player(defender) : game.object(defender);
    if (target) out.push({ source: attacker, target, amount: answer.toDefender });
  }
  return out;
}

function validateDamageAssignment(res, { blockers, power, trample, lethalFor }) {
  const assignments = res?.assignments;
  if (!Array.isArray(assignments)) return { error: 'expected { assignments: [{blockerId, amount}] }' };
  const toDefender = res.toDefender ?? 0;
  if (toDefender < 0) return { error: 'cannot assign negative damage' };
  if (toDefender > 0 && !trample) return { error: 'only a creature with trample can assign damage to the defender' };

  let total = toDefender;
  const byId = new Map();
  for (const a of assignments) {
    if (!blockers.some((b) => b.id === a.blockerId)) return { error: 'unknown blocker' };
    if (!Number.isInteger(a.amount) || a.amount < 0) return { error: 'invalid damage amount' };
    byId.set(a.blockerId, (byId.get(a.blockerId) ?? 0) + a.amount);
    total += a.amount;
  }
  if (total !== power) return { error: `assign exactly ${power} damage (got ${total})` };

  // Each blocker earlier in the order must have lethal damage before a later
  // one -- or the defending player -- gets any.
  let mustBeLethal = false;
  for (let i = blockers.length - 1; i >= 0; i--) {
    const assigned = byId.get(blockers[i].id) ?? 0;
    if (mustBeLethal && assigned < lethalFor(blockers[i])) {
      return {
        error: `${blockers[i].name} must be assigned lethal damage before damage goes past it`,
      };
    }
    if (assigned > 0) mustBeLethal = true;
  }
  if (toDefender > 0) {
    for (const b of blockers) {
      if ((byId.get(b.id) ?? 0) < lethalFor(b)) {
        return { error: `${b.name} must be assigned lethal damage before trample damage carries over` };
      }
    }
  }
  return true;
}

/** A blocker that blocked several attackers divides its damage as it chooses. */
function* distributeDamage(game, source, targets, power) {
  const answer = yield game.req(Req.DISTRIBUTE, source.controller, {
    prompt: `Divide ${source.chars.name}'s ${power} damage among the creatures it's blocking`,
    sourceId: source.id,
    total: power,
    targets: targets.map((t) => ({ id: t.id, name: t.chars.name, toughness: t.toughness })),
    check: (res) => {
      const parts = res?.assignments ?? [];
      let total = 0;
      for (const p of parts) {
        if (!targets.some((t) => t.id === p.id)) return { error: 'unknown creature' };
        if (!Number.isInteger(p.amount) || p.amount < 0) return { error: 'invalid amount' };
        total += p.amount;
      }
      if (total !== power) return { error: `divide exactly ${power} damage` };
      return true;
    },
  });
  return (answer.assignments ?? [])
    .filter((a) => a.amount > 0)
    .map((a) => ({ source, target: game.object(a.id), amount: a.amount }));
}
