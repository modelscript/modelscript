// SPDX-License-Identifier: AGPL-3.0-or-later
// NES PPU Console BSP: uploads an 8x8 ASCII font to CHR-RAM ($0000),
// initializes palette & nametable 0 ($2000), and writes stdout characters to the screen.

const NES_COLS: i32 = 32;
const NES_ROWS: i32 = 30;
const NES_START_COL: i32 = 2;
const NES_START_ROW: i32 = 2;

// Mutable state in Zero-Page ($0004..$0006, below zpBase $10/$20) so it is writable RAM on both NES ROM and 6502-sim.
const NES_RAM_READY: i32 = 0x0004;
const NES_RAM_COL: i32 = 0x0005;
const NES_RAM_ROW: i32 = 0x0006;

// 8x8 1bpp bitmap font for ASCII 0x20..0x7E (95 chars x 8 bytes = 1520 hex chars).
// Each character is expanded to 2bpp NES CHR-RAM (plane 0 = glyph, plane 1 = 0x00)
// at tile index == ASCII code, so nametable bytes directly match ASCII.
function nesFontHex(): ptr<u8> {
  return "0000000000000000183C3C181800180066662400000000006C6CFE6CFE6C6C00183E603C067C180000C6CC183066C600386C3876DCCC760018183000000000000C18303030180C0030180C0C0C18300000663CFF3C6600000018187E1818000000000000001818300000007E000000000000000000181800060C183060C080007CC6CEDEF6E67C001838181818187E007CC6061C3060FE007CC6063C06C67C001C3C6CCCFE0C0C00FEC0FC0606C67C003C60C0FCC6C67C00FE060C18303030007CC6C67CC6C67C007CC6C67E060C7800001818000018180000181800001818300C18306030180C0000007E007E00000030180C060C1830007CC60C18180018007CC6DEDEDEC07C00386CC6C6FEC6C600FCC6C6FCC6C6FC007CC6C0C0C0C67C00F8CCC6C6C6CCF800FEC0C0F8C0C0FE00FEC0C0F8C0C0C0007CC6C0CEC6C67E00C6C6C6FEC6C6C6007E18181818187E001E060606C6C67C00C6CCD8F0D8CCC600C0C0C0C0C0C0FE00C6EEFEFED6C6C600C6E6F6FECECEC6007CC6C6C6C6C67C00FCC6C6FCC0C0C0007CC6C6C6D6DE7E06FCC6C6FCD8CCC6007CC6C07C06C67C00FE18181818181800C6C6C6C6C6C67C00C6C6C6C66C381000C6C6D6FEFEEEC600C66C38386CC6C600C6C66C3818181800FE060C183060FE003C30303030303C00C06030180C0602003C0C0C0C0C0C3C0010386CC60000000000000000000000FF30180C000000000000007C067EC67E00C0C0FCC6C6C6FC0000007CC6C0C67C0006067EC6C6C67E0000007CC6FEC07C001C36307C3030300000007EC6C67E067CC0C0FCC6C6C6C6001800381818183C0006000E0606C6C67CC0C0CCD8F0D8CC003818181818183C000000ECFED6C6C6000000FCC6C6C6C60000007CC6C6C67C000000FCC6C6FCC0C000007EC6C67E06060000DC666060600000007CC07C06FC0030307C3030361C000000C6C6C6C67E000000C6C66C3810000000C6C6D6FE6C000000C66C386CC6000000C6C67E060C78000000FE0C3860FE001C3030E030301C001818181818181800E030301C3030E00076DC000000000000" as ptr<u8>;
}

function hexNib(ch: i32): i32 {
  if (ch >= 48 && ch <= 57) return ch - 48;
  if (ch >= 65 && ch <= 70) return ch - 55;
  if (ch >= 97 && ch <= 102) return ch - 87;
  return 0;
}

export function ppuWaitVblankBounded(): void {
  // Bounded so it waits for VBlank on real NES PPU hardware (~60Hz, ~29,780 cycles/frame)
  // while remaining finite in headless 6502 simulators without a PPU.
  let spin: i32 = 0;
  while (((volatileLoad<u8>(0x2002) as i32) & 0x80) == 0 && spin < 4000) {
    spin += 1;
  }
}

export function ppuWaitVblank(): void {
  while (((volatileLoad<u8>(0x2002) as i32) & 0x80) == 0) {}
}

export function ppuSetAddr(addr: i32): void {
  let _dummy: u8 = volatileLoad<u8>(0x2002);
  volatileStore<u8>(0x2006, ((addr >> 8) & 0xFF) as u8);
  volatileStore<u8>(0x2006, (addr & 0xFF) as u8);
}

export function ppuWriteByte(val: i32): void {
  volatileStore<u8>(0x2007, val as u8);
}

export function ppuBeginBlank(): void {
  volatileStore<u8>(0x2000, 0 as u8);
  volatileStore<u8>(0x2001, 0 as u8);
  ppuWaitVblankBounded();
  ppuWaitVblankBounded();
}

export function ppuSetMask(mask: i32): void {
  volatileStore<u8>(0x2001, mask as u8);
}

export function ppuSetScrollFast(xLo: i32, ctrl: i32): void {
  let _dummy: u8 = volatileLoad<u8>(0x2002);
  volatileStore<u8>(0x2005, xLo as u8);
  volatileStore<u8>(0x2005, 0 as u8);
  volatileStore<u8>(0x2000, ctrl as u8);
}

export function nesOamDma(): void {
  volatileStore<u8>(0x4014, 0x02 as u8);
}

export function nesOamClear(): void {
  for (let i: i32 = 0; i < 256; i++) {
    store<u8>(0x0200 + i, 0xFE as u8);
  }
}

export function nesOamSetSprite(slot: i32, y: i32, tile: i32, attr: i32, x: i32): void {
  let base: i32 = 0x0200 + (slot << 2);
  store<u8>(base + 0, y as u8);
  store<u8>(base + 1, tile as u8);
  store<u8>(base + 2, attr as u8);
  store<u8>(base + 3, x as u8);
}

export function ppuFill(val: i32, count: i32): void {
  for (let i: i32 = 0; i < count; i++) {
    volatileStore<u8>(0x2007, val as u8);
  }
}

export function nesOamDrawPlayer(x: i32, y: i32, tileBase: i32, facingLeft: bool): void {
  let attr: u8 = (facingLeft ? 0x40 : 0x00) as u8;
  let f: i32 = facingLeft ? 1 : 0;
  let y2: u8 = (y + 8) as u8;
  let x2: u8 = (x + 8) as u8;
  let yu: u8 = y as u8;
  let xu: u8 = x as u8;
  store<u8>(0x0200, yu); store<u8>(0x0201, (tileBase + (0 ^ f)) as u8); store<u8>(0x0202, attr); store<u8>(0x0203, xu);
  store<u8>(0x0204, yu); store<u8>(0x0205, (tileBase + (1 ^ f)) as u8); store<u8>(0x0206, attr); store<u8>(0x0207, x2);
  store<u8>(0x0208, y2); store<u8>(0x0209, (tileBase + (2 ^ f)) as u8); store<u8>(0x020A, attr); store<u8>(0x020B, xu);
  store<u8>(0x020C, y2); store<u8>(0x020D, (tileBase + (3 ^ f)) as u8); store<u8>(0x020E, attr); store<u8>(0x020F, x2);
}

export function nesReadPad1(): i32 {
  volatileStore<u8>(0x4016, 1 as u8);
  volatileStore<u8>(0x4016, 0 as u8);
  let pad: i32 = 0;
  for (let i: i32 = 0; i < 8; i++) {
    pad = (pad << 1) | ((volatileLoad<u8>(0x4016) as i32) & 1);
  }
  return pad;
}

export function nesStageCol(r16: i32, r20: i32, r26: i32, r27: i32): void {
  store<u8>(0x0300, r16 as u8);
  store<u8>(0x0301, r16 as u8);
  store<u8>(0x0302, r20 as u8);
  store<u8>(0x0303, r20 as u8);
  store<u8>(0x0304, r26 as u8);
  store<u8>(0x0305, r27 as u8);
}

export function nesVblankFlush(ntHi: i32, ntLo: i32, scrollLo: i32, scrollCtrl: i32): void {
  if (ntHi >= 0) {
    // Skip OAM DMA (514 cycles) on the 1 column-flush frame so VBlank stays well under 2,273 cycles
    volatileStore<u8>(0x2000, 0x0C as u8);
    let _d0: u8 = volatileLoad<u8>(0x2002);
    volatileStore<u8>(0x2006, ntHi as u8);
    volatileStore<u8>(0x2006, ntLo as u8);
    volatileStore<u8>(0x2007, load<u8>(0x0300));
    volatileStore<u8>(0x2007, load<u8>(0x0300));
    volatileStore<u8>(0x2007, 0 as u8);
    volatileStore<u8>(0x2007, 0 as u8);
    volatileStore<u8>(0x2007, load<u8>(0x0302));
    volatileStore<u8>(0x2007, load<u8>(0x0302));
    volatileStore<u8>(0x2007, 0 as u8);
    volatileStore<u8>(0x2007, 0 as u8);
    volatileStore<u8>(0x2007, 0 as u8);
    volatileStore<u8>(0x2007, 0 as u8);
    volatileStore<u8>(0x2007, load<u8>(0x0304));
    volatileStore<u8>(0x2007, load<u8>(0x0305));
    volatileStore<u8>(0x2007, load<u8>(0x0305));
    volatileStore<u8>(0x2007, load<u8>(0x0305));
  } else {
    volatileStore<u8>(0x4014, 0x02 as u8);
  }
  let _d1: u8 = volatileLoad<u8>(0x2002);
  volatileStore<u8>(0x2005, scrollLo as u8);
  volatileStore<u8>(0x2005, 0 as u8);
  volatileStore<u8>(0x2000, scrollCtrl as u8);
}

export function nesUploadHexTiles(ppuStart: i32, hex: ptr<u8>, byteCount: i32): void {
  ppuSetAddr(ppuStart);
  let p: usize = hex as usize;
  let off: i32 = 0;
  for (let i: i32 = 0; i < byteCount; i++) {
    let hi: i32 = hexNib(load<u8>(p + (off as usize)) as i32);
    let lo: i32 = hexNib(load<u8>(p + ((off + 1) as usize)) as i32);
    volatileStore<u8>(0x2007, ((hi << 4) | lo) as u8);
    off += 2;
  }
}

function ppuResetScroll(): void {
  let _dummy: u8 = volatileLoad<u8>(0x2002);
  volatileStore<u8>(0x2005, 0 as u8);
  volatileStore<u8>(0x2005, 0 as u8);
  volatileStore<u8>(0x2000, 0x00 as u8);
}

export function nesPpuIsReady(): bool {
  return (load<u8>(NES_RAM_READY) as i32) != 0;
}

export function nesConsoleInit(): void {
  if (targetMode() != 4) return;

  // 1. Wait 2 VBlanks for PPU warmup and disable rendering
  volatileStore<u8>(0x2000, 0 as u8);
  volatileStore<u8>(0x2001, 0 as u8);
  ppuWaitVblankBounded();
  ppuWaitVblankBounded();

  // 2. Background palette first: black ($0F), white ($30), gray ($10), cyan ($2C)
  ppuSetAddr(0x3F00);
  volatileStore<u8>(0x2007, 0x0F as u8);
  volatileStore<u8>(0x2007, 0x30 as u8);
  volatileStore<u8>(0x2007, 0x10 as u8);
  volatileStore<u8>(0x2007, 0x2C as u8);

  // 3. Upload 8x8 ASCII font (0x20..0x7E) into CHR-RAM ($0200..$07EF)
  //    Each tile is 16 bytes: 8 bytes plane 0, 8 bytes plane 1 (zeroed).
  ppuSetAddr(0x0200);
  let hexPtr: usize = nesFontHex() as usize;
  let hexOff: i32 = 0;
  for (let ch: i32 = 0; ch < 95; ch++) {
    for (let row: i32 = 0; row < 8; row++) {
      let hi: i32 = hexNib(load<u8>(hexPtr + (hexOff as usize)) as i32);
      let lo: i32 = hexNib(load<u8>(hexPtr + ((hexOff + 1) as usize)) as i32);
      volatileStore<u8>(0x2007, ((hi << 4) | lo) as u8);
      hexOff += 2;
    }
    volatileStore<u8>(0x2007, 0 as u8);
    volatileStore<u8>(0x2007, 0 as u8);
    volatileStore<u8>(0x2007, 0 as u8);
    volatileStore<u8>(0x2007, 0 as u8);
    volatileStore<u8>(0x2007, 0 as u8);
    volatileStore<u8>(0x2007, 0 as u8);
    volatileStore<u8>(0x2007, 0 as u8);
    volatileStore<u8>(0x2007, 0 as u8);
  }

  // 4. Clear nametable 0 ($2000..$23BF = ' ', $23C0..$23FF = 0 attributes)
  ppuSetAddr(0x2000);
  for (let i: i32 = 0; i < 120; i++) {
    volatileStore<u8>(0x2007, 0x20 as u8);
    volatileStore<u8>(0x2007, 0x20 as u8);
    volatileStore<u8>(0x2007, 0x20 as u8);
    volatileStore<u8>(0x2007, 0x20 as u8);
    volatileStore<u8>(0x2007, 0x20 as u8);
    volatileStore<u8>(0x2007, 0x20 as u8);
    volatileStore<u8>(0x2007, 0x20 as u8);
    volatileStore<u8>(0x2007, 0x20 as u8);
  }
  for (let a: i32 = 0; a < 16; a++) {
    volatileStore<u8>(0x2007, 0 as u8);
    volatileStore<u8>(0x2007, 0 as u8);
    volatileStore<u8>(0x2007, 0 as u8);
    volatileStore<u8>(0x2007, 0 as u8);
  }

  // 5. Reset cursor and enable background rendering at VBlank
  store<u8>(NES_RAM_COL, NES_START_COL as u8);
  store<u8>(NES_RAM_ROW, NES_START_ROW as u8);
  store<u8>(NES_RAM_READY, 1 as u8);
  ppuWaitVblankBounded();
  ppuResetScroll();
  volatileStore<u8>(0x2001, 0x0A as u8);
}

export function nesPpuWrite(ptr: usize, len: i32): i32 {
  if ((load<u8>(NES_RAM_READY) as i32) == 0 || ptr == 0 || len <= 0) return 0;

  let col: i32 = load<u8>(NES_RAM_COL) as i32;
  let row: i32 = load<u8>(NES_RAM_ROW) as i32;
  // Blank rendering briefly while updating nametable via $2006/$2007
  volatileStore<u8>(0x2001, 0 as u8);
  for (let i: i32 = 0; i < len; i++) {
    let ch: i32 = load<u8>(ptr + (i as usize)) as i32;
    if (ch == 10) {
      col = NES_START_COL;
      row += 1;
      if (row >= NES_ROWS - 2) row = NES_START_ROW;
    } else if (ch >= 32 && ch <= 126) {
      let ntAddr: i32 = 0x2000 + row * NES_COLS + col;
      ppuSetAddr(ntAddr);
      volatileStore<u8>(0x2007, ch as u8);
      col += 1;
      if (col >= NES_COLS - 2) {
        col = NES_START_COL;
        row += 1;
        if (row >= NES_ROWS - 2) row = NES_START_ROW;
      }
    }
  }
  store<u8>(NES_RAM_COL, col as u8);
  store<u8>(NES_RAM_ROW, row as u8);
  ppuResetScroll();
  volatileStore<u8>(0x2001, 0x0A as u8);
  return len;
}
