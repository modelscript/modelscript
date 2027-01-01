// SPDX-License-Identifier: AGPL-3.0-or-later
// TCP streams and listeners over WASI sockets (`throws Error`).
import { ThrowingCloseable } from "@modelscript/std/core/throwing-closeable";
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { ShutdownHow, acceptConnection, bindTcp, connectTcp, getSocketLocalPort, receiveSocket, sendSocket, shutdownSocket } from "@modelscript/std/sys/pal/net";
import { Descriptor, INVALID_DESCRIPTOR, closeDescriptor } from "@modelscript/std/sys/pal";
import { InputStream, OutputStream } from "@modelscript/std/io/stream";
import { SocketAddress } from "@modelscript/std/net/address";
import { INTEREST_READ, INTEREST_WRITE, Reactor, Waker } from "@modelscript/std/sync";
import { POLL_READ, POLL_WRITE, pollFdReadiness } from "@modelscript/std/sys/pal/poll";

export class TcpStream implements InputStream, OutputStream, ThrowingCloseable {
  private descriptor: Descriptor;

  constructor(descriptor: Descriptor) {
    this.descriptor = descriptor;
  }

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

  fd(): i32 {
    return this.descriptor as i32;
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
    shutdownSocket(fd, ShutdownHow.Both);
    let n = closeDescriptor(fd);
    if (n < 0) throw Error.fromNegativeErrno(n);
  }
}

export class TcpListener implements ThrowingCloseable {
  private descriptor: Descriptor;

  constructor(descriptor: Descriptor) {
    this.descriptor = descriptor;
  }

  static fromPreopened(descriptor: Descriptor): TcpListener {
    return new TcpListener(descriptor);
  }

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

  fd(): i32 {
    return this.descriptor as i32;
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

// Reactor-integrated TCP stream supporting readiness interest registration and bounded-timeout I/O.
export class AsyncTcpStream {
  stream: TcpStream;
  reactor: Reactor;

  constructor(stream: TcpStream, reactor: Reactor) {
    this.stream = stream;
    this.reactor = reactor;
  }

  rawFd(): i32 {
    return this.stream.fd();
  }

  registerRead(waker: Waker): u32 {
    return this.reactor.registerInterest(this.stream.fd(), INTEREST_READ, waker);
  }

  registerWrite(waker: Waker): u32 {
    return this.reactor.registerInterest(this.stream.fd(), INTEREST_WRITE, waker);
  }

  cancelInterest(id: u32): void {
    this.reactor.cancelInterest(id);
  }

  readWithTimeout(buf: u8*, len: usize, timeoutMs: i32): i32 throws Error {
    if (timeoutMs > 0) {
      let ready = pollFdReadiness(this.stream.fd(), POLL_READ, (timeoutMs as u64) * (1000000 as u64));
      if (ready == 0) {
        throw Error.withMessage(ErrorKind.TimedOut, 73, "tcp: read timed out");
      }
      if (ready < 0) {
        throw Error.fromNegativeErrno(ready);
      }
    }
    return this.stream.read(buf, len);
  }

  writeWithTimeout(data: u8*, len: usize, timeoutMs: i32): i32 throws Error {
    if (timeoutMs > 0) {
      let ready = pollFdReadiness(this.stream.fd(), POLL_WRITE, (timeoutMs as u64) * (1000000 as u64));
      if (ready == 0) {
        throw Error.withMessage(ErrorKind.TimedOut, 73, "tcp: write timed out");
      }
      if (ready < 0) {
        throw Error.fromNegativeErrno(ready);
      }
    }
    return this.stream.write(data, len);
  }

  close(): void throws Error {
    this.stream.close();
  }
}

// Reactor-integrated TCP listener supporting readiness interest registration and timed accepts.
export class AsyncTcpListener {
  listener: TcpListener;
  reactor: Reactor;

  constructor(listener: TcpListener, reactor: Reactor) {
    this.listener = listener;
    this.reactor = reactor;
  }

  rawFd(): i32 {
    return this.listener.fd();
  }

  registerAccept(waker: Waker): u32 {
    return this.reactor.registerInterest(this.listener.fd(), INTEREST_READ, waker);
  }

  cancelInterest(id: u32): void {
    this.reactor.cancelInterest(id);
  }

  acceptWithTimeout(timeoutMs: i32): TcpStream throws Error {
    if (timeoutMs > 0) {
      let ready = pollFdReadiness(this.listener.fd(), POLL_READ, (timeoutMs as u64) * (1000000 as u64));
      if (ready == 0) {
        throw Error.withMessage(ErrorKind.TimedOut, 73, "tcp: accept timed out");
      }
      if (ready < 0) {
        throw Error.fromNegativeErrno(ready);
      }
    }
    return this.listener.accept();
  }

  close(): void throws Error {
    this.listener.close();
  }
}
