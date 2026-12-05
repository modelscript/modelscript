// SPDX-License-Identifier: AGPL-3.0-or-later

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  findNativeWasmOpt,
  getAscOptFlags,
  getWasmOptFlag,
  resolveOptProfile,
} from "../../../scripts/build/build-language-parser.js";
import { generateCoreRuntimeFiles } from "../dist/codegen/parser/core-runtime.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const pkgDir = path.resolve(__dirname, "..");
const repoRoot = path.resolve(pkgDir, "../..");

const outCoreWasm = path.join(pkgDir, "dist", "modelscript-core.wasm");
const stagingDir = path.join(pkgDir, "build", "core-runtime");

function copyTree(srcDir, destDir, { overwrite = true } = {}) {
  if (!fs.existsSync(srcDir)) return;
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const s = path.join(srcDir, entry.name);
    const d = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyTree(s, d, { overwrite });
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
      if (overwrite || !fs.existsSync(d)) {
        fs.copyFileSync(s, d);
      }
    }
  }
}

function rewriteTsImports(content, replacer) {
  return content.replace(/(from\s+["'])([^"']+)(["'])/g, (_, pre, spec, post) => `${pre}${replacer(spec)}${post}`);
}

const RUNTIME_WASM_ROOT_MODS = new Set(["arena", "array", "string_pool", "hashmap", "dae"]);

fs.rmSync(stagingDir, { recursive: true, force: true });
fs.mkdirSync(stagingDir, { recursive: true });
fs.mkdirSync(path.dirname(outCoreWasm), { recursive: true });

// Stage monorepo AssemblyScript sources into a clean hierarchy so all relative imports resolve uniquely.
copyTree(path.join(repoRoot, "packages/runtime/src/wasm"), path.join(stagingDir, "runtime/src/wasm"));
copyTree(path.join(repoRoot, "packages/runtime/assembly"), path.join(stagingDir, "runtime/assembly"));
copyTree(path.join(pkgDir, "src/codegen/runtime"), path.join(stagingDir, "runtime/src/wasm"));
copyTree(path.join(repoRoot, "packages/simulate/assembly"), path.join(stagingDir, "simulate/assembly"));
copyTree(path.join(repoRoot, "packages/webgpu-slm/assembly"), path.join(stagingDir, "webgpu-slm/assembly"));
copyTree(path.join(repoRoot, "packages/wasm-core/assembly"), path.join(stagingDir, "wasm-core/assembly"));

// Stage consolidated domain AS kernels
copyTree(path.join(repoRoot, "packages/cad/assembly"), path.join(stagingDir, "cad/assembly"));
copyTree(path.join(repoRoot, "languages/relap5/assembly"), path.join(stagingDir, "kernels/relap5"));
const psseSavSrc = path.join(repoRoot, "languages/psse/as-gen/psse-sav-codec.ts");
if (!fs.existsSync(psseSavSrc)) {
  const tsxPath = path.resolve(repoRoot, "node_modules/.bin", process.platform === "win32" ? "tsx.cmd" : "tsx");
  execFileSync(tsxPath, [path.join(repoRoot, "languages/psse/scripts/emit-sav-codec.ts")], { stdio: "inherit" });
}
fs.mkdirSync(path.join(stagingDir, "kernels/psse"), { recursive: true });
fs.copyFileSync(psseSavSrc, path.join(stagingDir, "kernels/psse/psse-sav-codec.ts"));
copyTree(path.join(repoRoot, "languages/psse/assembly"), path.join(stagingDir, "kernels/psse/assembly"));
copyTree(path.join(repoRoot, "languages/simpack/assembly"), path.join(stagingDir, "kernels/simpack"));
copyTree(path.join(repoRoot, "languages/gensys/assembly"), path.join(stagingDir, "kernels/gensys"));
copyTree(path.join(repoRoot, "languages/sima/assembly"), path.join(stagingDir, "kernels/sima"));
copyTree(path.join(repoRoot, "languages/pscad/assembly"), path.join(stagingDir, "kernels/pscad"));
copyTree(path.join(repoRoot, "languages/spice/assembly"), path.join(stagingDir, "kernels/spice"));

const spiceCodes = [];
for (const sub of ["mna/state.ts", "mna/devices.ts", "mna/dc_op.ts", "mna/analysis.ts"]) {
  const sp = path.join(stagingDir, "kernels/spice", sub);
  if (fs.existsSync(sp)) {
    const rewritten = rewriteTsImports(fs.readFileSync(sp, "utf-8"), (spec) =>
      spec.replace("../../../../packages/wasm-core/assembly/", "../../../wasm-core/assembly/"),
    );
    fs.writeFileSync(sp, rewritten, "utf-8");
    spiceCodes.push(rewritten);
  }
}

// Stage optional SysML v2 custom hooks
const sysml2HooksSrcDir = path.join(repoRoot, "languages/sysml2/as-gen");
let includeSysml2Hooks = false;
let sysml2HooksCode = "";
if (
  fs.existsSync(path.join(sysml2HooksSrcDir, "hooks.ts")) &&
  fs.existsSync(path.join(sysml2HooksSrcDir, "hooks-dispatch.ts")) &&
  fs.existsSync(path.join(sysml2HooksSrcDir, "types.ts"))
) {
  const sysml2Stage = path.join(stagingDir, "sysml2");
  fs.mkdirSync(sysml2Stage, { recursive: true });
  for (const f of ["types.ts", "hooks.ts", "hooks-dispatch.ts"]) {
    fs.copyFileSync(path.join(sysml2HooksSrcDir, f), path.join(sysml2Stage, f));
  }
  sysml2HooksCode = fs.readFileSync(path.join(sysml2Stage, "hooks.ts"), "utf-8");
  includeSysml2Hooks = true;
}

// Stage optional Modelica custom hooks + flattener + annotation kernels
const modelicaHooksSrcDir = path.join(repoRoot, "languages/modelica/as-gen");
const modelicaAsmDir = path.join(repoRoot, "languages/modelica/assembly");
let includeModelicaHooks = false;
let includeModelicaFlattener = false;
let modelicaHooksCode = "";
let modelicaFlattenerCode = "";
const modelicaStage = path.join(stagingDir, "modelica");
if (
  fs.existsSync(path.join(modelicaHooksSrcDir, "hooks.ts")) &&
  fs.existsSync(path.join(modelicaHooksSrcDir, "hooks-dispatch.ts")) &&
  fs.existsSync(path.join(modelicaHooksSrcDir, "types.ts"))
) {
  fs.mkdirSync(modelicaStage, { recursive: true });
  for (const f of ["types.ts", "hooks.ts", "hooks-dispatch.ts"]) {
    fs.copyFileSync(path.join(modelicaHooksSrcDir, f), path.join(modelicaStage, f));
  }
  modelicaHooksCode = fs.readFileSync(path.join(modelicaStage, "hooks.ts"), "utf-8");
  includeModelicaHooks = true;
}
if (
  includeModelicaHooks &&
  fs.existsSync(path.join(modelicaStage, "types.ts")) &&
  fs.existsSync(path.join(modelicaAsmDir, "flattener.ts")) &&
  fs.existsSync(path.join(modelicaAsmDir, "annotation.ts"))
) {
  fs.mkdirSync(modelicaStage, { recursive: true });
  for (const f of ["flattener.ts", "annotation.ts"]) {
    const raw = fs.readFileSync(path.join(modelicaAsmDir, f), "utf-8");
    const rewritten = rewriteTsImports(raw, (spec) => {
      if (spec.startsWith("./")) {
        const mod = spec.slice(2);
        if (RUNTIME_WASM_ROOT_MODS.has(mod)) return `../runtime/src/wasm/${mod}`;
      }
      return spec;
    });
    fs.writeFileSync(path.join(modelicaStage, f), rewritten, "utf-8");
  }
  for (const sub of ["flattener", "annotation"]) {
    const srcSub = path.join(modelicaAsmDir, sub);
    const dstSub = path.join(modelicaStage, sub);
    if (!fs.existsSync(srcSub)) continue;
    fs.mkdirSync(dstSub, { recursive: true });
    for (const entry of fs.readdirSync(srcSub)) {
      if (!entry.endsWith(".ts") || entry.endsWith(".d.ts")) continue;
      const raw = fs.readFileSync(path.join(srcSub, entry), "utf-8");
      const rewritten = rewriteTsImports(raw, (spec) => {
        if (spec.startsWith("../")) {
          const mod = spec.slice(3);
          if (RUNTIME_WASM_ROOT_MODS.has(mod)) return `../../runtime/src/wasm/${mod}`;
        }
        return spec;
      });
      fs.writeFileSync(path.join(dstSub, entry), rewritten, "utf-8");
    }
  }
  modelicaFlattenerCode = fs.readFileSync(path.join(modelicaStage, "flattener.ts"), "utf-8");
  includeModelicaFlattener = true;
  // ModelicaFlattener is a full superset of runtime/assembly/flattener.ts; omit runtime's duplicate flattener_* re-export.
  const runtimeIndexPath = path.join(stagingDir, "runtime/assembly/index.ts");
  if (fs.existsSync(runtimeIndexPath)) {
    fs.writeFileSync(
      runtimeIndexPath,
      fs
        .readFileSync(runtimeIndexPath, "utf-8")
        .replace('export * from "./flattener";', "// flattener superseded by modelica/flattener.ts"),
      "utf-8",
    );
  }
}

const forceWriteNames = new Set([
  "runtime/core-entry.ts",
  "runtime/src/wasm/parser.ts",
  "runtime/src/wasm/types.ts",
  "runtime/src/wasm/graph.ts",
  "runtime/src/wasm/parser/lsp.ts",
]);
const files = generateCoreRuntimeFiles({
  includeWorkspaceKernels: true,
  includeSysml2Hooks,
  includeModelicaHooks,
  includeModelicaFlattener,
  sysml2HooksCode,
  modelicaHooksCode,
  modelicaFlattenerCode,
  spiceCodes,
});
for (const file of files) {
  const dest = path.join(stagingDir, file.filename);
  if (!forceWriteNames.has(file.filename) && fs.existsSync(dest)) {
    continue;
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, file.content, "utf-8");
}

const optProfile = resolveOptProfile(process.argv, process.env);
const ascPath = path.resolve(repoRoot, "node_modules/.bin", process.platform === "win32" ? "asc.cmd" : "asc");
const nativeWasmOpt = findNativeWasmOpt(process.env);
const wasmOptFlag = getWasmOptFlag(optProfile);
const entryTs = path.join(stagingDir, "runtime/core-entry.ts");

const args = [
  entryTs,
  "-o",
  outCoreWasm,
  "--exportRuntime",
  "--enable",
  "threads",
  "--enable",
  "simd",
  "--initialMemory",
  "256",
  "--maximumMemory",
  "65536",
  "--runtime",
  "minimal",
  "--disableWarning",
  "235",
  ...(nativeWasmOpt && wasmOptFlag ? [] : getAscOptFlags(optProfile)),
];

const t0 = Date.now();
execFileSync(ascPath, args, { stdio: "inherit" });
if (nativeWasmOpt && wasmOptFlag) {
  const optArgs = ["--enable-threads", "--enable-simd", wasmOptFlag, outCoreWasm, "-o", outCoreWasm];
  const res = spawnSync(nativeWasmOpt, optArgs, { stdio: "inherit" });
  if (res.status !== 0) {
    throw new Error(`wasm-opt failed with exit code ${res.status}`);
  }
}

const mod = await WebAssembly.compile(fs.readFileSync(outCoreWasm));
const expNames = new Set(WebAssembly.Module.exports(mod).map((e) => e.name));
const requiredExports = [
  "parse",
  "allocTablesBlob",
  "initTablesFromBlob",
  "initCompiler",
  "lex",
  "tgg_forward_dispatch",
  "tgg_backward_dispatch",
  "dae_createBuilder",
  "blt_compute",
  "ontology_evalBgpLeapfrog",
  "mesh_createBoxCoords",
  "slm_arena_alloc",
  "bpe_encode",
  "setActiveLanguageHooks",
  "pcb_alloc_input",
  "point_kinetics_init",
  "catenary_solve",
  "spice_alloc",
  "psout_decode",
  "kin_init",
  "contact_fastsim",
  "dyr_allocInput",
  "codec_allocInput",
];
const missing = requiredExports.filter((r) => !expNames.has(r));
if (missing.length > 0) {
  throw new Error(`modelscript-core.wasm is missing required exports: ${missing.join(", ")}`);
}

const bytes = fs.statSync(outCoreWasm).size;
console.log(
  `[dsl] Built modelscript-core.wasm (${(bytes / 1024).toFixed(1)} KB, ${expNames.size} exports, opt=${optProfile}) in ${((Date.now() - t0) / 1000).toFixed(2)}s`,
);
