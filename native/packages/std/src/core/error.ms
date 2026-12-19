// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable error value used with `throws Error` across the io / fs / net / str / sys APIs.
import { Eq } from "@modelscript/std/core/ops";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { StringView } from "@modelscript/std/text/string-view";

export enum ErrorKind {
  None = 0,
  NotFound = 1,
  PermissionDenied = 2,
  AlreadyExists = 3,
  InvalidInput = 4,
  WouldBlock = 5,
  BrokenPipe = 6,
  ConnectionRefused = 7,
  ConnectionReset = 8,
  TimedOut = 9,
  Unsupported = 10,
  UnexpectedEof = 11,
  OutOfBounds = 12,
  InvalidDescriptor = 13,
  Other = 14,
}

// Deprecated compatibility aliases for external callers; prefer `ErrorKind.*`.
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

// Boxed cause chain node allocated in the arena only when `Error.withCause` is called.
// Storing a reference-class link avoids the value-struct `boxCloneHead`/`cloneHead`
// ordering limitation for self-referential `Error?` fields while keeping `Error`
// fixed-size and allocation-free for `Error.new` / `Error.withMessage`.
class ErrorCause {
  kind: i32;
  code: i32;
  message: StringView;
  cause: ErrorCause?;

  constructor(kind: i32, code: i32, message: StringView, cause: ErrorCause?) {
    this.kind = kind;
    this.code = code;
    this.message = message;
    this.cause = cause;
  }
}

// `kind` is a portable `ErrorKind` value; `code` is the raw platform errno (0 when not from the OS).
// `message` holds optional human-readable context (empty view when constructed via `Error.new`).
// `cause` holds an optional wrapped root-cause error (null unless created via `Error.withCause`).
export struct Error implements Eq<Error> {
  kind: i32;
  code: i32;
  message: StringView;
  cause: ErrorCause?;

  new(kind: i32, code: i32): Error {
    this.kind = kind;
    this.code = code;
    this.message = StringView.new(0, 0);
    this.cause = null;
  }

  static withMessage(kind: i32, code: i32, message: StringView): Error {
    let e = Error.new(kind, code);
    e.message = message;
    return e;
  }

  static withCause(kind: i32, code: i32, message: StringView, cause: Error): Error {
    let e = Error.new(kind, code);
    e.message = message;
    e.cause = new ErrorCause(cause.kind, cause.code, cause.message, cause.cause);
    return e;
  }

  hasMessage(): bool {
    return !this.message.isEmpty();
  }

  hasCause(): bool {
    return this.cause != null;
  }

  causeError(): Error? {
    let c = this.cause;
    if (c == null) return null;
    let e = Error.new(c.kind, c.code);
    e.message = c.message;
    e.cause = c.cause;
    return e;
  }

  getCause(): Error? {
    return this.causeError();
  }

  equals(other: Error): bool {
    return this.kind == other.kind && this.code == other.code;
  }

  // Maps a positive WASI errno to a portable kind.
  static fromErrno(errno: i32): Error {
    let kind: i32 = ErrorKind.Other;
    if (errno == 44) kind = ErrorKind.NotFound;
    else if (errno == 2 || errno == 63) kind = ErrorKind.PermissionDenied;
    else if (errno == 20) kind = ErrorKind.AlreadyExists;
    else if (errno == 28) kind = ErrorKind.InvalidInput;
    else if (errno == 6) kind = ErrorKind.WouldBlock;
    else if (errno == 64) kind = ErrorKind.BrokenPipe;
    else if (errno == 14) kind = ErrorKind.ConnectionRefused;
    else if (errno == 15) kind = ErrorKind.ConnectionReset;
    else if (errno == 73) kind = ErrorKind.TimedOut;
    else if (errno == 52 || errno == 58) kind = ErrorKind.Unsupported;
    else if (errno == 8) kind = ErrorKind.InvalidDescriptor;
    return Error.new(kind, errno);
  }

  // PAL functions return `-errno`; this accepts that convention.
  static fromNegativeErrno(negativeErrno: i32): Error {
    return Error.fromErrno(-negativeErrno);
  }

  static describeKind(k: i32): StringView {
    if (k == ErrorKind.NotFound) return StringView.new("not found" as usize, 9);
    if (k == ErrorKind.PermissionDenied) return StringView.new("permission denied" as usize, 17);
    if (k == ErrorKind.AlreadyExists) return StringView.new("already exists" as usize, 14);
    if (k == ErrorKind.InvalidInput) return StringView.new("invalid input" as usize, 13);
    if (k == ErrorKind.WouldBlock) return StringView.new("operation would block" as usize, 21);
    if (k == ErrorKind.BrokenPipe) return StringView.new("broken pipe" as usize, 11);
    if (k == ErrorKind.ConnectionRefused) return StringView.new("connection refused" as usize, 18);
    if (k == ErrorKind.ConnectionReset) return StringView.new("connection reset" as usize, 16);
    if (k == ErrorKind.TimedOut) return StringView.new("timed out" as usize, 9);
    if (k == ErrorKind.Unsupported) return StringView.new("unsupported" as usize, 11);
    if (k == ErrorKind.UnexpectedEof) return StringView.new("unexpected end of stream" as usize, 24);
    if (k == ErrorKind.OutOfBounds) return StringView.new("out of bounds" as usize, 13);
    if (k == ErrorKind.InvalidDescriptor) return StringView.new("invalid descriptor" as usize, 18);
    if (k == ErrorKind.None) return StringView.new("no error" as usize, 8);
    return StringView.new("other error" as usize, 11);
  }

  describe(): StringView {
    if (!this.message.isEmpty()) return this.message;
    return Error.describeKind(this.kind);
  }

  causeChain(): StringView {
    let b = new ByteBuffer(64);
    b.writeView(this.describe());
    let cur = this.cause;
    let depth = 0;
    while (cur != null && depth < 64) {
      b.writeString(" <- " as u8*);
      if (!cur.message.isEmpty()) {
        b.writeView(cur.message);
      } else {
        b.writeView(Error.describeKind(cur.kind));
      }
      cur = cur.cause;
      depth += 1;
    }
    return b.toView();
  }

  toString(): StringView {
    return this.describe();
  }

  describeCString(): u8* {
    let k = this.kind;
    if (k == ErrorKind.NotFound) return "not found" as u8*;
    if (k == ErrorKind.PermissionDenied) return "permission denied" as u8*;
    if (k == ErrorKind.AlreadyExists) return "already exists" as u8*;
    if (k == ErrorKind.InvalidInput) return "invalid input" as u8*;
    if (k == ErrorKind.WouldBlock) return "operation would block" as u8*;
    if (k == ErrorKind.BrokenPipe) return "broken pipe" as u8*;
    if (k == ErrorKind.ConnectionRefused) return "connection refused" as u8*;
    if (k == ErrorKind.ConnectionReset) return "connection reset" as u8*;
    if (k == ErrorKind.TimedOut) return "timed out" as u8*;
    if (k == ErrorKind.Unsupported) return "unsupported" as u8*;
    if (k == ErrorKind.UnexpectedEof) return "unexpected end of stream" as u8*;
    if (k == ErrorKind.OutOfBounds) return "out of bounds" as u8*;
    if (k == ErrorKind.InvalidDescriptor) return "invalid descriptor" as u8*;
    if (k == ErrorKind.None) return "no error" as u8*;
    return "other error" as u8*;
  }
}
