// SPDX-License-Identifier: AGPL-3.0-or-later
// UDP datagram socket (`UdpSocket`). WASI Preview 1 has no UDP socket creation; `bind` reports
// `ERROR_KIND_UNSUPPORTED` on this target (implemented as the portable API contract for WASI Preview 2 / native OS PALs).
import { Error, ERROR_KIND_UNSUPPORTED } from "@modelscript/std/core/error";
import { Descriptor, INVALID_DESCRIPTOR, closeDescriptor } from "@modelscript/std/sys/pal";
import { SocketAddress } from "@modelscript/std/net/address";

export class UdpSocket {
  private descriptor: Descriptor;

  constructor(descriptor: Descriptor) {
    this.descriptor = descriptor;
  }

  destructor() {
    if ((this.descriptor as i32) >= 0) {
      closeDescriptor(this.descriptor as i32);
      this.descriptor = INVALID_DESCRIPTOR;
    }
  }

  static bind(address: SocketAddress): UdpSocket throws Error {
    throw Error.new(ERROR_KIND_UNSUPPORTED, 0);
  }

  sendTo(data: u8*, len: usize, target: SocketAddress): i32 throws Error {
    throw Error.new(ERROR_KIND_UNSUPPORTED, 0);
  }

  receiveFrom(buffer: u8*, len: usize): i32 throws Error {
    throw Error.new(ERROR_KIND_UNSUPPORTED, 0);
  }

  close(): void throws Error {
    if ((this.descriptor as i32) < 0) return;
    let fd = this.descriptor as i32;
    this.descriptor = INVALID_DESCRIPTOR;
    let n = closeDescriptor(fd);
    if (n < 0) throw Error.fromNegativeErrno(n);
  }
}
