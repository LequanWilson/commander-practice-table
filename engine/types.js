/** Shared vocabulary for the rules engine. Comments cite Comprehensive Rules numbers. */

/** CR 400.1 -- zones. `command` is the Commander-specific one (CR 903.6). */
export const Zone = Object.freeze({
  LIBRARY: 'library',
  HAND: 'hand',
  BATTLEFIELD: 'battlefield',
  GRAVEYARD: 'graveyard',
  STACK: 'stack',
  EXILE: 'exile',
  COMMAND: 'command',
});

/** CR 500.1 -- phases. */
export const Phase = Object.freeze({
  BEGINNING: 'beginning',
  PRECOMBAT_MAIN: 'precombat_main',
  COMBAT: 'combat',
  POSTCOMBAT_MAIN: 'postcombat_main',
  ENDING: 'ending',
});

/** CR 500.1 -- steps, in turn order. */
export const Step = Object.freeze({
  UNTAP: 'untap',
  UPKEEP: 'upkeep',
  DRAW: 'draw',
  MAIN: 'main',
  BEGIN_COMBAT: 'begin_combat',
  DECLARE_ATTACKERS: 'declare_attackers',
  DECLARE_BLOCKERS: 'declare_blockers',
  COMBAT_DAMAGE: 'combat_damage',
  FIRST_STRIKE_DAMAGE: 'first_strike_damage',
  END_OF_COMBAT: 'end_of_combat',
  END: 'end',
  CLEANUP: 'cleanup',
});

/** Steps during which nobody receives priority (CR 502.1, 514.1). */
export const NO_PRIORITY_STEPS = new Set([Step.UNTAP, Step.CLEANUP]);

export const Color = Object.freeze({ W: 'W', U: 'U', B: 'B', R: 'R', G: 'G' });
export const COLORS = ['W', 'U', 'B', 'R', 'G'];
export const COLOR_NAMES = { W: 'white', U: 'blue', B: 'black', R: 'red', G: 'green', C: 'colorless' };

/** CR 205.2a -- card types. */
export const CardType = Object.freeze({
  ARTIFACT: 'Artifact',
  BATTLE: 'Battle',
  CREATURE: 'Creature',
  ENCHANTMENT: 'Enchantment',
  INSTANT: 'Instant',
  KINDRED: 'Kindred',
  LAND: 'Land',
  PLANESWALKER: 'Planeswalker',
  SORCERY: 'Sorcery',
  // Non-traditional:
  CONSPIRACY: 'Conspiracy',
  DUNGEON: 'Dungeon',
  PHENOMENON: 'Phenomenon',
  PLANE: 'Plane',
  SCHEME: 'Scheme',
  VANGUARD: 'Vanguard',
});

export const PERMANENT_TYPES = new Set([
  CardType.ARTIFACT,
  CardType.BATTLE,
  CardType.CREATURE,
  CardType.ENCHANTMENT,
  CardType.LAND,
  CardType.PLANESWALKER,
]);

/** CR 613.1 -- the layers continuous effects are applied in. */
export const Layer = Object.freeze({
  COPY: 1,
  CONTROL: 2,
  TEXT: 3,
  TYPE: 4,
  COLOR: 5,
  ABILITY: 6,
  PT_CDA: 7.0,
  PT_SET: 7.1,
  PT_MODIFY: 7.2,
  PT_COUNTERS: 7.3,
  PT_SWITCH: 7.4,
  /** Not a CR layer: catch-all for effects that aren't characteristic-changing. */
  RULES: 8,
});

/** How long a continuous effect lasts. */
export const Duration = Object.freeze({
  END_OF_TURN: 'end_of_turn',
  END_OF_COMBAT: 'end_of_combat',
  PERMANENT: 'permanent',
  WHILE_SOURCE_ON_BATTLEFIELD: 'while_source',
  YOUR_NEXT_TURN: 'your_next_turn',
  ONE_SHOT: 'one_shot',
});

/** Ability categories (CR 113.3). */
export const AbilityKind = Object.freeze({
  SPELL: 'spell',
  ACTIVATED: 'activated',
  TRIGGERED: 'triggered',
  STATIC: 'static',
  MANA: 'mana',
  LOYALTY: 'loyalty',
  REPLACEMENT: 'replacement',
});

/** When an activated ability may be used. */
export const Timing = Object.freeze({
  INSTANT: 'instant',
  SORCERY: 'sorcery',
});

/** Game events the trigger system listens for. */
export const Ev = Object.freeze({
  // Zone changes
  ENTERS: 'enters',
  LEAVES: 'leaves',
  DIES: 'dies',
  ZONE_CHANGE: 'zone_change',
  // Spells & abilities
  CAST: 'cast',
  SPELL_RESOLVED: 'spell_resolved',
  ABILITY_ACTIVATED: 'ability_activated',
  COUNTERED: 'countered',
  // Turn structure
  PHASE_BEGIN: 'phase_begin',
  STEP_BEGIN: 'step_begin',
  STEP_END: 'step_end',
  TURN_BEGIN: 'turn_begin',
  TURN_END: 'turn_end',
  // Permanents
  TAPPED: 'tapped',
  UNTAPPED: 'untapped',
  COUNTER_ADDED: 'counter_added',
  COUNTER_REMOVED: 'counter_removed',
  TRANSFORMED: 'transformed',
  SACRIFICED: 'sacrificed',
  // Combat
  ATTACKS: 'attacks',
  BLOCKS: 'blocks',
  BLOCKED: 'blocked',
  DEALS_COMBAT_DAMAGE: 'deals_combat_damage',
  DAMAGE_DEALT: 'damage_dealt',
  // Players
  DRAWS: 'draws',
  DISCARDS: 'discards',
  LIFE_GAINED: 'life_gained',
  LIFE_LOST: 'life_lost',
  LOSES_GAME: 'loses_game',
  MANA_SPENT: 'mana_spent',
  SEARCHES: 'searches',
  SHUFFLES: 'shuffles',
  MILLED: 'milled',
  SURVEILLED: 'surveilled',
  SCRYED: 'scryed',
  ATTACKED_PLAYER: 'attacked_player',
});

/** Request kinds the engine yields when it needs a decision. */
export const Req = Object.freeze({
  PRIORITY: 'priority',
  TARGETS: 'targets',
  PAY_MANA: 'pay_mana',
  PAY_COST: 'pay_cost',
  DECLARE_ATTACKERS: 'declare_attackers',
  DECLARE_BLOCKERS: 'declare_blockers',
  ORDER_TRIGGERS: 'order_triggers',
  ORDER_BLOCKERS: 'order_blockers',
  ASSIGN_DAMAGE: 'assign_damage',
  CHOOSE_MODE: 'choose_mode',
  CHOOSE_CARDS: 'choose_cards',
  CHOOSE_PLAYER: 'choose_player',
  CHOOSE_OPTION: 'choose_option',
  CHOOSE_X: 'choose_x',
  YES_NO: 'yes_no',
  MULLIGAN: 'mulligan',
  ORDER_CARDS: 'order_cards',
  DISTRIBUTE: 'distribute',
  MANUAL_RESOLVE: 'manual_resolve',
});

export const Keyword = Object.freeze({
  FLYING: 'flying',
  REACH: 'reach',
  TRAMPLE: 'trample',
  FIRST_STRIKE: 'first strike',
  DOUBLE_STRIKE: 'double strike',
  DEATHTOUCH: 'deathtouch',
  LIFELINK: 'lifelink',
  VIGILANCE: 'vigilance',
  HASTE: 'haste',
  DEFENDER: 'defender',
  MENACE: 'menace',
  HEXPROOF: 'hexproof',
  SHROUD: 'shroud',
  WARD: 'ward',
  INDESTRUCTIBLE: 'indestructible',
  FLASH: 'flash',
  PROTECTION: 'protection',
  INFECT: 'infect',
  WITHER: 'wither',
  MOUNT: 'mount',
  MELEE: 'melee',
  MYRIAD: 'myriad',
  MMM: 'mmm',
});

/** Counter kinds we special-case; any string is a legal counter name. */
export const CounterType = Object.freeze({
  PLUS_ONE: '+1/+1',
  MINUS_ONE: '-1/-1',
  LOYALTY: 'loyalty',
  DEFENSE: 'defense',
  CHARGE: 'charge',
  POISON: 'poison',
  ENERGY: 'energy',
  EXPERIENCE: 'experience',
  STUN: 'stun',
  SHIELD: 'shield',
});
