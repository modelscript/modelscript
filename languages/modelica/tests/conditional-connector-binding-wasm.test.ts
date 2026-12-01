// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/modelica/parser";
import { ArenaDAEPrinter, EqKind } from "@modelscript/runtime";
import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Context } from "../src/context.js";
import { NodeFileSystem } from "./node-filesystem.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const modelicaWasm = path.resolve(__dirname, "../dist/parser.wasm");

describe("WASM flattener conditional connector binding equations", () => {
  it("emits conditional Support connector binding equations in backend=wasm matching backend=ts", async () => {
    const { parser } = await createWasmParser(modelicaWasm);
    Context.registerParser(".mo", parser as any);
    const ctx = new Context(new NodeFileSystem());

    const code = `
      connector Flange
        Real phi;
        flow Real tau;
      end Flange;

      connector Support
        Real phi;
        flow Real tau;
      end Support;

      partial model PartialGear
        parameter Boolean useSupport = false;
        Flange flange_a;
        Flange flange_b;
        Support support(phi = phi_support, tau = -flange_a.tau - flange_b.tau) if useSupport;
      protected
        Real phi_support;
      equation
        if not useSupport then
          phi_support = 0.0;
        end if;
      end PartialGear;

      model GearWithSupport
        extends PartialGear(useSupport = true);
        parameter Real ratio = 10.0;
        Real phi_a;
        Real phi_b;
      equation
        phi_a = flange_a.phi - phi_support;
        phi_b = flange_b.phi - phi_support;
        phi_a = ratio * phi_b;
        0.0 = ratio * flange_a.tau + flange_b.tau;
      end GearWithSupport;

      model Fixed
        Flange flange;
      equation
        flange.phi = 0.0;
      end Fixed;

      model System
        GearWithSupport gear(useSupport = true);
        Fixed fixed;
        Fixed drive;
      equation
        connect(drive.flange, gear.flange_a);
        connect(gear.support, fixed.flange);
      end System;
    `;

    ctx.load(code, "file:///test/ConditionalSupport.mo");

    const arenaWasm = ctx.flattenArena("System", undefined, undefined, { backend: "wasm" });
    const arenaTs = ctx.flattenArena("System", undefined, undefined, { backend: "ts" });
    assert.ok(arenaWasm, "WASM arena should not be null");
    assert.ok(arenaTs, "TS arena should not be null");

    const activeSimpleEqs = (arena: typeof arenaWasm) => {
      const p = new ArenaDAEPrinter({ write() {}, writeln() {} } as any, arena!);
      const out: string[] = [];
      for (let i = 0; i < arena!.eqCount; i++) {
        if (!arena!.isEqRemoved(i) && arena!.getEqKind(i) === EqKind.Simple) {
          out.push(`${p.printExprToString(arena!.getEqLhs(i))} = ${p.printExprToString(arena!.getEqRhs(i))}`);
        }
      }
      return out;
    };

    assert.equal(arenaWasm.varCount, arenaTs.varCount);
    const wasmSimple = activeSimpleEqs(arenaWasm);
    const tsSimple = activeSimpleEqs(arenaTs);
    assert.equal(wasmSimple.length, tsSimple.length, `WASM:\n${wasmSimple.join("\n")}\nTS:\n${tsSimple.join("\n")}`);
    assert.equal(arenaWasm.diagnostics.length, 0, JSON.stringify(arenaWasm.diagnostics));

    const printer = new ArenaDAEPrinter({ write() {}, writeln() {} } as any, arenaWasm);
    const eqStrings: string[] = [];
    for (let i = 0; i < arenaWasm.eqCount; i++) {
      if (arenaWasm.getEqKind(i) === EqKind.Simple) {
        eqStrings.push(
          `${printer.printExprToString(arenaWasm.getEqLhs(i))} = ${printer.printExprToString(arenaWasm.getEqRhs(i))}`,
        );
      }
    }
    assert.ok(
      eqStrings.some((s) => s === "gear.support.phi = gear.phi_support"),
      `Missing gear.support.phi binding equation in WASM output: ${eqStrings.join("; ")}`,
    );
    assert.ok(
      eqStrings.some(
        (s) =>
          s.startsWith("gear.support.tau = ") && s.includes("gear.flange_a.tau") && s.includes("gear.flange_b.tau"),
      ),
      `Missing gear.support.tau binding equation in WASM output: ${eqStrings.join("; ")}`,
    );

    const arenaOmc = ctx.flattenArena("System", undefined, undefined, { backend: "wasm", omcCompatibility: true });
    assert.ok(arenaOmc);
    assert.equal(activeSimpleEqs(arenaOmc).length, wasmSimple.length - 2);
  });
});
