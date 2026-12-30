// SPDX-License-Identifier: AGPL-3.0-or-later
// Optional system OpenSSL libssl C-ABI FFI bindings (`@modelscript/std/http/tls-ffi`).
// Mirrors `crypto/openssl-ffi.ms`: NOT re-exported from `http/index.ms` so WASI builds
// importing `@modelscript/std/http` never pull in `@external("dl", ...)` / `"ssl"` imports.
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { String } from "@modelscript/std/text/string";

export const TLS_FFI_RTLD_LAZY: i32 = 1;
export const SSL_VERIFY_PEER: i32 = 1;
export const SSL_CTRL_SET_TLSEXT_HOSTNAME: i32 = 55;
export const TLSEXT_NAMETYPE_host_name: i64 = 0 as i64;

export const OPENSSL_SSL_LINUX_SO3: u8* = "libssl.so.3" as u8*;
export const OPENSSL_SSL_LINUX_SO11: u8* = "libssl.so.1.1" as u8*;
export const OPENSSL_SSL_MACOS_DYLIB: u8* = "libssl.dylib" as u8*;

@external("dl", "dlopen")
@alloc(NoRetain)
declare function sslDlopenRaw(path: usize, flags: i32): usize;

@external("dl", "dlsym")
@alloc(NoRetain)
declare function sslDlsymRaw(handle: usize, symbol: usize): usize;

@external("dl", "dlclose")
@alloc(NoRetain)
declare function sslDlcloseRaw(handle: usize): i32;

@external("ssl", "TLS_client_method")
@alloc(NoRetain)
declare function tlsClientMethodRaw(): usize;

@external("ssl", "SSL_CTX_new")
@alloc(NoRetain)
declare function sslCtxNewRaw(method: usize): usize;

@external("ssl", "SSL_CTX_free")
@alloc(NoRetain)
declare function sslCtxFreeRaw(ctx: usize): void;

@external("ssl", "SSL_CTX_set_default_verify_paths")
@alloc(NoRetain)
declare function sslCtxSetDefaultVerifyPathsRaw(ctx: usize): i32;

@external("ssl", "SSL_CTX_set_verify")
@alloc(NoRetain)
declare function sslCtxSetVerifyRaw(ctx: usize, mode: i32, callback: usize): void;

@external("ssl", "SSL_new")
@alloc(NoRetain)
declare function sslNewRaw(ctx: usize): usize;

@external("ssl", "SSL_free")
@alloc(NoRetain)
declare function sslFreeRaw(ssl: usize): void;

@external("ssl", "SSL_set_fd")
@alloc(NoRetain)
declare function sslSetFdRaw(ssl: usize, fd: i32): i32;

@external("ssl", "SSL_ctrl")
@alloc(NoRetain)
declare function sslCtrlRaw(ssl: usize, cmd: i32, larg: i64, parg: usize): i64;

@external("ssl", "SSL_connect")
@alloc(NoRetain)
declare function sslConnectRaw(ssl: usize): i32;

@external("ssl", "SSL_read")
@alloc(NoRetain)
declare function sslReadRaw(ssl: usize, buf: usize, num: i32): i32;

@external("ssl", "SSL_write")
@alloc(NoRetain)
declare function sslWriteRaw(ssl: usize, buf: usize, num: i32): i32;

@external("ssl", "SSL_shutdown")
@alloc(NoRetain)
declare function sslShutdownRaw(ssl: usize): i32;

export struct OpenSslTlsFfi {
  dlHandle: usize;
  tlsClientMethod: usize;
  sslCtxNew: usize;
  sslCtxFree: usize;
  sslCtxSetDefaultVerifyPaths: usize;
  sslCtxSetVerify: usize;
  sslNew: usize;
  sslFree: usize;
  sslSetFd: usize;
  sslCtrl: usize;
  sslConnect: usize;
  sslRead: usize;
  sslWrite: usize;
  sslShutdown: usize;

  isLoaded(): bool {
    return this.dlHandle != (0 as usize);
  }

  hasAllSymbols(): bool {
    return this.dlHandle != (0 as usize) &&
      this.tlsClientMethod != (0 as usize) &&
      this.sslCtxNew != (0 as usize) &&
      this.sslCtxFree != (0 as usize) &&
      this.sslCtxSetDefaultVerifyPaths != (0 as usize) &&
      this.sslCtxSetVerify != (0 as usize) &&
      this.sslNew != (0 as usize) &&
      this.sslFree != (0 as usize) &&
      this.sslSetFd != (0 as usize) &&
      this.sslCtrl != (0 as usize) &&
      this.sslConnect != (0 as usize) &&
      this.sslRead != (0 as usize) &&
      this.sslWrite != (0 as usize) &&
      this.sslShutdown != (0 as usize);
  }

  close(): void {
    if (this.dlHandle != (0 as usize)) {
      unsafe {
        let _rc = sslDlcloseRaw(this.dlHandle);
      }
      this.dlHandle = 0 as usize;
    }
  }
}

export function openSslTlsDlopen(): usize {
  unsafe {
    let h0 = sslDlopenRaw(OPENSSL_SSL_LINUX_SO3 as usize, TLS_FFI_RTLD_LAZY);
    if (h0 != (0 as usize)) return h0;
    let h1 = sslDlopenRaw(OPENSSL_SSL_LINUX_SO11 as usize, TLS_FFI_RTLD_LAZY);
    if (h1 != (0 as usize)) return h1;
    return sslDlopenRaw(OPENSSL_SSL_MACOS_DYLIB as usize, TLS_FFI_RTLD_LAZY);
  }
}

export function openSslTlsFindSymbol(handle: usize, symbolName: u8*): usize {
  if (handle == (0 as usize)) return 0 as usize;
  unsafe {
    return sslDlsymRaw(handle, symbolName as usize);
  }
}

export function loadOpenSslTlsFfi(): OpenSslTlsFfi {
  let handle = openSslTlsDlopen();
  if (handle == (0 as usize)) {
    return OpenSslTlsFfi {
      dlHandle: 0 as usize,
      tlsClientMethod: 0 as usize,
      sslCtxNew: 0 as usize,
      sslCtxFree: 0 as usize,
      sslCtxSetDefaultVerifyPaths: 0 as usize,
      sslCtxSetVerify: 0 as usize,
      sslNew: 0 as usize,
      sslFree: 0 as usize,
      sslSetFd: 0 as usize,
      sslCtrl: 0 as usize,
      sslConnect: 0 as usize,
      sslRead: 0 as usize,
      sslWrite: 0 as usize,
      sslShutdown: 0 as usize,
    };
  }
  return OpenSslTlsFfi {
    dlHandle: handle,
    tlsClientMethod: openSslTlsFindSymbol(handle, "TLS_client_method" as u8*),
    sslCtxNew: openSslTlsFindSymbol(handle, "SSL_CTX_new" as u8*),
    sslCtxFree: openSslTlsFindSymbol(handle, "SSL_CTX_free" as u8*),
    sslCtxSetDefaultVerifyPaths: openSslTlsFindSymbol(handle, "SSL_CTX_set_default_verify_paths" as u8*),
    sslCtxSetVerify: openSslTlsFindSymbol(handle, "SSL_CTX_set_verify" as u8*),
    sslNew: openSslTlsFindSymbol(handle, "SSL_new" as u8*),
    sslFree: openSslTlsFindSymbol(handle, "SSL_free" as u8*),
    sslSetFd: openSslTlsFindSymbol(handle, "SSL_set_fd" as u8*),
    sslCtrl: openSslTlsFindSymbol(handle, "SSL_ctrl" as u8*),
    sslConnect: openSslTlsFindSymbol(handle, "SSL_connect" as u8*),
    sslRead: openSslTlsFindSymbol(handle, "SSL_read" as u8*),
    sslWrite: openSslTlsFindSymbol(handle, "SSL_write" as u8*),
    sslShutdown: openSslTlsFindSymbol(handle, "SSL_shutdown" as u8*),
  };
}

// High-level wrapper around system OpenSSL `libssl` for full Web-PKI TLS 1.2/1.3 connections.
@resource
export class SystemTlsClient {
  private ctx: usize;
  private ssl: usize;
  private closed: bool;

  constructor(ctx: usize, ssl: usize) {
    this.ctx = ctx;
    this.ssl = ssl;
    this.closed = false;
  }

  static isAvailable(): bool {
    let ffi = loadOpenSslTlsFfi();
    let ok = ffi.hasAllSymbols();
    ffi.close();
    return ok;
  }

  static connect(fd: i32, hostnameCString: u8*): SystemTlsClient throws Error {
    unsafe {
      let method = tlsClientMethodRaw();
      if (method == (0 as usize)) {
        throw Error.withMessage(ErrorKind.Unsupported, 0, String.fromCString("tls-ffi: TLS_client_method unavailable" as usize));
      }
      let ctx = sslCtxNewRaw(method);
      if (ctx == (0 as usize)) {
        throw Error.withMessage(ErrorKind.Other, 0, String.fromCString("tls-ffi: SSL_CTX_new failed" as usize));
      }
      let _vp = sslCtxSetDefaultVerifyPathsRaw(ctx);
      sslCtxSetVerifyRaw(ctx, SSL_VERIFY_PEER, 0 as usize);
      let ssl = sslNewRaw(ctx);
      if (ssl == (0 as usize)) {
        sslCtxFreeRaw(ctx);
        throw Error.withMessage(ErrorKind.Other, 0, String.fromCString("tls-ffi: SSL_new failed" as usize));
      }
      if (sslSetFdRaw(ssl, fd) != 1) {
        sslFreeRaw(ssl);
        sslCtxFreeRaw(ctx);
        throw Error.withMessage(ErrorKind.InvalidDescriptor, 0, String.fromCString("tls-ffi: SSL_set_fd failed" as usize));
      }
      if ((hostnameCString as usize) != 0) {
        let _sni = sslCtrlRaw(ssl, SSL_CTRL_SET_TLSEXT_HOSTNAME, TLSEXT_NAMETYPE_host_name, hostnameCString as usize);
      }
      if (sslConnectRaw(ssl) != 1) {
        sslFreeRaw(ssl);
        sslCtxFreeRaw(ctx);
        throw Error.withMessage(ErrorKind.ConnectionRefused, 0, String.fromCString("tls-ffi: SSL_connect failed" as usize));
      }
      return new SystemTlsClient(ctx, ssl);
    }
  }

  read(buf: u8*, len: usize): i32 throws Error {
    if (this.closed) return 0;
    let n: i32 = 0;
    unsafe {
      n = sslReadRaw(this.ssl, buf as usize, len as i32);
    }
    if (n < 0) {
      throw Error.withMessage(ErrorKind.Other, n, String.fromCString("tls-ffi: SSL_read failed" as usize));
    }
    return n;
  }

  write(data: u8*, len: usize): i32 throws Error {
    if (this.closed) {
      throw Error.withMessage(ErrorKind.BrokenPipe, 0, String.fromCString("tls-ffi: stream closed" as usize));
    }
    let n: i32 = 0;
    unsafe {
      n = sslWriteRaw(this.ssl, data as usize, len as i32);
    }
    if (n < 0) {
      throw Error.withMessage(ErrorKind.BrokenPipe, n, String.fromCString("tls-ffi: SSL_write failed" as usize));
    }
    return n;
  }

  @closes("default")
  close(): void {
    if (this.closed) return;
    this.closed = true;
    unsafe {
      if (this.ssl != (0 as usize)) {
        let _sr = sslShutdownRaw(this.ssl);
        sslFreeRaw(this.ssl);
        this.ssl = 0 as usize;
      }
      if (this.ctx != (0 as usize)) {
        sslCtxFreeRaw(this.ctx);
        this.ctx = 0 as usize;
      }
    }
  }
}
