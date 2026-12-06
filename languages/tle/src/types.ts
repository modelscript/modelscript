// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Domain Intermediate Representation (IR) types for NORAD TLE (Two-Line Element Set).
 */

export interface TleSpan {
  startOffset: number;
  endOffset: number;
  line: number;
  col: number;
  endLine?: number | undefined;
  endCol?: number | undefined;
}

export interface TleParseDiagnostic {
  code: "TLE1001" | "TLE1002";
  message: string;
  span: TleSpan;
}

export type TleClassification = "U" | "C" | "S";

export interface TleLine1 {
  raw: string;
  lineNumber: 1;
  catalogNumber: number;
  catalogNumberStr: string;
  classification: TleClassification;
  intlDesignator: string;
  launchYear: number;
  launchNumber: number;
  launchPiece: string;
  epochYear: number;
  epochFullYear: number;
  epochDay: number;
  ndot: number;
  nddot: number;
  bstar: number;
  ephemerisType: number;
  elementSetNumber: number;
  checksum: number;
  computedChecksum: number;
  checksumValid: boolean;
  span: TleSpan;
}

export interface TleLine2 {
  raw: string;
  lineNumber: 2;
  catalogNumber: number;
  catalogNumberStr: string;
  inclination: number;
  raan: number;
  eccentricity: number;
  argPerigee: number;
  meanAnomaly: number;
  meanMotion: number;
  revolutionNumber: number;
  checksum: number;
  computedChecksum: number;
  checksumValid: boolean;
  span: TleSpan;
}

export interface TleOrbitalDerived {
  semiMajorAxisKm: number;
  orbitalPeriodSec: number;
  angularMomentumKm2PerSec: number;
  eccentricAnomalyRad: number;
  trueAnomalyRad: number;
  initialRadiusKm: number;
  initialRadialVelocityKmPerSec: number;
  initialAngularRateRadPerSec: number;
  perigeeAltitudeKm: number;
  apogeeAltitudeKm: number;
}

export interface TleRecord {
  name: string;
  hasNameLine: boolean;
  nameSpan?: TleSpan | undefined;
  catalogNumber: number;
  line1: TleLine1;
  line2: TleLine2;
  derived: TleOrbitalDerived;
  span: TleSpan;
}

export interface TleComment {
  text: string;
  span: TleSpan;
}

export interface TleProgram {
  uri: string;
  name: string;
  records: TleRecord[];
  comments: TleComment[];
  parseDiagnostics: TleParseDiagnostic[];
}

export type TleDocument = TleProgram;
