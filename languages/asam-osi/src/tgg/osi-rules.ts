// SPDX-License-Identifier: AGPL-3.0-or-later

import { tggComplement, tggEq, tggReconcilePhysics, tggRule, type PolyglotConfig } from "@modelscript/dsl";

export const osiTggRules = [
  tggRule({
    name: "OsiMovingObjectToOpenScenarioEntity",
    sourceLang: "asam-osi",
    targetLang: "openscenario",
    priority: 10,
    source: ($, v) => $["OsiMovingObject"]?.({ id: v("objId"), type: v("objType") }),
    target: ($, v) => $["ScenarioObject"]?.({ name: v("objId"), objectType: "vehicle", category: v("objType") }),
    where: (v) => [
      tggEq(v("objId"), v("objId")),
      tggEq(v("objType"), v("objType")),
      tggComplement(["base", "assignedLaneIds"]),
    ],
  }),
  tggRule({
    name: "OsiMovingObjectToModelicaKinematics",
    sourceLang: "asam-osi",
    targetLang: "modelica",
    priority: 10,
    source: ($, v) => $["OsiMovingObject"]?.({ id: v("objId"), yaw: v("yawRad") }),
    target: ($, v) =>
      $["ComponentClause"]?.({
        name: v("objId"),
        typeSpecifier: "Real",
        start: v("yawRad"),
      }),
    where: (v) => [
      tggEq(v("objId"), v("objId")),
      tggReconcilePhysics(v("yawRad"), v("yawRad"), { min: -2 * Math.PI, max: 2 * Math.PI }),
      tggComplement(["position", "velocity", "dimension"]),
    ],
  }),
];

export const osiPolyglotConfig: PolyglotConfig = {
  languages: ["openscenario", "modelica"],
  rules: osiTggRules,
};
