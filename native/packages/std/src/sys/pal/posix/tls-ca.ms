// SPDX-License-Identifier: AGPL-3.0-or-later
// POSIX / Linux PAL capability: system TLS CA trust store discovery.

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
  return 4;
}

export function copySystemCaBundlePath(index: i32, outPtr: usize, maxLen: usize): i32 {
  if (index == 0) return copyCstr("/etc/ssl/certs/ca-certificates.crt" as u8*, outPtr, maxLen);
  if (index == 1) return copyCstr("/etc/pki/tls/certs/ca-bundle.crt" as u8*, outPtr, maxLen);
  if (index == 2) return copyCstr("/etc/ssl/cert.pem" as u8*, outPtr, maxLen);
  if (index == 3) return copyCstr("/etc/ssl/ca-bundle.pem" as u8*, outPtr, maxLen);
  return 0;
}

export function systemCaDirPath(_outPtr: usize, _maxLen: usize): i32 {
  return 0;
}

export function hasSystemCaStore(): bool {
  return true;
}
