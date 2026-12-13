// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/swmm — Strongly Typed AST & Domain Schema for US EPA Storm Water Management Model (SWMM 5.x) Networks.
 */

export interface SwmmRange {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  startOffset: number;
  endOffset: number;
}

export type SwmmFlowUnits = "CFS" | "GPM" | "MGD" | "CMS" | "LPS" | "MLD";
export type SwmmRoutingModel = "STEADY" | "KINWAVE" | "DYNWAVE";

export interface SwmmJunction {
  id: string;
  elevation: number; // Invert elevation [m or ft]
  maxDepth: number; // Maximum depth [m or ft]
  initDepth?: number | undefined;
  surDepth?: number | undefined; // Surcharge depth
  aPond?: number | undefined; // Ponded surface area
  range: SwmmRange;
}

export interface SwmmOutfall {
  id: string;
  elevation: number;
  type: "FREE" | "NORMAL" | "FIXED" | "TIDAL";
  rawType?: string | undefined;
  stage?: number | undefined;
  tseries?: string | undefined;
  gated?: boolean | undefined;
  range: SwmmRange;
}

export interface SwmmStorage {
  id: string;
  elevation: number;
  maxDepth: number;
  initDepth?: number | undefined;
  shape: string; // 'TABULAR' | 'FUNCTIONAL' | 'CYLINDRICAL'
  funcA?: number | undefined;
  funcB?: number | undefined;
  funcC?: number | undefined;
  curveName?: string | undefined;
  aPond?: number | undefined;
  range: SwmmRange;
}

export interface SwmmConduit {
  id: string;
  inletNode: string;
  outletNode: string;
  length: number; // Length [m or ft]
  roughness: number; // Manning's n
  inOffset?: number | undefined;
  outOffset?: number | undefined;
  initFlow?: number | undefined;
  maxFlow?: number | undefined;
  range: SwmmRange;
}

export interface SwmmPump {
  id: string;
  inletNode: string;
  outletNode: string;
  pumpCurve?: string | undefined;
  initStatus?: "ON" | "OFF" | undefined;
  startupDepth?: number | undefined;
  shutoffDepth?: number | undefined;
  setting?: number | undefined;
  range: SwmmRange;
}

export interface SwmmOrifice {
  id: string;
  inletNode: string;
  outletNode: string;
  type: "SIDE" | "BOTTOM";
  offset: number;
  dischargeCoeff: number;
  flapGate?: boolean | undefined;
  orate?: number | undefined;
  setting?: number | undefined;
  range: SwmmRange;
}

export interface SwmmWeir {
  id: string;
  inletNode: string;
  outletNode: string;
  type: "TRANSVERSE" | "SIDEFLOW" | "V-NOTCH" | "TRAPEZOIDAL" | "ROADWAY";
  offset: number;
  dischargeCoeff: number;
  flapGate?: boolean | undefined;
  endContractions?: number | undefined;
  endCoeff?: number | undefined;
  canSurcharge?: boolean | undefined;
  roadWidth?: number | undefined;
  roadSurf?: string | undefined;
  setting?: number | undefined;
  range: SwmmRange;
}

export interface SwmmOutlet {
  id: string;
  inletNode: string;
  outletNode: string;
  offset: number;
  type: "FUNCTIONAL/DEPTH" | "FUNCTIONAL/HEAD" | "TABULAR/DEPTH" | "TABULAR/HEAD";
  coeff?: number | undefined;
  expon?: number | undefined;
  curveName?: string | undefined;
  flapGate?: boolean | undefined;
  range: SwmmRange;
}

export interface SwmmLidUsage {
  subcatchmentId: string;
  lidProcess: string;
  number: number;
  area: number;
  width: number;
  initSat: number;
  fromImp: number;
  toPerv: number;
}

export interface SwmmCrossSection {
  linkId: string;
  shape:
    | "CIRCULAR"
    | "RECT_CLOSED"
    | "RECT_OPEN"
    | "TRAPEZOIDAL"
    | "TRIANGULAR"
    | "PARABOLIC"
    | "ARCH"
    | "HORSESHOE"
    | "CUSTOM";
  geom1: number; // Max depth or diameter
  geom2?: number | undefined; // Bottom width
  geom3?: number | undefined; // Side slope
  geom4?: number | undefined; // Side slope
  barrels?: number | undefined;
  range: SwmmRange;
}

export interface SwmmSubcatchment {
  id: string;
  rainGage?: string | undefined;
  outlet: string; // Outlet node or other subcatchment
  area: number; // Catchment area [ha or ac]
  impervPct: number; // Percent impervious [%]
  width: number; // Characteristic overland flow width [m or ft]
  slopePct: number; // Surface slope [%]
  curbLen?: number | undefined;
  nImperv?: number | undefined; // Manning's n for impervious area
  nPerv?: number | undefined; // Manning's n for pervious area
  dstoreImperv?: number | undefined; // Depression storage depth impervious [mm or in]
  dstorePerv?: number | undefined; // Depression storage depth pervious [mm or in]
  range: SwmmRange;
}

export interface SwmmControlRule {
  id: string;
  linkId: string;
  linkType: "PUMP" | "WEIR" | "ORIFICE";
  actionSetting: number; // e.g. pump setting 0.0 or 1.0, or weir opening ratio 0.0 to 1.0
  nodeId: string;
  operator: ">" | ">=" | "<" | "<=" | "=";
  thresholdDepth: number;
}

export interface SwmmInflow {
  nodeId: string;
  constituent: string;
  timeSeries?: string | undefined;
  type?: string | undefined;
  mFactor?: number | undefined;
  sFactor?: number | undefined;
  baseline: number;
  pattern?: string | undefined;
  range?: SwmmRange | undefined;
}

export interface SwmmCoordinate {
  nodeId: string;
  x: number;
  y: number;
}

export interface SwmmRainGage {
  id: string;
  format: string;
  intervalHours: number;
  scf: number;
  sourceType: string;
  tseries?: string | undefined;
  range?: SwmmRange | undefined;
}

export interface SwmmTimeSeriesPoint {
  timeHours: number;
  value: number;
}

export interface SwmmInfiltration {
  subcatchmentId: string;
  maxRate: number;
  minRate: number;
  decay: number;
  dryTime: number;
  maxInfil: number;
  range?: SwmmRange | undefined;
}

export interface SwmmCurve {
  id: string;
  type?: string | undefined;
  points: Array<{ x: number; y: number }>;
}

export interface SwmmDeck {
  title?: string | undefined;
  flowUnits: SwmmFlowUnits;
  routingModel: SwmmRoutingModel;
  options: Record<string, string | number>;
  junctions: Map<string, SwmmJunction>;
  outfalls: Map<string, SwmmOutfall>;
  storage: Map<string, SwmmStorage>;
  conduits: Map<string, SwmmConduit>;
  pumps: Map<string, SwmmPump>;
  orifices: Map<string, SwmmOrifice>;
  weirs: Map<string, SwmmWeir>;
  outlets?: Map<string, SwmmOutlet> | undefined;
  crossSections: Map<string, SwmmCrossSection>;
  subcatchments: Map<string, SwmmSubcatchment>;
  lidUsage?: SwmmLidUsage[] | undefined;
  inflows?: Map<string, SwmmInflow> | undefined;
  controls?: SwmmControlRule[] | undefined;
  rainGages?: Map<string, SwmmRainGage> | undefined;
  timeSeries?: Map<string, SwmmTimeSeriesPoint[]> | undefined;
  infiltration?: Map<string, SwmmInfiltration> | undefined;
  curves?: Map<string, SwmmCurve> | undefined;
  coordinates?: Map<string, SwmmCoordinate> | undefined;
  polygons?: Map<string, Array<{ x: number; y: number }>> | undefined;
  vertices?: Map<string, Array<{ x: number; y: number }>> | undefined;
  duplicateNodes?: { id: string; range: SwmmRange }[] | undefined;
  duplicateLinks?: { id: string; range: SwmmRange }[] | undefined;
  range?: SwmmRange | undefined;
}
