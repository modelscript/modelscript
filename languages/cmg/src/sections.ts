// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cmg — Declarative Section Schemas (`defineSections`) for CMG Decks.
 */

import { defineSections, keywordRow, positionalRow, sectionField, variadicRow } from "@modelscript/dsl";

export const CMG_SECTIONS = defineSections({
  "*WELL": positionalRow(
    [sectionField("name", "string", { affectsTopology: true }), sectionField("index", "i32", { optional: true })],
    { affectsTopology: true, description: "CMG well declaration" },
  ),
  "*PRODUCER": positionalRow([sectionField("name", "identifier", { affectsTopology: true, refSections: ["*WELL"] })], {
    affectsTopology: true,
    description: "CMG producer well designation",
  }),
  "*INJECTOR": positionalRow(
    [
      sectionField("name", "identifier", { affectsTopology: true, refSections: ["*WELL"] }),
      sectionField("weightMode", "enum", {
        optional: true,
        enumValues: ["UNWEIGHT", "MOBWEIGHT"],
      }),
    ],
    { affectsTopology: true, description: "CMG injector well designation" },
  ),
  "*PERF": keywordRow(
    [
      sectionField("wellName", "identifier", {
        affectsTopology: true,
        refSections: ["*WELL", "*PRODUCER", "*INJECTOR"],
      }),
      sectionField("i", "i32", { affectsTopology: true }),
      sectionField("j", "i32", { affectsTopology: true }),
      sectionField("k1", "i32", { affectsTopology: true }),
      sectionField("k2", "i32", { optional: true, affectsTopology: true }),
    ],
    {
      "*GEO": sectionField("geo", "string"),
      "*TUBE-END": sectionField("tubeEnd", "string"),
      "*WI": sectionField("wellIndex", "f64"),
    },
    { affectsTopology: true, description: "CMG well perforation grid block indices" },
  ),
  "*COMPNAME": variadicRow([], sectionField("component", "string", { affectsTopology: false }), {
    affectsTopology: false,
    description: "GEM / STARS fluid component names",
  }),
  "*REACTION": keywordRow(
    [sectionField("name", "string", { affectsTopology: false })],
    {
      "*REACTANTS": sectionField("reactants", "string"),
      "*PRODUCTS": sectionField("products", "string"),
      "*FREQFAC": sectionField("frequencyFactor", "f64"),
      "*EACT": sectionField("activationEnergy", "f64"),
      "*HREACT": sectionField("enthalpy", "f64"),
    },
    { affectsTopology: false, description: "STARS thermal/chemical reaction kinetics" },
  ),
});
