// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/epanet — Domain Types for US EPA EPANET Water Distribution Networks.
 *
 * Implements the schema for EPANET 2.x (.inp) network decks, including
 * hydraulic nodes (junctions, reservoirs, tanks), links (pipes, pumps, valves),
 * operational curves, patterns, and global hydraulic solver options.
 */

export interface EpanetRange {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  startOffset: number;
  endOffset: number;
}

export type EpanetDiagnosticSeverity = "error" | "warning" | "info";

export interface EpanetDiagnostic {
  code: string;
  rule?: string | undefined;
  severity: EpanetDiagnosticSeverity;
  message: string;
  range: EpanetRange;
  tags?: ("unnecessary" | "deprecated")[] | undefined;
  relatedInformation?:
    | Array<{
        message: string;
        uri?: string | undefined;
        startOffset?: number | undefined;
        endOffset?: number | undefined;
        line?: number | undefined;
        col?: number | undefined;
        endLine?: number | undefined;
        endCol?: number | undefined;
      }>
    | undefined;
}

// ─────────────────────────────────────────────────────────────────────────────
// Hydraulic Nodes
// ─────────────────────────────────────────────────────────────────────────────

export interface EpanetJunction {
  id: string;
  elevation: number; // m or ft
  demand: number; // Base demand flow rate
  patternId?: string | undefined;
  range: EpanetRange;
  fieldRanges?: EpanetRange[] | undefined;
}

export interface EpanetReservoir {
  id: string;
  totalHead: number; // Hydraulic head (elevation + pressure head)
  patternId?: string | undefined;
  range: EpanetRange;
  fieldRanges?: EpanetRange[] | undefined;
}

export interface EpanetTank {
  id: string;
  elevation: number;
  initLevel: number;
  minLevel: number;
  maxLevel: number;
  diameter: number;
  minVol: number;
  volCurveId?: string | undefined;
  overflow?: boolean | undefined; // EPANET 2.3 tank overflow flag
  range: EpanetRange;
  fieldRanges?: EpanetRange[] | undefined;
}

export interface EpanetLeakageEntry {
  pipeId: string;
  c1: number; // FAVAD leakage area/length coefficient
  c2: number; // FAVAD pressure exponent (default: 0.5 or 1.0)
  range?: EpanetRange | undefined;
}

// ─────────────────────────────────────────────────────────────────────────────
// Hydraulic Links
// ─────────────────────────────────────────────────────────────────────────────

export interface EpanetPipe {
  id: string;
  node1: string;
  node2: string;
  length: number; // m or ft
  diameter: number; // mm or inches
  roughness: number; // Hazen-Williams C or Darcy-Weisbach roughness
  minorLoss: number;
  status: "OPEN" | "CLOSED" | "CV";
  range: EpanetRange;
  fieldRanges?: EpanetRange[] | undefined;
}

export interface EpanetPump {
  id: string;
  node1: string;
  node2: string;
  headCurveId?: string | undefined;
  power?: number | undefined; // kW or hp
  speed?: number | undefined;
  patternId?: string | undefined;
  status: "OPEN" | "CLOSED";
  range: EpanetRange;
  fieldRanges?: EpanetRange[] | undefined;
}

export type EpanetValveType = "PRV" | "PSV" | "PBV" | "FCV" | "TCV" | "GPV";

export interface EpanetValve {
  id: string;
  node1: string;
  node2: string;
  diameter: number;
  type: EpanetValveType;
  setting: number;
  headlossCurveId?: string | undefined; // For GPV valves referencing a [CURVES] headloss curve
  minorLoss: number;
  status?: "OPEN" | "CLOSED" | undefined;
  range: EpanetRange;
  fieldRanges?: EpanetRange[] | undefined;
}

export interface EpanetEmitter {
  nodeId: string;
  flowCoeff: number;
  range?: EpanetRange | undefined;
}

export interface EpanetDemandEntry {
  nodeId: string;
  baseDemand: number;
  patternId?: string | undefined;
  category?: string | undefined;
  range?: EpanetRange | undefined;
}

export interface EpanetCoordinate {
  nodeId: string;
  x: number;
  y: number;
  range?: EpanetRange | undefined;
}

export interface EpanetVertex {
  linkId: string;
  x: number;
  y: number;
  range?: EpanetRange | undefined;
}

export interface EpanetStatusOverride {
  linkId: string;
  status?: "OPEN" | "CLOSED" | undefined;
  setting?: number | undefined;
  range?: EpanetRange | undefined;
}

export interface EpanetEnergyOptions {
  globalEfficiency?: number | undefined;
  globalPrice?: number | undefined;
  demandCharge?: number | undefined;
  pumpEfficiencies?: Record<string, string> | undefined; // pumpId -> curveId
  pumpPrices?: Record<string, number> | undefined;
}

export interface EpanetReactionEntry {
  kind: "BULK" | "WALL" | "TANK" | "ORDER";
  targetId: string; // pipeId, tankId, or "BULK"/"WALL"/"TANK"
  value: number;
}

export interface EpanetSourceEntry {
  nodeId: string;
  type: "CONCEN" | "MASS" | "SETPOINT" | "FLOWPACED";
  strength: number;
  patternId?: string | undefined;
}

export interface EpanetQualityEntry {
  nodeId: string;
  initialQuality: number;
}

export type EpanetTankMixingModel = "MIXED" | "2COMP" | "FIFO" | "LIFO";

export interface EpanetMixingEntry {
  tankId: string;
  model: EpanetTankMixingModel;
  fraction?: number | undefined; // For 2COMP
}

export interface EpanetIsolationValve {
  id: string;
  pipeId: string;
  positionRatio?: number | undefined; // 0..1 along pipe
  closed?: boolean | undefined;
}

// ─────────────────────────────────────────────────────────────────────────────
// Operational Curves & Demand Patterns
// ─────────────────────────────────────────────────────────────────────────────

export interface EpanetCurvePoint {
  x: number; // Flow rate Q
  y: number; // Head H, Efficiency, Volume, etc.
}

export interface EpanetCurve {
  id: string;
  type?: string | undefined; // "PUMP", "EFFICIENCY", "VOLUME", "HEADLOSS"
  points: EpanetCurvePoint[];
  range: EpanetRange;
}

export interface EpanetPattern {
  id: string;
  multipliers: number[];
  range: EpanetRange;
}

// ─────────────────────────────────────────────────────────────────────────────
// Operational Controls & Logical Rules
// ─────────────────────────────────────────────────────────────────────────────

export interface EpanetControl {
  linkId: string;
  status: "OPEN" | "CLOSED";
  setting?: number | undefined;
  conditionType: "NODE_HEAD" | "NODE_PRESSURE" | "TANK_LEVEL" | "TIME" | "CLOCKTIME";
  nodeId?: string | undefined;
  operator?: "ABOVE" | "BELOW" | undefined;
  value: number; // Head (m), pressure (m), level (m), or time (hours)
  range?: EpanetRange | undefined;
}

export interface EpanetRule {
  id: string;
  condition: string;
  action: string;
  range?: EpanetRange | undefined;
}

export type EpanetRuleOperator = "IS" | "NOT" | "ABOVE" | "BELOW" | "=" | "<>" | ">" | "<" | ">=" | "<=";

export interface EpanetRuleCondition {
  conjunction: "IF" | "AND" | "OR";
  objectType: "SYSTEM" | "NODE" | "JUNCTION" | "RESERVOIR" | "TANK" | "LINK" | "PIPE" | "PUMP" | "VALVE";
  objectId?: string | undefined;
  attribute: "DEMAND" | "HEAD" | "GRADE" | "PRESSURE" | "LEVEL" | "FLOW" | "STATUS" | "SETTING" | "TIME" | "CLOCKTIME";
  operator: EpanetRuleOperator;
  value: string | number;
}

export interface EpanetRuleAction {
  objectType: "LINK" | "PIPE" | "PUMP" | "VALVE";
  objectId: string;
  attribute: "STATUS" | "SETTING";
  value: string | number;
}

export interface EpanetParsedRule {
  id: string;
  priority: number;
  conditions: EpanetRuleCondition[];
  thenActions: EpanetRuleAction[];
  elseActions: EpanetRuleAction[];
  range?: EpanetRange | undefined;
}

// ─────────────────────────────────────────────────────────────────────────────
// Network Options & Root Document
// ─────────────────────────────────────────────────────────────────────────────

export type EpanetFlowUnits = "LPS" | "LPM" | "MLD" | "CMH" | "CMD" | "CFS" | "GPM" | "MGD" | "IMGD" | "AFD";

export type EpanetHeadLossModel = "H-W" | "D-W" | "C-M";

export interface EpanetOptions {
  units: EpanetFlowUnits;
  headloss: EpanetHeadLossModel;
  specificGravity: number;
  viscosity: number;
  trials: number;
  accuracy: number;
  flowChange: number;
  emitterExponent?: number | undefined; // Default 0.5
  unbalanced?: "STOP" | "CONTINUE" | undefined;
  checkFreq?: number | undefined;
  maxCheck?: number | undefined;
  dampLimit?: number | undefined;
  durationHours?: number | undefined; // EPS total duration, default 24h
  hydraulicStepHours?: number | undefined; // EPS time step, default 1h
  patternStepHours?: number | undefined; // Demand pattern interval, default 1h
  patternStartHours?: number | undefined; // Pattern start offset, default 0h
  startClockTimeHours?: number | undefined; // Simulation start clocktime, default 0h
  reportStepHours?: number | undefined; // Reporting interval, default 1h
  demandModel?: "DDA" | "PDD" | undefined; // Demand-Driven vs Pressure-Dependent
  pddMinPressure?: number | undefined; // Minimum pressure for zero flow, default 0 m
  pddReqPressure?: number | undefined; // Required service pressure, default 20 m
  pddPressureExponent?: number | undefined; // Pressure exponent alpha, default 0.5
}

export interface EpanetNetwork {
  title?: string | undefined;
  junctions: EpanetJunction[];
  reservoirs: EpanetReservoir[];
  tanks: EpanetTank[];
  pipes: EpanetPipe[];
  pumps: EpanetPump[];
  valves: EpanetValve[];
  curves: EpanetCurve[];
  patterns: EpanetPattern[];
  emitters?: EpanetEmitter[] | undefined;
  demands?: EpanetDemandEntry[] | undefined;
  coordinates?: EpanetCoordinate[] | undefined;
  vertices?: EpanetVertex[] | undefined;
  statusOverrides?: EpanetStatusOverride[] | undefined;
  controls?: EpanetControl[] | undefined;
  rules?: EpanetRule[] | undefined;
  parsedRules?: EpanetParsedRule[] | undefined;
  energy?: EpanetEnergyOptions | undefined;
  reactions?: EpanetReactionEntry[] | undefined;
  sources?: EpanetSourceEntry[] | undefined;
  initialQuality?: EpanetQualityEntry[] | undefined;
  mixing?: EpanetMixingEntry[] | undefined;
  leakage?: EpanetLeakageEntry[] | undefined;
  options: EpanetOptions;
  filename?: string | undefined;
}
