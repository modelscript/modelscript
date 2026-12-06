// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CIVIL_ONT,
  getCivilInfrastructurePack,
  getIndustrialOtPack,
  getLowPowerIcPack,
  IC_ONT,
  OT_ONT,
} from "../src/index.js";

describe("Engineering Domain Ontology Packs", () => {
  it("provides BFO/IOF-aligned OWL2 axioms and SHACL shapes for Civil, IC, and OT domains", () => {
    const civil = getCivilInfrastructurePack();
    assert.ok(civil.axioms.some((a) => a.type === "ClassDeclaration" && a.iri === CIVIL_ONT.StructuralElement));
    assert.ok(civil.shaclShapes.some((s) => s.targetClass === CIVIL_ONT.BuildingEnvelopeSurface));

    const ic = getLowPowerIcPack();
    assert.ok(ic.axioms.some((a) => a.type === "ClassDeclaration" && a.iri === IC_ONT.PowerDomain));
    assert.ok(ic.shaclShapes.some((s) => s.targetClass === IC_ONT.RegisterField));

    const ot = getIndustrialOtPack();
    assert.ok(ot.axioms.some((a) => a.type === "EquivalentClasses" && a.classIris.includes(OT_ONT.UnsTag)));
    assert.ok(ot.shaclShapes.some((s) => s.targetClass === OT_ONT.ModbusRegister));
  });
});
