// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Domain Intermediate Representation (IR) types for MIT ICES STRUDL / GT STRUDL (1965).
 */

export interface StrudlSpan {
  startOffset: number;
  endOffset: number;
  line: number;
  col: number;
  endLine?: number | undefined;
  endCol?: number | undefined;
}

export interface StrudlParseDiagnostic {
  code: "STR1001";
  message: string;
  span: StrudlSpan;
}

export interface StrudlUnits {
  force?: string | undefined;
  length?: string | undefined;
  angle?: string | undefined;
  temperature?: string | undefined;
  time?: string | undefined;
  raw: string[];
  span: StrudlSpan;
}

export interface StrudlTypeSpec {
  geometry: string;
  span: StrudlSpan;
}

export interface StrudlJoint {
  id: string;
  x: number;
  y: number;
  z: number;
  isSupport: boolean;
  span: StrudlSpan;
}

export interface StrudlJointRelease {
  jointId: string;
  releases: string[];
  span: StrudlSpan;
}

export interface StrudlMember {
  id: string;
  startJoint: string;
  endJoint: string;
  span: StrudlSpan;
}

export interface StrudlMemberProperty {
  memberIds: string[];
  sectionType?: string | undefined;
  properties: Record<string, number>;
  rawTokens: string[];
  span: StrudlSpan;
}

export interface StrudlConstant {
  name: string;
  value: number;
  target: string;
  span: StrudlSpan;
}

export interface StrudlJointLoad {
  jointId: string;
  kind: "FORCE" | "MOMENT" | "DISPLACEMENT";
  axis: "X" | "Y" | "Z";
  value: number;
  span: StrudlSpan;
}

export interface StrudlMemberLoad {
  memberId: string;
  raw: string;
  span: StrudlSpan;
}

export interface StrudlLoading {
  id: string;
  title?: string | undefined;
  jointLoads: StrudlJointLoad[];
  memberLoads: StrudlMemberLoad[];
  span: StrudlSpan;
}

export interface StrudlAnalysisCommand {
  kind: "STIFFNESS ANALYSIS" | "LIST" | "PRINT" | "FINISH";
  args: string[];
  span: StrudlSpan;
}

export interface StrudlComment {
  text: string;
  span: StrudlSpan;
}

export interface StrudlProgram {
  uri: string;
  projectId: string;
  title: string;
  units: StrudlUnits | undefined;
  structureType: StrudlTypeSpec | undefined;
  joints: StrudlJoint[];
  jointReleases: StrudlJointRelease[];
  members: StrudlMember[];
  memberProperties: StrudlMemberProperty[];
  constants: StrudlConstant[];
  loadings: StrudlLoading[];
  commands: StrudlAnalysisCommand[];
  hasStiffnessAnalysis: boolean;
  hasFinish: boolean;
  comments: StrudlComment[];
  parseDiagnostics: StrudlParseDiagnostic[];
}

export type StrudlDocument = StrudlProgram;
