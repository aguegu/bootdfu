// The boards on this host, over node-usb: each in bootdfu (ffff:b007) or
// running an app with DFU's runtime interface, named by its chip ID (its USB
// serial, the same in both). With `target`, a { vendorId, productId }, the
// devices of that ID instead, whatever they are, in their DFU mode.

import { usb, WebUSBDevice } from 'usb';
import { BOOTDFU, detach } from './dfu.js';

const VID = BOOTDFU.vendorId; // our apps' too
const DFU_CLASS = 0xfe, DFU_SUBCLASS = 0x01, PROTOCOL_RUNTIME = 0x01;
const POLL_MS = 100;
export const DETACH_WAIT_MS = 5000; // the app's reset, bootdfu's enumeration

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const hex4 = n => n.toString(16).padStart(4, '0');

const isBootdfu = d => d.idProduct === BOOTDFU.productId;

function hasRuntime(device) {
  try {
    return device.configDescriptor.interfaces.some(([i]) => i.bInterfaceClass === DFU_CLASS
      && i.bInterfaceSubClass === DFU_SUBCLASS && i.bInterfaceProtocol === PROTOCOL_RUNTIME);
  } catch {
    return false; // just gone
  }
}

// { id, serial, name, inBootdfu, device } each; one this user can't open
// has `error` in place of its device, serial and name. Only our vendor ID's
// (or the target's) devices are opened, the host's others left alone
export async function listBoards({ target } = {}) {
  const boards = [];
  for (const d of usb.getDeviceList()) {
    const { idVendor, idProduct } = d.deviceDescriptor;
    if (target ? idVendor !== target.vendorId || idProduct !== target.productId : idVendor !== VID) continue;
    const inBootdfu = isBootdfu(d.deviceDescriptor);
    if (!target && !inBootdfu && !hasRuntime(d)) continue;
    const id = `${hex4(idVendor)}:${hex4(idProduct)}`;
    try {
      const device = await WebUSBDevice.createInstance(d);
      boards.push({ id, serial: device.serialNumber, name: device.productName, inBootdfu, device });
    } catch (e) {
      boards.push({ id, inBootdfu, error: e.message });
    }
  }
  return boards;
}

export const describe = b => (b.error ? `${b.id} can't be opened (${b.error})` : `${b.serial ?? '(no serial)'} ${b.id} ${b.name ?? ''}`.trimEnd());

// the board with this serial, or the only one there; waits up to waitMs for
// it. Several with no serial given: an error, never a guess
export async function findBoard({ serial, waitMs = 0, target } = {}) {
  const want = serial?.toUpperCase();
  for (const end = Date.now() + waitMs; ; await sleep(POLL_MS)) {
    const boards = await listBoards({ target });
    const usable = boards.filter(b => !b.error && (!want || b.serial?.toUpperCase() === want));
    if (usable.length > 1) throw new Error(`${usable.length} boards, pick one by its serial:\n${usable.map(b => `  ${describe(b)}`).join('\n')}`);
    if (usable.length === 1 && (want || boards.length === 1)) return usable[0];
    if (Date.now() < end) continue;
    const closed = boards.filter(b => b.error);
    const note = closed.length ? `\n${closed.map(b => `  ${describe(b)}`).join('\n')}\non Linux a udev rule lets your user in (the README)` : '';
    const what = target ? `${hex4(target.vendorId)}:${hex4(target.productId)}` : 'board';
    throw new Error((want ? `no ${what} ${want} on USB` : usable.length ? `more than one ${what}, pick one by its serial` : `no ${what} on USB`) + note);
  }
}

// the board in bootdfu, sent there by DETACH if it runs its app: a new USB
// device, found again by its serial
export async function intoBootdfu(board) {
  if (board.inBootdfu) return board;
  await detach(board.device);
  for (const end = Date.now() + DETACH_WAIT_MS; Date.now() < end; await sleep(POLL_MS)) {
    const b = (await listBoards()).find(x => x.inBootdfu && x.serial === board.serial);
    if (b) return b;
  }
  throw new Error(`${board.serial}: asked into bootdfu, not back on USB as bootdfu within ${DETACH_WAIT_MS / 1000} s`);
}
