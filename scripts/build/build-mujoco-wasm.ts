// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Stages ModelScript's MuJoCo WASM build (`mujoco.js` + `mujoco.wasm`) along with
 * Apache-2.0 `LICENSE`, `NOTICE`, and `manifest.json` into `apps/docs/docs/public/wasm/mujoco/`:
 *   1. Fast path: checks existing staged files unless `--force` / `--force-source` is set,
 *      and ensures `LICENSE`, `NOTICE`, and `manifest.json` are staged alongside them.
 *   2. Release asset path: downloads prebuilt binaries from `https://github.com/modelscript/mujoco`
 *      releases (`MUJOCO_RELEASE_TAG`, default `wasm-v1`) and verifies pinned SHA-256 checksums
 *      unless `--skip-checksum` is passed so cold CI skips 4-minute Emscripten builds.
 *   3. Source build fallback: clones `https://github.com/modelscript/mujoco.git` (`MUJOCO_REF`,
 *      default `wasm-v1`), bootstraps Emscripten if needed, and builds Release WASM.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_MUJOCO_REF = "wasm-v1";
const DEFAULT_MUJOCO_RELEASE_TAG = "wasm-v1";
const DEFAULT_MUJOCO_VERSION = "4.1.1";

const PINNED_RELEASE_CHECKSUMS: Record<string, { "mujoco.js": string; "mujoco.wasm": string }> = {
  "wasm-v1": {
    "mujoco.js": "e07e841c1064296ba8d840c78ef1adc86aac3ee7660e98682f9be1aea91e7944",
    "mujoco.wasm": "55deea55e13bbcb9059539455ac91e1e72527c1ae6f23878b37769615eb99c9f",
  },
};

const APACHE_2_LICENSE = `                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or
      Object form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS

   APPENDIX: How to apply the Apache License to your work.

      To apply the Apache License to your work, attach the following
      boilerplate notice, with the fields enclosed by brackets "{}"
      replaced with your own identifying information. (Don't include
      the brackets!)  The text should be enclosed in the appropriate
      comment syntax for the file format. We also recommend that a
      file or class name and description of purpose be included on the
      same "printed page" as the copyright notice for easier
      identification within third-party archives.

   Copyright {yyyy} {name of copyright owner}

   Licensed under the Apache License, Version 2.0 (the "License");
   you may not use this file except in compliance with the License.
   You may obtain a copy of the License at

       http://www.apache.org/licenses/LICENSE-2.0

   Unless required by applicable law or agreed to in writing, software
   distributed under the License is distributed on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
   See the License for the specific language governing permissions and
   limitations under the License.
`;

const MUJOCO_NOTICE = `MuJoCo (Multi-Joint dynamics with Contact)
Copyright 2021 DeepMind Technologies Limited (Google DeepMind)
https://github.com/google-deepmind/mujoco
Licensed under the Apache License, Version 2.0.

This WebAssembly distribution of MuJoCo includes portions of the following
third-party libraries:

- qhull
  Copyright (c) 1993-2020 C.B. Barber and The Geometry Center.
  Used for convex hull and Delaunay/Voronoi computations.

- tinyxml2
  Copyright (c) Lee Thomason (www.grinninglizard.com).
  Licensed under the zlib License.

- lodepng
  Copyright (c) 2005-2024 Lode Vandevenne.
  Licensed under the zlib License.

- libccd
  Copyright (c) 2010-2019 Daniel Fiser <danfis@danfis.cz>.
  Licensed under the 3-Clause BSD License.

- marchingcube
  Marching Cubes mesh extraction implementation (based on Thomas Lewiner's MC33).
`;

const repoRoot = path.resolve(import.meta.dirname, "../..");
const outDir = path.join(repoRoot, "apps", "docs", "docs", "public", "wasm", "mujoco");
const outJs = path.join(outDir, "mujoco.js");
const outWasm = path.join(outDir, "mujoco.wasm");
const outLicense = path.join(outDir, "LICENSE");
const outNotice = path.join(outDir, "NOTICE");
const outManifest = path.join(outDir, "manifest.json");

const args = new Set(process.argv.slice(2));
const forceSource = args.has("--force-source");
const forceBuild = args.has("--force") || forceSource;
const skipChecksum = args.has("--skip-checksum");
const repoUrl = process.env["MUJOCO_REPO_URL"] || "https://github.com/modelscript/mujoco.git";
const requestedRef = process.env["MUJOCO_REF"] || DEFAULT_MUJOCO_REF;
const releaseTag = process.env["MUJOCO_RELEASE_TAG"] || DEFAULT_MUJOCO_RELEASE_TAG;
const releaseBaseUrl =
  process.env["MUJOCO_RELEASE_BASE_URL"] || `https://github.com/modelscript/mujoco/releases/download/${releaseTag}`;
const customSrcDir = process.env["MUJOCO_SRC_DIR"] ? path.resolve(process.env["MUJOCO_SRC_DIR"]) : null;
// Keep the cloned source/build tree outside the monorepo root so em++'s `tsc`
// invocation (--emit-tsd) does not walk up into root `node_modules/@types` and
// fail on stub `@types/*` packages (TS2688).
const cachedSrcDir = path.join(os.tmpdir(), "modelscript-mujoco-src");
const emsdkDir = path.join(repoRoot, ".cache", "emsdk");

function sha256Hex(data: Buffer | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function verifyReleaseChecksums(jsData: Buffer, wasmData: Buffer): void {
  if (skipChecksum) {
    console.warn("[build-mujoco-wasm] Skipping SHA-256 checksum verification (--skip-checksum).");
    return;
  }
  const expected = PINNED_RELEASE_CHECKSUMS[releaseTag];
  if (!expected) {
    console.warn(`[build-mujoco-wasm] No pinned SHA-256 checksums for release tag '${releaseTag}'.`);
    return;
  }
  const actualJs = sha256Hex(jsData);
  if (actualJs !== expected["mujoco.js"]) {
    throw new Error(
      `[build-mujoco-wasm] SHA-256 mismatch for mujoco.js (${releaseTag}): expected ${expected["mujoco.js"]}, got ${actualJs}`,
    );
  }
  const actualWasm = sha256Hex(wasmData);
  if (actualWasm !== expected["mujoco.wasm"]) {
    throw new Error(
      `[build-mujoco-wasm] SHA-256 mismatch for mujoco.wasm (${releaseTag}): expected ${expected["mujoco.wasm"]}, got ${actualWasm}`,
    );
  }
}

async function detectMujocoVersion(): Promise<string> {
  try {
    const mod = (await import(pathToFileURL(outJs).href)) as {
      default?: () => Promise<{ mj_versionString?: () => string }>;
    };
    if (typeof mod.default === "function") {
      const mujoco = await mod.default();
      const ver = mujoco.mj_versionString?.();
      if (typeof ver === "string" && ver.length > 0) {
        return ver;
      }
    }
  } catch {
    // Fall back to the pinned release version if WASM initialization fails here.
  }
  return DEFAULT_MUJOCO_VERSION;
}

async function stageComplianceAndManifest(tag: string): Promise<void> {
  const jsBytes = fs.readFileSync(outJs);
  const wasmBytes = fs.readFileSync(outWasm);
  const version = await detectMujocoVersion();
  const manifest = {
    tag,
    version,
    files: {
      "mujoco.js": {
        sha256: sha256Hex(jsBytes),
        bytes: jsBytes.byteLength,
      },
      "mujoco.wasm": {
        sha256: sha256Hex(wasmBytes),
        bytes: wasmBytes.byteLength,
      },
    },
  };
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(outLicense, APACHE_2_LICENSE, "utf8");
  fs.writeFileSync(outNotice, MUJOCO_NOTICE, "utf8");
  fs.writeFileSync(outManifest, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

function run(cmd: string, cmdArgs: string[], cwd: string, env: NodeJS.ProcessEnv = process.env): void {
  const res = spawnSync(cmd, cmdArgs, { cwd, env, stdio: "inherit" });
  if (res.status !== 0) {
    throw new Error(`[build-mujoco-wasm] Command failed (${res.status ?? res.signal}): ${cmd} ${cmdArgs.join(" ")}`);
  }
}

function commandExists(bin: string, env: NodeJS.ProcessEnv): boolean {
  try {
    execFileSync("which", [bin], { env, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

async function tryDownloadPrebuiltRelease(): Promise<boolean> {
  if (forceSource || customSrcDir) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  let jsBuf: ArrayBuffer;
  let wasmBuf: ArrayBuffer;
  try {
    console.log(`[build-mujoco-wasm] Checking prebuilt release assets at ${releaseBaseUrl}...`);
    const [jsRes, wasmRes] = await Promise.all([
      fetch(`${releaseBaseUrl}/mujoco.js`, { signal: controller.signal, redirect: "follow" }),
      fetch(`${releaseBaseUrl}/mujoco.wasm`, { signal: controller.signal, redirect: "follow" }),
    ]);
    if (!jsRes.ok || !wasmRes.ok) {
      console.log(
        `[build-mujoco-wasm] Release assets unavailable (${jsRes.status}/${wasmRes.status}); falling back to source build.`,
      );
      return false;
    }
    [jsBuf, wasmBuf] = await Promise.all([jsRes.arrayBuffer(), wasmRes.arrayBuffer()]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }

  if (wasmBuf.byteLength < 1024 * 1024 || jsBuf.byteLength < 10_000) {
    console.warn("[build-mujoco-wasm] Downloaded release assets look incomplete; falling back to source build.");
    return false;
  }
  const jsData = Buffer.from(jsBuf);
  const wasmData = Buffer.from(wasmBuf);
  verifyReleaseChecksums(jsData, wasmData);

  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(outJs, jsData);
  fs.writeFileSync(outWasm, wasmData);
  await stageComplianceAndManifest(releaseTag);
  console.log(
    `[build-mujoco-wasm] Downloaded prebuilt MuJoCo WASM (${(wasmBuf.byteLength / (1024 * 1024)).toFixed(2)} MB) to ${path.relative(repoRoot, outDir)}`,
  );
  return true;
}

function ensureEmscriptenEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const candidates = [
    path.join(os.homedir(), "emsdk", "upstream", "emscripten"),
    path.join(emsdkDir, "upstream", "emscripten"),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "emcmake"))) {
      return {
        ...baseEnv,
        PATH: `${dir}:${path.join(path.dirname(dir), "bin")}:${baseEnv["PATH"] ?? ""}`,
      };
    }
  }
  if (commandExists("emcmake", baseEnv)) {
    return baseEnv;
  }

  console.log("[build-mujoco-wasm] emcmake not found; bootstrapping Emscripten SDK in .cache/emsdk...");
  fs.mkdirSync(path.dirname(emsdkDir), { recursive: true });
  if (!fs.existsSync(path.join(emsdkDir, ".git"))) {
    run("git", ["clone", "--depth", "1", "https://github.com/emscripten-core/emsdk.git", emsdkDir], repoRoot, baseEnv);
  }
  const emsdkExe = path.join(emsdkDir, "emsdk");
  run(emsdkExe, ["install", "4.0.1"], emsdkDir, baseEnv);
  run(emsdkExe, ["activate", "4.0.1"], emsdkDir, baseEnv);
  const emBin = path.join(emsdkDir, "upstream", "emscripten");
  return {
    ...baseEnv,
    PATH: `${emBin}:${path.join(emsdkDir, "upstream", "bin")}:${baseEnv["PATH"] ?? ""}`,
  };
}

function ensureMujocoSource(): string {
  if (customSrcDir) {
    if (!fs.existsSync(path.join(customSrcDir, "CMakeLists.txt"))) {
      throw new Error(`[build-mujoco-wasm] MUJOCO_SRC_DIR missing CMakeLists.txt: ${customSrcDir}`);
    }
    return customSrcDir;
  }

  fs.mkdirSync(path.dirname(cachedSrcDir), { recursive: true });
  if (!fs.existsSync(path.join(cachedSrcDir, ".git"))) {
    console.log(`[build-mujoco-wasm] Cloning ${repoUrl} (${requestedRef}) into ${path.relative(repoRoot, cachedSrcDir)}...`);
    const cloneAttempt = spawnSync(
      "git",
      ["clone", "--depth", "1", "--branch", requestedRef, repoUrl, cachedSrcDir],
      { cwd: repoRoot, stdio: "inherit" },
    );
    if (cloneAttempt.status !== 0) {
      console.warn(`[build-mujoco-wasm] Branch '${requestedRef}' unavailable; cloning default branch from ${repoUrl}...`);
      fs.rmSync(cachedSrcDir, { recursive: true, force: true });
      run("git", ["clone", "--depth", "1", repoUrl, cachedSrcDir], repoRoot);
    }
  } else {
    console.log(`[build-mujoco-wasm] Updating cached MuJoCo source at ${path.relative(repoRoot, cachedSrcDir)}...`);
    const fetchAttempt = spawnSync(
      "git",
      ["fetch", "--depth", "1", "origin", requestedRef],
      { cwd: cachedSrcDir, stdio: "inherit" },
    );
    if (fetchAttempt.status === 0) {
      run("git", ["checkout", "FETCH_HEAD"], cachedSrcDir);
    }
  }
  return cachedSrcDir;
}

async function main(): Promise<void> {
  if (!forceBuild && fs.existsSync(outJs) && fs.existsSync(outWasm)) {
    await stageComplianceAndManifest(releaseTag);
    const wasmSizeMb = (fs.statSync(outWasm).size / (1024 * 1024)).toFixed(2);
    console.log(
      `[build-mujoco-wasm] Staged MuJoCo WASM already exists (${wasmSizeMb} MB) at ${path.relative(repoRoot, outDir)}. Pass --force to rebuild.`,
    );
    return;
  }

  if (await tryDownloadPrebuiltRelease()) {
    return;
  }

  const srcDir = ensureMujocoSource();
  let env = ensureEmscriptenEnv(process.env);
  const wasmDir = path.join(srcDir, "wasm");
  if (!fs.existsSync(path.join(wasmDir, "node_modules", ".bin", "tsc"))) {
    console.log("[build-mujoco-wasm] Installing wasm package toolchain (tsc/emscripten deps)...");
    const installCmd = fs.existsSync(path.join(wasmDir, "package-lock.json")) ? ["ci"] : ["install"];
    run("npm", installCmd, wasmDir, env);
  }
  const realTsc = path.join(wasmDir, "node_modules", ".bin", "tsc");
  const shimBinDir = path.join(srcDir, ".tsc-shim-bin");
  const emptyTypeRootsDir = path.join(srcDir, ".empty-type-roots");
  fs.mkdirSync(shimBinDir, { recursive: true });
  fs.mkdirSync(emptyTypeRootsDir, { recursive: true });
  const tscShimPath = path.join(shimBinDir, "tsc");
  fs.writeFileSync(
    tscShimPath,
    `#!/bin/sh\nexec ${JSON.stringify(realTsc)} --typeRoots ${JSON.stringify(emptyTypeRootsDir)} "$@"\n`,
    { mode: 0o755 },
  );
  if (process.platform === "win32") {
    fs.writeFileSync(
      path.join(shimBinDir, "tsc.cmd"),
      `@echo off\r\n"${realTsc}.cmd" --typeRoots "${emptyTypeRootsDir}" %*\r\n`,
    );
  }
  const pathSep = process.platform === "win32" ? ";" : ":";
  env = {
    ...env,
    PATH: `${shimBinDir}${pathSep}${path.join(wasmDir, "node_modules", ".bin")}${pathSep}${env["PATH"] ?? ""}`,
  };
  delete env["NODE_PATH"];
  delete env["INIT_CWD"];

  const buildDir = path.join(srcDir, "build-wasm-release");
  run(
    "emcmake",
    ["cmake", "-S", srcDir, "-B", buildDir, "-DCMAKE_BUILD_TYPE=Release", "-DMUJOCO_WASM_THREADS=OFF"],
    srcDir,
    env,
  );
  const jobs = String(Math.max(2, Math.min(8, os.cpus().length || 4)));
  run("cmake", ["--build", buildDir, "--target", "mujoco_wasm", `-j${jobs}`], srcDir, env);

  const builtJs = path.join(wasmDir, "dist", "mujoco.js");
  const builtWasm = path.join(wasmDir, "dist", "mujoco.wasm");
  if (!fs.existsSync(builtJs) || !fs.existsSync(builtWasm)) {
    throw new Error(`[build-mujoco-wasm] Missing expected WASM outputs in ${path.join(wasmDir, "dist")}`);
  }

  fs.mkdirSync(outDir, { recursive: true });
  fs.copyFileSync(builtJs, outJs);
  fs.copyFileSync(builtWasm, outWasm);
  await stageComplianceAndManifest(requestedRef);
  console.log(
    `[build-mujoco-wasm] Staged mujoco.js, mujoco.wasm, LICENSE, NOTICE, and manifest.json in ${path.relative(repoRoot, outDir)}`,
  );
}

await main();
