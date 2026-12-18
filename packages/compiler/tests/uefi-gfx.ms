// SPDX-License-Identifier: AGPL-3.0-or-later
// UEFI x86-64 GOP Framebuffer Graphics + Text Demo in pure ModelScript.
@external("uefi", "uefi_print")
declare function uefi_print(sysTable: usize, s: usize, len: i32): void;

@external("uefi", "uefi_gop_init")
declare function uefi_gop_init(sysTable: usize, outInfo: ptr<i64>): i32;

function fillRect(
  fb: ptr<i32>,
  stride: i32,
  x0: i32,
  y0: i32,
  w: i32,
  h: i32,
  color: i32
): void {
  for (let y: i32 = y0; y < y0 + h; y++) {
    let row: i32 = y * stride;
    for (let x: i32 = x0; x < x0 + w; x++) {
      fb[row + x] = color;
    }
  }
}

export function main(imageHandle: usize, systemTable: usize): i32 {
  let info: ptr<i64> = [0, 0, 0, 0];
  let rc: i32 = uefi_gop_init(systemTable, info);
  if (rc != 0) {
    uefi_print(systemTable, "GOP init failed\n", 16);
    return 1;
  }

  let fb: ptr<i32> = (info[0] as usize) as ptr<i32>;
  let w: i32 = info[1] as i32;
  let h: i32 = info[2] as i32;
  let stride: i32 = info[3] as i32;

  // Background + centered ModelScript badge
  fillRect(fb, stride, 0, 0, w, h, 0x001E293B);
  fillRect(fb, stride, 100, 100, 320, 180, 0x00FACC15);
  fillRect(fb, stride, 108, 108, 304, 164, 0x0038BDF8);

  uefi_print(systemTable, "UEFI GOP Graphics Ready!\n", 25);
  let spin: i32 = 0;
  while (spin < 200000000) {
    spin++;
  }
  return 0;
}
