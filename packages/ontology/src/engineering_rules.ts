// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ontology — Built-in Engineering SHACL Shapes & Cross-Domain SWRL Rules.
 *
 * Pairs OWL 2 Open-World contradiction detection with Closed-World SHACL completeness
 * validation and SWRL cross-domain fact propagation (e.g., physical port domain typing
 * across connections and safety-critical hierarchy inheritance).
 */

import { IOF, PHYSICAL_DOMAINS, RELATIONS } from "./bfo_vocabulary.js";
import type { OWL2SwrlRule, SHACLNodeShape } from "./owl2-types.js";

export type EngineeringShaclProfile = "advisory" | "strict";

/**
 * Returns built-in SHACL NodeShapes for closed-world engineering completeness checks.
 * - `"advisory"` checks requirement traceability (`iof:satisfies`) without failing missing units/parts.
 * - `"strict"` additionally requires `qudt:unit` on `iof:Port`s and `ro:has_part` on `iof:EngineeredSystem`s.
 */
export function getDefaultEngineeringShaclShapes(profile: EngineeringShaclProfile = "advisory"): SHACLNodeShape[] {
  const shapes: SHACLNodeShape[] = [
    {
      targetClass: IOF.RequirementSpecification,
      propertyShapes: [
        {
          path: RELATIONS.satisfies,
          or: [
            { path: RELATIONS.satisfies, minCount: 1 },
            { path: RELATIONS.prescribed_by, minCount: 1 },
          ],
        },
      ],
    },
  ];

  if (profile === "strict") {
    shapes.push(
      {
        targetClass: IOF.Port,
        propertyShapes: [
          {
            path: RELATIONS.has_unit,
            minCount: 1,
          },
        ],
      },
      {
        targetClass: IOF.EngineeredSystem,
        propertyShapes: [
          {
            path: RELATIONS.has_part,
            minCount: 1,
          },
        ],
      },
    );
  }

  return shapes;
}

/**
 * Returns DL-safe SWRL rules for cross-domain inference:
 * 1. Propagates physical port domain classes across symmetric `iof:connected_to` links so
 *    mismatched connections (e.g. `ElectricalPort` connected to `HydraulicPort`) trigger formal
 *    OWL 2 disjointness contradictions during classification.
 * 2. Propagates safety-critical status from `iof:SafetyCriticalSystem` to constituent parts.
 */
export function getDefaultEngineeringSwrlRules(): OWL2SwrlRule[] {
  const portDomains = Object.values(PHYSICAL_DOMAINS);
  const rules: OWL2SwrlRule[] = [];

  for (const domainClass of portDomains) {
    const shortName = domainClass.split(":")[1] ?? domainClass;
    rules.push({
      type: "SwrlRule",
      ruleIri: `iof:Propagate${shortName}AcrossConnection`,
      sourceLang: "iof",
      body: [
        { type: "ClassAtom", classIri: domainClass, argument: "?p1" },
        {
          type: "IndividualPropertyAtom",
          propertyIri: RELATIONS.connected_to,
          argument1: "?p1",
          argument2: "?p2",
        },
      ],
      head: [{ type: "ClassAtom", classIri: domainClass, argument: "?p2" }],
    });
  }

  rules.push({
    type: "SwrlRule",
    ruleIri: "iof:PropagateSafetyCriticalToParts",
    sourceLang: "iof",
    body: [
      { type: "ClassAtom", classIri: "iof:SafetyCriticalSystem", argument: "?sys" },
      { type: "IndividualPropertyAtom", propertyIri: RELATIONS.has_part, argument1: "?sys", argument2: "?comp" },
    ],
    head: [{ type: "ClassAtom", classIri: "iof:SafetyCriticalComponent", argument: "?comp" }],
  });

  return rules;
}
