import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import MemoryMap from 'nrf-intel-hex';
import { appImage, hexParts, refusal, parseLayout, APP_START, APP_END } from '../src/index.js';

const hex = (...parts) => new MemoryMap(parts.map(([a, d]) => [a, Uint8Array.from(d)])).asHexString();

test('appImage: from 0x2000, its gaps 0xFF', () => {
  assert.deepEqual(appImage(hex([APP_START, [1, 2]], [APP_START + 4, [3]])), Uint8Array.from([1, 2, 0xff, 0xff, 3]));
});

test('appImage refuses a firmware not linked for bootdfu, one too long, an empty file', () => {
  assert.throws(() => appImage(hex([0, [1]])), /starts at 0x00000/);
  assert.throws(() => appImage(hex([0x1000, [1]])), /starts at 0x01000/);
  assert.throws(() => appImage(hex([APP_START, [1]], [APP_END, [1]])), /past the app area/);
  assert.throws(() => appImage(':00000001FF\n'), /empty/);
});

test('refusal: another chip, a key, a chip not known; a CH582\'s firmware on a CH583 taken', () => {
  assert.equal(refusal({ chipId: 0x92 }), undefined);
  assert.equal(refusal({ chipId: 0x83 }, 'ch582'), undefined);
  assert.match(refusal({ chipId: 0x92 }, 'ch582'), /is a ch592/);
  assert.match(refusal({ chipId: 0x92, keyed: true }), /key/);
  assert.match(refusal({ chipId: 0x71 }), /unknown chip/);
});

test('hexParts: at their own addresses, filled out to 32 bytes, a gap kept', () => {
  const parts = hexParts(hex([0x08000004, [1]], [0x08004000, [2]]));
  assert.deepEqual(parts.map(([a, d]) => [a, d.length]), [[0x08000000, 32], [0x08004000, 32]]);
  assert.deepEqual([...parts[0][1].subarray(3, 6)], [0xff, 1, 0xff]);
});

test('parseLayout: runs, two address blocks, a name without a layout', () => {
  const l = parseLayout('@Internal Flash  /0x08000000/04*016Kg,01*064Kg');
  assert.equal(l.name, 'Internal Flash');
  assert.deepEqual(l.segments.map(s => [s.start, s.end, s.sectorSize]), [[0x08000000, 0x08010000, 0x4000], [0x08010000, 0x08020000, 0x10000]]);
  const two = parseLayout('@Option Bytes  /0x5200201C/01*128 e/0x1FF00000/02*001Ka');
  assert.deepEqual(two.segments.map(s => [s.start, s.end, s.erasable, s.writable]), [[0x5200201c, 0x5200209c, false, true], [0x1ff00000, 0x1ff00800, false, false]]);
  for (const t of [null, '', 'Firmware', '@Flash', '@Flash /0x0/x']) assert.equal(parseLayout(t), undefined);
});
