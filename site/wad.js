// Reads pictures and sounds straight out of the WAD, so the page can use the game's own lettering.

export class Wad {
  constructor(bytes) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const count = this.view.getInt32(4, true), dir = this.view.getInt32(8, true);
    this.lumps = [];
    this.byName = new Map();
    for (let i = 0; i < count; i++) {
      const at = dir + i * 16;
      let name = '';
      for (let k = 8; k < 16 && bytes[at + k]; k++) name += String.fromCharCode(bytes[at + k]);
      const lump = { pos: this.view.getInt32(at, true), size: this.view.getInt32(at + 4, true) };
      this.lumps.push(lump);
      this.byName.set(name, lump);
    }
    this.palette = this.byName.get('PLAYPAL').pos;
    this.patches = new Map();
  }

  /** A Doom picture as a canvas, or null if the WAD does not have it. */
  patch(name) {
    if (this.patches.has(name)) return this.patches.get(name);
    const lump = this.byName.get(name);
    let canvas = null;
    if (lump) {
      const { view, bytes } = this, base = lump.pos;
      const w = view.getInt16(base, true), h = view.getInt16(base + 2, true);
      canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = h;
      const ctx = canvas.getContext('2d'), img = ctx.createImageData(w, h);
      for (let x = 0; x < w; x++) {
        let at = base + view.getInt32(base + 8 + x * 4, true);
        while (bytes[at] !== 255) {
          const top = bytes[at], len = bytes[at + 1];
          for (let i = 0; i < len; i++) {
            const c = this.palette + bytes[at + 3 + i] * 3, o = ((top + i) * w + x) * 4;
            img.data[o] = bytes[c]; img.data[o + 1] = bytes[c + 1]; img.data[o + 2] = bytes[c + 2]; img.data[o + 3] = 255;
          }
          at += len + 4;
        }
      }
      ctx.putImageData(img, 0, 0);
    }
    this.patches.set(name, canvas);
    return canvas;
  }

  /** Sound effect lump number -> { rate, samples } */
  sound(num) {
    const { pos, size } = this.lumps[num], { view, bytes } = this;
    if (view.getUint16(pos, true) !== 3) return null;
    const rate = view.getUint16(pos + 2, true);
    const n = Math.min(view.getUint32(pos + 4, true), size - 8) - 32; // 16 pad bytes on both ends
    if (n <= 0) return null;
    const samples = new Float32Array(n);
    for (let i = 0; i < n; i++) samples[i] = (bytes[pos + 24 + i] - 128) / 128;
    return { rate, samples };
  }

  /** Big red status bar digits. Returns a canvas for text made of 0-9, "." and ":". */
  digits(text) {
    const parts = [...text].map((ch) => (/\d/.test(ch) ? this.patch(`STTNUM${ch}`) : ch));
    const cell = 14, dot = 6, h = 16;
    const canvas = document.createElement('canvas');
    canvas.width = parts.reduce((w, p) => w + (typeof p === 'string' ? dot : cell), 0);
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    let x = 0;
    for (const p of parts) {
      if (typeof p === 'string') {
        for (const y of p === ':' ? [5, 11] : [12]) {
          ctx.fillStyle = '#430000'; ctx.fillRect(x + 1, y, 4, 4);
          ctx.fillStyle = '#b30f0f'; ctx.fillRect(x + 1, y, 3, 3);
        }
        x += dot;
      } else { ctx.drawImage(p, x + cell - p.width, 0); x += cell; }
    }
    return canvas;
  }

  /** The small red message font. Upper case letters, digits and common punctuation. */
  text(line) {
    const parts = [...line.toUpperCase()].map((ch) => this.patch(`STCFN${String(ch.charCodeAt(0)).padStart(3, '0')}`));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, parts.reduce((w, p) => w + (p ? p.width : 4), 0));
    canvas.height = 9;
    const ctx = canvas.getContext('2d');
    let x = 0;
    for (const p of parts) { if (p) ctx.drawImage(p, x, 0); x += p ? p.width : 4; }
    return canvas;
  }
}
