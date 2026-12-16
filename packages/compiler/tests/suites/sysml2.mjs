// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

export async function runSysml2Suite({ pkgDir, run, runWasm, shouldRun }) {
  if (!shouldRun(995)) return;

  console.log("995. Testing pure-.ms SysML v2 + KerML compiler (GLR grammar, stdlib, lints, verify, DAE, CLI, ELF64)...");

  // 1. Declarative GLR grammar WASM build & AOT table sync
  run("node", [
    "host/build-lang.mjs",
    "languages/sysml2/sysml2.grammar.ms",
    "-o",
    "dist/sysml2_lang.wasm",
    "--emit-aot=languages/sysml2/glr-tables.ms",
    "--aot-prefix=sysml",
  ]);
  assert.ok(fs.statSync(path.join(pkgDir, "dist/sysml2_lang.wasm")).size > 1024, "sysml2_lang.wasm must exist");

  // 2. End-to-end pure-.ms test suite (WASM)
  run("node", [runWasm, "dist/msx.wasm", "tests/sysml2-test.ms", "-o", "dist/sysml2_test.wasm"]);
  const wasmOut = run("node", [runWasm, "dist/sysml2_test.wasm"]);
  assert.ok(wasmOut.includes("OK sysml2"), `Expected OK sysml2 in WASM output: ${wasmOut}`);

  // 3. Native x86-64 ELF64 compile & execute
  run("node", ["host/ms.mjs", "tests/sysml2-test.ms", "--target=x86_64", "-o", "dist/sysml2_test.elf"]);
  assert.ok(fs.statSync(path.join(pkgDir, "dist/sysml2_test.elf")).size > 0);
  const elfOut = run(path.join(pkgDir, "dist/sysml2_test.elf"), []);
  assert.ok(elfOut.includes("OK sysml2"), `Expected OK sysml2 in ELF64 output: ${elfOut}`);

  // 4. `msx sysml` CLI end-to-end smoke checks (WASM + native ELF64)
  run("node", [runWasm, "dist/msx.wasm", "languages/sysml2/cli.ms", "-o", "dist/sysml2_cli.wasm"]);
  if (process.platform === "linux" && process.arch === "x64") {
    run("node", ["host/ms.mjs", "languages/sysml2/cli.ms", "--target=x86_64", "-o", "dist/sysml2-native"]);
    assert.ok(fs.statSync(path.join(pkgDir, "dist/sysml2-native")).size > 1024, "sysml2-native must exist");
  }
  const infoOut = run("node", ["host/ms.mjs", "sysml", "info", "../../languages/sysml2/stdlib/SysML.sysml"]);
  assert.ok(infoOut.includes("packages=") && infoOut.includes("parseErrs=0"), `Unexpected sysml info output: ${infoOut}`);

  const kermlCheck = run("node", ["host/ms.mjs", "sysml", "check", "../../languages/sysml2/stdlib/KerML.sysml"]);
  assert.ok(!kermlCheck.includes("SYSML1001"), `Expected zero parse errors in KerML.sysml, got: ${kermlCheck}`);

  const uavCheck = run("node", [
    "host/ms.mjs",
    "sysml",
    "check",
    "../../languages/sysml2/examples/01-uav-airframe-parts/Airframe.sysml",
    "--with-stdlib",
  ]);
  assert.ok(!uavCheck.includes("SYSML1001") && !uavCheck.includes("SYSML2002"), `Expected clean Airframe.sysml stdlib check:\n${uavCheck}`);

  const uavMo = run("node", [
    "host/ms.mjs",
    "sysml",
    "export",
    "../../languages/sysml2/examples/01-uav-airframe-parts/Airframe.sysml",
    "--format=mo",
  ]);
  assert.ok(uavMo.includes("model "), `Expected Modelica export from Airframe.sysml:\n${uavMo}`);

  const uavSysmlx = run("node", [
    "host/ms.mjs",
    "sysml",
    "export",
    "../../languages/sysml2/examples/01-uav-airframe-parts/Airframe.sysml",
    "--format=sysmlx",
  ]);
  assert.ok(uavSysmlx.includes("@context"), `Expected JSON-LD @context in sysmlx:\n${uavSysmlx}`);

  const uavFmu = run("node", [
    "host/ms.mjs",
    "sysml",
    "fmu",
    "../../languages/sysml2/examples/01-uav-airframe-parts/Airframe.sysml",
  ]);
  assert.ok(uavFmu.includes("<fmiModelDescription"), `Expected FMU XML from Airframe.sysml:\n${uavFmu}`);

  const uavDse = run("node", [
    "host/ms.mjs",
    "sysml",
    "dse",
    "../../languages/sysml2/examples/01-uav-airframe-parts/Airframe.sysml",
  ]);
  assert.ok(uavDse.includes("feasible="), `Expected DSE output:\n${uavDse}`);

  const omgSamples = [
    "../../languages/sysml2/stdlib/omg/Domain Libraries/Quantities and Units/ISQBase.sysml",
    "../../languages/sysml2/stdlib/omg/Domain Libraries/Metadata/ModelingMetadata.sysml",
    "../../languages/sysml2/stdlib/omg/Domain Libraries/Geometry/ShapeItems.sysml",
    "../../languages/sysml2/stdlib/omg/Kernel Libraries/Kernel Semantic Library/Clocks.kerml",
    "../../languages/sysml2/stdlib/omg/Systems Library/Actions.sysml",
  ];
  for (const omgFile of omgSamples) {
    const oInfo = run("node", ["host/ms.mjs", "sysml", "info", omgFile]);
    assert.ok(oInfo.includes("parseErrs=0"), `Expected parseErrs=0 in OMG stdlib ${omgFile}, got: ${oInfo}`);
  }

  console.log("   OK: sysml2_lang.wasm, sysml2-test (WASM + ELF64), OMG stdlib & msx sysml CLI verified");
}
