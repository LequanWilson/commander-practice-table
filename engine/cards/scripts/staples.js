/**
 * Hand-written scripts for Commander staples.
 *
 * These exist for two reasons: the oracle-text parser can't reach some
 * templating, and for cards this common it's worth being exactly right.
 *
 * This file is also the reference for writing your own. A script is an object
 * with any of these keys:
 *
 *   spell:       { targets, additional, effect }        instants/sorceries
 *   activated:   [{ cost, additional, timing, targets, effect, isManaAbility }]
 *   triggered:   [{ event, condition, optional, targets, effect, text }]
 *   static:      [ continuous effects, built with fx.* ]
 *   replacement: [{ matches, replace, text }]
 *   entersTapped, hasFlash, entersWithCounters, enchantFilter
 *
 * Effects are generator functions receiving `ctx` (see makeEffectContext in
 * flow.js): `yield* ctx.draw(2)`, `yield* ctx.damage(target, 3)`, and so on.
 */

import { registerCard } from '../registry.js';
import { fx } from '../../layers.js';
import { CardType, Zone, Duration, Ev, Layer, Timing, COLORS, Step } from '../../types.js';
import { TREASURE_SPEC, searchLibrary } from '../effects.js';
import { counterStackObject } from '../../flow.js';
import { payCosts } from '../../casting.js';

// ------------------------------------------------------------------ ramp ---

registerCard('Sol Ring', {
  activated: [
    {
      cost: '{T}',
      isManaAbility: true,
      produces: [['C', 'C']],
      chooseOne: false,
      text: '{T}: Add {C}{C}.',
    },
  ],
});

registerCard('Mana Crypt', {
  activated: [{ cost: '{T}', isManaAbility: true, produces: [['C', 'C']], chooseOne: false, text: '{T}: Add {C}{C}.' }],
  triggered: [
    {
      event: Ev.STEP_BEGIN,
      condition: (event, ctx) => event.step === Step.UPKEEP && ctx.game.activePlayerId === ctx.controller,
      text: 'At the beginning of your upkeep, flip a coin. If you lose the flip, Mana Crypt deals 3 damage to you.',
      *effect(ctx) {
        const won = ctx.game.rng.coinFlip();
        ctx.log(`${ctx.you.name} flips a coin and ${won ? 'wins' : 'loses'} the flip.`);
        if (!won) yield* ctx.damage(ctx.you, 3);
      },
    },
  ],
});

registerCard('Mind Stone', {
  activated: [
    { cost: '{T}', isManaAbility: true, produces: [['C']], chooseOne: false, text: '{T}: Add {C}.' },
    {
      cost: '{1}{T}',
      additional: [{ type: 'sacrifice', self: true }],
      text: '{1}, {T}, Sacrifice Mind Stone: Draw a card.',
      *effect(ctx) {
        yield* ctx.draw(1);
      },
    },
  ],
});

registerCard(['Cultivate', "Kodama's Reach"], {
  spell: {
    targets: [],
    text: 'Search your library for up to two basic land cards, put one onto the battlefield tapped and the other into your hand, then shuffle.',
    *effect(ctx) {
      const basics = ctx.you.library.filter(
        (o) => o.printed.supertypes.includes('Basic') && o.printed.types.includes(CardType.LAND)
      );
      const chosen = yield* ctx.chooseCards({
        from: basics,
        min: 0,
        max: Math.min(2, basics.length),
        prompt: 'Choose up to two basic land cards',
        reason: 'search',
      });
      if (chosen.length > 0) {
        const toBattlefield = yield* ctx.chooseCards({
          from: chosen,
          min: 1,
          max: 1,
          prompt: 'Which one enters the battlefield tapped?',
          reason: 'search',
        });
        for (const card of chosen) {
          const onto = toBattlefield.some((c) => c.id === card.id);
          yield* ctx.move(card, onto ? Zone.BATTLEFIELD : Zone.HAND, { tapped: onto, cause: 'search' });
        }
      }
      ctx.shuffle();
    },
  },
});

registerCard(['Farseek'], {
  spell: {
    targets: [],
    text: 'Search your library for a Plains, Island, Swamp, or Mountain card, put it onto the battlefield tapped, then shuffle.',
    *effect(ctx) {
      yield* searchLibrary(ctx, {
        count: 1,
        filter: (o) =>
          o.printed.types.includes(CardType.LAND) &&
          ['Plains', 'Island', 'Swamp', 'Mountain'].some((t) => o.printed.subtypes.includes(t)),
        destination: Zone.BATTLEFIELD,
        tapped: true,
        prompt: 'Choose a Plains, Island, Swamp, or Mountain card',
      });
    },
  },
});

registerCard(["Nature's Lore", 'Three Visits'], {
  spell: {
    targets: [],
    text: 'Search your library for a Forest card, put it onto the battlefield, then shuffle.',
    *effect(ctx) {
      yield* searchLibrary(ctx, {
        count: 1,
        filter: (o) => o.printed.types.includes(CardType.LAND) && o.printed.subtypes.includes('Forest'),
        destination: Zone.BATTLEFIELD,
        tapped: false,
        prompt: 'Choose a Forest card',
      });
    },
  },
});

registerCard('Sakura-Tribe Elder', {
  activated: [
    {
      cost: '',
      additional: [{ type: 'sacrifice', self: true }],
      text: 'Sacrifice Sakura-Tribe Elder: Search your library for a basic land card, put it onto the battlefield tapped, then shuffle.',
      *effect(ctx) {
        yield* searchLibrary(ctx, {
          count: 1,
          filter: (o) => o.printed.supertypes.includes('Basic') && o.printed.types.includes(CardType.LAND),
          destination: Zone.BATTLEFIELD,
          tapped: true,
          prompt: 'Choose a basic land card',
        });
      },
    },
  ],
});

registerCard('Solemn Simulacrum', {
  triggered: [
    {
      event: Ev.ENTERS,
      condition: (event, ctx) => event.object?.id === ctx.self.id,
      text: 'When Solemn Simulacrum enters, you may search your library for a basic land card, put it onto the battlefield tapped, then shuffle.',
      optional: true,
      *effect(ctx) {
        yield* searchLibrary(ctx, {
          count: 1,
          filter: (o) => o.printed.supertypes.includes('Basic') && o.printed.types.includes(CardType.LAND),
          destination: Zone.BATTLEFIELD,
          tapped: true,
          prompt: 'Choose a basic land card',
        });
      },
    },
    {
      event: Ev.DIES,
      condition: (event, ctx) => event.object?.id === ctx.self.id,
      text: 'When Solemn Simulacrum dies, you may draw a card.',
      optional: true,
      *effect(ctx) {
        yield* ctx.draw(1);
      },
    },
  ],
});

// ------------------------------------------------------------- interaction ---

registerCard('Counterspell', {
  spell: {
    targets: [{ type: 'spell', prompt: 'target spell' }],
    text: 'Counter target spell.',
    *effect(ctx) {
      const target = ctx.stackObject.targets[0];
      const spell = target ? ctx.game.stack.find((s) => s.id === target.id) : null;
      if (spell) yield* counterStackObject(ctx.game, spell);
    },
  },
});

registerCard('Swan Song', {
  spell: {
    targets: [
      {
        type: 'spell',
        prompt: 'target enchantment, instant, or sorcery spell',
        spellFilter: (s) =>
          s.card?.is(CardType.ENCHANTMENT) || s.card?.is(CardType.INSTANT) || s.card?.is(CardType.SORCERY),
      },
    ],
    text: "Counter target enchantment, instant, or sorcery spell. Its controller creates a 2/2 blue Bird creature token with flying.",
    *effect(ctx) {
      const target = ctx.stackObject.targets[0];
      const spell = target ? ctx.game.stack.find((s) => s.id === target.id) : null;
      if (!spell) return;
      const ownerId = spell.controller;
      yield* counterStackObject(ctx.game, spell);
      yield* ctx.game.createToken(ownerId, {
        name: 'Bird',
        power: 2,
        toughness: 2,
        colors: ['U'],
        types: ['Creature'],
        subtypes: ['Bird'],
        text: 'Flying',
      });
    },
  },
});

registerCard('Swords to Plowshares', {
  spell: {
    targets: [{ type: 'creature', prompt: 'target creature' }],
    text: "Exile target creature. Its controller gains life equal to its power.",
    *effect(ctx) {
      const creature = ctx.firstTarget();
      if (!creature) return;
      const power = creature.power;
      const controller = ctx.game.player(creature.controller);
      yield* ctx.exileObject(creature);
      if (controller) yield* ctx.gainLife(power, controller);
    },
  },
});

registerCard('Path to Exile', {
  spell: {
    targets: [{ type: 'creature', prompt: 'target creature' }],
    text: "Exile target creature. Its controller may search their library for a basic land card, put it onto the battlefield tapped, then shuffle.",
    *effect(ctx) {
      const creature = ctx.firstTarget();
      if (!creature) return;
      const controllerId = creature.controller;
      yield* ctx.exileObject(creature);
      const player = ctx.game.player(controllerId);
      if (!player) return;
      const basics = player.library.filter(
        (o) => o.printed.supertypes.includes('Basic') && o.printed.types.includes(CardType.LAND)
      );
      if (basics.length === 0) return;
      const chosen = yield* ctx.chooseCards({
        from: basics,
        min: 0,
        max: 1,
        player: controllerId,
        prompt: 'You may search for a basic land card',
        reason: 'search',
      });
      for (const card of chosen) yield* ctx.move(card, Zone.BATTLEFIELD, { tapped: true, cause: 'search' });
      ctx.shuffle(player);
    },
  },
});

registerCard(['Beast Within', 'Generous Gift'], {
  spell: {
    targets: [{ type: 'permanent', prompt: 'target permanent' }],
    text: "Destroy target permanent. Its controller creates a token.",
    *effect(ctx) {
      const target = ctx.firstTarget();
      if (!target) return;
      const ownerId = target.controller;
      const green = ctx.self?.chars.colors.includes('G');
      yield* ctx.destroy(target);
      yield* ctx.game.createToken(ownerId, {
        name: green ? 'Beast' : 'Elephant',
        power: 3,
        toughness: 3,
        colors: green ? ['G'] : ['W'],
        types: ['Creature'],
        subtypes: [green ? 'Beast' : 'Elephant'],
      });
    },
  },
});

registerCard('Chaos Warp', {
  spell: {
    targets: [{ type: 'permanent', prompt: 'target permanent' }],
    text: "The owner of target permanent shuffles it into their library, then reveals the top card of their library. If it's a permanent card, they put it onto the battlefield.",
    *effect(ctx) {
      const target = ctx.firstTarget();
      if (!target) return;
      const owner = ctx.game.player(target.owner);
      yield* ctx.move(target, Zone.LIBRARY, { toPlayer: owner.id, cause: 'chaos_warp' });
      ctx.shuffle(owner);
      const top = owner.library[0];
      if (!top) return;
      ctx.log(`${owner.name} reveals ${top.chars.name}.`);
      if (top.isPermanent) yield* ctx.move(top, Zone.BATTLEFIELD, { cause: 'chaos_warp' });
    },
  },
});

registerCard('Cyclonic Rift', {
  spell: {
    targets: [{ type: 'nonland_permanent', prompt: 'target nonland permanent', optional: true }],
    text: 'Return target nonland permanent to its owner\'s hand. Overload {6}{U}: Return each nonland permanent you don\'t control to its owner\'s hand.',
    *effect(ctx) {
      // Overload is modelled as a choice on resolution rather than an
      // alternative cost, so the {6}{U} is charged up front by the caster.
      if (ctx.stackObject.choices.overload) {
        for (const obj of [...ctx.game.battlefield]) {
          if (obj.controller !== ctx.controllerId && !obj.isLand) yield* ctx.bounce(obj);
        }
        return;
      }
      const target = ctx.firstTarget();
      if (target) yield* ctx.bounce(target);
    },
  },
  alternateCasts: [],
});

registerCard('Heroic Intervention', {
  spell: {
    targets: [],
    text: 'Permanents you control gain hexproof and indestructible until end of turn.',
    *effect(ctx) {
      const controllerId = ctx.controllerId;
      ctx.addEffect(
        fx.grantKeywords(['hexproof', 'indestructible'], {
          duration: Duration.END_OF_TURN,
          affects: (o) => o.zone === Zone.BATTLEFIELD && o.controller === controllerId,
          text: 'hexproof and indestructible until end of turn',
        })
      );
      ctx.log('Permanents you control gain hexproof and indestructible until end of turn.');
    },
  },
});

// ------------------------------------------------------------ board wipes ---

registerCard(['Wrath of God', 'Damnation'], {
  spell: {
    targets: [],
    text: "Destroy all creatures. They can't be regenerated.",
    *effect(ctx) {
      for (const obj of [...ctx.game.battlefield]) {
        if (!obj.isCreature) continue;
        obj.memory.regenerationShields = 0;
        yield* ctx.destroy(obj);
      }
    },
  },
});

registerCard('Blasphemous Act', {
  spell: {
    targets: [],
    text: 'Blasphemous Act costs {1} less to cast for each creature on the battlefield. Blasphemous Act deals 13 damage to each creature.',
    *effect(ctx) {
      for (const obj of [...ctx.game.battlefield]) {
        if (obj.isCreature) yield* ctx.damage(obj, 13);
      }
    },
  },
  static: [
    {
      layer: Layer.RULES,
      zones: [Zone.HAND, Zone.STACK, Zone.GRAVEYARD, Zone.COMMAND, Zone.LIBRARY, Zone.EXILE],
      text: 'costs {1} less to cast for each creature on the battlefield',
      applyGlobal: (ctx) => {
        const creatures = ctx.game.battlefield.filter((o) => o.isCreature).length;
        const player = ctx.game.player(ctx.controller);
        if (player) {
          player.costModifiers.push({
            amount: -creatures,
            applies: (obj) => obj.id === ctx.self.id,
            sourceId: ctx.self.id,
          });
        }
      },
    },
  ],
});

registerCard('Toxic Deluge', {
  spell: {
    targets: [],
    text: 'As an additional cost to cast this spell, pay X life. Each creature gets -X/-X until end of turn.',
    *effect(ctx) {
      const x = ctx.stackObject.choices.deluge ?? 0;
      ctx.addEffect(
        fx.modifyPT({
          power: -x,
          toughness: -x,
          duration: Duration.END_OF_TURN,
          affects: (o) => o.isCreature && o.zone === Zone.BATTLEFIELD,
          text: `-${x}/-${x} until end of turn`,
        })
      );
    },
    additional: [
      {
        type: 'custom',
        *pay(c) {
          const player = c.game.player(c.controllerId);
          const max = Math.max(0, player.life - 1);
          const x = yield c.game.req('choose_x', c.controllerId, {
            prompt: `Pay how much life? (up to ${max})`,
            min: 0,
            max,
            check: (res) => (Number.isInteger(res?.value) && res.value >= 0 && res.value <= max) || { error: 'invalid' },
          });
          yield* c.game.changeLife(player, -x.value, c.self);
          if (c.stackObj) c.stackObj.choices.deluge = x.value;
          return true;
        },
      },
    ],
  },
});

registerCard('Vandalblast', {
  spell: {
    targets: [{ type: 'artifact', prompt: 'target artifact you control', optional: true }],
    text: "Destroy target artifact you don't control. Overload {4}{R}.",
    *effect(ctx) {
      const target = ctx.firstTarget();
      if (target) yield* ctx.destroy(target);
    },
  },
});

// -------------------------------------------------------- card advantage ---

registerCard('Rhystic Study', {
  triggered: [
    {
      event: Ev.CAST,
      condition: (event, ctx) => event.controller !== ctx.controller,
      text: 'Whenever an opponent casts a spell, you may draw a card unless that player pays {1}.',
      *effect(ctx) {
        const casterId = ctx.event?.controller;
        const caster = ctx.game.player(casterId);
        if (!caster) return;
        const pays = yield* ctx.chooseOption({
          prompt: `Pay {1} to stop ${ctx.you.name} drawing a card?`,
          player: casterId,
          options: [
            { id: 'pay', label: 'Pay {1}' },
            { id: 'decline', label: "Don't pay" },
          ],
        });
        if (pays === 'pay') {
          const paid = yield* payCosts(ctx.game, casterId, {
            manaCost: '{1}',
            self: ctx.self,
            label: 'pay for Rhystic Study',
          });
          if (paid) {
            ctx.log(`${caster.name} pays {1}.`);
            return;
          }
        }
        yield* ctx.draw(1);
      },
    },
  ],
});

registerCard('Esper Sentinel', {
  triggered: [
    {
      event: Ev.CAST,
      condition: (event, ctx) =>
        event.controller !== ctx.controller && event.object && !event.object.isCreature && !event.object.isLand,
      text: "Whenever an opponent casts their first noncreature spell each turn, draw a card unless that player pays {X}, where X is Esper Sentinel's power.",
      intervening: (event, ctx) => {
        const key = `esper:${ctx.game.turnNumber}:${event.controller}`;
        if (ctx.self.memory[key]) return false;
        ctx.self.memory[key] = true;
        return true;
      },
      *effect(ctx) {
        const casterId = ctx.event?.controller;
        const x = ctx.self?.power ?? 1;
        const choice = yield* ctx.chooseOption({
          prompt: `Pay {${x}} to stop ${ctx.you.name} drawing a card?`,
          player: casterId,
          options: [
            { id: 'pay', label: `Pay {${x}}` },
            { id: 'decline', label: "Don't pay" },
          ],
        });
        if (choice === 'pay') {
          const paid = yield* payCosts(ctx.game, casterId, {
            manaCost: `{${x}}`,
            self: ctx.self,
            label: 'pay for Esper Sentinel',
          });
          if (paid) return;
        }
        yield* ctx.draw(1);
      },
    },
  ],
});

registerCard('Eternal Witness', {
  triggered: [
    {
      event: Ev.ENTERS,
      condition: (event, ctx) => event.object?.id === ctx.self.id,
      text: 'When Eternal Witness enters, return target card from your graveyard to your hand.',
      targets: [
        {
          type: 'object',
          zones: [Zone.GRAVEYARD],
          prompt: 'target card in your graveyard',
          filter: (o, ctx) => o.owner === ctx.controller,
        },
      ],
      *effect(ctx) {
        const card = ctx.firstTarget();
        if (card) yield* ctx.move(card, Zone.HAND, { cause: 'regrowth' });
      },
    },
  ],
});

registerCard('Skullclamp', {
  activated: [
    {
      cost: '{1}',
      timing: Timing.SORCERY,
      text: 'Equip {1}',
      targets: [
        {
          type: 'creature',
          prompt: 'target creature you control',
          filter: (o, ctx) => o.isCreature && o.controller === ctx.controller,
        },
      ],
      *effect(ctx) {
        const host = ctx.firstTarget();
        if (host && ctx.self) ctx.game.attach(ctx.self, host);
      },
    },
  ],
  static: [
    fx.modifyPT({
      power: 1,
      toughness: -1,
      affects: (obj, ctx) => obj.id === ctx.game.object(ctx.self.attachedTo ?? '')?.id,
      text: 'Equipped creature gets +1/-1.',
    }),
  ],
  triggered: [
    {
      event: Ev.DIES,
      condition: (event, ctx) => {
        // The creature it was attached to just died.
        return event.object && ctx.self.memory.lastHost === event.object.id;
      },
      text: 'Whenever equipped creature dies, draw two cards.',
      *effect(ctx) {
        yield* ctx.draw(2);
      },
    },
  ],
});

registerCard('Demonic Tutor', {
  spell: {
    targets: [],
    text: 'Search your library for a card and put that card into your hand, then shuffle.',
    *effect(ctx) {
      yield* searchLibrary(ctx, {
        count: 1,
        filter: () => true,
        destination: Zone.HAND,
        prompt: 'Search your library for any card',
      });
    },
  },
});

registerCard('Vampiric Tutor', {
  spell: {
    targets: [],
    text: 'Search your library for a card, then shuffle and put that card on top. You lose 2 life.',
    *effect(ctx) {
      const chosen = yield* ctx.chooseCards({
        from: ctx.you.library,
        min: 0,
        max: 1,
        prompt: 'Search your library for any card (it goes on top)',
        reason: 'search',
      });
      ctx.shuffle();
      for (const card of chosen) yield* ctx.move(card, Zone.LIBRARY, { position: 'top', cause: 'search' });
      yield* ctx.loseLife(2);
    },
  },
});

// --------------------------------------------------------------- protection ---

registerCard("Lightning Greaves", {
  activated: [
    {
      cost: '{0}',
      timing: Timing.SORCERY,
      text: 'Equip {0}',
      targets: [
        {
          type: 'creature',
          prompt: 'target creature you control',
          filter: (o, ctx) => o.isCreature && o.controller === ctx.controller,
        },
      ],
      *effect(ctx) {
        const host = ctx.firstTarget();
        if (host && ctx.self) ctx.game.attach(ctx.self, host);
      },
    },
  ],
  static: [
    fx.grantKeywords(['haste', 'shroud'], {
      affects: (obj, ctx) => obj.id === ctx.self.attachedTo,
      text: 'Equipped creature has haste and shroud.',
    }),
  ],
});

registerCard('Swiftfoot Boots', {
  activated: [
    {
      cost: '{1}',
      timing: Timing.SORCERY,
      text: 'Equip {1}',
      targets: [
        {
          type: 'creature',
          prompt: 'target creature you control',
          filter: (o, ctx) => o.isCreature && o.controller === ctx.controller,
        },
      ],
      *effect(ctx) {
        const host = ctx.firstTarget();
        if (host && ctx.self) ctx.game.attach(ctx.self, host);
      },
    },
  ],
  static: [
    fx.grantKeywords(['hexproof', 'haste'], {
      affects: (obj, ctx) => obj.id === ctx.self.attachedTo,
      text: 'Equipped creature has hexproof and haste.',
    }),
  ],
});

// ------------------------------------------------------------- token makers ---

registerCard('Krenko, Mob Boss', {
  activated: [
    {
      cost: '{T}',
      text: '{T}: Create X 1/1 red Goblin creature tokens, where X is the number of Goblins you control.',
      *effect(ctx) {
        const goblins = ctx.game.battlefield.filter(
          (o) => o.controller === ctx.controllerId && o.hasSubtype('Goblin')
        ).length;
        if (goblins <= 0) return;
        yield* ctx.createToken(
          {
            name: 'Goblin',
            power: 1,
            toughness: 1,
            colors: ['R'],
            types: ['Creature'],
            subtypes: ['Goblin'],
          },
          { count: goblins }
        );
      },
    },
  ],
});

registerCard('Smothering Tithe', {
  triggered: [
    {
      event: Ev.DRAWS,
      condition: (event, ctx) => event.player !== ctx.controller,
      text: 'Whenever an opponent draws a card, they may pay {2}. If they don\'t, you create a Treasure token.',
      *effect(ctx) {
        const drawerId = ctx.event?.player;
        const count = ctx.event?.count ?? 1;
        for (let i = 0; i < count; i++) {
          const choice = yield* ctx.chooseOption({
            prompt: `Pay {2} or ${ctx.you.name} creates a Treasure token`,
            player: drawerId,
            options: [
              { id: 'pay', label: 'Pay {2}' },
              { id: 'decline', label: 'Let them have a Treasure' },
            ],
          });
          let paid = false;
          if (choice === 'pay') {
            paid = yield* payCosts(ctx.game, drawerId, {
              manaCost: '{2}',
              self: ctx.self,
              label: 'pay for Smothering Tithe',
            });
          }
          if (!paid) yield* ctx.createToken(TREASURE_SPEC);
        }
      },
    },
  ],
});

// ----------------------------------------------------------------- utility ---

registerCard('Arcane Signet', {
  activated: [
    {
      cost: '{T}',
      isManaAbility: true,
      // Commander identity: the colors of this player's commanders.
      produces: (ctx) => {
        const player = ctx.game.player(ctx.controller);
        const identity = new Set();
        for (const id of player?.commanderIds ?? []) {
          for (const c of ctx.game.object(id)?.card?.color_identity ?? []) identity.add(c);
        }
        const colors = identity.size ? [...identity] : COLORS;
        return colors.map((c) => [c]);
      },
      text: "{T}: Add one mana of any color in your commander's color identity.",
    },
  ],
});

registerCard('Command Tower', {
  activated: [
    {
      cost: '{T}',
      isManaAbility: true,
      produces: (ctx) => {
        const player = ctx.game.player(ctx.controller);
        const identity = new Set();
        for (const id of player?.commanderIds ?? []) {
          for (const c of ctx.game.object(id)?.card?.color_identity ?? []) identity.add(c);
        }
        const colors = identity.size ? [...identity] : COLORS;
        return colors.map((c) => [c]);
      },
      text: "{T}: Add one mana of any color in your commander's color identity.",
    },
  ],
});

registerCard(["Ashnod's Altar"], {
  activated: [
    {
      cost: '',
      isManaAbility: true,
      produces: [['C', 'C']],
      chooseOne: false,
      additional: [{ type: 'sacrifice', filter: (o) => o.isCreature, prompt: 'Sacrifice a creature' }],
      text: 'Sacrifice a creature: Add {C}{C}.',
    },
  ],
});

registerCard(['Phyrexian Altar'], {
  activated: [
    {
      cost: '',
      isManaAbility: true,
      produces: COLORS,
      additional: [{ type: 'sacrifice', filter: (o) => o.isCreature, prompt: 'Sacrifice a creature' }],
      text: 'Sacrifice a creature: Add one mana of any color.',
    },
  ],
});
