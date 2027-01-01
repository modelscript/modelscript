// SPDX-License-Identifier: AGPL-3.0-or-later
// iOS PAL capability: system TLS CA trust store discovery.
// iOS apps verify via Security.framework (`SecTrustCopyAnchorCertificates`) or bundled PEM roots.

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
  return true;
}
