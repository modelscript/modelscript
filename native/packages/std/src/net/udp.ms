// SPDX-License-Identifier: AGPL-3.0-or-later
// UDP datagram socket (`UdpSocket`). Uses the portable socket PAL (`ms_net_udp_*`): real POSIX
// datagram sockets on hosted C23; `ErrorKind.Unsupported` on WASI Preview 1 / freestanding targets.
import { ThrowingCloseable } from "@modelscript/std/core/throwing-closeable";
import { Error } from "@modelscript/std/core/error";
import { Descriptor, INVALID_DESCRIPTOR, closeDescriptor } from "@modelscript/std/sys/pal";
import { bindUdp, getSocketLocalPort, receiveUdpFrom, sendUdpTo } from "@modelscript/std/sys/pal/net";
import { SocketAddress } from "@modelscript/std/net/address";

export class UdpSocket implements ThrowingCloseable {
  private descriptor: Descriptor;

  constructor(descriptor: Descriptor) {
    this.descriptor = descriptor;
  }

  dispose(): void {
    if ((this.descriptor as i32) >= 0) {
      closeDescriptor(this.descriptor as i32);
      this.descriptor = INVALID_DESCRIPTOR;
    }
  }

  static bind(address: SocketAddress): UdpSocket throws Error {
    let fd = bindUdp(address.address, address.port);
    if (fd < 0) throw Error.fromNegativeErrno(fd);
    return new UdpSocket(fd as Descriptor);
  }

  localPort(): i32 throws Error {
    let port = getSocketLocalPort(this.descriptor as i32);
    if (port < 0) throw Error.fromNegativeErrno(port);
    return port;
  }

  sendTo(data: u8*, len: usize, target: SocketAddress): i32 throws Error {
    let n = sendUdpTo(this.descriptor as i32, data as usize, len, target.address, target.port);
    if (n < 0) throw Error.fromNegativeErrno(n);
    return n;
  }

  receiveFrom(buffer: u8*, len: usize): i32 throws Error {
    let n = receiveUdpFrom(this.descriptor as i32, buffer as usize, len, 0, 0);
    if (n < 0) throw Error.fromNegativeErrno(n);
    return n;
  }

  close(): void throws Error {
    if ((this.descriptor as i32) < 0) return;
    let fd = this.descriptor as i32;
    this.descriptor = INVALID_DESCRIPTOR;
    let n = closeDescriptor(fd);
    if (n < 0) throw Error.fromNegativeErrno(n);
  }
}
