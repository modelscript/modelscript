// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { verifySysmlStateMachineGuards } from "../src/state-machine-guard-verifier.js";

describe("@modelscript/sysml2 — SMT State-Machine Guard Verifier (DpllTSolver)", () => {
  it("verifies deterministic mutually exclusive guards with zero diagnostics", () => {
    const src = `
state def ThermalController {
  state Idle;
  state Cooling;
  state Heating;

  transition coolOn first Idle if temp > 25 then Cooling;
  transition heatOn first Idle if temp <= 25 then Heating;
}
`;
    const res = verifySysmlStateMachineGuards(src);
    assert.equal(res.verified, true, `Expected verified=true, got: ${JSON.stringify(res.diagnostics)}`);
    assert.deepEqual(res.states, ["ThermalController", "Idle", "Cooling", "Heating"]);
    assert.equal(res.transitions.length, 2);
    assert.equal(res.diagnostics.length, 0);
  });

  it("flags unsatisfiable dead transition guards as SYSML_UNREACHABLE_TRANSITION", () => {
    const src = `
state def SafetyMonitor {
  state Normal;
  state Fault;

  transition impossible first Normal if x < 0 and x > 5 then Fault;
  transition alsoDead first Normal if pressure >= 100 && pressure < 50 then Fault;
}
`;
    const res = verifySysmlStateMachineGuards(src);
    assert.equal(res.verified, false);
    const dead = res.diagnostics.filter((d) => d.code === "SYSML_UNREACHABLE_TRANSITION");
    assert.equal(dead.length, 2, `Expected 2 unreachable diagnostics, got: ${JSON.stringify(res.diagnostics)}`);
    assert.equal(dead[0]!.transitionName, "impossible");
    assert.equal(dead[1]!.transitionName, "alsoDead");
    assert.deepEqual(dead[0]!.tags, ["unnecessary"]);
    assert.equal(dead[0]!.rule, "unreachable-transition");
    assert.ok(dead[0]!.endOffset > dead[0]!.startOffset);
    assert.ok(dead[0]!.endCol > dead[0]!.column || dead[0]!.endLine > dead[0]!.line);
  });

  it("flags nondeterministic overlapping guards with concrete witness values", () => {
    const src = `
state def SpeedController {
  state Cruise;
  state Eco;
  state Sport;

  transition toSport first Cruise if x > 5 then Sport;
  transition toEco   first Cruise if x <= 10 then Eco;
}
`;
    const res = verifySysmlStateMachineGuards(src);
    assert.equal(res.verified, false);
    const overlaps = res.diagnostics.filter((d) => d.code === "SYSML_OVERLAPPING_GUARDS");
    assert.equal(overlaps.length, 1, `Expected 1 overlap diagnostic, got: ${JSON.stringify(res.diagnostics)}`);

    const diag = overlaps[0]!;
    assert.equal(diag.sourceState, "Cruise");
    assert.equal(diag.transitionName, "toSport");
    assert.equal(diag.otherTransitionName, "toEco");
    assert.equal(diag.rule, "overlapping-guards");
    assert.ok(diag.endOffset > diag.startOffset);
    assert.ok(Array.isArray(diag.relatedInformation) && diag.relatedInformation.length === 1);
    assert.ok(diag.relatedInformation[0]!.message.includes("toEco"));
    assert.ok(diag.witness !== undefined, "Expected concrete witness object");
    assert.ok(typeof diag.witness!.x === "number", `Expected numeric witness.x, got: ${JSON.stringify(diag.witness)}`);
    assert.ok(
      diag.witness!.x > 5 && diag.witness!.x <= 10,
      `Expected witness x in (5, 10], got x = ${diag.witness!.x}`,
    );
  });

  it("handles multi-variable linear/nonlinear overlapping guards with concrete witness", () => {
    const src = `
state def FlightEnvelope {
  state Nominal;
  state WarnA;
  state WarnB;

  transition t1 first Nominal if x + y >= 10 then WarnA;
  transition t2 first Nominal if x <= 6 and y <= 6 then WarnB;
}
`;
    const res = verifySysmlStateMachineGuards(src);
    assert.equal(res.verified, false);
    const overlaps = res.diagnostics.filter((d) => d.code === "SYSML_OVERLAPPING_GUARDS");
    assert.equal(overlaps.length, 1);
    const w = overlaps[0]!.witness!;
    assert.ok(typeof w.x === "number" && typeof w.y === "number");
    assert.ok(w.x + w.y >= 10 - 1e-2, `Expected x + y >= 10, got ${w.x} + ${w.y}`);
    assert.ok(w.x <= 6 + 1e-2 && w.y <= 6 + 1e-2, `Expected x <= 6 and y <= 6, got (${w.x}, ${w.y})`);
  });

  it("does NOT flag transitions with different source states or distinct triggers as overlapping", () => {
    const src = `
state def DoorFSM {
  state Closed;
  state Open;
  state Locked;

  transition openIt first Closed accept openCmd if x > 0 then Open;
  transition lockIt first Closed accept lockCmd if x <= 10 then Locked;
  transition closeIt first Open if x <= 10 then Closed;
}
`;
    const res = verifySysmlStateMachineGuards(src);
    assert.equal(res.verified, true, `Expected verified=true, got: ${JSON.stringify(res.diagnostics)}`);
    assert.equal(res.diagnostics.length, 0);
  });

  it("supports boolean disjunction (or), negation (not), and anonymous transitions", () => {
    const src = `
state def ModeSwitch {
  state S1;
  state S2;
  state S3;

  first S1 if (x < 0 or x > 10) then S2;
  first S1 if not (x < 0) and x <= 10 then S3;
}
`;
    const res = verifySysmlStateMachineGuards(src);
    assert.equal(res.verified, true, `Expected mutually exclusive partition, got: ${JSON.stringify(res.diagnostics)}`);
    assert.equal(res.transitions.length, 2);
  });
});
