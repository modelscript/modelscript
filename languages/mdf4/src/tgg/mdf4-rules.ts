// SPDX-License-Identifier: AGPL-3.0-or-later

import { tggComplement, tggEq, tggReconcilePhysics, tggRule, type PolyglotConfig } from "@modelscript/dsl";

export const mdf4TggRules = [
  tggRule({
    name: "Mdf4ChannelToModelicaSignal",
    sourceLang: "mdf4",
    targetLang: "modelica",
    priority: 10,
    source: ($, v) => $["Mdf4Channel"]?.({ name: v("chName"), unit: v("unitStr") }),
    target: ($, v) =>
      $["ComponentClause"]?.({
        name: v("chName"),
        typeSpecifier: "Modelica.Blocks.Sources.CombiTimeTable",
        unit: v("unitStr"),
      }),
    where: (v) => [
      tggEq(v("chName"), v("chName")),
      tggEq(v("unitStr"), v("unitStr")),
      tggComplement(["dataType", "bitCount", "channelType", "conversion"]),
    ],
  }),
  tggRule({
    name: "Mdf4CanChannelToDbcSignal",
    sourceLang: "mdf4",
    targetLang: "can-dbc",
    priority: 10,
    source: ($, v) => $["Mdf4Channel"]?.({ name: v("chName"), bitCount: v("bits") }),
    target: ($, v) => $["DbcSignal"]?.({ name: v("chName"), bitLength: v("bits") }),
    where: (v) => [
      tggEq(v("chName"), v("chName")),
      tggEq(v("bits"), v("bits")),
      tggReconcilePhysics(v("bits"), v("bits"), { min: 1, max: 64 }),
      tggComplement(["byteOrder", "factor", "offset"]),
    ],
  }),
];

export const mdf4PolyglotConfig: PolyglotConfig = {
  languages: ["modelica", "can-dbc"],
  rules: mdf4TggRules,
};
