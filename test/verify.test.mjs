import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { loadDoom, read } from './lib.mjs';
import { judge, extractRun } from '../tools/verify.mjs';
import { encodeRun, fromLmp } from '../site/run.js';

const doom = await loadDoom();
const played = fs.readFileSync(new URL('sample-run.txt', import.meta.url), 'utf8').trim(); // 12.77 s
const issue = (run) => `Some text.\n\n\`\`\`\n${run}\n\`\`\`\n`;
const day = '2026-12-24';

test('a finished run enters the board with the measured time', async () => {
  const out = await judge(doom, [], 'someone', issue(played), day);
  assert.equal(out.changed, true);
  assert.equal(out.board[0].tics, 447);
  assert.match(out.reply, /12\.77 s.*place \*\*1\*\* of 1/);
});

test('one entry per player, and only the best one', async () => {
  const board = [{ user: 'someone', tics: 400, date: day, run: 'x' }];
  assert.equal((await judge(doom, board, 'someone', issue(played), day)).changed, false);
  const slow = [{ user: 'someone', tics: 900, date: day, run: 'x' }, { user: 'other', tics: 400, date: day, run: 'y' }];
  const out = await judge(doom, slow, 'someone', issue(played), day);
  assert.deepEqual(out.board.map((r) => [r.user, r.tics]), [['other', 400], ['someone', 447]]);
});

test('what does not count', async () => {
  const no = (body, user = 'someone', board = []) => judge(doom, board, user, body, day);
  await assert.rejects(no('hello'), /no run/);
  await assert.rejects(no(issue('AAAAAAAAAAAAAAAA')), /damaged/);
  await assert.rejects(no(issue(await encodeRun(fromLmp(read('ai.lmp'))))), /run of the AI/);
  await assert.rejects(no(issue(await encodeRun(new Int8Array(400)))), /never reaches/);
  await assert.rejects(no(issue(played), 'evil"; rm'), /user name/);
  const { board } = await no(issue(played), 'first');
  await assert.rejects(no(issue(played), 'copycat', board), /already entered/);
});

test('challenge links are accepted as well', () => {
  assert.equal(extractRun(`https://outblade.github.io/doom-ghost/#n=Me&r=${played}`), played);
});
