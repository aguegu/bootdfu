// USB DFU 1.1 with ST's DfuSe extension, bootdfu's protocol
// and an STM32's ROM's, over a WebUSB USBDevice: a browser's (navigator.usb)
// or node-usb's (its WebUSB class), the same code. No Node imports here: it
// is meant for a web page as it is.
//
//   const dfu = await Dfu.open(device);  // bootdfu (ffff:b007), opened
//   await dfu.write(0x2000, app);        // erased, written (each block verified on the chip)
//   const back = await dfu.read(0x2000, app.length);
//   const info = await dfu.info();       // INFO, alternate 1
//   await dfu.leave();                   // to the app; the device goes
//
//   await detach(appDevice);             // an app (DFU runtime) into bootdfu
//
// Every request is a control transfer to the DFU interface (class requests,
// 0x21 out, 0xA1 in). A request bootdfu refuses stalls and leaves it in
// dfuERROR: a DfuError then, its status and state read by GETSTATUS;
// clearStatus() goes on from there.
//
// The block size and the memory's sectors are the device's own, read as it
// is opened (its DFU functional descriptor, its alternates' names:
// layout.js). DFU without DfuSe has no addresses and is refused: it would
// take a DfuSe command for firmware.

import { parseLayout, sectorOf } from './layout.js';

export const BOOTDFU = { vendorId: 0xffff, productId: 0xb007 };

const GET_DESCRIPTOR = 6;
const DESC_CONFIG = 0x02;
const DESC_INTERFACE = 0x04;
const DESC_DFU_FUNCTIONAL = 0x21;
const CONFIG_HEADER = 9;

const DFU_CLASS = 0xfe;
const DFU_SUBCLASS = 0x01;
const PROTOCOL_RUNTIME = 0x01;
const PROTOCOL_DFU_MODE = 0x02;

export const REQUEST = { DETACH: 0, DNLOAD: 1, UPLOAD: 2, GETSTATUS: 3, CLRSTATUS: 4, GETSTATE: 5, ABORT: 6 };

export const STATE = {
  appIdle: 0,
  appDetach: 1,
  dfuIdle: 2,
  dnloadSync: 3,
  dnBusy: 4,
  dnloadIdle: 5,
  manifestSync: 6,
  manifest: 7,
  manifestWaitReset: 8,
  uploadIdle: 9,
  dfuError: 10,
};

export const STATUS = {
  ok: 0,
  errTarget: 1,
  errFile: 2,
  errWrite: 3,
  errErase: 4,
  errCheckErased: 5,
  errProg: 6,
  errVerify: 7,
  errAddress: 8,
  errNotDone: 9,
  errFirmware: 10,
  errVendor: 11,
  errUsbReset: 12,
  errPowerOnReset: 13,
  errUnknown: 14,
  errStalledPkt: 15,
};

const nameOf = (table, v) => Object.keys(table).find(k => table[k] === v) ?? String(v);

// DfuSe's commands, a DNLOAD at block 0
const CMD_SET_ADDRESS = 0x21;
const CMD_ERASE = 0x41;
// DfuSe's data blocks start at 2: block n at pointer + (n - 2) * transferSize
const FIRST_BLOCK = 2;

// bootdfu's: wTransferSize, the flash page, the
// alternates, the app's address. Dfu goes by the open device's own
export const TRANSFER_SIZE = 4096;
export const PAGE_SIZE = 4096;
export const ALT = { flash: 0, info: 1, ram: 2 };
export const APP_START = 0x2000;
const INFO_SIZE = 32;
const INFO_MAGICS = ['BDFU', 'BDUP']; // bootdfu's, its upgrader's
const FLASH_WORD = 4; // flash writes word-aligned
const POLL_TIMEOUT_MASK = 0xffffff; // bwPollTimeout: 3 bytes

export class DfuError extends Error {
  constructor(what, { status, state }) {
    super(`${what}: ${nameOf(STATUS, status)} (status ${status}), state ${nameOf(STATE, state)} (${state})`);
    this.status = status;
    this.state = state;
  }
}

// the interface of `device` with this class, subclass and protocol, or
// undefined (device.configuration: the active one)
function dfuInterface(device, protocol) {
  for (const i of device.configuration?.interfaces ?? []) {
    const a = i.alternates[0];
    if (a.interfaceClass === DFU_CLASS && a.interfaceSubclass === DFU_SUBCLASS && a.interfaceProtocol === protocol) return i.interfaceNumber;
  }
}

// wTransferSize from the DFU functional descriptor, after its interface's
// in the configuration descriptor (WebUSB shows neither: asked for)
async function readTransferSize(device, interfaceNumber) {
  const get = async (length) => {
    const r = await device.controlTransferIn({ requestType: 'standard', recipient: 'device', request: GET_DESCRIPTOR, value: DESC_CONFIG << 8, index: 0 }, length);
    if (r.status !== 'ok') throw new Error(`the configuration descriptor: ${r.status}`);
    return r.data;
  };
  const d = await get((await get(CONFIG_HEADER)).getUint16(2, true));
  let mine = false;
  for (let i = 0; i + 2 <= d.byteLength && d.getUint8(i) >= 2; i += d.getUint8(i)) {
    const type = d.getUint8(i + 1);
    if (type === DESC_INTERFACE) mine = d.getUint8(i + 2) === interfaceNumber;
    if (mine && type === DESC_DFU_FUNCTIONAL) return d.getUint16(i + 5, true);
  }
  throw new Error('no DFU functional descriptor');
}

// a DfuSe command: its byte, then the address (4 bytes, little-endian)
function command(cmd, address) {
  const b = new Uint8Array(5);
  const v = new DataView(b.buffer);
  v.setUint8(0, cmd);
  v.setUint32(1, address, true);
  return b;
}

// bytes as whole flash words, 0xFF after
function padded(bytes) {
  const data = new Uint8Array(Math.ceil(bytes.length / FLASH_WORD) * FLASH_WORD).fill(0xff);
  data.set(bytes);
  return data;
}

export class Dfu {
  // layouts: parseLayout()'s by alternate setting
  constructor(device, interfaceNumber, { transferSize, layouts }) {
    this.device = device;
    this.interfaceNumber = interfaceNumber;
    this.transferSize = transferSize;
    this.layouts = layouts;
    this.alt = undefined;
  }

  // the DFU-mode interface claimed (the device opened if it isn't, closed
  // again if it can't be used: left open, it would keep Node running)
  static async open(device) {
    const wasOpen = device.opened;
    if (!wasOpen) await device.open();
    try {
      if (!device.configuration) await device.selectConfiguration(1);
      const n = dfuInterface(device, PROTOCOL_DFU_MODE);
      if (n === undefined) throw new Error('no DFU-mode interface (0xFE/0x01/0x02): not in its DFU mode');
      const { alternates } = device.configuration.interfaces.find(i => i.interfaceNumber === n);
      const layouts = new Map(alternates.map(a => [a.alternateSetting, parseLayout(a.interfaceName)]));
      if (![...layouts.values()].some(Boolean)) throw new Error('plain DFU, with no memory layout in its name (DfuSe): not supported');
      const transferSize = await readTransferSize(device, n);
      if (!transferSize) throw new Error('a DFU transfer size of 0');
      await device.claimInterface(n);
      return new Dfu(device, n, { transferSize, layouts });
    } catch (e) {
      if (!wasOpen) await device.close().catch(() => {});
      throw e;
    }
  }

  async close() {
    try {
      await this.device.releaseInterface(this.interfaceNumber);
    } catch {
      // gone after a leave
    }
    try {
      await this.device.close();
    } catch {
      // gone after a leave
    }
  }

  setup(request, value) {
    return { requestType: 'class', recipient: 'interface', request, value, index: this.interfaceNumber };
  }

  // a request out; a stall read back as the DfuError it is
  async out(request, value, data, what) {
    let r;
    try {
      r = await this.device.controlTransferOut(this.setup(request, value), data ?? new Uint8Array(0));
    } catch (e) {
      throw await this.stalled(what, e);
    }
    if (r.status !== 'ok') throw await this.stalled(what, new Error(r.status));
  }

  async in(request, value, length, what) {
    let r;
    try {
      r = await this.device.controlTransferIn(this.setup(request, value), length);
    } catch (e) {
      throw await this.stalled(what, e);
    }
    if (r.status !== 'ok') throw await this.stalled(what, new Error(r.status));
    return new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength);
  }

  // after a stall: the device's status, if it answers
  async stalled(what, cause) {
    try {
      const s = await this.getStatus();
      if (s.status !== STATUS.ok || s.state === STATE.dfuError) return new DfuError(what, s);
    } catch {
      // no answer either
    }
    return new Error(`${what}: ${cause.message}`);
  }

  // { status, pollTimeout (ms), state }
  async getStatus() {
    const r = await this.device.controlTransferIn(this.setup(REQUEST.GETSTATUS, 0), 6);
    if (r.status !== 'ok') throw new Error(`GETSTATUS: ${r.status}`);
    // bStatus, bwPollTimeout (3 bytes, little-endian), bState, iString
    const d = r.data;
    const pollTimeout = d.getUint32(1, true) & POLL_TIMEOUT_MASK; // its 4th byte is bState
    return { status: d.getUint8(0), pollTimeout, state: d.getUint8(4) };
  }

  async getState() {
    return (await this.in(REQUEST.GETSTATE, 0, 1, 'GETSTATE'))[0];
  }

  async clearStatus() {
    await this.out(REQUEST.CLRSTATUS, 0, undefined, 'CLRSTATUS');
  }

  async abort() {
    await this.out(REQUEST.ABORT, 0, undefined, 'ABORT');
  }

  // an alternate setting: 0 the app's flash, 1 INFO, 2 the RAM load area
  // (DFU starts over at dfuIDLE, the pointer at 0x2000)
  async select(alt) {
    await this.device.selectAlternateInterface(this.interfaceNumber, alt);
    this.alt = alt;
  }

  // a DNLOAD and its outcome: dfuDNBUSY at the first GETSTATUS (the work
  // done meanwhile), dfuDNLOAD-IDLE or dfuERROR at the next
  async dnload(block, data, what) {
    await this.out(REQUEST.DNLOAD, block, data, what);
    for (;;) {
      const s = await this.getStatus();
      if (s.state === STATE.dfuError || s.status !== STATUS.ok) throw new DfuError(what, s);
      if (s.state === STATE.dnloadIdle) return s;
      if (s.state !== STATE.dnBusy && s.state !== STATE.dnloadSync) throw new DfuError(`${what}: unexpected state`, s);
      if (s.pollTimeout) await new Promise(r => setTimeout(r, s.pollTimeout));
    }
  }

  async setAddress(address) {
    await this.dnload(0, command(CMD_SET_ADDRESS, address), `set the address 0x${address.toString(16)}`);
  }

  // the sector holding `address` (bootdfu's: a 4 KB page)
  async erase(address) {
    await this.dnload(0, command(CMD_ERASE, address), `erase 0x${address.toString(16)}`);
  }

  // the DfuSe commands bootdfu takes (UPLOAD at block 0)
  async commands() {
    await this.idle();
    const c = await this.in(REQUEST.UPLOAD, 0, this.transferSize, 'the DfuSe commands');
    await this.abort();
    return [...c];
  }

  // back to dfuIDLE from dfuDNLOAD-IDLE or dfuUPLOAD-IDLE (UPLOAD starts there)
  async idle() {
    const s = await this.getStatus();
    if (s.state === STATE.dfuError) throw new DfuError('not idle', s);
    if (s.state !== STATE.dfuIdle) await this.abort();
  }

  // bytes onto `address` in the selected alternate (default the flash):
  // its sectors erased first (where the layout says they erase: flash, not
  // RAM), then written block by block, each verified by bootdfu after its
  // write (errVERIFY otherwise). A length not a word's multiple is padded
  // with 0xFF (flash is written by words). An address outside the layout is
  // the device's to refuse. onProgress(done, total) after each block
  async write(address, bytes, { alt = ALT.flash, onProgress } = {}) {
    await this.writeParts([[address, bytes]], { alt, onProgress });
  }

  // the same for several [address, bytes]: every sector they touch erased
  // once, those between them left alone
  async writeParts(parts, { alt = ALT.flash, onProgress } = {}) {
    if (this.alt !== alt) await this.select(alt);
    const segments = this.layouts.get(alt)?.segments ?? [];
    if (segments.some(s => s.erasable)) {
      const data = parts.map(([a, b]) => [a, padded(b)]);
      const sectors = new Set();
      for (const [address, b] of data) {
        for (let a = address; a < address + b.length;) {
          const sector = sectorOf(segments, a);
          sectors.add(sector ? sector.start : a);
          if (!sector) break; // refused by the device as it's erased
          a = sector.end;
        }
      }
      for (const a of sectors) await this.erase(a);
      parts = data;
    }
    const total = parts.reduce((n, [, b]) => n + b.length, 0);
    let done = 0;
    for (const [address, b] of parts) {
      const data = b instanceof Uint8Array ? b : new Uint8Array(b);
      await this.setAddress(address);
      for (let at = 0; at < data.length; at += this.transferSize) {
        const block = data.subarray(at, at + this.transferSize);
        await this.dnload(FIRST_BLOCK + at / this.transferSize, block, `write 0x${(address + at).toString(16)}`);
        done += block.length;
        onProgress?.(done, total);
      }
    }
  }

  // `length` bytes from `address` in the selected alternate (default the
  // flash), by UPLOAD from dfuIDLE (DfuSe: the pointer set, then ABORT)
  async read(address, length, { alt = ALT.flash } = {}) {
    if (this.alt !== alt) await this.select(alt);
    await this.setAddress(address);
    await this.abort();
    const out = new Uint8Array(length);
    for (let n = 0; n * this.transferSize < length; n++) {
      const want = Math.min(this.transferSize, length - n * this.transferSize);
      const got = await this.in(REQUEST.UPLOAD, FIRST_BLOCK + n, want, `read 0x${(address + n * this.transferSize).toString(16)}`);
      if (got.length !== want) throw new Error(`read 0x${(address + n * this.transferSize).toString(16)}: ${got.length} of ${want} bytes`);
      out.set(got, n * this.transferSize);
    }
    await this.abort();
    return out;
  }

  // bootdfu's INFO (alternate 1), its magic checked first, as a sensor's WHO_AM_I
  async info() {
    const b = await this.read(0, INFO_SIZE, { alt: ALT.info });
    const magic = String.fromCharCode(...b.subarray(0, 4));
    if (!INFO_MAGICS.includes(magic)) throw new Error(`INFO's magic "${magic}", not ${INFO_MAGICS.map(m => `"${m}"`).join(' or ')}`);
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const hex = a => [...a].map(x => x.toString(16).padStart(2, '0')).join('').toUpperCase();
    return {
      magic,
      version: v.getUint16(4, true), // BCD, as bcdDevice
      chipId: b[6],
      keyed: Boolean(b[7] & 0x01),
      hasApp: Boolean(b[7] & 0x02),
      uniqueId: hex(b.subarray(8, 16)),
      loadArea: v.getUint32(16, true),
      loadSize: v.getUint32(20, true),
      kcv: v.getUint32(24, true),
      raw: b,
    };
  }

  // DfuSe's leave: to the app (0x2000; the alternate's area) or the load
  // area (0x20000000, alternate 2): the pointer, a zero-length block, and
  // the first GETSTATUS after it (dfuMANIFEST, then bootdfu goes; or
  // dfuERROR: no app, errFIRMWARE; an address not its, errADDRESS). alt:
  // another alternate's (the upgrader's leave to 0 is its alternate 0's)
  async leave(address = APP_START, { alt = address === APP_START ? ALT.flash : ALT.ram } = {}) {
    if (this.alt !== alt) await this.select(alt);
    await this.setAddress(address);
    await this.out(REQUEST.DNLOAD, FIRST_BLOCK, undefined, 'leave');
    let s;
    try {
      s = await this.getStatus();
    } catch {
      return; // gone already
    }
    if (s.state === STATE.dfuError || s.status !== STATUS.ok) throw new DfuError('leave', s);
  }
}

// an app's DFU runtime interface (0xFE/0x01/0x01) sent DETACH: the app
// resets into bootdfu (a new USB device, ffff:b007, its serial unchanged)
export async function detach(device, { timeoutMs = 1000 } = {}) {
  if (!device.opened) await device.open();
  if (!device.configuration) await device.selectConfiguration(1);
  const n = dfuInterface(device, PROTOCOL_RUNTIME);
  if (n === undefined) throw new Error('no DFU runtime interface (0xFE/0x01/0x01)');
  await device.claimInterface(n);
  try {
    await device.controlTransferOut({ requestType: 'class', recipient: 'interface', request: REQUEST.DETACH, value: timeoutMs, index: n });
  } catch {
    // the app may go before the status stage
  }
  try {
    await device.close();
  } catch {
    // gone
  }
}
