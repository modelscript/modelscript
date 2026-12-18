// SPDX-License-Identifier: AGPL-3.0-or-later
// Barebones Mario-style NES platformer in idiomatic ModelScript:
// - 16x16 (2x2) 8-bit Minecraft-style metatiles (Grass, Dirt, Cobblestone, Gold Ore, Cloud)
// - 3-frame animated 16x16 character (Idle, Walk stride, Jump pose)
// - Natural SMB-style momentum, skid, variable-height jump, coyote time, & ceiling bonk

import {
  nesOamClear,
  nesOamDrawPlayer,
  nesReadPad1,
  nesStageCol,
  nesUploadHexTiles,
  nesVblankFlush,
  ppuBeginBlank,
  ppuFill,
  ppuSetAddr,
  ppuSetMask,
  ppuSetScrollFast,
  ppuWaitVblank,
  ppuWriteByte,
} from "../std/platform/sys/bsp/nes_ppu";

enum Tile {
  Sky = 0,
  GrassTop = 1,
  Dirt = 2,
  Cobble = 3,
  GoldOre = 4,
  CloudL = 5,
  CloudR = 6,
}

enum PadBtn {
  A = 0x80,
  B = 0x40,
  Left = 0x02,
  Right = 0x01,
}

// 16x16 metatile level map (col, row in 8x8 tile coordinates; 2x2 blocks aligned to even col/row)
function levelTileAt(col: i32, row: i32): i32 {
  let mx: i32 = col >> 1;
  let my: i32 = row >> 1;
  let mx15: i32 = mx & 15;
  let mx7: i32 = mx & 7;

  // Ground: 2 blocks tall (my >= 13 -> rows 26..29) with 1-block (16px) or 2-block pits
  if (my >= 13) {
    if (mx > 6 && mx15 == 9) return Tile.Sky;
    return Tile.GrassTop if row == 26 else Tile.Dirt;
  }
  // Low 2x2 Cobble + GoldOre platform at my == 10 (rows 20..21)
  if (my == 10 && mx >= 3 && mx7 >= 2 && mx7 <= 4) {
    return Tile.GoldOre if mx7 == 3 else Tile.Cobble;
  }
  // High 2x2 Cobble + GoldOre platform at my == 8 (rows 16..17)
  if (my == 8 && mx >= 9 && mx15 >= 11 && mx15 <= 13) {
    return Tile.GoldOre if mx15 == 12 else Tile.Cobble;
  }
  // 2x1 Pixel clouds at row 6 (rows 6)
  if (row == 6 && mx7 == 2) {
    return Tile.CloudL if (col & 1) == 0 else Tile.CloudR;
  }
  return Tile.Sky;
}

function isSolidAt(tx: i32, ty: i32): bool {
  let t: i32 = levelTileAt(tx, ty);
  return t >= Tile.GrassTop && t <= Tile.GoldOre;
}

function initGraphics(): void {
  // BG0: sky ($21), dark green ($1A), bright green ($2A), dirt brown ($07)
  // BG1: sky ($21), dark gray ($00), light gray ($10), white ($30)
  // Sprite0: character (sky, red $16, peach $27, brown $07)
  let palHex: ptr<u8> = "211A2A072100103021072737211A2A3021162707211627072116270721162707" as ptr<u8>;
  nesUploadHexTiles(0x3F00, palHex, 32);

  // Clean 8-bit Minecraft tiles ($0000): 0=Sky, 1=GrassTop, 2=Dirt, 3=Cobble, 4=GoldOre, 5=CloudL, 6=CloudR
  let bgHex: ptr<u8> = "00000000000000000000000000000000000000AAFFEFFFBFFFFFFFFFFFFFFFFFFFEFFFFFBFFFFBFFFFFFFFFFFFFFFFFF007E7E0000E7E700FF8181FFFF1818FFFF8181A5998181FF007E7E7E7E7E7E00000F3F7FFFFF7F00000F3F7FFFFF7F0000F0FCFEFFFFFE0000F0FCFEFFFFFE00" as ptr<u8>;
  nesUploadHexTiles(0x0000, bgHex, 112);

  // 3-frame 16x16 Character sprites ($1000):
  // Frame 0 (0..3): Idle, Frame 1 (4..7): Walk stride, Frame 2 (8..11): Jump
  let spHex: ptr<u8> = "1F3F1C2627201E0F00001F393F3F1E00F0FC80C0E080F0C00000E0F0F8FEF0000F1F3B3F3F1E1C3E0F1F3B3F3F001C3EE0F0D8F8F870387CE0F0D8F8F800387C1F3F1C2627201E0F00001F393F3F1E00F0FC80C0E080F0C00000E0F0F8FEF0000F1F3F7F3B1E38700F1F3F7F3B003870E0F0F8FCFC1C0E0F00F0F8FCFC000E0F1F3F1C2627201E1F00001F393F3F1E00F0FC80C0E080F0FC0000E0F0F8FEF0001F3F3F3F1E3C70001F3F3F3F003C7000FCFEFC78300E0F0CFCFEFC78000E0F0C" as ptr<u8>;
  nesUploadHexTiles(0x1000, spHex, 192);

  // Fill both nametables ($2000 & $2400)
  for (let nt: i32 = 0; nt < 2; nt++) {
    let baseAddr: i32 = 0x2000 if nt == 0 else 0x2400;
    let colOff: i32 = nt << 5;
    ppuSetAddr(baseAddr);
    ppuFill(Tile.Sky, 192);
    for (let c: i32 = 0; c < 32; c++) ppuWriteByte(levelTileAt(colOff + c, 6));
    ppuFill(Tile.Sky, 288);
    for (let row: i32 = 16; row < 30; row++) {
      for (let c: i32 = 0; c < 32; c++) ppuWriteByte(levelTileAt(colOff + c, row));
    }
    // Attr rows 0..5 = Pal 1 (white clouds + grey cobble/ore), rows 6..7 = Pal 0 (green grass/brown dirt)
    ppuFill(0x55, 48);
    ppuFill(0x00, 16);
  }
}

export function main(): i32 {
  ppuBeginBlank();
  initGraphics();
  nesOamClear();

  let worldX: i32 = 48 << 4;
  let worldY: i32 = 180 << 4;
  let vx: i32 = 0;
  let vy: i32 = 0;
  let onGround: bool = false;
  let facingLeft: bool = false;
  let coyote: i32 = 0;
  let scrollX: i32 = 0;
  let scrollLo: i32 = 0;
  let scrollCtrl: i32 = 0x08;
  let lastCamCol: i32 = 0;
  let colNtHi: i32 = -1;
  let colNtLo: i32 = 0;

  ppuWaitVblank();
  ppuSetScrollFast(0, 0x08);
  ppuSetMask(0x1E);

  while (true) {
    // Clear any stale VBlank flag so we always enter VBlank at scanline 241 (cycle 0 of 2,273)
    let _clr: u8 = volatileLoad<u8>(0x2002);
    ppuWaitVblank();

    // 1. VBlank PPU updates (single call, < 1,600 cycles inside 2,273-cycle VBlank)
    nesVblankFlush(colNtHi, colNtLo, scrollLo, scrollCtrl);
    colNtHi = -1;

    // 2. Controller input: natural Mario inertia, skid, sprint (B), coyote jump (A)
    let pad: i32 = nesReadPad1();
    let maxSpeed: i32 = 40 if (pad & PadBtn.B) != 0 else 24;
    let accel: i32 = 2 if onGround else 1;

    if ((pad & PadBtn.Left) != 0) {
      facingLeft = true;
      vx = vx - 5 if vx > 0 else vx - accel;
      if (vx < -maxSpeed) vx = -maxSpeed;
    } else if ((pad & PadBtn.Right) != 0) {
      facingLeft = false;
      vx = vx + 5 if vx < 0 else vx + accel;
      if (vx > maxSpeed) vx = maxSpeed;
    } else {
      if (vx > 0) vx -= 1;
      else if (vx < 0) vx += 1;
    }

    if (onGround) coyote = 5;
    else if (coyote > 0) coyote -= 1;

    let aHeld: bool = (pad & PadBtn.A) != 0;
    if (aHeld && coyote > 0) {
      vy = -88;
      onGround = false;
      coyote = 0;
    }

    // 3. Horizontal movement & wall collision
    worldX += vx;
    let minX: i32 = (scrollX + 8) << 4;
    if (worldX < minX) {
      worldX = minX;
      vx = 0;
    }
    let px: i32 = worldX >> 4;
    let py: i32 = worldY >> 4;
    if (vx != 0) {
      let wallTx: i32 = ((px + 14) >> 3) if vx > 0 else ((px + 1) >> 3);
      if (isSolidAt(wallTx, (py + 8) >> 3)) {
        px = ((wallTx << 3) - 14) if vx > 0 else (((wallTx + 1) << 3) - 1);
        worldX = px << 4;
        vx = 0;
      }
    }

    // 4. Asymmetric Mario gravity, ceiling bonk & ground landing
    vy += (3 if aHeld else 9) if vy < 0 else 5;
    if (vy > 72) vy = 72;

    worldY += vy;
    py = worldY >> 4;
    let leftTileX: i32 = (px + 2) >> 3;
    let rightTileX: i32 = (px + 13) >> 3;
    if (vy >= 0) {
      let footTileY: i32 = (py + 16) >> 3;
      if (footTileY < 30 && (isSolidAt(leftTileX, footTileY) || isSolidAt(rightTileX, footTileY))) {
        py = (footTileY << 3) - 16;
        worldY = py << 4;
        vy = 0;
        onGround = true;
      } else {
        onGround = false;
      }
    }

    // Pit respawn
    if (py > 236) {
      px = scrollX + 32;
      py = 160;
      worldX = px << 4;
      worldY = py << 4;
      vx = 0;
      vy = 0;
      onGround = false;
    }

    // 5. Camera scroll & pre-stage off-screen column
    let screenX: i32 = px - scrollX;
    if (screenX > 112) {
      scrollX = px - 112;
      screenX = 112;
    }
    let camCol: i32 = scrollX >> 3;
    if (camCol > lastCamCol) {
      lastCamCol = camCol;
      let nextCol: i32 = camCol + 32;
      colNtHi = 0x22 if ((nextCol >> 5) & 1) == 0 else 0x26;
      colNtLo = nextCol & 31;
      nesStageCol(
        levelTileAt(nextCol, 16),
        levelTileAt(nextCol, 20),
        levelTileAt(nextCol, 26),
        levelTileAt(nextCol, 27)
      );
    }
    scrollLo = scrollX & 0xFF;
    scrollCtrl = 0x08 | ((scrollX >> 8) & 1);

    // 6. Animate 16x16 character (0=Idle, 4=Walk stride tied to distance, 8=Jump)
    nesOamDrawPlayer(screenX, py, 8 if !onGround else (4 if vx != 0 && (px & 8) != 0 else 0), facingLeft);
  }
  return 0;
}
