// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cgmes — CIM / CGMES Type Definitions.
 *
 * Implements European Network of Transmission System Operators for Electricity (ENTSO-E)
 * Common Grid Model Exchange Standard (CGMES v2.4.15 and v3.0) profile structures:
 * - EQ: Equipment Profile (IEC 61970-452)
 * - TP: Topology Profile (IEC 61970-456)
 * - SSH: Steady State Hypothesis Profile
 * - SV: State Variables Profile
 */

export interface IdentifiedObject {
  mRID: string;
  name: string;
  description?: string | undefined;
}

export interface CgmesSubstation extends IdentifiedObject {
  region?: string | undefined;
}

export interface CgmesVoltageLevel extends IdentifiedObject {
  substationId?: string | undefined;
  baseVoltageKv: number; // in kV (e.g. 400.0, 220.0, 110.0)
  lowVoltageLimit?: number | undefined;
  highVoltageLimit?: number | undefined;
}

export interface CgmesBusbarSection extends IdentifiedObject {
  voltageLevelId?: string | undefined;
}

export interface CgmesTopologicalNode extends IdentifiedObject {
  baseVoltageKv: number;
  voltageLevelId?: string | undefined;
}

export interface CgmesConnectivityNode extends IdentifiedObject {
  containerId?: string | undefined;
}

export interface CgmesTerminal extends IdentifiedObject {
  conductingEquipmentId: string;
  connectivityNodeId?: string | undefined;
  topologicalNodeId?: string | undefined;
  sequenceNumber: number; // 1 or 2
}

export interface CgmesACLineSegment extends IdentifiedObject {
  r: number; // Resistance in Ohms (or p.u.)
  x: number; // Reactance in Ohms (or p.u.)
  bch: number; // Shunt susceptance in Siemens (or p.u.)
  gch?: number | undefined; // Shunt conductance in Siemens
  lengthKm?: number | undefined;
  ratedCurrentA?: number | undefined;
}

export interface CgmesPowerTransformer extends IdentifiedObject {
  substationId?: string | undefined;
}

export interface CgmesPowerTransformerEnd extends IdentifiedObject {
  powerTransformerId: string;
  terminalId: string;
  endNumber: number; // 1 (primary) or 2 (secondary)
  r: number; // Resistance in Ohms or p.u.
  x: number; // Leakage reactance
  b: number; // Magnetizing susceptance
  g: number; // Core loss conductance
  ratedUkV: number; // Rated voltage in kV
  ratedSMva: number; // Rated MVA
}

export interface CgmesSynchronousMachine extends IdentifiedObject {
  pMw: number; // Active power generation (MW)
  qMvar: number; // Reactive power generation (MVAR)
  minPMw: number;
  maxPMw: number;
  minQMvar: number;
  maxQMvar: number;
  ratedSMva?: number | undefined;
  genType?: "generator" | "condenser" | "motor" | undefined;
}

export interface CgmesEnergyConsumer extends IdentifiedObject {
  pMw: number; // Active power demand (MW)
  qMvar: number; // Reactive power demand (MVAR)
}

export interface CgmesLinearShuntCompensator extends IdentifiedObject {
  bPerSection: number; // Susceptance per section (Siemens)
  gPerSection: number; // Conductance per section (Siemens)
  sections: number; // Number of active sections
}

export interface CgmesSvVoltage {
  topologicalNodeId: string;
  vPu: number; // Voltage magnitude (p.u.)
  angleDeg: number; // Voltage angle (degrees)
}

export interface CgmesSvPowerFlow {
  terminalId: string;
  pMw: number; // Active power flow (MW)
  qMvar: number; // Reactive power flow (MVAR)
}

/** IEC 61970-457 (DY) dynamic model record (machine, exciter, governor, or IBR). */
export interface CgmesDynamicModel extends IdentifiedObject {
  profileClass: string; // e.g. SynchronousMachineTimeConstantReactance, ExcIEEEAC1A, PowerElectronicsConnection
  targetEquipmentId?: string | undefined;
  parameters: Record<string, number>;
}

/** IEC 61968 distribution per-phase line segment record. */
export interface CgmesACLineSegmentPhase extends IdentifiedObject {
  acLineSegmentId: string;
  phase: "A" | "B" | "C" | "N" | string;
}

/** IEC 61968-13 CDPSM Feeder container. */
export interface CimFeeder extends IdentifiedObject {
  normalEnergizingSubstationId?: string | undefined;
}

/** IEC 61968 / 61970 EnergySource (substation swing / source equivalent). */
export interface CimEnergySource extends IdentifiedObject {
  nominalVoltageKv: number;
  voltageMagnitudeKv?: number | undefined;
  voltageAngleDeg?: number | undefined;
  r?: number | undefined;
  x?: number | undefined;
}

/** IEC 61970 / 61968 Switching device (Breaker, LoadBreakSwitch, Fuse, Recloser, Disconnector). */
export interface CimSwitch extends IdentifiedObject {
  switchType: "Breaker" | "LoadBreakSwitch" | "Fuse" | "Recloser" | "Disconnector";
  normalOpen: boolean;
  open: boolean;
  ratedCurrentA?: number | undefined;
}

/** IEC 61968 PerLengthSequenceImpedance catalog entry. */
export interface CimPerLengthImpedance extends IdentifiedObject {
  r: number;
  x: number;
  bch: number;
  gch: number;
  r0?: number | undefined;
  x0?: number | undefined;
}

/** IEC 61970 North American EMS ControlArea. */
export interface CimControlArea extends IdentifiedObject {
  type?: string | undefined;
  netInterchangeMw?: number | undefined;
}

/** IEC 61970 GeographicalRegion / SubGeographicalRegion. */
export interface CimGeographicalRegion extends IdentifiedObject {
  isSubRegion: boolean;
  regionId?: string | undefined;
}

export interface CgmesSourceLocation {
  startOffset: number;
  endOffset: number;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
}

/** Complete in-memory representation of parsed CGMES / CIM profiles. */
export interface CgmesModel {
  substations: Map<string, CgmesSubstation>;
  voltageLevels: Map<string, CgmesVoltageLevel>;
  busbars: Map<string, CgmesBusbarSection>;
  nodes: Map<string, CgmesTopologicalNode>;
  connectivityNodes: Map<string, CgmesConnectivityNode>;
  terminals: Map<string, CgmesTerminal>;
  lines: Map<string, CgmesACLineSegment>;
  transformers: Map<string, CgmesPowerTransformer>;
  transformerEnds: Map<string, CgmesPowerTransformerEnd>;
  generators: Map<string, CgmesSynchronousMachine>;
  loads: Map<string, CgmesEnergyConsumer>;
  shunts: Map<string, CgmesLinearShuntCompensator>;
  svVoltages: Map<string, CgmesSvVoltage>;
  svFlows: Map<string, CgmesSvPowerFlow>;
  baseVoltages: Map<string, number>;
  dynamicModels?: Map<string, CgmesDynamicModel> | undefined;
  linePhases?: Map<string, CgmesACLineSegmentPhase> | undefined;
  feeders?: Map<string, CimFeeder> | undefined;
  energySources?: Map<string, CimEnergySource> | undefined;
  switches?: Map<string, CimSwitch> | undefined;
  perLengthImpedances?: Map<string, CimPerLengthImpedance> | undefined;
  controlAreas?: Map<string, CimControlArea> | undefined;
  regions?: Map<string, CimGeographicalRegion> | undefined;
  sourceLocations?: Map<string, CgmesSourceLocation> | undefined;
}
