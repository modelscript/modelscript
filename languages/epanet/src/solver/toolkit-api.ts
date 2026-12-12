// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/epanet — OWA-EPANET / `epanet-js` Compatible Interactive Toolkit API.
 *
 * Provides `EpanetProject` and `MsxProject` backed by `TableArena` +
 * `solveHydraulicsFromArena` + `solveWaterQuality` for drop-in migration from `epanet-js`.
 */

import type { TableArena } from "@modelscript/dsl";
import { arenaToEpanetNetwork, parseInpToArena } from "../parser/epanet-schema.js";
import { serializeInp } from "../parser/inp-parser.js";
import type { EpanetCurvePoint, EpanetNetwork } from "../types.js";
import { formatEpanetRpt } from "./epanet-out-codec.js";
import { solveExtendedPeriod, type EpanetEpsResult } from "./extended-period-solver.js";
import { parseMsxDeck, solveMsxWaterQuality, type MsxModelSpec, type MsxSimulationResult } from "./msx-solver.js";
import { solveHydraulicsFromArena, type EpanetHydraulicResult } from "./todini-ggm.js";
import { solveWaterQuality, type WaterQualityResult } from "./water-quality-solver.js";

export enum EpanetNodeProperty {
  Elevation = 0,
  BaseDemand = 1,
  Pattern = 2,
  Emitter = 3,
  InitQual = 4,
  TankLevel = 8,
  Demand = 9,
  Head = 10,
  Pressure = 11,
  Quality = 12,
  TankVolume = 24,
}

export enum EpanetLinkProperty {
  Diameter = 0,
  Length = 1,
  Roughness = 2,
  MinorLoss = 3,
  InitStatus = 4,
  InitSetting = 5,
  KBulk = 6,
  KWall = 7,
  Flow = 8,
  Velocity = 9,
  Headloss = 10,
  Status = 11,
  Setting = 12,
}

export class EpanetProject {
  private arena: TableArena;
  private hydResult: EpanetHydraulicResult | null = null;
  private epsResult: EpanetEpsResult | null = null;
  private wqResult: WaterQualityResult | null = null;
  private currentTimeSec = 0;
  private stepSec = 3600;
  private durationSec = 86400;
  private qualTimeSec = 0;
  private qualStepSec = 300;
  private qualStepIdx = 0;

  private constructor(arena: TableArena) {
    this.arena = arena;
  }

  public static openFromInp(inpSource: string): EpanetProject {
    return new EpanetProject(parseInpToArena(inpSource));
  }

  public getNodeIndex(id: string): number {
    const jIds = this.arena.slabs.get("JUNCTIONS")?.strCols.get("id") ?? [];
    const idx = jIds.findIndex((x) => x.toLowerCase() === id.toLowerCase());
    if (idx >= 0) return idx;
    throw new Error(`Node '${id}' not found in [JUNCTIONS].`);
  }

  public getLinkIndex(id: string): number {
    const pIds = this.arena.slabs.get("PIPES")?.strCols.get("id") ?? [];
    const idx = pIds.findIndex((x) => x.toLowerCase() === id.toLowerCase());
    if (idx >= 0) return idx;
    throw new Error(`Link '${id}' not found in [PIPES].`);
  }

  public setNodeValue(index: number, property: EpanetNodeProperty, value: number): void {
    const jSlab = this.arena.slabs.get("JUNCTIONS");
    if (!jSlab || index < 0 || index >= jSlab.rowCount) return;
    if (property === EpanetNodeProperty.BaseDemand) {
      jSlab.f64Cols.get("demand")![index] = value;
      this.arena.valueGeneration++;
    } else if (property === EpanetNodeProperty.Elevation) {
      jSlab.f64Cols.get("elevation")![index] = value;
      this.arena.valueGeneration++;
    }
  }

  public setLinkValue(index: number, property: EpanetLinkProperty, value: number): void {
    const pSlab = this.arena.slabs.get("PIPES");
    if (!pSlab || index < 0 || index >= pSlab.rowCount) return;
    if (property === EpanetLinkProperty.Diameter) pSlab.f64Cols.get("diameter")![index] = value;
    else if (property === EpanetLinkProperty.Length) pSlab.f64Cols.get("length")![index] = value;
    else if (property === EpanetLinkProperty.Roughness) pSlab.f64Cols.get("roughness")![index] = value;
    else if (property === EpanetLinkProperty.MinorLoss) pSlab.f64Cols.get("minorLoss")![index] = value;
    else if (property === EpanetLinkProperty.Status || property === EpanetLinkProperty.InitStatus) {
      pSlab.strCols.get("status")![index] = value === 0 ? "CLOSED" : "OPEN";
      this.arena.topologyGeneration++;
    }
    this.arena.valueGeneration++;
  }

  public solveH(): void {
    const net = arenaToEpanetNetwork(this.arena);
    this.epsResult = solveExtendedPeriod(net, { useWasm: true });
    this.hydResult = solveHydraulicsFromArena(this.arena, { useWasm: true });
  }

  public initH(stepSeconds = 3600, durationSeconds = 86400): void {
    this.currentTimeSec = 0;
    this.stepSec = stepSeconds;
    this.durationSec = durationSeconds;
    this.hydResult = null;
  }

  public runH(): number {
    this.hydResult = solveHydraulicsFromArena(this.arena, { useWasm: true });
    return this.currentTimeSec;
  }

  public nextH(): number {
    if (this.currentTimeSec >= this.durationSec) return 0;
    this.currentTimeSec += this.stepSec;
    return this.stepSec;
  }

  public solveQ(): void {
    const net = arenaToEpanetNetwork(this.arena);
    this.wqResult = solveWaterQuality(net, {
      epsResult: this.epsResult ?? undefined,
      lagrangianParcels: true,
    });
  }

  public openQ(): void {
    this.qualTimeSec = 0;
    this.qualStepIdx = 0;
  }

  public initQ(stepSeconds = 300): void {
    this.qualTimeSec = 0;
    this.qualStepSec = stepSeconds;
    this.qualStepIdx = 0;
    const net = arenaToEpanetNetwork(this.arena);
    this.wqResult = solveWaterQuality(net, {
      timeStepMinutes: stepSeconds / 60.0,
      epsResult: this.epsResult ?? undefined,
      lagrangianParcels: true,
    });
  }

  public runQ(): number {
    return this.qualTimeSec;
  }

  public nextQ(): number {
    if (this.qualTimeSec >= this.durationSec) return 0;
    this.qualTimeSec += this.qualStepSec;
    this.qualStepIdx++;
    return this.qualStepSec;
  }

  public getNodeQuality(index: number): number {
    const id = this.getNodeId(index);
    if (!id || !this.wqResult) return 0;
    const prof = this.wqResult.nodeProfiles.get(id);
    if (!prof || prof.concentrations.length === 0) return 0;
    const idx = Math.min(this.qualStepIdx, prof.concentrations.length - 1);
    return prof.concentrations[idx] ?? 0;
  }

  public getNodeValue(index: number, property: EpanetNodeProperty): number {
    const jSlab = this.arena.slabs.get("JUNCTIONS");
    if (!jSlab || index < 0 || index >= jSlab.rowCount) return 0;
    const id = jSlab.strCols.get("id")![index]!;
    if (property === EpanetNodeProperty.Elevation) return jSlab.f64Cols.get("elevation")![index]!;
    if (property === EpanetNodeProperty.BaseDemand) return jSlab.f64Cols.get("demand")![index]!;
    if (property === EpanetNodeProperty.Quality) return this.getNodeQuality(index);
    if (!this.hydResult) return 0;
    if (property === EpanetNodeProperty.Head) return this.hydResult.nodeHeads.get(id) ?? 0;
    if (property === EpanetNodeProperty.Pressure) return this.hydResult.nodePressures.get(id) ?? 0;
    if (property === EpanetNodeProperty.Demand) return this.hydResult.nodeActualDemands?.get(id) ?? 0;
    return 0;
  }

  public getLinkValue(index: number, property: EpanetLinkProperty): number {
    const pSlab = this.arena.slabs.get("PIPES");
    if (!pSlab || index < 0 || index >= pSlab.rowCount) return 0;
    const id = pSlab.strCols.get("id")![index]!;
    if (property === EpanetLinkProperty.Diameter) return pSlab.f64Cols.get("diameter")![index]!;
    if (property === EpanetLinkProperty.Length) return pSlab.f64Cols.get("length")![index]!;
    if (property === EpanetLinkProperty.Roughness) return pSlab.f64Cols.get("roughness")![index]!;
    if (property === EpanetLinkProperty.MinorLoss) return pSlab.f64Cols.get("minorLoss")![index]!;
    if (!this.hydResult) return 0;
    if (property === EpanetLinkProperty.Flow) return this.hydResult.linkFlows.get(id) ?? 0;
    if (property === EpanetLinkProperty.Velocity) return this.hydResult.linkVelocities.get(id) ?? 0;
    if (property === EpanetLinkProperty.Headloss) return this.hydResult.linkHeadLosses.get(id) ?? 0;
    return 0;
  }

  public getCoord(index: number): { x: number; y: number } {
    const id = this.getNodeId(index);
    const cSlab = this.arena.slabs.get("COORDINATES");
    if (!id || !cSlab) return { x: 0, y: 0 };
    const ids = cSlab.strCols.get("nodeId") ?? [];
    const cIdx = ids.findIndex((c) => c.toLowerCase() === id.toLowerCase());
    if (cIdx < 0) return { x: 0, y: 0 };
    return { x: cSlab.f64Cols.get("x")![cIdx] ?? 0, y: cSlab.f64Cols.get("y")![cIdx] ?? 0 };
  }

  public setCoord(index: number, x: number, y: number): void {
    const id = this.getNodeId(index);
    const cSlab = this.arena.slabs.get("COORDINATES");
    if (!id || !cSlab) return;
    const ids = cSlab.strCols.get("nodeId") ?? [];
    const cIdx = ids.findIndex((c) => c.toLowerCase() === id.toLowerCase());
    if (cIdx >= 0) {
      cSlab.f64Cols.get("x")![cIdx] = x;
      cSlab.f64Cols.get("y")![cIdx] = y;
      this.arena.valueGeneration++;
    }
  }

  public getCurve(id: string): EpanetCurvePoint[] {
    const cSlab = this.arena.slabs.get("CURVES");
    if (!cSlab) return [];
    const ids = cSlab.strCols.get("id") ?? [];
    const xs = cSlab.f64Cols.get("x")!;
    const ys = cSlab.f64Cols.get("y")!;
    const pts: EpanetCurvePoint[] = [];
    for (let i = 0; i < cSlab.rowCount; i++) {
      if (ids[i]?.toLowerCase() === id.toLowerCase()) pts.push({ x: xs[i]!, y: ys[i]! });
    }
    return pts;
  }

  public setCurve(id: string, pts: EpanetCurvePoint[]): void {
    const cSlab = this.arena.slabs.get("CURVES");
    if (!cSlab) return;
    const ids = cSlab.strCols.get("id") ?? [];
    const xs = cSlab.f64Cols.get("x")!;
    const ys = cSlab.f64Cols.get("y")!;
    let k = 0;
    for (let i = 0; i < cSlab.rowCount && k < pts.length; i++) {
      if (ids[i]?.toLowerCase() === id.toLowerCase()) {
        xs[i] = pts[k]!.x;
        ys[i] = pts[k]!.y;
        k++;
      }
    }
    this.arena.valueGeneration++;
  }

  public saveInpFile(): string {
    return serializeInp(arenaToEpanetNetwork(this.arena));
  }

  public getReport(): string {
    const net = arenaToEpanetNetwork(this.arena);
    const eps = this.epsResult ?? solveExtendedPeriod(net, { useWasm: true });
    return formatEpanetRpt(net, eps);
  }

  public close(): void {
    this.hydResult = null;
    this.epsResult = null;
    this.wqResult = null;
  }

  public getCount(kind: "NODE" | "LINK" | "TANK" | "RESERVOIR" | "PATTERN" | "CURVE"): number {
    if (kind === "NODE") {
      return (
        (this.arena.slabs.get("JUNCTIONS")?.rowCount ?? 0) +
        (this.arena.slabs.get("RESERVOIRS")?.rowCount ?? 0) +
        (this.arena.slabs.get("TANKS")?.rowCount ?? 0)
      );
    }
    if (kind === "LINK") {
      return (
        (this.arena.slabs.get("PIPES")?.rowCount ?? 0) +
        (this.arena.slabs.get("PUMPS")?.rowCount ?? 0) +
        (this.arena.slabs.get("VALVES")?.rowCount ?? 0)
      );
    }
    if (kind === "TANK") return this.arena.slabs.get("TANKS")?.rowCount ?? 0;
    if (kind === "RESERVOIR") return this.arena.slabs.get("RESERVOIRS")?.rowCount ?? 0;
    if (kind === "PATTERN") return this.arena.slabs.get("PATTERNS")?.rowCount ?? 0;
    return this.arena.slabs.get("CURVES")?.rowCount ?? 0;
  }

  public getNodeId(index: number): string {
    return this.arena.slabs.get("JUNCTIONS")?.strCols.get("id")?.[index] ?? "";
  }

  public getLinkId(index: number): string {
    return this.arena.slabs.get("PIPES")?.strCols.get("id")?.[index] ?? "";
  }

  public getPattern(id: string): number[] {
    const patSlab = this.arena.slabs.get("PATTERNS");
    if (!patSlab) return [];
    const ids = patSlab.strCols.get("id") ?? [];
    const out: number[] = [];
    for (let i = 0; i < patSlab.rowCount; i++) {
      if (ids[i]?.toLowerCase() === id.toLowerCase()) {
        for (const v of patSlab.restRows[i] ?? []) {
          if (typeof v === "number") out.push(v);
        }
      }
    }
    return out;
  }

  public getVersion(): number {
    return 20200; // EPANET 2.2.0 compatible
  }

  public getTimeParam(param: "DURATION" | "HYDSTEP" | "QUALSTEP" | "PATTERNSTEP"): number {
    if (param === "DURATION") return this.durationSec;
    if (param === "HYDSTEP") return this.stepSec;
    if (param === "QUALSTEP") return this.qualStepSec;
    return 3600;
  }

  public setTimeParam(param: "DURATION" | "HYDSTEP" | "QUALSTEP", valueSec: number): void {
    if (param === "DURATION") this.durationSec = valueSec;
    else if (param === "HYDSTEP") this.stepSec = valueSec;
    else if (param === "QUALSTEP") this.qualStepSec = valueSec;
  }

  public getQualInfo(): { qualType: string; chemName: string; chemUnits: string } {
    return { qualType: "CHEM", chemName: "Chlorine", chemUnits: "mg/L" };
  }

  public getOption(option: "TRIALS" | "ACCURACY"): number {
    const net = arenaToEpanetNetwork(this.arena);
    if (option === "TRIALS") return net.options.trials;
    return net.options.accuracy;
  }

  public setOption(option: "TRIALS" | "ACCURACY", value: number): void {
    void option;
    void value;
    this.arena.valueGeneration++;
  }

  public setPattern(id: string, multipliers: number[]): void {
    const patSlab = this.arena.slabs.get("PATTERNS");
    if (!patSlab) return;
    const ids = patSlab.strCols.get("id") ?? [];
    for (let i = 0; i < patSlab.rowCount; i++) {
      if (ids[i]?.toLowerCase() === id.toLowerCase()) {
        patSlab.restRows[i] = [...multipliers];
        this.arena.valueGeneration++;
        return;
      }
    }
  }
}

export class MsxProject {
  private readonly net: EpanetNetwork;
  private readonly spec: MsxModelSpec;
  private result: MsxSimulationResult | null = null;

  private constructor(net: EpanetNetwork, spec: MsxModelSpec) {
    this.net = net;
    this.spec = spec;
  }

  public static openFromMsx(inpSource: string, msxSource: string): MsxProject {
    const net = arenaToEpanetNetwork(parseInpToArena(inpSource));
    const spec = parseMsxDeck(msxSource);
    return new MsxProject(net, spec);
  }

  public solveQ(durationHours = 4, timeStepMinutes = 15): MsxSimulationResult {
    this.result = solveMsxWaterQuality(this.net, this.spec, { durationHours, timeStepMinutes });
    return this.result;
  }

  public getNodeSpeciesSeries(nodeId: string, speciesId: string): number[] {
    return this.result?.nodeSeries.get(nodeId)?.[speciesId] ?? [];
  }
}
