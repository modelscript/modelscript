// SPDX-License-Identifier: AGPL-3.0-or-later

export interface SourceSpan {
  line: number;
  col: number;
  endLine: number;
  endCol: number;
}

export interface ToughRock {
  name: string;
  density: number; // kg/m^3
  porosity: number; // fraction [0, 1]
  permeabilityX: number; // m^2
  permeabilityY: number; // m^2
  permeabilityZ: number; // m^2
  thermalConductivity: number; // W/(m*K)
  specificHeat: number; // J/(kg*K)
  line: number;
  span?: SourceSpan | undefined;
  fieldSpans?: Record<string, SourceSpan> | undefined;
}

export interface ToughElement {
  name: string;
  rockName: string;
  volume: number; // m^3
  line: number;
  span?: SourceSpan | undefined;
  fieldSpans?: Record<string, SourceSpan> | undefined;
}

export interface ToughConnection {
  elem1: string;
  elem2: string;
  dist1: number; // m
  dist2: number; // m
  area: number; // interface area m^2
  angle: number; // orientation angle (0 = horizontal)
  line: number;
  span?: SourceSpan | undefined;
  fieldSpans?: Record<string, SourceSpan> | undefined;
}

export interface ToughGenerator {
  elem: string;
  name: string;
  type: string; // "MASS", "HEAT", "DELV"
  rate: number; // kg/s or J/s
  enthalpy: number; // J/kg
  line: number;
  span?: SourceSpan | undefined;
}

export interface ToughIncon {
  elem: string;
  pressure: number; // Pa
  temperature: number; // deg C
  line: number;
  span?: SourceSpan | undefined;
  fieldSpans?: Record<string, SourceSpan> | undefined;
}

export interface ToughDeck {
  title?: string | undefined;
  rocks: ToughRock[];
  elements: ToughElement[];
  connections: ToughConnection[];
  generators: ToughGenerator[];
  inconds: ToughIncon[];
}

export interface GeothermalWellResult {
  element: string;
  wellName: string;
  massRateKgS: number;
  enthalpyJPerKg: number;
  thermalPowerMW: number;
  steamFraction: number;
}
