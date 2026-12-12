# Commander Practice Table

A local, Arena-inspired Magic table for practising Commander with up to four
friends. You run the server on one machine; everyone else opens a link on their
own laptop or tablet, pastes a Moxfield export, and plays. Hands stay hidden,
the rules are enforced by an engine, and the board animates.

![lobby and table](docs/screenshot-table.png)

---

## Quick start

```bash
npm install
npm run cards      # one-time: downloads ~36,000 cards from Scryfall (~25 MB)
npm start
```

The server prints two URLs:

```
On this machine:  http://localhost:3000
For your friends: http://192.168.1.42:3000
```

Everyone opens the LAN URL, types a name, clicks **Sit here**, pastes a decklist,
and the host presses **Start game**.

Playing with friends who aren't on your Wi-Fi? Put a tunnel in front of it:

```bash
npx localtunnel --port 3000      # or: ngrok http 3000, or Tailscale
```

## Getting your deck in

In Moxfield: open the deck → **More** → **Export** → copy the text → paste it
into the deck box. Archidekt, MTGO and plain `1 Sol Ring` lists work too, as do
lists with set codes, collector numbers, foil markers and `*CMDR*` tags.

Moxfield's own API is behind Cloudflare and rejects server-side requests, so
there's no "paste a URL" import — the clipboard is the reliable path.

Before the game starts you get a report: commander, colour identity, format
problems (deck size, singleton, colour identity, banned cards) and, importantly,
**how much of the deck the engine can run by itself**.

You can also check a decklist from the command line:

```bash
node scripts/check-deck.mjs decks/example-atraxa.txt --verbose
```

## How much is automated?

The engine enforces the rules: turn structure, priority, the stack, the layer
system, replacement effects, triggered abilities, state-based actions, combat
with multiple opponents, and the Commander rules (command zone, commander tax,
21 commander damage, 40 life).

Card behaviour comes from two places:

1. **Hand-written scripts** for Commander staples (`engine/cards/scripts/`).
2. **An oracle-text parser** that compiles the rest of the card pool
   (`engine/cards/auto.js` + `effects.js`).

On a representative Commander deck about **4 out of 5 cards play themselves**.
The rest are still playable: any line of text the parser can't model raises a
**"resolve by hand"** prompt that shows you the text and waits while you apply
it — adjust life totals, move cards, then confirm. Nothing is silently skipped,
and nothing is unplayable.

Over the *entire* 36,000-card pool the fully-automatic figure is closer to 30%,
because the long tail of Magic templating is enormous. Real decks score far
better than the pool average since they're mostly lands and staples. The lobby
and `check-deck.mjs` always tell you the number for *your* list.

### Teaching it a new card

Add a script and it takes precedence over the parser:

```js
// engine/cards/scripts/my-cards.js
import { registerCard } from '../registry.js';

registerCard('Shock', {
  spell: {
    targets: [{ type: 'any', prompt: 'any target' }],
    *effect(ctx) {
      yield* ctx.damage(ctx.firstTarget(), 2);
    },
  },
});
```

Then import it from `engine/cards/index.js`. See `scripts/staples.js` for ~40
worked examples covering triggers, static abilities, activated abilities,
additional costs and replacement effects.

## Playing

- **Your hand** fans along the bottom. Playable cards glow green; hover to zoom.
- **Click a card or an action** in the prompt panel to cast or activate it.
- **Mana is auto-tapped.** The engine solves which lands to tap, including duals,
  filters and hybrid costs. You can tap sources yourself if you'd rather.
- **Targets** are chosen by clicking the things on the board that light up.
- **Attacking**: click your creatures, then pick which opponent (or planeswalker
  or battle) each one attacks. Arrows show the assignment.
- **Blocking**: click your creatures, then pick what each one blocks.
- **Space** passes priority.
- **Priority stops.** The engine auto-passes steps where you have nothing to do,
  which is what keeps a four-player game moving. Click the small diamond on any
  phase pill to say "always ask me here" — and the stop you set during your own
  turn is separate from the one you set for everyone else's, so "stop before
  blockers on opponents' turns" is one click. **Full control** (lobby setting)
  turns stops on everywhere.
- **Cards you can't cast are dimmed** while you hold priority, so your real
  options read at a glance.
- **Life totals roll** rather than snapping, and flash red or green.
- **Creatures in combat step forward** out of the line, with arrows showing who
  is attacking whom and who is blocking what.
- Click any pile — graveyard, exile, command zone — to look through it.
- Refreshing the page reconnects you to your seat.

## What's in the box

```
engine/           the rules engine; no I/O, no DOM, fully testable
  game.js         state, zone changes, replacement effects, state-based actions
  flow.js         turn structure, priority, the stack
  casting.js      casting, costs, the auto-tap solver
  combat.js       multiplayer combat
  layers.js       CR 613 continuous effects
  targeting.js    CR 115 targeting legality
  mana.js         mana costs, pools, payment solving
  cards/          oracle-text parser + hand-written card scripts
server/           HTTP + WebSocket + image proxy; room, seats, per-player views
client/           the table UI (vanilla ES modules, no build step)
scripts/          card data download, deck checker
test/             74 tests across the engine, the server protocol and the UI
```

The engine never blocks. The whole game is one generator that yields a *request*
whenever a decision is needed; the server hands the answer back and the
generator resumes. That's what lets four players share one authoritative game
with no callback soup and no chance of a client desyncing.

## Tests

```bash
npm test
```

Covers decklist parsing, mana payment, the keyword parser, turn flow, layers,
state-based actions, combat (first strike, flying, trample, menace), commander
damage, priority stops, hidden-information leaks, and the client rendering
against a real DOM.

## Known limits

- CR 613.8 **dependency ordering** between continuous effects isn't implemented;
  effects apply in timestamp order. This differs from paper rules only in famous
  corner cases (Humility + Opalescence, Blood Moon + Urborg).
- **Pillowfort taxes** ("creatures can't attack you unless their controller pays
  {2}") aren't enforced as costs — they prompt instead.
- A few mechanics route to the manual prompt rather than being modelled:
  level up, dungeons, the monarch's turn cycle, and some copy effects.
- There's **no AI opponent**; this is a table for humans.

## On reverse-engineering Arena

This project takes nothing from the Arena client: no decompiled code, no
extracted asset bundles, no art, no audio, no card data. What it borrows is the
*design* — two rows per player, the fanned hand, auto-tap, priority stops, the
phase bar, cards that fly between zones — which is ideas and observable
behaviour, not protected expression. Magic's rules themselves aren't
copyrightable either; the engine here is written from the Comprehensive Rules.

Card data comes from Scryfall, which publishes it for exactly this purpose.

## Data and credits

Card data and images come from [Scryfall](https://scryfall.com). Card images are
proxied through the local server and cached under `data/images/`, so after the
first game the table works offline.

> **Disk note.** The art cache is thousands of small files. If the project lives
> on a volume with large allocation blocks — this one is exFAT with 1 MB blocks,
> where a 100 KB image occupies a full megabyte — point the cache at a drive
> with a smaller block size:
>
> ```bash
> CARD_IMAGE_CACHE=~/.cache/cardgamemagic npm start
> ```

Magic: The Gathering is © Wizards of the Coast. This is an unofficial practice
tool, not affiliated with or endorsed by Wizards, and is for playing with cards
you already own.
