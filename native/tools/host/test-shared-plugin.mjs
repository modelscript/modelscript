#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 5 2-binary shared-library plugin E2E test:
//   1. Compiles a plugin `.ms` exporting an `export interface Plugin` implementation
//      with `--emit=shared` and `clang -std=c23 -O2 -shared -fPIC` into `dist/_plugin_test/libplugin.so`.
//   2. Verifies exported ABI symbols (`MS_EXPORT_SYM`, `ms_dyn_fatptr_t`,
//      `__ms_ovtab_Plugin__dyn_from_AddPlugin`, `__ms_shared_ctor`, and exported `__ms_fn_*`).
//   3. Compiles and runs a ModelScript host using `DynamicLib.open` + `rawSymbol` + `close()`
//      via `--emit=c23-mir` + `clang -std=c23 -O2 -ldl`.
//   4. Compiles and runs a C23 ABI host via `dlopen` + `dlsym` that invokes the exported
//      plugin functions and `__ms_ovtab_Plugin__dyn_from_AddPlugin` vtable across the `.so` boundary.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const nativeRoot = path.resolve(__dirname, "../..");
const mscNative = path.join(nativeRoot, "dist", "msc_native");
const mscWasm = path.join(nativeRoot, "dist", "msc.wasm");
const runWasmScript = path.join(nativeRoot, "tools", "host", "run-wasm.mjs");
const workDir = path.join(nativeRoot, "dist", "_plugin_test");

function run(cmd, args, opts = {}) {
  return spawnSync(cmd, args, {
    cwd: nativeRoot,
    encoding: "utf8",
    timeout: 60000,
    maxBuffer: 32 * 1024 * 1024,
    ...opts,
  });
}

function pickCompiler() {
  for (const cc of ["clang", "gcc"]) {
    const r = run(cc, ["--version"]);
    if (!r.error && r.status === 0) return cc;
  }
  throw new Error("Neither clang nor gcc is available in PATH.");
}

function runMsc(args) {
  if (fs.existsSync(mscNative)) {
    return run(mscNative, args);
  }
  if (fs.existsSync(mscWasm)) {
    return run(process.execPath, [runWasmScript, mscWasm, ...args]);
  }
  throw new Error(`Missing compiler binary (${mscNative}) and WASM (${mscWasm}).`);
}

function parseFreestandingExportMap(cSource) {
  const map = new Map();
  const blockRe = /#ifdef MS_FREESTANDING\s*([\s\S]*?)#endif/g;
  const lineRe =
    /^\s*(?:uint32_t|int32_t|uint64_t|int64_t|uint8_t|int8_t|uint16_t|int16_t|float|double|bool|void)\s+([A-Za-z_][A-Za-z0-9_]*)\([^)]*\)\s*\{\s*(?:return\s+)?(__ms_fn_\d+)\(/gm;
  let bm;
  while ((bm = blockRe.exec(cSource)) !== null) {
    let m;
    while ((m = lineRe.exec(bm[1])) !== null) {
      map.set(m[1], m[2]);
    }
  }
  return map;
}

fs.rmSync(workDir, { recursive: true, force: true });
fs.mkdirSync(workDir, { recursive: true });

try {
  const cc = pickCompiler();
  const pluginMs = path.join(workDir, "plugin.ms");
  const pluginC = path.join(workDir, "plugin.c");
  const pluginSo = path.join(workDir, "libplugin.so");
  const hostMs = path.join(workDir, "host.ms");
  const hostC = path.join(workDir, "host.c");
  const hostBin = path.join(workDir, "host");
  const abiHostC = path.join(workDir, "abi_host.c");
  const abiHostBin = path.join(workDir, "abi_host");

  fs.writeFileSync(
    pluginMs,
    `// SPDX-License-Identifier: AGPL-3.0-or-later
export interface Plugin {
  id(): i32;
  apply(x: i32): i32;
}

class AddPlugin implements Plugin {
  bias: i32;
  id(): i32 { return 7; }
  apply(x: i32): i32 { return this.bias + x; }
}

export function makeAddPlugin(bias: i32): Plugin {
  return AddPlugin { bias: bias };
}

export function pluginCompute(a: i32, b: i32): i32 {
  return a * b + 12;
}
`,
    "utf8",
  );

  // 1. Emit shared C23 plugin source.
  const pluginEmit = runMsc(["--no-cache", "--emit=shared", pluginMs, "-o", pluginC]);
  assert.equal(
    pluginEmit.status,
    0,
    `Plugin --emit=shared failed (status=${pluginEmit.status}):\n${pluginEmit.stderr || pluginEmit.stdout}`,
  );
  const pluginCSrc = fs.readFileSync(pluginC, "utf8");
  assert.match(pluginCSrc, /#define MS_EXPORT_SYM __attribute__\(\(visibility\("default"\)\)\)/);
  assert.match(pluginCSrc, /typedef struct \{ uintptr_t data; uintptr_t vtable; \} ms_dyn_fatptr_t;/);
  assert.match(pluginCSrc, /MS_EXPORT_SYM void \(\*const __ms_ovtab_Plugin__dyn_from_AddPlugin\[2\]\)\(void\)/);
  assert.match(
    pluginCSrc,
    /__attribute__\(\(constructor\)\)\s*\nstatic void __ms_shared_ctor\(void\) \{ __ms_init\(\); \}/,
  );

  const exportMap = parseFreestandingExportMap(pluginCSrc);
  const symCompute = exportMap.get("pluginCompute");
  const symMake = exportMap.get("makeAddPlugin");
  const symDynId = exportMap.get("Plugin__dyn_id");
  const symDynApply = exportMap.get("Plugin__dyn_apply");
  const symVfnId = exportMap.get("Plugin__vfn_AddPlugin_id");
  const symVfnApply = exportMap.get("Plugin__vfn_AddPlugin_apply");
  for (const [label, sym] of [
    ["pluginCompute", symCompute],
    ["makeAddPlugin", symMake],
    ["Plugin__dyn_id", symDynId],
    ["Plugin__dyn_apply", symDynApply],
    ["Plugin__vfn_AddPlugin_id", symVfnId],
    ["Plugin__vfn_AddPlugin_apply", symVfnApply],
  ]) {
    assert.ok(sym, `Missing exported symbol mapping for ${label} in generated plugin.c`);
  }

  // 2. Compile plugin .c into a real shared library (.so).
  const pluginCc = run(cc, [
    "-std=c23",
    "-O2",
    "-shared",
    "-fPIC",
    "-Wall",
    "-Wno-unused-parameter",
    "-Wno-unused-function",
    "-Wno-unused-variable",
    "-Wno-unused-label",
    "-Wno-unused-but-set-variable",
    pluginC,
    "-lpthread",
    "-lm",
    "-o",
    pluginSo,
  ]);
  assert.equal(
    pluginCc.status,
    0,
    `Plugin ${cc} -shared -fPIC failed (status=${pluginCc.status}):\n${pluginCc.stderr || pluginCc.stdout}`,
  );
  assert.ok(fs.existsSync(pluginSo), `Missing built plugin shared object: ${pluginSo}`);

  // 3. Build & run ModelScript host using DynamicLib.open + rawSymbol + close().
  const escapedSoPath = pluginSo.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  fs.writeFileSync(
    hostMs,
    `// SPDX-License-Identifier: AGPL-3.0-or-later
import { println } from "@modelscript/std/io";
import { DynamicLib, RTLD_NOW } from "@modelscript/std/sys/dynlib";

export function main(): i32 {
  let maybeLib = DynamicLib.openWithFlags("${escapedSoPath}", RTLD_NOW);
  if (maybeLib == null) {
    println("FAIL: DynamicLib.openWithFlags returned null");
    return 1;
  }
  let dl = maybeLib;
  if (!dl.isOpen()) {
    println("FAIL: dl.isOpen() is false");
    return 2;
  }
  let ovtab = dl.rawSymbol("__ms_ovtab_Plugin__dyn_from_AddPlugin");
  if (ovtab == (0 as usize)) {
    println("FAIL: missing __ms_ovtab_Plugin__dyn_from_AddPlugin");
    dl.close();
    return 3;
  }
  let computeSym = dl.rawSymbol("${symCompute}");
  if (computeSym == (0 as usize)) {
    println("FAIL: missing ${symCompute}");
    dl.close();
    return 4;
  }
  let cval = dl.callI32_2(computeSym, 6, 5);
  if (cval != 42) {
    println("FAIL: pluginCompute(6, 5) != 42");
    dl.close();
    return 6;
  }
  let missing = dl.rawSymbol("ms_nonexistent_plugin_symbol");
  if (missing != (0 as usize)) {
    println("FAIL: expected 0 for missing symbol");
    dl.close();
    return 5;
  }
  dl.close();
  println("PASS: ms_host DynamicLib ok compute=42");
  return 0;
}
`,
    "utf8",
  );

  const hostEmit = runMsc(["--no-cache", "--emit=c23-mir", hostMs, "-o", hostC]);
  assert.equal(
    hostEmit.status,
    0,
    `Host --emit=c23-mir failed (status=${hostEmit.status}):\n${hostEmit.stderr || hostEmit.stdout}`,
  );
  const hostCc = run(cc, [
    "-std=c23",
    "-O2",
    "-Wall",
    "-Wno-unused-parameter",
    "-Wno-unused-function",
    "-Wno-unused-variable",
    "-Wno-unused-label",
    "-Wno-unused-but-set-variable",
    hostC,
    "-ldl",
    "-lpthread",
    "-lm",
    "-o",
    hostBin,
  ]);
  assert.equal(hostCc.status, 0, `Host ${cc} failed (status=${hostCc.status}):\n${hostCc.stderr || hostCc.stdout}`);
  const hostRun = run(hostBin, []);
  assert.equal(
    hostRun.status,
    0,
    `ModelScript host failed (status=${hostRun.status}):\nstdout=${hostRun.stdout}\nstderr=${hostRun.stderr}`,
  );
  assert.match(hostRun.stdout, /PASS: ms_host DynamicLib ok compute=42/);

  // 4. Build & run C23 ABI host that invokes exported plugin functions & open-world vtable
  //    directly across the real `.so` boundary (proving ctor init + ABI dispatch).
  fs.writeFileSync(
    abiHostC,
    `#include <dlfcn.h>
#include <stdint.h>
#include <stdio.h>

typedef int32_t (*compute_fn_t)(int32_t, int32_t);
typedef uint32_t (*make_plugin_fn_t)(int32_t);
typedef int32_t (*dyn_id_fn_t)(uint32_t);
typedef int32_t (*dyn_apply_fn_t)(uint32_t, int32_t);
typedef int32_t (*vfn_id_t)(uint32_t);
typedef void (*ovtab_entry_t)(void);

int main(void) {
  void *h = dlopen("${escapedSoPath}", RTLD_NOW);
  if (!h) {
    fprintf(stderr, "dlopen failed: %s\\n", dlerror());
    return 1;
  }

  compute_fn_t compute = (compute_fn_t)dlsym(h, "${symCompute}");
  make_plugin_fn_t make_plugin = (make_plugin_fn_t)dlsym(h, "${symMake}");
  dyn_id_fn_t dyn_id = (dyn_id_fn_t)dlsym(h, "${symDynId}");
  dyn_apply_fn_t dyn_apply = (dyn_apply_fn_t)dlsym(h, "${symDynApply}");
  void *vfn_id = dlsym(h, "${symVfnId}");
  void *vfn_apply = dlsym(h, "${symVfnApply}");
  const ovtab_entry_t *ovtab = (const ovtab_entry_t *)dlsym(h, "__ms_ovtab_Plugin__dyn_from_AddPlugin");

  if (!compute || !make_plugin || !dyn_id || !dyn_apply || !vfn_id || !vfn_apply || !ovtab) {
    fprintf(stderr, "dlsym missing required plugin symbols\\n");
    dlclose(h);
    return 2;
  }

  int32_t cval = compute(6, 5);
  if (cval != 42) {
    fprintf(stderr, "pluginCompute(6, 5) = %d, expected 42\\n", cval);
    dlclose(h);
    return 3;
  }

  if ((void *)ovtab[0] != vfn_id || (void *)ovtab[1] != vfn_apply) {
    fprintf(stderr, "__ms_ovtab_Plugin__dyn_from_AddPlugin slot mismatch\\n");
    dlclose(h);
    return 4;
  }

  int32_t ov_id = ((vfn_id_t)ovtab[0])(0u);
  if (ov_id != 7) {
    fprintf(stderr, "ovtab[0](0) = %d, expected 7\\n", ov_id);
    dlclose(h);
    return 5;
  }

  uint32_t p = make_plugin(100);
  int32_t id = dyn_id(p);
  int32_t applied = dyn_apply(p, 23);
  if (id != 7 || applied != 123) {
    fprintf(stderr, "dyn dispatch mismatch: id=%d apply=%d (expected 7, 123)\\n", id, applied);
    dlclose(h);
    return 6;
  }

  if (dlclose(h) != 0) {
    fprintf(stderr, "dlclose failed\\n");
    return 7;
  }

  printf("PASS: abi_host compute=%d ov_id=%d id=%d apply=%d\\n", cval, ov_id, id, applied);
  return 0;
}
`,
    "utf8",
  );

  const abiCc = run(cc, ["-std=c23", "-O2", "-Wall", "-Wextra", abiHostC, "-ldl", "-o", abiHostBin]);
  assert.equal(abiCc.status, 0, `ABI host ${cc} failed (status=${abiCc.status}):\n${abiCc.stderr || abiCc.stdout}`);
  const abiRun = run(abiHostBin, []);
  assert.equal(
    abiRun.status,
    0,
    `ABI host failed (status=${abiRun.status}):\nstdout=${abiRun.stdout}\nstderr=${abiRun.stderr}`,
  );
  assert.match(abiRun.stdout, /PASS: abi_host compute=42 ov_id=7 id=7 apply=123/);

  console.log(hostRun.stdout.trim());
  console.log(abiRun.stdout.trim());
  console.log("PASS test-shared-plugin (emit=shared, libplugin.so, DynamicLib host, C23 ABI vtable call)");
} finally {
  fs.rmSync(workDir, { recursive: true, force: true });
}
