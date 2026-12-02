// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { verifyControlLoopStability, verifyEmbeddedConcurrency } from "../src/formal/embedded-concurrency-verifier.js";

describe("@modelscript/c Embedded Concurrency & MISRA C:2023 Verification", () => {
  test("detects unprotected ISR shared write race (MISRA_22_11_DATA_RACE)", () => {
    const src = `
uint32_t tick_count = 0;

__attribute__((interrupt)) void SysTick_Handler(void) {
  tick_count++;
}

void main_loop(void) {
  tick_count = 0;
}
`;
    const res = verifyEmbeddedConcurrency(src);
    assert.equal(res.verified, false);
    assert.ok(res.isrFunctions.includes("SysTick_Handler"));
    const race = res.diagnostics.find((d) => d.code === "MISRA_22_11_DATA_RACE");
    assert.ok(race, `Expected MISRA_22_11_DATA_RACE, got: ${JSON.stringify(res.diagnostics)}`);
    assert.equal(race.variable, "tick_count");
  });

  test("allows ISR-shared access protected by __disable_irq() / __enable_irq() and taskENTER_CRITICAL()", () => {
    const irqProtectedSrc = `
uint32_t sample_count = 0;

ISR(TIMER1_COMPA_vect) {
  sample_count++;
}

uint32_t read_samples(void) {
  __disable_irq();
  uint32_t val = sample_count;
  __enable_irq();
  return val;
}
`;
    const res1 = verifyEmbeddedConcurrency(irqProtectedSrc);
    assert.equal(
      res1.verified,
      true,
      `IRQ-disabled critical section should verify cleanly, got: ${JSON.stringify(res1.diagnostics)}`,
    );
    assert.ok(res1.isrFunctions.includes("ISR(TIMER1_COMPA_vect)"));

    const rtosProtectedSrc = `
int32_t encoder_pos = 0;

// @isr
void encoder_isr(void) {
  encoder_pos += 1;
}

void reset_encoder(void) {
  taskENTER_CRITICAL();
  encoder_pos = 0;
  taskEXIT_CRITICAL();
}
`;
    const res2 = verifyEmbeddedConcurrency(rtosProtectedSrc);
    assert.equal(
      res2.verified,
      true,
      `taskENTER_CRITICAL/taskEXIT_CRITICAL should verify cleanly, got: ${JSON.stringify(res2.diagnostics)}`,
    );
    assert.ok(res2.isrFunctions.includes("encoder_isr"));
  });

  test("allows _Atomic qualified shared variables and pthread_mutex protected tasks", () => {
    const atomicSrc = `
_Atomic uint32_t rx_bytes = 0;

void uart_isr(void) {
  rx_bytes += 1;
}

uint32_t get_rx_bytes(void) {
  return rx_bytes;
}
`;
    const atomicRes = verifyEmbeddedConcurrency(atomicSrc, { isrFunctions: ["uart_isr"] });
    assert.equal(
      atomicRes.verified,
      true,
      `_Atomic variable should verify cleanly, got: ${JSON.stringify(atomicRes.diagnostics)}`,
    );

    const mutexSrc = `
int shared_total = 0;
pthread_mutex_t bus_lock;

void task_producer(void) {
  pthread_mutex_lock(&bus_lock);
  shared_total += 5;
  pthread_mutex_unlock(&bus_lock);
}

void task_consumer(void) {
  pthread_mutex_lock(&bus_lock);
  int snap = shared_total;
  pthread_mutex_unlock(&bus_lock);
}
`;
    const mutexRes = verifyEmbeddedConcurrency(mutexSrc, {
      isrFunctions: ["task_producer", "task_consumer"],
    });
    assert.equal(
      mutexRes.verified,
      true,
      `Mutex-protected concurrent tasks should verify cleanly, got: ${JSON.stringify(mutexRes.diagnostics)}`,
    );
  });

  test("detects non-atomic 64-bit torn access on 32-bit target (MISRA_TORN_64BIT_ACCESS)", () => {
    const src = `
volatile uint64_t monotonic_us = 0;
double sensor_energy = 0.0;

__attribute__((interrupt)) void hrtimer_isr(void) {
  monotonic_us += 100;
  sensor_energy += 0.5;
}

uint64_t read_time_us(void) {
  return monotonic_us;
}

double read_energy(void) {
  return sensor_energy;
}
`;
    const res32 = verifyEmbeddedConcurrency(src, { pointerBits: 32 });
    assert.equal(res32.verified, false);
    const tornUs = res32.diagnostics.find((d) => d.code === "MISRA_TORN_64BIT_ACCESS" && d.variable === "monotonic_us");
    const tornEnergy = res32.diagnostics.find(
      (d) => d.code === "MISRA_TORN_64BIT_ACCESS" && d.variable === "sensor_energy",
    );
    assert.ok(tornUs, `Expected MISRA_TORN_64BIT_ACCESS on monotonic_us, got: ${JSON.stringify(res32.diagnostics)}`);
    assert.ok(
      tornEnergy,
      `Expected MISRA_TORN_64BIT_ACCESS on sensor_energy, got: ${JSON.stringify(res32.diagnostics)}`,
    );

    // Protected _Atomic(uint64_t) on 32-bit is clean
    const safeSrc = `
_Atomic(uint64_t) monotonic_us = 0;
__attribute__((interrupt)) void hrtimer_isr(void) {
  monotonic_us += 100;
}
uint64_t read_time_us(void) {
  return monotonic_us;
}
`;
    const safeRes = verifyEmbeddedConcurrency(safeSrc, { pointerBits: 32 });
    assert.equal(
      safeRes.verified,
      true,
      `Expected _Atomic(uint64_t) to be clean, got: ${JSON.stringify(safeRes.diagnostics)}`,
    );
  });

  test("detects missing volatile on ISR-mutated flag polled in while (!flag) (MISRA_MISSING_VOLATILE)", () => {
    const buggySrc = `
int dma_done = 0;

__attribute__((interrupt)) void dma_isr(void) {
  dma_done = 1;
}

void wait_for_dma(void) {
  while (!dma_done) {
  }
}
`;
    const buggyRes = verifyEmbeddedConcurrency(buggySrc);
    assert.equal(buggyRes.verified, false);
    const missingVol = buggyRes.diagnostics.find(
      (d) => d.code === "MISRA_MISSING_VOLATILE" && d.variable === "dma_done",
    );
    assert.ok(missingVol, `Expected MISRA_MISSING_VOLATILE on dma_done, got: ${JSON.stringify(buggyRes.diagnostics)}`);

    const fixedSrc = `
volatile int dma_done = 0;

__attribute__((interrupt)) void dma_isr(void) {
  dma_done = 1;
}

void wait_for_dma(void) {
  while (!dma_done) {
  }
}
`;
    const fixedRes = verifyEmbeddedConcurrency(fixedSrc);
    assert.equal(
      fixedRes.verified,
      true,
      `volatile flag polled in while (!flag) should verify cleanly, got: ${JSON.stringify(fixedRes.diagnostics)}`,
    );
  });
});

describe("@modelscript/c Control-Loop Stability & Numerical Verification", () => {
  test("verifies stable damped IIR filter and affine-correlated feedback loop", () => {
    const iirSrc = `
double step(double u) {
  static double y = 0.0;
  y = 0.9 * y + 0.1 * u;
  return y;
}
`;
    const iirRes = verifyControlLoopStability(iirSrc, {
      steps: 50,
      inputBounds: { u: { min: -1, max: 1 } },
    });
    assert.equal(iirRes.verified, true, `Expected clean IIR filter, got: ${JSON.stringify(iirRes.diagnostics)}`);
    assert.equal(iirRes.stable, true);
    const yBounds = iirRes.finalStateBounds.y;
    assert.ok(yBounds && yBounds.min >= -1.0001 && yBounds.max <= 1.0001);

    // Correlated error-feedback form: err = u - y; y = y + 0.2 * err;
    // Equivalent to y = 0.8 * y + 0.2 * u (must NOT blow up under affine tracking!)
    const feedbackSrc = `
double step(double u) {
  static double y = 0.0;
  double err = u - y;
  y = y + 0.2 * err;
  return y;
}
`;
    const fbRes = verifyControlLoopStability(feedbackSrc, {
      steps: 50,
      inputBounds: { u: { min: -1, max: 1 } },
    });
    assert.equal(
      fbRes.verified,
      true,
      `Expected correlated feedback loop to stay bounded, got: ${JSON.stringify(fbRes.diagnostics)}`,
    );
    assert.equal(fbRes.stable, true);
    const fbY = fbRes.finalStateBounds.y;
    assert.ok(fbY && fbY.min >= -1.01 && fbY.max <= 1.01, `Unexpected bounds: ${JSON.stringify(fbY)}`);
  });

  test("verifies clamped PID controller cleanly", () => {
    const pidSrc = `
static double integral = 0.0;
static double prev_err = 0.0;

double pid_step(double setpoint, double measured) {
  double dt = 0.01;
  double err = setpoint - measured;
  integral = integral + err * dt;
  if (integral > 5.0) {
    integral = 5.0;
  }
  if (integral < -5.0) {
    integral = -5.0;
  }
  double deriv = (err - prev_err) / dt;
  prev_err = err;
  return 1.2 * err + 0.5 * integral + 0.05 * deriv;
}
`;
    const res = verifyControlLoopStability(pidSrc, {
      stepFunction: "pid_step",
      steps: 50,
      inputBounds: {
        setpoint: { min: -1, max: 1 },
        measured: { min: -1, max: 1 },
      },
    });
    assert.equal(res.verified, true, `Expected clamped PID to verify cleanly, got: ${JSON.stringify(res.diagnostics)}`);
    assert.equal(res.stable, true);
    const integ = res.finalStateBounds.integral;
    assert.ok(integ && integ.min >= -5.0 && integ.max <= 5.0);
  });

  test("flags unstable diverging control loop (CONTROL_LOOP_DIVERGENCE)", () => {
    const unstableSrc = `
double step(double u) {
  static double y = 0.0;
  y = 1.5 * y + u;
  return y;
}
`;
    const res = verifyControlLoopStability(unstableSrc, {
      steps: 50,
      inputBounds: { u: { min: -1, max: 1 } },
    });
    assert.equal(res.verified, false);
    assert.equal(res.stable, false);
    const divDiag = res.diagnostics.find((d) => d.code === "CONTROL_LOOP_DIVERGENCE");
    assert.ok(divDiag, `Expected CONTROL_LOOP_DIVERGENCE, got: ${JSON.stringify(res.diagnostics)}`);
    assert.equal(divDiag.variable, "y");
  });

  test("flags NaN/Inf generation (CONTROL_LOOP_NAN_INF) and catastrophic cancellation (CONTROL_LOOP_CANCELLATION)", () => {
    const nanInfSrc = `
double step(double u) {
  static double y = 0.0;
  double denom = u - 0.5;
  y = 0.5 * y + 1.0 / denom;
  return y;
}
`;
    const nanRes = verifyControlLoopStability(nanInfSrc, {
      steps: 10,
      inputBounds: { u: { min: 0, max: 1 } },
    });
    assert.equal(nanRes.verified, false);
    assert.equal(nanRes.stable, false);
    assert.ok(
      nanRes.diagnostics.some((d) => d.code === "CONTROL_LOOP_NAN_INF"),
      `Expected CONTROL_LOOP_NAN_INF, got: ${JSON.stringify(nanRes.diagnostics)}`,
    );

    const cancelSrc = `
double step(double u) {
  static double offset = 100000000.0;
  double shifted = offset + u;
  double diff = shifted - offset;
  return diff;
}
`;
    const cancelRes = verifyControlLoopStability(cancelSrc, {
      steps: 10,
      inputBounds: { u: { min: -1, max: 1 } },
    });
    assert.equal(cancelRes.verified, false);
    assert.ok(
      cancelRes.diagnostics.some((d) => d.code === "CONTROL_LOOP_CANCELLATION"),
      `Expected CONTROL_LOOP_CANCELLATION, got: ${JSON.stringify(cancelRes.diagnostics)}`,
    );
  });
});
