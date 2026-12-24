// A run is nothing but its inputs: four signed bytes per game tic, 35 tics per second.
// Time is never stored. Whoever opens a run replays it and gets the time from the game itself.
// Shared by the page and by the leaderboard check in tools/verify.mjs.

export const TICRATE = 35;
export const MAX_TICS = 35 * 180;
export const MAP = { episode: 1, map: 1, skill: 3 }; // E1M1, Ultra-Violence
const VERSION = 1;

export const EXIT = 1, DEAD = 2;

/** Seconds the way speedrunners count them: cut after two digits, never rounded up. */
export function formatTime(tics) {
  const hundredths = Math.floor((tics * 100) / TICRATE);
  const s = Math.floor(hundredths / 100);
  const rest = String(hundredths % 100).padStart(2, '0');
  return s < 60 ? `${s}.${rest}` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}.${rest}`;
}

const toUrl = (bytes) => {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const fromUrl = (text) => {
  if (!/^[A-Za-z0-9_-]{8,400000}$/.test(text)) throw new Error('This is not a run.');
  return Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
};

async function pump(bytes, transform, limit) {
  const reader = new Blob([bytes]).stream().pipeThrough(transform).getReader();
  const parts = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) { reader.cancel().catch(() => {}); throw new Error('This run is too long.'); }
    parts.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

export const pack = async (raw) => toUrl(await pump(raw, new CompressionStream('deflate-raw'), Infinity));
export async function unpack(text, limit) {
  try {
    return await pump(fromUrl(text.trim()), new DecompressionStream('deflate-raw'), limit);
  } catch (e) {
    throw new Error(/too long/.test(e.message) ? e.message : 'This run link is damaged or incomplete.');
  }
}

/** cmds: Int8Array [forward, side, turn, buttons, ...]. Stored column by column, which packs far better. */
export async function encodeRun(cmds) {
  const n = cmds.length / 4;
  const raw = new Uint8Array(4 + cmds.length);
  raw.set([VERSION, MAP.episode, MAP.map, MAP.skill]);
  for (let c = 0; c < 4; c++) for (let i = 0; i < n; i++) raw[4 + c * n + i] = cmds[i * 4 + c];
  return pack(raw);
}

export async function decodeRun(text) {
  const raw = await unpack(text, 4 + MAX_TICS * 4);
  const n = (raw.length - 4) / 4;
  if (raw[0] !== VERSION || raw[1] !== MAP.episode || raw[2] !== MAP.map || raw[3] !== MAP.skill
      || !Number.isInteger(n) || n < 1) throw new Error('This run link is damaged or incomplete.');
  const cmds = new Int8Array(n * 4);
  for (let c = 0; c < 4; c++) for (let i = 0; i < n; i++) cmds[i * 4 + c] = raw[4 + c * n + i];
  checkInputs(cmds);
  return cmds;
}

/** Everybody gets the same legs: at most 50 forward and 50 sideways, like the AI. */
export function checkInputs(cmds) {
  for (let i = 0; i < cmds.length; i += 4) {
    if (Math.abs(cmds[i]) > 50 || Math.abs(cmds[i + 1]) > 50 || (cmds[i + 3] & ~0x3f))
      throw new Error('This run uses inputs the game does not allow.');
  }
}

// ---- vanilla v1.9 demo files (.lmp)

export function fromLmp(bytes) {
  const cmds = [];
  for (let i = 13; i + 3 < bytes.length && bytes[i] !== 0x80; i += 4) cmds.push(bytes[i], bytes[i + 1], bytes[i + 2], bytes[i + 3]);
  return Int8Array.from(cmds, (b) => (b << 24) >> 24);
}

export function toLmp(cmds) {
  const pad = 35 * 4; // let the demo run into the intermission screen
  const out = new Uint8Array(13 + cmds.length + pad + 1);
  out.set([109, MAP.skill, MAP.episode, MAP.map, 0, 0, 0, 0, 0, 1, 0, 0, 0]);
  out.set(new Uint8Array(cmds.buffer, cmds.byteOffset, cmds.length), 13);
  out[out.length - 1] = 0x80;
  return out;
}

// ---- simulation

/**
 * Replays a run without drawing it.
 * slot: ghost slot (0 to 2) that should show this run, or -1.
 * @returns {{result:number, tics:number, path:Array<[number,number]>, kills:number}}
 */
export function simulate(doom, cmds, slot = -1) {
  doom._race_mute(1);
  if (slot >= 0) doom._race_ghost_clear(slot);
  doom._race_start(MAP.episode, MAP.map, MAP.skill);
  const path = [];
  const mark = () => {
    if (slot >= 0) doom._race_ghost_record(slot);
    path.push([doom._race_stat(0) / 16, doom._race_stat(1) / 16]);
  };
  mark();
  let result = 0;
  for (let i = 0; i < cmds.length && !result; i += 4) {
    result = doom._race_step(cmds[i], cmds[i + 1], cmds[i + 2], cmds[i + 3]);
    mark();
  }
  return { result, tics: doom._race_tics(), path, kills: doom._race_stat(3) };
}
