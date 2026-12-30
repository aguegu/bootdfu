#!/usr/bin/env node
// bootdfu: a board's firmware through its USB DFU bootloader. Verb-noun
// commands, as wch.js's. With --device, another DfuSe device's flash (an
// STM32's ROM), by what the device says of itself.

import { readFile, writeFile } from 'node:fs/promises';
import { Command, Option } from 'commander';
import { Dfu, APP_START } from './dfu.js';
import { appImage, hexParts, flashFor, refusal, APP_END, CHIPS } from './app.js';
import { listBoards, findBoard, intoBootdfu, describe } from './node.js';

const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const program = new Command('bootdfu')
  .version(pkg.version)
  .description(pkg.description)
  .option('-s, --serial <ID>', 'the board, by its chip ID (its USB serial); not needed with one board')
  .option('-d, --device <VID:PID>', 'another DfuSe device, in its DFU mode, e.g. 0483:df11 (an STM32\'s ROM)')
  .option('-w, --wait <S>', 'wait up to S seconds for the board to show up', '0');

// --device as { vendorId, productId }; ffff:b007 too, bootdfu taken as any
function target() {
  const { device } = program.opts();
  if (device === undefined) return;
  const m = /^([0-9a-f]{4}):([0-9a-f]{4})$/i.exec(device);
  if (!m) throw new Error(`--device ${device}: not VID:PID, four hex digits each`);
  return { vendorId: parseInt(m[1], 16), productId: parseInt(m[2], 16) };
}

const theBoard = () => {
  const { serial, wait } = program.opts();
  if (!(Number(wait) >= 0)) throw new Error(`--wait ${wait}: not a number of seconds`);
  return findBoard({ serial, waitMs: Number(wait) * 1000, target: target() });
};

// fn(dfu, info, { back, serial }) on the board in bootdfu, closed after;
// back() returns it to its app if that is where it was
async function withDfu(fn) {
  const board = await theBoard();
  const { device } = await intoBootdfu(board);
  const dfu = await Dfu.open(device);
  const back = async () => { if (!board.inBootdfu) await dfu.leave(); };
  try {
    const info = await dfu.info();
    await fn(dfu, info, { back, serial: board.serial });
  } finally {
    await dfu.close();
  }
}

// 0x0070, as bcdDevice, is 0.7.0
const bcdVersion = v => `${(v >> 8).toString(16)}.${(v >> 4) & 0xf}.${v & 0xf}`;

// fn(dfu, board) on --device's device, closed after
async function withDevice(fn) {
  const board = await theBoard();
  const dfu = await Dfu.open(board.device);
  try {
    await fn(dfu, board);
  } finally {
    await dfu.close();
  }
}

const hex8 = a => `0x${a.toString(16).padStart(8, '0')}`;
const seconds = t0 => ((Date.now() - t0) / 1000).toFixed(1);

async function readDeviceInfo(dfu) {
  console.log(`transfer size ${dfu.transferSize}`);
  for (const [alt, layout] of dfu.layouts) {
    console.log(`alternate ${alt}: ${layout?.name ?? 'no layout'}`);
    for (const s of layout?.segments ?? []) {
      const can = ['readable', 'erasable', 'writable'].filter(k => s[k]).join(', ');
      console.log(`  ${hex8(s.start)}-${hex8(s.end - 1)} ${(s.end - s.start) / s.sectorSize} x ${s.sectorSize} bytes: ${can}`);
    }
  }
}

async function writeDevice(dfu, board, parts, stay) {
  const alt = flashFor(dfu, parts);
  const t0 = Date.now();
  await dfu.writeParts(parts, { alt, onProgress: progress });
  if (!stay) await dfu.leave(parts[0][0], { alt });
  console.log(`${describe(board)}: ${parts.reduce((n, [, d]) => n + d.length, 0)} bytes written in ${seconds(t0)} s${stay ? '' : ', running'}`);
}

const progress = (done, total) => {
  if (process.stderr.isTTY) process.stderr.write(`\r${Math.floor(100 * done / total)} %${done === total ? '\n' : ''}`);
};

program.command('list-boards')
  .description('the boards on USB: chip ID, USB ID, what each runs')
  .action(async () => {
    const boards = await listBoards({ target: target() });
    for (const b of boards) console.log(describe(b));
    if (!boards.length) console.log('none');
  });

program.command('read-info')
  .description('bootdfu\'s version, the chip, whether it has a key and an app; with --device, its memory')
  .action(() => target() ? withDevice(readDeviceInfo) : withDfu(async (dfu, info, { back }) => {
    console.log(JSON.stringify({
      bootdfu: bcdVersion(info.version),
      chip: CHIPS[info.chipId] ?? `0x${info.chipId.toString(16)}`,
      uniqueId: info.uniqueId,
      keyed: info.keyed,
      hasApp: info.hasApp,
    }, null, 2));
    if (info.hasApp) await back();
  }));

program.command('write-app')
  .description('write an app and run it; a running app is sent into bootdfu first')
  .argument('<HEX>', 'an Intel HEX file, linked at 0x2000 (with --device: anywhere in its flash)')
  .addOption(new Option('--chip <CHIP>', 'refuse a board with another chip').choices(Object.values(CHIPS)))
  .option('--stay', 'stay in bootdfu after')
  .action(async (file, { chip, stay }) => {
    const text = await readFile(file, 'latin1');
    if (target()) {
      if (chip) throw new Error('--chip is bootdfu\'s: not with --device');
      const parts = hexParts(text);
      await withDevice((dfu, board) => writeDevice(dfu, board, parts, stay));
      return;
    }
    const image = appImage(text); // checked before the board leaves its app
    await withDfu(async (dfu, info, { back, serial }) => {
      const why = refusal(info, chip);
      if (why) {
        if (info.hasApp) await back();
        throw new Error(`${why}; nothing written`);
      }
      const t0 = Date.now();
      await dfu.write(APP_START, image, { onProgress: progress });
      if (!stay) await dfu.leave();
      console.log(`${serial}: ${image.length} bytes written and verified in ${seconds(t0)} s${stay ? '' : ', running'}`);
    });
  });

function readLength(length, max) {
  const n = length === undefined ? max : Number(length);
  if (!Number.isInteger(n) || n < 1 || n > max) throw new Error(`--length ${length}: 1 to ${max}`);
  return n;
}

// the first alternate with flash: it, from its first flash sector to the
// end of the run
function firstFlash(dfu) {
  for (const [alt, layout] of dfu.layouts) {
    const flash = (layout?.segments ?? []).filter(s => s.erasable && s.writable && s.readable);
    if (!flash.length) continue;
    let { start, end } = flash[0];
    for (const s of flash) if (s.start === end) end = s.end;
    return { alt, start, end };
  }
  throw new Error('no readable flash in this device\'s layout');
}

program.command('read-app')
  .description('read the app area into a binary file (with --device: its flash)')
  .argument('<FILE>', 'the binary file written')
  .option('--length <BYTES>', 'bytes from 0x2000, or the flash\'s start (default: to its end)')
  .action(async (file, { length }) => {
    if (target()) {
      await withDevice(async (dfu) => {
        const { alt, start, end } = firstFlash(dfu);
        await writeFile(file, await dfu.read(start, readLength(length, end - start), { alt }));
      });
      return;
    }
    const n = readLength(length, APP_END - APP_START);
    await withDfu(async (dfu, info, { back }) => {
      await writeFile(file, await dfu.read(APP_START, n));
      if (info.hasApp) await back();
    });
  });

program.command('enter-bootdfu')
  .description('send the running app into bootdfu, and stay there')
  .action(async () => {
    if (target()) throw new Error('enter-bootdfu is for our apps: put another device in its DFU mode its own way');
    const b = await intoBootdfu(await theBoard());
    console.log(`${b.serial}: in bootdfu`);
  });

program.command('run-app')
  .description('leave bootdfu, to the app')
  .action(async () => {
    if (target()) {
      await withDevice((dfu) => {
        const { alt, start } = firstFlash(dfu);
        return dfu.leave(start, { alt });
      });
      return;
    }
    const board = await theBoard();
    if (!board.inBootdfu) {
      console.log(`${board.serial}: already running ${board.name}`);
      return;
    }
    const dfu = await Dfu.open(board.device);
    try {
      await dfu.leave();
    } finally {
      await dfu.close();
    }
  });

try {
  await program.parseAsync();
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
