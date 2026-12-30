// What may be written, checked before anything is erased: into bootdfu's app
// area, or (hexParts, flashFor) another DfuSe device's flash.

import MemoryMap from 'nrf-intel-hex';
import { APP_START } from './dfu.js';
import { isFlash } from './layout.js';

// the CodeFlash's end on every chip bootdfu runs on (448 KB)
export const APP_END = 0x70000;

// INFO's chip ID
export const CHIPS = { 0x82: 'ch582', 0x83: 'ch583', 0x92: 'ch592' };

const at = a => `0x${a.toString(16).padStart(5, '0')}`;

// an Intel HEX text as the app's bytes from APP_START, its gaps 0xFF
export function appImage(hexText) {
  const map = MemoryMap.fromHex(hexText);
  if (!map.size) throw new Error('an empty .hex file');
  const start = Math.min(...map.keys());
  const end = Math.max(...[...map].map(([a, d]) => a + d.length));
  if (start !== APP_START) throw new Error(`this firmware starts at ${at(start)}, not ${at(APP_START)}: not built for bootdfu`);
  if (end > APP_END) throw new Error(`this firmware ends at ${at(end - 1)}, past the app area (to ${at(APP_END - 1)})`);
  const image = new Uint8Array(end - start).fill(0xff);
  for (const [a, d] of map) image.set(d, a - start);
  return image;
}

// an Intel HEX text as [address, bytes] parts at its own addresses, each
// filled out with 0xFF to PART_ALIGN: a chip's widest flash word (an STM32H7
// writes 32 bytes at once)
const PART_ALIGN = 32;
export function hexParts(hexText) {
  const map = MemoryMap.fromHex(hexText);
  if (!map.size) throw new Error('an empty .hex file');
  return [...map.paginate(PART_ALIGN, 0xff).join()];
}

// the alternate setting of an open Dfu whose flash holds all these parts
export function flashFor(dfu, parts) {
  for (const [alt, layout] of dfu.layouts) {
    if (layout && parts.every(([a, d]) => isFlash(layout.segments, a, a + d.length))) return alt;
  }
  const ends = parts.map(([a, d]) => `${at(a)}-${at(a + d.length - 1)}`).join(', ');
  throw new Error(`the firmware (${ends}) isn't all in this device's flash`);
}

// why this board (Dfu's info()) can't take a firmware built for `chip` (any
// if not given); undefined if it can. A CH582's image is a CH583's too
export function refusal(info, chip) {
  const name = CHIPS[info.chipId];
  if (!name) return `an unknown chip, 0x${info.chipId.toString(16)}`;
  const family = c => (c === 'ch583' ? 'ch582' : c);
  if (chip && family(chip) !== family(name)) return `the board is a ${name}, not a ${chip}`;
  if (info.keyed) return 'this board\'s bootdfu has a key: it takes no plain firmware';
}
