import test from 'node:test';
import assert from 'node:assert/strict';
import { loadDoom, read } from './lib.mjs';
import { decodeRush, encodeRush, replayRush, dailySeed, today, PERKS } from '../site/rush.js';
import { decodeRun, simulate, EXIT } from '../site/run.js';
import { GOALS, LOOKS, RANKS, Progress } from '../site/progress.js';
import { judgeRush } from '../tools/verify.mjs';
import { play } from '../tools/bot.mjs';

const doom = await loadDoom();
const empty = () => ({ all: [], daily: {} });
const wrap = (text) => `Hello\n\n\`\`\`\n${text}\n\`\`\`\n`;
const asText = ({ game, cmds }) => encodeRush(game.seed, game.picks, cmds);

test('a rush replays to the same score in another engine, on every level', async () => {
  const other = await loadDoom(), maps = new Set();
  for (let i = 0; i < 25; i++) {
    const run = play(doom, 31 + i * 104729, { pick: i, pace: 0.9, delay: 8 });
    const hash = doom._race_hash();
    const again = replayRush(other, await decodeRush(await asText(run)));
    assert.equal(run.game.phase, 'over');
    for (const key of ['score', 'tics', 'stage', 'orbs', 'kills', 'why', 'map']) assert.equal(again[key], run.game[key], key);
    assert.equal(other._race_hash(), hash);
    maps.add(run.game.map);
  }
  assert.ok(maps.size >= 5, `only saw levels ${[...maps]}`);
});

test('drawing does not change a rush', () => {
  const run = play(doom, 4711);
  const real = doom._race_step;
  let n = 0;
  doom._race_step = (...cmd) => { if (n++ % 5 === 0) doom._race_render((n * 997) % 65536, n % 200, 0); return real(...cmd); };
  try { assert.equal(replayRush(doom, { seed: 4711, picks: run.game.picks, cmds: run.cmds }).score, run.game.score); } finally { doom._race_step = real; }
});

test('every level but E1M8 has room for orbs', () => {
  for (const map of [1, 2, 3, 4, 5, 6, 7, 9]) {
    doom._race_start(1, map, 2); doom._rush_level();
    for (let i = 0; i < 40; i++) {
      const way = doom._rush_place((i * 2654435761) >>> 1, 400, 1200, 0, 0);
      assert.ok(way >= 400 && way <= 1200, `E1M${map}: ${way}`);
    }
  }
});

test('the leaderboard takes honest rushes and refuses the rest', async () => {
  const day = new Date('2026-12-24T20:00:00Z'), seed = dailySeed(today(day));
  const weak = play(doom, seed, { pace: 0.6, delay: 40, turn: 8 }), other = play(doom, 99);
  let out = await judgeRush(doom, empty(), 'ann', wrap(await asText(weak)), day);
  assert.equal(out.board.all[0].score, weak.game.score);
  assert.equal(out.board.daily[20261224][0].user, 'ann');
  await assert.rejects(judgeRush(doom, out.board, 'bob', wrap(await asText(weak)), day), /already entered/);
  out = await judgeRush(doom, out.board, 'bob', wrap(await asText(other)), day);
  assert.equal(out.board.all.length, 2);
  assert.equal(out.board.daily[20261224].length, 1, 'a free run is not a daily run');
  assert.equal((await judgeRush(doom, out.board, 'bob', wrap(await asText(other)), day)).changed, false);
  // yesterday's run still counts a day later, but not two days later
  assert.ok((await judgeRush(doom, empty(), 'ann', wrap(await asText(weak)), new Date('2026-12-25T01:00:00Z'))).board.daily[20261224]);
  assert.deepEqual((await judgeRush(doom, empty(), 'ann', wrap(await asText(weak)), new Date('2026-12-26T01:00:00Z'))).board.daily, {});
  const fast = other.cmds.slice(); fast[0] = 127;
  await assert.rejects(judgeRush(doom, empty(), 'eve', wrap(await encodeRush(99, other.game.picks, fast)), day), /does not allow/);
  await assert.rejects(judgeRush(doom, empty(), 'eve', wrap((await asText(other)).slice(0, 200)), day), /damaged/);
});

test('the ghosts of the ladder really have their times', async () => {
  const ladder = JSON.parse(read('ladder.json'));
  assert.equal(ladder.length, 9);
  for (const [i, g] of ladder.entries()) {
    const r = simulate(doom, await decodeRun(g.run));
    assert.equal(r.result, EXIT); assert.equal(r.tics, g.tics);
    if (i) assert.ok(g.tics < ladder[i - 1].tics);
  }
});

test('ranks, goals and looks', () => {
  const box = new Map(), store = { get: (k) => box.get(k) ?? null, set: (k, v) => box.set(k, v) };
  const p = new Progress(store);
  assert.equal(p.looks.length, 1);
  const out = p.add({ mode: 'rush', score: 5000, stage: 2, orbs: 9, kills: 0, mult: 5, golds: 1, daily: 20261224, rung: 0 });
  assert.deepEqual(out.reached.map((g) => g.id), ['orbs8', 'mult4']);
  assert.ok(out.promoted);
  assert.equal(p.points, 7500);
  assert.equal(new Progress(store).days[20261224], 5000);
  assert.equal(new Set(GOALS.map((g) => g.id)).size, GOALS.length);
  assert.ok(LOOKS.every((l) => l.rank < RANKS.length));
  store.set('progress', '{broken'); assert.equal(new Progress(store).points, 0);
  assert.ok(Object.keys(PERKS).length >= 12);
});
