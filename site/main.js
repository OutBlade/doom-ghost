import createDoom from './doom.js';
import { Wad } from './wad.js';
import { Audio } from './audio.js';
import { Rush, PERKS, ORBS, encodeRush, today, dailySeed } from './rush.js';
import { Progress, RANKS, LOOKS } from './progress.js';
import { MAP, MAX_TICS, TICRATE, EXIT, DEAD, formatTime, encodeRun, decodeRun, simulate, fromLmp, toLmp } from './run.js';

const REPO = 'https://github.com/OutBlade/doom-ghost';
const RAW = 'https://raw.githubusercontent.com/OutBlade/doom-ghost/main/site/';
const TIC_MS = 1000 / TICRATE;
const SLOT = { ai: 0, rival: 1, best: 2 };
const NEW_GHOST_POINTS = 3000;
const COLOR = { ai: '#ffbe28', rival: '#6fa8ff', you: '#ffffff' };

const $ = (id) => document.getElementById(id);
const store = {
  get(key) { try { return localStorage.getItem(`doom-ghost:${key}`); } catch { return null; } },
  set(key, value) { try { localStorage.setItem(`doom-ghost:${key}`, value); } catch { /* private window */ } },
};
const isTouch = matchMedia('(pointer: coarse)').matches;
document.body.classList.toggle('is-touch', isTouch);

let doom, wad, audio, screenCtx, frame;
let ai;                      // { name, cmds, tics, path }
let rival = null;            // from a link or the leaderboard
let best = null;             // your best run in this browser
let last = null;             // the run that just ended
let foe = null;              // who you race against right now
let ladder = [];             // earlier and earlier tries of the AI, slowest first: { tics, run }
let dare = null;             // a friend's rush: { name, seed, score, daily }
let options = null;          // how the current rush was started
const progress = new Progress(store);
const number = (n) => n.toLocaleString('en-US');
let mapLines = [];

// ---- game state. screen: loading, home, run, watch, pick, paused, result
let screen = 'loading';
let live = null;             // run in progress: { cmds, started, path }
let show = null;             // replay in progress: { cmds, at, then }
let clock = 0, before = 0;
let trail = store.get('trail') !== '0';
let pending = 0;             // turn the game has not used yet, in 1/65536 of a circle
const keys = new Set();
const touch = { stick: null, look: null, x: 0, y: 0, use: false, fire: false };

const setScreen = (name) => { screen = name; document.body.dataset.screen = name; };
const setHint = (text) => { if ($('hint').textContent !== text) $('hint').textContent = text; };
let flashTimer;
const flash = (text) => { setHint(text); clearTimeout(flashTimer); flashTimer = setTimeout(() => setHint(''), 4000); };

/** How many ghosts of the ladder your best time has beaten. */
const rungs = () => (best ? ladder.filter((g) => best.tics < g.tics).length : 0);
const ghostName = (i) => (i === ladder.length - 1 ? 'The AI' : `Ghost ${i + 1} of ${ladder.length}`);
async function opponent() {
  if (rival) return rival;
  const i = Math.min(rungs(), ladder.length - 1), g = ladder[i];
  g.runner ||= makeRunner(ghostName(i), await decodeRun(g.run));
  return g.runner;
}
const setMode = (mode) => { document.body.dataset.mode = mode; $('tretry').textContent = mode === 'rush' ? 'PAUSE' : 'RETRY'; };

// ------------------------------------------------------------------ loading

async function fetchBytes(url, onProgress) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  const total = +res.headers.get('content-length') || 0;
  if (!res.body || !onProgress) return new Uint8Array(await res.arrayBuffer());
  const reader = res.body.getReader(), parts = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); size += value.length;
    if (total) onProgress(Math.min(1, size / total));
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

async function boot() {
  const [wadBytes, lmp, engine, ghosts] = await Promise.all([
    fetchBytes('doom1.wad', (p) => { $('play').textContent = `Loading ${Math.round(p * 100)} %`; }),
    fetchBytes('ai.lmp'),
    createDoom({ print() {}, printErr() {} }),
    fetch('ladder.json').then((r) => r.json()),
  ]);
  doom = engine;
  wad = new Wad(wadBytes);
  $('logo').replaceChildren(wad.text('DOOM GHOST'));
  doom.FS.writeFile('doom1.wad', wadBytes);
  doom._race_init();
  window.doomGhost = { doom }; // for the console and for bots
  audio = new Audio(doom, wad);
  frame = new ImageData(320, 200);
  screenCtx = $('view').getContext('2d');

  ladder = ghosts;
  ai = makeRunner('The AI', fromLmp(lmp));
  mapLines = readMap();

  const saved = store.get('best');
  if (saved) {
    try { const r = makeRunner('Your best', await decodeRun(saved)); if (r.result === EXIT) best = r; } catch { /* old or damaged */ }
  }
  const problem = await readLink();
  $('play').disabled = $('daily').disabled = $('race').disabled = false;
  await goHome();
  if (problem) flash(problem);
  loadBoard();
  requestAnimationFrame(tick);
}

function makeRunner(name, cmds) {
  const { result, tics, path } = simulate(doom, cmds);
  return { name, cmds, result, tics, path };
}

function readMap() {
  const max = 2000, ptr = doom._malloc(max * 10);
  const n = doom._race_map_lines(ptr, max);
  const lines = [];
  for (let i = 0; i < n; i++) lines.push([...doom.HEAP16.subarray((ptr >> 1) + i * 5, (ptr >> 1) + i * 5 + 5)]);
  doom._free(ptr);
  return lines;
}

const cleanName = (s) => (s || '').replace(/[^\p{L}\p{N} ._-]/gu, '').trim().slice(0, 20);

async function readLink() {
  const params = new URLSearchParams(location.hash.slice(1));
  const run = params.get('r'), seed = params.get('s'), score = params.get('p');
  if (/^\d{1,10}$/.test(seed) && /^\d{1,9}$/.test(score)) {
    dare = { name: cleanName(params.get('n')) || 'A friend', seed: +seed >>> 0, score: +score };
    if (dailySeed(today()) === dare.seed) dare.daily = today();
    return '';
  }
  if (!run) return '';
  try {
    const r = makeRunner(cleanName(params.get('n')) || 'A friend', await decodeRun(run));
    if (r.result !== EXIT) throw new Error('This run never reaches the exit.');
    rival = r;
    return '';
  } catch (e) { return e.message; }
}

// ------------------------------------------------------------------ screens

async function goHome() {
  live = null; keys.clear();
  if (document.pointerLockElement) document.exitPointerLock();
  setScreen('home');
  setHint(''); clearFx();
  const pitch = $('pitch'), b = document.createElement('b');
  $('play').textContent = 'Play Orb Rush';
  if (dare) {
    b.textContent = number(dare.score);
    pitch.replaceChildren(`${dare.name} scored `, b, ' on this run. You get the same levels and the same orbs.');
    $('play').textContent = `Beat ${dare.name}`;
  } else if (rival) {
    b.textContent = `${formatTime(rival.tics)} seconds`;
    pitch.replaceChildren(`${rival.name} left DOOM's first level in `, b, '. Can you beat that?');
  } else pitch.textContent = 'Chase the orbs. Beat the clock. How deep can you get?';
  const day = progress.days[today()], n = Math.min(rungs(), ladder.length - 1);
  $('daily').lastElementChild.textContent = day ? `Your best today: ${number(day)}` : 'Same run for everybody, new at midnight UTC';
  $('race').firstElementChild.textContent = rival ? `Race ${rival.name}` : 'Speedrun';
  $('race').lastElementChild.textContent = rival ? `Beat ${formatTime(rival.tics)} s` : rungs() === ladder.length ? 'You beat the AI. Go faster' : `${ghostName(n)}: ${formatTime(ladder[n].tics)} s`;
  $('race').classList.toggle('main', !!rival);
  paintRank($('home'), progress.part, progress.part);
  $('goals').querySelector('ul').replaceChildren(...progress.goals.map((g) => row(g.text, `+${number(g.points)}`)));
  $('goals').hidden = !progress.goals.length;
  paintBoard();
  startShow((await opponent()).cmds, null);
}

function row(left, right, cls = '') {
  const li = document.createElement('li'), a = document.createElement('div'), b = document.createElement('span');
  a.textContent = left; b.textContent = right; li.className = cls; li.append(a, b);
  return li;
}

/** Rank and the way to the next one. The bar runs from one value to the other. */
function paintRank(panel, from, to) {
  const r = progress.rank, next = RANKS[r + 1], line = panel.querySelector('.rankline'), bar = panel.querySelector('.bar i');
  const name = document.createElement('b'), rest = document.createElement('span');
  name.textContent = RANKS[r][0];
  rest.textContent = next ? `${number(next[1] - progress.points)} points to ${next[0]}` : `${number(progress.points)} points`;
  line.replaceChildren(name, rest);
  bar.style.transition = 'none'; bar.style.width = `${from * 100}%`; bar.offsetWidth; // start here, then move
  bar.style.transition = ''; bar.style.width = `${to * 100}%`;
}

/** Replays a run on screen, seen from behind the runner. then = what to do at the end, null = loop. */
function startShow(cmds, then) {
  prepareGhosts([[SLOT.ai, { cmds }]]); // the chase camera follows slot 0
  doom._race_mute(then ? 0 : 1);
  doom._race_start(MAP.episode, MAP.map, MAP.skill);
  show = { cmds, at: 0, then, hold: 0 };
  clock = 0;
}

function prepareGhosts(list) {
  doom._race_trail(-1, 0);
  for (const slot of Object.values(SLOT)) doom._race_ghost_clear(slot);
  for (const [slot, runner] of list) simulate(doom, runner.cmds, slot);
}

async function startRun() {
  audio.unlock(); audio.song(1);
  setMode('race'); clearFx();
  const lockNow = !isTouch && !document.pointerLockElement;
  if (lockNow) lockMouse(); // before anything asynchronous: the browser wants it right after the click
  const next = await opponent();
  show = null; foe = next;
  const ghosts = [[SLOT.ai, foe === rival ? ai : foe]];
  if (rival) ghosts.push([SLOT.rival, rival]);
  if (best) ghosts.push([SLOT.best, best]);
  prepareGhosts(ghosts);
  doom._race_mute(0);
  doom._race_start(MAP.episode, MAP.map, MAP.skill);
  live = { cmds: [], started: false, path: [position()], near: 0, useHeld: 0, over: 0 };
  clock = 0; pending = 0;
  showTrail();
  setScreen('run');
  $('delta').textContent = '';
  waitHint();
}

const waitHint = () => setHint(isTouch || document.pointerLockElement ? 'The clock starts when you move' : 'The clock starts when you move. Click to turn with the mouse.');
const showTrail = () => doom._race_trail(trail ? (rival ? SLOT.rival : SLOT.ai) : -1, live.near);

function lockMouse() {
  const view = $('view');
  try {
    const p = view.requestPointerLock({ unadjustedMovement: true });
    if (p?.catch) p.catch(() => { try { view.requestPointerLock()?.catch?.(() => {}); } catch { /* keyboard still works */ } });
  } catch { /* keyboard still works */ }
}

const position = () => [doom._race_stat(0) / 16, doom._race_stat(1) / 16];

async function finishRun() {
  const cmds = Int8Array.from(live.cmds), had = rungs();
  last = { name: 'You', cmds, tics: doom._race_tics(), path: live.path, result: EXIT };
  const record = !best || last.tics < best.tics;
  if (record) { best = { ...last, name: 'Your best' }; }
  const beaten = rungs() - had;
  last.text = await encodeRun(cmds);
  if (record) store.set('best', last.text);
  const outcome = progress.add({ mode: 'race', tics: last.tics, rung: rungs(), score: beaten * NEW_GHOST_POINTS });
  if (document.pointerLockElement) document.exitPointerLock();
  setTimeout(showResult, 350, record, outcome, beaten);
}

function showResult(record, outcome, beaten = 0) {
  if (screen !== 'run' && screen !== 'watch') return;
  live = null; show = null;
  setHint('');
  const gap = last.tics - foe.tics;
  $('verdict').textContent = gap < 0 ? `You beat ${foe.name}` : gap === 0 ? `Dead heat with ${foe.name}`
    : record ? 'New personal best' : `${foe.name} got away`;
  $('time').replaceChildren(wad.digits(formatTime(last.tics)));
  const parts = [`${foe.name}: ${formatTime(foe.tics)}`];
  if (best && !record) parts.push(`your best: ${formatTime(best.tics)}`);
  $('compare').textContent = parts.join(' · ');
  drawRoute($('route'));
  $('share').hidden = $('submit').hidden = false;
  setScreen('result');
  const n = rungs(), news = [];
  if (beaten > 0) news.push(row(beaten > 1 ? `${beaten} ghosts beaten` : 'Ghost beaten', `+${number(beaten * NEW_GHOST_POINTS)}`, 'good'));
  if (!rival && n < ladder.length) news.push(row(`Next: ${ghostName(n)}`, `${formatTime(ladder[n].tics)} s`));
  paintOutcome(outcome, news);
  $('again').firstChild.textContent = !rival && beaten > 0 && n < ladder.length ? 'Race the next ghost ' : 'Race again ';
  shareLabel();
}

const shareLabel = () => { $('share').textContent = isTouch && navigator.share ? 'Send challenge' : 'Copy challenge link'; };

function paintOutcome(outcome, news) {
  if (outcome) {
    for (const g of outcome.reached) news.push(row(`Goal reached: ${g.text}`, `+${number(g.points)}`, 'good'));
    if (outcome.promoted) { news.push(row(`Promoted to ${RANKS[progress.rank][0]}`, '', 'good')); audio.effect('DSGETPOW'); }
    for (const l of outcome.unlocked) news.push(row(`New colours unlocked: ${l.name}`, '', 'good'));
  }
  const goal = progress.goals[0];
  if (goal) news.push(row(`Goal: ${goal.text}`, `+${number(goal.points)}`));
  $('news').replaceChildren(...news);
  paintRank($('result'), outcome && !outcome.promoted ? outcome.before.part : outcome ? 0 : progress.part, progress.part);
}

// ------------------------------------------------------------------ Orb Rush

/** how: { seed, daily, foe }. Without a seed every game is new. */
function startRush(how) {
  audio.unlock();
  options = how; show = null;
  setMode('rush'); clearFx();
  doom._race_trail(-1, 0);
  for (const slot of Object.values(SLOT)) doom._race_ghost_clear(slot);
  doom._race_mute(0);
  const game = new Rush(doom, how.seed ?? crypto.getRandomValues(new Uint32Array(1))[0]);
  live = { game, cmds: [], started: false, path: [], near: 0, useHeld: 0, over: 0, slow: 0, opened: 0, weapon: 0 };
  clock = 0; pending = 0;
  setScreen('run');
  $('delta').textContent = '';
  rushEvents(); paintRush();
  waitHint();
  if (!isTouch && !document.pointerLockElement) lockMouse();
}

function rushEvents() {
  const { game } = live;
  for (const e of game.events.splice(0)) {
    const secs = e.time ? `+${(e.time / TICRATE).toFixed(1)} s` : '';
    if (e.type === 'orb') {
      pop(`+${number(e.points)}  ${secs}`, e.gold ? 'gold big' : 'gold');
      audio.effect(e.gold ? 'DSGETPOW' : 'DSITEMUP', e.gold ? 1 : Math.min(2.4, 1 + e.combo * 0.07));
      navigator.vibrate?.(e.gold ? 40 : 15);
    } else if (e.type === 'kill') pop(`Kill +${number(e.points)}  ${secs}`);
    else if (e.type === 'drop') pop('Combo halved', 'bad');
    else if (e.type === 'stage') { pop(`Stage ${game.stage}`, 'big'); audio.song(game.map); pending = 0; }
    else if (e.type === 'skip') pop('Shortcut: no perk', 'bad');
    else if (e.type === 'moved') pop('The orb moved');
    else if (e.type === 'heart') { pop('Second chance', 'big gold'); audio.effect('DSGETPOW', 0.7); }
    else if (e.type === 'clear') openPick(e.bonus);
    else if (e.type === 'over') finishRush();
  }
}

function pop(text, cls = '') {
  const box = $('pops'), span = document.createElement('span');
  span.textContent = text; span.className = cls;
  for (const old of box.children) old.style.top = `${(parseFloat(old.style.top) || 0) - 26}px`; // keep them apart
  box.append(span);
  span.onanimationend = () => span.remove();
}
function clearFx() { $('pops').replaceChildren(); $('arrow').style.display = 'none'; }

const painted = {};
function paint(key, value, how) { if (painted[key] !== value) { painted[key] = value; how(value); } }
function paintRush() {
  const { game } = live;
  paint('score', game.score, (v) => $('score').replaceChildren(wad.digits(String(v))));
  paint('stage', `Stage ${game.stage} · orb ${Math.min(ORBS, ORBS - game.left + 1)} of ${ORBS}`, (v) => { $('stageno').textContent = v; });
  paint('mult', game.combo ? game.mult : 0, (v) => { $('combo').classList.toggle('on', v > 0); $('combo').firstElementChild.textContent = `x${v}`; });
  $('combo').querySelector('s').style.width = `${Math.max(0, Math.min(1, game.chain / game.window)) * 100}%`;
  if (game.phase !== 'play') { $('arrow').style.display = 'none'; return; }
  const turn = ((((doom._rush_heading(8) - doom._race_stat(5)) & 0xffff) + 0x8000) & 0xffff) - 0x8000;
  const off = Math.abs(turn) > 4500;
  $('arrow').style.display = off ? 'block' : 'none';
  if (off) $('arrow').style.transform = `rotate(${-turn / 65536}turn)`;
  const left = Math.ceil(game.clock / TICRATE);
  if (live.started && left <= 5) paint('beep', left, () => audio.effect('DSSWTCHN', 1.5, 0.35));
}

let selected = 1, slide = 0, openedAt = 0;
function openPick(bonus) {
  const { game } = live;
  keys.clear(); touch.fire = touch.use = false;
  $('picktitle').textContent = `Stage ${game.stage} cleared`;
  $('pickline').textContent = `+${number(bonus)} for the time left. Pick one:`;
  $('cards').replaceChildren(...game.offer.map((name, i) => {
    const perk = PERKS[name], b = document.createElement('button'), title = document.createElement('b'), text = document.createElement('span');
    const picture = document.createElement('canvas'), from = wad.patch(perk.sprite);
    if (from) { picture.width = from.width; picture.height = from.height; picture.getContext('2d').drawImage(from, 0, 0); }
    picture.style.height = `${Math.min(64, (from?.height || 16) * 2)}px`;
    title.textContent = perk.name + (game.perks[name] && !perk.use ? ` ${game.perks[name] + 1}` : ''); text.textContent = perk.text;
    b.append(picture, title, text);
    b.onclick = () => choosePick(i);
    return b;
  }));
  clearFx();
  openedAt = performance.now();
  audio.effect('DSGETPOW');
  setScreen('pick');
  selectCard(1);
}
function selectCard(i) {
  selected = Math.max(0, Math.min(2, i)); slide = 0;
  [...$('cards').children].forEach((c, k) => c.classList.toggle('sel', k === selected));
}
function choosePick(i) {
  if (screen !== 'pick' || performance.now() - openedAt < 400) return; // still shooting
  live.game.choose(i);
  audio.effect('DSWPNUP');
  keys.clear(); clock = 0;
  setScreen('run');
  rushEvents(); paintRush();
  if (!isTouch && !document.pointerLockElement) lockMouse();
}

function pause() {
  if (screen !== 'run' || !live?.game || live.over) return;
  if (!live.started) { goHome(); return; }
  keys.clear(); setHint('');
  setScreen('paused');
  if (document.pointerLockElement) document.exitPointerLock();
}
function resume() {
  if (screen !== 'paused') return;
  setScreen('run'); clock = 0;
  if (!isTouch) lockMouse();
}

async function finishRush() {
  const run = live, { game } = run;
  run.over = DEAD;
  clearFx();
  setHint(game.why === 'dead' ? 'You died' : 'Out of time');
  const outcome = progress.add({ mode: 'rush', score: game.score, stage: game.stage, orbs: game.orbs, kills: game.kills, mult: game.bestMult, golds: game.golds, daily: options.daily || 0, rung: rungs() });
  last = { rush: true, game, daily: options.daily, text: await encodeRush(game.seed, game.picks, Int8Array.from(run.cmds)) };
  setTimeout(() => {
    if (live !== run) return; // restarted in the meantime
    if (document.pointerLockElement) document.exitPointerLock();
    showRushResult(outcome);
  }, 900);
}

function showRushResult(outcome) {
  live = null; setHint('');
  const { game } = last, old = last.daily ? outcome.before.day : outcome.before.best, target = options.foe;
  const record = game.score > old && game.score > 0;
  $('share').hidden = $('submit').hidden = !game.score;
  $('verdict').textContent = !game.score ? 'Follow the arrow to the orb' : target && game.score > target.score ? `You beat ${target.name}`
    : target ? `${number(target.score - game.score + 1)} points short of ${target.name}`
    : record ? (last.daily ? 'Your best today' : 'New best score')
    : `${number(old - game.score)} points short of your best`;
  $('time').replaceChildren(wad.digits(String(game.score)));
  $('compare').textContent = `Stage ${game.stage} · ${game.orbs} orbs · ${game.kills} ${game.kills === 1 ? 'kill' : 'kills'} · best combo x${game.bestMult}`;
  setScreen('result');
  paintOutcome(outcome, []);
  $('again').firstChild.textContent = 'Play again ';
  shareLabel();
}

// ------------------------------------------------------------------ route picture

function drawRoute(canvas) {
  const ctx = canvas.getContext('2d'), { width: w, height: h } = canvas;
  const xs = mapLines.flatMap((l) => [l[0], l[2]]), ys = mapLines.flatMap((l) => [l[1], l[3]]);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const top = 34, pad = 14, k = Math.min((w - pad * 2) / (x1 - x0), (h - top - pad) / (y1 - y0));
  const ox = (w - (x1 - x0) * k) / 2, oy = top + (h - top - pad - (y1 - y0) * k) / 2;
  const X = (x) => ox + (x - x0) * k, Y = (y) => oy + (y1 - y) * k;
  ctx.fillStyle = '#0a0705'; ctx.fillRect(0, 0, w, h);
  for (const kind of [1, 0]) {
    ctx.strokeStyle = kind ? '#40301f' : '#9a2a1c'; ctx.lineWidth = kind ? 1 : 1.6;
    ctx.beginPath();
    for (const l of mapLines) if (l[4] === kind) { ctx.moveTo(X(l[0]), Y(l[1])); ctx.lineTo(X(l[2]), Y(l[3])); }
    ctx.stroke();
  }
  const runs = [[foe, foe === rival ? COLOR.rival : COLOR.ai, foe.name]];
  runs.push([last, COLOR.you, 'You']);
  ctx.font = '600 15px "Segoe UI", system-ui, sans-serif'; ctx.textBaseline = 'middle';
  let tx = pad;
  for (const [run, color, label] of runs) {
    ctx.strokeStyle = color; ctx.lineWidth = 2.5; ctx.lineJoin = 'round';
    ctx.beginPath(); run.path.forEach(([x, y], i) => (i ? ctx.lineTo(X(x), Y(y)) : ctx.moveTo(X(x), Y(y)))); ctx.stroke();
    ctx.fillStyle = color;
    for (let i = 0; i < run.path.length; i += TICRATE) { ctx.beginPath(); ctx.arc(X(run.path[i][0]), Y(run.path[i][1]), 3.4, 0, 7); ctx.fill(); }
    const text = `${label}: ${formatTime(run.tics)}`;
    ctx.fillText(text, tx, 18); tx += ctx.measureText(text).width + 22;
  }
}

// ------------------------------------------------------------------ input

const MOVES = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space', 'KeyE', 'ControlLeft']);
let restartAt = 0;
function restart() {
  if (document.body.dataset.mode !== 'rush') { startRun(); return; }
  // A long rush should not end by accident.
  if (live && !live.over && live.game.tics > 35 * 8 && performance.now() - restartAt > 1500) { restartAt = performance.now(); flash('Press R again to start over'); return; }
  startRush(options);
}

addEventListener('keydown', (e) => {
  if (e.metaKey || e.altKey || (e.ctrlKey && e.code !== 'ControlLeft' && !keys.has('ControlLeft'))) return;
  if (screen === 'run' || screen === 'watch') {
    if (MOVES.has(e.code)) { e.preventDefault(); keys.add(e.code); }
    if (e.code === 'Escape') { if (live?.game) pause(); else goHome(); }
    if (live?.game && /^Digit[1-5]$/.test(e.code)) live.weapon = +e.code[5];
  } else if (screen === 'pick') {
    if (/^Digit[1-3]$/.test(e.code)) choosePick(e.code[5] - 1);
    if (e.code === 'KeyA' || e.code === 'ArrowLeft') selectCard(selected - 1);
    if (e.code === 'KeyD' || e.code === 'ArrowRight') selectCard(selected + 1);
    if ((e.code === 'Space' || e.code === 'Enter') && !e.repeat) { e.preventDefault(); choosePick(selected); }
    return;
  }
  if (e.repeat) return;
  if (e.code === 'KeyR' && ['run', 'watch', 'result', 'paused'].includes(screen)) restart();
  if (e.code === 'KeyT' && audio) toggleTrail();
  if (e.code === 'KeyM' && audio) { audio.toggleMusic(); paintTools(); }
});
addEventListener('keyup', (e) => keys.delete(e.code));
addEventListener('blur', () => { keys.clear(); pause(); });
document.addEventListener('visibilitychange', () => { if (document.hidden) pause(); });
addEventListener('mousemove', (e) => {
  if (screen === 'run' && !isTouch) pending -= e.movementX * 22 * sensitivity;
  if (screen === 'pick' && document.pointerLockElement) {
    slide += e.movementX;
    if (Math.abs(slide) > 90) selectCard(selected + Math.sign(slide));
  }
});
const sensitivity = Math.min(5, Math.max(0.1, +new URLSearchParams(location.search).get('sens') || 1));
$('view').addEventListener('mousedown', () => {
  if (screen === 'pick' && document.pointerLockElement) { choosePick(selected); return; }
  if (screen !== 'run' || isTouch) return;
  if (!document.pointerLockElement) lockMouse(); else keys.add('Mouse');
});
addEventListener('mouseup', () => keys.delete('Mouse'));
document.addEventListener('pointerlockchange', () => {
  if (document.pointerLockElement && live && !live.started) waitHint();
  if (!document.pointerLockElement && screen === 'run' && live && !live.over) { if (live.game) pause(); else goHome(); }
});

const stage = $('stage');
stage.addEventListener('touchstart', (e) => {
  if (screen !== 'run' || e.target.closest('button')) return;
  e.preventDefault();
  for (const t of e.changedTouches) {
    if (t.clientX < innerWidth / 2) { if (touch.stick === null) { touch.stick = t.identifier; touch.ox = t.clientX; touch.oy = t.clientY; } }
    else if (touch.look === null) { touch.look = t.identifier; touch.lx = t.clientX; }
  }
}, { passive: false });
stage.addEventListener('touchmove', (e) => {
  if (screen !== 'run') return;
  e.preventDefault();
  for (const t of e.changedTouches) {
    if (t.identifier === touch.stick) {
      const dx = (t.clientX - touch.ox) / 44, dy = (t.clientY - touch.oy) / 44, len = Math.max(1, Math.hypot(dx, dy));
      touch.x = dx / len; touch.y = -dy / len;
      $('stick').firstElementChild.style.transform = `translate(${touch.x * 42}px, ${-touch.y * 42}px)`;
    } else if (t.identifier === touch.look) { pending -= (t.clientX - touch.lx) * 90 * sensitivity; touch.lx = t.clientX; }
  }
}, { passive: false });
const release = (e) => {
  for (const t of e.changedTouches) {
    if (t.identifier === touch.stick) { touch.stick = null; touch.x = touch.y = 0; $('stick').firstElementChild.style.transform = ''; }
    if (t.identifier === touch.look) touch.look = null;
  }
};
stage.addEventListener('touchend', release); stage.addEventListener('touchcancel', release);
for (const [id, key] of [['tuse', 'use'], ['tfire', 'fire']]) {
  $(id).addEventListener('pointerdown', (e) => { e.preventDefault(); touch[key] = true; });
  for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) $(id).addEventListener(ev, () => { touch[key] = false; });
}

/** Turns what is held down into one game command, with the same limits the AI has. */
function readCommand() {
  const on = (...codes) => codes.some((c) => keys.has(c));
  let forward = (on('KeyW', 'ArrowUp') ? 50 : 0) - (on('KeyS', 'ArrowDown') ? 50 : 0);
  let side = (on('KeyD') ? 50 : 0) - (on('KeyA') ? 50 : 0);
  if (touch.stick !== null) {
    // Full tilt in a diagonal gives full speed in both directions, as on a keyboard.
    const m = Math.max(Math.abs(touch.x), Math.abs(touch.y), 0.001), len = Math.hypot(touch.x, touch.y);
    const eased = (v) => (Math.abs(v) < 0.25 ? 0 : v);
    forward = Math.round(eased((touch.y / m) * len) * 50); side = Math.round(eased((touch.x / m) * len) * 50);
  }
  if (on('ArrowLeft')) pending += 1280;
  if (on('ArrowRight')) pending -= 1280;
  const turn = Math.max(-128, Math.min(127, Math.round(pending / 256)));
  let buttons = on('Mouse', 'ControlLeft') || touch.fire ? 1 : 0;
  // The game only reacts when "use" goes down. While the key is held it is pressed every other tic
  // until something reacts, and then left alone: a second press would close the door again.
  const uses = doom._race_stat(7);
  if (!on('KeyE', 'Space') && !touch.use) live.useHeld = 0;
  else if (live.useHeld >= 0) live.useHeld = live.useHeld && uses !== live.uses ? -1 : live.useHeld + 1;
  live.uses = uses;
  if (live.useHeld > 0 && live.useHeld % 2 === 1) buttons |= 2;
  if (live.game) {
    // In a rush doors open when you run into them. Keys 1 to 5 change the weapon.
    live.slow = (forward || side) && doom._race_stat(4) < 600 ? live.slow + 1 : 0;
    if (live.slow > 4 && live.game.tics - live.opened > 50) { buttons |= 2; live.opened = live.game.tics; }
    if (live.weapon) { buttons |= 4 | ((live.weapon - 1) << 3); live.weapon = 0; }
  }
  return [forward, side, turn, buttons];
}

// ------------------------------------------------------------------ main loop

function stepLive() {
  const cmd = readCommand();
  if (!live.started) {
    if (!cmd[0] && !cmd[1] && !cmd[3]) return;
    live.started = true;
    setHint('');
  }
  pending -= cmd[2] * 256;
  live.cmds.push(...cmd);
  if (live.game) { live.game.step(cmd); rushEvents(); if (live) paintRush(); return; }
  const result = doom._race_step(...cmd);
  live.path.push(position());
  if (result === EXIT) { live.over = EXIT; finishRun(); }
  else if (result === DEAD) { live.over = DEAD; setHint(isTouch ? 'You died. Tap RETRY.' : 'You died. Press R.'); }
  else if (live.cmds.length / 4 >= MAX_TICS) { live.over = DEAD; setHint('Three minutes are up. Press R.'); }
  else paintDelta();
}

/** How far ahead or behind you are: compares when each of you passed this spot. */
function paintDelta() {
  const [x, y] = live.path[live.path.length - 1];
  let near = live.near, d = Infinity;
  for (let i = live.near; i < Math.min(foe.path.length, live.near + 40); i++) {
    const q = (foe.path[i][0] - x) ** 2 + (foe.path[i][1] - y) ** 2;
    if (q < d) { d = q; near = i; }
  }
  if (d > 400 ** 2) return;
  live.near = near;
  showTrail();
  const tics = live.path.length - 1 - near, el = $('delta');
  if (tics < 3 && tics > -3) { el.textContent = ''; return; }
  el.textContent = `${tics > 0 ? '+' : '-'}${formatTime(Math.abs(tics))}`;
  el.className = tics > 0 ? 'behind' : 'ahead';
}

function stepShow() {
  if (show.hold) {
    if (--show.hold === 0) { if (show.then) { const then = show.then; show = null; then(); } else startShow(show.cmds, null); }
    return;
  }
  const { cmds, at } = show;
  const result = at < cmds.length ? doom._race_step(cmds[at], cmds[at + 1], cmds[at + 2], cmds[at + 3]) : EXIT;
  show.at += 4;
  if (result) show.hold = 45;
}

function paintClock() {
  const left = live?.game && Math.max(0, live.game.clock);
  const low = live?.game && live.started && left < 10 * TICRATE;
  const text = !live?.game ? formatTime(doom._race_tics()) : low ? formatTime(left).slice(0, -1) : String(Math.floor(left / TICRATE));
  paint('clock', text, (v) => $('clock').replaceChildren(wad.digits(v)));
  paint('low', !!low, (v) => $('clock').classList.toggle('low', v));
}

function tick(now) {
  requestAnimationFrame(tick);
  const passed = Math.min(250, now - before);
  before = now;
  const running = () => live && !live.over && screen === 'run';
  const active = running() || show;
  if (active) {
    clock += passed;
    while (clock >= TIC_MS && (running() || show)) { clock -= TIC_MS; if (live) stepLive(); else stepShow(); }
  }
  const waiting = live && (!live.started || screen !== 'run');
  const alpha = waiting || (live && live.over) || (show && show.hold) ? 65536 : Math.floor(Math.min(1, clock / TIC_MS) * 65536);
  if (screen !== 'result') {
    const ptr = doom._race_render(alpha, Math.round(live ? pending : 0), show ? 2 : 0);
    frame.data.set(doom.HEAPU8.subarray(ptr, ptr + 256000));
    screenCtx.putImageData(frame, 0, 0);
    paintClock();
  }
  audio.pump();
}

// ------------------------------------------------------------------ buttons

$('race').onclick = () => startRun();
$('play').onclick = () => startRush(dare ? { seed: dare.seed, daily: dare.daily, foe: dare } : {});
$('daily').onclick = () => { const day = today(); startRush({ seed: dailySeed(day), daily: day }); };
$('again').onclick = restart;
$('resume').onclick = resume;
$('quit').onclick = () => { live.game.end('time'); setScreen('run'); rushEvents(); };
$('tretry').onclick = () => (live?.game ? pause() : startRun());
$('back').onclick = goHome;
const watch = (runner, then) => { audio.unlock(); startShow(runner.cmds, then); setScreen('watch'); $('delta').textContent = ''; setHint(isTouch ? '' : 'R to race, Esc for the menu'); };
$('replay').onclick = () => watch(last, () => showResult(false));

const challengeUrl = (name) => `${location.origin}${location.pathname}#${name ? `n=${encodeURIComponent(name)}&` : ''}${last.rush ? `s=${last.game.seed}&p=${last.game.score}` : `r=${last.text}`}`;

$('share').onclick = async () => {
  const known = store.get('name');
  const name = known ?? cleanName(prompt('Name on the challenge (optional)', '') || '');
  if (known === null) store.set('name', name);
  const url = challengeUrl(name), text = last.rush
    ? `I scored ${number(last.game.score)} in DOOM Orb Rush and got to stage ${last.game.stage}. Same run for you:`
    : `I escaped DOOM's first level in ${formatTime(last.tics)} seconds. Race my ghost:`;
  if (isTouch && navigator.share) { try { await navigator.share({ text, url }); } catch { /* closed */ } return; }
  try { await navigator.clipboard.writeText(`${text} ${url}`); $('share').textContent = 'Copied. Paste it to a friend'; }
  catch { prompt('Copy this link', url); }
};

$('submit').onclick = async () => {
  const intro = 'Do not change the text below. It is the run itself, and it is replayed to measure it.';
  const title = last.rush ? `[rush] ${last.game.score}` : `[run] ${formatTime(last.tics)}`;
  const address = (body) => `${REPO}/issues/new?title=${encodeURIComponent(title)}&body=${encodeURIComponent(body)}`;
  const body = `${intro}\n\n\`\`\`\n${last.text}\n\`\`\`\n`;
  if (body.length > 60000) { flash('This run is too long for a GitHub issue.'); return; }
  let url = address(body);
  if (url.length > 7500) {
    // Too long for an address, so it travels in the clipboard.
    try { await navigator.clipboard.writeText(body); } catch { flash('The browser did not allow copying the run.'); return; }
    url = address('Your run is in the clipboard. Delete this line, paste (Ctrl+V) and submit.');
  }
  open(url, '_blank', 'noopener');
};

function save(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}
$('picture').onclick = () => {
  const big = document.createElement('canvas'); big.width = 1280; big.height = 800;
  big.getContext('2d').drawImage($('route'), 0, 0, 1280, 800);
  big.toBlob((b) => save(b, `e1m1-${formatTime(last.tics)}.png`));
};
$('lmp').onclick = () => save(new Blob([toLmp(last.cmds)]), `e1m1-${formatTime(last.tics).replace('.', '')}.lmp`);

function toggleTrail() { trail = !trail; store.set('trail', trail ? '1' : '0'); if (live) showTrail(); paintTools(); }
function paintTools() {
  $('trail').classList.toggle('off', !trail);
  $('music').classList.toggle('off', !audio.music);
  $('sound').classList.toggle('off', !audio.level);
  const look = LOOKS[progress.look];
  document.documentElement.style.setProperty('--look', look.css);
  $('look').textContent = progress.looks.length > 1 ? look.name : 'Colours';
}
$('trail').onclick = toggleTrail;
$('look').onclick = () => {
  progress.nextLook(); paintTools();
  const next = LOOKS.find((l) => l.rank > progress.rank);
  if (next) flash(`Next colours at rank ${RANKS[next.rank][0]}: ${next.name}`);
};
$('music').onclick = () => { if (!audio) return; audio.unlock(); audio.toggleMusic(); paintTools(); };
$('sound').onclick = () => { if (!audio) return; audio.unlock(); audio.setLevel(audio.level ? 0 : 0.8); paintTools(); };
$('full').onclick = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.());
if (!document.documentElement.requestFullscreen) $('full').hidden = true;

// ------------------------------------------------------------------ leaderboard

let boards = { race: [], all: [], daily: {} }, tab = 'daily';

async function fetchBoard(file) {
  for (const url of [RAW + file, file]) {
    try { const res = await fetch(url, { cache: 'no-cache' }); if (res.ok) return await res.json(); } catch { /* offline: try the next one */ }
  }
  return null;
}
async function loadBoard() {
  const [race, rush] = await Promise.all([fetchBoard('leaderboard.json'), fetchBoard('rush.json')]);
  boards = { race: (race || []).filter((r) => typeof r?.user === 'string' && Number.isInteger(r.tics)), all: rush?.all || [], daily: rush?.daily || {} };
  paintBoard();
}

function paintBoard() {
  for (const b of document.querySelectorAll('[data-board]')) b.setAttribute('aria-selected', String(b.dataset.board === tab));
  const cell = (cls, text) => { const s = document.createElement('span'); s.className = cls; s.textContent = text; return s; };
  const line = (rank, who, value, end, own) => { const li = document.createElement('li'); li.append(cell('rank', rank), cell(own ? 'who ai' : 'who', who), cell('t', value), end); return li; };
  let rank = 0;
  if (tab !== 'race') {
    const rows = (tab === 'daily' ? boards.daily[today()] || [] : boards.all).filter((r) => typeof r?.user === 'string' && Number.isInteger(r.score)).slice(0, 50);
    const mine = tab === 'daily' ? progress.days[today()] : progress.best;
    const all = [...rows]; // your own best shows where you would stand
    if (mine) all.push({ user: 'You, in this browser', score: mine, own: true });
    all.sort((a, b) => b.score - a.score);
    $('rows').replaceChildren(...all.map((r) => line(r.own ? '' : String(++rank), r.user, number(r.score), cell('fine', r.own ? '' : `stage ${r.stage}`), r.own)));
    if (!rows.length) $('rows').append(line('', tab === 'daily' ? 'Nobody has entered today yet' : 'Nobody has entered yet', '', cell('', '')));
    return;
  }
  const all = [...boards.race, { user: 'The AI', tics: ai.tics, ai: true }].sort((a, b) => a.tics - b.tics).slice(0, 50);
  $('rows').replaceChildren(...all.map((r) => {
    const go = document.createElement('button');
    go.textContent = 'Race';
    go.setAttribute('aria-label', `Race ${r.user}`);
    go.onclick = async () => {
      try { rival = r.ai ? ai : makeRunner(r.user, await decodeRun(r.run)); await startRun(); } catch (e) { goHome(); flash(e.message); }
    };
    return line(r.ai ? '' : String(++rank), r.user, formatTime(r.tics), go, r.ai);
  }));
}
for (const b of document.querySelectorAll('[data-board]')) b.onclick = () => { tab = b.dataset.board; paintBoard(); };

addEventListener('hashchange', () => location.reload());

boot().then(paintTools).catch((e) => {
  console.error(e);
  $('play').textContent = 'Could not load';
  $('pitch').textContent = 'The game did not load. Check your connection and reload. The browser must support WebAssembly.';
});
