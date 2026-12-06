// SPDX-License-Identifier: AGPL-3.0-or-later

import { FunctionSummaryRegistry } from "@modelscript/formal";
import { NumericalInterval } from "@modelscript/runtime";
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { verifyModelicaEquationDomains } from "../src/formal/equation-domain-verifier.js";
import { validateModelicaDaeReachability, validateModelicaEquationDomains } from "../src/lsp-formal-validator.js";

describe("@modelscript/modelica Equation Domain, reinit, Chattering & FFI Verification", () => {
  test("catches equation-level sqrt/log/div-by-zero seeded from min/max attributes", () => {
    const src = `
model BadDomains
  Real x(min = -4.0, max = 4.0);
  Real y;
  Real z;
equation
  y = sqrt(x);
  z = 1.0 / x;
end BadDomains;
`;
    const rep = verifyModelicaEquationDomains(src);
    assert.equal(rep.verified, false);
    assert.ok(rep.diagnostics.some((d) => d.code === "MO_EQ_MATH_DOMAIN" && d.message.includes("sqrt")));
    assert.ok(rep.diagnostics.some((d) => d.code === "MO_EQ_DIV_BY_ZERO"));
  });

  test("catches reinit bound violations and Zeno chattering when guards", () => {
    const src = `
model ChatteringBounce
  Real h(min = 0.0, max = 10.0);
equation
  der(h) = -1.0;
  when h <= 0.0 then
    reinit(h, -1.0);
  end when;
end ChatteringBounce;
`;
    const rep = verifyModelicaEquationDomains(src);
    assert.equal(rep.verified, false);
    assert.ok(rep.diagnostics.some((d) => d.code === "MO_REINIT_BOUND_VIOLATION"));
    assert.ok(rep.diagnostics.some((d) => d.code === "MO_EVENT_CHATTERING"));
  });

  test("catches cross-language external C FFI boundary contract violations", () => {
    const summaries = new FunctionSummaryRegistry();
    summaries.register({
      name: "c_fluid_props",
      language: "c",
      params: [{ name: "T", index: 0, requiredInterval: new NumericalInterval(200, 1000) }],
    });

    const src = `
function fluidProps
  input Real T(min = -50.0, max = 500.0);
  output Real p;
  external "C" p = c_fluid_props(T);
end fluidProps;
`;
    const rep = verifyModelicaEquationDomains(src, { externalSummaries: summaries });
    assert.equal(rep.verified, false);
    assert.ok(rep.diagnostics.some((d) => d.code === "MO_FFI_CONTRACT_VIOLATION"));
  });

  test("surfaces equation-domain, reinit, chattering, and FFI findings via LSP formal validator", async () => {
    const summaries = new FunctionSummaryRegistry();
    summaries.register({
      name: "c_fluid_props",
      language: "c",
      params: [{ name: "T", index: 0, requiredInterval: new NumericalInterval(200, 1000) }],
    });

    const src = `
model CombinedChecks
  Real x(min = -4.0, max = 4.0);
  Real h(min = 0.0, max = 10.0);
  Real y;
  Real z;
equation
  y = sqrt(x);
  z = 1.0 / x;
  der(h) = -1.0;
  when h <= 0.0 then
    reinit(h, -1.0);
  end when;
end CombinedChecks;

function fluidProps
  input Real T(min = -50.0, max = 500.0);
  output Real p;
  external "C" p = c_fluid_props(T);
end fluidProps;
`;

    const directDiags = validateModelicaEquationDomains({ text: src, externalSummaries: summaries });
    const directCodes = new Set(directDiags.map((d) => d.code));
    assert.ok(directCodes.has("MO_EQ_MATH_DOMAIN"));
    assert.ok(directCodes.has("MO_EQ_DIV_BY_ZERO"));
    assert.ok(directCodes.has("MO_REINIT_BOUND_VIOLATION"));
    assert.ok(directCodes.has("MO_EVENT_CHATTERING"));
    assert.ok(directCodes.has("MO_FFI_CONTRACT_VIOLATION"));

    const res = await validateModelicaDaeReachability({
      effectiveUri: "file:///test/CombinedChecks.mo",
      text: src,
      positionAt: () => ({ line: 0, character: 0 }),
      classes: [],
      flattenClass: () => null,
      extractArenaStringParams: () => new Map(),
      sysmlReqs: [],
      reqFingerprint: "none",
      threadMap: new Map(),
      daeVerificationCache: new Map(),
      budgetMs: 1000,
      formalVerificationOnSave: true,
      externalSummaries: summaries,
    });
    const daeCodes = new Set(res.diagnostics.map((d) => d.code));
    assert.ok(daeCodes.has("MO_EQ_MATH_DOMAIN"));
    assert.ok(daeCodes.has("MO_EQ_DIV_BY_ZERO"));
    assert.ok(daeCodes.has("MO_REINIT_BOUND_VIOLATION"));
    assert.ok(daeCodes.has("MO_EVENT_CHATTERING"));
    assert.ok(daeCodes.has("MO_FFI_CONTRACT_VIOLATION"));
  });
});
