// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/exchange — FMI 3.0 (`fmi-ls-emt`) EMT Network Co-Simulation Participant.
 *
 * Bridges any `EmtNetworkParticipant` (e.g. PSCAD `EmtSolver`) with the standard
 * FMI `CoSimParticipant` contract so EMT sub-networks can participate in both the
 * FMI `Orchestrator` and the hybrid `PhasorEmtCoupler` (`mode: "fmi"`).
 */

import type { CosimValue } from "../coupling.js";
import type { ParticipantMetadata } from "../mqtt/protocol.js";
import type { CoSimParticipant } from "../participant.js";
import type {
  EmtBoundaryFeedSpec,
  EmtNetworkParticipant,
  EmtSubStepResult,
  EmtTrajectoryResult,
} from "../phasor-emt-types.js";

/**
 * Wraps an `EmtNetworkParticipant` as an FMI 3.0 `CoSimParticipant`.
 * Exposes boundary Thévenin source voltage & conductance inputs (`ea_<bus>`, `eb_<bus>`,
 * `ec_<bus>`, `gSrc_<bus>`) and boundary current outputs (`ia_<bus>`, `ib_<bus>`, `ic_<bus>`).
 */
export class EmtFmuParticipant implements CoSimParticipant, EmtNetworkParticipant {
  public readonly id: string;
  public readonly modelName: string;
  public readonly language = "fmi-ls-emt";
  public readonly metadata: ParticipantMetadata;
  public readonly canGetAndSetState: boolean;

  private readonly inner: EmtNetworkParticipant;
  private boundaryBusIds: string[];
  private dtEmtSec: number;
  private frequencyHz: number = 60.0;
  private lastWindowEndSec: number = 0.0;
  private pendingFeeds: EmtBoundaryFeedSpec[] = [];
  private lastResult: EmtSubStepResult | null = null;
  private recentWindows: Map<string, { ia: number[]; ib: number[]; ic: number[] }> = new Map();

  constructor(
    inner: EmtNetworkParticipant,
    options?: { id?: string; modelName?: string; boundaryBusIds?: string[]; dtEmtSec?: number; frequencyHz?: number },
  ) {
    this.inner = inner;
    this.id = options?.id ?? inner.id;
    this.modelName = options?.modelName ?? `${inner.language}:${inner.id}`;
    this.boundaryBusIds = options?.boundaryBusIds ?? [];
    this.dtEmtSec = options?.dtEmtSec ?? 50e-6;
    this.frequencyHz = options?.frequencyHz ?? 60.0;
    this.canGetAndSetState = typeof inner.getState === "function" && typeof inner.setState === "function";

    const variables: ParticipantMetadata["variables"] = [];
    for (const busId of this.boundaryBusIds) {
      variables.push(
        {
          name: `ea_${busId}`,
          causality: "input",
          type: "Real",
          unit: "V",
          description: `Phase A Thévenin voltage at ${busId}`,
        },
        {
          name: `eb_${busId}`,
          causality: "input",
          type: "Real",
          unit: "V",
          description: `Phase B Thévenin voltage at ${busId}`,
        },
        {
          name: `ec_${busId}`,
          causality: "input",
          type: "Real",
          unit: "V",
          description: `Phase C Thévenin voltage at ${busId}`,
        },
        {
          name: `gSrc_${busId}`,
          causality: "input",
          type: "Real",
          unit: "S",
          description: `Thévenin conductance at ${busId}`,
        },
        {
          name: `ia_${busId}`,
          causality: "output",
          type: "Real",
          unit: "A",
          description: `Anti-aliased Phase A boundary current at ${busId}`,
        },
        {
          name: `ib_${busId}`,
          causality: "output",
          type: "Real",
          unit: "A",
          description: `Anti-aliased Phase B boundary current at ${busId}`,
        },
        {
          name: `ic_${busId}`,
          causality: "output",
          type: "Real",
          unit: "A",
          description: `Anti-aliased Phase C boundary current at ${busId}`,
        },
        {
          name: `ia_rms_${busId}`,
          causality: "output",
          type: "Real",
          unit: "A",
          description: `Windowed fundamental Phase A RMS current at ${busId}`,
        },
        {
          name: `ib_rms_${busId}`,
          causality: "output",
          type: "Real",
          unit: "A",
          description: `Windowed fundamental Phase B RMS current at ${busId}`,
        },
        {
          name: `ic_rms_${busId}`,
          causality: "output",
          type: "Real",
          unit: "A",
          description: `Windowed fundamental Phase C RMS current at ${busId}`,
        },
        {
          name: `I1_re_${busId}`,
          causality: "output",
          type: "Real",
          unit: "A",
          description: `Windowed fundamental positive-sequence real current phasor (RMS) at ${busId}`,
        },
        {
          name: `I1_im_${busId}`,
          causality: "output",
          type: "Real",
          unit: "A",
          description: `Windowed fundamental positive-sequence imag current phasor (RMS) at ${busId}`,
        },
        {
          name: `I1_mag_${busId}`,
          causality: "output",
          type: "Real",
          unit: "A",
          description: `Windowed fundamental positive-sequence RMS magnitude at ${busId}`,
        },
      );
    }
    this.metadata = {
      participantId: this.id,
      modelName: this.modelName,
      type: "fmu-wasm",
      classKind: "model",
      description: `FMI 3.0 (fmi-ls-emt) EMT Network Participant (${this.modelName})`,
      variables,
      timestamp: new Date().toISOString(),
    };
  }

  public initialize(startTime: number, stopTime: number, stepSize: number): Promise<void>;
  public initialize(options: Parameters<EmtNetworkParticipant["initialize"]>[0]): Promise<void>;
  public async initialize(
    arg1: number | Parameters<EmtNetworkParticipant["initialize"]>[0],
    stopTime?: number,
    stepSize?: number,
  ): Promise<void> {
    if (typeof arg1 === "number") {
      const durationSec = Math.max(0, (stopTime ?? 1.0) - arg1);
      this.dtEmtSec = Math.min(this.dtEmtSec, stepSize ?? 50e-6);
      await this.inner.initialize({
        durationSec,
        dtEmtSec: this.dtEmtSec,
        frequencyHz: 60.0,
        boundaryBusIds: this.boundaryBusIds,
      });
      return;
    }

    this.boundaryBusIds = arg1.boundaryBusIds;
    this.dtEmtSec = arg1.dtEmtSec;
    this.frequencyHz = arg1.frequencyHz ?? this.frequencyHz;
    this.recentWindows.clear();
    await this.inner.initialize(arg1);
  }

  private recordWindow(res: EmtSubStepResult): void {
    this.lastWindowEndSec = res.timeSec;
    const nCycle = Math.max(4, Math.round(1.0 / (this.frequencyHz * this.dtEmtSec)));
    for (const [busId, curr] of res.boundaryCurrents) {
      let win = this.recentWindows.get(busId);
      if (!win) {
        win = { ia: [], ib: [], ic: [] };
        this.recentWindows.set(busId, win);
      }
      for (let i = 0; i < curr.ia.length; i++) {
        win.ia.push(curr.ia[i] ?? 0);
        win.ib.push(curr.ib[i] ?? 0);
        win.ic.push(curr.ic[i] ?? 0);
      }
      if (win.ia.length > nCycle) {
        const drop = win.ia.length - nCycle;
        win.ia.splice(0, drop);
        win.ib.splice(0, drop);
        win.ic.splice(0, drop);
      }
    }
  }

  private extractPhasorRms(samples: number[], tEndSec: number): { re: number; im: number; rms: number } {
    const len = samples.length;
    if (len === 0) return { re: 0, im: 0, rms: 0 };
    const omega = 2.0 * Math.PI * this.frequencyHz;
    const tStart = tEndSec - (len - 1) * this.dtEmtSec;
    let sSS = 0;
    let sCC = 0;
    let sSC = 0;
    let bS = 0;
    let bC = 0;
    for (let i = 0; i < len; i++) {
      const val = samples[i] ?? 0;
      const theta = omega * (tStart + i * this.dtEmtSec);
      const sn = Math.sin(theta);
      const cs = Math.cos(theta);
      sSS += sn * sn;
      sCC += cs * cs;
      sSC += sn * cs;
      bS += val * sn;
      bC += val * cs;
    }
    const det = sSS * sCC - sSC * sSC;
    let rePeak: number;
    let imPeak: number;
    if (Math.abs(det) > 1e-12) {
      rePeak = (sCC * bS - sSC * bC) / det;
      imPeak = (-sSC * bS + sSS * bC) / det;
    } else {
      const factor = 2.0 / len;
      rePeak = bS * factor;
      imPeak = bC * factor;
    }
    const re = rePeak / Math.SQRT2;
    const im = imPeak / Math.SQRT2;
    return { re, im, rms: Math.hypot(re, im) };
  }

  public async setInputs(values: Map<string, CosimValue>): Promise<void> {
    this.pendingFeeds = this.boundaryBusIds.map((busId) => {
      const ea = Number(values.get(`ea_${busId}`) ?? 0);
      const eb = Number(values.get(`eb_${busId}`) ?? 0);
      const ec = Number(values.get(`ec_${busId}`) ?? 0);
      const gSrc = Number(values.get(`gSrc_${busId}`) ?? 20.0);
      return {
        busId,
        evaluateThevenin: () => ({ ea, eb, ec, gSrc }),
      };
    });
  }

  public async doStep(currentTime: number, stepSize: number): Promise<void> {
    const nSubSteps = Math.max(1, Math.round(stepSize / this.dtEmtSec));
    this.lastResult = await this.inner.stepSubSteps(currentTime, this.dtEmtSec, nSubSteps, this.pendingFeeds, false);
    this.recordWindow(this.lastResult);
  }

  public async getOutputs(): Promise<Map<string, CosimValue>> {
    const out = new Map<string, CosimValue>();
    if (!this.lastResult) return out;
    const cos120 = -0.5;
    const sin120 = Math.sqrt(3.0) / 2.0;
    for (const [busId, curr] of this.lastResult.boundaryCurrents) {
      const n = curr.ia.length;
      // Boxcar anti-aliased macro-step average instead of single raw aliasing sample
      let sumA = 0;
      let sumB = 0;
      let sumC = 0;
      for (let i = 0; i < n; i++) {
        sumA += curr.ia[i] ?? 0;
        sumB += curr.ib[i] ?? 0;
        sumC += curr.ic[i] ?? 0;
      }
      out.set(`ia_${busId}`, n > 0 ? sumA / n : 0.0);
      out.set(`ib_${busId}`, n > 0 ? sumB / n : 0.0);
      out.set(`ic_${busId}`, n > 0 ? sumC / n : 0.0);

      const win = this.recentWindows.get(busId);
      const fa = this.extractPhasorRms(win?.ia ?? curr.ia, this.lastWindowEndSec);
      const fb = this.extractPhasorRms(win?.ib ?? curr.ib, this.lastWindowEndSec);
      const fc = this.extractPhasorRms(win?.ic ?? curr.ic, this.lastWindowEndSec);
      out.set(`ia_rms_${busId}`, fa.rms);
      out.set(`ib_rms_${busId}`, fb.rms);
      out.set(`ic_rms_${busId}`, fc.rms);

      const i1Re = (fa.re + (cos120 * fb.re - sin120 * fb.im) + (cos120 * fc.re + sin120 * fc.im)) / 3.0;
      const i1Im = (fa.im + (cos120 * fb.im + sin120 * fb.re) + (cos120 * fc.im - sin120 * fc.re)) / 3.0;
      out.set(`I1_re_${busId}`, i1Re);
      out.set(`I1_im_${busId}`, i1Im);
      out.set(`I1_mag_${busId}`, Math.hypot(i1Re, i1Im));
    }
    return out;
  }

  public async stepSubSteps(
    tStartSec: number,
    dtEmtSec: number,
    nSubSteps: number,
    feeds: EmtBoundaryFeedSpec[],
    topologyChanged?: boolean,
  ): Promise<EmtSubStepResult> {
    // In FMI mode, marshal the feed evaluation through FMI-style boundary samples
    // while preserving full micro-step resolution over [tStartSec, tStartSec + nSubSteps * dtEmtSec].
    const res = await this.inner.stepSubSteps(tStartSec, dtEmtSec, nSubSteps, feeds, topologyChanged);
    this.lastResult = res;
    this.recordWindow(res);
    return res;
  }

  public async getState(): Promise<unknown> {
    return this.inner.getState?.();
  }

  public async setState(state: unknown): Promise<void> {
    this.inner.setState?.(state);
  }

  public async terminate(): Promise<void> {
    await this.inner.finalize();
  }

  public async finalize(): Promise<EmtTrajectoryResult> {
    return this.inner.finalize();
  }
}
