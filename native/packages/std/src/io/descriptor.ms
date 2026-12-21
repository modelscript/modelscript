// SPDX-License-Identifier: AGPL-3.0-or-later
// Streams over host descriptors: standard input / output / error and any PAL file descriptor.
import { Error } from "@modelscript/std/core/error";
import {
  Descriptor,
  INVALID_DESCRIPTOR,
  STDERR_DESCRIPTOR,
  STDIN_DESCRIPTOR,
  STDOUT_DESCRIPTOR,
  closeDescriptor,
  readDescriptor,
  writeDescriptor
} from "@modelscript/std/sys/pal";
import { InputStream, OutputStream } from "@modelscript/std/io/stream";

export class DescriptorInputStream implements InputStream {
  private descriptor: Descriptor;

  constructor(descriptor: Descriptor) {
    this.descriptor = descriptor;
  }

  static stdin(): DescriptorInputStream {
    return new DescriptorInputStream(STDIN_DESCRIPTOR as Descriptor);
  }

  read(buffer: u8*, len: usize): i32 throws Error {
    let n = readDescriptor(this.descriptor as i32, buffer as usize, len);
    if (n < 0) throw Error.fromNegativeErrno(n);
    return n;
  }

  close(): void throws Error {
    if (this.descriptor == INVALID_DESCRIPTOR) return;
    let fd = this.descriptor as i32;
    this.descriptor = INVALID_DESCRIPTOR;
    let n = closeDescriptor(fd);
    if (n < 0) throw Error.fromNegativeErrno(n);
  }
}

export class DescriptorOutputStream implements OutputStream {
  private descriptor: Descriptor;

  constructor(descriptor: Descriptor) {
    this.descriptor = descriptor;
  }

  static stdout(): DescriptorOutputStream {
    return new DescriptorOutputStream(STDOUT_DESCRIPTOR as Descriptor);
  }

  static stderr(): DescriptorOutputStream {
    return new DescriptorOutputStream(STDERR_DESCRIPTOR as Descriptor);
  }

  write(data: u8*, len: usize): i32 throws Error {
    let n = writeDescriptor(this.descriptor as i32, data as usize, len);
    if (n < 0) throw Error.fromNegativeErrno(n);
    return n;
  }

  flush(): void throws Error {}

  close(): void throws Error {
    if (this.descriptor == INVALID_DESCRIPTOR) return;
    let fd = this.descriptor as i32;
    this.descriptor = INVALID_DESCRIPTOR;
    let n = closeDescriptor(fd);
    if (n < 0) throw Error.fromNegativeErrno(n);
  }
}

export function stdin(): DescriptorInputStream {
  return new DescriptorInputStream(STDIN_DESCRIPTOR as Descriptor);
}
