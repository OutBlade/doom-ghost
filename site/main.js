import createDoom from './doom.js';
import { Wad } from './wad.js';
import { Audio } from './audio.js';
import { MAP, MAX_TICS, TICRATE, EXIT, DEAD, formatTime, encodeRun, decodeRun, simulate, fromLmp, toLmp } from './run.js';

const REPO = 'https://github.com/OutBlade/doom-ghost';
const BOARD = 'https://raw.githubusercontent.com/OutBlade/doom-ghost/main/site/leaderboard.json';
const TIC_MS = 1000 / TICRATE;
const SLOT = { ai: 0, rival: 1, best: 2 };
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
let mapLines = [];

// ---- game state. screen: loading, home, run, watch, result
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

const opponent = () => rival || ai;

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
  const [wadBytes, lmp, engine] = await Promise.all([
    fetchBytes('doom1.wad', (p) => { $('race').textContent = `Loading ${Math.round(p * 100)} %`; }),
    fetchBytes('ai.lmp'),
    createDoom({ print() {}, printErr() {} }),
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

  ai = makeRunner('AI', fromLmp(lmp));
  mapLines = readMap();

  const saved = store.get('best');
  if (saved) {
    try { const r = makeRunner('Your best', await decodeRun(saved)); if (r.result === EXIT) best = r; } catch { /* old or damaged */ }
  }
  const problem = await readLink();
  $('race').disabled = $('watch').disabled = false;
  goHome();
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
  const run = params.get('r');
  if (!run) return '';
  try {
    const r = makeRunner(cleanName(params.get('n')) || 'A friend', await decodeRun(run));
    if (r.result !== EXIT) throw new Error('This run never reaches the exit.');
    rival = r;
    return '';
  } catch (e) { return e.message; }
}

// ------------------------------------------------------------------ screens

function goHome() {
  live = null; keys.clear();
  if (document.pointerLockElement) document.exitPointerLock();
  setScreen('home');
  setHint('');
  const pitch = $('pitch'), b = document.createElement('b');
  if (rival) {
    b.textContent = `${formatTime(rival.tics)} seconds`;
    pitch.replaceChildren(`${rival.name} left DOOM's first level in `, b, '. Can you beat that?');
    $('race').textContent = `Race ${rival.name}`;
  } else {
    b.textContent = `${formatTime(ai.tics)} seconds`;
    pitch.replaceChildren("An AI leaves DOOM's first level in ", b, '. Race its ghost.');
    $('race').textContent = 'Race the AI';
  }
  startShow(opponent().cmds, null);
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

function startRun() {
  audio.unlock();
  show = null;
  const ghosts = [[SLOT.ai, ai]];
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
  if (!isTouch && !document.pointerLockElement) lockMouse();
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
  const cmds = Int8Array.from(live.cmds);
  last = { name: 'You', cmds, tics: doom._race_tics(), path: live.path, result: EXIT };
  const record = !best || last.tics < best.tics;
  if (record) { best = { ...last, name: 'Your best' }; }
  last.text = await encodeRun(cmds);
  if (record) store.set('best', last.text);
  if (document.pointerLockElement) document.exitPointerLock();
  setTimeout(showResult, 350, record);
}

function showResult(record) {
  if (screen !== 'run' && screen !== 'watch') return;
  live = null; show = null;
  setHint('');
  const foe = opponent(), gap = last.tics - foe.tics;
  $('verdict').textContent = gap < 0 ? `You beat ${foe === ai ? 'the AI' : foe.name}`
    : gap === 0 ? `Dead heat with ${foe === ai ? 'the AI' : foe.name}`
    : record ? 'New personal best' : `${foe === ai ? 'The AI' : foe.name} got away`;
  $('time').replaceChildren(wad.digits(formatTime(last.tics)));
  const parts = [`${foe === ai ? 'AI' : foe.name} ${formatTime(foe.tics)}`];
  if (foe !== ai) parts.push(`AI ${formatTime(ai.tics)}`);
  if (best && !record) parts.push(`your best ${formatTime(best.tics)}`);
  $('compare').textContent = parts.join(' · ');
  drawRoute($('route'));
  setScreen('result');
  $('share').textContent = isTouch && navigator.share ? 'Send challenge' : 'Copy challenge link';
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
  const runs = [[ai, COLOR.ai, 'AI']];
  if (rival) runs.push([rival, COLOR.rival, rival.name]);
  runs.push([last, COLOR.you, 'You']);
  ctx.font = '600 15px "Segoe UI", system-ui, sans-serif'; ctx.textBaseline = 'middle';
  let tx = pad;
  for (const [run, color, label] of runs) {
    ctx.strokeStyle = color; ctx.lineWidth = 2.5; ctx.lineJoin = 'round';
    ctx.beginPath(); run.path.forEach(([x, y], i) => (i ? ctx.lineTo(X(x), Y(y)) : ctx.moveTo(X(x), Y(y)))); ctx.stroke();
    ctx.fillStyle = color;
    for (let i = 0; i < run.path.length; i += TICRATE) { ctx.beginPath(); ctx.arc(X(run.path[i][0]), Y(run.path[i][1]), 3.4, 0, 7); ctx.fill(); }
    const text = `${label} ${formatTime(run.tics)}`;
    ctx.fillText(text, tx, 18); tx += ctx.measureText(text).width + 22;
  }
}

// ------------------------------------------------------------------ input

const MOVES = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space', 'KeyE', 'ControlLeft']);

addEventListener('keydown', (e) => {
  if (e.metaKey || e.altKey || (e.ctrlKey && e.code !== 'ControlLeft' && !keys.has('ControlLeft'))) return;
  if (screen === 'run' || screen === 'watch') {
    if (MOVES.has(e.code)) { e.preventDefault(); keys.add(e.code); }
    if (e.code === 'Escape') goHome();
  }
  if (e.repeat) return;
  if (e.code === 'KeyR' && screen !== 'loading') startRun();
  if (e.code === 'KeyT' && audio) toggleTrail();
  if (e.code === 'KeyM' && audio) { audio.toggleMusic(); paintTools(); }
});
addEventListener('keyup', (e) => keys.delete(e.code));
addEventListener('blur', () => keys.clear());
addEventListener('mousemove', (e) => {
  if (document.pointerLockElement && screen === 'run') pending -= e.movementX * 22 * sensitivity;
});
const sensitivity = Math.min(5, Math.max(0.1, +new URLSearchParams(location.search).get('sens') || 1));
$('view').addEventListener('mousedown', () => {
  if (screen !== 'run' || isTouch) return;
  if (!document.pointerLockElement) lockMouse(); else keys.add('Mouse');
});
addEventListener('mouseup', () => keys.delete('Mouse'));
document.addEventListener('pointerlockchange', () => {
  if (document.pointerLockElement && live && !live.started) waitHint();
  if (!document.pointerLockElement && screen === 'run' && live && !live.over) goHome();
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
  const result = doom._race_step(...cmd);
  live.path.push(position());
  if (result === EXIT) { live.over = EXIT; finishRun(); }
  else if (result === DEAD) { live.over = DEAD; setHint(isTouch ? 'You died. Tap RETRY.' : 'You died. Press R.'); }
  else if (live.cmds.length / 4 >= MAX_TICS) { live.over = DEAD; setHint('Three minutes are up. Press R.'); }
  else paintDelta();
}

/** How far ahead or behind you are: compares when each of you passed this spot. */
function paintDelta() {
  const foe = opponent(), [x, y] = live.path[live.path.length - 1];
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

let shownTics = -1;
function paintClock() {
  const tics = doom._race_tics();
  if (tics === shownTics) return;
  shownTics = tics;
  $('clock').replaceChildren(wad.digits(formatTime(tics)));
}

function tick(now) {
  requestAnimationFrame(tick);
  const passed = Math.min(250, now - before);
  before = now;
  const active = (live && !live.over) || show;
  if (active) {
    clock += passed;
    while (clock >= TIC_MS && ((live && !live.over) || show)) { clock -= TIC_MS; if (live) stepLive(); else stepShow(); }
  }
  const waiting = live && !live.started;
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

$('race').onclick = startRun;
$('again').onclick = startRun;
$('tretry').onclick = startRun;
$('back').onclick = goHome;
const watch = (runner, then) => { audio.unlock(); startShow(runner.cmds, then); setScreen('watch'); $('delta').textContent = ''; setHint(isTouch ? '' : 'R to race, Esc for the menu'); };
$('watch').onclick = () => watch(opponent(), goHome);
$('replay').onclick = () => watch(last, () => showResult(false));

const challengeUrl = (name) => `${location.origin}${location.pathname}#${name ? `n=${encodeURIComponent(name)}&` : ''}r=${last.text}`;

$('share').onclick = async () => {
  const known = store.get('name');
  const name = known ?? cleanName(prompt('Name on the challenge (optional)', '') || '');
  if (known === null) store.set('name', name);
  const url = challengeUrl(name), text = `I escaped DOOM's first level in ${formatTime(last.tics)} seconds. Race my ghost:`;
  if (isTouch && navigator.share) { try { await navigator.share({ text, url }); } catch { /* closed */ } return; }
  try { await navigator.clipboard.writeText(`${text} ${url}`); $('share').textContent = 'Copied. Paste it to a friend'; }
  catch { prompt('Copy this link', url); }
};

$('submit').onclick = () => {
  const body = `Do not change the text below. It is the run itself, and it is replayed to measure the time.\n\n\`\`\`\n${last.text}\n\`\`\`\n`;
  const url = `${REPO}/issues/new?title=${encodeURIComponent(`[run] ${formatTime(last.tics)}`)}&body=${encodeURIComponent(body)}`;
  if (url.length > 7500) { flash('This run is too long for the leaderboard. Get under a minute first.'); return; }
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
}
$('trail').onclick = toggleTrail;
$('music').onclick = () => { if (!audio) return; audio.unlock(); audio.toggleMusic(); paintTools(); };
$('sound').onclick = () => { if (!audio) return; audio.unlock(); audio.setLevel(audio.level ? 0 : 0.8); paintTools(); };
$('full').onclick = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.());
if (!document.documentElement.requestFullscreen) $('full').hidden = true;

// ------------------------------------------------------------------ leaderboard

async function loadBoard() {
  let rows = [];
  for (const url of [BOARD, 'leaderboard.json']) {
    try { const res = await fetch(url, { cache: 'no-cache' }); if (res.ok) { rows = await res.json(); break; } } catch { /* offline: try the next one */ }
  }
  const all = [...rows.filter((r) => typeof r?.user === 'string' && Number.isInteger(r.tics)), { user: 'AI', tics: ai.tics, ai: true }]
    .sort((a, b) => a.tics - b.tics).slice(0, 50);
  let rank = 0;
  $('rows').replaceChildren(...all.map((row) => {
    const li = document.createElement('li');
    const cell = (cls, text) => { const s = document.createElement('span'); s.className = cls; s.textContent = text; return s; };
    const go = document.createElement('button');
    go.textContent = 'Race';
    go.setAttribute('aria-label', `Race ${row.user}`);
    go.onclick = async () => {
      try { rival = row.ai ? null : makeRunner(row.user, await decodeRun(row.run)); startRun(); } catch (e) { goHome(); flash(e.message); }
    };
    li.append(cell('rank', row.ai ? '' : String(++rank)), cell(row.ai ? 'who ai' : 'who', row.ai ? 'The AI' : row.user), cell('t', formatTime(row.tics)), go);
    return li;
  }));
}

addEventListener('hashchange', () => location.reload());

boot().then(paintTools).catch((e) => {
  console.error(e);
  $('race').textContent = 'Could not load';
  $('pitch').textContent = 'The game did not load. Check your connection and reload. The browser must support WebAssembly.';
});
