// Orb Rush: the rules. No drawing and no sound in here, because the leaderboard check runs the same
// code. A run is a seed, the picked perks and the inputs. Everything else follows from those.
import { TICRATE, DEAD, EXIT, checkInputs, pack, unpack } from './run.js';

export const ORBS = 8;                     // per stage, the last one is gold
export const MAX_RUSH_TICS = TICRATE * 60 * 40;
export const CLOCK_START = 25 * TICRATE, CLOCK_MAX = 60 * TICRATE, MAX_MULT = 10;
const VERSION = 1;
const SPEED = 580 / TICRATE;               // map units per tic at full speed
const LEVELS = [2, 3, 4, 5, 6, 7, 9];      // E1M1 always comes first, E1M8 has no room for orbs

/** sprite: picture from the game. max: how often it can be taken. */
export const PERKS = {
  shotgun:  { name: 'Shotgun', text: 'With 20 shells', sprite: 'SHOTA0', max: 9, use: (d) => d._rush_give(2, 20) },
  chaingun: { name: 'Chaingun', text: 'With 100 bullets', sprite: 'MGUNA0', max: 9, use: (d) => d._rush_give(3, 100) },
  rockets:  { name: 'Rocket launcher', text: 'With 10 rockets', sprite: 'LAUNA0', max: 9, from: 3, use: (d) => d._rush_give(4, 10) },
  chainsaw: { name: 'Chainsaw', text: 'Never runs dry', sprite: 'CSAWA0', max: 1, use: (d) => d._rush_give(5, 0) },
  medikit:  { name: 'Medikit', text: '+60 health', sprite: 'MEDIA0', max: 99, use: (d) => d._rush_give(0, 60) },
  armor:    { name: 'Armor', text: '+100 armor', sprite: 'ARM2A0', max: 99, use: (d) => d._rush_give(1, 100) },
  backpack: { name: 'Backpack', text: 'Twice the ammo, half full', sprite: 'BPAKA0', max: 1, from: 2, use: (d) => d._rush_give(6, 0) },
  magnet:   { name: 'Magnet', text: 'Orbs reach you from further away', sprite: 'PINSA0', max: 3 },
  overtime: { name: 'Overtime', text: '+0.4 s for every orb', sprite: 'SOULA0', max: 3 },
  blood:    { name: 'Bloodlust', text: '+1 s for every kill', sprite: 'PSTRA0', max: 3 },
  chain:    { name: 'Long chain', text: 'Combos last 1 s longer', sprite: 'BON2A0', max: 3 },
  gold:     { name: 'Gold rush', text: 'One more gold orb per stage', sprite: 'YKEYA0', max: 3 },
  heart:    { name: 'Second chance', text: 'Death or an empty clock is not the end, once', sprite: 'MEGAA0', max: 2, from: 3 },
};
const NAMES = Object.keys(PERKS);

const seconds = (s) => Math.round(s * TICRATE);

export class Rush {
  constructor(doom, seed) {
    this.doom = doom; this.seed = seed >>> 0; this.state = seed >>> 0;
    this.phase = 'play';                   // play, pick, over
    this.stage = 0; this.clock = CLOCK_START; this.tics = 0;
    this.score = 0; this.combo = 0; this.chain = 0; this.window = 1; this.bestMult = 1;
    this.orbs = 0; this.kills = 0; this.golds = 0;
    this.perks = Object.fromEntries(NAMES.map((n) => [n, 0]));
    this.picks = []; this.offer = [];
    this.events = [];                      // for the page: sounds, floating text
    this.order = [];
    this.nextStage();
  }
  random(n) {
    // mulberry32, whole numbers only
    let t = (this.state = (this.state + 0x6d2b79f5) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) % n;
  }
  // Half damage at first, then normal, then Ultra-Violence.
  get skill() { return this.stage < 4 ? 0 : this.stage < 7 ? 2 : 3; }
  get mult() { return Math.min(MAX_MULT, 1 + (this.combo >> 1)); }

  nextStage() {
    const d = this.doom;
    if (this.stage) d._rush_keep();
    this.stage++;
    if (this.stage === 1) this.map = 1;
    else {
      if (!this.order.length) { this.order = [...LEVELS]; for (let i = this.order.length - 1; i > 0; i--) { const k = this.random(i + 1); [this.order[i], this.order[k]] = [this.order[k], this.order[i]]; } }
      this.map = this.order.pop();
    }
    d._race_start(1, this.map, this.skill);
    if (this.stage > 1) d._rush_restore();
    d._rush_level();
    this.left = ORBS; this.levelKills = 0;
    this.phase = 'play';
    this.place(0);
    this.events.push({ type: 'stage' });
  }

  place(here) {
    const d = this.doom, far = Math.min(1700, 900 + this.stage * 80);
    this.gold = this.left <= 1 + this.perks.gold;
    const first = this.stage === 1 && this.left === ORBS && !here; // a short way to see how it works
    this.dist = d._rush_place(this.random(0x7fffffff), first ? 200 : 400, first ? 420 : far, this.gold ? 1 : 0, here);
    this.age = 0; this.lost = 0;
    const way = this.dist / SPEED;
    // The clock gets tighter with every stage, but never below what a good runner needs.
    this.gain = Math.round(way * Math.max(1.15, 2.3 - this.stage * 0.13)) + seconds(0.5) + seconds(0.4) * this.perks.overtime;
    this.window = Math.round(way * 2) + seconds(2) + seconds(1) * this.perks.chain;
    this.patience = seconds(10) + Math.round(way * 3);
    if (!here) this.chain = this.window;
  }

  addTime(tics) { this.clock = Math.min(CLOCK_MAX, this.clock + tics); }

  step(cmd) {
    if (this.phase !== 'play') return;
    const d = this.doom, result = d._race_step(cmd[0], cmd[1], cmd[2], cmd[3]);
    this.tics++; this.clock--; this.age++;

    const kills = d._race_stat(3);
    if (kills > this.levelKills) {
      const n = kills - this.levelKills, points = 50 * n * this.mult, time = seconds(1) * n * (1 + this.perks.blood);
      this.levelKills = kills; this.kills += n; this.score += points; this.addTime(time);
      if (this.combo) this.chain = this.window;
      this.events.push({ type: 'kill', points, time });
    }
    if (this.combo && --this.chain <= 0) {
      this.combo >>= 1; this.chain = this.window;
      this.events.push({ type: 'drop' });
    }
    if (result === EXIT) {
      // The level's own exit is a shortcut: no perk for it.
      this.events.push({ type: 'skip' });
      this.nextStage();
      return;
    }
    if (result === DEAD || this.clock <= 0) {
      if (!this.perks.heart) { this.end(result === DEAD ? 'dead' : 'time'); return; }
      this.perks.heart--;
      this.clock = Math.max(this.clock, seconds(20));
      this.events.push({ type: 'heart' });
      if (result === DEAD) {
        // Start this level again with what is left to collect.
        const left = this.left;
        d._rush_keep();
        d._race_start(1, this.map, this.skill);
        d._rush_restore(); d._rush_give(0, 99); d._rush_level();
        this.levelKills = 0; this.left = left; this.place(0);
        return;
      }
    }
    if (d._rush_touch(44 + 28 * this.perks.magnet)) this.take();
    else if (this.age % TICRATE === 0) {
      // Fell somewhere without a way back, or the way got blocked: the orb moves closer.
      this.lost = d._rush_distance() < 0 ? this.lost + 1 : 0;
      if (this.lost >= 2 || this.dist === 0 || this.age >= this.patience) { this.place(1); this.events.push({ type: 'moved' }); }
    }
    if (this.tics >= MAX_RUSH_TICS && this.phase === 'play') this.end('time');
  }

  take() {
    this.combo++; this.orbs++;
    const m = this.mult, points = (this.gold ? 500 : 100) * m, time = this.gain + (this.gold ? seconds(3) : 0);
    this.bestMult = Math.max(this.bestMult, m);
    if (this.gold) this.golds++;
    this.score += points; this.addTime(time);
    const health = this.doom._race_stat(2);
    if (health < 100) this.doom._rush_give(0, Math.min(100 - health, this.gold ? 25 : 4));
    this.events.push({ type: 'orb', gold: this.gold, points, time, combo: this.combo });
    if (--this.left > 0) { this.place(0); return; }
    this.doom._rush_hide();
    const bonus = Math.floor(this.clock / TICRATE) * 10 * this.stage;
    this.score += bonus;
    this.offer = this.draw();
    this.phase = 'pick';
    this.events.push({ type: 'clear', bonus });
  }

  draw() {
    const pool = NAMES.filter((n) => this.perks[n] < PERKS[n].max && this.stage >= (PERKS[n].from || 1)), out = [];
    while (out.length < 3) out.push(pool.splice(this.random(pool.length), 1)[0]);
    return out;
  }

  choose(i) {
    if (this.phase !== 'pick' || !this.offer[i]) return;
    const name = this.offer[i];
    this.picks.push(i); this.perks[name]++;
    PERKS[name].use?.(this.doom);
    this.chain = this.window;
    this.nextStage();
  }

  end(why) { this.phase = 'over'; this.why = why; this.doom._rush_hide(); this.events.push({ type: 'over' }); }
}

/** Seed of the day: the same levels, orbs and perks for everybody. day = 20261224 */
export const today = (date = new Date()) => +date.toISOString().slice(0, 10).replace(/-/g, '');
export const dailySeed = (day) => Math.imul(day, 2654435761) >>> 0;

// ---- text form: version, seed, picks, inputs

export function encodeRush(seed, picks, cmds) {
  const n = cmds.length / 4, head = 6 + picks.length, raw = new Uint8Array(head + cmds.length);
  if (picks.length > 255) throw new Error('This run is too long.');
  raw.set([VERSION, seed & 255, (seed >>> 8) & 255, (seed >>> 16) & 255, seed >>> 24, picks.length, ...picks]);
  for (let c = 0; c < 4; c++) for (let i = 0; i < n; i++) raw[head + c * n + i] = cmds[i * 4 + c];
  return pack(raw);
}

export async function decodeRush(text) {
  const raw = await unpack(text, 300 + MAX_RUSH_TICS * 4), head = 6 + raw[5], n = (raw.length - head) / 4;
  if (raw[0] !== VERSION || !Number.isInteger(n) || n < 1) throw new Error('This run is damaged or incomplete.');
  const cmds = new Int8Array(n * 4);
  for (let c = 0; c < 4; c++) for (let i = 0; i < n; i++) cmds[i * 4 + c] = raw[head + c * n + i];
  checkInputs(cmds);
  return { seed: (raw[1] | (raw[2] << 8) | (raw[3] << 16) | (raw[4] << 24)) >>> 0, picks: [...raw.slice(6, head)], cmds };
}

/** Plays a finished run again and returns the game, so that score and stage come from the rules. */
export function replayRush(doom, { seed, picks, cmds }) {
  doom._race_mute(1);
  const game = new Rush(doom, seed);
  let p = 0;
  for (let i = 0; i < cmds.length && game.phase !== 'over'; i += 4) {
    if (game.phase === 'pick') {
      if (p >= picks.length) break;
      game.choose(picks[p++]);
      if (game.phase === 'pick') throw new Error('This run is damaged or incomplete.');
    }
    game.step([cmds[i], cmds[i + 1], cmds[i + 2], cmds[i + 3]]);
    game.events.length = 0;
  }
  return game;
}
