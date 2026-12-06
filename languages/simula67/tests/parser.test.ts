// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseSimula67 } from "../src/parser/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/simula67 — Parser", () => {
  it("parses 01-single-server-queue/queue.sim67 with PROCESS CLASS, ACTIVATE, HOLD, and COMMENT", () => {
    const queuePath = path.join(EXAMPLES_DIR, "01-single-server-queue", "queue.sim67");
    const src = fs.readFileSync(queuePath, "utf8");
    const prog = parseSimula67(src, "queue.sim67");

    assert.equal(prog.parseDiagnostics.length, 0);
    assert.equal(prog.isSimulationBlock, true);
    assert.equal(prog.comments.length, 1);
    assert.equal(prog.declarations.length, 4);
    assert.equal(prog.classes.length, 1);

    const customer = prog.classes[0]!;
    assert.equal(customer.name, "Customer");
    assert.equal(customer.isProcess, true);
    assert.equal(customer.superClass, "PROCESS");
    assert.equal(customer.statements.length, 1);
    assert.equal(customer.statements[0]!.kind, "hold");

    assert.equal(prog.holdStatements.length, 2);
    assert.ok(prog.statements.some((s) => s.kind === "activate" && s.isNew && s.target === "Customer"));
  });

  it("parses 02-predator-prey-process/process.sim67 with CLASS, REF, :-, and INSPECT DO", () => {
    const procPath = path.join(EXAMPLES_DIR, "02-predator-prey-process", "process.sim67");
    const src = fs.readFileSync(procPath, "utf8");
    const prog = parseSimula67(src, "process.sim67");

    assert.equal(prog.parseDiagnostics.length, 0);
    assert.equal(prog.isSimulationBlock, true);
    assert.equal(prog.classes.length, 1);

    const reactor = prog.classes[0]!;
    assert.equal(reactor.name, "Reactor");
    assert.equal(reactor.declarations.length, 3);
    assert.equal(reactor.statements.length, 4);

    const r1Decl = prog.declarations.find((d) => d.name === "r1");
    assert.ok(r1Decl);
    assert.equal(r1Decl.varType, "REF");
    assert.equal(r1Decl.refTarget, "Reactor");

    assert.ok(prog.statements.some((s) => s.kind === "assign" && s.isRefAssign && s.target === "r1"));
    assert.ok(prog.statements.some((s) => s.kind === "inspect" && s.target === "r1" && s.body.length === 1));
  });

  it("supports short ! and !- comments and reports unbalanced BEGIN/END blocks", () => {
    const prog = parseSimula67(
      `SIMULATION BEGIN
        !- line comment
        ! semicolon comment;
        REAL x;
        x := 1.5;
      `,
      "unclosed.sim67",
    );

    assert.equal(prog.comments.length, 2);
    assert.ok(prog.parseDiagnostics.some((d) => d.code === "SIM671002"));
  });
});
