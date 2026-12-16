// SPDX-License-Identifier: AGPL-3.0-or-later
// FAT32 Filesystem Driver over VirtIO-Blk (8.3 root directory read/write + cluster chains).
import { virtioBlkReadSector, virtioBlkWriteSector } from "../sys/drv/virtio_blk";
import { ahciReadSector, ahciWriteSector } from "../sys/drv/ahci";
import { blockReadSector, blockWriteSector } from "../sys/drv/block";
import { utf8EncodeRune, utf8DecodeAt } from "../text/utf8";

export struct Fat32Fs {
  blkDev: usize;
  bytesPerSec: i32;
  secPerClus: i32;
  fatStartLba: i32;
  dataStartLba: i32;
  rootClus: i32;
  secBuf: usize;
  blkKind: i32; // 0 = virtio_blk, 1 = ahci, 2 = unified BlockDev
}

function blkRead(fsPtr: usize, lba: i64, buf: usize): i32 {
  let fs: Fat32Fs = changetype<Fat32Fs>(fsPtr);
  if (fs.blkKind == 2) return blockReadSector(fs.blkDev, lba, buf);
  if (fs.blkKind == 1) return ahciReadSector(fs.blkDev, lba, buf);
  return virtioBlkReadSector(fs.blkDev, lba, buf);
}

function blkWrite(fsPtr: usize, lba: i64, buf: usize): i32 {
  let fs: Fat32Fs = changetype<Fat32Fs>(fsPtr);
  if (fs.blkKind == 2) return blockWriteSector(fs.blkDev, lba, buf);
  if (fs.blkKind == 1) return ahciWriteSector(fs.blkDev, lba, buf);
  return virtioBlkWriteSector(fs.blkDev, lba, buf);
}

function readU16(p: usize): i32 {
  return (load<u8>(p) as i32) | ((load<u8>(p + 1) as i32) << 8);
}

function readI32(p: usize): i32 {
  return (load<u8>(p) as i32)
    | ((load<u8>(p + 1) as i32) << 8)
    | ((load<u8>(p + 2) as i32) << 16)
    | ((load<u8>(p + 3) as i32) << 24);
}

function writeU16(p: usize, v: i32): void {
  store<u8>(p, (v & 0xFF) as u8);
  store<u8>(p + 1, ((v >> 8) & 0xFF) as u8);
}

function writeI32(p: usize, v: i32): void {
  store<u8>(p, (v & 0xFF) as u8);
  store<u8>(p + 1, ((v >> 8) & 0xFF) as u8);
  store<u8>(p + 2, ((v >> 16) & 0xFF) as u8);
  store<u8>(p + 3, ((v >> 24) & 0xFF) as u8);
}

function clusToLba(fs: Fat32Fs, clus: i32): i32 {
  return fs.dataStartLba + (clus - 2) * fs.secPerClus;
}

function fatReadEntry(fs: Fat32Fs, clus: i32): i32 {
  if (clus < 2) return -1;
  let fatSec: i32 = fs.fatStartLba + (clus >> 7);
  if (blkRead(fs as usize, fatSec as i64, fs.secBuf) != 0) return -1;
  return readI32(fs.secBuf + (((clus & 127) * 4) as usize)) & 0x0FFFFFFF;
}

function fatWriteEntry(fs: Fat32Fs, clus: i32, val: i32): i32 {
  if (clus < 2) return -1;
  let fatSec: i32 = fs.fatStartLba + (clus >> 7);
  if (blkRead(fs as usize, fatSec as i64, fs.secBuf) != 0) return -1;
  writeI32(fs.secBuf + (((clus & 127) * 4) as usize), val);
  return blkWrite(fs as usize, fatSec as i64, fs.secBuf);
}

function fatAllocChain(fs: Fat32Fs, numClus: i32): i32 {
  if (numClus <= 0 || numClus > 1024) return -1;
  let firstClus: i32 = -1;
  let prevClus: i32 = -1;
  let allocated: i32 = 0;
  for (let secIdx: i32 = 0; secIdx < 16 && allocated < numClus; secIdx++) {
    let fatSec: i32 = fs.fatStartLba + secIdx;
    if (blkRead(fs as usize, fatSec as i64, fs.secBuf) != 0) return -1;
    let dirty: bool = false;
    let startE: i32 = secIdx == 0 ? 2 : 0;
    for (let e: i32 = startE; e < 128 && allocated < numClus; e++) {
      let val: i32 = readI32(fs.secBuf + ((e * 4) as usize)) & 0x0FFFFFFF;
      if (val == 0) {
        let c: i32 = (secIdx << 7) + e;
        writeI32(fs.secBuf + ((e * 4) as usize), 0x0FFFFFFF);
        dirty = true;
        if (firstClus < 0) firstClus = c;
        if (prevClus >= 0) {
          if ((prevClus >> 7) == secIdx) {
            writeI32(fs.secBuf + (((prevClus & 127) * 4) as usize), c);
          } else {
            if (blkWrite(fs as usize, fatSec as i64, fs.secBuf) != 0) return -1;
            if (fatWriteEntry(fs, prevClus, c) != 0) return -1;
            if (blkRead(fs as usize, fatSec as i64, fs.secBuf) != 0) return -1;
          }
        }
        prevClus = c;
        allocated += 1;
      }
    }
    if (dirty) {
      if (blkWrite(fs as usize, fatSec as i64, fs.secBuf) != 0) return -1;
    }
  }
  if (allocated < numClus || firstClus < 2) return -1;
  return firstClus;
}

function namesMatch11(a: usize, b: usize): i32 {
  for (let i: i32 = 0; i < 11; i++) {
    if (load<u8>(a + (i as usize)) != load<u8>(b + (i as usize))) {
      return 0;
    }
  }
  return 1;
}

function fat32MountWithKind(fsPtr: usize, blkDev: usize, secBuf512: usize, blkKind: i32): i32 {
  if (fsPtr == 0 || blkDev == 0 || secBuf512 == 0) {
    return -1;
  }
  let rc: i32 = -1;
  if (blkKind == 2) {
    rc = blockReadSector(blkDev, 0 as i64, secBuf512);
  } else if (blkKind == 1) {
    rc = ahciReadSector(blkDev, 0 as i64, secBuf512);
  } else {
    rc = virtioBlkReadSector(blkDev, 0 as i64, secBuf512);
  }
  if (rc != 0) {
    return -1;
  }
  if (load<u8>(secBuf512 + 510) != (0x55 as u8) || load<u8>(secBuf512 + 511) != (0xAA as u8)) {
    return -1;
  }

  let bytesPerSec: i32 = readU16(secBuf512 + 11);
  if (bytesPerSec != 512) {
    return -1;
  }
  let secPerClus: i32 = load<u8>(secBuf512 + 13) as i32;
  let rsvdSecCnt: i32 = readU16(secBuf512 + 14);
  let numFats: i32 = load<u8>(secBuf512 + 16) as i32;
  let fatSz32: i32 = readI32(secBuf512 + 36);
  let rootClus: i32 = readI32(secBuf512 + 44);
  if (secPerClus <= 0 || rsvdSecCnt <= 0 || numFats <= 0 || fatSz32 <= 0 || rootClus < 2) {
    return -1;
  }

  let fs: Fat32Fs = changetype<Fat32Fs>(fsPtr);
  fs.blkDev = blkDev;
  fs.bytesPerSec = bytesPerSec;
  fs.secPerClus = secPerClus;
  fs.fatStartLba = rsvdSecCnt;
  fs.dataStartLba = rsvdSecCnt + numFats * fatSz32;
  fs.rootClus = rootClus;
  fs.secBuf = secBuf512;
  fs.blkKind = blkKind;
  return 0;
}

export function fat32Mount(fsPtr: usize, blkDev: usize, secBuf512: usize): i32 {
  return fat32MountWithKind(fsPtr, blkDev, secBuf512, 0);
}

export function fat32MountAhci(fsPtr: usize, ahciCtrl: usize, secBuf512: usize): i32 {
  return fat32MountWithKind(fsPtr, ahciCtrl, secBuf512, 1);
}

export function fat32MountBlock(fsPtr: usize, blockDevPtr: usize, secBuf: usize): i32 {
  return fat32MountWithKind(fsPtr, blockDevPtr, secBuf, 2);
}

export function fat32ReadFile(fsPtr: usize, name11: usize, outBuf: usize, maxLen: i32): i32 {
  if (fsPtr == 0 || name11 == 0) {
    return -1;
  }
  let fs: Fat32Fs = changetype<Fat32Fs>(fsPtr);
  let rootBase: i32 = clusToLba(fs, fs.rootClus);

  let found: i32 = 0;
  let startClus: i32 = 0;
  let fileSize: i32 = 0;

  for (let rs: i32 = 0; rs < fs.secPerClus && found == 0; rs++) {
    if (blkRead(fs as usize, (rootBase + rs) as i64, fs.secBuf) != 0) {
      return -1;
    }
    let endOfDir: i32 = 0;
    for (let off: i32 = 0; off < 512; off += 32) {
      let ent: usize = fs.secBuf + (off as usize);
      let first: u8 = load<u8>(ent);
      if (first == (0x00 as u8)) {
        endOfDir = 1;
        break;
      }
      if (first == (0xE5 as u8)) {
        continue;
      }
      let attr: u8 = load<u8>(ent + 11);
      if (attr == (0x0F as u8)) {
        continue;
      }
      if (namesMatch11(ent, name11) != 0) {
        let clusHi: i32 = readU16(ent + 20);
        let clusLo: i32 = readU16(ent + 26);
        startClus = (clusHi << 16) | clusLo;
        fileSize = readI32(ent + 28);
        found = 1;
        break;
      }
    }
    if (endOfDir != 0) {
      break;
    }
  }

  if (found == 0) {
    return -1;
  }
  if (fileSize <= 0 || maxLen <= 0 || outBuf == 0) {
    return 0;
  }

  let toCopy: i32 = fileSize < maxLen ? fileSize : maxLen;
  let copied: i32 = 0;
  let clus: i32 = startClus;

  while (copied < toCopy && clus >= 2 && clus < 0x0FFFFFF8) {
    let baseLba: i32 = clusToLba(fs, clus);
    for (let s: i32 = 0; s < fs.secPerClus && copied < toCopy; s++) {
      if (blkRead(fs as usize, (baseLba + s) as i64, fs.secBuf) != 0) {
        return -1;
      }
      let rem: i32 = toCopy - copied;
      let chunk: i32 = rem < 512 ? rem : 512;
      for (let b: i32 = 0; b < chunk; b++) {
        store<u8>(outBuf + ((copied + b) as usize), load<u8>(fs.secBuf + (b as usize)));
      }
      copied += chunk;
    }
    if (copied < toCopy) {
      let fatSec: i32 = fs.fatStartLba + (clus * 4) / 512;
      let fatOff: i32 = (clus * 4) % 512;
      if (blkRead(fs as usize, fatSec as i64, fs.secBuf) != 0) {
        return -1;
      }
      clus = readI32(fs.secBuf + (fatOff as usize)) & 0x0FFFFFFF;
    }
  }

  return copied;
}

export function fat32WriteFile(fsPtr: usize, name11: usize, data: usize, len: i32): i32 {
  if (fsPtr == 0 || name11 == 0 || len < 0 || (len > 0 && data == 0)) {
    return -1;
  }
  let fs: Fat32Fs = changetype<Fat32Fs>(fsPtr);
  let clusBytes: i32 = fs.secPerClus * 512;
  let numClus: i32 = len > 0 ? (len + clusBytes - 1) / clusBytes : 1;
  let firstClus: i32 = fatAllocChain(fs, numClus);
  if (firstClus < 2) return -1;

  // 2. Write data into allocated cluster sector(s) (zero-padded 512-byte blocks)
  let written: i32 = 0;
  let curClus: i32 = firstClus;
  for (let ci: i32 = 0; ci < numClus; ci++) {
    let baseLba: i32 = clusToLba(fs, curClus);
    let secsInClus: i32 = fs.secPerClus;
    if (ci == numClus - 1) {
      let remTotal: i32 = len - written;
      let needed: i32 = remTotal > 0 ? (remTotal + 511) / 512 : 1;
      if (needed < secsInClus) {
        secsInClus = needed;
      }
    }
    for (let s: i32 = 0; s < secsInClus; s++) {
      for (let i: i32 = 0; i < 512; i++) {
        store<u8>(fs.secBuf + (i as usize), 0 as u8);
      }
      let rem: i32 = len - written;
      let chunk: i32 = rem > 0 ? (rem < 512 ? rem : 512) : 0;
      for (let b: i32 = 0; b < chunk; b++) {
        store<u8>(fs.secBuf + (b as usize), load<u8>(data + ((written + b) as usize)));
      }
      if (blkWrite(fs as usize, (baseLba + s) as i64, fs.secBuf) != 0) {
        return -1;
      }
      written += chunk;
    }
    if (ci + 1 < numClus) {
      curClus = fatReadEntry(fs, curClus);
      if (curClus < 2) return -1;
    }
  }

  // 3. Update existing matching 8.3 entry or first free (0x00/0xE5) slot in root directory sector
  let rootLba: i32 = clusToLba(fs, fs.rootClus);
  if (blkRead(fs as usize, rootLba as i64, fs.secBuf) != 0) {
    return -1;
  }
  let targetOff: i32 = -1;
  let freeOff: i32 = -1;
  for (let off: i32 = 0; off < 512; off += 32) {
    let ent: usize = fs.secBuf + (off as usize);
    let first: u8 = load<u8>(ent);
    if (first == (0x00 as u8)) {
      if (freeOff < 0) {
        freeOff = off;
      }
      break;
    }
    if (first == (0xE5 as u8)) {
      if (freeOff < 0) {
        freeOff = off;
      }
      continue;
    }
    let attr: u8 = load<u8>(ent + 11);
    if (attr == (0x0F as u8)) {
      continue;
    }
    if (namesMatch11(ent, name11) != 0) {
      targetOff = off;
      break;
    }
  }
  if (targetOff < 0) {
    targetOff = freeOff;
  }
  if (targetOff < 0) {
    return -1;
  }

  let outEnt: usize = fs.secBuf + (targetOff as usize);
  for (let i: i32 = 0; i < 32; i++) {
    store<u8>(outEnt + (i as usize), 0 as u8);
  }
  for (let i: i32 = 0; i < 11; i++) {
    store<u8>(outEnt + (i as usize), load<u8>(name11 + (i as usize)));
  }
  store<u8>(outEnt + 11, 0x20 as u8);
  writeU16(outEnt + 20, (firstClus >> 16) & 0xFFFF);
  writeU16(outEnt + 26, firstClus & 0xFFFF);
  writeI32(outEnt + 28, len);
  if (blkWrite(fs as usize, rootLba as i64, fs.secBuf) != 0) {
    return -1;
  }

  return len;
}

function appendIntToBuf(buf: usize, pos: i32, maxLen: i32, v: i32): i32 {
  if (v == 0) {
    if (pos < maxLen) { store<u8>(buf + (pos as usize), 48 as u8); return pos + 1; }
    return pos;
  }
  let tmp: i32 = v;
  let digits: i32 = 0;
  let rev: i32 = 0;
  // Build digits in reverse
  while (tmp > 0 && digits < 10) {
    rev = rev * 10 + (tmp % 10);
    tmp = tmp / 10;
    digits += 1;
  }
  let cur: i32 = pos;
  let d: i32 = digits;
  while (d > 0 && cur < maxLen) {
    store<u8>(buf + (cur as usize), (48 + (rev % 10)) as u8);
    rev = rev / 10;
    cur += 1;
    d -= 1;
  }
  return cur;
}

export function fat32ListDir(fsPtr: usize, outBuf: usize, maxLen: i32): i32 {
  if (fsPtr == 0 || outBuf == 0 || maxLen <= 0) return -1;
  let fs: Fat32Fs = changetype<Fat32Fs>(fsPtr);
  let rootLba: i32 = clusToLba(fs, fs.rootClus);
  if (blkRead(fs as usize, rootLba as i64, fs.secBuf) != 0) return -1;

  let pos: i32 = 0;
  let lfnChars: i32 = 0;
  let lfnArr: usize = fs.secBuf + 512; // Wait: secBuf is 512B; use stack-like fixed offsets? No, fat32ListDir uses 13-char LFN slots in a small temp buffer?
  for (let off: i32 = 0; off < 512; off += 32) {
    let ent: usize = fs.secBuf + (off as usize);
    let first: u8 = load<u8>(ent);
    if (first == (0x00 as u8)) break;
    if (first == (0xE5 as u8)) continue;
    let attr: i32 = load<u8>(ent + 11) as i32;
    if ((attr & 0x0F) == 0x0F || (attr & 0x08) != 0) continue;

    let col: i32 = 0;
    for (let k: i32 = 0; k < 8; k++) {
      let c: u8 = load<u8>(ent + (k as usize));
      if (c != (32 as u8) && pos < maxLen - 1) {
        store<u8>(outBuf + (pos as usize), c);
        pos += 1;
        col += 1;
      }
    }
    if (load<u8>(ent + 8) != (32 as u8) && pos < maxLen - 1) {
      store<u8>(outBuf + (pos as usize), 46 as u8);
      pos += 1;
      col += 1;
      for (let k: i32 = 8; k < 11; k++) {
        let c: u8 = load<u8>(ent + (k as usize));
        if (c != (32 as u8) && pos < maxLen - 1) {
          store<u8>(outBuf + (pos as usize), c);
          pos += 1;
          col += 1;
        }
      }
    }
    while (col < 14 && pos < maxLen - 1) {
      store<u8>(outBuf + (pos as usize), 32 as u8);
      pos += 1;
      col += 1;
    }
    let fsize: i32 = readI32(ent + 28);
    pos = appendIntToBuf(outBuf, pos, maxLen - 1, fsize);
    if (pos < maxLen) {
      store<u8>(outBuf + (pos as usize), 10 as u8);
      pos += 1;
    }
  }
  return pos;
}

export function fat32DeleteFile(fsPtr: usize, name11: usize): i32 {
  if (fsPtr == 0 || name11 == 0) return -1;
  let fs: Fat32Fs = changetype<Fat32Fs>(fsPtr);
  let rootLba: i32 = clusToLba(fs, fs.rootClus);
  if (blkRead(fs as usize, rootLba as i64, fs.secBuf) != 0) return -1;

  let clus: i32 = -1;
  for (let off: i32 = 0; off < 512; off += 32) {
    let ent: usize = fs.secBuf + (off as usize);
    let first: u8 = load<u8>(ent);
    if (first == (0x00 as u8)) break;
    if (first == (0xE5 as u8)) continue;
    if (load<u8>(ent + 11) == (0x0F as u8)) continue;
    if (namesMatch11(ent, name11) != 0) {
      clus = ((readU16(ent + 20) << 16) | readU16(ent + 26)) & 0x0FFFFFFF;
      store<u8>(ent, 0xE5 as u8);
      if (blkWrite(fs as usize, rootLba as i64, fs.secBuf) != 0) return -1;
      break;
    }
  }
  if (clus < 0) return -1;

  if (clus >= 2 && clus < 2048) {
    let guard: i32 = 0;
    while (clus >= 2 && clus < 2048 && guard < 2048) {
      let nxt: i32 = fatReadEntry(fs, clus);
      fatWriteEntry(fs, clus, 0);
      if (nxt < 2 || nxt >= 0x0FFFFFF8) break;
      clus = nxt;
      guard += 1;
    }
  }
  return 0;
}

export function fat32RenameFile(fsPtr: usize, old11: usize, new11: usize): i32 {
  if (fsPtr == 0 || old11 == 0 || new11 == 0) return -1;
  let fs: Fat32Fs = changetype<Fat32Fs>(fsPtr);
  let rootLba: i32 = clusToLba(fs, fs.rootClus);
  if (blkRead(fs as usize, rootLba as i64, fs.secBuf) != 0) return -1;

  for (let off: i32 = 0; off < 512; off += 32) {
    let ent: usize = fs.secBuf + (off as usize);
    let first: u8 = load<u8>(ent);
    if (first == (0x00 as u8)) break;
    if (first == (0xE5 as u8)) continue;
    if (load<u8>(ent + 11) == (0x0F as u8)) continue;
    if (namesMatch11(ent, old11) != 0) {
      for (let i: i32 = 0; i < 11; i++) {
        store<u8>(ent + (i as usize), load<u8>(new11 + (i as usize)));
      }
      return blkWrite(fs as usize, rootLba as i64, fs.secBuf);
    }
  }
  return -1;
}

export function fat32SetCwd(fsPtr: usize, clus: i32): void {
  if (fsPtr == 0 || clus < 2) return;
  changetype<Fat32Fs>(fsPtr).rootClus = clus;
}

// List root/cwd directory with VFAT Long Filename (0x0F) UTF-8 decoding.
// Requires `lfnScratch256` (>= 256 bytes).
export function fat32ListDirLfn(fsPtr: usize, outBuf: usize, maxLen: i32, lfnScratch256: usize): i32 {
  if (fsPtr == 0 || outBuf == 0 || lfnScratch256 == 0 || maxLen <= 0) return -1;
  let fs: Fat32Fs = changetype<Fat32Fs>(fsPtr);
  let rootLba: i32 = clusToLba(fs, fs.rootClus);
  if (blkRead(fs as usize, rootLba as i64, fs.secBuf) != 0) return -1;

  let pos: i32 = 0;
  let hasLfn: i32 = 0;
  let lfnMaxIdx: i32 = 0;
  for (let off: i32 = 0; off < 512; off += 32) {
    let ent: usize = fs.secBuf + (off as usize);
    let first: i32 = load<u8>(ent) as i32;
    if (first == 0) break;
    if (first == 0xE5) { hasLfn = 0; continue; }
    let attr: i32 = load<u8>(ent + 11) as i32;
    if (attr == 0x0F) {
      let seq: i32 = (first & 0x1F) - 1;
      if (seq >= 0 && seq < 8) {
        let baseIdx: i32 = seq * 13;
        if (baseIdx + 13 > lfnMaxIdx) lfnMaxIdx = baseIdx + 13;
        for (let i: i32 = 0; i < 5; i++) store<i32>(lfnScratch256 + (((baseIdx + i) * 4) as usize), readU16(ent + ((1 + i * 2) as usize)));
        for (let i: i32 = 0; i < 6; i++) store<i32>(lfnScratch256 + (((baseIdx + 5 + i) * 4) as usize), readU16(ent + ((14 + i * 2) as usize)));
        for (let i: i32 = 0; i < 2; i++) store<i32>(lfnScratch256 + (((baseIdx + 11 + i) * 4) as usize), readU16(ent + ((28 + i * 2) as usize)));
        hasLfn = 1;
      }
      continue;
    }
    if ((attr & 0x08) != 0) { hasLfn = 0; continue; }

    if (hasLfn != 0) {
      for (let k: i32 = 0; k < lfnMaxIdx; k++) {
        let cu: i32 = load<i32>(lfnScratch256 + ((k * 4) as usize));
        if (cu == 0 || cu == 0xFFFF) break;
        if (pos + 4 < maxLen - 1) {
          pos += utf8EncodeRune(cu, outBuf + (pos as usize));
        }
      }
      hasLfn = 0;
      lfnMaxIdx = 0;
    } else {
      for (let k: i32 = 0; k < 8; k++) {
        let c: u8 = load<u8>(ent + (k as usize));
        if (c != (32 as u8) && pos < maxLen - 1) { store<u8>(outBuf + (pos as usize), c); pos += 1; }
      }
      if (load<u8>(ent + 8) != (32 as u8) && pos < maxLen - 1) {
        store<u8>(outBuf + (pos as usize), 46 as u8); pos += 1;
        for (let k: i32 = 8; k < 11; k++) {
          let c: u8 = load<u8>(ent + (k as usize));
          if (c != (32 as u8) && pos < maxLen - 1) { store<u8>(outBuf + (pos as usize), c); pos += 1; }
        }
      }
    }
    if (pos < maxLen - 1) { store<u8>(outBuf + (pos as usize), 32 as u8); pos += 1; }
    let fsize: i32 = readI32(ent + 28);
    pos = appendIntToBuf(outBuf, pos, maxLen - 1, fsize);
    if (pos < maxLen) { store<u8>(outBuf + (pos as usize), 10 as u8); pos += 1; }
  }
  return pos;
}

function allocWriteClusters(fs: Fat32Fs, data: usize, len: i32): i32 {
  let clusBytes: i32 = fs.secPerClus * 512;
  let numClus: i32 = len > 0 ? (len + clusBytes - 1) / clusBytes : 1;
  let firstClus: i32 = fatAllocChain(fs, numClus);
  if (firstClus < 2) return -1;

  let written: i32 = 0;
  let curClus: i32 = firstClus;
  for (let ci: i32 = 0; ci < numClus; ci++) {
    let baseLba: i32 = clusToLba(fs, curClus);
    let secsInClus: i32 = fs.secPerClus;
    if (ci == numClus - 1) {
      let remTotal: i32 = len - written;
      let needed: i32 = remTotal > 0 ? (remTotal + 511) / 512 : 1;
      if (needed < secsInClus) secsInClus = needed;
    }
    for (let s: i32 = 0; s < secsInClus; s++) {
      for (let i: i32 = 0; i < 512; i++) store<u8>(fs.secBuf + (i as usize), 0 as u8);
      let rem: i32 = len - written;
      let chunk: i32 = rem > 0 ? (rem < 512 ? rem : 512) : 0;
      for (let b: i32 = 0; b < chunk; b++) {
        store<u8>(fs.secBuf + (b as usize), load<u8>(data + ((written + b) as usize)));
      }
      if (blkWrite(fs as usize, (baseLba + s) as i64, fs.secBuf) != 0) return -1;
      written += chunk;
    }
    if (ci + 1 < numClus) {
      curClus = fatReadEntry(fs, curClus);
      if (curClus < 2) return -1;
    }
  }
  return firstClus;
}

function readClusterChain(fs: Fat32Fs, startClus: i32, fileSize: i32, outBuf: usize, maxLen: i32): i32 {
  let toCopy: i32 = fileSize < maxLen ? fileSize : maxLen;
  let copied: i32 = 0;
  let clus: i32 = startClus;
  while (copied < toCopy && clus >= 2 && clus < 0x0FFFFFF8) {
    let baseLba: i32 = clusToLba(fs, clus);
    for (let s: i32 = 0; s < fs.secPerClus && copied < toCopy; s++) {
      if (blkRead(fs as usize, (baseLba + s) as i64, fs.secBuf) != 0) return -1;
      let rem: i32 = toCopy - copied;
      let chunk: i32 = rem < 512 ? rem : 512;
      for (let b: i32 = 0; b < chunk; b++) {
        store<u8>(outBuf + ((copied + b) as usize), load<u8>(fs.secBuf + (b as usize)));
      }
      copied += chunk;
    }
    if (copied < toCopy) {
      let fatSec: i32 = fs.fatStartLba + (clus * 4) / 512;
      let fatOff: i32 = (clus * 4) % 512;
      if (blkRead(fs as usize, fatSec as i64, fs.secBuf) != 0) return -1;
      clus = readI32(fs.secBuf + (fatOff as usize)) & 0x0FFFFFFF;
    }
  }
  return copied;
}

function lfnChecksum(sfn11: usize): i32 {
  let sum: i32 = 0;
  for (let i: i32 = 0; i < 11; i++) {
    let hi: i32 = (sum & 1) << 7;
    sum = ((sum >> 1) + hi + (load<u8>(sfn11 + (i as usize)) as i32)) & 0xFF;
  }
  return sum;
}

function lfnMatchesUtf8(lfnScratch256: usize, lfnMaxIdx: i32, utf8Name: usize, nameLen: i32): i32 {
  let idx: i32 = 0;
  let off: i32 = 0;
  let consPtr: usize = lfnScratch256 + 248;
  while (off < nameLen) {
    let cp: i32 = utf8DecodeAt(utf8Name + (off as usize), nameLen - off, consPtr);
    let cons: i32 = load<i32>(consPtr);
    if (cons <= 0) cons = 1;
    off += cons;
    if (idx >= lfnMaxIdx) return 0;
    let cu: i32 = load<i32>(lfnScratch256 + ((idx * 4) as usize));
    if (cu != cp) return 0;
    idx += 1;
  }
  if (idx < lfnMaxIdx) {
    let term: i32 = load<i32>(lfnScratch256 + ((idx * 4) as usize));
    if (term != 0 && term != 0xFFFF) return 0;
  }
  return 1;
}

// Read file by UTF-8 Long Filename (0x0F) from current directory.
// `lfnScratch256` must be >= 256 bytes.
export function fat32ReadFileLfn(fsPtr: usize, utf8Name: usize, nameLen: i32, outBuf: usize, maxLen: i32, lfnScratch256: usize): i32 {
  if (fsPtr == 0 || utf8Name == 0 || nameLen <= 0 || outBuf == 0 || maxLen <= 0 || lfnScratch256 == 0) return -1;
  let fs: Fat32Fs = changetype<Fat32Fs>(fsPtr);
  let dirLba: i32 = clusToLba(fs, fs.rootClus);
  if (blkRead(fs as usize, dirLba as i64, fs.secBuf) != 0) return -1;

  let hasLfn: i32 = 0;
  let lfnMaxIdx: i32 = 0;
  for (let off: i32 = 0; off < 512; off += 32) {
    let ent: usize = fs.secBuf + (off as usize);
    let first: i32 = load<u8>(ent) as i32;
    if (first == 0) break;
    if (first == 0xE5) { hasLfn = 0; continue; }
    let attr: i32 = load<u8>(ent + 11) as i32;
    if (attr == 0x0F) {
      let seq: i32 = (first & 0x1F) - 1;
      if (seq >= 0 && seq < 4) {
        let baseIdx: i32 = seq * 13;
        if (baseIdx + 13 > lfnMaxIdx) lfnMaxIdx = baseIdx + 13;
        for (let i: i32 = 0; i < 5; i++) store<i32>(lfnScratch256 + (((baseIdx + i) * 4) as usize), readU16(ent + ((1 + i * 2) as usize)));
        for (let i: i32 = 0; i < 6; i++) store<i32>(lfnScratch256 + (((baseIdx + 5 + i) * 4) as usize), readU16(ent + ((14 + i * 2) as usize)));
        for (let i: i32 = 0; i < 2; i++) store<i32>(lfnScratch256 + (((baseIdx + 11 + i) * 4) as usize), readU16(ent + ((28 + i * 2) as usize)));
        hasLfn = 1;
      }
      continue;
    }
    if ((attr & 0x08) != 0 || (attr & 0x10) != 0) { hasLfn = 0; continue; }
    if (hasLfn != 0 && lfnMatchesUtf8(lfnScratch256, lfnMaxIdx, utf8Name, nameLen) != 0) {
      let startClus: i32 = (readU16(ent + 20) << 16) | readU16(ent + 26);
      let fileSize: i32 = readI32(ent + 28);
      if (fileSize <= 0 || startClus < 2) return 0;
      return readClusterChain(fs, startClus, fileSize, outBuf, maxLen);
    }
    hasLfn = 0;
    lfnMaxIdx = 0;
  }
  return -1;
}

// Write file with VFAT Long Filename (0x0F) UTF-16 entries into current directory.
// `lfnScratch256` must be >= 256 bytes (holds up to 52 UTF-16 code units + SFN + scratch).
export function fat32WriteFileLfn(fsPtr: usize, utf8Name: usize, nameLen: i32, data: usize, len: i32, lfnScratch256: usize): i32 {
  if (fsPtr == 0 || utf8Name == 0 || nameLen <= 0 || len < 0 || (len > 0 && data == 0) || lfnScratch256 == 0) return -1;
  let fs: Fat32Fs = changetype<Fat32Fs>(fsPtr);

  let charCount: i32 = 0;
  let uOff: i32 = 0;
  let consPtr: usize = lfnScratch256 + 248;
  while (uOff < nameLen && charCount < 52) {
    let cp: i32 = utf8DecodeAt(utf8Name + (uOff as usize), nameLen - uOff, consPtr);
    let cons: i32 = load<i32>(consPtr);
    if (cons <= 0) cons = 1;
    uOff += cons;
    store<i32>(lfnScratch256 + ((charCount * 4) as usize), cp);
    charCount += 1;
  }
  if (charCount == 0) return -1;
  let numLfn: i32 = (charCount + 12) / 13;
  let totalSlots: i32 = numLfn + 1;

  let firstClus: i32 = allocWriteClusters(fs, data, len);
  if (firstClus < 2) return -1;

  let dirLba: i32 = clusToLba(fs, fs.rootClus);
  if (blkRead(fs as usize, dirLba as i64, fs.secBuf) != 0) return -1;

  // Find `totalSlots` contiguous free (0x00 or 0xE5) directory entries
  let runStart: i32 = -1;
  let runLen: i32 = 0;
  for (let off: i32 = 0; off < 512; off += 32) {
    let b0: i32 = load<u8>(fs.secBuf + (off as usize)) as i32;
    if (b0 == 0 || b0 == 0xE5) {
      if (runLen == 0) runStart = off;
      runLen += 1;
      if (runLen >= totalSlots) break;
    } else {
      runLen = 0;
      runStart = -1;
    }
  }
  if (runLen < totalSlots || runStart < 0) return -1;

  // Synthesize unique 8.3 short name at lfnScratch256 + 220
  let sfn11: usize = lfnScratch256 + 220;
  for (let i: i32 = 0; i < 11; i++) store<u8>(sfn11 + (i as usize), 32 as u8);
  store<u8>(sfn11 + 0, 76 as u8); // 'L'
  store<u8>(sfn11 + 1, 70 as u8); // 'F'
  store<u8>(sfn11 + 2, 78 as u8); // 'N'
  store<u8>(sfn11 + 3, 126 as u8); // '~'
  store<u8>(sfn11 + 4, (48 + ((runStart / 32) % 10)) as u8);
  store<u8>(sfn11 + 8, 84 as u8); // 'T'
  store<u8>(sfn11 + 9, 88 as u8); // 'X'
  store<u8>(sfn11 + 10, 84 as u8); // 'T'
  let csum: i32 = lfnChecksum(sfn11);

  // Write LFN entries in reverse order
  for (let s: i32 = 0; s < numLfn; s++) {
    let seq: i32 = numLfn - s; // 1-based sequence
    let ent: usize = fs.secBuf + ((runStart + s * 32) as usize);
    for (let z: i32 = 0; z < 32; z++) store<u8>(ent + (z as usize), 0 as u8);
    let ord: i32 = seq;
    if (s == 0) ord = ord | 0x40;
    store<u8>(ent, ord as u8);
    store<u8>(ent + 11, 0x0F as u8);
    store<u8>(ent + 13, csum as u8);
    let baseIdx: i32 = (seq - 1) * 13;
    for (let k: i32 = 0; k < 13; k++) {
      let ci: i32 = baseIdx + k;
      let cu: i32 = 0xFFFF;
      if (ci < charCount) cu = load<i32>(lfnScratch256 + ((ci * 4) as usize));
      else if (ci == charCount) cu = 0;
      let fOff: i32 = 0;
      if (k < 5) fOff = 1 + k * 2;
      else if (k < 11) fOff = 14 + (k - 5) * 2;
      else fOff = 28 + (k - 11) * 2;
      writeU16(ent + (fOff as usize), cu);
    }
  }

  // Write SFN entry immediately after LFN entries
  let sfnEnt: usize = fs.secBuf + ((runStart + numLfn * 32) as usize);
  for (let z: i32 = 0; z < 32; z++) store<u8>(sfnEnt + (z as usize), 0 as u8);
  for (let i: i32 = 0; i < 11; i++) store<u8>(sfnEnt + (i as usize), load<u8>(sfn11 + (i as usize)));
  store<u8>(sfnEnt + 11, 0x20 as u8);
  writeU16(sfnEnt + 20, (firstClus >> 16) & 0xFFFF);
  writeU16(sfnEnt + 26, firstClus & 0xFFFF);
  writeI32(sfnEnt + 28, len);

  return blkWrite(fs as usize, dirLba as i64, fs.secBuf);
}

// Create an 8.3 subdirectory in the current directory.
export function fat32Mkdir(fsPtr: usize, name11: usize): i32 {
  if (fsPtr == 0 || name11 == 0) return -1;
  let fs: Fat32Fs = changetype<Fat32Fs>(fsPtr);
  let parentClus: i32 = fs.rootClus;
  let dirLba: i32 = clusToLba(fs, parentClus);
  if (blkRead(fs as usize, dirLba as i64, fs.secBuf) != 0) return -1;

  for (let off: i32 = 0; off < 512; off += 32) {
    let ent: usize = fs.secBuf + (off as usize);
    let first: u8 = load<u8>(ent);
    if (first == (0 as u8)) break;
    if (first == (0xE5 as u8)) continue;
    if (load<u8>(ent + 11) == (0x0F as u8)) continue;
    if (namesMatch11(ent, name11) != 0) return -1; // already exists
  }

  // Allocate 1 cluster for the new directory
  let newClus: i32 = fatAllocChain(fs, 1);
  if (newClus < 2) return -1;

  // Initialize '.' and '..' entries in the new directory sector
  for (let i: i32 = 0; i < 512; i++) store<u8>(fs.secBuf + (i as usize), 0 as u8);
  store<u8>(fs.secBuf + 0, 46 as u8); // '.'
  for (let i: i32 = 1; i < 11; i++) store<u8>(fs.secBuf + (i as usize), 32 as u8);
  store<u8>(fs.secBuf + 11, 0x10 as u8);
  writeU16(fs.secBuf + 20, (newClus >> 16) & 0xFFFF);
  writeU16(fs.secBuf + 26, newClus & 0xFFFF);

  store<u8>(fs.secBuf + 32, 46 as u8); // '..'
  store<u8>(fs.secBuf + 33, 46 as u8);
  for (let i: i32 = 2; i < 11; i++) store<u8>(fs.secBuf + ((32 + i) as usize), 32 as u8);
  store<u8>(fs.secBuf + 43, 0x10 as u8);
  let dotdotClus: i32 = parentClus == 2 ? 0 : parentClus;
  writeU16(fs.secBuf + 52, (dotdotClus >> 16) & 0xFFFF);
  writeU16(fs.secBuf + 58, dotdotClus & 0xFFFF);

  let newLba: i32 = clusToLba(fs, newClus);
  if (blkWrite(fs as usize, newLba as i64, fs.secBuf) != 0) return -1;

  // Add directory entry in parent directory
  if (blkRead(fs as usize, dirLba as i64, fs.secBuf) != 0) return -1;
  let freeOff: i32 = -1;
  for (let off: i32 = 0; off < 512; off += 32) {
    let b0: u8 = load<u8>(fs.secBuf + (off as usize));
    if (b0 == (0 as u8) || b0 == (0xE5 as u8)) { freeOff = off; break; }
  }
  if (freeOff < 0) return -1;
  let dEnt: usize = fs.secBuf + (freeOff as usize);
  for (let z: i32 = 0; z < 32; z++) store<u8>(dEnt + (z as usize), 0 as u8);
  for (let i: i32 = 0; i < 11; i++) store<u8>(dEnt + (i as usize), load<u8>(name11 + (i as usize)));
  store<u8>(dEnt + 11, 0x10 as u8);
  writeU16(dEnt + 20, (newClus >> 16) & 0xFFFF);
  writeU16(dEnt + 26, newClus & 0xFFFF);
  return blkWrite(fs as usize, dirLba as i64, fs.secBuf);
}

// Change current directory by 8.3 name (or '/' / '\\' for root).
export function fat32Chdir(fsPtr: usize, name11: usize): i32 {
  if (fsPtr == 0 || name11 == 0) return -1;
  let fs: Fat32Fs = changetype<Fat32Fs>(fsPtr);
  let c0: u8 = load<u8>(name11);
  if (c0 == (47 as u8) || c0 == (92 as u8)) {
    fs.rootClus = 2;
    return 0;
  }
  let dirLba: i32 = clusToLba(fs, fs.rootClus);
  if (blkRead(fs as usize, dirLba as i64, fs.secBuf) != 0) return -1;
  for (let off: i32 = 0; off < 512; off += 32) {
    let ent: usize = fs.secBuf + (off as usize);
    let first: u8 = load<u8>(ent);
    if (first == (0 as u8)) break;
    if (first == (0xE5 as u8)) continue;
    let attr: i32 = load<u8>(ent + 11) as i32;
    if (attr == 0x0F || (attr & 0x10) == 0) continue;
    if (namesMatch11(ent, name11) != 0) {
      let clus: i32 = (readU16(ent + 20) << 16) | readU16(ent + 26);
      if (clus < 2) clus = 2;
      fs.rootClus = clus;
      return 0;
    }
  }
  return -1;
}

// Remove an 8.3 subdirectory from the current directory.
export function fat32Rmdir(fsPtr: usize, name11: usize): i32 {
  if (fsPtr == 0 || name11 == 0) return -1;
  if (load<u8>(name11) == (46 as u8)) return -1; // refuse '.' or '..'
  let fs: Fat32Fs = changetype<Fat32Fs>(fsPtr);
  let dirLba: i32 = clusToLba(fs, fs.rootClus);
  if (blkRead(fs as usize, dirLba as i64, fs.secBuf) != 0) return -1;
  for (let off: i32 = 0; off < 512; off += 32) {
    let ent: usize = fs.secBuf + (off as usize);
    let first: u8 = load<u8>(ent);
    if (first == (0 as u8)) break;
    if (first == (0xE5 as u8)) continue;
    let attr: i32 = load<u8>(ent + 11) as i32;
    if (attr == 0x0F || (attr & 0x10) == 0) continue;
    if (namesMatch11(ent, name11) != 0) {
      store<u8>(ent, 0xE5 as u8);
      return blkWrite(fs as usize, dirLba as i64, fs.secBuf);
    }
  }
  return -1;
}

function fat32LfnChecksum(short11: usize): i32 {
  let sum: i32 = 0;
  for (let i: i32 = 0; i < 11; i++) {
    let odd: i32 = (sum & 1) != 0 ? 0x80 : 0;
    sum = (odd + (sum >> 1) + (load<u8>(short11 + (i as usize)) as i32)) & 0xFF;
  }
  return sum;
}

function lfnPutChar(ent: usize, idxInEnt: i32, u16val: i32): void {
  let off: i32 = 0;
  if (idxInEnt < 5) off = 1 + idxInEnt * 2;
  else if (idxInEnt < 11) off = 14 + (idxInEnt - 5) * 2;
  else off = 28 + (idxInEnt - 11) * 2;
  writeU16(ent + (off as usize), u16val);
}

// Write a file with a UTF-8 Long File Name (LFN 0x0F multi-entry + 8.3 alias + checksum).
// `scratch` must be >= 256 bytes (used for UTF-16LE name, posPtr, and 8.3 alias).
export function fat32WriteFileLfn(
  fsPtr: usize,
  utf8Name: usize,
  nameLen: i32,
  buf: usize,
  size: i32,
  scratch: usize
): i32 {
  if (fsPtr == 0 || utf8Name == 0 || nameLen <= 0 || size < 0 || scratch == 0) return -1;
  let fs: Fat32Fs = changetype<Fat32Fs>(fsPtr);
  let posPtr: usize = scratch;
  let short11: usize = scratch + 4;
  let u16Buf: usize = scratch + 16; // up to 64 UCS-2 code units (128 bytes)
  store<i32>(posPtr, 0);
  let u16Len: i32 = 0;
  while (load<i32>(posPtr) < nameLen && u16Len < 64) {
    let cp: i32 = utf8DecodeAt(utf8Name, nameLen, posPtr);
    if (cp <= 0) break;
    writeU16(u16Buf + ((u16Len * 2) as usize), cp & 0xFFFF);
    u16Len += 1;
  }
  if (u16Len <= 0) return -1;

  // Build 8.3 short alias
  for (let i: i32 = 0; i < 11; i++) store<u8>(short11 + (i as usize), 32 as u8);
  let baseIdx: i32 = 0;
  let lastDot: i32 = -1;
  for (let i: i32 = u16Len - 1; i >= 0; i--) {
    if (readU16(u16Buf + ((i * 2) as usize)) == 46) { lastDot = i; break; }
  }
  let baseEnd: i32 = lastDot >= 0 ? lastDot : u16Len;
  for (let i: i32 = 0; i < baseEnd && baseIdx < 6; i++) {
    let ch: i32 = readU16(u16Buf + ((i * 2) as usize));
    if (ch >= 97 && ch <= 122) ch -= 32;
    if ((ch >= 65 && ch <= 90) || (ch >= 48 && ch <= 57)) {
      store<u8>(short11 + (baseIdx as usize), ch as u8);
      baseIdx += 1;
    }
  }
  if (baseIdx == 0) {
    store<u8>(short11 + 0, 76 as u8); // 'L'
    store<u8>(short11 + 1, 70 as u8); // 'F'
    store<u8>(short11 + 2, 78 as u8); // 'N'
    baseIdx = 3;
  }
  store<u8>(short11 + (baseIdx as usize), 126 as u8); // '~'
  store<u8>(short11 + ((baseIdx + 1) as usize), 49 as u8); // '1'
  if (lastDot >= 0) {
    let extIdx: i32 = 0;
    for (let i: i32 = lastDot + 1; i < u16Len && extIdx < 3; i++) {
      let ch: i32 = readU16(u16Buf + ((i * 2) as usize));
      if (ch >= 97 && ch <= 122) ch -= 32;
      if ((ch >= 65 && ch <= 90) || (ch >= 48 && ch <= 57)) {
        store<u8>(short11 + ((8 + extIdx) as usize), ch as u8);
        extIdx += 1;
      }
    }
  }

  let csum: i32 = fat32LfnChecksum(short11);
  let numLfn: i32 = (u16Len + 12) / 13;
  let needEnts: i32 = numLfn + 1;

  // Allocate `numClus` clusters for file data (multi-cluster LFN chain)
  let fileClus: i32 = 0;
  if (size > 0) {
    let clusBytes: i32 = fs.secPerClus * 512;
    let numClus: i32 = (size + clusBytes - 1) / clusBytes;
    if (numClus > 125) return -1;
    if (blkRead(fs as usize, fs.fatStartLba as i64, fs.secBuf) != 0) return -1;
    let fatEnts: i32 = 512 / 4;
    let prevClus: i32 = -1;
    let allocated: i32 = 0;
    for (let c: i32 = 2; c < fatEnts && allocated < numClus; c++) {
      let val: i32 = readI32(fs.secBuf + ((c * 4) as usize)) & 0x0FFFFFFF;
      if (val == 0) {
        if (fileClus < 2) fileClus = c;
        if (prevClus >= 0) writeI32(fs.secBuf + ((prevClus * 4) as usize), c);
        writeI32(fs.secBuf + ((c * 4) as usize), 0x0FFFFFFF);
        prevClus = c;
        allocated += 1;
      }
    }
    if (allocated < numClus || fileClus < 2) return -1;
    if (blkWrite(fs as usize, fs.fatStartLba as i64, fs.secBuf) != 0) return -1;

    let written: i32 = 0;
    let curClus: i32 = fileClus;
    for (let ci: i32 = 0; ci < numClus; ci++) {
      let secBase: i32 = clusToLba(fs, curClus);
      for (let s: i32 = 0; s < fs.secPerClus && written < size; s++) {
        for (let i: i32 = 0; i < 512; i++) {
          let b: u8 = (written + i < size) ? load<u8>(buf + ((written + i) as usize)) : (0 as u8);
          store<u8>(fs.secBuf + (i as usize), b);
        }
        if (blkWrite(fs as usize, (secBase + s) as i64, fs.secBuf) != 0) return -1;
        written += 512;
      }
      if (ci + 1 < numClus) {
        if (blkRead(fs as usize, fs.fatStartLba as i64, fs.secBuf) != 0) return -1;
        curClus = readI32(fs.secBuf + ((curClus * 4) as usize)) & 0x0FFFFFFF;
      }
    }
  }

  // Find `needEnts` contiguous free slots in current directory sector
  let dirLba: i32 = clusToLba(fs, fs.rootClus);
  if (blkRead(fs as usize, dirLba as i64, fs.secBuf) != 0) return -1;
  let startOff: i32 = -1;
  let run: i32 = 0;
  for (let off: i32 = 0; off < 512; off += 32) {
    let b0: u8 = load<u8>(fs.secBuf + (off as usize));
    if (b0 == (0 as u8) || b0 == (0xE5 as u8)) {
      if (run == 0) startOff = off;
      run += 1;
      if (run == needEnts) break;
    } else {
      run = 0;
      startOff = -1;
    }
  }
  if (run < needEnts || startOff < 0) return -1;

  // Emit LFN entries in reverse sequence order
  for (let e: i32 = 0; e < numLfn; e++) {
    let seq: i32 = numLfn - e;
    let ent: usize = fs.secBuf + ((startOff + e * 32) as usize);
    for (let z: i32 = 0; z < 32; z++) store<u8>(ent + (z as usize), 0 as u8);
    store<u8>(ent + 0, (e == 0 ? (seq | 0x40) : seq) as u8);
    store<u8>(ent + 11, 0x0F as u8);
    store<u8>(ent + 13, csum as u8);
    let charBase: i32 = (seq - 1) * 13;
    for (let k: i32 = 0; k < 13; k++) {
      let cIdx: i32 = charBase + k;
      let u16v: i32 = 0xFFFF;
      if (cIdx < u16Len) u16v = readU16(u16Buf + ((cIdx * 2) as usize));
      else if (cIdx == u16Len) u16v = 0;
      lfnPutChar(ent, k, u16v);
    }
  }

  // Emit 8.3 short entry immediately after LFN entries
  let sEnt: usize = fs.secBuf + ((startOff + numLfn * 32) as usize);
  for (let z: i32 = 0; z < 32; z++) store<u8>(sEnt + (z as usize), 0 as u8);
  for (let i: i32 = 0; i < 11; i++) store<u8>(sEnt + (i as usize), load<u8>(short11 + (i as usize)));
  store<u8>(sEnt + 11, 0x20 as u8);
  writeU16(sEnt + 20, (fileClus >> 16) & 0xFFFF);
  writeU16(sEnt + 26, fileClus & 0xFFFF);
  writeI32(sEnt + 28, size);
  return blkWrite(fs as usize, dirLba as i64, fs.secBuf);
}

// Nested subdirectory path traversal (e.g., "A\\B\\C" or "/A/B/C").
// `scratch16` must be >= 16 bytes.
export function fat32ChdirPath(fsPtr: usize, pathPtr: usize, pathLen: i32, scratch16: usize): i32 {
  if (fsPtr == 0 || pathPtr == 0 || pathLen <= 0 || scratch16 == 0) return -1;
  let fs: Fat32Fs = changetype<Fat32Fs>(fsPtr);
  let i: i32 = 0;
  let c0: i32 = load<u8>(pathPtr) as i32;
  if (c0 == 47 || c0 == 92) {
    fs.rootClus = 2;
    i = 1;
  }
  while (i < pathLen) {
    while (i < pathLen && ((load<u8>(pathPtr + (i as usize)) as i32) == 47 || (load<u8>(pathPtr + (i as usize)) as i32) == 92)) i += 1;
    if (i >= pathLen) break;
    let segStart: i32 = i;
    while (i < pathLen && (load<u8>(pathPtr + (i as usize)) as i32) != 47 && (load<u8>(pathPtr + (i as usize)) as i32) != 92) i += 1;
    let segLen: i32 = i - segStart;
    if (segLen <= 0) continue;
    for (let k: i32 = 0; k < 11; k++) store<u8>(scratch16 + (k as usize), 32 as u8);
    let nIdx: i32 = 0; let eIdx: i32 = 8; let inExt: bool = false;
    for (let k: i32 = 0; k < segLen; k++) {
      let ch: i32 = load<u8>(pathPtr + ((segStart + k) as usize)) as i32;
      if (ch == 46 && segLen > 2) { inExt = true; continue; }
      if (ch >= 97 && ch <= 122) ch -= 32;
      if (!inExt) { if (nIdx < 8) { store<u8>(scratch16 + (nIdx as usize), ch as u8); nIdx += 1; } }
      else { if (eIdx < 11) { store<u8>(scratch16 + (eIdx as usize), ch as u8); eIdx += 1; } }
    }
    if (fat32Chdir(fsPtr, scratch16) != 0) return -1;
  }
  return 0;
}
