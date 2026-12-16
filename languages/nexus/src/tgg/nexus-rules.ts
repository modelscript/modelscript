// SPDX-License-Identifier: AGPL-3.0-or-later

import { tggComplement, tggEq, tggReconcilePhysics, tggRule, type PolyglotConfig } from "@modelscript/dsl";

export const nexusTggRules = [
  tggRule({
    name: "NexusConnectionToOlgaFlowpath",
    sourceLang: "nexus",
    targetLang: "olga",
    priority: 15,
    source: ($, v) => $["NexusConnection"]?.({ name: v("connName"), diameter: v("diam"), length: v("len") }),
    target: ($, v) => $["FlowpathElement"]?.({ name: v("connName"), diameter: v("diam"), length: v("len") }),
    where: (v) => [
      tggEq(v("connName"), v("connName")),
      tggEq(v("diam"), v("diam")),
      tggEq(v("len"), v("len")),
      tggReconcilePhysics(v("diam"), v("diam"), { min: 0.01, max: 5.0 }),
      tggComplement(["roughness", "chokeDiameter"]),
    ],
  }),
  tggRule({
    name: "NexusNodeToOlgaNode",
    sourceLang: "nexus",
    targetLang: "olga",
    priority: 12,
    source: ($, v) => $["NexusNode"]?.({ name: v("nodeName"), pressure: v("p") }),
    target: ($, v) => $["NodeElement"]?.({ name: v("nodeName"), pressure: v("p") }),
    where: (v) => [
      tggEq(v("nodeName"), v("nodeName")),
      tggEq(v("p"), v("p")),
      tggReconcilePhysics(v("p"), v("p"), { min: 1.0, max: 1e8 }),
      tggComplement(["depth", "nodeType"]),
    ],
  }),
  tggRule({
    name: "NexusWellToModelicaBoundary",
    sourceLang: "nexus",
    targetLang: "modelica",
    priority: 10,
    source: ($, v) => $["NexusWellSpec"]?.({ name: v("wellName"), pwf: v("p") }),
    target: ($, v) =>
      $["ComponentClause"]?.({
        name: v("wellName"),
        typeSpecifier: "Modelica.Fluid.Sources.Boundary_pT",
        p: v("p"),
      }),
    where: (v) => [
      tggEq(v("wellName"), v("wellName")),
      tggEq(v("p"), v("p")),
      tggReconcilePhysics(v("p"), v("p"), { min: 1.0, max: 20000.0 }),
      tggComplement(["completions", "skin"]),
    ],
  }),
];

export const nexusPolyglotConfig: PolyglotConfig = {
  languages: ["olga", "modelica"],
  rules: nexusTggRules,
};
