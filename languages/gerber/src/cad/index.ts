// SPDX-License-Identifier: AGPL-3.0-or-later

export {
  MM_PER_INCH,
  computeApertureAreaMm2,
  lowerGerberToCadSolids,
  lowerGerberToGeometry,
  resolveGerberArc,
  unitToMm,
  type GerberCadExtrusionOptions,
  type ResolvedArc,
} from "./geometry.js";
export {
  gerberToMachiningProgram,
  type GerberMachiningFormat,
  type GerberMachiningOptions,
  type GerberMachiningProgram,
  type GerberMachiningSegment,
  type GerberMachiningSegmentKind,
  type GerberMachiningStock,
  type GerberMachiningTool,
  type GerberMachiningToolType,
} from "./machining-adapter.js";
