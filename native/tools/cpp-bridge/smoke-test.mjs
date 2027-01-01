// SPDX-License-Identifier: AGPL-3.0-or-later
// Smoke test for native/tools/cpp-bridge/bridge.mjs.
// Runs in an isolated subdir under .msc-cache/cpp/ and verifies:
//   1. Cold generation of _shim.cpp, _shim.o, _shim.so, _shim.a, .ms, .json
//   2. Generated .ms contains expected @external decls and wrapper structs/fns
//   3. FNV-1a 64-bit lookup index resolves both raw and canonical header paths
//   4. Compiled _shim.o links and executes accurately against a tiny C++ driver
//   5. Repeated invocation hits cache with identical key

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const nativeRoot = path.resolve(__dirname, "../..");
const bridgePath = path.join(__dirname, "bridge.mjs");
const fixtureHeader = path.join(nativeRoot, "testsuite/modelscript/c-parity/cpp-interop-fixture.hpp");
const cacheDir = path.join(nativeRoot, ".msc-cache/cpp/smoke-test");

const FNV_OFFSET_64 = 0xcbf29ce484222325n;
const FNV_PRIME_64 = 0x100000001b3n;
const MASK_64 = 0xffffffffffffffffn;

function fnv1a64Hex(str) {
  const bytes = Buffer.from(str, "utf8");
  let h = FNV_OFFSET_64;
  for (let i = 0; i < bytes.length; i++) {
    h ^= BigInt(bytes[i]);
    h = (h * FNV_PRIME_64) & MASK_64;
  }
  return h.toString(16).padStart(16, "0");
}

function runBridge(extraArgs = []) {
  const stdout = execFileSync(
    process.execPath,
    [
      bridgePath,
      "--header",
      fixtureHeader,
      "--cache-dir",
      cacheDir,
      "--std",
      "c++20",
      "--shared",
      "--static",
      "--json",
      ...extraArgs,
    ],
    { encoding: "utf8", cwd: nativeRoot },
  );
  return JSON.parse(stdout);
}

fs.rmSync(cacheDir, { recursive: true, force: true });

// 1. Cold generation.
const m1 = runBridge();
assert.equal(m1.cacheHit, false, "First run should be a cache miss");
for (const [k, p] of Object.entries(m1.artifacts)) {
  assert.ok(p && fs.existsSync(p), `Missing artifact ${k}: ${p}`);
}

// 2. Validate generated ModelScript bindings.
const msText = fs.readFileSync(m1.artifacts.ms, "utf8");
assert.match(msText, /@external\("env",/, "Generated .ms must declare @external functions");
assert.match(msText, /export struct Vec3d/, "Generated .ms must wrap Vec3d alias");
assert.match(msText, /export struct Counter/, "Generated .ms must wrap Counter class");
assert.match(msText, /dispose\(\): void/, "Generated wrapper structs must include dispose()");
assert.match(msText, /export function add_i32_i32/, "Overloaded add(int32_t,int32_t) wrapper missing");
assert.match(msText, /export function add_f64_f64/, "Overloaded add(double,double) wrapper missing");
assert.match(msText, /export function vecDot/, "Free function vecDot wrapper missing");

// 3. Validate FNV-1a 64-bit lookup index matches loader.ms convention.
const expectedIdx = path.join(cacheDir, `index_${fnv1a64Hex(path.resolve(fixtureHeader))}.txt`);
assert.ok(fs.existsSync(expectedIdx), `Missing lookup index ${expectedIdx}`);
assert.equal(fs.readFileSync(expectedIdx, "utf8").trim(), `${m1.key}.ms`);

// 4. Link and execute the compiled shim object against a tiny C++ caller.
const findFn = (sub) => m1.wrappers.functions.find((f) => f.msName === sub)?.shimName;
const vec3 = m1.wrappers.classes.find((c) => c.msName === "Vec3d");
const ctr = m1.wrappers.classes.find((c) => c.msName === "Counter");
assert.ok(vec3 && ctr, "Expected Vec3d and Counter in manifest");

const addI32 = findFn("add_i32_i32");
const addF64 = findFn("add_f64_f64");
const vecDot = findFn("vecDot");
const vecNew = vec3.constructors.find((c) => c.params.length === 3)?.shimName;
const vecDotM = vec3.methods.find((m) => m.cppName === "dot")?.shimName;
const vecScaled = vec3.methods.find((m) => m.cppName === "scaled")?.shimName;
const vecGetX = vec3.fields.find((f) => f.cppName === "x")?.getterShim;
const ctrNew = ctr.constructors.find((c) => c.params.length === 1)?.shimName;
const ctrInc = ctr.methods.find((m) => m.cppName === "inc")?.shimName;
const ctrGet = ctr.methods.find((m) => m.cppName === "get")?.shimName;

const driverCpp = path.join(cacheDir, "driver.cpp");
const driverBin = path.join(cacheDir, "driver");
fs.writeFileSync(
  driverCpp,
  `
#include <cassert>
#include <cmath>
#include <cstdint>
extern "C" {
  int32_t ${addI32}(int32_t, int32_t);
  double ${addF64}(double, double);
  double ${vecDot}(const void*, const void*);
  void* ${vecNew}(double, double, double);
  double ${vecDotM}(const void*, const void*);
  void* ${vecScaled}(const void*, double);
  double ${vecGetX}(const void*);
  void ${vec3.destructor}(void*);
  void* ${ctrNew}(int32_t);
  void ${ctrInc}(void*, int32_t);
  int32_t ${ctrGet}(const void*);
  void ${ctr.destructor}(void*);
}
int main() {
  assert(${addI32}(19, 23) == 42);
  assert(std::fabs(${addF64}(1.5, 2.75) - 4.25) < 1e-12);
  void* a = ${vecNew}(1.0, 2.0, 3.0);
  void* b = ${vecNew}(4.0, 5.0, 6.0);
  assert(std::fabs(${vecDotM}(a, b) - 32.0) < 1e-12);
  assert(std::fabs(${vecDot}(a, b) - 32.0) < 1e-12);
  void* s = ${vecScaled}(a, 3.0);
  assert(std::fabs(${vecGetX}(s) - 3.0) < 1e-12);
  ${vec3.destructor}(s);
  ${vec3.destructor}(b);
  ${vec3.destructor}(a);
  void* c = ${ctrNew}(10);
  ${ctrInc}(c, 32);
  assert(${ctrGet}(c) == 42);
  ${ctr.destructor}(c);
  return 0;
}
`,
  "utf8",
);
execFileSync("clang++", ["-std=c++20", driverCpp, m1.artifacts.shimObj, "-o", driverBin], {
  stdio: ["ignore", "pipe", "pipe"],
});
execFileSync(driverBin, [], { stdio: ["ignore", "pipe", "pipe"] });

// 5. Cache hit check.
const m2 = runBridge();
assert.equal(m2.cacheHit, true, "Second run should hit cache");
assert.equal(m2.key, m1.key, "Cache key must be deterministic");

// 6. End-to-end native compile + link + execute test for cpp-interop.test.ms.
const mscNative = path.join(nativeRoot, "dist/msc_native");
const e2eTestMs = path.join(nativeRoot, "testsuite/modelscript/c-parity/cpp-interop.test.ms");
const e2eRoot = path.join(cacheDir, "e2e");
const e2eCppCache = path.join(e2eRoot, "cpp");
const e2eOutC = path.join(cacheDir, "cpp-interop.e2e.c");
const e2eBin = path.join(cacheDir, "cpp-interop.e2e");
let e2eResult = { ran: false, exitCode: null };

try {
  assert.ok(fs.existsSync(mscNative), `Missing native compiler binary: ${mscNative}`);
  const e2eManifestJson = execFileSync(
    process.execPath,
    [bridgePath, "--header", fixtureHeader, "--cache-dir", e2eCppCache, "--std", "c++20", "--json"],
    { encoding: "utf8", cwd: nativeRoot },
  );
  const e2eManifest = JSON.parse(e2eManifestJson);
  const shimObj = e2eManifest.artifacts.shimObj;
  assert.ok(shimObj && fs.existsSync(shimObj), `Missing e2e shim object: ${shimObj}`);

  execFileSync(
    mscNative,
    [e2eTestMs, "--emit=c23-mir", "--addr-model=flat64", `--cache-dir=${e2eRoot}`, "-o", e2eOutC],
    { encoding: "utf8", cwd: nativeRoot, stdio: ["ignore", "pipe", "pipe"] },
  );
  assert.ok(fs.existsSync(e2eOutC), `Missing emitted C23 file: ${e2eOutC}`);

  execFileSync("clang", ["-std=c23", "-O2", "-DMS_TEST_MAIN", e2eOutC, shimObj, "-lstdc++", "-lm", "-o", e2eBin], {
    encoding: "utf8",
    cwd: nativeRoot,
    stdio: ["ignore", "pipe", "pipe"],
  });
  assert.ok(fs.existsSync(e2eBin), `Missing linked e2e binary: ${e2eBin}`);

  execFileSync(e2eBin, [], { encoding: "utf8", cwd: nativeRoot, stdio: ["ignore", "pipe", "pipe"] });
  e2eResult = { ran: true, exitCode: 0 };
} finally {
  fs.rmSync(e2eOutC, { force: true });
  fs.rmSync(e2eBin, { force: true });
  fs.rmSync(e2eRoot, { recursive: true, force: true });
  fs.rmSync(driverCpp, { force: true });
  fs.rmSync(driverBin, { force: true });
}

console.log(
  JSON.stringify({
    ok: true,
    key: m1.key,
    functions: m1.wrappers.functions.map((f) => f.msName),
    classes: m1.wrappers.classes.map((c) => c.msName),
    skipped: m1.skipped,
    cacheHitOnSecondRun: m2.cacheHit,
    nativeE2E: e2eResult,
  }),
);
