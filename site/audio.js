// Sound effects from the WAD and the level music, played by an emulated OPL3 chip in doom.wasm.

const RATE = 44100, CHUNK = 2048, AHEAD = 0.35;

export class Audio {
  constructor(doom, wad) {
    this.doom = doom; this.wad = wad;
    this.cache = new Map(); this.channels = new Map();
    this.level = this.load('level', 0.8);
    this.music = this.load('music', 1);
    doom.onSfx = (lump, channel, vol, sep) => this.play(lump, channel, vol, sep);
    doom.onSfxStop = (channel) => this.stop(channel);
  }
  load(key, fallback) {
    try { const v = localStorage.getItem(`doom-ghost:${key}`); return v === null ? fallback : +v; } catch { return fallback; }
  }
  save() {
    try { localStorage.setItem('doom-ghost:level', this.level); localStorage.setItem('doom-ghost:music', this.music); } catch { /* private window */ }
  }

  /** Browsers only allow sound after a click or a key press. */
  unlock() {
    if (this.ctx) { this.ctx.resume(); return; }
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    this.ctx = new Ctx();
    this.master = this.ctx.createGain(); this.master.gain.value = this.level; this.master.connect(this.ctx.destination);
    this.tune = this.ctx.createGain(); this.tune.gain.value = this.music * 1.3; this.tune.connect(this.master);
    this.buffer = this.doom._malloc(CHUNK * 4);
    this.next = 0;
    const map = this.map || 1; this.map = 0;
    this.song(map);
  }

  /** Switches to the music of a level. */
  song(map) {
    if (this.map === map) return;
    this.map = map;
    if (!this.ctx) return;
    this.name ||= this.doom._malloc(16);
    `D_E1M${map}\0`.split('').forEach((c, i) => { this.doom.HEAPU8[this.name + i] = c.charCodeAt(0); });
    this.playing = this.doom._race_music_start(this.name);
  }

  /** A game sound outside the level. rate: 1 = as recorded, 2 = an octave higher. */
  effect(name, rate = 1, volume = 0.6) {
    if (!this.ctx || this.ctx.state !== 'running' || !this.level) return;
    const buf = this.decoded(this.wad.lumps.indexOf(this.wad.byName.get(name)));
    if (!buf) return;
    const src = this.ctx.createBufferSource(), gain = this.ctx.createGain();
    src.buffer = buf; src.playbackRate.value = rate; gain.gain.value = volume;
    src.connect(gain).connect(this.master); src.start();
  }

  decoded(lump) {
    let buf = this.cache.get(lump);
    if (buf === undefined) {
      const s = lump >= 0 ? this.wad.sound(lump) : null;
      buf = null;
      if (s) { buf = this.ctx.createBuffer(1, s.samples.length, s.rate); buf.copyToChannel(s.samples, 0); }
      this.cache.set(lump, buf);
    }
    return buf;
  }

  setLevel(v) { this.level = v; if (this.master) this.master.gain.value = v; this.save(); }
  toggleMusic() { this.music = this.music ? 0 : 1; if (this.tune) this.tune.gain.value = this.music * 1.3; this.save(); }

  /** Called every frame: keeps a short stretch of music ready. */
  pump() {
    if (!this.playing || !this.music || !this.level || this.ctx.state !== 'running') return;
    if (this.next < this.ctx.currentTime) this.next = this.ctx.currentTime + 0.05;
    for (let i = 0; i < 2 && this.next < this.ctx.currentTime + AHEAD; i++) {
      this.doom._race_music_render(this.buffer, CHUNK);
      const pcm = this.doom.HEAP16.subarray(this.buffer >> 1, (this.buffer >> 1) + CHUNK * 2);
      const buf = this.ctx.createBuffer(2, CHUNK, RATE), l = buf.getChannelData(0), r = buf.getChannelData(1);
      for (let k = 0; k < CHUNK; k++) { l[k] = pcm[k * 2] / 32768; r[k] = pcm[k * 2 + 1] / 32768; }
      const src = this.ctx.createBufferSource();
      src.buffer = buf; src.connect(this.tune); src.start(this.next);
      this.next += CHUNK / RATE;
    }
  }

  play(lump, channel, vol, sep) {
    if (!this.ctx || this.ctx.state !== 'running' || !this.level) return;
    this.stop(channel);
    const buf = this.decoded(lump);
    if (!buf) return;
    const src = this.ctx.createBufferSource(), gain = this.ctx.createGain(), pan = this.ctx.createStereoPanner();
    src.buffer = buf; gain.gain.value = (vol / 64) * 0.45; pan.pan.value = Math.max(-1, Math.min(1, (sep - 128) / 128));
    src.connect(gain).connect(pan).connect(this.master); src.start();
    this.channels.set(channel, src);
  }
  stop(channel) {
    const src = this.channels.get(channel);
    if (src) { try { src.stop(); } catch { /* already over */ } this.channels.delete(channel); }
  }
}
