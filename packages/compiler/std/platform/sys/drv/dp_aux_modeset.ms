// SPDX-License-Identifier: AGPL-3.0-or-later
// DisplayPort AUX I2C EDID Reader & Integer Display PLL (M/N/P) Modesetting.
// Zero-allocation: reads 128-byte EDID over DP-AUX I2C 0x50 and programs Intel Pipe/Plane timing.

import { KERR_INVAL, KERR_OK, memCopy, memZero } from "../core/types";
import {
  INTEL_PIPE_A_CONF,
  INTEL_PLANE_SIZE_1_A,
  INTEL_PLANE_STRIDE_1_A,
  IntelDispDev,
  intelDispParseEdid,
} from "./intel_disp";

export const DP_AUX_CH_CTL: usize = 0x64010 as usize;
export const DP_AUX_CH_DATA0: usize = 0x64014 as usize;

export struct DpAuxDev {
  mmioBase: usize;
  simEdidPtr: usize;
  simMode: i32;
  txCount: i32;
  rxCount: i32;
  _pad0: i32;
}

export struct PllConfig {
  pixelClkKhz: i32;
  mDiv: i32;
  nDiv: i32;
  pDiv: i32;
  actualClkKhz: i32;
}

@no_alloc
export function dpAuxInit(
  devPtr: usize,
  mmioBase: usize,
  simEdidPtr: usize,
  simMode: i32
): i32 {
  if (devPtr == 0) return KERR_INVAL;
  memZero(devPtr, sizeof(DpAuxDev));
  let d: DpAuxDev = (devPtr as DpAuxDev);
  d.mmioBase = mmioBase;
  d.simEdidPtr = simEdidPtr;
  d.simMode = 1 if simMode != 0 else 0;
  return KERR_OK;
}

@no_alloc
export function dpAuxI2cReadEdid(
  devPtr: usize,
  outEdid128Ptr: usize,
  outEdidInfoPtr: usize
): i32 {
  if (devPtr == 0 || outEdid128Ptr == 0 || outEdidInfoPtr == 0) return KERR_INVAL;
  let d: DpAuxDev = (devPtr as DpAuxDev);

  // Perform 8 x 16-byte chunked DP-AUX I2C-over-AUX transactions to DDC address 0x50
  for (let chunk: i32 = 0; chunk < 8; chunk++) {
    let off: i32 = chunk * 16;
    d.txCount = d.txCount + 1;
    if (d.simMode != 0 && d.simEdidPtr != 0) {
      memCopy(outEdid128Ptr + (off as usize), d.simEdidPtr + (off as usize), 16);
    } else if (d.mmioBase != 0) {
      // Request 16-byte I2C read at 0x50 from DP_AUX_CH_CTL & read 4 DATA dwords
      volatileStore<i32>(d.mmioBase + DP_AUX_CH_DATA0, (0x01 << 24) | (0x50 << 8) | 15);
      volatileStore<i32>(d.mmioBase + DP_AUX_CH_CTL, (1 << 31) | (4 << 20));
      ioBarrier();
      for (let dw: i32 = 0; dw < 4; dw++) {
        let w: i32 = volatileLoad<i32>(d.mmioBase + DP_AUX_CH_DATA0 + ((dw * 4) as usize));
        store<i32>(outEdid128Ptr + ((off + dw * 4) as usize), w);
      }
    }
    d.rxCount = d.rxCount + 1;
  }

  return intelDispParseEdid(outEdid128Ptr, outEdidInfoPtr);
}

@no_alloc
export function dpCalcPllForMode(
  width: i32,
  height: i32,
  refreshHz: i32,
  refClkKhz: i32,
  outPllPtr: usize
): i32 {
  if (width <= 0 || height <= 0 || refreshHz <= 0 || refClkKhz <= 0 || outPllPtr == 0) {
    return KERR_INVAL;
  }
  memZero(outPllPtr, sizeof(PllConfig));
  let p: PllConfig = (outPllPtr as PllConfig);

  // Target pixel clock in kHz assuming ~15% CVT blanking overhead (integer math avoiding i64 overflow)
  let pixelsDiv100: i32 = (width * height) / 100;
  let targetKhz: i32 = (pixelsDiv100 * refreshHz * 115) / 1000;
  if (targetKhz <= 0) targetKhz = 25175;
  p.pixelClkKhz = targetKhz;

  // Choose post-divider pDiv in {10, 5, 2} to keep VCO ~600-1200 MHz range cleanly
  let pDiv: i32 = 10 if targetKhz < 80000 else (5 if targetKhz < 200000 else 2);
  let nDiv: i32 = 1;
  let vcoTargetKhz: i32 = targetKhz * pDiv;
  let mDiv: i32 = (vcoTargetKhz + (refClkKhz >> 1)) / refClkKhz;
  if (mDiv < 1) mDiv = 1;

  p.mDiv = mDiv;
  p.nDiv = nDiv;
  p.pDiv = pDiv;
  p.actualClkKhz = (refClkKhz * mDiv) / (nDiv * pDiv);
  return KERR_OK;
}

@no_alloc
export function dpApplyModeset(
  dispDevPtr: usize,
  width: i32,
  height: i32,
  pllPtr: usize
): i32 {
  if (dispDevPtr == 0 || width <= 0 || height <= 0 || pllPtr == 0) return KERR_INVAL;
  let d: IntelDispDev = (dispDevPtr as IntelDispDev);
  let pll: PllConfig = (pllPtr as PllConfig);
  if (pll.actualClkKhz <= 0) return KERR_INVAL;

  d.width = width;
  d.height = height;
  d.strideBytes = width * 4;

  let base: usize = d.mmioBase;
  if (base != 0) {
    let regStride: usize = (0x24 as usize) if d.simMode != 0 else INTEL_PLANE_STRIDE_1_A;
    let regSize: usize = (0x28 as usize) if d.simMode != 0 else INTEL_PLANE_SIZE_1_A;
    let regConf: usize = (0x10 as usize) if d.simMode != 0 else INTEL_PIPE_A_CONF;
    volatileStore<i32>(base + regStride, d.strideBytes >> 6);
    volatileStore<i32>(base + regSize, ((height - 1) << 16) | (width - 1));
    volatileStore<i32>(base + regConf, -2147483648); // PIPE_ENABLE (bit 31)
    ioBarrier();
  }
  return KERR_OK;
}
