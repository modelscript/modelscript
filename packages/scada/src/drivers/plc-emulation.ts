// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Deterministic Soft-PLC Scan-Cycle Emulator for closed-loop virtual commissioning.
 */

import type { BaseElectricScadaDriver } from "./driver-spi.js";

export type PlcIoScalarValue = number | boolean | string;

export interface PlcIoBinding {
  tagId: string;
  direction: "input" | "output";
  initialValue: PlcIoScalarValue;
}

export interface PlcScanCycleConfig {
  scanIntervalMs: number;
  bindings: readonly PlcIoBinding[];
}

export interface PlcEmulationTickResult {
  tickIndex: number;
  simTimeMs: number;
  inputs: Record<string, PlcIoScalarValue>;
  outputs: Record<string, PlcIoScalarValue>;
}

export type PlcProgramStepFn = (
  inputs: Record<string, PlcIoScalarValue>,
  state: Record<string, PlcIoScalarValue>,
) => Record<string, PlcIoScalarValue>;

/**
 * Emulates a deterministic PLC scan cycle (read inputs -> execute user program -> update outputs)
 * and publishes updated I/O tags into a {@link BaseElectricScadaDriver}.
 */
export class PlcScanCycleEmulator {
  private readonly driver: BaseElectricScadaDriver;
  private readonly config: PlcScanCycleConfig;
  private readonly programStep: PlcProgramStepFn;
  private readonly inputs: Record<string, PlcIoScalarValue> = {};
  private readonly outputs: Record<string, PlcIoScalarValue> = {};
  private readonly state: Record<string, PlcIoScalarValue> = {};
  private readonly history: PlcEmulationTickResult[] = [];
  private tickIndex = 0;
  private simTimeMs = 0;

  constructor(driver: BaseElectricScadaDriver, config: PlcScanCycleConfig, programStep: PlcProgramStepFn) {
    if (!Number.isFinite(config.scanIntervalMs) || config.scanIntervalMs <= 0) {
      throw new Error(`Invalid PLC scanIntervalMs (${config.scanIntervalMs}); must be finite and > 0.`);
    }
    this.driver = driver;
    this.config = config;
    this.programStep = programStep;

    for (const binding of config.bindings) {
      if (binding.direction === "input") {
        this.inputs[binding.tagId] = binding.initialValue;
      } else {
        this.outputs[binding.tagId] = binding.initialValue;
      }
    }
  }

  /**
   * Updates an input tag value before the next scan cycle.
   */
  public setInput(tagId: string, value: PlcIoScalarValue): void {
    this.inputs[tagId] = value;
  }

  /**
   * Executes one deterministic scan cycle, advancing `simTimeMs` by `scanIntervalMs`
   * and publishing updated inputs and outputs to the driver.
   */
  public stepScanCycle(): PlcEmulationTickResult {
    this.tickIndex += 1;
    this.simTimeMs += this.config.scanIntervalMs;

    const inputSnapshot: Record<string, PlcIoScalarValue> = { ...this.inputs };
    const nextOutputs = this.programStep(inputSnapshot, this.state);

    for (const [tagId, value] of Object.entries(nextOutputs)) {
      if (value !== undefined) {
        this.outputs[tagId] = value;
      }
    }

    for (const [tagId, value] of Object.entries(this.inputs)) {
      this.driver.ingestFieldSample(tagId, value, "GOOD", this.simTimeMs);
    }
    for (const [tagId, value] of Object.entries(this.outputs)) {
      this.driver.ingestFieldSample(tagId, value, "GOOD", this.simTimeMs);
    }

    const result: PlcEmulationTickResult = {
      tickIndex: this.tickIndex,
      simTimeMs: this.simTimeMs,
      inputs: { ...this.inputs },
      outputs: { ...this.outputs },
    };
    this.history.push(result);
    return result;
  }

  /**
   * Runs `count` consecutive scan cycles and returns their tick results in order.
   */
  public runCycles(count: number): readonly PlcEmulationTickResult[] {
    if (!Number.isInteger(count) || count < 0) {
      throw new Error(`Invalid cycle count (${count}); must be a non-negative integer.`);
    }
    const batch: PlcEmulationTickResult[] = [];
    for (let i = 0; i < count; i++) {
      batch.push(this.stepScanCycle());
    }
    return batch;
  }

  /**
   * Returns a snapshot of the current PLC output values.
   */
  public getOutputs(): Record<string, PlcIoScalarValue> {
    return { ...this.outputs };
  }

  /**
   * Returns the recorded scan-cycle tick history.
   */
  public getHistory(): readonly PlcEmulationTickResult[] {
    return this.history;
  }
}
