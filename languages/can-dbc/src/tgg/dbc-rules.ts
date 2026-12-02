// SPDX-License-Identifier: AGPL-3.0-or-later

import { tggComplement, tggEq, tggReconcilePhysics, tggRule, type PolyglotConfig } from "@modelscript/dsl";

export const canDbcTggRules = [
  tggRule({
    name: "CanSignalToModelicaSignal",
    sourceLang: "can-dbc",
    targetLang: "modelica",
    priority: 10,
    source: ($, v) => $["DbcSignal"]?.({ name: v("sigName"), unit: v("unitStr") }),
    target: ($, v) =>
      $["ComponentClause"]?.({
        name: v("sigName"),
        typeSpecifier: "Real",
        unit: v("unitStr"),
      }),
    where: (v) => [
      tggEq(v("sigName"), v("sigName")),
      tggEq(v("unitStr"), v("unitStr")),
      tggComplement(["startBit", "bitLength", "byteOrder", "factor", "offset"]),
    ],
  }),
  tggRule({
    name: "CanMessageToAutosarPdu",
    sourceLang: "can-dbc",
    targetLang: "autosar",
    priority: 10,
    source: ($, v) => $["DbcMessage"]?.({ name: v("msgName"), dlc: v("dlcBytes") }),
    target: ($, v) => $["ISignalIPdu"]?.({ shortName: v("msgName"), lengthBytes: v("dlcBytes") }),
    where: (v) => [
      tggEq(v("msgName"), v("msgName")),
      tggEq(v("dlcBytes"), v("dlcBytes")),
      tggReconcilePhysics(v("dlcBytes"), v("dlcBytes"), { min: 0, max: 64 }),
      tggComplement(["id", "isExtended", "transmitter"]),
    ],
  }),
];

export const canDbcPolyglotConfig: PolyglotConfig = {
  languages: ["modelica", "autosar"],
  rules: canDbcTggRules,
};
