// SPDX-License-Identifier: AGPL-3.0-or-later
// Monotonic Media & Presentation Vsync Clock.
// Zero-allocation: operates strictly on caller-provided MediaClock struct.

import { KERR_INVAL, KERR_OK } from "../sys/core/types";

export struct MediaClock {
  nowNs: i64;
  epochNs: i64;
  vsyncPeriodNs: i64;
  rateNum: i32;
  rateDen: i32;
  frameSeq: i64;
  paused: i32;
}

export function mediaClockInit(clkPtr: usize, epochNs: i64, vsyncPeriodNs: i64): i32 {
  if (clkPtr == 0) return KERR_INVAL;
  let clk: MediaClock = (clkPtr as MediaClock);
  clk.epochNs = epochNs;
  clk.nowNs = epochNs;
  clk.vsyncPeriodNs = vsyncPeriodNs if vsyncPeriodNs > (0i64) else (16666667i64);
  clk.rateNum = 1;
  clk.rateDen = 1;
  clk.frameSeq = 0i64;
  clk.paused = 0;
  return KERR_OK;
}

export function mediaClockSetRate(clkPtr: usize, num: i32, den: i32): i32 {
  if (clkPtr == 0 || den <= 0 || num < 0) return KERR_INVAL;
  let clk: MediaClock = (clkPtr as MediaClock);
  clk.rateNum = num;
  clk.rateDen = den;
  clk.paused = 1 if num == 0 else 0;
  return KERR_OK;
}

export function mediaClockAdvance(clkPtr: usize, deltaNs: i64): i64 {
  if (clkPtr == 0) return -1i64;
  let clk: MediaClock = (clkPtr as MediaClock);
  if (clk.paused != 0 || deltaNs <= (0i64) || clk.rateDen <= 0) {
    return clk.nowNs;
  }
  let scaled: i64 = (deltaNs * (clk.rateNum as i64)) / (clk.rateDen as i64);
  clk.nowNs = clk.nowNs + scaled;
  return clk.nowNs;
}

export function mediaClockNextVsync(clkPtr: usize): i64 {
  if (clkPtr == 0) return -1i64;
  let clk: MediaClock = (clkPtr as MediaClock);
  let period: i64 = clk.vsyncPeriodNs if clk.vsyncPeriodNs > (0i64) else (16666667i64);
  let elapsed: i64 = clk.nowNs - clk.epochNs;
  if (elapsed < (0i64)) return clk.epochNs;
  let step: i64 = (elapsed / period) + (1i64);
  return clk.epochNs + step * period;
}

export function mediaClockStepFrame(clkPtr: usize): i64 {
  if (clkPtr == 0) return -1i64;
  let clk: MediaClock = (clkPtr as MediaClock);
  let period: i64 = clk.vsyncPeriodNs if clk.vsyncPeriodNs > (0i64) else (16666667i64);
  if (clk.paused == 0) {
    mediaClockAdvance(clkPtr, period);
  }
  clk.frameSeq = clk.frameSeq + (1i64);
  return clk.frameSeq;
}
