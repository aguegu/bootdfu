# bootdfu

Write firmware over **USB DFU**, from Node and the browser: a CLI, and the
WebUSB library under it. No native tool to install, on the page or on the
host.

It is made for **bootdfu**, a USB DFU bootloader for WCH's CH582, CH583 and
CH592: 8 KB at 0, apps from 0x2000, `ffff:b007` on USB with the chip ID as its
serial number. Other devices that speak ST's DfuSe can be written too, by
what they say of themselves ([below](#other-dfuse-devices)).

bootdfu follows public standards, USB DFU 1.1 with DfuSe, so
[dfu-util](https://dfu-util.sourceforge.net/) drives it as well. This tool
takes the `.hex` as built, sends a running app into bootdfu by itself, checks
the file and the chip before it erases, and never waits for ever.

## CLI

```
bootdfu [-s SERIAL] [-d VID:PID] [-w S] <command>
  list-boards                       the boards on USB: chip ID, USB ID, what each runs
  read-info                         bootdfu's version, the chip, a key, an app
  write-app <HEX> [--chip CHIP] [--stay]
                                    write an app and run it
  read-app <FILE> [--length N]      the app area into a binary file
  enter-bootdfu                     the running app sent into bootdfu
  run-app                           bootdfu left, to the app
```

```
npx bootdfu write-app firmware.hex        # or: npm install -g bootdfu
```

- **A running app is sent into bootdfu first** (DFU's DETACH), no button, if
  it has DFU's runtime interface (vendor ID `ffff`). `read-info` and `read-app`
  go back to the app after.
- **One board needs no `-s`.** With several it is asked for (the chip ID,
  the USB serial, the same in the app and in bootdfu): never a guess.
- **Checked before anything is erased:** the `.hex` starts at 0x2000 and
  ends in the app area; the chip, with `--chip`; that bootdfu has no key
  (its encrypted writes aren't there yet).
- **Verified by bootdfu**, block by block, as it writes.
- `-w` waits for the board; without it a board not there is an error at once.

**Linux** needs a udev rule to open a device as a user, e.g. in
`/etc/udev/rules.d/70-bootdfu.rules`, then `sudo udevadm control --reload` and
a replug:

```
SUBSYSTEM=="usb", ATTRS{idVendor}=="ffff", ATTRS{idProduct}=="b007", MODE="0666"
SUBSYSTEM=="usb", ATTRS{idVendor}=="ffff", ATTRS{idProduct}=="c592", MODE="0666"
```

(the second for the app's own ID). **Windows** binds WinUSB by itself to bootdfu and to current apps.
Not tried here on Windows or macOS yet.

### Other DfuSe devices

`-d 0483:df11` takes any device by its USB ID, already in its
DFU mode: an STM32 held in its ROM, say. Nothing about its chip is known
here; what counts is what it says of itself: the block size (its DFU
functional descriptor), its memory and sectors (its alternates' names).

```
bootdfu -d 0483:df11 read-info      # its transfer size and memory
bootdfu -d 0483:df11 write-app firmware.hex
```

- The `.hex` keeps its own addresses. Only the sectors it touches are
  erased, whole, and a file not all in erasable flash is refused, so an
  STM32's option bytes aren't written.
- `run-app` and `read-app` take the flash from its start; `--chip` and
  `enter-bootdfu` are for bootdfu's boards.
- It relies on the device to report a bad write: nothing is read back.
- **No such device has been tried yet:** the path ran on bootdfu itself
  (`-d ffff:b007`) and against a made-up STM32F4 (`test/fake.js`).
- Plain DFU 1.1, without DfuSe's addresses, is refused, and Nordic's DFU is
  another protocol.

## Library

`src/dfu.js` takes a WebUSB `USBDevice`, a browser's or node-usb's; it and
`src/layout.js` use nothing else.

```js
import { Dfu, detach, BOOTDFU, APP_START, appImage, refusal } from 'bootdfu';

// a page: the user picks the board, in bootdfu
const dfu = await Dfu.open(await navigator.usb.requestDevice({ filters: [BOOTDFU] }));
const why = refusal(await dfu.info(), 'ch592');
if (why) throw new Error(why);
await dfu.write(APP_START, appImage(hexText), { onProgress: (done, total) => {} });
await dfu.leave();
await dfu.close();
```

```js
import { findBoard, intoBootdfu } from 'bootdfu/node';

const { device } = await intoBootdfu(await findBoard({ serial: '…' }));
const dfu = await Dfu.open(device);
```

`detach(device)` sends a running app into bootdfu. That is a new USB device:
in a page the user grants it with a second click the first time; after that
`navigator.usb.getDevices()` has it, by the same serial.

## Tests

`npm test`: the library against made-up devices (`test/fake.js`), no board.

## License

MIT
