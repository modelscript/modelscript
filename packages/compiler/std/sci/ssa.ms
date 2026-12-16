// SPDX-License-Identifier: AGPL-3.0-or-later
// Gillespie Stochastic Simulation Algorithm (SSA) for Chemical / Bio Reaction Networks (SBML/BNGL/Kappa).
import { stdAlloc } from "../alloc/arena";
import { logF64 } from "../math/elementary";

export newtype SpeciesId = i32;
export newtype ReactionId = i32;

export enum SsaStatus {
  Ok = 0,
  CapacityExceeded = 1,
  ZeroPropensity = 2,
  MaxStepsReached = 3
}

export struct SsaReaction {
  rate: f64;
  r0: i32;
  r1: i32;
  p0: i32;
  p1: i32;
}

export struct SsaSystem {
  numSpecies: i32;
  maxSpecies: i32;
  numReactions: i32;
  maxReactions: i32;
  popPtr: usize;
  rxnPtr: usize;
  propPtr: usize;
  time: f64;
  rngState: u32;
}

export struct SsaEngine {
  numSpecies: i32;
  maxSpecies: i32;
  numReactions: i32;
  maxReactions: i32;
  pop: ptr<i32>;
  rxnRate: ptr<f64>;
  rxnR0: ptr<i32>;
  rxnR1: ptr<i32>;
  rxnP0: ptr<i32>;
  rxnP1: ptr<i32>;
  prop: ptr<f64>;
  time: f64;
  rngState: u32;
  lastStatus: SsaStatus;

  fn create(maxSpecies: i32, maxReactions: i32, seed: u32): ptr<SsaEngine> {
    let spCap: i32 = maxSpecies > 0 ? maxSpecies : 64;
    let rxCap: i32 = maxReactions > 0 ? maxReactions : 64;
    let e: ptr<SsaEngine> = stdAlloc(sizeof(SsaEngine) as i32) as ptr<SsaEngine>;
    e.numSpecies = 0;
    e.maxSpecies = spCap;
    e.numReactions = 0;
    e.maxReactions = rxCap;
    e.pop = stdAlloc(spCap * 4) as ptr<i32>;
    e.rxnRate = stdAlloc(rxCap * 8) as ptr<f64>;
    e.rxnR0 = stdAlloc(rxCap * 4) as ptr<i32>;
    e.rxnR1 = stdAlloc(rxCap * 4) as ptr<i32>;
    e.rxnP0 = stdAlloc(rxCap * 4) as ptr<i32>;
    e.rxnP1 = stdAlloc(rxCap * 4) as ptr<i32>;
    e.prop = stdAlloc(rxCap * 8) as ptr<f64>;
    e.time = 0.0;
    e.rngState = seed != 0 ? seed : 2463534242;
    e.lastStatus = 0 as SsaStatus;
    return e;
  }

  fn addSpecies(self: ptr<SsaEngine>, initCount: i32): SpeciesId {
    if (self.numSpecies >= self.maxSpecies) {
      self.lastStatus = 1 as SsaStatus;
      return (-1) as SpeciesId;
    }
    let id: i32 = self.numSpecies;
    self.pop[id] = initCount;
    self.numSpecies += 1;
    return id as SpeciesId;
  }

  fn addReaction(
    self: ptr<SsaEngine>,
    rate: f64,
    r0: SpeciesId,
    r1: SpeciesId,
    p0: SpeciesId,
    p1: SpeciesId
  ): ReactionId {
    if (self.numReactions >= self.maxReactions) {
      self.lastStatus = 1 as SsaStatus;
      return (-1) as ReactionId;
    }
    let id: i32 = self.numReactions;
    self.rxnRate[id] = rate;
    self.rxnR0[id] = r0 as i32;
    self.rxnR1[id] = r1 as i32;
    self.rxnP0[id] = p0 as i32;
    self.rxnP1[id] = p1 as i32;
    self.numReactions += 1;
    return id as ReactionId;
  }

  fn getPop(self: ptr<SsaEngine>, id: SpeciesId): i32 {
    let idx: i32 = id as i32;
    if (idx < 0 || idx >= self.numSpecies) return 0;
    return self.pop[idx];
  }

  fn run(self: ptr<SsaEngine>, tEnd: f64, maxSteps: i32): i32 {
    return ssaRunKernel(self, tEnd, maxSteps);
  }

  fn currentTime(self: ptr<SsaEngine>): f64 {
    return self.time;
  }

  fn status(self: ptr<SsaEngine>): SsaStatus {
    return self.lastStatus;
  }
}

@no_gc
function ssaEngineNextUniform(e: ptr<SsaEngine>): f64 {
  let x: u32 = e.rngState;
  x ^= x << 13;
  x ^= x >> 17;
  x ^= x << 5;
  e.rngState = x;
  let u: f64 = ((x & 0x7FFFFFFF) as f64) / 2147483648.0;
  return u > 1.0e-12 ? u : 1.0e-12;
}

@no_gc
export fn ssaRunKernel(e: ptr<SsaEngine>, tEnd: f64, maxSteps: i32): i32 {
  let steps: i32 = 0;
  e.lastStatus = 0 as SsaStatus;
  while (e.time < tEnd && steps < maxSteps) {
    let a0: f64 = 0.0;
    for (let i: i32 = 0; i < e.numReactions; i += 1) {
      let prop: f64 = e.rxnRate[i];
      let r0: i32 = e.rxnR0[i];
      let r1: i32 = e.rxnR1[i];
      if (r0 >= 0) {
        let c0: i32 = e.pop[r0];
        if (r1 == r0) {
          prop *= (c0 > 1 ? ((c0 * (c0 - 1)) as f64) * 0.5 : 0.0);
        } else {
          prop *= (c0 as f64);
          if (r1 >= 0) {
            let c1: i32 = e.pop[r1];
            prop *= (c1 as f64);
          }
        }
      }
      e.prop[i] = prop;
      a0 += prop;
    }
    if (a0 <= 0.0) {
      e.lastStatus = 2 as SsaStatus;
      break;
    }
    let u1: f64 = ssaEngineNextUniform(e);
    let u2: f64 = ssaEngineNextUniform(e);
    let dt: f64 = -logF64(u1) / a0;
    if (e.time + dt > tEnd) {
      e.time = tEnd;
      break;
    }
    e.time += dt;
    let target: f64 = u2 * a0;
    let cum: f64 = 0.0;
    let chosen: i32 = e.numReactions - 1;
    for (let i: i32 = 0; i < e.numReactions; i += 1) {
      cum += e.prop[i];
      if (cum >= target) { chosen = i; break; }
    }
    let cr0: i32 = e.rxnR0[chosen];
    let cr1: i32 = e.rxnR1[chosen];
    let cp0: i32 = e.rxnP0[chosen];
    let cp1: i32 = e.rxnP1[chosen];
    if (cr0 >= 0) e.pop[cr0] -= 1;
    if (cr1 >= 0) e.pop[cr1] -= 1;
    if (cp0 >= 0) e.pop[cp0] += 1;
    if (cp1 >= 0) e.pop[cp1] += 1;
    steps += 1;
  }
  if (steps >= maxSteps && e.time < tEnd) {
    e.lastStatus = 3 as SsaStatus;
  }
  return steps;
}

@unsafe
export fn ssaNew(maxSpecies: i32, maxReactions: i32, seed: u32): usize {
  let sPtr: usize = stdAlloc(sizeof(SsaSystem) as i32);
  let s: SsaSystem = changetype<SsaSystem>(sPtr);
  s.numSpecies = 0;
  s.maxSpecies = maxSpecies > 0 ? maxSpecies : 64;
  s.numReactions = 0;
  s.maxReactions = maxReactions > 0 ? maxReactions : 64;
  s.popPtr = stdAlloc(s.maxSpecies * 4);
  s.rxnPtr = stdAlloc(s.maxReactions * (sizeof(SsaReaction) as i32));
  s.propPtr = stdAlloc(s.maxReactions * 8);
  s.time = 0.0;
  s.rngState = seed != 0 ? seed : 2463534242;
  return sPtr;
}

@unsafe
export fn ssaAddSpecies(sPtr: usize, initCount: i32): i32 {
  let s: SsaSystem = changetype<SsaSystem>(sPtr);
  if (s.numSpecies >= s.maxSpecies) return -1;
  let id: i32 = s.numSpecies;
  store<i32>(s.popPtr + ((id * 4) as usize), initCount);
  s.numSpecies += 1;
  return id;
}

@unsafe
export fn ssaAddReaction(sPtr: usize, rate: f64, r0: i32, r1: i32, p0: i32, p1: i32): i32 {
  let s: SsaSystem = changetype<SsaSystem>(sPtr);
  if (s.numReactions >= s.maxReactions) return -1;
  let id: i32 = s.numReactions;
  let rx: SsaReaction = changetype<SsaReaction>(s.rxnPtr + ((id * (sizeof(SsaReaction) as i32)) as usize));
  rx.rate = rate;
  rx.r0 = r0;
  rx.r1 = r1;
  rx.p0 = p0;
  rx.p1 = p1;
  s.numReactions += 1;
  return id;
}

@unsafe
fn ssaNextUniform(s: SsaSystem): f64 {
  let x: u32 = s.rngState;
  x ^= x << 13;
  x ^= x >> 17;
  x ^= x << 5;
  s.rngState = x;
  let u: f64 = ((x & 0x7FFFFFFF) as f64) / 2147483648.0;
  return u > 1.0e-12 ? u : 1.0e-12;
}

@unsafe
export fn ssaGetPop(sPtr: usize, speciesId: i32): i32 {
  let s: SsaSystem = changetype<SsaSystem>(sPtr);
  return load<i32>(s.popPtr + ((speciesId * 4) as usize));
}

@unsafe
export fn ssaRun(sPtr: usize, tEnd: f64, maxSteps: i32): i32 {
  let s: SsaSystem = changetype<SsaSystem>(sPtr);
  let steps: i32 = 0;
  while (s.time < tEnd && steps < maxSteps) {
    let a0: f64 = 0.0;
    for (let i: i32 = 0; i < s.numReactions; i++) {
      let rx: SsaReaction = changetype<SsaReaction>(s.rxnPtr + ((i * (sizeof(SsaReaction) as i32)) as usize));
      let prop: f64 = rx.rate;
      if (rx.r0 >= 0) {
        let c0: i32 = load<i32>(s.popPtr + ((rx.r0 * 4) as usize));
        if (rx.r1 == rx.r0) {
          prop *= (c0 > 1 ? ((c0 * (c0 - 1)) as f64) * 0.5 : 0.0);
        } else {
          prop *= (c0 as f64);
          if (rx.r1 >= 0) {
            let c1: i32 = load<i32>(s.popPtr + ((rx.r1 * 4) as usize));
            prop *= (c1 as f64);
          }
        }
      }
      store<f64>(s.propPtr + ((i * 8) as usize), prop);
      a0 += prop;
    }
    if (a0 <= 0.0) break;
    let r1: f64 = ssaNextUniform(s);
    let r2: f64 = ssaNextUniform(s);
    let dt: f64 = -logF64(r1) / a0;
    if (s.time + dt > tEnd) {
      s.time = tEnd;
      break;
    }
    s.time += dt;
    let target: f64 = r2 * a0;
    let cum: f64 = 0.0;
    let chosen: i32 = s.numReactions - 1;
    for (let i: i32 = 0; i < s.numReactions; i++) {
      cum += load<f64>(s.propPtr + ((i * 8) as usize));
      if (cum >= target) { chosen = i; break; }
    }
    let ch: SsaReaction = changetype<SsaReaction>(s.rxnPtr + ((chosen * (sizeof(SsaReaction) as i32)) as usize));
    if (ch.r0 >= 0) store<i32>(s.popPtr + ((ch.r0 * 4) as usize), load<i32>(s.popPtr + ((ch.r0 * 4) as usize)) - 1);
    if (ch.r1 >= 0) store<i32>(s.popPtr + ((ch.r1 * 4) as usize), load<i32>(s.popPtr + ((ch.r1 * 4) as usize)) - 1);
    if (ch.p0 >= 0) store<i32>(s.popPtr + ((ch.p0 * 4) as usize), load<i32>(s.popPtr + ((ch.p0 * 4) as usize)) + 1);
    if (ch.p1 >= 0) store<i32>(s.popPtr + ((ch.p1 * 4) as usize), load<i32>(s.popPtr + ((ch.p1 * 4) as usize)) + 1);
    steps += 1;
  }
  return steps;
}
