// SPDX-License-Identifier: AGPL-3.0-or-later
// WASI PAL capability: system TLS CA trust store discovery (no OS store in WASI Preview 1).

export function systemCaBundlePathCount(): i32 {
  return 0;
}

export function copySystemCaBundlePath(_index: i32, _outPtr: usize, _maxLen: usize): i32 {
  return 0;
}

export function systemCaDirPath(_outPtr: usize, _maxLen: usize): i32 {
  return 0;
}

export function hasSystemCaStore(): bool {
  return false;
}
