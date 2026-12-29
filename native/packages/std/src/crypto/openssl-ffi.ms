// SPDX-License-Identifier: AGPL-3.0-or-later
// OpenSSL libcrypto C-ABI FFI bindings (`libcrypto.so.3` / `libcrypto.so.1.1` / `libcrypto.dylib`).
// Mirrors `db/sqlite-ffi.ms`: uses explicit `dlopen`/`dlsym` probing plus typed
// `@external("crypto", ...)` declarations so binaries compile and run cleanly even when
// OpenSSL is absent at runtime.
// All raw pointer operations, casts, and FFI calls are strictly `unsafe`.
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { String } from "@modelscript/std/text/string";

export const OPENSSL_RTLD_LAZY: i32 = 1;

export const OPENSSL_LIB_LINUX_SO3: u8* = "libcrypto.so.3" as u8*;
export const OPENSSL_LIB_LINUX_SO11: u8* = "libcrypto.so.1.1" as u8*;
export const OPENSSL_LIB_MACOS_DYLIB: u8* = "libcrypto.dylib" as u8*;

export enum OpenSslKeyKind {
  Secp256k1 = 0,
  P256 = 1,
  Rsa2048 = 2,
  Rsa4096 = 3,
}

// Dynamic loader imports (`libdl`), matching `db/sqlite-ffi.ms`.
@external("dl", "dlopen")
@alloc(NoRetain)
declare function osslDlopenRaw(path: usize, flags: i32): usize;

@external("dl", "dlsym")
@alloc(NoRetain)
declare function osslDlsymRaw(handle: usize, symbol: usize): usize;

@external("dl", "dlclose")
@alloc(NoRetain)
declare function osslDlcloseRaw(handle: usize): i32;

// Typed OpenSSL libcrypto C-ABI imports (`libcrypto`).
@external("crypto", "EVP_MD_CTX_new")
@alloc(NoRetain)
declare function evpMdCtxNewRaw(): usize;

@external("crypto", "EVP_MD_CTX_free")
@alloc(NoRetain)
declare function evpMdCtxFreeRaw(ctx: usize): void;

@external("crypto", "EVP_DigestSignInit")
@alloc(NoRetain)
declare function evpDigestSignInitRaw(ctx: usize, pctx: usize, mdType: usize, engine: usize, pkey: usize): i32;

@external("crypto", "EVP_DigestSign")
@alloc(NoRetain)
declare function evpDigestSignRaw(ctx: usize, sigret: usize, siglen: usize, tbs: usize, tbslen: usize): i32;

@external("crypto", "EVP_DigestVerifyInit")
@alloc(NoRetain)
declare function evpDigestVerifyInitRaw(ctx: usize, pctx: usize, mdType: usize, engine: usize, pkey: usize): i32;

@external("crypto", "EVP_DigestVerify")
@alloc(NoRetain)
declare function evpDigestVerifyRaw(ctx: usize, sigret: usize, siglen: usize, tbs: usize, tbslen: usize): i32;

@external("crypto", "EVP_sha256")
@alloc(NoRetain)
declare function evpSha256Raw(): usize;

@external("crypto", "EVP_PKEY_free")
@alloc(NoRetain)
declare function evpPkeyFreeRaw(pkey: usize): void;

@external("crypto", "X509_REQ_new")
@alloc(NoRetain)
declare function x509ReqNewRaw(): usize;

@external("crypto", "X509_REQ_free")
@alloc(NoRetain)
declare function x509ReqFreeRaw(req: usize): void;

@external("crypto", "X509_REQ_sign")
@alloc(NoRetain)
declare function x509ReqSignRaw(req: usize, pkey: usize, md: usize): i32;

@external("crypto", "OpenSSL_version_num")
@alloc(NoRetain)
declare function openSslVersionNumRaw(): u64;

// Dynamically resolved OpenSSL libcrypto symbol table returned by `loadOpenSslFfi()`.
export struct OpenSslFfi {
  dlHandle: usize;
  evpMdCtxNew: usize;
  evpMdCtxFree: usize;
  evpDigestSignInit: usize;
  evpDigestSign: usize;
  evpDigestVerifyInit: usize;
  evpDigestVerify: usize;
  evpSha256: usize;
  evpPkeyFree: usize;
  x509ReqNew: usize;
  x509ReqFree: usize;
  x509ReqSign: usize;
  openSslVersionNum: usize;

  isLoaded(): bool {
    return this.dlHandle != (0 as usize);
  }

  hasAllSymbols(): bool {
    return this.dlHandle != (0 as usize) &&
      this.evpMdCtxNew != (0 as usize) &&
      this.evpMdCtxFree != (0 as usize) &&
      this.evpDigestSignInit != (0 as usize) &&
      this.evpDigestSign != (0 as usize) &&
      this.evpDigestVerifyInit != (0 as usize) &&
      this.evpDigestVerify != (0 as usize) &&
      this.evpSha256 != (0 as usize) &&
      this.evpPkeyFree != (0 as usize) &&
      this.x509ReqNew != (0 as usize) &&
      this.x509ReqFree != (0 as usize) &&
      this.x509ReqSign != (0 as usize) &&
      this.openSslVersionNum != (0 as usize);
  }

  close(): void {
    if (this.dlHandle != (0 as usize)) {
      openSslDlclose(this.dlHandle);
      this.dlHandle = 0 as usize;
    }
  }
}

export function openSslDlopen(): usize {
  unsafe {
    let h0 = osslDlopenRaw(OPENSSL_LIB_LINUX_SO3 as usize, OPENSSL_RTLD_LAZY);
    if (h0 != (0 as usize)) return h0;
    let h1 = osslDlopenRaw(OPENSSL_LIB_LINUX_SO11 as usize, OPENSSL_RTLD_LAZY);
    if (h1 != (0 as usize)) return h1;
    return osslDlopenRaw(OPENSSL_LIB_MACOS_DYLIB as usize, OPENSSL_RTLD_LAZY);
  }
}

export function openSslFindSymbol(handle: usize, symbolName: u8*): usize {
  if (handle == (0 as usize)) return 0 as usize;
  unsafe {
    return osslDlsymRaw(handle, symbolName as usize);
  }
}

export function openSslDlclose(handle: usize): void {
  if (handle == (0 as usize)) return;
  unsafe {
    let _rc = osslDlcloseRaw(handle);
  }
}

export function openSslIsAvailable(): bool {
  let h = openSslDlopen();
  if (h == (0 as usize)) return false;
  let sym = openSslFindSymbol(h, "EVP_MD_CTX_new" as u8*);
  openSslDlclose(h);
  return sym != (0 as usize);
}

function resolveRequiredSymbol(handle: usize, name: u8*): usize throws Error {
  let sym = openSslFindSymbol(handle, name);
  if (sym == (0 as usize)) {
    throw Error.withMessage(ErrorKind.Unsupported, 0, String.fromCString("openssl: missing required symbol" as usize));
  }
  return sym;
}

export function loadOpenSslFfi(): OpenSslFfi throws Error {
  let h = openSslDlopen();
  if (h == (0 as usize)) {
    throw Error.withMessage(
      ErrorKind.Unsupported,
      0,
      String.fromCString("openssl: shared library not found (tried libcrypto.so.3, libcrypto.so.1.1, libcrypto.dylib)" as usize)
    );
  }
  let evpMdCtxNew = resolveRequiredSymbol(h, "EVP_MD_CTX_new" as u8*) catch (e) {
    openSslDlclose(h);
    throw e;
  };
  let evpMdCtxFree = resolveRequiredSymbol(h, "EVP_MD_CTX_free" as u8*) catch (e) {
    openSslDlclose(h);
    throw e;
  };
  let evpDigestSignInit = resolveRequiredSymbol(h, "EVP_DigestSignInit" as u8*) catch (e) {
    openSslDlclose(h);
    throw e;
  };
  let evpDigestSign = resolveRequiredSymbol(h, "EVP_DigestSign" as u8*) catch (e) {
    openSslDlclose(h);
    throw e;
  };
  let evpDigestVerifyInit = resolveRequiredSymbol(h, "EVP_DigestVerifyInit" as u8*) catch (e) {
    openSslDlclose(h);
    throw e;
  };
  let evpDigestVerify = resolveRequiredSymbol(h, "EVP_DigestVerify" as u8*) catch (e) {
    openSslDlclose(h);
    throw e;
  };
  let evpSha256 = resolveRequiredSymbol(h, "EVP_sha256" as u8*) catch (e) {
    openSslDlclose(h);
    throw e;
  };
  let evpPkeyFree = resolveRequiredSymbol(h, "EVP_PKEY_free" as u8*) catch (e) {
    openSslDlclose(h);
    throw e;
  };
  let x509ReqNew = resolveRequiredSymbol(h, "X509_REQ_new" as u8*) catch (e) {
    openSslDlclose(h);
    throw e;
  };
  let x509ReqFree = resolveRequiredSymbol(h, "X509_REQ_free" as u8*) catch (e) {
    openSslDlclose(h);
    throw e;
  };
  let x509ReqSign = resolveRequiredSymbol(h, "X509_REQ_sign" as u8*) catch (e) {
    openSslDlclose(h);
    throw e;
  };
  let openSslVersionNum = resolveRequiredSymbol(h, "OpenSSL_version_num" as u8*) catch (e) {
    openSslDlclose(h);
    throw e;
  };
  return OpenSslFfi {
    dlHandle: h,
    evpMdCtxNew: evpMdCtxNew,
    evpMdCtxFree: evpMdCtxFree,
    evpDigestSignInit: evpDigestSignInit,
    evpDigestSign: evpDigestSign,
    evpDigestVerifyInit: evpDigestVerifyInit,
    evpDigestVerify: evpDigestVerify,
    evpSha256: evpSha256,
    evpPkeyFree: evpPkeyFree,
    x509ReqNew: x509ReqNew,
    x509ReqFree: x509ReqFree,
    x509ReqSign: x509ReqSign,
    openSslVersionNum: openSslVersionNum,
  };
}

// Thin wrappers over the typed `@external("crypto", ...)` declarations.
export function openSslEvpMdCtxNew(): usize {
  unsafe {
    return evpMdCtxNewRaw();
  }
}

export function openSslEvpMdCtxFree(ctx: usize): void {
  if (ctx == (0 as usize)) return;
  unsafe {
    evpMdCtxFreeRaw(ctx);
  }
}

export function openSslEvpDigestSignInit(ctx: usize, pctx: usize, mdType: usize, engine: usize, pkey: usize): i32 {
  unsafe {
    return evpDigestSignInitRaw(ctx, pctx, mdType, engine, pkey);
  }
}

export function openSslEvpDigestSign(ctx: usize, sigret: usize, siglen: usize, tbs: usize, tbslen: usize): i32 {
  unsafe {
    return evpDigestSignRaw(ctx, sigret, siglen, tbs, tbslen);
  }
}

export function openSslEvpDigestVerifyInit(ctx: usize, pctx: usize, mdType: usize, engine: usize, pkey: usize): i32 {
  unsafe {
    return evpDigestVerifyInitRaw(ctx, pctx, mdType, engine, pkey);
  }
}

export function openSslEvpDigestVerify(ctx: usize, sigret: usize, siglen: usize, tbs: usize, tbslen: usize): i32 {
  unsafe {
    return evpDigestVerifyRaw(ctx, sigret, siglen, tbs, tbslen);
  }
}

export function openSslEvpSha256(): usize {
  unsafe {
    return evpSha256Raw();
  }
}

export function openSslEvpPkeyFree(pkey: usize): void {
  if (pkey == (0 as usize)) return;
  unsafe {
    evpPkeyFreeRaw(pkey);
  }
}

export function openSslX509ReqNew(): usize {
  unsafe {
    return x509ReqNewRaw();
  }
}

export function openSslX509ReqFree(req: usize): void {
  if (req == (0 as usize)) return;
  unsafe {
    x509ReqFreeRaw(req);
  }
}

export function openSslX509ReqSign(req: usize, pkey: usize, md: usize): i32 {
  unsafe {
    return x509ReqSignRaw(req, pkey, md);
  }
}

export function openSslVersionNum(): u64 {
  unsafe {
    return openSslVersionNumRaw();
  }
}
