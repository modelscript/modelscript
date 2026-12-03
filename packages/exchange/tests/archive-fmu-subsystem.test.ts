// SPDX-License-Identifier: AGPL-3.0-or-later

import { BinOp, Causality, createZipArchive, DAEBuilder, EqKind, Variability, VarType } from "@modelscript/runtime";
import assert from "node:assert/strict";
import {
  buildFmuArchive,
  createArchiveFmuSubsystem,
  createArchiveFmuSubsystemSync,
  detectFmuArchiveBackend,
} from "../src/fmu/index.js";

/**
 * Hand-assembled minimal valid WASM module exporting:
 *   - wasm_init()
 *   - wasm_set_var(vr: i32, val: f64)
 *   - wasm_get_var(vr: i32) -> f64
 *   - wasm_do_step(t: f64, dt: f64)
 *
 * Implements y (vr=1) = gain (vr=2) * u (vr=0) + 0.5 * t
 */
function buildMinimalFmuWasm(): Uint8Array {
  // Valid WASM binary with memory(1), global $u(f64), $y(f64), $k(f64)
  // Instead of hand-encoding globals/funcs, build cleanly with WebAssembly.Module check.
  // Sections:
  // Type(1):
  //   0: () -> ()
  //   1: (i32, f64) -> ()
  //   2: (i32) -> (f64)
  //   3: (f64, f64) -> ()
  // Function(3): [0, 1, 2, 3]
  // Memory(5): 1 page (min=1, max=1)
  // Export(7): memory, wasm_init(0), wasm_set_var(1), wasm_get_var(2), wasm_do_step(3)
  // Code(10):
  //   func 0 (wasm_init): nop
  //   func 1 (wasm_set_var(vr, val)): mem[vr * 8] = val (f64.store)
  //   func 2 (wasm_get_var(vr)): return mem[vr * 8] (f64.load)
  //   func 3 (wasm_do_step(t, dt)): mem[8] = mem[16] * mem[0] + (t + dt)
  const encStr = (s: string) => [s.length, ...Array.from(new TextEncoder().encode(s))];
  const bytes: number[] = [
    0x00,
    0x61,
    0x73,
    0x6d, // magic
    0x01,
    0x00,
    0x00,
    0x00, // version
  ];

  const addSection = (id: number, payload: number[]) => {
    bytes.push(id);
    let n = payload.length;
    do {
      let b = n & 0x7f;
      n >>>= 7;
      if (n !== 0) b |= 0x80;
      bytes.push(b);
    } while (n !== 0);
    bytes.push(...payload);
  };

  // Type section
  addSection(1, [
    4,
    0x60,
    0,
    0, // 0: () -> ()
    0x60,
    2,
    0x7f,
    0x7c,
    0, // 1: (i32, f64) -> ()
    0x60,
    1,
    0x7f,
    1,
    0x7c, // 2: (i32) -> (f64)
    0x60,
    2,
    0x7c,
    0x7c,
    0, // 3: (f64, f64) -> ()
  ]);

  // Function section
  addSection(3, [4, 0, 1, 2, 3]);

  // Memory section (1 memory, min=1)
  addSection(5, [1, 0x00, 1]);

  // Export section
  addSection(7, [
    5,
    ...encStr("memory"),
    0x02,
    0,
    ...encStr("wasm_init"),
    0x00,
    0,
    ...encStr("wasm_set_var"),
    0x00,
    1,
    ...encStr("wasm_get_var"),
    0x00,
    2,
    ...encStr("wasm_do_step"),
    0x00,
    3,
  ]);

  // Code section
  const func0 = [0, 0x0b]; // end
  const func1 = [
    0,
    0x20,
    0, // local.get 0 (vr)
    0x41,
    8, // i32.const 8
    0x6c, // i32.mul
    0x20,
    1, // local.get 1 (val)
    0x39,
    0x03,
    0x00, // f64.store align=8 offset=0
    0x0b,
  ];
  const func2 = [
    0,
    0x20,
    0, // local.get 0 (vr)
    0x41,
    8, // i32.const 8
    0x6c, // i32.mul
    0x2b,
    0x03,
    0x00, // f64.load align=8 offset=0
    0x0b,
  ];
  const func3 = [
    0,
    0x41,
    8, // addr for vr=1 (byte 8)
    // mem[16] * mem[0] + (t + dt)
    0x41,
    16,
    0x2b,
    0x03,
    0x00, // f64.load(16) -> k
    0x41,
    0,
    0x2b,
    0x03,
    0x00, // f64.load(0) -> u
    0xa2, // f64.mul
    0x20,
    0,
    0x20,
    1,
    0xa0, // t + dt
    0xa0, // f64.add
    0x39,
    0x03,
    0x00, // f64.store at byte 8
    0x0b,
  ];

  const wrapBody = (b: number[]) => [b.length, ...b];
  addSection(10, [4, ...wrapBody(func0), ...wrapBody(func1), ...wrapBody(func2), ...wrapBody(func3)]);

  return new Uint8Array(bytes);
}

const SAMPLE_MODEL_DESCRIPTION = `<?xml version="1.0" encoding="UTF-8"?>
<fmiModelDescription fmiVersion="2.0" modelName="GainAdder" guid="{11111111-2222-3333-4444-555555555555}">
  <CoSimulation modelIdentifier="GainAdder" canHandleVariableCommunicationStepSize="true"/>
  <ModelVariables>
    <ScalarVariable name="u" valueReference="0" causality="input" variability="continuous"><Real start="0.0"/></ScalarVariable>
    <ScalarVariable name="y" valueReference="1" causality="output" variability="continuous"><Real/></ScalarVariable>
    <ScalarVariable name="k" valueReference="2" causality="parameter" variability="fixed"><Real start="2.0"/></ScalarVariable>
  </ModelVariables>
  <ModelStructure>
    <Outputs><Unknown index="2"/></Outputs>
  </ModelStructure>
</fmiModelDescription>`;

async function runTests() {
  console.log("=== Testing Universal FMU Archive Subsystem ===");

  // 1. Priority: WASM preferred over JS and native binaries
  {
    const wasmBytes = buildMinimalFmuWasm();
    const zipBytes = createZipArchive({
      "modelDescription.xml": SAMPLE_MODEL_DESCRIPTION,
      "binaries/wasm32/GainAdder.wasm": wasmBytes,
      "resources/model.js": "class FmuModel { doStep() {} }",
      "binaries/x86_64-windows/GainAdder.dll": new Uint8Array([0x4d, 0x5a, 0x00, 0x00]),
    });

    const detected = detectFmuArchiveBackend(zipBytes);
    assert.equal(detected.backend, "wasm");
    assert.equal(detected.entryPath, "binaries/wasm32/GainAdder.wasm");

    const sub = await createArchiveFmuSubsystem(zipBytes);
    assert.equal(sub.backend, "wasm");
    sub.setParameter?.("k", 3.0);
    sub.initialize(0, 1, 0.1);
    sub.setInputs(new Map([["u", 4.0]]));
    sub.doStep(0, 0.1);
    const out = sub.getOutputs();
    // 3.0 * 4.0 + (0 + 0.1) = 12.1
    assert.ok(Math.abs((out.get("y") ?? 0) - 12.1) < 1e-9, `Expected y=12.1, got ${out.get("y")}`);
    sub.terminate();
    console.log("  ✔ Priority 1 (WASM) preferred & executed accurately");
  }

  // 2. Priority: JS preferred over native DLL/SO when WASM is absent
  {
    const dae = new DAEBuilder();
    const vU = dae.addVariable("u", VarType.Real, Variability.Continuous, Causality.Input, 0.0);
    const vY = dae.addVariable("y", VarType.Real, Variability.Continuous, Causality.Output, 0.0);
    const vK = dae.addVariable("k", VarType.Real, Variability.Parameter, Causality.Local, 2.0);
    dae.setVarExpression(vK, dae.addRealLiteral(2.0));
    dae.addEquation(
      EqKind.Simple,
      dae.addNameExpr("y"),
      dae.addBinaryExpr(BinOp.Mul, dae.addNameExpr("k"), dae.addNameExpr("u")),
    );
    void vU;
    void vY;

    const built = buildFmuArchive(dae, {
      modelIdentifier: "JsGain",
      modelName: "JsGain",
      target: "js",
      fmiVersion: "2",
    });

    // Re-pack adding a dummy Windows DLL to ensure JS is still preferred over native DLL
    const archiveWithDll = createZipArchive({
      "modelDescription.xml": built.fmuResult.modelDescriptionXml,
      "resources/model.js": new TextDecoder().decode(
        (await import("@modelscript/runtime/wasm_container.js")).readZipEntry(built.archive, "resources/model.js")!,
      ),
      "binaries/x86_64-windows/JsGain.dll": new Uint8Array([0x4d, 0x5a, 0x00, 0x00]),
    });

    const detected = detectFmuArchiveBackend(archiveWithDll);
    assert.equal(detected.backend, "js");

    const sub = createArchiveFmuSubsystemSync(archiveWithDll);
    assert.equal(sub.backend, "js");
    sub.setParameter?.("k", 5.0);
    sub.initialize(0, 1, 0.05);
    sub.setInputs(new Map([["u", 2.5]]));
    sub.doStep(0, 0.05);
    const out = sub.getOutputs();
    assert.ok(Math.abs((out.get("y") ?? 0) - 12.5) < 1e-9, `Expected y=12.5, got ${out.get("y")}`);
    sub.terminate();
    console.log("  ✔ Priority 2 (JS) preferred over native DLL & executed accurately");
  }

  // 3. Priority: Native DLL/SO detected as Wasm-Machina (machina-pe / machina-elf)
  {
    const peZip = createZipArchive({
      "modelDescription.xml": SAMPLE_MODEL_DESCRIPTION,
      "binaries/x86_64-windows/GainAdder.dll": new Uint8Array([0x4d, 0x5a, 0x00, 0x00]),
    });
    const peDetected = detectFmuArchiveBackend(peZip);
    assert.equal(peDetected.backend, "machina-pe");
    assert.equal(peDetected.entryPath, "binaries/x86_64-windows/GainAdder.dll");

    const elfZip = createZipArchive({
      "modelDescription.xml": SAMPLE_MODEL_DESCRIPTION,
      "binaries/x86_64-linux/GainAdder.so": new Uint8Array([0x7f, 0x45, 0x4c, 0x46]),
    });
    const elfDetected = detectFmuArchiveBackend(elfZip);
    assert.equal(elfDetected.backend, "machina-elf");
    assert.equal(elfDetected.entryPath, "binaries/x86_64-linux/GainAdder.so");

    const machoZip = createZipArchive({
      "modelDescription.xml": SAMPLE_MODEL_DESCRIPTION,
      "binaries/aarch64-darwin/GainAdder.dylib": new Uint8Array([0xcf, 0xfa, 0xed, 0xfe]),
    });
    const machoDetected = detectFmuArchiveBackend(machoZip);
    assert.equal(machoDetected.backend, "machina-macho");
    assert.equal(machoDetected.entryPath, "binaries/aarch64-darwin/GainAdder.dylib");
    console.log("  ✔ Priority 3 (Wasm-Machina PE/ELF/Mach-O) detection verified");
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
