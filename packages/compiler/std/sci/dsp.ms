// SPDX-License-Identifier: AGPL-3.0-or-later
// Audio / DSP Block Processor (i-rate / k-rate / a-rate primitives for Csound-style synthesis).
import { stdAlloc } from "../alloc/arena";
import { sinF64 } from "../math/elementary";

const TWO_PI: f64 = 6.283185307179586;

export enum DspFilterKind {
  Lowpass1P = 0,
  Highpass1P = 1,
  Gain = 2
}

export enum DspOscKind {
  Sine = 0,
  Saw = 1,
  Square = 2
}

export struct DspFilter {
  kind: DspFilterKind;
  alpha: f64;
  state: f64;
  prevInput: f64;
  phase: f64;
  sampleRate: f64;

  fn create(kind: DspFilterKind, alpha: f64, sampleRate: f64): ptr<DspFilter> {
    let f: ptr<DspFilter> = stdAlloc(sizeof(DspFilter) as i32) as ptr<DspFilter>;
    f.kind = kind;
    f.alpha = alpha;
    f.state = 0.0;
    f.prevInput = 0.0;
    f.phase = 0.0;
    f.sampleRate = sampleRate > 0.0 ? sampleRate : 48000.0;
    return f;
  }

  fn reset(self: ptr<DspFilter>): void {
    self.state = 0.0;
    self.prevInput = 0.0;
    self.phase = 0.0;
  }

  fn processBlock(self: ptr<DspFilter>, inBuf: ptr<f64>, outBuf: ptr<f64>, blockSize: i32): void {
    match (self.kind) {
      Lowpass1P => { dspLowpass1pKernel(self, inBuf, outBuf, blockSize); },
      Highpass1P => { dspHighpass1pKernel(self, inBuf, outBuf, blockSize); },
      Gain => { dspGainKernel(self, inBuf, outBuf, blockSize); }
    }
  }

  fn generateOsc(
    self: ptr<DspFilter>,
    outBuf: ptr<f64>,
    blockSize: i32,
    oscKind: DspOscKind,
    freqHz: f64,
    amp: f64
  ): void {
    dspOscWaveKernel(self, outBuf, blockSize, oscKind, freqHz, amp);
  }

  fn currentState(self: ptr<DspFilter>): f64 {
    return self.state;
  }
}

@no_gc
export fn dspLowpass1pKernel(f: ptr<DspFilter>, inBuf: ptr<f64>, outBuf: ptr<f64>, blockSize: i32): void {
  let y: f64 = f.state;
  let a: f64 = f.alpha;
  let oneMinusA: f64 = 1.0 - a;
  for (let i: i32 = 0; i < blockSize; i += 1) {
    let x: f64 = inBuf[i];
    y = a * x + oneMinusA * y;
    outBuf[i] = y;
  }
  f.state = y;
}

@no_gc
export fn dspHighpass1pKernel(f: ptr<DspFilter>, inBuf: ptr<f64>, outBuf: ptr<f64>, blockSize: i32): void {
  let y: f64 = f.state;
  let xPrev: f64 = f.prevInput;
  let a: f64 = f.alpha;
  for (let i: i32 = 0; i < blockSize; i += 1) {
    let x: f64 = inBuf[i];
    y = a * (y + x - xPrev);
    outBuf[i] = y;
    xPrev = x;
  }
  f.state = y;
  f.prevInput = xPrev;
}

@no_gc
export fn dspGainKernel(f: ptr<DspFilter>, inBuf: ptr<f64>, outBuf: ptr<f64>, blockSize: i32): void {
  let g: f64 = f.alpha;
  for (let i: i32 = 0; i < blockSize; i += 1) {
    outBuf[i] = inBuf[i] * g;
  }
  if (blockSize > 0) f.state = outBuf[blockSize - 1];
}

@no_gc
export fn dspOscWaveKernel(
  f: ptr<DspFilter>,
  outBuf: ptr<f64>,
  blockSize: i32,
  oscKind: DspOscKind,
  freqHz: f64,
  amp: f64
): void {
  let ph: f64 = f.phase;
  let inc: f64 = (TWO_PI * freqHz) / f.sampleRate;
  for (let i: i32 = 0; i < blockSize; i += 1) {
    let s: f64 = 0.0;
    match (oscKind) {
      Sine => { s = sinF64(ph); },
      Saw => { s = (ph / 3.141592653589793) - 1.0; },
      Square => { s = ph < 3.141592653589793 ? 1.0 : -1.0; }
    }
    outBuf[i] = amp * s;
    ph += inc;
    if (ph >= TWO_PI) ph -= TWO_PI;
  }
  f.phase = ph;
}

@unsafe
export fn dspOscSine(outPtr: usize, blockSize: i32, freqHz: f64, amp: f64, sampleRate: f64, phasePtr: usize): void {
  let ph: f64 = load<f64>(phasePtr);
  let inc: f64 = (TWO_PI * freqHz) / sampleRate;
  for (let i: i32 = 0; i < blockSize; i++) {
    store<f64>(outPtr + ((i * 8) as usize), amp * sinF64(ph));
    ph += inc;
    if (ph >= TWO_PI) ph -= TWO_PI;
  }
  store<f64>(phasePtr, ph);
}

@unsafe
export fn dspLowpass1p(inPtr: usize, outPtr: usize, blockSize: i32, alpha: f64, statePtr: usize): void {
  let y: f64 = load<f64>(statePtr);
  let oneMinusA: f64 = 1.0 - alpha;
  for (let i: i32 = 0; i < blockSize; i++) {
    let x: f64 = load<f64>(inPtr + ((i * 8) as usize));
    y = alpha * x + oneMinusA * y;
    store<f64>(outPtr + ((i * 8) as usize), y);
  }
  store<f64>(statePtr, y);
}
