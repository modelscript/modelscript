// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/eclipse — Declarative Section Schemas for ECLIPSE 100/300 Keyword Tables.
 */

import {
  buildSectionTabularConfigs,
  defineSections,
  opaqueSection,
  positionalRow,
  sectionField,
} from "@modelscript/dsl";

export const eclipseSectionSchemas = defineSections({
  WELSPECS: positionalRow(
    [
      sectionField("wellName", "identifier", { affectsTopology: true }),
      sectionField("group", "identifier", { optional: true, default: "G1" }),
      sectionField("i", "i32", { affectsTopology: true }),
      sectionField("j", "i32", { affectsTopology: true }),
      sectionField("refDepth", "f64", { optional: true }),
      sectionField("preferredPhase", "enum", {
        optional: true,
        default: "OIL",
        enumValues: ["OIL", "WATER", "GAS", "LIQ"],
      }),
    ],
    { affectsTopology: true, description: "Well specification header records" },
  ),
  COMPDAT: positionalRow(
    [
      sectionField("wellName", "identifier", { affectsTopology: true, refSections: ["WELSPECS"] }),
      sectionField("i", "i32", { affectsTopology: true }),
      sectionField("j", "i32", { affectsTopology: true }),
      sectionField("k1", "i32", { affectsTopology: true }),
      sectionField("k2", "i32", { affectsTopology: true }),
      sectionField("status", "enum", {
        optional: true,
        default: "OPEN",
        enumValues: ["OPEN", "SHUT", "AUTO"],
        affectsTopology: true,
      }),
      sectionField("satTable", "i32", { optional: true, default: 1 }),
      sectionField("wellIndex", "f64", { optional: true, default: 50.0 }),
      sectionField("diameter", "f64", { optional: true, default: 0.5 }),
    ],
    { affectsTopology: true, description: "Well completion connection data" },
  ),
  WCONPROD: positionalRow(
    [
      sectionField("wellName", "identifier", { refSections: ["WELSPECS"] }),
      sectionField("status", "enum", {
        optional: true,
        default: "OPEN",
        enumValues: ["OPEN", "SHUT", "STOP"],
      }),
      sectionField("controlMode", "enum", {
        optional: true,
        default: "ORAT",
        enumValues: ["ORAT", "WRAT", "GRAT", "LRAT", "RESV", "BHP", "THP"],
      }),
      sectionField("oilRate", "f64", { optional: true, default: 1000.0 }),
      sectionField("waterRate", "f64", { optional: true, default: 0.0 }),
      sectionField("gasRate", "f64", { optional: true, default: 0.0 }),
      sectionField("liquidRate", "f64", { optional: true, default: 1000.0 }),
      sectionField("bhpLimit", "f64", { optional: true, default: 2000.0 }),
    ],
    { affectsTopology: false, description: "Production well control data" },
  ),
  WCONINJE: positionalRow(
    [
      sectionField("wellName", "identifier", { refSections: ["WELSPECS"] }),
      sectionField("fluidType", "enum", {
        enumValues: ["WATER", "GAS", "OIL", "STEAM"],
      }),
      sectionField("status", "enum", {
        optional: true,
        default: "OPEN",
        enumValues: ["OPEN", "SHUT", "STOP"],
      }),
      sectionField("controlMode", "enum", {
        optional: true,
        default: "RATE",
        enumValues: ["RATE", "RESV", "BHP", "THP"],
      }),
      sectionField("rate", "f64", { optional: true, default: 2000.0 }),
      sectionField("bhpLimit", "f64", { optional: true, default: 5000.0 }),
    ],
    { affectsTopology: false, description: "Injection well control data" },
  ),
  PVDO: positionalRow([sectionField("pressure", "f64"), sectionField("fvf", "f64"), sectionField("viscosity", "f64")], {
    affectsTopology: false,
    description: "Dead oil PVT properties table",
  }),
  SWOF: positionalRow(
    [
      sectionField("saturation", "f64"),
      sectionField("krw", "f64"),
      sectionField("krow", "f64"),
      sectionField("pcow", "f64", { optional: true, default: 0.0 }),
    ],
    { affectsTopology: false, description: "Water-oil saturation functions table" },
  ),
  PORO: opaqueSection({ affectsTopology: false, description: "Cell porosity array" }),
  PERMX: opaqueSection({ affectsTopology: false, description: "Cell X-permeability array" }),
});

export const eclipseTabularConfig = buildSectionTabularConfigs(eclipseSectionSchemas);
