// SPDX-License-Identifier: AGPL-3.0-or-later
// TCP streams and listeners over WASI sockets (`throws Error`).
import { Error, ERROR_KIND_UNSUPPORTED } from "@modelscript/std/core/error";
import { SHUTDOWN_BOTH, acceptConnection, receiveSocket, sendSocket, shutdownSocket } from "@modelscript/std/sys/pal/wasi-net";
import { Descriptor, INVALID_DESCRIPTOR, closeDescriptor } from "@modelscript/std/sys/pal";
import { InputStream, OutputStream } from "@modelscript/std/io/stream";
import { SocketAddress } from "@modelscript/std/net/address";

export class TcpStream implements InputStream, OutputStream {
  private descriptor: Descriptor;

  constructor(descriptor: Descriptor) {
    this.descriptor = descriptor;
  }

  destructor() {
    if ((this.descriptor as i32) >= 0) {
      shutdownSocket(this.descriptor as i32, SHUTDOWN_BOTH);
      closeDescriptor(this.descriptor as i32);
      this.descriptor = INVALID_DESCRIPTOR;
    }
  }

  static connect(address: SocketAddress): TcpStream throws Error {
    throw Error.new(ERROR_KIND_UNSUPPORTED, 0);
  }

  read(buffer: u8*, len: usize): i32 throws Error {
    let n = receiveSocket(this.descriptor as i32, buffer as usize, len);
    if (n < 0) throw Error.fromNegativeErrno(n);
    return n;
  }

  write(data: u8*, len: usize): i32 throws Error {
    let n = sendSocket(this.descriptor as i32, data as usize, len);
    if (n < 0) throw Error.fromNegativeErrno(n);
    return n;
  }

  flush(): void throws Error {}

  shutdown(how: i32): void throws Error {
    let n = shutdownSocket(this.descriptor as i32, how);
    if (n < 0) throw Error.fromNegativeErrno(n);
  }

  close(): void throws Error {
    if ((this.descriptor as i32) < 0) return;
    let fd = this.descriptor as i32;
    this.descriptor = INVALID_DESCRIPTOR;
    shutdownSocket(fd, SHUTDOWN_BOTH);
    let n = closeDescriptor(fd);
    if (n < 0) throw Error.fromNegativeErrno(n);
  }
}

export class TcpListener {
  private descriptor: Descriptor;

  constructor(descriptor: Descriptor) {
    this.descriptor = descriptor;
  }

  static fromPreopened(descriptor: Descriptor): TcpListener {
    return new TcpListener(descriptor);
  }

  destructor() {
    if ((this.descriptor as i32) >= 0) {
      closeDescriptor(this.descriptor as i32);
      this.descriptor = INVALID_DESCRIPTOR;
    }
  }

  static bind(address: SocketAddress): TcpListener throws Error {
    throw Error.new(ERROR_KIND_UNSUPPORTED, 0);
  }

  accept(): TcpStream throws Error {
    let fd = acceptConnection(this.descriptor as i32);
    if (fd < 0) throw Error.fromNegativeErrno(fd);
    return new TcpStream(fd as Descriptor);
  }

  close(): void throws Error {
    if ((this.descriptor as i32) < 0) return;
    let fd = this.descriptor as i32;
    this.descriptor = INVALID_DESCRIPTOR;
    let n = closeDescriptor(fd);
    if (n < 0) throw Error.fromNegativeErrno(n);
  }
}
