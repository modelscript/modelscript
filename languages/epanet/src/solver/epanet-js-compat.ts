// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/epanet — Complete `epanet-js` 1-Based Compatibility Layer.
 *
 * Mirrors `epanet-js` (`Workspace`, `Project`, `NodeProperty`, `LinkProperty`,
 * `CountType`, `NodeType`, `LinkType`, `FlowUnits`, `DemandModel`, `TimeParameter`,
 * `Option`, `QualType`, `PumpType`) with 1-based indexing and full graph mutation.
 */

import { arenaToEpanetNetwork, parseInpToArena } from "../parser/epanet-schema.js";
import { serializeInp } from "../parser/inp-parser.js";
import type { EpanetFlowUnits, EpanetHeadLossModel, EpanetNetwork, EpanetRange, EpanetValveType } from "../types.js";
import { formatEpanetRpt, writeEpanetOutBinary } from "./epanet-out-codec.js";
import { solveExtendedPeriod, type EpanetEpsResult } from "./extended-period-solver.js";
import { solveHydraulics, type EpanetHydraulicResult } from "./todini-ggm.js";
import { solveWaterQuality, type WaterQualityParameter, type WaterQualityResult } from "./water-quality-solver.js";

const DUMMY_RANGE: EpanetRange = {
  startLine: 1,
  startColumn: 1,
  endLine: 1,
  endColumn: 1,
  startOffset: 0,
  endOffset: 0,
};

export enum CountType {
  NodeCount = 0,
  TankCount = 1,
  LinkCount = 2,
  PatternCount = 3,
  CurveCount = 4,
  ControlCount = 5,
  RuleCount = 6,
}

export enum NodeType {
  Junction = 0,
  Reservoir = 1,
  Tank = 2,
}

export enum LinkType {
  CVPipe = 0,
  Pipe = 1,
  Pump = 2,
  PRV = 3,
  PSV = 4,
  PBV = 5,
  FCV = 6,
  TCV = 7,
  GPV = 8,
}

export enum FlowUnits {
  CFS = 0,
  GPM = 1,
  MGD = 2,
  IMGD = 3,
  AFD = 4,
  LPS = 5,
  LPM = 6,
  MLD = 7,
  CMH = 8,
  CMD = 9,
}

export enum DemandModel {
  DDA = 0,
  PDD = 1,
}

export enum TimeParameter {
  Duration = 0,
  HydStep = 1,
  QualStep = 2,
  PatternStep = 3,
  PatternStart = 4,
  ReportStep = 5,
  ReportStart = 6,
  RuleStep = 7,
  Statistic = 8,
  Periods = 9,
}

export enum Option {
  Trials = 0,
  Accuracy = 1,
  Tolerance = 2,
  EmitExpon = 3,
  DemandMult = 4,
}

export enum QualType {
  None = 0,
  Chem = 1,
  Age = 2,
  Trace = 3,
}

export enum PumpType {
  ConstPower = 0,
  PowerFunc = 1,
  Custom = 2,
  NoCurve = 3,
}

export enum NodeProperty {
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

export enum LinkProperty {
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

const FLOW_UNIT_STRINGS: EpanetFlowUnits[] = ["CFS", "GPM", "MGD", "IMGD", "AFD", "LPS", "LPM", "MLD", "CMH", "CMD"];

export class Workspace {
  private readonly files = new Map<string, string | Uint8Array>();

  public async loadModule(): Promise<void> {
    // WASM module is bundled synchronously in @modelscript/epanet
  }

  public writeFile(filename: string, data: string | Uint8Array): void {
    this.files.set(filename, data);
  }

  public readFile(filename: string): string | Uint8Array {
    const f = this.files.get(filename);
    if (f === undefined) throw new Error(`File not found in Workspace: ${filename}`);
    return f;
  }
}

export class Project {
  private readonly ws: Workspace;
  private net: EpanetNetwork | null = null;
  private rptFile = "";
  private outFile = "";
  private reportLog: string[] = [];
  private tags = new Map<string, string>();
  private comments = new Map<string, string>();
  private qualType: QualType = QualType.None;
  private chemName = "Chlorine";
  private chemUnits = "mg/L";
  private traceNodeId = "";
  private qualStepSec = 300;
  private demandMultiplier = 1.0;

  private epsResult: EpanetEpsResult | null = null;
  private hydResult: EpanetHydraulicResult | null = null;
  private wqResult: WaterQualityResult | null = null;
  private stepIdx = 0;
  private qualStepIdx = 0;
  private nodeOrder: Array<{ kind: NodeType; id: string }> = [];
  private linkOrder: Array<{ kind: "PIPE" | "PUMP" | "VALVE"; id: string }> = [];

  public constructor(workspace: Workspace) {
    this.ws = workspace;
  }

  private syncOrdersFromNet(): void {
    const net = this.ensureNet();
    this.nodeOrder = [
      ...net.junctions.map((j) => ({ kind: NodeType.Junction, id: j.id })),
      ...net.reservoirs.map((r) => ({ kind: NodeType.Reservoir, id: r.id })),
      ...net.tanks.map((t) => ({ kind: NodeType.Tank, id: t.id })),
    ];
    this.linkOrder = [
      ...net.pipes.map((p) => ({ kind: "PIPE" as const, id: p.id })),
      ...net.pumps.map((pu) => ({ kind: "PUMP" as const, id: pu.id })),
      ...net.valves.map((v) => ({ kind: "VALVE" as const, id: v.id })),
    ];
  }

  private ensureNet(): EpanetNetwork {
    if (!this.net) throw new Error("EPANET project is not open (EPANET 102).");
    return this.net;
  }

  private materializeMutableArrays(): void {
    if (!this.net) return;
    this.net.junctions = [...this.net.junctions];
    this.net.reservoirs = [...this.net.reservoirs];
    this.net.tanks = [...this.net.tanks];
    this.net.pipes = [...this.net.pipes];
    this.net.pumps = [...this.net.pumps];
    this.net.valves = [...this.net.valves];
    this.net.curves = [...this.net.curves];
    this.net.patterns = [...this.net.patterns];
    this.net.emitters = [...(this.net.emitters ?? [])];
    this.net.coordinates = [...(this.net.coordinates ?? [])];
    this.net.controls = [...(this.net.controls ?? [])];
    this.net.rules = [...(this.net.rules ?? [])];
    this.net.initialQuality = [...(this.net.initialQuality ?? [])];
  }

  private resolveNodeRef(index1: number): { kind: NodeType; id: string; localIdx: number } {
    const net = this.ensureNet();
    const entry = this.nodeOrder[index1 - 1];
    if (!entry) throw new Error(`Invalid node index ${index1} (EPANET 203).`);
    const target = entry.id.toLowerCase();
    if (entry.kind === NodeType.Junction) {
      const localIdx = net.junctions.findIndex((j) => j.id.toLowerCase() === target);
      if (localIdx >= 0) return { kind: NodeType.Junction, id: entry.id, localIdx };
    } else if (entry.kind === NodeType.Reservoir) {
      const localIdx = net.reservoirs.findIndex((r) => r.id.toLowerCase() === target);
      if (localIdx >= 0) return { kind: NodeType.Reservoir, id: entry.id, localIdx };
    } else {
      const localIdx = net.tanks.findIndex((t) => t.id.toLowerCase() === target);
      if (localIdx >= 0) return { kind: NodeType.Tank, id: entry.id, localIdx };
    }
    throw new Error(`Invalid node index ${index1} (EPANET 203).`);
  }

  private resolveLinkRef(index1: number): { kind: "PIPE" | "PUMP" | "VALVE"; id: string; localIdx: number } {
    const net = this.ensureNet();
    const entry = this.linkOrder[index1 - 1];
    if (!entry) throw new Error(`Invalid link index ${index1} (EPANET 204).`);
    const target = entry.id.toLowerCase();
    if (entry.kind === "PIPE") {
      const localIdx = net.pipes.findIndex((p) => p.id.toLowerCase() === target);
      if (localIdx >= 0) return { kind: "PIPE", id: entry.id, localIdx };
    } else if (entry.kind === "PUMP") {
      const localIdx = net.pumps.findIndex((pu) => pu.id.toLowerCase() === target);
      if (localIdx >= 0) return { kind: "PUMP", id: entry.id, localIdx };
    } else {
      const localIdx = net.valves.findIndex((v) => v.id.toLowerCase() === target);
      if (localIdx >= 0) return { kind: "VALVE", id: entry.id, localIdx };
    }
    throw new Error(`Invalid link index ${index1} (EPANET 204).`);
  }

  public init(
    rptFile = "",
    outFile = "",
    units: FlowUnits = FlowUnits.LPS,
    headloss: "H-W" | "D-W" | "C-M" = "H-W",
  ): void {
    this.rptFile = rptFile;
    this.outFile = outFile;
    this.net = {
      junctions: [],
      reservoirs: [],
      tanks: [],
      pipes: [],
      pumps: [],
      valves: [],
      curves: [],
      patterns: [],
      emitters: [],
      coordinates: [],
      controls: [],
      rules: [],
      initialQuality: [],
      options: {
        units: FLOW_UNIT_STRINGS[units] ?? "LPS",
        headloss: headloss as EpanetHeadLossModel,
        specificGravity: 1.0,
        viscosity: 1.0,
        trials: 40,
        accuracy: 0.001,
        flowChange: 0.0,
        durationHours: 24,
        hydraulicStepHours: 1,
        patternStepHours: 1,
      },
    };
  }

  public open(inpFile: string, rptFile = "", outFile = ""): void {
    const raw = this.ws.readFile(inpFile);
    const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
    this.net = arenaToEpanetNetwork(parseInpToArena(text));
    this.materializeMutableArrays();
    this.syncOrdersFromNet();
    this.rptFile = rptFile;
    this.outFile = outFile;
  }

  public getCount(type: CountType): number {
    const net = this.ensureNet();
    switch (type) {
      case CountType.NodeCount:
        return net.junctions.length + net.reservoirs.length + net.tanks.length;
      case CountType.TankCount:
        return net.reservoirs.length + net.tanks.length;
      case CountType.LinkCount:
        return net.pipes.length + net.pumps.length + net.valves.length;
      case CountType.PatternCount:
        return net.patterns.length;
      case CountType.CurveCount:
        return net.curves.length;
      case CountType.ControlCount:
        return net.controls?.length ?? 0;
      case CountType.RuleCount:
        return net.rules?.length ?? 0;
    }
  }

  public getNodeIndex(id: string): number {
    this.ensureNet();
    const target = id.toLowerCase();
    const idx = this.nodeOrder.findIndex((n) => n.id.toLowerCase() === target);
    if (idx < 0) throw new Error(`Node '${id}' not found (EPANET 203).`);
    return idx + 1;
  }

  public getNodeId(index1: number): string {
    return this.resolveNodeRef(index1).id;
  }

  public getNodeType(index1: number): NodeType {
    return this.resolveNodeRef(index1).kind;
  }

  public addNode(id: string, nodeType: NodeType): number {
    const net = this.ensureNet();
    if (nodeType === NodeType.Junction) {
      net.junctions.push({ id, elevation: 0, demand: 0, range: DUMMY_RANGE });
    } else if (nodeType === NodeType.Reservoir) {
      net.reservoirs.push({ id, totalHead: 0, range: DUMMY_RANGE });
    } else {
      net.tanks.push({
        id,
        elevation: 0,
        initLevel: 0,
        minLevel: 0,
        maxLevel: 10,
        diameter: 10,
        minVol: 0,
        range: DUMMY_RANGE,
      });
    }
    this.nodeOrder.push({ kind: nodeType, id });
    return this.nodeOrder.length;
  }

  public deleteNode(index1: number): void {
    const net = this.ensureNet();
    const ref = this.resolveNodeRef(index1);
    const idLower = ref.id.toLowerCase();
    if (ref.kind === NodeType.Junction) net.junctions.splice(ref.localIdx, 1);
    else if (ref.kind === NodeType.Reservoir) net.reservoirs.splice(ref.localIdx, 1);
    else net.tanks.splice(ref.localIdx, 1);
    net.pipes = net.pipes.filter((p) => p.node1.toLowerCase() !== idLower && p.node2.toLowerCase() !== idLower);
    net.pumps = net.pumps.filter((p) => p.node1.toLowerCase() !== idLower && p.node2.toLowerCase() !== idLower);
    net.valves = net.valves.filter((v) => v.node1.toLowerCase() !== idLower && v.node2.toLowerCase() !== idLower);
    this.syncOrdersFromNet();
  }

  public setJunctionData(index1: number, elev: number, demand: number, patternId = ""): void {
    const net = this.ensureNet();
    const ref = this.resolveNodeRef(index1);
    if (ref.kind !== NodeType.Junction) return;
    const j = net.junctions[ref.localIdx]!;
    j.elevation = elev;
    j.demand = demand;
    j.patternId = patternId || undefined;
  }

  public setTankData(
    index1: number,
    elev: number,
    initLvl: number,
    minLvl: number,
    maxLvl: number,
    diam: number,
    minVol: number,
    volCurveId = "",
  ): void {
    const net = this.ensureNet();
    const ref = this.resolveNodeRef(index1);
    if (ref.kind !== NodeType.Tank) return;
    const t = net.tanks[ref.localIdx]!;
    t.elevation = elev;
    t.initLevel = initLvl;
    t.minLevel = minLvl;
    t.maxLevel = maxLvl;
    t.diameter = diam;
    t.minVol = minVol;
    t.volCurveId = volCurveId || undefined;
  }

  public getLinkIndex(id: string): number {
    this.ensureNet();
    const target = id.toLowerCase();
    const idx = this.linkOrder.findIndex((l) => l.id.toLowerCase() === target);
    if (idx < 0) throw new Error(`Link '${id}' not found (EPANET 204).`);
    return idx + 1;
  }

  public getLinkId(index1: number): string {
    return this.resolveLinkRef(index1).id;
  }

  public getLinkType(index1: number): LinkType {
    const net = this.ensureNet();
    const ref = this.resolveLinkRef(index1);
    if (ref.kind === "PIPE") {
      return net.pipes[ref.localIdx]!.status === "CV" ? LinkType.CVPipe : LinkType.Pipe;
    }
    if (ref.kind === "PUMP") return LinkType.Pump;
    const vType = net.valves[ref.localIdx]!.type;
    const map: Record<EpanetValveType, LinkType> = {
      PRV: LinkType.PRV,
      PSV: LinkType.PSV,
      PBV: LinkType.PBV,
      FCV: LinkType.FCV,
      TCV: LinkType.TCV,
      GPV: LinkType.GPV,
    };
    return map[vType] ?? LinkType.PRV;
  }

  public addLink(id: string, linkType: LinkType, fromNodeId: string, toNodeId: string): number {
    const net = this.ensureNet();
    if (linkType === LinkType.Pipe || linkType === LinkType.CVPipe) {
      net.pipes.push({
        id,
        node1: fromNodeId,
        node2: toNodeId,
        length: 100,
        diameter: 200,
        roughness: 120,
        minorLoss: 0,
        status: linkType === LinkType.CVPipe ? "CV" : "OPEN",
        range: DUMMY_RANGE,
      });
    } else if (linkType === LinkType.Pump) {
      net.pumps.push({ id, node1: fromNodeId, node2: toNodeId, status: "OPEN", range: DUMMY_RANGE });
    } else {
      const vTypeMap: Partial<Record<LinkType, EpanetValveType>> = {
        [LinkType.PRV]: "PRV",
        [LinkType.PSV]: "PSV",
        [LinkType.PBV]: "PBV",
        [LinkType.FCV]: "FCV",
        [LinkType.TCV]: "TCV",
        [LinkType.GPV]: "GPV",
      };
      net.valves.push({
        id,
        node1: fromNodeId,
        node2: toNodeId,
        diameter: 200,
        type: vTypeMap[linkType] ?? "PRV",
        setting: 0,
        minorLoss: 0,
        range: DUMMY_RANGE,
      });
    }
    this.linkOrder.push({
      kind:
        linkType === LinkType.Pipe || linkType === LinkType.CVPipe
          ? "PIPE"
          : linkType === LinkType.Pump
            ? "PUMP"
            : "VALVE",
      id,
    });
    return this.linkOrder.length;
  }

  public deleteLink(index1: number): void {
    const net = this.ensureNet();
    const ref = this.resolveLinkRef(index1);
    if (ref.kind === "PIPE") net.pipes.splice(ref.localIdx, 1);
    else if (ref.kind === "PUMP") net.pumps.splice(ref.localIdx, 1);
    else net.valves.splice(ref.localIdx, 1);
    this.syncOrdersFromNet();
  }

  public setPipeData(index1: number, length: number, diam: number, rough: number, mloss: number): void {
    const net = this.ensureNet();
    const ref = this.resolveLinkRef(index1);
    if (ref.kind !== "PIPE") return;
    const p = net.pipes[ref.localIdx]!;
    p.length = length;
    p.diameter = diam;
    p.roughness = rough;
    p.minorLoss = mloss;
  }

  public getLinkNodes(index1: number): { node1: number; node2: number } {
    const net = this.ensureNet();
    const ref = this.resolveLinkRef(index1);
    const lnk =
      ref.kind === "PIPE"
        ? net.pipes[ref.localIdx]!
        : ref.kind === "PUMP"
          ? net.pumps[ref.localIdx]!
          : net.valves[ref.localIdx]!;
    return { node1: this.getNodeIndex(lnk.node1), node2: this.getNodeIndex(lnk.node2) };
  }

  public getPumpType(index1: number): PumpType {
    const net = this.ensureNet();
    const ref = this.resolveLinkRef(index1);
    if (ref.kind !== "PUMP") return PumpType.NoCurve;
    const pu = net.pumps[ref.localIdx]!;
    if (pu.power !== undefined && !pu.headCurveId) return PumpType.ConstPower;
    if (pu.headCurveId) {
      const c = net.curves.find((cv) => cv.id.toLowerCase() === pu.headCurveId!.toLowerCase());
      if (c && c.points.length <= 3) return PumpType.PowerFunc;
      return PumpType.Custom;
    }
    return PumpType.NoCurve;
  }

  public getHeadCurveIndex(index1: number): number {
    const net = this.ensureNet();
    const ref = this.resolveLinkRef(index1);
    if (ref.kind !== "PUMP") return 0;
    const cid = net.pumps[ref.localIdx]!.headCurveId;
    return cid ? this.getCurveIndex(cid) : 0;
  }

  public openH(): void {
    this.stepIdx = 0;
  }

  public initH(_saveFlag = 0): void {
    this.stepIdx = 0;
    const net = this.ensureNet();
    const scaledNet =
      this.demandMultiplier !== 1.0
        ? { ...net, junctions: net.junctions.map((j) => ({ ...j, demand: j.demand * this.demandMultiplier })) }
        : net;
    this.epsResult = solveExtendedPeriod(scaledNet, { useWasm: true });
    this.hydResult = null;
  }

  public runH(): number {
    const step = this.epsResult?.steps[this.stepIdx];
    if (!step && this.net) {
      this.hydResult = solveHydraulics(this.net, { useWasm: true });
      return 0;
    }
    return step?.timeSeconds ?? 0;
  }

  public nextH(): number {
    if (!this.epsResult || this.stepIdx + 1 >= this.epsResult.steps.length) return 0;
    const prevT = this.epsResult.steps[this.stepIdx]!.timeSeconds;
    this.stepIdx++;
    return this.epsResult.steps[this.stepIdx]!.timeSeconds - prevT;
  }

  public closeH(): void {}

  public solveH(): void {
    this.openH();
    this.initH(0);
    this.runH();
  }

  public openQ(): void {
    this.qualStepIdx = 0;
  }

  public initQ(_saveFlag = 0): void {
    this.qualStepIdx = 0;
    const net = this.ensureNet();
    const param: WaterQualityParameter =
      this.qualType === QualType.Age ? "WATER_AGE" : this.qualType === QualType.Trace ? "TRACE" : "CHLORINE";
    this.wqResult = solveWaterQuality(net, {
      parameter: param,
      timeStepMinutes: this.qualStepSec / 60.0,
      traceNodeId: this.traceNodeId || undefined,
      epsResult: this.epsResult ?? undefined,
      lagrangianParcels: true,
    });
  }

  public runQ(): number {
    return this.qualStepIdx * ((this.wqResult?.timeStepMinutes ?? 15) * 60);
  }

  public nextQ(): number {
    if (!this.wqResult) return 0;
    const firstProf = this.wqResult.nodeProfiles.values().next().value;
    if (!firstProf || this.qualStepIdx + 1 >= firstProf.concentrations.length) return 0;
    this.qualStepIdx++;
    return this.wqResult.timeStepMinutes * 60;
  }

  public closeQ(): void {}

  public solveQ(): void {
    this.openQ();
    this.initQ(0);
  }

  public getNodeValue(index1: number, prop: NodeProperty): number {
    const net = this.ensureNet();
    const ref = this.resolveNodeRef(index1);
    if (prop === NodeProperty.Elevation) {
      if (ref.kind === NodeType.Junction) return net.junctions[ref.localIdx]!.elevation;
      if (ref.kind === NodeType.Tank) return net.tanks[ref.localIdx]!.elevation;
      return 0;
    }
    if (prop === NodeProperty.BaseDemand && ref.kind === NodeType.Junction) {
      return net.junctions[ref.localIdx]!.demand;
    }
    if (prop === NodeProperty.InitQual) {
      return net.initialQuality?.find((q) => q.nodeId.toLowerCase() === ref.id.toLowerCase())?.initialQuality ?? 0;
    }
    if (prop === NodeProperty.Quality && this.wqResult) {
      return this.wqResult.nodeProfiles.get(ref.id)?.concentrations[this.qualStepIdx] ?? 0;
    }

    const step = this.epsResult?.steps[this.stepIdx];
    const heads = step?.nodeHeads ?? this.hydResult?.nodeHeads;
    const pressures = step?.nodePressures ?? this.hydResult?.nodePressures;
    const demands = step?.nodeDemands ?? this.hydResult?.nodeActualDemands;

    if (prop === NodeProperty.Head) return heads?.get(ref.id) ?? 0;
    if (prop === NodeProperty.Pressure) return pressures?.get(ref.id) ?? 0;
    if (prop === NodeProperty.Demand) return demands?.get(ref.id) ?? 0;
    if (prop === NodeProperty.TankLevel && ref.kind === NodeType.Tank) {
      return step?.tankLevels.get(ref.id) ?? net.tanks[ref.localIdx]!.initLevel;
    }
    if (prop === NodeProperty.TankVolume && ref.kind === NodeType.Tank) {
      return step?.tankVolumes.get(ref.id) ?? 0;
    }
    return 0;
  }

  public setNodeValue(index1: number, prop: NodeProperty, value: number): void {
    const net = this.ensureNet();
    const ref = this.resolveNodeRef(index1);
    if (ref.kind === NodeType.Junction) {
      const j = net.junctions[ref.localIdx]!;
      if (prop === NodeProperty.BaseDemand) j.demand = value;
      else if (prop === NodeProperty.Elevation) j.elevation = value;
    } else if (ref.kind === NodeType.Reservoir && prop === NodeProperty.Head) {
      net.reservoirs[ref.localIdx]!.totalHead = value;
    } else if (ref.kind === NodeType.Tank) {
      const t = net.tanks[ref.localIdx]!;
      if (prop === NodeProperty.Elevation) t.elevation = value;
      else if (prop === NodeProperty.TankLevel) t.initLevel = value;
    }
  }

  public getLinkValue(index1: number, prop: LinkProperty): number {
    const net = this.ensureNet();
    const ref = this.resolveLinkRef(index1);
    if (ref.kind === "PIPE") {
      const p = net.pipes[ref.localIdx]!;
      if (prop === LinkProperty.Diameter) return p.diameter;
      if (prop === LinkProperty.Length) return p.length;
      if (prop === LinkProperty.Roughness) return p.roughness;
      if (prop === LinkProperty.MinorLoss) return p.minorLoss;
      if (prop === LinkProperty.Status || prop === LinkProperty.InitStatus) return p.status === "CLOSED" ? 0 : 1;
    } else if (ref.kind === "VALVE") {
      const v = net.valves[ref.localIdx]!;
      if (prop === LinkProperty.Diameter) return v.diameter;
      if (prop === LinkProperty.Setting || prop === LinkProperty.InitSetting) return v.setting;
    }

    const step = this.epsResult?.steps[this.stepIdx];
    const flows = step?.linkFlows ?? this.hydResult?.linkFlows;
    const vels = step?.linkVelocities ?? this.hydResult?.linkVelocities;
    if (prop === LinkProperty.Flow) return flows?.get(ref.id) ?? 0;
    if (prop === LinkProperty.Velocity) return vels?.get(ref.id) ?? 0;
    if (prop === LinkProperty.Headloss) return this.hydResult?.linkHeadLosses.get(ref.id) ?? 0;
    return 0;
  }

  public setLinkValue(index1: number, prop: LinkProperty, value: number): void {
    const net = this.ensureNet();
    const ref = this.resolveLinkRef(index1);
    if (ref.kind === "PIPE") {
      const p = net.pipes[ref.localIdx]!;
      if (prop === LinkProperty.Diameter) p.diameter = value;
      else if (prop === LinkProperty.Length) p.length = value;
      else if (prop === LinkProperty.Roughness) p.roughness = value;
      else if (prop === LinkProperty.MinorLoss) p.minorLoss = value;
      else if (prop === LinkProperty.Status || prop === LinkProperty.InitStatus)
        p.status = value === 0 ? "CLOSED" : "OPEN";
    } else if (ref.kind === "PUMP") {
      const pu = net.pumps[ref.localIdx]!;
      if (prop === LinkProperty.Status || prop === LinkProperty.InitStatus) pu.status = value === 0 ? "CLOSED" : "OPEN";
      else if (prop === LinkProperty.Setting || prop === LinkProperty.InitSetting) pu.speed = value;
    } else {
      const v = net.valves[ref.localIdx]!;
      if (prop === LinkProperty.Diameter) v.diameter = value;
      else if (prop === LinkProperty.Setting || prop === LinkProperty.InitSetting) v.setting = value;
      else if (prop === LinkProperty.Status || prop === LinkProperty.InitStatus)
        v.status = value === 0 ? "CLOSED" : "OPEN";
    }
  }

  public getCoord(index1: number): { x: number; y: number } {
    const net = this.ensureNet();
    const ref = this.resolveNodeRef(index1);
    const c = net.coordinates?.find((pt) => pt.nodeId.toLowerCase() === ref.id.toLowerCase());
    return c ? { x: c.x, y: c.y } : { x: 0, y: 0 };
  }

  public setCoord(index1: number, x: number, y: number): void {
    const net = this.ensureNet();
    const ref = this.resolveNodeRef(index1);
    net.coordinates ??= [];
    const existing = net.coordinates.find((pt) => pt.nodeId.toLowerCase() === ref.id.toLowerCase());
    if (existing) {
      existing.x = x;
      existing.y = y;
    } else {
      net.coordinates.push({ nodeId: ref.id, x, y });
    }
  }

  public addPattern(id: string): number {
    const net = this.ensureNet();
    net.patterns.push({ id, multipliers: [1.0], range: DUMMY_RANGE });
    return net.patterns.length;
  }

  public getPatternIndex(id: string): number {
    const net = this.ensureNet();
    const idx = net.patterns.findIndex((p) => p.id.toLowerCase() === id.toLowerCase());
    if (idx < 0) throw new Error(`Pattern '${id}' not found (EPANET 205).`);
    return idx + 1;
  }

  public getPatternId(index1: number): string {
    return this.ensureNet().patterns[index1 - 1]?.id ?? "";
  }

  public getPatternLength(index1: number): number {
    return this.ensureNet().patterns[index1 - 1]?.multipliers.length ?? 0;
  }

  public getPatternValue(index1: number, period1: number): number {
    return this.ensureNet().patterns[index1 - 1]?.multipliers[period1 - 1] ?? 1.0;
  }

  public setPatternValue(index1: number, period1: number, value: number): void {
    const pat = this.ensureNet().patterns[index1 - 1];
    if (pat && period1 >= 1 && period1 <= pat.multipliers.length) pat.multipliers[period1 - 1] = value;
  }

  public setPattern(index1: number, values: number[]): void {
    const pat = this.ensureNet().patterns[index1 - 1];
    if (pat) pat.multipliers = [...values];
  }

  public addCurve(id: string): number {
    const net = this.ensureNet();
    net.curves.push({ id, points: [{ x: 0, y: 0 }], range: DUMMY_RANGE });
    return net.curves.length;
  }

  public getCurveIndex(id: string): number {
    const net = this.ensureNet();
    const idx = net.curves.findIndex((c) => c.id.toLowerCase() === id.toLowerCase());
    if (idx < 0) throw new Error(`Curve '${id}' not found (EPANET 206).`);
    return idx + 1;
  }

  public getCurveId(index1: number): string {
    return this.ensureNet().curves[index1 - 1]?.id ?? "";
  }

  public getCurveLength(index1: number): number {
    return this.ensureNet().curves[index1 - 1]?.points.length ?? 0;
  }

  public getCurveValue(index1: number, ptIdx1: number): { x: number; y: number } {
    const pt = this.ensureNet().curves[index1 - 1]?.points[ptIdx1 - 1];
    return pt ? { x: pt.x, y: pt.y } : { x: 0, y: 0 };
  }

  public setCurveValue(index1: number, ptIdx1: number, x: number, y: number): void {
    const c = this.ensureNet().curves[index1 - 1];
    if (c && ptIdx1 >= 1 && ptIdx1 <= c.points.length) c.points[ptIdx1 - 1] = { x, y };
  }

  public setCurve(index1: number, xVals: number[], yVals: number[]): void {
    const c = this.ensureNet().curves[index1 - 1];
    if (c) c.points = xVals.map((x, i) => ({ x, y: yVals[i] ?? 0 }));
  }

  public getFlowUnits(): FlowUnits {
    const u = this.ensureNet().options.units;
    const idx = FLOW_UNIT_STRINGS.indexOf(u);
    return (idx >= 0 ? idx : FlowUnits.LPS) as FlowUnits;
  }

  public setFlowUnits(units: FlowUnits): void {
    this.ensureNet().options.units = FLOW_UNIT_STRINGS[units] ?? "LPS";
  }

  public getDemandModel(): { type: DemandModel; pmin: number; preq: number; pexp: number } {
    const opts = this.ensureNet().options;
    return {
      type: opts.demandModel === "PDD" ? DemandModel.PDD : DemandModel.DDA,
      pmin: opts.pddMinPressure ?? 0,
      preq: opts.pddReqPressure ?? 20,
      pexp: opts.pddPressureExponent ?? 0.5,
    };
  }

  public setDemandModel(type: DemandModel, pmin = 0, preq = 20, pexp = 0.5): void {
    const opts = this.ensureNet().options;
    opts.demandModel = type === DemandModel.PDD ? "PDD" : "DDA";
    opts.pddMinPressure = pmin;
    opts.pddReqPressure = preq;
    opts.pddPressureExponent = pexp;
  }

  public getTimeParam(param: TimeParameter): number {
    const opts = this.ensureNet().options;
    switch (param) {
      case TimeParameter.Duration:
        return (opts.durationHours ?? 24) * 3600;
      case TimeParameter.HydStep:
        return (opts.hydraulicStepHours ?? 1) * 3600;
      case TimeParameter.QualStep:
        return this.qualStepSec;
      case TimeParameter.PatternStep:
        return (opts.patternStepHours ?? 1) * 3600;
      case TimeParameter.PatternStart:
        return (opts.patternStartHours ?? 0) * 3600;
      case TimeParameter.ReportStep:
        return (opts.reportStepHours ?? 1) * 3600;
      case TimeParameter.Periods:
        return this.epsResult?.steps.length ?? 0;
      default:
        return 0;
    }
  }

  public setTimeParam(param: TimeParameter, valueSec: number): void {
    const opts = this.ensureNet().options;
    if (param === TimeParameter.Duration) opts.durationHours = valueSec / 3600;
    else if (param === TimeParameter.HydStep) opts.hydraulicStepHours = valueSec / 3600;
    else if (param === TimeParameter.QualStep) this.qualStepSec = valueSec;
    else if (param === TimeParameter.PatternStep) opts.patternStepHours = valueSec / 3600;
    else if (param === TimeParameter.PatternStart) opts.patternStartHours = valueSec / 3600;
    else if (param === TimeParameter.ReportStep) opts.reportStepHours = valueSec / 3600;
  }

  public getOption(option: Option): number {
    const opts = this.ensureNet().options;
    if (option === Option.Trials) return opts.trials;
    if (option === Option.Accuracy) return opts.accuracy;
    if (option === Option.EmitExpon) return opts.emitterExponent ?? 0.5;
    if (option === Option.DemandMult) return this.demandMultiplier;
    return 0;
  }

  public setOption(option: Option, value: number): void {
    const opts = this.ensureNet().options;
    if (option === Option.Trials) opts.trials = Math.round(value);
    else if (option === Option.Accuracy) opts.accuracy = value;
    else if (option === Option.EmitExpon) opts.emitterExponent = value;
    else if (option === Option.DemandMult) this.demandMultiplier = value;
  }

  public getQualType(): { qualType: QualType; chemName: string; chemUnits: string; traceNode: string } {
    return {
      qualType: this.qualType,
      chemName: this.chemName,
      chemUnits: this.chemUnits,
      traceNode: this.traceNodeId,
    };
  }

  public setQualType(qualType: QualType, chemName = "", chemUnits = "", traceNode = ""): void {
    this.qualType = qualType;
    if (chemName) this.chemName = chemName;
    if (chemUnits) this.chemUnits = chemUnits;
    this.traceNodeId = traceNode;
  }

  public addControl(linkIdx1: number, status: "OPEN" | "CLOSED", nodeIdx1: number, level: number): number {
    const net = this.ensureNet();
    net.controls ??= [];
    const lRef = this.resolveLinkRef(linkIdx1);
    const nRef = nodeIdx1 > 0 ? this.resolveNodeRef(nodeIdx1) : null;
    net.controls.push({
      linkId: lRef.id,
      status,
      conditionType: nRef ? "TANK_LEVEL" : "TIME",
      nodeId: nRef?.id,
      operator: nRef ? "ABOVE" : undefined,
      value: level,
    });
    return net.controls.length;
  }

  public deleteControl(index1: number): void {
    const net = this.ensureNet();
    if (net.controls && index1 >= 1 && index1 <= net.controls.length) {
      net.controls.splice(index1 - 1, 1);
    }
  }

  public getTitle(): { line1: string; line2: string; line3: string } {
    return { line1: this.ensureNet().title ?? "", line2: "", line3: "" };
  }

  public setTitle(line1: string, line2 = "", line3 = ""): void {
    this.ensureNet().title = [line1, line2, line3].filter(Boolean).join(" ");
  }

  public getTag(objType: "NODE" | "LINK", index1: number): string {
    return this.tags.get(`${objType}:${index1}`) ?? "";
  }

  public setTag(objType: "NODE" | "LINK", index1: number, tag: string): void {
    this.tags.set(`${objType}:${index1}`, tag);
  }

  public getComment(objType: "NODE" | "LINK", index1: number): string {
    return this.comments.get(`${objType}:${index1}`) ?? "";
  }

  public setComment(objType: "NODE" | "LINK", index1: number, comment: string): void {
    this.comments.set(`${objType}:${index1}`, comment);
  }

  public getVersion(): number {
    return 20305; // EPANET 2.3.05 compatible
  }

  public getError(code: number): string {
    return `EPANET error code ${code}`;
  }

  public getStatistic(): { iterations: number; relativeError: number } {
    const step = this.epsResult?.steps[this.stepIdx];
    const lastTr = step?.trialTrace?.[step.trialTrace.length - 1];
    return {
      iterations: step?.iterations ?? this.hydResult?.iterations ?? 0,
      relativeError: lastTr?.relFlowChange ?? this.hydResult?.maxFlowChange ?? 0,
    };
  }

  public setReport(command: string): void {
    this.reportLog.push(command);
  }

  public writeLine(msg: string): void {
    this.reportLog.push(msg);
  }

  public saveInpFile(filename: string): void {
    this.ws.writeFile(filename, serializeInp(this.ensureNet()));
  }

  public close(): void {
    if (this.net && this.epsResult) {
      if (this.rptFile) this.ws.writeFile(this.rptFile, formatEpanetRpt(this.net, this.epsResult));
      if (this.outFile) this.ws.writeFile(this.outFile, writeEpanetOutBinary(this.net, this.epsResult));
    }
    this.epsResult = null;
    this.hydResult = null;
    this.wqResult = null;
  }
}
