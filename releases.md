# Releases

## 0.2.1

- A repository of its own; MIT. The first on npm.

## 0.2.0

- The device's own block size and flash sectors, from its DFU functional
  descriptor and its alternates' names (`src/layout.js`), in place of
  bootdfu's 4096 for both. `Dfu.writeParts` writes several pieces and erases
  just the sectors they touch. Plain DFU, without DfuSe's addresses, is
  refused.
- `--device VID:PID`: any DfuSe device in its DFU mode. Run on a CH592's
  bootdfu and a made-up STM32F4; no real STM32 yet.
- Fixed: a device refused by `Dfu.open` was left open, and Node kept running
  after the error.

## 0.1.0

- The library, and the CLI: `list-boards`, `read-info`, `write-app`,
  `read-app`, `enter-bootdfu`, `run-app`. On a CH592: 173 KB written in 3.1 s,
  read back identical.
