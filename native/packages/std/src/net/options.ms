// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable socket configuration value object (`@modelscript/std/net/options`).
export struct SocketOptions {
  readTimeoutMs: i32;
  writeTimeoutMs: i32;
  noDelay: bool;
  reuseAddr: bool;
  nonBlocking: bool;

  static defaults(): SocketOptions {
    return SocketOptions {
      readTimeoutMs: 0,
      writeTimeoutMs: 0,
      noDelay: false,
      reuseAddr: false,
      nonBlocking: false,
    };
  }

  withReadTimeoutMs(ms: i32): SocketOptions {
    return SocketOptions {
      readTimeoutMs: ms if ms > 0 else 0,
      writeTimeoutMs: this.writeTimeoutMs,
      noDelay: this.noDelay,
      reuseAddr: this.reuseAddr,
      nonBlocking: this.nonBlocking,
    };
  }

  withWriteTimeoutMs(ms: i32): SocketOptions {
    return SocketOptions {
      readTimeoutMs: this.readTimeoutMs,
      writeTimeoutMs: ms if ms > 0 else 0,
      noDelay: this.noDelay,
      reuseAddr: this.reuseAddr,
      nonBlocking: this.nonBlocking,
    };
  }

  withNoDelay(enabled: bool): SocketOptions {
    return SocketOptions {
      readTimeoutMs: this.readTimeoutMs,
      writeTimeoutMs: this.writeTimeoutMs,
      noDelay: enabled,
      reuseAddr: this.reuseAddr,
      nonBlocking: this.nonBlocking,
    };
  }

  withReuseAddr(enabled: bool): SocketOptions {
    return SocketOptions {
      readTimeoutMs: this.readTimeoutMs,
      writeTimeoutMs: this.writeTimeoutMs,
      noDelay: this.noDelay,
      reuseAddr: enabled,
      nonBlocking: this.nonBlocking,
    };
  }

  withNonBlocking(enabled: bool): SocketOptions {
    return SocketOptions {
      readTimeoutMs: this.readTimeoutMs,
      writeTimeoutMs: this.writeTimeoutMs,
      noDelay: this.noDelay,
      reuseAddr: this.reuseAddr,
      nonBlocking: enabled,
    };
  }
}
