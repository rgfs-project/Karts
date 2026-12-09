# Kart Rush

A top-down kart racer you drive with just the mouse (or a finger). Your kart steers toward the cursor; click, tap or press Space for a turbo boost. Race three AI rivals over 3 laps, grab the turbo boxes and dodge the oil slicks.

**Play:** https://rgfs-project.github.io/Karts/

Plain HTML, CSS and JavaScript: no dependencies, no build step. To play locally, open `index.html` in a browser.

## Controls
- **Move the mouse** or **drag a finger** to steer
- **Click**, **tap** or **Space** to boost (short cooldown)
- **Esc** or **P** to pause (resume, restart or quit to the menu)
- **Watch Demo** runs an AI-driven race; click anywhere or press Esc to leave it

The game pauses itself if you switch tabs. Only the mute setting and your best lap are stored, in your browser's `localStorage`. Nothing is sent anywhere.

## How it's built
| File | What it does |
|------|--------------|
| `race.js` | Simulation core: track, karts, items, lap counting, standings. Deterministic, no DOM, runs at a fixed 60 Hz tick from a seed. |
| `game.js` | Browser shell: drawing (interpolated between ticks), sound, input, HUD, menus. |
| `index.html`, `style.css` | Page and screens. |
| `test/race.test.js` | Tests for the core, using Node's built-in test runner. |
| `docs/adr/` | Architecture decisions. |

Lap times are measured in game time, so they mean the same thing on any machine and at any frame rate.

## Development
Requires Node 20 or newer (no packages to install):

```bash
npm test
```

CI runs the tests on every push and pull request, and publishes the site to GitHub Pages from `main` once they pass (Settings, Pages, Source: GitHub Actions).
