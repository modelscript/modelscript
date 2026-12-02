// SPDX-License-Identifier: AGPL-3.0-or-later

import { tggComplement, tggEq, tggReconcilePhysics, tggRule, type PolyglotConfig } from "@modelscript/dsl";

export const mcapTggRules = [
  tggRule({
    name: "McapChannelToModelicaSignal",
    sourceLang: "mcap",
    targetLang: "modelica",
    priority: 10,
    source: ($, v) => $["McapChannel"]?.({ topic: v("topicName"), schemaName: v("schemaType") }),
    target: ($, v) =>
      $["ComponentClause"]?.({
        name: v("topicName"),
        typeSpecifier: "Modelica.Blocks.Sources.CombiTimeTable",
        comment: v("schemaType"),
      }),
    where: (v) => [
      tggEq(v("topicName"), v("topicName")),
      tggEq(v("schemaType"), v("schemaType")),
      tggComplement(["channelId", "schemaId", "messageEncoding"]),
    ],
  }),
  tggRule({
    name: "McapOdometryToOpenScenarioEntity",
    sourceLang: "mcap",
    targetLang: "openscenario",
    priority: 10,
    source: ($, v) => $["McapChannel"]?.({ topic: v("actorTopic"), schemaName: "nav_msgs/msg/Odometry" }),
    target: ($, v) => $["ScenarioObject"]?.({ name: v("actorTopic"), objectType: "vehicle" }),
    where: (v) => [
      tggEq(v("actorTopic"), v("actorTopic")),
      tggReconcilePhysics(v("actorTopic"), v("actorTopic"), { min: 0, max: 120 }),
      tggComplement(["channelId", "schemaId", "messageEncoding"]),
    ],
  }),
];

export const mcapPolyglotConfig: PolyglotConfig = {
  languages: ["modelica", "openscenario"],
  rules: mcapTggRules,
};
