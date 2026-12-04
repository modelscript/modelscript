// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  getAvailableInspectorSubtabs,
  normalizeInspectorDialect,
} from "../src/workbench/panels/inspector-capabilities.js";

describe("Inspector Dialect Normalization & Capability Gating", () => {
  it("normalizes common file-extension dialect aliases to canonical language IDs", () => {
    assert.equal(normalizeInspectorDialect("mo"), "modelica");
    assert.equal(normalizeInspectorDialect("msx"), "modelica");
    assert.equal(normalizeInspectorDialect("modelscript"), "modelica");
    assert.equal(normalizeInspectorDialect("raw"), "psse");
    assert.equal(normalizeInspectorDialect("dyr"), "psse");
    assert.equal(normalizeInspectorDialect("reqifz"), "reqif");
    assert.equal(normalizeInspectorDialect("aml"), "automationml");
    assert.equal(normalizeInspectorDialect("sysml"), "sysml2");
  });

  it("exposes Domain Inspector and Parity & B2B for single-file PSS/E (eliminating unrelated tabs)", () => {
    const tabs = getAvailableInspectorSubtabs("psse", { "ieee14.raw": "..." });
    assert.deepEqual(
      tabs.map((t) => t.id),
      ["domain", "parity"],
    );
  });

  it("exposes Domain Inspector, Digital Thread, and Parity & B2B for multi-file PSS/E (.raw + .dyr)", () => {
    const tabs = getAvailableInspectorSubtabs("psse", { "case.raw": "...", "case.dyr": "..." });
    assert.deepEqual(
      tabs.map((t) => t.id),
      ["domain", "thread", "parity"],
    );
  });

  it("exposes Modelica capabilities (Parity & B2B, Calibration, RTM, Opt/UQ, REPL) for Modelica models", () => {
    const tabs = getAvailableInspectorSubtabs("mo", { "pendulum.mo": "model Pendulum end Pendulum;" });
    assert.deepEqual(
      tabs.map((t) => t.id),
      ["domain", "parity", "calibrate", "rtm", "uq", "repl"],
    );
  });

  it("exposes RTM & Contracts for SysML2 without Modelica-only Calibration/Opt-UQ/REPL", () => {
    const tabs = getAvailableInspectorSubtabs("sysml2", { "reqs.sysml": "requirement R1;" });
    assert.deepEqual(
      tabs.map((t) => t.id),
      ["domain", "rtm"],
    );
  });

  it("omits heavy workbench-only tabs (calibrate, uq, repl) in embedded mode", () => {
    const tabs = getAvailableInspectorSubtabs(
      "mo",
      { "pendulum.mo": "model Pendulum end Pendulum;" },
      { embed: true, code: "model Pendulum Real x; equation der(x) = -x; end Pendulum;" },
    );
    assert.deepEqual(
      tabs.map((t) => t.id),
      ["domain"],
    );

    const multiFileTabs = getAvailableInspectorSubtabs(
      "mo",
      { "pendulum.mo": "...", "reqs.sysml": "requirement R1;" },
      { embed: true, code: "model Pendulum end Pendulum;" },
    );
    assert.deepEqual(
      multiFileTabs.map((t) => t.id),
      ["domain", "thread", "rtm"],
    );
  });

  it("gates RTM & Contracts on Modelica models to code with requirement/contract keywords or companion requirement files", () => {
    const plainModelica = getAvailableInspectorSubtabs(
      "modelica",
      { "rc.mo": "model RC Real v; equation der(v) = -v; end RC;" },
      { code: "model RC Real v; equation der(v) = -v; end RC;" },
    );
    assert.deepEqual(
      plainModelica.map((t) => t.id),
      ["domain", "parity", "calibrate", "uq", "repl"],
    );

    const contractModelica = getAvailableInspectorSubtabs(
      "modelica",
      { "rc.mo": "..." },
      { code: "model RC // contract guarantee: v >= 0\n Real v; end RC;" },
    );
    assert.deepEqual(
      contractModelica.map((t) => t.id),
      ["domain", "parity", "calibrate", "rtm", "uq", "repl"],
    );
  });
});
