// SPDX-License-Identifier: AGPL-3.0-or-later
// Win32 PAL capability: system TLS CA trust store discovery via Crypt32 (`CertOpenSystemStoreA("ROOT")`).

@external("crypt32", "CertOpenSystemStoreA")
declare function winCertOpenSystemStoreA(hProv: usize, szSubsystemProtocol: usize): usize;

@external("crypt32", "CertEnumCertificatesInStore")
declare function winCertEnumCertificatesInStore(hCertStore: usize, pPrevCertContext: usize): usize;

@external("crypt32", "CertCloseStore")
declare function winCertCloseStore(hCertStore: usize, dwFlags: u32): i32;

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

// Opens the Windows ROOT certificate store. Returns store handle or 0 on failure.
export function palOpenWin32RootCaStore(): usize {
  unsafe {
    return winCertOpenSystemStoreA(0 as usize, ("ROOT" as u8*) as usize);
  }
}

export function palEnumWin32Cert(store: usize, prevCtx: usize): usize {
  if (store == (0 as usize)) return 0 as usize;
  unsafe {
    return winCertEnumCertificatesInStore(store, prevCtx);
  }
}

export function palCloseWin32CertStore(store: usize): void {
  if (store == (0 as usize)) return;
  unsafe {
    let _ = winCertCloseStore(store, 0u32);
  }
}
