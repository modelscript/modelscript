// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/relap5 — AssemblyScript WebAssembly Kernel for Point Reactor Kinetics (PRKE).
 *
 * Implements 6-group delayed neutron precursor kinetics coupled with Doppler fuel
 * feedback and moderator thermal-hydraulic temperature feedback directly in linear memory.
 */

const SCRATCH_BYTES: usize = 1024;
const OFF_STATE: usize = 0; // 9 f64s (72 bytes)
const OFF_PARAMS: usize = OFF_STATE + 72; // 10 f64s (80 bytes)
const OFF_DECAY: usize = OFF_PARAMS + 80; // 6 f64s (48 bytes)
const OFF_FRACTION: usize = OFF_DECAY + 48; // 6 f64s (48 bytes)
const OFF_K1: usize = OFF_FRACTION + 48; // 9 f64s (72 bytes)
const OFF_K2: usize = OFF_K1 + 72; // 9 f64s (72 bytes)
const OFF_K3: usize = OFF_K2 + 72; // 9 f64s (72 bytes)
const OFF_K4: usize = OFF_K3 + 72; // 9 f64s (72 bytes)
const OFF_Y_TEMP: usize = OFF_K4 + 72; // 9 f64s (72 bytes)
const OFF_METRICS: usize = OFF_Y_TEMP + 72; // 4 f64s (32 bytes)

let scratchBase: usize = 0;
let trajectoryBase: usize = 0;
let trajectoryCap: usize = 0;

function ensureScratch(): usize {
  if (scratchBase == 0) {
    scratchBase = heap.alloc(SCRATCH_BYTES);
    memory.fill(scratchBase, 0, SCRATCH_BYTES);
  }
  return scratchBase;
}

function ensureTrajectory(minBytes: usize = 1024 * 96): usize {
  if (trajectoryBase == 0) {
    trajectoryCap = minBytes;
    trajectoryBase = heap.alloc(trajectoryCap);
  } else if (minBytes > trajectoryCap) {
    trajectoryCap = minBytes;
    trajectoryBase = heap.realloc(trajectoryBase, trajectoryCap);
  }
  return trajectoryBase;
}

export function point_kinetics_get_scratch_base(): usize {
  return ensureScratch();
}

export function point_kinetics_get_trajectory_base(): usize {
  return ensureTrajectory();
}

export function point_kinetics_init(
  lambda: f64,
  beta: f64,
  p0: f64,
  tfuel0: f64,
  tmod0: f64,
  cfuel: f64,
  cmod: f64,
  ua: f64,
  alphaF: f64,
  alphaM: f64,
): void {
  const sb = ensureScratch();
  const stateBase = sb + OFF_STATE;
  const paramsBase = sb + OFF_PARAMS;
  const decayBase = sb + OFF_DECAY;
  const fractionBase = sb + OFF_FRACTION;
  const metricsBase = sb + OFF_METRICS;

  store<f64>(paramsBase + 0 * 8, lambda);
  store<f64>(paramsBase + 1 * 8, beta);
  store<f64>(paramsBase + 2 * 8, p0);
  store<f64>(paramsBase + 3 * 8, tfuel0);
  store<f64>(paramsBase + 4 * 8, tmod0);
  store<f64>(paramsBase + 5 * 8, cfuel);
  store<f64>(paramsBase + 6 * 8, cmod);
  store<f64>(paramsBase + 7 * 8, ua);
  store<f64>(paramsBase + 8 * 8, alphaF);
  store<f64>(paramsBase + 9 * 8, alphaM);

  // Initial states: n = 1.0, Tf = tfuel0, Tm = tmod0
  store<f64>(stateBase + 0 * 8, 1.0);
  store<f64>(stateBase + 7 * 8, tfuel0);
  store<f64>(stateBase + 8 * 8, tmod0);

  // Equilibrium precursors: C_i = fraction_i / (lambda * decay_i)
  for (let i: usize = 0; i < 6; i++) {
    const dec = load<f64>(decayBase + i * 8);
    const frac = load<f64>(fractionBase + i * 8);
    const cEq = dec > 0.0 ? frac / (lambda * dec) : 0.0;
    store<f64>(stateBase + (1 + i) * 8, cEq);
  }

  // Init metrics
  store<f64>(metricsBase + 0 * 8, p0 / 1e6); // peakPowerMW
  store<f64>(metricsBase + 1 * 8, tfuel0); // peakFuelTempK
  store<f64>(metricsBase + 2 * 8, p0 / 1e6); // finalPowerMW
}

export function point_kinetics_set_delayed_group(groupIndex: i32, decay: f64, fraction: f64): void {
  const sb = ensureScratch();
  if (groupIndex >= 0 && groupIndex < 6) {
    store<f64>(sb + OFF_DECAY + (<usize>groupIndex) * 8, decay);
    store<f64>(sb + OFF_FRACTION + (<usize>groupIndex) * 8, fraction);
  }
}

function compute_derivatives(sb: usize, yBase: usize, outBase: usize, curRho: f64): void {
  const paramsBase = sb + OFF_PARAMS;
  const decayBase = sb + OFF_DECAY;
  const fractionBase = sb + OFF_FRACTION;
  const lambda = load<f64>(paramsBase + 0 * 8);
  const beta = load<f64>(paramsBase + 1 * 8);
  const p0 = load<f64>(paramsBase + 2 * 8);
  const cfuel = load<f64>(paramsBase + 5 * 8);
  const cmod = load<f64>(paramsBase + 6 * 8);
  const ua = load<f64>(paramsBase + 7 * 8);

  const curN = load<f64>(yBase + 0 * 8);
  const curTf = load<f64>(yBase + 7 * 8);
  const curTm = load<f64>(yBase + 8 * 8);

  let sumDecay: f64 = 0.0;
  for (let i: usize = 0; i < 6; i++) {
    const decay = load<f64>(decayBase + i * 8);
    const cVal = load<f64>(yBase + (1 + i) * 8);
    sumDecay += decay * cVal;

    const frac = load<f64>(fractionBase + i * 8);
    const dCi = (frac / lambda) * curN - decay * cVal;
    store<f64>(outBase + (1 + i) * 8, dCi);
  }

  const dn = ((curRho - beta) / lambda) * curN + sumDecay;
  store<f64>(outBase + 0 * 8, dn);

  const qTrans = ua * (curTf - curTm);
  const dTf = (p0 * curN - qTrans) / cfuel;
  const dTm = (qTrans - p0 * curN * 0.95) / cmod;

  store<f64>(outBase + 7 * 8, dTf);
  store<f64>(outBase + 8 * 8, dTm);
}

export function point_kinetics_rk4_step(dt: f64, rho: f64): void {
  const sb = ensureScratch();
  const stateBase = sb + OFF_STATE;
  const k1Base = sb + OFF_K1;
  const k2Base = sb + OFF_K2;
  const k3Base = sb + OFF_K3;
  const k4Base = sb + OFF_K4;
  const yTempBase = sb + OFF_Y_TEMP;

  // 1. k1 = deriv(state, rho)
  compute_derivatives(sb, stateBase, k1Base, rho);

  // 2. y_temp = state + 0.5 * dt * k1
  const halfDt: f64 = 0.5 * dt;
  const n_half1: f64 = load<f64>(stateBase + 0 * 8) + halfDt * load<f64>(k1Base + 0 * 8);
  store<f64>(yTempBase + 0 * 8, n_half1 > 0.0 ? n_half1 : 0.0);

  for (let i: usize = 0; i < 6; i++) {
    const cVal = load<f64>(stateBase + (1 + i) * 8) + halfDt * load<f64>(k1Base + (1 + i) * 8);
    store<f64>(yTempBase + (1 + i) * 8, cVal > 0.0 ? cVal : 0.0);
  }
  store<f64>(yTempBase + 7 * 8, load<f64>(stateBase + 7 * 8) + halfDt * load<f64>(k1Base + 7 * 8));
  store<f64>(yTempBase + 8 * 8, load<f64>(stateBase + 8 * 8) + halfDt * load<f64>(k1Base + 8 * 8));

  // 3. k2 = deriv(y_temp, rho)
  compute_derivatives(sb, yTempBase, k2Base, rho);

  // 4. y_temp = state + 0.5 * dt * k2
  const n_half2: f64 = load<f64>(stateBase + 0 * 8) + halfDt * load<f64>(k2Base + 0 * 8);
  store<f64>(yTempBase + 0 * 8, n_half2 > 0.0 ? n_half2 : 0.0);

  for (let i: usize = 0; i < 6; i++) {
    const cVal = load<f64>(stateBase + (1 + i) * 8) + halfDt * load<f64>(k2Base + (1 + i) * 8);
    store<f64>(yTempBase + (1 + i) * 8, cVal > 0.0 ? cVal : 0.0);
  }
  store<f64>(yTempBase + 7 * 8, load<f64>(stateBase + 7 * 8) + halfDt * load<f64>(k2Base + 7 * 8));
  store<f64>(yTempBase + 8 * 8, load<f64>(stateBase + 8 * 8) + halfDt * load<f64>(k2Base + 8 * 8));

  // 5. k3 = deriv(y_temp, rho)
  compute_derivatives(sb, yTempBase, k3Base, rho);

  // 6. y_temp = state + dt * k3
  const n_full: f64 = load<f64>(stateBase + 0 * 8) + dt * load<f64>(k3Base + 0 * 8);
  store<f64>(yTempBase + 0 * 8, n_full > 0.0 ? n_full : 0.0);

  for (let i: usize = 0; i < 6; i++) {
    const cVal = load<f64>(stateBase + (1 + i) * 8) + dt * load<f64>(k3Base + (1 + i) * 8);
    store<f64>(yTempBase + (1 + i) * 8, cVal > 0.0 ? cVal : 0.0);
  }
  store<f64>(yTempBase + 7 * 8, load<f64>(stateBase + 7 * 8) + dt * load<f64>(k3Base + 7 * 8));
  store<f64>(yTempBase + 8 * 8, load<f64>(stateBase + 8 * 8) + dt * load<f64>(k3Base + 8 * 8));

  // 7. k4 = deriv(y_temp, rho)
  compute_derivatives(sb, yTempBase, k4Base, rho);

  // 8. Update state = state + (dt / 6) * (k1 + 2*k2 + 2*k3 + k4)
  const dt6: f64 = dt / 6.0;
  const n_new: f64 =
    load<f64>(stateBase + 0 * 8) +
    dt6 *
      (load<f64>(k1Base + 0 * 8) +
        2.0 * load<f64>(k2Base + 0 * 8) +
        2.0 * load<f64>(k3Base + 0 * 8) +
        load<f64>(k4Base + 0 * 8));
  store<f64>(stateBase + 0 * 8, n_new > 0.0 ? n_new : 0.0);

  for (let i: usize = 0; i < 6; i++) {
    const c_new: f64 =
      load<f64>(stateBase + (1 + i) * 8) +
      dt6 *
        (load<f64>(k1Base + (1 + i) * 8) +
          2.0 * load<f64>(k2Base + (1 + i) * 8) +
          2.0 * load<f64>(k3Base + (1 + i) * 8) +
          load<f64>(k4Base + (1 + i) * 8));
    store<f64>(stateBase + (1 + i) * 8, c_new > 0.0 ? c_new : 0.0);
  }

  const tf_new: f64 =
    load<f64>(stateBase + 7 * 8) +
    dt6 *
      (load<f64>(k1Base + 7 * 8) +
        2.0 * load<f64>(k2Base + 7 * 8) +
        2.0 * load<f64>(k3Base + 7 * 8) +
        load<f64>(k4Base + 7 * 8));
  store<f64>(stateBase + 7 * 8, tf_new);

  const tm_new: f64 =
    load<f64>(stateBase + 8 * 8) +
    dt6 *
      (load<f64>(k1Base + 8 * 8) +
        2.0 * load<f64>(k2Base + 8 * 8) +
        2.0 * load<f64>(k3Base + 8 * 8) +
        load<f64>(k4Base + 8 * 8));
  store<f64>(stateBase + 8 * 8, tm_new);
}

export function point_kinetics_simulate(
  duration: f64,
  dt: f64,
  extRho0: f64,
  scramTime: f64,
  sampleInterval: f64,
): i32 {
  const sb = ensureScratch();
  const stateBase = sb + OFF_STATE;
  const paramsBase = sb + OFF_PARAMS;
  const metricsBase = sb + OFF_METRICS;

  const p0 = load<f64>(paramsBase + 2 * 8);
  const tfuel0 = load<f64>(paramsBase + 3 * 8);
  const tmod0 = load<f64>(paramsBase + 4 * 8);
  const alphaF = load<f64>(paramsBase + 8 * 8);
  const alphaM = load<f64>(paramsBase + 9 * 8);
  const p0_MW = p0 / 1e6;

  let peakPowerMW: f64 = p0_MW;
  let peakFuelTempK: f64 = tfuel0;

  const totalSteps: i32 = <i32>Math.ceil(duration / dt);
  const sampleSteps: i32 = <i32>Math.max(1.0, Math.floor(sampleInterval / dt));

  let sampleCount: i32 = 0;
  const RECORD_SIZE: usize = 12 * 8; // 96 bytes
  const maxSamples: usize = <usize>((totalSteps / sampleSteps) + 4);
  const minSamples: usize = maxSamples > 1024 ? maxSamples : 1024;
  const trajBase = ensureTrajectory(minSamples * RECORD_SIZE);

  for (let step: i32 = 0; step <= totalSteps; step++) {
    const t: f64 = (<f64>step) * dt;

    const n = load<f64>(stateBase + 0 * 8);
    const tfuel = load<f64>(stateBase + 7 * 8);
    const tmod = load<f64>(stateBase + 8 * 8);

    // Reactivity calculation: rho = ext + scram + Doppler + MTC
    let rho: f64 = extRho0;
    if (t >= scramTime) {
      rho -= 0.05; // -5000 pcm negative SCRAM insertion
    }
    const deltaTfuel = tfuel - tfuel0;
    const deltaTmod = tmod - tmod0;
    rho += alphaF * deltaTfuel;
    rho += alphaM * deltaTmod;

    const currentPowerMW = n * p0_MW;
    if (currentPowerMW > peakPowerMW) peakPowerMW = currentPowerMW;
    if (tfuel > peakFuelTempK) peakFuelTempK = tfuel;

    // Sample recording
    if (step % sampleSteps == 0 || step == totalSteps) {
      const recPtr = trajBase + (<usize>sampleCount) * RECORD_SIZE;
      store<f64>(recPtr + 0 * 8, t);
      store<f64>(recPtr + 1 * 8, n);
      store<f64>(recPtr + 2 * 8, currentPowerMW);
      store<f64>(recPtr + 3 * 8, rho * 1e5); // reactivityPcm
      store<f64>(recPtr + 4 * 8, tfuel);
      store<f64>(recPtr + 5 * 8, tmod);
      for (let i: usize = 0; i < 6; i++) {
        store<f64>(recPtr + (6 + i) * 8, load<f64>(stateBase + (1 + i) * 8));
      }
      sampleCount++;
    }

    if (step < totalSteps) {
      point_kinetics_rk4_step(dt, rho);
    }
  }

  const finalN = load<f64>(stateBase + 0 * 8);
  store<f64>(metricsBase + 0 * 8, peakPowerMW);
  store<f64>(metricsBase + 1 * 8, peakFuelTempK);
  store<f64>(metricsBase + 2 * 8, finalN * p0_MW);

  return sampleCount;
}

export function point_kinetics_get_peak_power_mw(): f64 {
  return load<f64>(ensureScratch() + OFF_METRICS + 0 * 8);
}

export function point_kinetics_get_peak_fuel_temp_k(): f64 {
  return load<f64>(ensureScratch() + OFF_METRICS + 1 * 8);
}

export function point_kinetics_get_final_power_mw(): f64 {
  return load<f64>(ensureScratch() + OFF_METRICS + 2 * 8);
}
