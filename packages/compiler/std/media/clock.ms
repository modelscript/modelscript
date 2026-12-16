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

export fn mediaClockInit(clkPtr: usize, epochNs: i64, vsyncPeriodNs: i64): i32 {
  if (clkPtr == 0) return KERR_INVAL;
  let clk: MediaClock = changetype<MediaClock>(clkPtr);
  clk.epochNs = epochNs;
  clk.nowNs = epochNs;
  clk.vsyncPeriodNs = vsyncPeriodNs > (0 as i64) ? vsyncPeriodNs : (16666667 as i64);
  clk.rateNum = 1;
  clk.rateDen = 1;
  clk.frameSeq = 0 as i64;
  clk.paused = 0;
  return KERR_OK;
}

export fn mediaClockSetRate(clkPtr: usize, num: i32, den: i32): i32 {
  if (clkPtr == 0 || den <= 0 || num < 0) return KERR_INVAL;
  let clk: MediaClock = changetype<MediaClock>(clkPtr);
  clk.rateNum = num;
  clk.rateDen = den;
  clk.paused = num == 0 ? 1 : 0;
  return KERR_OK;
}

export fn mediaClockAdvance(clkPtr: usize, deltaNs: i64): i64 {
  if (clkPtr == 0) return -1 as i64;
  let clk: MediaClock = changetype<MediaClock>(clkPtr);
  if (clk.paused != 0 || deltaNs <= (0 as i64) || clk.rateDen <= 0) {
    return clk.nowNs;
  }
  let scaled: i64 = (deltaNs * (clk.rateNum as i64)) / (clk.rateDen as i64);
  clk.nowNs = clk.nowNs + scaled;
  return clk.nowNs;
}

export fn mediaClockNextVsync(clkPtr: usize): i64 {
  if (clkPtr == 0) return -1 as i64;
  let clk: MediaClock = changetype<MediaClock>(clkPtr);
  let period: i64 = clk.vsyncPeriodNs > (0 as i64) ? clk.vsyncPeriodNs : (16666667 as i64);
  let elapsed: i64 = clk.nowNs - clk.epochNs;
  if (elapsed < (0 as i64)) return clk.epochNs;
  let step: i64 = (elapsed / period) + (1 as i64);
  return clk.epochNs + step * period;
}

export fn mediaClockStepFrame(clkPtr: usize): i64 {
  if (clkPtr == 0) return -1 as i64;
  let clk: MediaClock = changetype<MediaClock>(clkPtr);
  let period: i64 = clk.vsyncPeriodNs > (0 as i64) ? clk.vsyncPeriodNs : (16666667 as i64);
  if (clk.paused == 0) {
    mediaClockAdvance(clkPtr, period);
  }
  clk.frameSeq = clk.frameSeq + (1 as i64);
  return clk.frameSeq;
}
