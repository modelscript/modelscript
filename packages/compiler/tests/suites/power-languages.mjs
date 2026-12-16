// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export async function runPowerLanguagesSuite({ pkgDir, run, runWasm, shouldRun }) {
  if (!shouldRun(996)) return;

  console.log("996. Testing power-systems grammar, EmtSolver/PF extensions, & psse/pscad CLIs...");

  // 1. Grammar extensions (table, N-ary connect, let in equation, qty_lit)
  run("node", [runWasm, "dist/msx.wasm", "tests/power-grammar-test.ms", "-o", "dist/power_grammar_test.wasm"]);
  run("node", [runWasm, "dist/power_grammar_test.wasm"]);

  // 2. PowerSystems stdlib extensions (EmtSwitch + CDA, BergeronLine, PV-PQ Q-limits, GENROU/ESST1A/TGOV1)
  run("node", [runWasm, "dist/msx.wasm", "tests/power-systems-ext-test.ms", "-o", "dist/power_systems_ext_test.wasm"]);
  run("node", [runWasm, "dist/power_systems_ext_test.wasm"]);

  // 3. PSS/E CLI (.raw + .dyr -> PowerFlowSolver + dynamic models)
  run("node", [runWasm, "dist/msx.wasm", "languages/psse/cli.ms", "-o", "dist/psse_cli.wasm"]);
  const psseOut = run("node", [runWasm, "dist/psse_cli.wasm", "tests/sample-3bus.raw", "tests/sample-3bus.dyr"]);
  assert.ok(psseOut.includes("buses=3"), `Expected buses=3 in: ${psseOut}`);
  assert.ok(psseOut.includes("converged=1"), `Expected converged=1 in: ${psseOut}`);
  assert.ok(psseOut.includes("genrou=1 esst1a=1 tgov1=1"), `Expected dyr models in: ${psseOut}`);
  const psseSeqOut = run("node", [
    runWasm,
    "dist/psse_cli.wasm",
    "../../languages/psse/examples/04-ieee14-sequence/ieee14.raw",
    "../../languages/psse/examples/04-ieee14-sequence/ieee14.seq",
  ]);
  assert.ok(psseSeqOut.includes("buses=14") && psseSeqOut.includes("seqZ=10"), `Expected .seq output in: ${psseSeqOut}`);

  // 4. PSCAD CLI (.pscx XML -> EmtSolver, including PSCAD v5 schema)
  run("node", [runWasm, "dist/msx.wasm", "languages/pscad/cli.ms", "-o", "dist/pscad_cli.wasm"]);
  const pscadOut = run("node", [runWasm, "dist/pscad_cli.wasm", "tests/sample-emt.pscx"]);
  assert.ok(pscadOut.includes("nodes=4"), `Expected nodes=4 in: ${pscadOut}`);
  assert.ok(pscadOut.includes("steps=200"), `Expected steps=200 in: ${pscadOut}`);
  const pscadV5Out = run("node", [
    runWasm,
    "dist/pscad_cli.wasm",
    "../../languages/pscad/examples/01-rl-switching-circuit/rl_switching.pscx",
  ]);
  assert.ok(
    pscadV5Out.includes("nodes=3") && pscadV5Out.includes("branches=3") && pscadV5Out.includes("sources=1"),
    `Expected PSCAD v5 rl_switching output in: ${pscadV5Out}`
  );

  // 5. Phase 1-5 Deep Parity & Cross-Format Conversion Suite (WASM + native x86-64 ELF64)
  run("node", [runWasm, "dist/msx.wasm", "tests/power-parity-test.ms", "-o", "dist/power_parity_test.wasm"]);
  run("node", [runWasm, "dist/power_parity_test.wasm"]);
  run("node", [runWasm, "dist/msx.wasm", "languages/psse/convert-cli.ms", "-o", "dist/power_convert_cli.wasm"]);
  const convMs = run("node", ["host/ms.mjs", "convert", "tests/sample-3bus.raw", "ms"]);
  assert.ok(convMs.includes("table Bus("), `Expected ModelScript table Bus in convert output:\n${convMs}`);
  const convPscx = run("node", ["host/ms.mjs", "convert", "tests/sample-3bus.raw", "--to=pscx"]);
  assert.ok(convPscx.includes("<project name=\"psse_to_pscad\">"), `Expected pscx XML in convert output`);

  // Compile & execute native x86-64 ELF64 binary & native CLIs (SSA enabled)
  run("node", ["host/ms.mjs", "tests/power-parity-test.ms", "--target=x86_64", "-o", "dist/power_parity_test.elf"]);
  assert.ok(fs.statSync(path.join(pkgDir, "dist/power_parity_test.elf")).size > 0);
  run(path.join(pkgDir, "dist/power_parity_test.elf"), []);

  run("node", [runWasm, "dist/arch_x86_64.wasm", "languages/psse/cli.ms", "-o", "dist/psse-native"]);
  fs.chmodSync(path.join(pkgDir, "dist/psse-native"), 0o755);
  const psseNatOut = run(path.join(pkgDir, "dist/psse-native"), ["tests/sample-3bus.raw", "tests/sample-3bus.dyr"]);
  assert.ok(psseNatOut.includes("buses=3") && psseNatOut.includes("converged=1") && psseNatOut.includes("genrou=1") && psseNatOut.includes("dyrModels=3"), `Unexpected psse-native output: ${psseNatOut}`);

  run("node", [runWasm, "dist/arch_x86_64.wasm", "languages/pscad/cli.ms", "-o", "dist/pscad-native"]);
  fs.chmodSync(path.join(pkgDir, "dist/pscad-native"), 0o755);
  const pscadNatOut = run(path.join(pkgDir, "dist/pscad-native"), ["tests/sample-emt.pscx"]);
  assert.ok(pscadNatOut.includes("nodes=4") && pscadNatOut.includes("steps=200") && pscadNatOut.includes("v0_mV=-80107"), `Unexpected pscad-native output: ${pscadNatOut}`);

  run("node", [runWasm, "dist/arch_x86_64.wasm", "languages/psse/convert-cli.ms", "-o", "dist/convert-native"]);
  fs.chmodSync(path.join(pkgDir, "dist/convert-native"), 0o755);
  const convNatOut = run(path.join(pkgDir, "dist/convert-native"), ["tests/sample-3bus.raw", "--to=pscx"]);
  assert.ok(convNatOut.includes("<project name=\"psse_to_pscad\">"), `Unexpected convert-native output: ${convNatOut}`);

  // 6. Declarative GLR DSL grammars (psse.grammar.ms + pscad.grammar.ms -> TBLB+LEXT WASM + CST + LSP)
  run("node", ["host/build-lang.mjs", "languages/psse/psse.grammar.ms", "-o", "dist/psse_lang.wasm"]);
  run("node", ["host/build-lang.mjs", "languages/pscad/pscad.grammar.ms", "-o", "dist/pscad_lang.wasm"]);
  assert.ok(fs.statSync(path.join(pkgDir, "dist/psse_lang.wasm")).size > 1024);
  assert.ok(fs.statSync(path.join(pkgDir, "dist/pscad_lang.wasm")).size > 1024);

  const checkGlrWasm = async (wasmRelPath, validSrc, badSrc, expectedLabel, formatName = null, extraCases = []) => {
    const noopEnv = {
      env: {
        host_print() {},
        host_eprint() {},
        host_read_file() { return -1; },
        host_write_file() { return 0; },
        host_list_dir() { return 0; },
        host_exec() { return -1; },
        host_arg_count() { return 0; },
        host_arg_get() { return 0; },
        host_exit() {},
        host_thread_id() { return 0; },
        host_thread_spawn() { return -1; },
        host_http_post() { return -1; },
      },
    };
    const mod = await WebAssembly.compile(fs.readFileSync(path.join(pkgDir, wasmRelPath)));
    const inst = await WebAssembly.instantiate(mod, noopEnv);
    const { langAlloc, langOpenFile, langOpenFileFormat, langErrorCount, langGetErrorsJson, langFormatFile } = inst.exports;
    const writeUtf8 = (s) => {
      const b = Buffer.from(s, "utf8");
      const p = langAlloc(b.length + 1);
      new Uint8Array(inst.exports.memory.buffer).set(b, p);
      return [p, b.length];
    };
    const openAndAssert = (fileId, fmt, src, label) => {
      const [p, l] = writeUtf8(src);
      if (fmt && typeof langOpenFileFormat === "function") {
        const [fp2, fl2] = writeUtf8(fmt);
        langOpenFileFormat(fileId, fp2, fl2, p, l);
      } else {
        langOpenFile(fileId, p, l);
      }
      const errs = langErrorCount(fileId);
      if (errs !== 0) {
        const ep = langAlloc(1024);
        const el = langGetErrorsJson(fileId, ep, 1024);
        const ej = Buffer.from(new Uint8Array(inst.exports.memory.buffer, ep, el)).toString("utf8");
        assert.equal(errs, 0, `${label}: expected 0 parse errors, got ${errs}: ${ej}`);
      }
      const fp = langAlloc(4096);
      const fl = langFormatFile(fileId, fp, 4096);
      assert.ok(fl > 0, `${label}: expected formatted unparse output`);
    };

    openAndAssert(1, formatName, validSrc, expectedLabel);
    let nextId = 3;
    for (const [fmt, src, label] of extraCases) {
      openAndAssert(nextId++, fmt, src, label);
    }

    const [p2, l2] = writeUtf8(badSrc);
    langOpenFile(2, p2, l2);
    assert.ok(langErrorCount(2) > 0, `${expectedLabel}: expected parse error on invalid input`);
  };

  await checkGlrWasm(
    "dist/psse_lang.wasm",
    [
      "CONTINGENCY 'LINE_1_2' 'Line 1-2 Outage'",
      "  OPEN BRANCH FROM BUS 1 TO BUS 2 CKT '1'",
      "  TRIP GENERATOR BUS 2 ID '1'",
      "END",
      "1 'GENROU' 1 6.00 0.04 0.70 0.05 5.00 0.00 /",
      "2 'ESST1A' 1 0.02 100.0 -5.0 5.0 /",
    ].join("\n"),
    "CONTINGENCY @@@ END",
    "psse_lang.wasm (default)",
    null,
    [
      ["rawx", '{"network":{"bus":[{"ibus":1,"vm":1.04}],"acline":[{"ibus":1,"jbus":2,"rpu":0.01}]}}', "psse_lang.wasm (rawx JSON)"],
      ["con", "CONTINGENCY 'C1'\n  DISCONNECT BUS 4\nEND", "psse_lang.wasm (con)"],
      ["dyr", "1 'GENROU' 1 6.00 0.04 /", "psse_lang.wasm (dyr)"],
    ]
  );

  const rlSwitchingXml = fs.readFileSync(path.join(pkgDir, "../../languages/pscad/examples/01-rl-switching-circuit/rl_switching.pscx"), "utf8");
  const ieee9IbrXml = fs.readFileSync(path.join(pkgDir, "../../languages/pscad/tests/fixtures/IEEE9Bus_IBR.pscx"), "utf8");

  await checkGlrWasm(
    "dist/pscad_lang.wasm",
    [
      'DATA "RL_SWITCH" {',
      "  time_step = 50.0;",
      "  f_base = 60.0;",
      "}",
      "SCHEMATIC Main {",
      "  SOURCE Grid_230kV(230.0, 60.0) { R = 0.25; }",
      "  BREAKER CB1(0.005) { Tclose = 0.02; }",
      "  CONNECT Grid_230kV -> CB1;",
      "  CSMF Control {",
      "    LET err = 1.0 - v_pu;",
      "    WHEN (t > 0.02) { R = 0.005; }",
      "  }",
      "}",
    ].join("\n"),
    "SCHEMATIC Main { @@@ }",
    "pscad_lang.wasm (default)",
    null,
    [
      ["pscx", rlSwitchingXml, "pscad_lang.wasm (rl_switching.pscx XML)"],
      ["pscx", ieee9IbrXml, "pscad_lang.wasm (IEEE9Bus_IBR.pscx XML)"],
      ["psc", "SCHEMATIC Sub { R = 1.0; }", "pscad_lang.wasm (psc)"],
    ]
  );

  // 7. `msx lsp` auto-routing for .pscx / .con files via lsp-stdio.mjs
  const rpcFrame = (obj) => {
    const b = Buffer.from(JSON.stringify(obj), "utf8");
    return Buffer.concat([Buffer.from(`Content-Length: ${b.length}\r\n\r\n`, "utf8"), b]);
  };
  const lspIn = Buffer.concat([
    rpcFrame({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    rpcFrame({ jsonrpc: "2.0", method: "initialized", params: {} }),
    rpcFrame({ jsonrpc: "2.0", method: "textDocument/didOpen", params: { textDocument: { uri: "file:///case/rl.pscx", languageId: "pscad", version: 1, text: rlSwitchingXml } } }),
    rpcFrame({ jsonrpc: "2.0", method: "textDocument/didOpen", params: { textDocument: { uri: "file:///case/ok.con", languageId: "psse", version: 1, text: "CONTINGENCY 'C1'\n  DISCONNECT BUS 4\nEND" } } }),
    rpcFrame({ jsonrpc: "2.0", method: "textDocument/didOpen", params: { textDocument: { uri: "file:///case/bad.con", languageId: "psse", version: 1, text: "CONTINGENCY @@@ END" } } }),
    rpcFrame({ jsonrpc: "2.0", id: 2, method: "textDocument/formatting", params: { textDocument: { uri: "file:///case/ok.con" } } }),
    rpcFrame({ jsonrpc: "2.0", id: 3, method: "shutdown" }),
    rpcFrame({ jsonrpc: "2.0", method: "exit" }),
  ]);
  const lspRes = spawnSync("node", ["host/ms.mjs", "lsp"], { cwd: pkgDir, input: lspIn, timeout: 20000 });
  assert.equal(lspRes.status, 0, `expected msx lsp exit 0, stderr=${lspRes.stderr?.toString()}`);
  const lspMsgs = [];
  let off = 0;
  while (off < lspRes.stdout.length) {
    const sep = lspRes.stdout.indexOf("\r\n\r\n", off);
    if (sep < 0) break;
    const m = lspRes.stdout.subarray(off, sep).toString("utf8").match(/Content-Length:\s*(\d+)/i);
    if (!m) break;
    const blen = Number(m[1]);
    lspMsgs.push(JSON.parse(lspRes.stdout.subarray(sep + 4, sep + 4 + blen).toString("utf8")));
    off = sep + 4 + blen;
  }
  const diagByUri = new Map();
  for (const m of lspMsgs) {
    if (m.method === "textDocument/publishDiagnostics") diagByUri.set(m.params.uri, m.params.diagnostics);
  }
  assert.equal(diagByUri.get("file:///case/rl.pscx")?.length, 0, "expected 0 diagnostics for auto-routed .pscx");
  assert.equal(diagByUri.get("file:///case/ok.con")?.length, 0, "expected 0 diagnostics for auto-routed valid .con");
  assert.ok((diagByUri.get("file:///case/bad.con")?.length ?? 0) > 0, "expected >0 diagnostics for auto-routed invalid .con");
  const fmtResp = lspMsgs.find((m) => m.id === 2);
  assert.ok(fmtResp?.result?.[0]?.newText?.includes("DISCONNECT"), "expected formatting edit on .con");

  // 8. Implicit RMS DAE (Gen+IBR+Load+FACTS+Relay), 62 Models, Dense/Sparse Modal, Hybrid CoSim, & EMT Fidelity
  for (const [msRel, wasmRel] of [
    ["tests/power-rms-dae-test.ms", "dist/power_rms_dae_test.wasm"],
    ["tests/power-rms-ibr-test.ms", "dist/power_rms_ibr_test.wasm"],
    ["tests/power-models-test.ms", "dist/power_models_test.wasm"],
    ["tests/power-modal-test.ms", "dist/power_modal_test.wasm"],
    ["tests/power-modal-sparse-test.ms", "dist/power_modal_sparse_test.wasm"],
    ["tests/power-modal-large-test.ms", "dist/power_modal_large_test.wasm"],
    ["tests/power-emt-ext-test.ms", "dist/power_emt_ext_test.wasm"],
    ["tests/power-hybrid-cosim-test.ms", "dist/power_hybrid_cosim_test.wasm"],
  ]) {
    run("node", [runWasm, "dist/msx.wasm", msRel, "-o", wasmRel]);
    run("node", [runWasm, wasmRel]);
  }

  const ieee9Raw = "../../languages/psse/examples/03-ieee9-dynamics/ieee9.raw";
  const ieee9Dyr = "../../languages/psse/examples/03-ieee9-dynamics/ieee9.dyr";
  const psseSimOut = run(path.join(pkgDir, "dist/psse-native"), [
    ieee9Raw, ieee9Dyr, "--sim", "--fault-bus=5", "--t-fault=0.1", "--t-clear=0.2", "--t-end=1.0", "--dt=0.01",
  ]);
  assert.ok(
    psseSimOut.includes("simPts=101") && psseSimOut.includes("initRes1e9=0") && psseSimOut.includes("converged=1"),
    `Unexpected psse-native --sim output: ${psseSimOut}`
  );
  const psseModOut = run(path.join(pkgDir, "dist/psse-native"), [ieee9Raw, ieee9Dyr, "--modal"]);
  assert.ok(
    psseModOut.includes("unstable=0") && psseModOut.includes("modes=") && psseModOut.includes("domFreq_mHz="),
    `Unexpected psse-native --modal output: ${psseModOut}`
  );
  const pscadSteadyOut = run(path.join(pkgDir, "dist/pscad-native"), [
    "../../languages/pscad/examples/01-rl-switching-circuit/rl_switching.pscx", "--steady-init",
  ]);
  assert.ok(
    pscadSteadyOut.includes("nodes=3") && pscadSteadyOut.includes("steps=200"),
    `Unexpected pscad-native --steady-init output: ${pscadSteadyOut}`
  );

  // Verify >64 KB WASM stdout CSV streaming has zero pipe truncation
  const pscadCsvOut = run("node", [
    runWasm,
    "dist/pscad_cli.wasm",
    "../../languages/pscad/examples/02-three-phase-rlc-fault/three_phase_fault.pscx",
    "--dt=0.000025",
    "--steps=6000",
    "--csv",
  ]).trim();
  const csvLines = pscadCsvOut.split(/\r?\n/);
  assert.equal(csvLines.length, 6001, `Expected 6001 CSV rows from pscad_cli.wasm, got ${csvLines.length}`);

  // Verify Hybrid RMS-EMT native ELF64 + `msx hybrid` dispatch
  run("node", [runWasm, "dist/msx.wasm", "languages/psse/hybrid-cli.ms", "-o", "dist/hybrid_cli.wasm"]);
  run("node", [runWasm, "dist/arch_x86_64.wasm", "languages/psse/hybrid-cli.ms", "-o", "dist/hybrid-native"]);
  fs.chmodSync(path.join(pkgDir, "dist/hybrid-native"), 0o755);
  const hybridOut = run("node", [
    "host/ms.mjs",
    "hybrid",
    ieee9Raw,
    ieee9Dyr,
    "../../languages/pscad/examples/01-rl-switching-circuit/rl_switching.pscx",
    "--bus=5",
    "--fault-bus=5",
  ]);
  assert.ok(
    hybridOut.includes("rmsBuses=9") && hybridOut.includes("emtNodes=3") && hybridOut.includes("initRes1e9=0"),
    `Unexpected msx hybrid output: ${hybridOut}`
  );

  console.log("   OK: power-grammar, power-systems-ext, rms-dae, ibr/facts/relays, 62-models, modal (dense+sparse), hybrid-cosim, >64KB CSV, SSA ELF64, lsp auto-route, & CLIs verified");
}
