// SPDX-License-Identifier: AGPL-3.0-or-later
// Android PAL capability: system TLS CA trust store discovery.
// Android stores root certificates as individual files in `/system/etc/security/cacerts`.

function copyCstr(src: u8*, dst: usize, maxLen: usize): i32 {
  if (maxLen == 0) return 0;
  let n: usize = 0;
  unsafe {
    let out = dst as u8*;
    while (n < maxLen && src[n] != 0u8) {
      out[n] = src[n];
      n += 1;
    }
    if (n < maxLen) out[n] = 0u8;
  }
  return n as i32;
}

export function systemCaBundlePathCount(): i32 {
  return 1;
}

export function copySystemCaBundlePath(index: i32, outPtr: usize, maxLen: usize): i32 {
  if (index == 0) return copyCstr("/system/etc/security/cacerts.pem" as u8*, outPtr, maxLen);
  return 0;
}

export function systemCaDirPath(outPtr: usize, maxLen: usize): i32 {
  return copyCstr("/system/etc/security/cacerts" as u8*, outPtr, maxLen);
}

export function hasSystemCaStore(): bool {
  return true;
}
