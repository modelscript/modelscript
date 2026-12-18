// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable error value used with `throws Error` across the io / fs / net / str / sys APIs.

export const ERROR_KIND_NONE: i32 = 0;
export const ERROR_KIND_NOT_FOUND: i32 = 1;
export const ERROR_KIND_PERMISSION_DENIED: i32 = 2;
export const ERROR_KIND_ALREADY_EXISTS: i32 = 3;
export const ERROR_KIND_INVALID_INPUT: i32 = 4;
export const ERROR_KIND_WOULD_BLOCK: i32 = 5;
export const ERROR_KIND_BROKEN_PIPE: i32 = 6;
export const ERROR_KIND_CONNECTION_REFUSED: i32 = 7;
export const ERROR_KIND_CONNECTION_RESET: i32 = 8;
export const ERROR_KIND_TIMED_OUT: i32 = 9;
export const ERROR_KIND_UNSUPPORTED: i32 = 10;
export const ERROR_KIND_UNEXPECTED_EOF: i32 = 11;
export const ERROR_KIND_OUT_OF_BOUNDS: i32 = 12;
export const ERROR_KIND_INVALID_DESCRIPTOR: i32 = 13;
export const ERROR_KIND_OTHER: i32 = 14;

// `kind` is a portable `ERROR_KIND_*`; `code` is the raw platform errno (0 when not from the OS).
export struct Error {
  kind: i32;
  code: i32;

  new(kind: i32, code: i32): Error {
    this.kind = kind;
    this.code = code;
  }

  // Maps a positive WASI errno to a portable kind.
  fromErrno(errno: i32): Error {
    let kind = ERROR_KIND_OTHER;
    if (errno == 44) kind = ERROR_KIND_NOT_FOUND;
    else if (errno == 2 || errno == 63) kind = ERROR_KIND_PERMISSION_DENIED;
    else if (errno == 20) kind = ERROR_KIND_ALREADY_EXISTS;
    else if (errno == 28) kind = ERROR_KIND_INVALID_INPUT;
    else if (errno == 6) kind = ERROR_KIND_WOULD_BLOCK;
    else if (errno == 64) kind = ERROR_KIND_BROKEN_PIPE;
    else if (errno == 14) kind = ERROR_KIND_CONNECTION_REFUSED;
    else if (errno == 15) kind = ERROR_KIND_CONNECTION_RESET;
    else if (errno == 73) kind = ERROR_KIND_TIMED_OUT;
    else if (errno == 52 || errno == 58) kind = ERROR_KIND_UNSUPPORTED;
    else if (errno == 8) kind = ERROR_KIND_INVALID_DESCRIPTOR;
    return Error.new(kind, errno);
  }

  // PAL functions return `-errno`; this accepts that convention.
  fromNegativeErrno(negativeErrno: i32): Error {
    return Error.fromErrno(-negativeErrno);
  }

  describe(): u8* {
    let k = this.kind;
    if (k == ERROR_KIND_NOT_FOUND) return "not found" as u8*;
    if (k == ERROR_KIND_PERMISSION_DENIED) return "permission denied" as u8*;
    if (k == ERROR_KIND_ALREADY_EXISTS) return "already exists" as u8*;
    if (k == ERROR_KIND_INVALID_INPUT) return "invalid input" as u8*;
    if (k == ERROR_KIND_WOULD_BLOCK) return "operation would block" as u8*;
    if (k == ERROR_KIND_BROKEN_PIPE) return "broken pipe" as u8*;
    if (k == ERROR_KIND_CONNECTION_REFUSED) return "connection refused" as u8*;
    if (k == ERROR_KIND_CONNECTION_RESET) return "connection reset" as u8*;
    if (k == ERROR_KIND_TIMED_OUT) return "timed out" as u8*;
    if (k == ERROR_KIND_UNSUPPORTED) return "unsupported" as u8*;
    if (k == ERROR_KIND_UNEXPECTED_EOF) return "unexpected end of stream" as u8*;
    if (k == ERROR_KIND_OUT_OF_BOUNDS) return "out of bounds" as u8*;
    if (k == ERROR_KIND_INVALID_DESCRIPTOR) return "invalid descriptor" as u8*;
    if (k == ERROR_KIND_NONE) return "no error" as u8*;
    return "other error" as u8*;
  }
}
