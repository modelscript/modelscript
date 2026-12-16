// SPDX-License-Identifier: AGPL-3.0-or-later

import { tggComplement, tggEq, tggReconcilePhysics, tggRule, type PolyglotConfig } from "@modelscript/dsl";

export const intersectTggRules = [
  tggRule({
    name: "IntersectWellConstraintToEclipseControl",
    sourceLang: "intersect",
    targetLang: "eclipse",
    priority: 15,
    source: ($, v) => $["WellConstraint"]?.({ target: v("wellName"), bhp: v("bhp") }),
    target: ($, v) => $["WellControl"]?.({ wellName: v("wellName"), bhpLimit: v("bhp") }),
    where: (v) => [
      tggEq(v("wellName"), v("wellName")),
      tggEq(v("bhp"), v("bhp")),
      tggReconcilePhysics(v("bhp"), v("bhp"), { min: 1.0, max: 1500.0 }),
      tggComplement(["controlMode", "oilRate", "waterCut"]),
    ],
  }),
  tggRule({
    name: "IntersectFieldManagementToModelicaParameter",
    sourceLang: "intersect",
    targetLang: "modelica",
    priority: 12,
    source: ($, v) => $["FieldManagementConstraint"]?.({ name: v("paramName"), limit: v("limit") }),
    target: ($, v) =>
      $["ComponentClause"]?.({
        name: v("paramName"),
        typeSpecifier: "Modelica.Blocks.Sources.Constant",
        k: v("limit"),
      }),
    where: (v) => [
      tggEq(v("paramName"), v("paramName")),
      tggEq(v("limit"), v("limit")),
      tggReconcilePhysics(v("limit"), v("limit"), { min: 0.0, max: 1.0e6 }),
      tggComplement(["unit", "constraintType"]),
    ],
  }),
  tggRule({
    name: "IntersectReservoirToEclipseGrid",
    sourceLang: "intersect",
    targetLang: "eclipse",
    priority: 10,
    source: ($, v) => $["ReservoirModel"]?.({ name: v("gridName"), porosity: v("phi") }),
    target: ($, v) => $["ReservoirGrid"]?.({ name: v("gridName"), porosity: v("phi") }),
    where: (v) => [
      tggEq(v("gridName"), v("gridName")),
      tggEq(v("phi"), v("phi")),
      tggReconcilePhysics(v("phi"), v("phi"), { min: 0.0, max: 1.0 }),
      tggComplement(["nx", "ny", "nz", "permx"]),
    ],
  }),
];

export const intersectPolyglotConfig: PolyglotConfig = {
  languages: ["eclipse", "modelica"],
  rules: intersectTggRules,
};
