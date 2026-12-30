import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { Dfu, DfuError, APP_START, PAGE_SIZE, ALT, STATUS, flashFor } from '../src/index.js';
import { FakeDfu, fakeBootdfu, fakeStm32 } from './fake.js';

const bytes = n => new Uint8Array(n).map((_, i) => i * 7 + 1);

test('write: its pages erased, no other; read back the same, padded to a word', async () => {
  const fake = fakeBootdfu();
  const dfu = await Dfu.open(fake);
  const app = bytes(PAGE_SIZE * 2 + 5);
  const seen = [];
  await dfu.write(APP_START, app, { onProgress: (done, total) => seen.push([done, total]) });
  assert.deepEqual(fake.erased, [0, 1, 2].map(n => APP_START + n * PAGE_SIZE));
  assert.deepEqual(await dfu.read(APP_START, app.length + 3), Uint8Array.from([...app, 0xff, 0xff, 0xff]));
  assert.deepEqual(seen.at(-1), [app.length + 3, app.length + 3]);
  await dfu.leave();
  assert.equal(fake.left, APP_START);
});

test('a block bootdfu can\'t verify is a DfuError with its status, and no leave', async () => {
  const fake = fakeBootdfu({ corrupt: 1 });
  const dfu = await Dfu.open(fake);
  await assert.rejects(dfu.write(APP_START, bytes(PAGE_SIZE * 2)), e => e instanceof DfuError && e.status === STATUS.errVerify);
  assert.equal(fake.left, undefined);
});

test('info: the chip, the key, the unique ID', async () => {
  const dfu = await Dfu.open(fakeBootdfu({ chipId: 0x83, keyed: true }));
  const i = await dfu.info();
  assert.deepEqual([i.version, i.chipId, i.keyed, i.hasApp, i.uniqueId], [0x0070, 0x83, true, true, '0102030405060708']);
});

test('RAM is written without an erase; an address past the layout is the device\'s to refuse', async () => {
  const fake = fakeBootdfu();
  const dfu = await Dfu.open(fake);
  for (let i = 0; i < 8; i++) fake.memory.set(0x20000000 + i, 0xff);
  await dfu.write(0x20000000, bytes(8), { alt: ALT.ram });
  assert.deepEqual(fake.erased, []);
  await assert.rejects(dfu.write(0x70000, bytes(4)), e => e instanceof DfuError && e.status === STATUS.errAddress);
});

test('an STM32\'s ROM: its 2048-byte blocks, its sectors of three sizes, those between the parts left alone', async () => {
  const fake = fakeStm32();
  const dfu = await Dfu.open(fake);
  assert.equal(dfu.transferSize, 2048);
  // across the last 16 KB sector into the 64 KB one; then one in the second 128 KB one
  const parts = [[0x0800f000, bytes(0x2000)], [0x08040000, bytes(100)]];
  const alt = flashFor(dfu, parts);
  await dfu.writeParts(parts, { alt });
  assert.deepEqual(fake.erased, [0x0800c000, 0x08010000, 0x08040000]);
  for (const [a, b] of parts) assert.deepEqual(await dfu.read(a, b.length, { alt }), b);
  await dfu.leave(0x08000000, { alt });
  assert.equal(fake.left, 0x08000000);
});

test('flashFor: option bytes are not flash, nor is an address past the end', async () => {
  const dfu = await Dfu.open(fakeStm32());
  assert.throws(() => flashFor(dfu, [[0x1fffc000, bytes(8)]]), /isn't all in this device's flash/);
  assert.throws(() => flashFor(dfu, [[0x080fff00, bytes(0x200)]]), /isn't all in/);
});

test('plain DFU, with no layout in its names, is refused before a request', async () => {
  const fake = new FakeDfu({ names: ['Firmware'], transferSize: 64 });
  await assert.rejects(Dfu.open(fake), /plain DFU/);
  assert.equal(fake.opened, false); // closed again
  assert.equal(fake.state, 2);
});
