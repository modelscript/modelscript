// SPDX-License-Identifier: AGPL-3.0-or-later

@packed
struct Ipv4Hdr {
  verIhl: u8 {
    ihl: u8[0..4];
    version: u8[4..8];
  };
  tos: u8;
  totalLen: u16;
}

struct CtrlWord {
  raw: u32 {
    en: bit[0];
    mode: u8[1..4];
    code: u16[8..24];
  };
}

export function test_struct_bitfields(): i32 {
  if (sizeof(Ipv4Hdr) != 4) return 1;
  let hdr = Ipv4Hdr { verIhl: 0u8, tos: 0u8, totalLen: 60u16 };
  hdr.setihl(5u8);
  hdr.setversion(4u8);
  if (hdr.ihl() != 5u8) return 2;
  if (hdr.version() != 4u8) return 3;
  if (hdr.verIhl != 0x45u8) return 4;

  let cw = CtrlWord { raw: 0u32 };
  cw.seten(1u32);
  cw.setmode(5u32);
  cw.setcode(0xbeefu32);
  if (cw.en() != 1u32) return 5;
  if (cw.mode() != 5u32) return 6;
  if (cw.code() != 0xbeefu32) return 7;
  let expected: u32 = (0xbeefu32 << 8u32) | (5u32 << 1u32) | 1u32;
  if (cw.raw != expected) return 8;

  return 0;
}
