// DfuSe devices of our own making as WebUSB USBDevices: the descriptors, the
// commands, the states GETSTATUS walks, flash that must be erased before it
// is written, a transfer size that is kept to.
import { STATE, STATUS, REQUEST } from '../src/dfu.js';
import { parseLayout, sectorOf } from '../src/layout.js';

const DFUSE = 0x011a;

export class FakeDfu {
  // names: the alternates'; info: alternate 1's bytes, if it's bootdfu's INFO
  constructor({ names, transferSize, info, corrupt }) {
    Object.assign(this, { transferSize, info, corrupt, opened: false, state: STATE.dfuIdle, status: 0, alt: 0, left: undefined, erased: [] });
    this.segments = names.map(n => parseLayout(n)?.segments ?? []);
    this.pointer = this.segments[0][0]?.start ?? 0;
    this.memory = new Map(); // address -> byte; not there: 0, programmed
    this.configuration = { interfaces: [{ interfaceNumber: 0, alternates: names.map((interfaceName, alternateSetting) => (
      { alternateSetting, interfaceName, interfaceClass: 0xfe, interfaceSubclass: 1, interfaceProtocol: 2 })) }] };
    const interfaces = names.flatMap((_, i) => [9, 4, 0, i, 0, 0xfe, 1, 2, 4 + i]);
    const functional = [9, 0x21, 0x0b, 0xe8, 3, transferSize & 0xff, transferSize >> 8, DFUSE & 0xff, DFUSE >> 8];
    const total = 9 + interfaces.length + functional.length;
    this.config = [9, 2, total & 0xff, total >> 8, 1, 1, 0, 0x80, 50, ...interfaces, ...functional];
  }

  async open() { this.opened = true; }

  async close() { this.opened = false; }

  async claimInterface() {}

  async releaseInterface() {}

  async selectAlternateInterface(_, alt) { Object.assign(this, { alt, state: STATE.dfuIdle }); }

  bytes(start, length) { return Uint8Array.from({ length }, (_, i) => this.memory.get(start + i) ?? 0); }

  fail(status) { Object.assign(this, { status, state: STATE.dfuError }); }

  async controlTransferOut({ request, value }, data) {
    if (request === REQUEST.ABORT) this.state = STATE.dfuIdle;
    if (request === REQUEST.CLRSTATUS) Object.assign(this, { status: 0, state: STATE.dfuIdle });
    if (request !== REQUEST.DNLOAD) return { status: 'ok' };
    if (!data.length) {
      Object.assign(this, { left: this.pointer, state: STATE.manifest });
      return { status: 'ok' };
    }
    if (data.length > this.transferSize) {
      this.fail(STATUS.errStalledPkt);
      return { status: 'stall' };
    }
    this.state = STATE.dnBusy;
    const segments = this.segments[this.alt];
    if (value === 0) {
      const address = new DataView(data.buffer, data.byteOffset).getUint32(1, true);
      const sector = sectorOf(segments, address);
      if (!sector) this.fail(STATUS.errAddress);
      else if (data[0] === 0x21) this.pointer = address;
      else {
        this.erased.push(sector.start);
        for (let a = sector.start; a < sector.end; a++) this.memory.set(a, 0xff);
      }
    } else {
      const a = this.pointer + (value - 2) * this.transferSize;
      if (this.bytes(a, data.length).some(b => b !== 0xff)) this.fail(STATUS.errCheckErased);
      else if (this.corrupt === value - 2) this.fail(STATUS.errVerify);
      else data.forEach((b, i) => this.memory.set(a + i, b));
    }
    return { status: 'ok' };
  }

  async controlTransferIn({ requestType, request, value }, length) {
    const ok = bytes => ({ status: 'ok', data: new DataView(Uint8Array.from(bytes).buffer) });
    if (requestType === 'standard') return ok(this.config.slice(0, length));
    if (request === REQUEST.GETSTATUS) {
      const now = this.state;
      if (now === STATE.dnBusy) this.state = STATE.dnloadIdle;
      return ok([this.status, 0, 0, 0, now, 0]);
    }
    if (request === REQUEST.GETSTATE) return ok([this.state]);
    if (length > this.transferSize) return { status: 'stall' };
    if (this.info && this.alt === 1) return ok(this.info.slice(0, length));
    return ok(this.bytes(this.pointer + (value - 2) * this.transferSize, length));
  }
}

export const fakeBootdfu = ({ chipId = 0x92, keyed = false, corrupt } = {}) => {
  const info = new Uint8Array(32);
  info.set([...'BDFU'].map(c => c.charCodeAt(0)));
  info.set([0x70, 0x00, chipId, keyed ? 3 : 2, 1, 2, 3, 4, 5, 6, 7, 8], 4);
  return new FakeDfu({
    names: ['@Flash /0x00002000/110*04Kg', '@Info /0x00000000/01*032Ba', '@RAM /0x20000000/16*001Ke'],
    transferSize: 4096, info, corrupt,
  });
};

// an STM32F405's ROM, by its known names
export const fakeStm32 = () => new FakeDfu({
  names: ['@Internal Flash  /0x08000000/04*016Kg,01*064Kg,07*128Kg', '@Option Bytes  /0x1FFFC000/01*016 e'],
  transferSize: 2048,
});
