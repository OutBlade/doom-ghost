import fs from 'node:fs';
import createDoom from '../site/doom.js';
const site = new URL('../site/', import.meta.url);
export const read = (name) => fs.readFileSync(new URL(name, site));
export async function loadDoom() {
  const doom = await createDoom({ wasmBinary: read('doom.wasm'), print() {}, printErr() {} });
  doom.FS.writeFile('doom1.wad', read('doom1.wad'));
  doom._race_init();
  return doom;
}
