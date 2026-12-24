// SPDX-License-Identifier: AGPL-3.0-or-later
// Verifies:
//   1. `let` SI unit inference without explicit type annotations on locals.
//   2. Acausal connector flow vs potential inference directly from SI units (`connectAddUnitPortVar`).
import {
  CONNECTOR_ROLE_FLOW,
  CONNECTOR_ROLE_POTENTIAL,
  DAE_KIND_DYNAMIC,
  connectAddUnitPortVar,
  connectEmitEquations,
  connectGraphNew,
  connectNewPort,
  connectPorts,
  daeAddStateVar,
  daeInferUnitRole,
  daeNew,
} from "@modelscript/std/dae";

function travel(v: f64<m/s>, t: f64<s>): f64<m> {
  return v * t;
}

export function test_unit_inferred_connectors(): i32 {
  // 1. Inferred SI units on `let` without annotations
  let v = 5.0 m / 1.0 s;
  let t = 3.0 s;
  let d = travel(v, t);
  if (d != 15.0 m) return 1;

  // 2. Unit-inferred connector roles across electrical, mechanical, thermal, hydraulic domains
  if (daeInferUnitRole("V") != CONNECTOR_ROLE_POTENTIAL) return 2;
  if (daeInferUnitRole("A") != CONNECTOR_ROLE_FLOW) return 3;
  if (daeInferUnitRole("K") != CONNECTOR_ROLE_POTENTIAL) return 4;
  if (daeInferUnitRole("W") != CONNECTOR_ROLE_FLOW) return 5;
  if (daeInferUnitRole("Pa") != CONNECTOR_ROLE_POTENTIAL) return 6;
  if (daeInferUnitRole("kg/s") != CONNECTOR_ROLE_FLOW) return 7;
  if (daeInferUnitRole("m") != CONNECTOR_ROLE_POTENTIAL) return 8;
  if (daeInferUnitRole("N") != CONNECTOR_ROLE_FLOW) return 9;

  // 3. Connect two electrical pins using only SI units (no manual DAE_VFLAG_FLOW)
  let m = daeNew("UnitCircuit", DAE_KIND_DYNAMIC);
  let v1 = daeAddStateVar(m, "v1", 0.0);
  let i1 = daeAddStateVar(m, "i1", 0.0);
  let v2 = daeAddStateVar(m, "v2", 0.0);
  let i2 = daeAddStateVar(m, "i2", 0.0);

  let g = connectGraphNew(m);
  let p1 = connectNewPort(g);
  let p2 = connectNewPort(g);
  if (connectAddUnitPortVar(g, p1, 0, v1, "V") != CONNECTOR_ROLE_POTENTIAL) return 10;
  if (connectAddUnitPortVar(g, p1, 1, i1, "A") != CONNECTOR_ROLE_FLOW) return 11;
  if (connectAddUnitPortVar(g, p2, 0, v2, "V") != CONNECTOR_ROLE_POTENTIAL) return 12;
  if (connectAddUnitPortVar(g, p2, 1, i2, "A") != CONNECTOR_ROLE_FLOW) return 13;
  connectPorts(g, p1, p2);

  let emitted = connectEmitEquations(g);
  // Expect 1 potential equality (v1 = v2) + 1 KCL conservation (i1 + i2 = 0) = 2 equations
  if (emitted != 2) return 14;
  if (g.flowCount != 2) return 15;
  return 0;
}
