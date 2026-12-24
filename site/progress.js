// Ranks, goals and looks. Kept in this browser only.
export const RANKS = [
  ['Recruit', 0], ['Private', 4000], ['Corporal', 20000], ['Sergeant', 60000], ['Lieutenant', 140000], ['Captain', 280000],
  ['Major', 500000], ['Colonel', 900000], ['General', 1600000], ['Marshal', 3000000], ['Doom Slayer', 6000000],
];

/** Colours of the whole picture. rank: from which rank on. */
export const LOOKS = [
  { name: 'Original', rank: 0, css: 'brightness(1)' },
  { name: 'Amber', rank: 1, css: 'grayscale(1) sepia(1) saturate(3.2) hue-rotate(-12deg)' },
  { name: 'Comic', rank: 2, css: 'saturate(2.1) contrast(1.35)' },
  { name: 'Night vision', rank: 3, css: 'grayscale(1) sepia(1) saturate(4) hue-rotate(65deg) brightness(1.15)' },
  { name: 'Newspaper', rank: 5, css: 'grayscale(1) contrast(1.5) brightness(1.25)' },
  { name: 'Ice', rank: 7, css: 'grayscale(1) sepia(1) saturate(3.5) hue-rotate(165deg) brightness(1.1)' },
  { name: 'Negative', rank: 9, css: 'invert(1) hue-rotate(180deg)' },
];

// g is the finished game: { mode, score, stage, orbs, kills, mult, golds, daily, rung, tics, runs }
export const GOALS = [
  { id: 'orbs8', text: 'Clear the first stage of Orb Rush', points: 1000, done: (g) => g.stage >= 2 },
  { id: 'kill5', text: 'Kill 5 monsters in one rush', points: 1000, done: (g) => g.kills >= 5 },
  { id: 'mult4', text: 'Reach a x4 combo', points: 1500, done: (g) => g.mult >= 4 },
  { id: 'daily', text: 'Play the daily run', points: 1500, done: (g) => g.daily },
  { id: 'stage3', text: 'Reach stage 3', points: 2000, done: (g) => g.stage >= 3 },
  { id: 'ghost1', text: 'Beat the first ghost in the speedrun', points: 2000, done: (g) => g.rung >= 1 },
  { id: 'gold3', text: 'Take 3 gold orbs in one rush', points: 2500, done: (g) => g.golds >= 3 },
  { id: 'score20', text: 'Score 20,000', points: 3000, done: (g) => g.score >= 20000 },
  { id: 'kill25', text: 'Kill 25 monsters in one rush', points: 3000, done: (g) => g.kills >= 25 },
  { id: 'ghost2', text: 'Beat the second ghost in the speedrun', points: 4000, done: (g) => g.rung >= 2 },
  { id: 'mult7', text: 'Reach a x7 combo', points: 4000, done: (g) => g.mult >= 7 },
  { id: 'stage5', text: 'Reach stage 5', points: 5000, done: (g) => g.stage >= 5 },
  { id: 'score50', text: 'Score 50,000', points: 6000, done: (g) => g.score >= 50000 },
  { id: 'mult10', text: 'Reach the highest combo, x10', points: 8000, done: (g) => g.mult >= 10 },
  { id: 'ghost3', text: 'Beat the third ghost in the speedrun', points: 8000, done: (g) => g.rung >= 3 },
  { id: 'daily30', text: 'Score 30,000 in a daily run', points: 8000, done: (g) => g.daily && g.score >= 30000 },
  { id: 'orbs60', text: 'Take 60 orbs in one rush', points: 10000, done: (g) => g.orbs >= 60 },
  { id: 'score100', text: 'Score 100,000', points: 12000, done: (g) => g.score >= 100000 },
  { id: 'stage8', text: 'Reach stage 8', points: 15000, done: (g) => g.stage >= 8 },
  { id: 'kill100', text: 'Kill 100 monsters in one rush', points: 20000, done: (g) => g.kills >= 100 },
  { id: 'score250', text: 'Score 250,000', points: 30000, done: (g) => g.score >= 250000 },
  { id: 'ghost9', text: 'Beat the AI', points: 100000, done: (g) => g.rung >= 9 },
];

export const rankOf = (points) => { let r = 0; while (r + 1 < RANKS.length && points >= RANKS[r + 1][1]) r++; return r; };

export class Progress {
  constructor(store) {
    this.store = store;
    let old = {};
    try { old = JSON.parse(store.get('progress')) || {}; } catch { /* start again */ }
    this.points = +old.points || 0; this.done = Array.isArray(old.done) ? old.done : [];
    this.games = +old.games || 0; this.best = +old.best || 0; this.stage = +old.stage || 0;
    this.days = old.days && typeof old.days === 'object' ? old.days : {};
    this.look = +old.look || 0;
    if (!LOOKS[this.look] || LOOKS[this.look].rank > this.rank) this.look = 0;
  }
  get rank() { return rankOf(this.points); }
  /** How far to the next rank, 0 to 1. */
  get part() { const r = this.rank, to = RANKS[r + 1]; return to ? (this.points - RANKS[r][1]) / (to[1] - RANKS[r][1]) : 1; }
  get goals() { return GOALS.filter((g) => !this.done.includes(g.id)).slice(0, 3); }
  get looks() { return LOOKS.filter((l) => l.rank <= this.rank); }
  nextLook() { const i = this.looks.indexOf(LOOKS[this.look]); this.look = LOOKS.indexOf(this.looks[(i + 1) % this.looks.length]); this.save(); }

  /** Counts a finished game. Only the three goals on show can be reached. */
  add(game) {
    const before = { rank: this.rank, best: this.best, part: this.part, points: this.points, day: this.days[game.daily] || 0 };
    const reached = this.goals.filter((g) => g.done(game));
    this.games++;
    this.points += (game.score || 0) + reached.reduce((s, g) => s + g.points, 0);
    this.done.push(...reached.map((g) => g.id));
    if (game.mode === 'rush') {
      this.best = Math.max(this.best, game.score); this.stage = Math.max(this.stage, game.stage);
      if (game.daily) this.days[game.daily] = Math.max(before.day, game.score);
    }
    this.save();
    return { before, reached, promoted: this.rank > before.rank, unlocked: LOOKS.filter((l) => l.rank > before.rank && l.rank <= this.rank) };
  }
  save() {
    const { points, done, games, best, stage, days, look } = this;
    this.store.set('progress', JSON.stringify({ points, done, games, best, stage, days, look }));
  }
}
