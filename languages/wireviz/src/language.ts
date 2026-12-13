// SPDX-License-Identifier: AGPL-3.0-or-later

import { IOF_IRIS, language, PHYSICAL_DOMAIN_IRIS, tggComplement, tggEq, tggRule } from "@modelscript/dsl";
import { canIndexWireViz, indexWireVizDocument } from "./indexing.js";

/**
 * Triple Graph Grammar (TGG) correspondence rules linking WireViz harness entities to KiCad PCB/Schematic.
 */
export const wirevizTggRules = [
  tggRule({
    name: "HarnessConnectorToKiCadFootprint",
    sourceLang: "wireviz",
    targetLang: "kicad",
    priority: 15,
    source: ($, v) => $["HarnessConnector"]?.({ name: v("designator"), type: v("fp") }),
    target: ($, v) => $["kicad_footprint"]?.({ name: v("designator"), libId: v("fp") }),
    where: (v) => [
      tggEq(v("designator"), v("designator")),
      tggEq(v("fp"), v("fp")),
      tggComplement(["pinlabels", "pins", "asil"]),
    ],
  }),
  tggRule({
    name: "HarnessCavityToKiCadPin",
    sourceLang: "wireviz",
    targetLang: "kicad",
    priority: 12,
    source: ($, v) => $["HarnessCavity"]?.({ connector: v("conn"), pin: v("pinNum"), net: v("netName") }),
    target: ($, v) => $["kicad_pad"]?.({ connector: v("conn"), number: v("pinNum"), net: v("netName") }),
    where: (v) => [tggEq(v("conn"), v("conn")), tggEq(v("pinNum"), v("pinNum")), tggEq(v("netName"), v("netName"))],
  }),
  tggRule({
    name: "HarnessWireToKiCadNet",
    sourceLang: "wireviz",
    targetLang: "kicad",
    priority: 10,
    source: ($, v) => $["HarnessWire"]?.({ name: v("wireName"), net: v("netName"), ampacityA: v("ampacity") }),
    target: ($, v) => $["kicad_net"]?.({ name: v("netName") }),
    where: (v) => [tggEq(v("netName"), v("netName")), tggComplement(["gaugeMm2", "lengthM", "sharedResources"])],
  }),
];

/**
 * DSL language specification for WireViz YAML harness files (`.wireviz.yml`, `.wv.yml`).
 */
export const wirevizLanguage = language({
  name: "wireviz",
  displayName: "WireViz Harness",
  fileExtensions: [".wireviz.yml", ".wv.yml"],
  maturity: "experimental",
  indexing: {
    canIndex: canIndexWireViz,
    indexFile: indexWireVizDocument,
  },
  ontology: {
    classes: {
      Connector: IOF_IRIS.Component,
      Wire: IOF_IRIS.Component,
      Splice: IOF_IRIS.Component,
      Harness: IOF_IRIS.Assembly,
    },
    ports: {
      Cavity: { portClass: IOF_IRIS.Pin, physicalDomain: PHYSICAL_DOMAIN_IRIS.ElectricalPort },
    },
  },
  polyglot: {
    languages: ["kicad"],
    rules: wirevizTggRules,
  },
});

export default wirevizLanguage;
