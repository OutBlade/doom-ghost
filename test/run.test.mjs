import test from 'node:test';
import assert from 'node:assert/strict';
import { loadDoom, read } from './lib.mjs';
import { decodeRun, encodeRun, simulate, fromLmp, toLmp, formatTime, EXIT, DEAD, MAX_TICS } from '../site/run.js';

const doom = await loadDoom();
const ai = fromLmp(read('ai.lmp'));

// Small seeded generator, so a failure can be repeated.
function noise(seed, tics) {
  const cmds = new Int8Array(tics * 4);
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) >> 8) / 0x7fffff;
  for (let i = 0; i < cmds.length; i += 4)
    cmds.set([rnd() * 101 - 50, rnd() * 101 - 50, rnd() * 20 - 10, rnd() * 4], i);
  return cmds;
}

test('the AI run reaches the exit in 313 tics, 8.94 s', () => {
  const r = simulate(doom, ai);
  assert.equal(r.result, EXIT);
  assert.equal(r.tics, 313);
  assert.equal(formatTime(r.tics), '8.94');
});

test('the same inputs give the same game, whatever ran or was drawn before', () => {
  const run = noise(7, 1500);
  simulate(doom, run); const first = doom._race_hash();
  simulate(doom, ai, 0); simulate(doom, noise(99, 700));
  doom._race_mute(1); doom._race_start(1, 1, 3);
  let r = 0;
  for (let i = 0; i < run.length && !r; i += 4) {
    r = doom._race_step(run[i], run[i + 1], run[i + 2], run[i + 3]);
    if (i % 12 === 0) doom._race_render((i * 997) % 65536, i % 300, i & 1);
  }
  assert.equal(doom._race_hash(), first);
});

test('a second engine agrees', async () => {
  const other = await loadDoom();
  for (const seed of [1, 2, 3]) {
    simulate(doom, noise(seed, 1200)); simulate(other, noise(seed, 1200));
    assert.equal(doom._race_hash(), other._race_hash());
  }
});

test('runs survive the trip through a link', async () => {
  for (const run of [ai, noise(5, 1), noise(6, MAX_TICS)]) {
    const text = await encodeRun(run);
    assert.match(text, /^[\w-]+$/);
    assert.deepEqual(await decodeRun(text), run);
  }
  const link = await encodeRun(ai);
  console.log(`# AI run as text: ${link.length} characters`);
});

test('runs survive the trip through a vanilla demo', () => {
  assert.equal(simulate(doom, fromLmp(toLmp(ai))).tics, 313);
});

test('broken, oversized and illegal runs are refused', async () => {
  await assert.rejects(decodeRun('hello world'));
  await assert.rejects(decodeRun('AAAAAAAAAAAA'));
  await assert.rejects(decodeRun((await encodeRun(ai)).slice(0, 60)));
  await assert.rejects(decodeRun(await encodeRun(new Int8Array((MAX_TICS + 1) * 4))));
  const fast = ai.slice(); fast[0] = 100;
  await assert.rejects(decodeRun(await encodeRun(fast)), /not allow/);
  const pause = ai.slice(); pause[3] = -127;
  await assert.rejects(decodeRun(await encodeRun(pause)), /not allow/);
});

test('standing still never finishes', () => {
  const r = simulate(doom, new Int8Array(4 * 35 * 60));
  assert.notEqual(r.result, EXIT);
  assert.ok([0, DEAD].includes(r.result));
});
