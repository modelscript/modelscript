// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Canonical types for ModelScript Dual-Mode Electric Verified Cognitive SCADA.
 * Shared across the Persistent Electric UNS, Zero-Touch Auto-SCADA Compiler,
 * Formal Supervisory Safety Shield, ISA-18.2 Alarm Engine, and Zonotope Copilot.
 */

export type ScadaDeploymentMode = "sidecar" | "native";

export type QualityCode =
  | "GOOD"
  | "UNCERTAIN_LAST_USABLE"
  | "BAD_COMM_FAILURE"
  | "BAD_SENSOR_FAULT"
  | "BAD_FDI_SUSPECT"
  | "FORCED"
  | "SUBSTITUTED";

export interface VqtValue<T = number | boolean | string> {
  value: T;
  quality: QualityCode;
  timestampMs: number;
  source?: string | undefined;
}

export interface ElectricUnsAddress {
  balancingAuthority: string;
  substation: string;
  voltageKv: number;
  bay: string;
  ied: string;
  lnClass: string;
  doName: string;
}

export type TagDataType = "REAL" | "INT" | "BOOL" | "STRING";

export interface ElectricTagDef {
  tagId: string;
  topic: string;
  address: ElectricUnsAddress;
  dataType: TagDataType;
  unit: string;
  description?: string | undefined;
  minValue?: number | undefined;
  maxValue?: number | undefined;
  deadbandAbs?: number | undefined;
  deadbandPct?: number | undefined;
  scale?: number | undefined;
  offset?: number | undefined;
  controllable?: boolean | undefined;
  dnp3PointIndex?: number | undefined;
  dnp3PointType?: "BI" | "BO" | "AI" | "AO" | "CNT" | undefined;
  iec61850Ref?: string | undefined;
  opcUaNodeId?: string | undefined;
}

export interface TagToDaeBinding {
  tagId: string;
  daeVarIndex: number;
  daeVarName: string;
  unit: string;
  scale: number;
  offset: number;
}

export interface ElectricBusNode {
  busId: string;
  name: string;
  baseKv: number;
  vmPu: number;
  vaDeg: number;
  minVmPu: number;
  maxVmPu: number;
  pLoadMw: number;
  qLoadMvar: number;
  isSlack?: boolean | undefined;
  isGrounded?: boolean | undefined;
  isEnergized?: boolean | undefined;
  substation?: string | undefined;
  bay?: string | undefined;
}

export interface ElectricBranchEdge {
  branchId: string;
  name: string;
  fromBusId: string;
  toBusId: string;
  kind: "LINE" | "TRANSFORMER";
  rPu: number;
  xPu: number;
  rateMva: number;
  pFlowMw?: number | undefined;
  qFlowMvar?: number | undefined;
  tapRatio?: number | undefined;
  inService: boolean;
}

export interface ElectricBreakerDevice {
  deviceId: string;
  name: string;
  kind: "CBR" | "DIS" | "ESW";
  fromBusId: string;
  toBusId: string;
  bay: string;
  closed: boolean;
  loadBreakCapable: boolean;
  earthSwitchLinkedId?: string | undefined;
  tagId?: string | undefined;
}

export interface ElectricGeneratorDevice {
  genId: string;
  name: string;
  busId: string;
  kind: "SYNC_GEN" | "BESS" | "PV_IBR" | "WIND_IBR";
  pMw: number;
  qMvar: number;
  pMinMw: number;
  pMaxMw: number;
  qMinMvar: number;
  qMaxMvar: number;
  inService: boolean;
  ieee2800Compliant?: boolean | undefined;
}

export interface ElectricTopologyModel {
  modelId: string;
  substationName: string;
  baseMva: number;
  frequencyHz: number;
  buses: ElectricBusNode[];
  branches: ElectricBranchEdge[];
  breakers: ElectricBreakerDevice[];
  generators: ElectricGeneratorDevice[];
}

export type SupervisoryCommandKind =
  | "BREAKER_OPEN"
  | "BREAKER_CLOSE"
  | "DISCONNECTOR_OPEN"
  | "DISCONNECTOR_CLOSE"
  | "TAP_STEP"
  | "SETPOINT_P_MW"
  | "SETPOINT_Q_MVAR";

export interface SupervisoryCommand {
  commandId: string;
  kind: SupervisoryCommandKind;
  targetDeviceId: string;
  targetTagId?: string | undefined;
  value: number | boolean;
  operatorId: string;
  coSignerOperatorId?: string | undefined;
  requestedAtMs: number;
  source: "HMI" | "DERMS_AI" | "COPILOT" | "SIDECAR_PROXY" | "SCHEDULE";
  reason?: string | undefined;
}

export interface SafetyCheckStageResult {
  stage: "STAGE_0_FDI" | "STAGE_1_INTERLOCK" | "STAGE_2_PHYSICS_N1" | "STAGE_3_PROOF_TOKEN";
  passed: boolean;
  latencyMs: number;
  summary: string;
  details?: Record<string, unknown> | undefined;
}

export type SupervisorySignatureAlgorithm = "ed25519" | "ml-dsa-44" | "ml-dsa-65" | "ml-dsa-87";

export interface SupervisoryCommandToken {
  tokenId: string;
  commandId: string;
  commandHashSha256: string;
  gridSnapshotSha256: string;
  proofDigestSha256: string;
  targetDeviceId: string;
  kind: SupervisoryCommandKind;
  value: number | boolean;
  operatorId: string;
  coSignerOperatorId?: string | undefined;
  issuedAtMs: number;
  expiresAtMs: number;
  signatureAlgorithm: SupervisorySignatureAlgorithm;
  signatureHex: string;
  publicKeyPem: string;
}

export interface SafetyVerdict {
  allowed: boolean;
  commandId: string;
  blockedByStage?: SafetyCheckStageResult["stage"] | undefined;
  reason: string;
  stages: SafetyCheckStageResult[];
  recommendedSafeSetpoint?: number | undefined;
  token?: SupervisoryCommandToken | undefined;
  totalLatencyMs: number;
}

export type Isa182AlarmState =
  "NORMAL" | "UNACK_ACTIVE" | "ACK_ACTIVE" | "UNACK_CLEARED" | "SHELVED" | "SUPPRESSED" | "OUT_OF_SERVICE";

export type Isa182AlarmPriority = "CRITICAL" | "HIGH" | "MEDIUM" | "LOW" | "DIAGNOSTIC";

export interface Isa182AlarmRecord {
  alarmId: string;
  tagId: string;
  busId?: string | undefined;
  deviceId?: string | undefined;
  priority: Isa182AlarmPriority;
  state: Isa182AlarmState;
  message: string;
  raisedAtMs: number;
  clearedAtMs?: number | undefined;
  ackedAtMs?: number | undefined;
  ackedBy?: string | undefined;
  shelvedUntilMs?: number | undefined;
  shelveReason?: string | undefined;
  suppressedByAlarmId?: string | undefined;
  stlRobustnessMargin?: number | undefined;
  predictedViolationSec?: number | undefined;
  isRootCause?: boolean | undefined;
}

export interface CausalAlarmCluster {
  rootCauseAlarmId: string;
  rootCauseBusId?: string | undefined;
  rootCauseMessage: string;
  suppressedChildAlarmIds: string[];
  totalCollapsedCount: number;
  explanation: string;
}

export interface SwitchingOrderStep {
  stepNumber: number;
  description: string;
  command: SupervisoryCommand;
}

export interface PreVerifiedSwitchingCard {
  cardId: string;
  goal: string;
  overallSafe: boolean;
  steps: {
    stepNumber: number;
    description: string;
    command: SupervisoryCommand;
    verdict: SafetyVerdict;
    stlRobustness?: number | undefined;
  }[];
  citations: string[];
  generatedAtMs: number;
}
