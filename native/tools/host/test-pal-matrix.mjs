// SPDX-License-Identifier: AGPL-3.0-or-later
// Comprehensive PAL unification & multi-target compatibility verification script.
// Checks:
//   1. PAL boundary invariant (zero @external( outside src/sys/pal/ and *-ffi.ms)
//   2. Freestanding zero-imports WASM build across all PAL capability subpaths
//   3. All-target msc check + C23 runtime guard checks + live Linux clang C23 build/run
//   4. Browser PAL live execution on Node 24 via browser-pal-host.mjs
//   5. WASM64 (memory64) live execution on Node 24

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createBrowserPalImports } from "./browser-pal-host.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const nativeRoot = path.resolve(__dirname, "../..");
const mscBin = path.join(nativeRoot, "packages/compiler/bin/msc");
const tmpDir = path.join(nativeRoot, "dist/pal-matrix-tmp");

fs.rmSync(tmpDir, { recursive: true, force: true });
fs.mkdirSync(tmpDir, { recursive: true });

const mscEnv = { ...process.env, MSC_USE_WASM: "1" };

function runMsc(args, extraEnv = {}) {
  return execFileSync(mscBin, args, {
    cwd: nativeRoot,
    env: { ...mscEnv, ...extraEnv },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

let failures = 0;
function pass(label, detail = "") {
  console.log(`PASS  ${label}${detail ? ` — ${detail}` : ""}`);
}
function fail(label, err) {
  failures += 1;
  console.error(`FAIL  ${label} — ${err?.stderr || err?.message || err}`);
}

// ---------------------------------------------------------------------------
// Check 1: @external boundary invariant
// ---------------------------------------------------------------------------
try {
  const stdSrc = path.join(nativeRoot, "packages/std/src");
  const offenders = [];
  function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.name.endsWith(".ms")) {
        const rel = path.relative(stdSrc, full).replaceAll("\\", "/");
        if (rel.startsWith("sys/pal/") || rel.endsWith("-ffi.ms")) continue;
        const src = fs.readFileSync(full, "utf8");
        const lines = src.split("\n");
        lines.forEach((line, idx) => {
          const trimmed = line.trim();
          if (trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")) return;
          if (line.includes("@external(")) {
            offenders.push(`${rel}:${idx + 1}: ${trimmed}`);
          }
        });
      }
    }
  }
  walk(stdSrc);
  if (offenders.length > 0) {
    throw new Error(`Found @external outside sys/pal/ and *-ffi.ms:\n  ${offenders.join("\n  ")}`);
  }
  pass("Check 1: @external boundary invariant", "0 offenders outside sys/pal/ and *-ffi.ms");
} catch (err) {
  fail("Check 1: @external boundary invariant", err);
}

// ---------------------------------------------------------------------------
// Check 2: Freestanding zero-imports WASM build across all PAL subpaths
// ---------------------------------------------------------------------------
try {
  const fsFile = path.join(tmpDir, "freestanding_all_pal.ms");
  fs.writeFileSync(
    fsFile,
    `// SPDX-License-Identifier: AGPL-3.0-or-later
import { writeStdout, readDescriptor, closeDescriptor, openPath, countArguments } from "@modelscript/std/sys/pal";
import { seekDescriptor, pathKind, pathSize, unlinkPath, makeDirectory, removeDirectory, renamePath, truncateDescriptor, symlinkPath, readLinkPath, openDirectory, readDirectoryRaw } from "@modelscript/std/sys/pal/fs";
import { acceptConnection, receiveSocket, sendSocket, shutdownSocket, closeSocket, connectTcp, bindTcp, getSocketLocalPort, bindUdp, sendUdpTo, receiveUdpFrom, resolveIpv4 } from "@modelscript/std/sys/pal/net";
import { monotonicNanoseconds, realtimeNanoseconds } from "@modelscript/std/sys/pal/time";
import { fillRandomBytes } from "@modelscript/std/sys/pal/random";
import { countEnvironmentEntries, copyEnvironmentEntry } from "@modelscript/std/sys/pal/env";
import { pollFdReadiness, pollDescriptor } from "@modelscript/std/sys/pal/poll";
import { palProcessSpawn, palProcessWait, palProcessTryWait, palProcessKill } from "@modelscript/std/sys/pal/process";
import { palDlopen, palDlsym, palDlclose } from "@modelscript/std/sys/pal/dynlib";
import { palNativeFiberSupported, palNativeFiberCreate, palNativeFiberResume, palNativeFiberYield, palNativeFiberDestroy } from "@modelscript/std/sys/pal/fiber";
import { systemCaBundlePathCount, copySystemCaBundlePath, systemCaDirPath, hasSystemCaStore } from "@modelscript/std/sys/pal/tls-ca";
import { palPlatformName, palArchName, palPathSeparator, palNewline, palDefaultTempDir, palHomeEnvVar, palCwdEnvVar } from "@modelscript/std/sys/pal/os";
import { shmAlloc, shmWrite, shmRead, shmClose } from "@modelscript/std/sys/pal/shm";

export function checkAll(): i32 {
  let acc: i32 = 0;
  acc += writeStdout(0 as usize, 0 as usize);
  acc += readDescriptor(0, 0 as usize, 0 as usize);
  acc += closeDescriptor(0);
  acc += openPath(0 as usize, 0 as usize, 1);
  acc += countArguments();
  acc += seekDescriptor(0, 0 as i64, 0) as i32;
  acc += pathKind(0 as usize, 0 as usize);
  acc += pathSize(0 as usize, 0 as usize) as i32;
  acc += unlinkPath(0 as usize, 0 as usize);
  acc += makeDirectory(0 as usize, 0 as usize);
  acc += removeDirectory(0 as usize, 0 as usize);
  acc += renamePath(0 as usize, 0 as usize, 0 as usize, 0 as usize);
  acc += truncateDescriptor(0, 0 as i64);
  acc += symlinkPath(0 as usize, 0 as usize, 0 as usize, 0 as usize);
  acc += readLinkPath(0 as usize, 0 as usize, 0 as usize, 0 as usize);
  acc += openDirectory(0 as usize, 0 as usize);
  acc += readDirectoryRaw(0, 0 as usize, 0 as usize, 0 as i64);
  acc += acceptConnection(0);
  acc += receiveSocket(0, 0 as usize, 0 as usize);
  acc += sendSocket(0, 0 as usize, 0 as usize);
  acc += shutdownSocket(0, 1);
  acc += closeSocket(0);
  acc += connectTcp(0u32, 80);
  acc += bindTcp(0u32, 0, 1);
  acc += getSocketLocalPort(0);
  acc += bindUdp(0u32, 0);
  acc += sendUdpTo(0, 0 as usize, 0 as usize, 0u32, 0);
  acc += receiveUdpFrom(0, 0 as usize, 0 as usize, 0 as usize, 0 as usize);
  acc += resolveIpv4(0 as usize, 0 as usize) as i32;
  acc += monotonicNanoseconds() as i32;
  acc += realtimeNanoseconds() as i32;
  acc += fillRandomBytes(0 as usize, 0 as usize);
  acc += countEnvironmentEntries();
  acc += copyEnvironmentEntry(0, 0 as usize, 0 as usize);
  acc += pollFdReadiness(0, 1, 0 as u64);
  acc += pollDescriptor(0, 1, 0);
  acc += palProcessSpawn(0 as usize, 0 as usize, 0 as usize, 0);
  acc += palProcessWait(0, 0 as usize);
  acc += palProcessTryWait(0, 0 as usize);
  acc += palProcessKill(0, 0);
  acc += palDlopen(0 as usize, 0) as i32;
  acc += palDlsym(0 as usize, 0 as usize) as i32;
  acc += palDlclose(0 as usize);
  acc += palNativeFiberSupported();
  acc += palNativeFiberCreate(0, 0, 0);
  acc += palNativeFiberResume(0);
  palNativeFiberYield();
  palNativeFiberDestroy(0);
  acc += systemCaBundlePathCount();
  acc += copySystemCaBundlePath(0, 0 as usize, 0 as usize);
  acc += systemCaDirPath(0 as usize, 0 as usize);
  if (hasSystemCaStore()) acc += 1;
  let _p = palPlatformName();
  let _a = palArchName();
  let _s = palPathSeparator();
  let _n = palNewline();
  let _t = palDefaultTempDir();
  let _h = palHomeEnvVar();
  let _c = palCwdEnvVar();
  acc += shmAlloc(0);
  acc += shmWrite(0, 0, 0 as usize, 0);
  acc += shmRead(0, 0, 0 as usize, 0);
  acc += shmClose(0);
  return acc;
}
`,
  );
  const fsWasm = path.join(tmpDir, "freestanding_all_pal.wasm");
  runMsc(["--target=freestanding", fsFile, "-o", fsWasm]);
  const bytes = fs.readFileSync(fsWasm);
  const mod = new WebAssembly.Module(bytes);
  const imports = WebAssembly.Module.imports(mod);
  if (imports.length !== 0) {
    throw new Error(`Expected 0 imports, got ${imports.length}: ${JSON.stringify(imports)}`);
  }
  const inst = new WebAssembly.Instance(mod, {});
  const rc = inst.exports.checkAll();
  pass("Check 2: Freestanding zero-imports WASM", `0 imports, checkAll()=${rc}`);
} catch (err) {
  fail("Check 2: Freestanding zero-imports WASM", err);
}

// ---------------------------------------------------------------------------
// Check 3: All-target msc check + C23 emission guards + Linux clang run
// ---------------------------------------------------------------------------
try {
  const targets = ["posix", "linux", "macos", "win32", "android", "ios", "wasip1", "wasip2", "browser"];
  for (const t of targets) {
    runMsc(["check", `--target=${t}`, "packages/std/tests/wave20-https-x509.test.ms"]);
  }
  const c23File = path.join(tmpDir, "hello_posix.c");
  const binFile = path.join(tmpDir, "hello_posix");
  const srcFile = path.join(tmpDir, "hello_posix.ms");
  fs.writeFileSync(
    srcFile,
    `// SPDX-License-Identifier: AGPL-3.0-or-later
import { println } from "@modelscript/std/io";
import { osInfo } from "@modelscript/std/sys/os";

export function main(): i32 {
  let info = osInfo();
  println(info.platform);
  return 0;
}
`,
  );
  runMsc(["--target=posix", "--emit=c23", srcFile, "-o", c23File]);
  const cSrc = fs.readFileSync(c23File, "utf8");
  for (const guard of ["defined(_WIN32)", "TARGET_OS_IPHONE", "__ANDROID__"]) {
    if (!cSrc.includes(guard)) {
      throw new Error(`Missing C23 platform guard: ${guard}`);
    }
  }
  let ppDepth = 0;
  for (const rawLine of cSrc.split("\n")) {
    const line = rawLine.trim();
    if (/^#(if|ifdef|ifndef)\b/.test(line)) ppDepth += 1;
    else if (/^#endif\b/.test(line)) ppDepth -= 1;
    if (ppDepth < 0) throw new Error(`Unbalanced #endif in generated C23: ${line}`);
  }
  if (ppDepth !== 0) throw new Error(`Unbalanced preprocessor directives in generated C23 (depth=${ppDepth})`);
  execFileSync("clang", ["-std=c23", "-O1", c23File, "-o", binFile, "-pthread", "-lm", "-ldl"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const out = execFileSync(binFile, [], { encoding: "utf8" }).trim();
  if (out !== "posix") throw new Error(`Expected 'posix', got '${out}'`);
  pass("Check 3: All-target check & C23 Linux run", `9 targets clean, guards ok, binary stdout='${out}'`);
} catch (err) {
  fail("Check 3: All-target check & C23 Linux run", err);
}

// ---------------------------------------------------------------------------
// Check 4: Browser PAL live execution on Node 24
// ---------------------------------------------------------------------------
try {
  const bSrc = path.join(tmpDir, "browser_live.ms");
  const bWasm = path.join(tmpDir, "browser_live.wasm");
  fs.writeFileSync(
    bSrc,
    `// SPDX-License-Identifier: AGPL-3.0-or-later
import { println } from "@modelscript/std/io";
import { osInfo } from "@modelscript/std/sys/os";
import { monotonicNanoseconds, realtimeNanoseconds } from "@modelscript/std/sys/pal/time";
import { fillRandomBytes } from "@modelscript/std/sys/pal/random";
import { alloc } from "@modelscript/std/mem/arena";

export function runBrowserCheck(): i32 {
  let info = osInfo();
  println(info.platform);
  if (info.platform != "browser") return 1;
  let m = monotonicNanoseconds();
  let r = realtimeNanoseconds();
  if (m < (0 as i64) || r <= (0 as i64)) return 2;
  let buf = alloc(16);
  let rc = fillRandomBytes(buf, 16);
  if (rc != 0) return 3;
  return 0;
}
`,
  );
  runMsc(["--target=browser", bSrc, "-o", bWasm]);
  const bytes = fs.readFileSync(bWasm);
  let memRef = null;
  const host = createBrowserPalImports(() => memRef);
  const { instance } = await WebAssembly.instantiate(bytes, host.imports);
  memRef = instance.exports.memory;
  const rc = instance.exports.runBrowserCheck();
  if (rc !== 0) throw new Error(`runBrowserCheck returned ${rc}`);
  const out = host.getStdout().trim();
  if (out !== "browser") throw new Error(`Expected stdout 'browser', got '${out}'`);
  pass("Check 4: Browser PAL live execution", `stdout='${out}', rc=0`);
} catch (err) {
  fail("Check 4: Browser PAL live execution", err);
}

// ---------------------------------------------------------------------------
// Check 5: WASM64 (memory64) live execution on Node 24 (stdlib containers & algorithms)
// ---------------------------------------------------------------------------
try {
  const wSrc = path.join(tmpDir, "wasm64_live.ms");
  const wWasm = path.join(tmpDir, "wasm64_live.wasm");
  fs.writeFileSync(
    wSrc,
    `// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { Vector } from "@modelscript/std/coll/vector";
import { HashMap } from "@modelscript/std/coll/hash-map";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { sha256 } from "@modelscript/std/crypto/sha256";
import { parseJson } from "@modelscript/std/json";

struct Pair {
  a: i64;
  b: i64;
}

export function runWasm64Check(): i64 {
  arenaInit(4);
  let total: i64 = 0 as i64;
  unsafe {
    let p = alloc(64) as Pair*;
    p.a = 10000000000 as i64;
    p.b = 2345678901 as i64;
    total = p.a + p.b;
  }
  if (total != (12345678901 as i64)) return -1 as i64;

  let v = new Vector<i64>(4);
  v.push(10 as i64);
  v.push(20 as i64);
  v.push(30 as i64);
  let sum: i64 = (0 as i64);
  for (let i: isize = 0; i < v.len; i += 1) sum += v.get(i);
  if (sum != (60 as i64)) return -2 as i64;

  let s = String.fromCString("hello " as usize) + String.fromCString("wasm64" as usize);
  if (s.len != 12) return -3 as i64;

  let m = new HashMap<String, i64>(8);
  m.put(String.fromCString("answer" as usize), 42 as i64);
  let mv = m.getOr(String.fromCString("answer" as usize), 0 as i64);
  if (mv != (42 as i64)) return -4 as i64;

  let buf = new ByteBuffer(64);
  buf.writeString("abc" as u8*);
  let digest = new ByteBuffer(32);
  unsafe { sha256(buf.data, buf.len, digest.data); }
  // SHA-256("abc")[0] == 0xba
  unsafe { if (digest.data[0] != 0xbau8) return -5 as i64; }

  let j = parseJson(String.fromCString("{\\"x\\": 7}" as usize)) catch (_e) {
    return -6 as i64;
  };
  let _ = j;
  return total;
}
`,
  );
  runMsc(["--target=browser", "--emit=wasm64", wSrc, "-o", wWasm]);
  const bytes = fs.readFileSync(wWasm);
  const mod = new WebAssembly.Module(bytes);
  let memRef = null;
  const host = createBrowserPalImports(() => memRef);
  const inst = new WebAssembly.Instance(mod, host.imports);
  memRef = inst.exports.memory;
  const res = inst.exports.runWasm64Check();
  if (res !== 12345678901n) {
    throw new Error(`Expected 12345678901n, got ${res}`);
  }
  const mem = inst.exports.memory;
  pass("Check 5: WASM64 (memory64) live stdlib execution", `result=${res}, pages=${mem.buffer.byteLength / 65536}`);
} catch (err) {
  fail("Check 5: WASM64 (memory64) live stdlib execution", err);
}

if (failures > 0) {
  console.error(`\nPAL matrix FAILED (${failures} check(s) failed)`);
  process.exit(1);
}
console.log("\nPAL matrix PASSED (5/5 checks)");
