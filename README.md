<div align="center">

# DOOM Ghost

**An AI leaves DOOM's first level in 8.94 seconds. Race its ghost in your browser.**

### [Play now: outblade.github.io/doom-ghost](https://outblade.github.io/doom-ghost/)

No download, no install, no account. Works on phones.

[![The AI's ghost running through E1M1](docs/ghost.webp)](https://outblade.github.io/doom-ghost/)

[![Site](https://github.com/OutBlade/doom-ghost/actions/workflows/site.yml/badge.svg)](https://github.com/OutBlade/doom-ghost/actions/workflows/site.yml)
[![Stars](https://img.shields.io/github/stars/OutBlade/doom-ghost?style=flat)](https://github.com/OutBlade/doom-ghost/stargazers)

</div>

## Dare a friend

Finish the level and press **Copy challenge link**. Whoever opens it races *your* ghost.

There is no server behind that. The link **is** the run: every key press and every turn, 35 times a second, packed into a few hundred characters. This is the AI's complete run, all 8.94 seconds of it:

```text
7ZAxLkRhFIW_c__33jAJk8gsgE6lEC1L0FmARdiHFbAF0doBiVqhUIiCiBAGb_7_XkFMRCQmMjpfe-8595wrKS3_83sA
jj8xru5jn7-NN7r1-eY48MP8O_83eP_JK1-7jrwb4LxEypIu6BUVZ1EMB2apq1C3GdYLCl0KvxO6l-Uml5v0XPyobfOJ
T8caZlkoVanaJtgC2uQ-BzzU4VZMA4HhuNBUBW7QGHrKnbt-iIfclGtIcx10HtM8F4-nymndvZfrvF9yXg2P3dk2J6Lu
Smr0BiUpvfrOVNluAhTvpefPiB2IAUFKqdkEBCTgkWAd3IHaSzkI2ID2NvIwXfX8VGatjBXgENgDlgI6eGkl9ZkANgmT
iWGjPL_ONYbQXgA
```

Your friend's browser plays those inputs back through the real DOOM engine and gets the same run, down to the last bullet. The time is not in the link, so nobody can edit it. The game measures it again every time.

## Get on the leaderboard

Press **Enter leaderboard** after a run. That opens a GitHub issue with your run in it. A workflow replays the inputs with the same engine, measures the time, puts you on the board and answers in the issue, usually within a minute. Then everybody can race your ghost from the front page.

Please enter runs you played yourself.

| | Time |
|---|---|
| Fastest run built with tools | 7.66 |
| Best human run on Ultra-Violence, by aconfusedhuman (2024) | 8.74 |
| **The AI you race here** | **8.94** |
| Id Software's par time | 30.00 |

The first two are from the [Doom Speed Demo Archive](https://dsdarchive.com/wads/doom?level=E1M1). So the AI can be beaten, just not easily.

## Controls

| | |
|---|---|
| `W` `A` `S` `D` | Run. You always run at full speed |
| Mouse, or `←` `→` | Turn. Add `?sens=1.5` to the address to turn faster |
| `E` or `Space` | Open doors, press switches. You can hold it |
| Click | Shoot |
| `R` | Restart at once |
| `T` | Orbs along the route on or off |
| `M` | Music on or off |

On a phone, the left thumb runs and the right thumb turns.

Two hints: hold forward **and** a side key, because running diagonally is about 40 % faster in DOOM. And the clock only starts when you move, so look around first.

## How it works

**The engine** is the original DOOM source ([doomgeneric](https://github.com/ozkl/doomgeneric), based on [Chocolate Doom](https://github.com/chocolate-doom/chocolate-doom)), compiled to 440 KB of WebAssembly. [`race.c`](engine/src/race.c) replaces its main loop: the page feeds in one command per game tic and asks for a picture whenever the screen wants one.

**Smooth at any frame rate.** DOOM thinks 35 times a second. Positions, doors and the camera are interpolated between two tics while drawing, and put back afterwards. The tests draw frames at random moments and check that the game state does not change by one bit.

**Ghosts** are earlier runs, replayed before the start and drawn into your game as translucent marines. They touch nothing, not even the random number table. If they did, your run would no longer replay.

**The same rules as in 1993.** Turns are rounded to 256 steps per circle, as in the original demo format. The camera shows your exact mouse position anyway. That is why **Save demo (.lmp)** gives you a file for other DOOM ports that play vanilla demos.

**The music** is the level's own track, played by an emulated Yamaha OPL3 chip inside the same WebAssembly file.

## How the AI learned it

[`ai/sim.c`](ai/sim.c) runs DOOM without a picture and searches for inputs that reach the exit sooner:

1. It rasterises the map into 16 unit cells and computes the walking distance to the exit switch from each one.
2. For every stretch of 4 tics it tries 160 plans in forked copies of the game, keeps the best 20, and samples again around them.
3. Then it changes a finished run a little, replays it from the start and keeps every change that is not slower. About 1,400 complete runs per second on 12 cores.

| Stage | Time |
|---|---|
| Plans only | 11.09 |
| With a steering controller and door handling | 9.34 |
| After 400,000 complete runs | 9.23 |
| Holding one strafe direction for longer | 9.00 |
| Pressing "use" on any tic, not only every second one | 8.94 |

No neural network. It is a search with a good simulator, and it knows nothing but the map and the clock.

## Run it yourself

```bash
git clone https://github.com/OutBlade/doom-ghost
cd doom-ghost
npm start      # http://localhost:8066
npm test       # replays the AI, checks determinism, links and the leaderboard rules
```

Needs Node 20 or newer and nothing else. `site/` is the whole page. To rebuild the engine, install [emsdk](https://emscripten.org/docs/getting_started/downloads.html) and run `engine/build.sh`.

**Write your own bot.** Everything you need is in [`site/run.js`](site/run.js): give it a list of commands and it tells you when the exit was reached. A quicker AI run is a welcome pull request.

## Licence

The code is GPL-2.0-or-later, like DOOM itself. The level, pictures and sounds come from the unmodified shareware episode `doom1.wad` (© 1994 id Software), which may be copied free of charge under [its own licence](site/doom1.wad.LICENSE.txt). DOOM is a trademark of its owner. This is a fan project and is not affiliated with id Software or Bethesda.
