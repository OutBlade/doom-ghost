// Leaderboard check. Reads a submitted run from the environment, replays it with the same engine
// and the same rules the page uses, and updates the board if it is the player's best.
//
//   RUN_TITLE="[run]" RUN_USER=name RUN_BODY="issue text" node tools/verify.mjs
//
// [run] is the speedrun (site/leaderboard.json), [rush] is Orb Rush (site/rush.json).
//
// Writes reply.md and, for GitHub Actions, the outputs "accepted" and "changed".
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { loadDoom, read } from '../test/lib.mjs';
import { EXIT, DEAD, decodeRun, encodeRun, formatTime, fromLmp, simulate } from '../site/run.js';

import { dailySeed, decodeRush, encodeRush, replayRush, today } from '../site/rush.js';

const FILE = new URL('../site/leaderboard.json', import.meta.url);
const RUSH_FILE = new URL('../site/rush.json', import.meta.url);
const KEEP_DAYS = 14;
const KEEP = 500;

export function extractRun(body) {
  const found = String(body).match(/```[a-z]*\s*([A-Za-z0-9_-]{8,65000})\s*```/) || String(body).match(/[#&]r=([A-Za-z0-9_-]{8,40000})/);
  if (!found) throw new Error('There is no run in this issue. Please use the "Enter leaderboard" button in the game.');
  return found[1];
}

/** Returns { board, reply, changed }. Throws with a message for the player if the run does not count. */
export async function judge(doom, board, user, body, date) {
  if (!/^[A-Za-z0-9-]{1,39}(\[bot\])?$/.test(user)) throw new Error('Unknown user name.');
  const cmds = await decodeRun(extractRun(body));
  const { result, tics } = simulate(doom, cmds);
  if (result === DEAD) throw new Error('In this run the marine dies before he reaches the exit.');
  if (result !== EXIT) throw new Error('This run never reaches the exit.');

  // Cut everything after the exit, so that two copies of one run always look the same.
  const run = await encodeRun(cmds.slice(0, tics * 4));
  const aiRun = await encodeRun(fromLmp(read('ai.lmp')).slice(0, 313 * 4));
  if (run === aiRun) throw new Error('That is the run of the AI. Nice try.');
  if (board.some((r) => r.run === run && r.user !== user)) throw new Error('Somebody else already entered exactly this run.');

  const time = formatTime(tics), old = board.find((r) => r.user === user);
  if (old && old.tics <= tics) return { board, changed: false, reply: `Measured: **${time} s**. Your entry stays at **${formatTime(old.tics)} s**.` };
  const next = [...board.filter((r) => r.user !== user), { user, tics, date, run }]
    .sort((a, b) => a.tics - b.tics || a.date.localeCompare(b.date)).slice(0, KEEP);
  const rank = next.findIndex((r) => r.user === user) + 1;
  if (!rank) return { board, changed: false, reply: `Measured: **${time} s**. That is not enough for the top ${KEEP}.` };
  const gap = tics - 313;
  const versus = gap < 0 ? `${formatTime(-gap)} s faster than the AI` : gap ? `${formatTime(gap)} s behind the AI` : 'level with the AI';
  return {
    board: next, changed: true,
    reply: `Replayed and measured: **${time} s**, place **${rank}** of ${next.length}, ${versus}.${old ? ` Your old time was ${formatTime(old.tics)} s.` : ''}\n\n[Race this ghost](https://outblade.github.io/doom-ghost/#n=${user}&r=${run})`,
  };
}

const number = (n) => n.toLocaleString('en-US');

/** Orb Rush. board: { all: [...], daily: { 20261224: [...] } }. now: a Date. */
export async function judgeRush(doom, board, user, body, now) {
  if (!/^[A-Za-z0-9-]{1,39}(\[bot\])?$/.test(user)) throw new Error('Unknown user name.');
  const sent = await decodeRush(extractRun(body));
  const game = replayRush(doom, sent);
  if (game.phase === 'pick' || !game.score) throw new Error('This run is not finished or has no points.');
  // Cut everything after the end, so that two copies of one run always look the same.
  const text = await encodeRush(sent.seed, game.picks, sent.cmds.slice(0, game.tics * 4));
  const hash = createHash('sha256').update(text).digest('hex').slice(0, 24);
  const lists = [board.all, ...Object.values(board.daily)];
  if (lists.some((list) => list.some((r) => r.hash === hash && r.user !== user))) throw new Error('Somebody else already entered exactly this run.');

  const entry = { user, score: game.score, stage: game.stage, date: now.toISOString().slice(0, 10), hash };
  const put = (list) => {
    const old = list.find((r) => r.user === user);
    if (old && old.score >= entry.score) return { list, rank: 0, old };
    const next = [...list.filter((r) => r.user !== user), entry].sort((a, b) => b.score - a.score || a.date.localeCompare(b.date)).slice(0, KEEP);
    return { list: next, rank: next.indexOf(entry) + 1, old };
  };
  const lines = [`Replayed and measured: **${number(game.score)}** points, stage ${game.stage}, ${game.orbs} orbs, ${game.kills} kills.`];
  const all = put(board.all);
  if (all.rank) lines.push(`All time: place **${all.rank}** of ${all.list.length}.`);
  else if (all.old) lines.push(`All time: your entry stays at **${number(all.old.score)}**.`);
  let changed = all.rank > 0;
  const daily = { ...board.daily };
  // Runs started shortly before midnight still count for their day.
  const days = [0, 1].map((back) => today(new Date(now - back * 86400000)));
  const day = days.find((d) => dailySeed(d) === sent.seed);
  if (day) {
    const spot = put(daily[day] || []);
    if (spot.rank) { daily[day] = spot.list; changed = true; lines.push(`Daily run: place **${spot.rank}** of ${spot.list.length}.`); }
    else if (spot.old) lines.push(`Daily run: your entry stays at **${number(spot.old.score)}**.`);
  }
  for (const old of Object.keys(daily).sort().slice(0, -KEEP_DAYS)) delete daily[old];
  lines.push('', `[Play the same run](https://outblade.github.io/doom-ghost/#n=${user}&s=${sent.seed}&p=${game.score})`);
  return { board: { all: all.list, daily }, changed, reply: lines.join('\n') };
}

if (process.argv[1]?.endsWith('verify.mjs')) {
  const rush = (process.env.RUN_TITLE || '').startsWith('[rush]'), file = rush ? RUSH_FILE : FILE;
  const board = JSON.parse(fs.readFileSync(file, 'utf8'));
  let accepted = true, changed = false, reply;
  try {
    const doom = await loadDoom();
    const user = process.env.RUN_USER || '', body = process.env.RUN_BODY || '', now = new Date();
    const out = rush ? await judgeRush(doom, board, user, body, now) : await judge(doom, board, user, body, now.toISOString().slice(0, 10));
    ({ changed, reply } = out);
    if (changed && rush) fs.writeFileSync(file, `${JSON.stringify(out.board, null, 1)}\n`);
    else if (changed) fs.writeFileSync(file, `[\n${out.board.map((r) => `  ${JSON.stringify(r)}`).join(',\n')}\n]\n`);
  } catch (e) {
    accepted = false;
    reply = `This run does not count: ${e.message}`;
  }
  fs.writeFileSync('reply.md', `${reply}\n`);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `accepted=${accepted}\nchanged=${changed}\n`);
  console.log(reply);
}
