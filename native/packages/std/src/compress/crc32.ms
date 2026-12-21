// SPDX-License-Identifier: AGPL-3.0-or-later
// IEEE 802.3 CRC-32 checksum (`@modelscript/std/compress/crc32`).
import { alloc } from "@modelscript/std/mem/arena";
import { String } from "@modelscript/std/text/string";

const CRC32_POLY: u32 = 0xEDB88320 as u32;

let gCrc32Table: u32* = 0 as u32*;

function getCrc32Table(): u32* {
  if ((gCrc32Table as usize) != 0) return gCrc32Table;
  let table: u32* = 0 as u32*;
  unsafe {
    table = alloc(1024) as u32*;
  }
  for (let n: i32 = 0; n < 256; n += 1) {
    let c = n as u32;
    for (let k = 0; k < 8; k += 1) {
      if ((c & (1 as u32)) != (0 as u32)) {
        c = (c >> (1 as u32)) ^ CRC32_POLY;
      } else {
        c = c >> (1 as u32);
      }
    }
    unsafe {
      table[n] = c;
    }
  }
  gCrc32Table = table;
  return table;
}

// Stateful IEEE 802.3 CRC-32 hasher.
export class Crc32 {
  private state: u32;

  constructor() {
    this.state = 0xFFFFFFFF as u32;
  }

  reset(): void {
    this.state = 0xFFFFFFFF as u32;
  }

  update(data: u8*, len: isize): void {
    if ((data as usize) == 0 || len <= 0) return;
    let crc = this.state;
    if (len < 32) {
      for (let i: isize = 0; i < len; i += 1) {
        unsafe {
          crc = crc ^ (data[i] as u32);
        }
        for (let b = 0; b < 8; b += 1) {
          if ((crc & (1 as u32)) != (0 as u32)) {
            crc = (crc >> (1 as u32)) ^ CRC32_POLY;
          } else {
            crc = crc >> (1 as u32);
          }
        }
      }
      this.state = crc;
      return;
    }

    let table = getCrc32Table();
    for (let i: isize = 0; i < len; i += 1) {
      unsafe {
        let idx = ((crc ^ (data[i] as u32)) & (255 as u32)) as isize;
        crc = table[idx] ^ (crc >> (8 as u32));
      }
    }
    this.state = crc;
  }

  updateView(v: String): void {
    this.update(v.data, v.len);
  }

  finish(): u32 {
    return this.state ^ (0xFFFFFFFF as u32);
  }
}

// IEEE 802.3 CRC-32 checksum.
export function crc32(data: u8*, len: isize): u32 {
  if ((data as usize) == 0 || len <= 0) return 0 as u32;
  let crc = new Crc32();
  crc.update(data, len);
  return crc.finish();
}

export function crc32View(v: String): u32 {
  return crc32(v.data, v.len);
}
