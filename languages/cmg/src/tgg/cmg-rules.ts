// SPDX-License-Identifier: AGPL-3.0-or-later

import { tggComplement, tggEq, tggReconcilePhysics, tggRule, type PolyglotConfig } from "@modelscript/dsl";

export const cmgTggRules = [
  tggRule({
    name: "CmgWellToModelicaBoundary",
    sourceLang: "cmg",
    targetLang: "modelica",
    priority: 15,
    source: ($, v) => $["CmgWell"]?.({ name: v("wellName"), targetBhp: v("bhp") }),
    target: ($, v) =>
      $["ComponentClause"]?.({
        name: v("wellName"),
        typeSpecifier: "Modelica.Fluid.Sources.Boundary_pT",
        p: v("bhp"),
      }),
    where: (v) => [
      tggEq(v("wellName"), v("wellName")),
      tggEq(v("bhp"), v("bhp")),
      tggReconcilePhysics(v("bhp"), v("bhp"), { min: 1.0, max: 100000.0 }),
      tggComplement(["type", "operateMode", "steamQuality"]),
    ],
  }),
  tggRule({
    name: "CmgGridToSysmlPart",
    sourceLang: "cmg",
    targetLang: "sysml2",
    priority: 10,
    source: ($, v) => $["CmgGrid"]?.({ name: v("gridName"), porosity: v("phi") }),
    target: ($, v) =>
      $["PartUsage"]?.({
        declaredName: v("gridName"),
        declaredType: "CmgReservoirGrid",
        porosity: v("phi"),
      }),
    where: (v) => [
      tggEq(v("gridName"), v("gridName")),
      tggEq(v("phi"), v("phi")),
      tggReconcilePhysics(v("phi"), v("phi"), { min: 0.0, max: 1.0 }),
      tggComplement(["ni", "nj", "nk", "permI", "dualPorosity"]),
    ],
  }),
];

export const cmgPolyglotConfig: PolyglotConfig = {
  languages: ["modelica", "sysml2"],
  rules: cmgTggRules,
};
