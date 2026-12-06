// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ontology — ASTM E3012 Unit Manufacturing Process SHACL Shapes.
 */

import { IOF_MFG, MFG_RELATIONS } from "./bfo_vocabulary.js";
import type { SHACLNodeShape } from "./owl2-types.js";

/**
 * Returns closed-world SHACL shapes validating Unit Manufacturing Processes,
 * capability envelopes, and process plans.
 */
export function buildManufacturingShaclShapes(): readonly SHACLNodeShape[] {
  return [
    {
      targetClass: IOF_MFG.UnitManufacturingProcess,
      propertyShapes: [
        { path: MFG_RELATIONS.transforms_input, minCount: 1 },
        { path: MFG_RELATIONS.produces_output, minCount: 1 },
      ],
    },
    {
      targetClass: IOF_MFG.CapabilityEnvelope,
      propertyShapes: [
        { path: MFG_RELATIONS.tolerance_min_mm, minExclusive: 0 },
        { path: MFG_RELATIONS.roughness_min_um, minExclusive: 0 },
        { path: MFG_RELATIONS.max_power_kw, minExclusive: 0 },
        { path: MFG_RELATIONS.max_temp_k, minExclusive: 0 },
        { path: MFG_RELATIONS.max_spindle_rpm, minExclusive: 0 },
      ],
    },
    {
      targetClass: IOF_MFG.ProcessPlan,
      propertyShapes: [{ path: MFG_RELATIONS.has_step, minCount: 1 }],
    },
  ];
}
