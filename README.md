# Archanoid

Archanoid 2.0: a modern 3D Arkanoid for Omarchy Game Vibes with precision mouse and trackpad controls.

![Archanoid gameplay](screenshot.png)

## Install in Omarchy Game Vibes

Copy `index.html` and `icon.svg` into `~/Games/vibes/archanoid/` as real files (Game Vibes skips symlinked folders):

```bash
git clone https://git.swaits.com/swaits/archanoid.git
mkdir -p ~/Games/vibes/archanoid
cp archanoid/index.html archanoid/icon.svg ~/Games/vibes/archanoid/
```

If you haven't opened Game Vibes yet, make sure `three.min.js` is in `~/Games/vibes/` (Game Vibes puts it there on first launch, or copy it once from `$OMARCHY_PATH/default/games/vibes/three.min.js`).

Then open **Game Vibes** from the Omarchy app launcher (or run `omarchy games vibes launch archanoid`) and pick **Archanoid**. To update later, pull the repo and re-run the `cp` command.

## Controls

- Mouse / trackpad — move the paddle (← → or A D as fallback)
- Left Click / Z / Space — launch, then fire the weapon you caught (hold for rapid fire)
- Middle Click / C — arena superpower · Right Click / X — ball superpower
- Esc / P — pause · Q — Game Vibes (from pause) · H — help · M — mute · G — Mouse Lock

## Superpowers

All three buttons start unarmed; catching a pickup fills its slot.

| Button | Slot holds |
| --- | --- |
| Left | Twin Laser · Homing Missiles · Scatter Cannon (stack to tier 3) |
| Right | Nova Detonate · Meteor Sawblade · Gravity Slam (recharges) |
| Middle | Lightning Storm · Chrono Freeze · Shield Barrier (recharges) |

Synergies:

- **Arc Cannon** — Laser + Lightning Storm: hits arc to neighbouring bricks
- **Inferno Barrage** — Missiles + Nova or Meteor: every missile explodes
- **Cluster Nova** — Multi-ball + Nova: all balls detonate, wider, with a bonus
- **Homing Shards** — Scatter + Gravity Slam: pellets bend toward bricks
- **Fortress Surge** — Expand ×2 + Shield: barrier bounces supercharge the ball

## Highlights

- 20 stages that ramp mechanics: armor, rails, shields, color-matched portals, bumpers, prisms, phase tiles, gravity, two bosses
- Animated 3D pickups shaped by what they do (no letters); dodge the danger pills: Shrink, EMP Glitch, Gravity Sink, and the risky Frenzy 2×
- Arcade combo meter up to ×8 Fever (×16 during Frenzy)
- Endgame rubber-banding: a stall on the last bricks locks on, then missiles finish the level
- Elemental VFX: fire, ice, 3D tornados, branching lightning, flash lights, directional camera shake
- Velocity-adaptive 1€ paddle smoothing (~4.5 ms slow aim, ≤ 1 ms fast flick)
- One unified dark-arcade design with neon bloom and additive glow (ignores light desktop themes)

## Test

`prlimit --core=1:1 -- node tests/play.mjs` — headless Chromium, no installs; takes a few minutes.
