// Plays Orb Rush without a screen, to balance the rules and to test them.
//   node tools/bot.mjs [games]
import { loadDoom } from '../test/lib.mjs';
import { Rush } from '../site/rush.js';

/** pace: how much of full speed it uses. delay: tics it stands still after each orb, to look around. */
export function play(doom, seed, { pace = 1, delay = 0, turn = 24, fight = true, pick = 0, limit = 35 * 900 } = {}) {
  doom._race_mute(1);
  const game = new Rush(doom, seed), cmds = [];
  let wait = 0, stuck = 0, slow = 0, used = -99, px = 0, py = 0, orbs = 0;
  while (game.phase !== 'over' && cmds.length / 4 < limit) {
    if (game.phase === 'pick') { game.choose((game.stage + pick) % 3); continue; }
    if (game.orbs !== orbs) { orbs = game.orbs; wait = delay; }
    // Look at a monster in sight for a moment, then run on.
    const enemy = fight && game.tics % 70 < 45 ? doom._rush_enemy(700) : -1;
    const diff = ((((enemy >= 0 ? enemy : doom._rush_heading(slow > 0 ? 1 : 4)) - doom._race_stat(5) & 0xffff) + 0x8000) & 0xffff) - 0x8000;
    const spin = Math.max(-turn, Math.min(turn, Math.round(diff / 256)));
    const x = doom._race_stat(0), y = doom._race_stat(1);
    stuck = Math.hypot(x - px, y - py) < 32 && wait <= 0 ? stuck + 1 : 0; px = x; py = y;
    slow = stuck > 3 ? 25 : slow - 1; // caught on a corner: follow the route exactly for a while
    let go = Math.abs(diff) < 9000 ? Math.round(50 * pace) : 0, side = 0, buttons = 0;
    if (wait-- > 0) go = 0;
    if (enemy >= 0) { if (Math.abs(diff) < 900) buttons |= 1; go = 0; side = game.tics % 50 < 25 ? 40 : -40; }
    if (stuck > 3 && game.tics - used > 60) { buttons |= 2; used = game.tics; } // a second press would close the door again
    if (stuck > 80) { side = (stuck >> 4) % 2 ? 50 : -50; go = stuck % 50 > 35 ? -50 : 50; }
    const cmd = [go, side, spin, buttons];
    cmds.push(...cmd);
    game.step(cmd); game.events.length = 0;
  }
  return { game, cmds: Int8Array.from(cmds) };
}

if (process.argv[1]?.endsWith('bot.mjs')) {
  const doom = await loadDoom(), n = +process.argv[2] || 30;
  const kinds = { beginner: { pace: 0.6, delay: 40, turn: 8 }, average: { pace: 0.8, delay: 20, turn: 12 }, good: { pace: 1, delay: 7, turn: 20 }, perfect: {} };
  for (const [name, how] of Object.entries(kinds)) {
    const runs = [], why = {};
    for (let i = 0; i < n; i++) { const { game } = play(doom, 1000 + i * 7919, { ...how, pick: i }); runs.push(game); why[game.why] = (why[game.why] || 0) + 1; }
    const mid = (f) => runs.map(f).sort((a, b) => a - b)[n >> 1];
    console.log(name.padEnd(9), 'seconds', Math.round(mid((g) => g.tics / 35)), 'stage', mid((g) => g.stage), 'orbs', mid((g) => g.orbs), 'kills', mid((g) => g.kills), 'score', mid((g) => g.score), 'best', Math.max(...runs.map((g) => g.score)), why);
  }
}
