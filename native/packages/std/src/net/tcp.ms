// SPDX-License-Identifier: AGPL-3.0-or-later
// TCP streams and listeners over WASI sockets (`throws Error`).
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { ShutdownHow, acceptConnection, bindTcp, connectTcp, getSocketLocalPort, receiveSocket, sendSocket, shutdownSocket } from "@modelscript/std/sys/pal/wasi-net";
import { Descriptor, INVALID_DESCRIPTOR, closeDescriptor } from "@modelscript/std/sys/pal";
import { InputStream, OutputStream } from "@modelscript/std/io/stream";
import { SocketAddress } from "@modelscript/std/net/address";

@resource
export class TcpStream implements InputStream, OutputStream {
  private descriptor: Descriptor;

  constructor(descriptor: Descriptor) {
    this.descriptor = descriptor;
  }

  @closes("default")
  dispose(): void {
    if ((this.descriptor as i32) >= 0) {
      shutdownSocket(this.descriptor as i32, ShutdownHow.Both);
      closeDescriptor(this.descriptor as i32);
      this.descriptor = INVALID_DESCRIPTOR;
    }
  }

  static connect(address: SocketAddress): TcpStream throws Error {
    let fd = connectTcp(address.address, address.port);
    if (fd < 0) throw Error.fromNegativeErrno(fd);
    return new TcpStream(fd as Descriptor);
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

  @closes
  close(): void throws Error {
    if ((this.descriptor as i32) < 0) return;
    let fd = this.descriptor as i32;
    this.descriptor = INVALID_DESCRIPTOR;
    shutdownSocket(fd, ShutdownHow.Both);
    let n = closeDescriptor(fd);
    if (n < 0) throw Error.fromNegativeErrno(n);
  }
}

@resource
export class TcpListener {
  private descriptor: Descriptor;

  constructor(descriptor: Descriptor) {
    this.descriptor = descriptor;
  }

  static fromPreopened(descriptor: Descriptor): TcpListener {
    return new TcpListener(descriptor);
  }

  @closes("default")
  dispose(): void {
    if ((this.descriptor as i32) >= 0) {
      closeDescriptor(this.descriptor as i32);
      this.descriptor = INVALID_DESCRIPTOR;
    }
  }

  static bind(address: SocketAddress): TcpListener throws Error {
    let fd = bindTcp(address.address, address.port, 128);
    if (fd < 0) throw Error.fromNegativeErrno(fd);
    return new TcpListener(fd as Descriptor);
  }

  localPort(): i32 throws Error {
    let port = getSocketLocalPort(this.descriptor as i32);
    if (port < 0) throw Error.fromNegativeErrno(port);
    return port;
  }

  accept(): TcpStream throws Error {
    let fd = acceptConnection(this.descriptor as i32);
    if (fd < 0) throw Error.fromNegativeErrno(fd);
    return new TcpStream(fd as Descriptor);
  }

  @closes
  close(): void throws Error {
    if ((this.descriptor as i32) < 0) return;
    let fd = this.descriptor as i32;
    this.descriptor = INVALID_DESCRIPTOR;
    let n = closeDescriptor(fd);
    if (n < 0) throw Error.fromNegativeErrno(n);
  }
}
