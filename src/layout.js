// DfuSe's memory layout, in an alternate setting's name (ST's UM0424):
//   @Flash /0x00002000/110*04Kg
//   @Internal Flash  /0x08000000/04*016Kg,01*064Kg,07*128Kg
// a name, then address and sectors, once or more: count*size, its unit
// (space or B: bytes, K, M) and what may be done with them: a letter whose
// low bits are readable, erasable, writable.

const UNITS = { ' ': 1, B: 1, K: 1024, M: 1024 * 1024 };
const READABLE = 1, ERASABLE = 2, WRITABLE = 4;

// { name, segments: [{ start, end, sectorSize, readable, erasable,
// writable }] }, or undefined for a name with no layout
export function parseLayout(text) {
  if (!text?.startsWith('@')) return;
  const [name, ...rest] = text.slice(1).split('/');
  if (!rest.length || rest.length % 2) return;
  const segments = [];
  for (let i = 0; i < rest.length; i += 2) {
    let start = Number(rest[i].trim());
    if (!Number.isInteger(start)) return;
    for (const run of rest[i + 1].split(',')) {
      const m = /^\s*(\d+)\*(\d+)([ BKM])([a-g])\s*$/.exec(run);
      if (!m) return;
      const sectorSize = Number(m[2]) * UNITS[m[3]];
      const can = m[4].charCodeAt(0) & 7;
      const end = start + Number(m[1]) * sectorSize;
      if (end === start) return;
      segments.push({ start, end, sectorSize, readable: !!(can & READABLE), erasable: !!(can & ERASABLE), writable: !!(can & WRITABLE) });
      start = end;
    }
  }
  return { name: name.trim(), segments };
}

// { start, end } of the sector holding address, or undefined
export function sectorOf(segments, address) {
  const s = segments.find(x => address >= x.start && address < x.end);
  if (!s) return;
  const start = address - (address - s.start) % s.sectorSize;
  return { start, end: start + s.sectorSize };
}

// whether [start, end) lies in flash: erasable and writable all along. Not
// an STM32's option bytes, writable but not erasable
export function isFlash(segments, start, end) {
  for (let a = start; a < end;) {
    const s = segments.find(x => a >= x.start && a < x.end && x.erasable && x.writable);
    if (!s) return false;
    a = s.end;
  }
  return true;
}
