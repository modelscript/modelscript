// SPDX-License-Identifier: AGPL-3.0-or-later

import { tggComplement, tggEq, tggReconcilePhysics, tggRule, type PolyglotConfig } from "@modelscript/dsl";

export const eclipseTggRules = [
  tggRule({
    name: "EclipseWellToModelicaSink",
    sourceLang: "eclipse",
    targetLang: "modelica",
    priority: 15,
    source: ($, v) => $["WellSpec"]?.({ name: v("wellName"), bhpBar: v("bhp") }),
    target: ($, v) =>
      $["ComponentClause"]?.({
        name: v("wellName"),
        typeSpecifier: "Modelica.Fluid.Sources.Boundary_pT",
        p: v("bhp"),
      }),
    where: (v) => [
      tggEq(v("wellName"), v("wellName")),
      tggEq(v("bhp"), v("bhp")),
      tggReconcilePhysics(v("bhp"), v("bhp"), { min: 1.0, max: 1500.0 }),
      tggComplement(["wellGroup", "phase", "skin"]),
    ],
  }),
  tggRule({
    name: "EclipseGridToSysmlPart",
    sourceLang: "eclipse",
    targetLang: "sysml2",
    priority: 10,
    source: ($, v) => $["ReservoirGrid"]?.({ name: v("gridName"), porosity: v("phi") }),
    target: ($, v) =>
      $["PartUsage"]?.({ declaredName: v("gridName"), declaredType: "ReservoirGrid", porosity: v("phi") }),
    where: (v) => [
      tggEq(v("gridName"), v("gridName")),
      tggEq(v("phi"), v("phi")),
      tggReconcilePhysics(v("phi"), v("phi"), { min: 0.0, max: 1.0 }),
      tggComplement(["nx", "ny", "nz", "permx"]),
    ],
  }),
  tggRule({
    name: "EclipseWellToCmgWell",
    sourceLang: "eclipse",
    targetLang: "cmg",
    priority: 14,
    source: ($, v) => $["WellSpec"]?.({ name: v("wellName"), bhpBar: v("bhp") }),
    target: ($, v) => $["CmgWell"]?.({ name: v("wellName"), targetBhp: v("bhp") }),
    where: (v) => [
      tggEq(v("wellName"), v("wellName")),
      tggEq(v("bhp"), v("bhp")),
      tggReconcilePhysics(v("bhp"), v("bhp"), { min: 1.0, max: 100000.0 }),
      tggComplement(["wellGroup", "phase", "skin"]),
    ],
  }),
  tggRule({
    name: "EclipseGridToCmgGrid",
    sourceLang: "eclipse",
    targetLang: "cmg",
    priority: 11,
    source: ($, v) => $["ReservoirGrid"]?.({ name: v("gridName"), porosity: v("phi") }),
    target: ($, v) => $["CmgGrid"]?.({ name: v("gridName"), porosity: v("phi") }),
    where: (v) => [
      tggEq(v("gridName"), v("gridName")),
      tggEq(v("phi"), v("phi")),
      tggReconcilePhysics(v("phi"), v("phi"), { min: 0.0, max: 1.0 }),
      tggComplement(["nx", "ny", "nz", "permx"]),
    ],
  }),
  tggRule({
    name: "EclipseWellToNexusWell",
    sourceLang: "eclipse",
    targetLang: "nexus",
    priority: 13,
    source: ($, v) => $["WellSpec"]?.({ name: v("wellName"), bhpBar: v("bhp") }),
    target: ($, v) => $["NexusWellSpec"]?.({ name: v("wellName"), pwf: v("bhp") }),
    where: (v) => [
      tggEq(v("wellName"), v("wellName")),
      tggEq(v("bhp"), v("bhp")),
      tggReconcilePhysics(v("bhp"), v("bhp"), { min: 1.0, max: 20000.0 }),
      tggComplement(["wellGroup", "phase", "skin"]),
    ],
  }),
  tggRule({
    name: "EclipseGridToNexusGrid",
    sourceLang: "eclipse",
    targetLang: "nexus",
    priority: 10,
    source: ($, v) => $["ReservoirGrid"]?.({ name: v("gridName"), porosity: v("phi") }),
    target: ($, v) => $["NexusGrid"]?.({ name: v("gridName"), porosity: v("phi") }),
    where: (v) => [
      tggEq(v("gridName"), v("gridName")),
      tggEq(v("phi"), v("phi")),
      tggReconcilePhysics(v("phi"), v("phi"), { min: 0.0, max: 1.0 }),
      tggComplement(["nx", "ny", "nz", "permx"]),
    ],
  }),
];

export const eclipsePolyglotConfig: PolyglotConfig = {
  languages: ["modelica", "sysml2", "cmg", "nexus"],
  rules: eclipseTggRules,
};
