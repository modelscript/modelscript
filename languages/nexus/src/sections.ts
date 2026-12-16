// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/nexus — Declarative Section Schemas for Nexus Decks.
 */

import { defineSections, opaqueSection, positionalRow, sectionField } from "@modelscript/dsl";

export const NEXUS_SECTIONS = defineSections({
  TITLE: opaqueSection({ affectsTopology: false, description: "Simulation study title" }),
  RUNCONTROL: opaqueSection({ affectsTopology: false, description: "Run control settings" }),
  GRID: opaqueSection({ affectsTopology: false, description: "Subsurface grid dimensions and rock properties" }),
  WELLSPEC: positionalRow(
    [
      sectionField("well", "identifier", { affectsTopology: true }),
      sectionField("i", "i32"),
      sectionField("j", "i32"),
      sectionField("k", "i32"),
      sectionField("radius", "f64", { optional: true, default: 0.25 }),
      sectionField("skin", "f64", { optional: true, default: 0 }),
      sectionField("wi", "f64", { optional: true }),
    ],
    { affectsTopology: true, description: "Subsurface well completion specifications" },
  ),
  NODES: positionalRow(
    [
      sectionField("name", "identifier", { affectsTopology: true }),
      sectionField("type", "enum", {
        enumValues: ["WELLHEAD", "MANIFOLD", "SEPARATOR", "JUNCTION", "SINK"],
        affectsTopology: true,
      }),
      sectionField("depth", "f64", { optional: true, default: 0 }),
      sectionField("fixedPressure", "f64", { optional: true }),
    ],
    { affectsTopology: true, description: "Surface network nodes" },
  ),
  CONNS: positionalRow(
    [
      sectionField("name", "identifier", { affectsTopology: true }),
      sectionField("fromNode", "identifier", { affectsTopology: true, refSections: ["NODES"] }),
      sectionField("toNode", "identifier", { affectsTopology: true, refSections: ["NODES"] }),
      sectionField("diameter", "f64"),
      sectionField("length", "f64"),
      sectionField("roughness", "f64", { optional: true, default: 0.00015 }),
      sectionField("chokeDiameter", "f64", { optional: true }),
    ],
    { affectsTopology: true, description: "Surface network pipe and choke connections" },
  ),
  WELLHEAD: positionalRow(
    [
      sectionField("well", "identifier", { affectsTopology: true, refSections: ["WELLSPEC"] }),
      sectionField("node", "identifier", { affectsTopology: true, refSections: ["NODES"] }),
    ],
    { affectsTopology: true, description: "Coupling between subsurface WELLSPEC wells and surface NODES" },
  ),
  CONSTRAINTS: positionalRow(
    [
      sectionField("target", "identifier", { affectsTopology: false, refSections: ["WELLSPEC", "NODES"] }),
      sectionField("maxRate", "f64", { optional: true }),
      sectionField("minPressure", "f64", { optional: true }),
      sectionField("maxPressure", "f64", { optional: true }),
    ],
    { affectsTopology: false, description: "Well and surface node operating constraints" },
  ),
  TIME: opaqueSection({ affectsTopology: false, description: "Recurrent simulation time steps" }),
});
