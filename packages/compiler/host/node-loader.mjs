// SPDX-License-Identifier: AGPL-3.0-or-later
// Node.js ESM loader hook for .ms / .msx files and .modelscript/lock.json bare imports (zero node_modules).
import module from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const hooksSource = `
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const pkgRoot = ${JSON.stringify(path.resolve(import.meta.dirname, ".."))};
const runWasm = path.join(pkgRoot, "host", "run-wasm.mjs");
const msxWasm = path.join(pkgRoot, "dist", "msx.wasm");
const apiUrl = pathToFileURL(path.join(pkgRoot, "host", "api.mjs")).href;

function resolveExportEntry(exp, subpath) {
  if (!exp) return null;
  if (typeof exp === "string") return subpath === "." ? exp : null;
  if (exp[subpath]) {
    const val = exp[subpath];
    if (typeof val === "string") return val;
    if (typeof val === "object") return val.node || val.wasm || val.import || val.default || null;
  }
  for (const [k, v] of Object.entries(exp)) {
    const star = k.indexOf("*");
    if (star >= 0) {
      const pre = k.slice(0, star);
      const suf = k.slice(star + 1);
      if (subpath.startsWith(pre) && subpath.endsWith(suf)) {
        const cap = subpath.slice(pre.length, subpath.length - suf.length);
        const target = typeof v === "string" ? v : (v.node || v.wasm || v.import || v.default);
        if (target) return target.replace("*", cap);
      }
    }
  }
  return null;
}

function splitBare(specifier) {
  const parts = specifier.split("/");
  if (specifier.startsWith("@") && parts.length >= 2) {
    const pkg = parts[0] + "/" + parts[1];
    const sub = parts.length > 2 ? "./" + parts.slice(2).join("/") : ".";
    return [pkg, sub];
  }
  const pkg = parts[0];
  const sub = parts.length > 1 ? "./" + parts.slice(1).join("/") : ".";
  return [pkg, sub];
}

function findLockPkg(fromDir, pkgName, subpath) {
  let dir = fromDir;
  for (let i = 0; i < 16; i++) {
    const pkgPath = path.join(dir, "package.json");
    if (fs.existsSync(pkgPath)) {
      try {
        const pj = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
        if (pj.name === pkgName) {
          const rel = resolveExportEntry(pj.exports, subpath) || (subpath === "." ? pj.main : null);
          if (rel) return path.resolve(dir, rel);
        }
      } catch {}
    }
    const lockPath = path.join(dir, ".modelscript", "lock.json");
    if (fs.existsSync(lockPath)) {
      try {
        const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
        const entry = (lock.packages && lock.packages[pkgName]) || lock[pkgName];
        if (entry && entry.path) {
          const depDir = path.resolve(dir, entry.path);
          const depPkg = JSON.parse(fs.readFileSync(path.join(depDir, "package.json"), "utf8"));
          const rel = resolveExportEntry(depPkg.exports, subpath) || (subpath === "." ? depPkg.main : null);
          if (rel) return path.resolve(depDir, rel);
        }
      } catch {}
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export async function resolve(specifier, context, nextResolve) {
  if (specifier.endsWith(".ms") || specifier.endsWith(".msx")) {
    const parentDir = context.parentURL && context.parentURL.startsWith("file:")
      ? path.dirname(fileURLToPath(context.parentURL))
      : process.cwd();
    const resolved = path.resolve(parentDir, specifier);
    return { shortCircuit: true, url: pathToFileURL(resolved).href };
  }
  if (!specifier.startsWith(".") && !specifier.startsWith("/") && !specifier.startsWith("node:") && !specifier.startsWith("file:")) {
    const parentDir = context.parentURL && context.parentURL.startsWith("file:")
      ? path.dirname(fileURLToPath(context.parentURL))
      : process.cwd();
    const [pkgName, subpath] = splitBare(specifier);
    const hit = findLockPkg(parentDir, pkgName, subpath);
    if (hit) {
      return { shortCircuit: true, url: pathToFileURL(hit).href };
    }
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (url.endsWith(".ms") || url.endsWith(".msx")) {
    const filePath = fileURLToPath(url);
    const src = fs.readFileSync(filePath);
    const hash = crypto.createHash("sha256").update(src).update(filePath).digest("hex").slice(0, 16);
    const home = process.env.MODELSCRIPT_HOME || path.join(os.homedir(), ".modelscript");
    const cacheDir = path.join(home, "cache");
    fs.mkdirSync(cacheDir, { recursive: true });
    const wasmPath = path.join(cacheDir, hash + ".wasm");
    if (!fs.existsSync(wasmPath)) {
      execFileSync("node", [runWasm, msxWasm, filePath, "-o", wasmPath], { stdio: "inherit" });
    }
    const expMatches = [...src.toString("utf8").matchAll(/export\\s+(?:fn|function)\\s+([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]);
    const reexports = expMatches
      .map((name) => \`export const \${name} = (...args) => {
        const enc = new TextEncoder();
        const marshaled = args.map((a) => {
          if (typeof a !== "string" || !memory) return a;
          const bytes = enc.encode(a + "\\0");
          const prev = memory.grow(1);
          const ptr = prev * 65536;
          new Uint8Array(memory.buffer, ptr, bytes.length).set(bytes);
          return ptr;
        });
        return exports.\${name}(...marshaled);
      };\`)
      .join("\\n");
    const wrapper = \`
      import { instantiateWasm } from \${JSON.stringify(apiUrl)};
      const { exports, memory, instance } = await instantiateWasm(\${JSON.stringify(wasmPath)});
      export { exports as __wasmExports, memory as __wasmMemory, instance as __wasmInstance };
      \${reexports}
      export default exports;
    \`;
    return { shortCircuit: true, format: "module", source: wrapper };
  }
  return nextLoad(url, context);
}
`;

if (typeof module.register === "function") {
  const dataUrl = "data:text/javascript;base64," + Buffer.from(hooksSource, "utf8").toString("base64");
  module.register(dataUrl, pathToFileURL(import.meta.filename).href);
}
