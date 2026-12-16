// SPDX-License-Identifier: AGPL-3.0-or-later
// Browser runtime for <script type="text/modelscript"> tags.
// Compiles inline or `src="..."` ModelScript using msx.wasm and executes with DOM + VFS host bindings.

import { createMediaHostImports } from "./media-bridge.mjs";
import { createWebGpuImports } from "./wgpu-bridge.mjs";

const DEFAULT_MSX_WASM_URL = new URL("../dist/msx.wasm", import.meta.url).href;

let cachedCompilerBytes = null;
const domNodes = [null]; // handle 0 reserved

function allocNode(node) {
  domNodes.push(node);
  return domNodes.length - 1;
}

function parseImportMap() {
  const map = {};
  for (const el of document.querySelectorAll('script[type="importmap"]')) {
    try {
      const json = JSON.parse(el.textContent || "{}");
      if (json.imports && typeof json.imports === "object") {
        Object.assign(map, json.imports);
      }
    } catch {}
  }
  return map;
}

async function prefetchImports(entryUrl, entrySource, vfs, importMap, seen = new Set()) {
  if (seen.has(entryUrl)) return;
  seen.add(entryUrl);
  let rewrittenSource = entrySource;
  for (const [bare, mappedUrl] of Object.entries(importMap)) {
    const noExt = mappedUrl.replace(/\.(ms|msx)$/, "");
    rewrittenSource = rewrittenSource.split(`"${bare}"`).join(`"${noExt}"`).split(`'${bare}'`).join(`'${noExt}'`);
  }
  vfs.set(entryUrl, new TextEncoder().encode(rewrittenSource));

  const importRe = /^\s*import\s+(?:\{[^}]*\}\s+from\s+)?["']([^"']+)["']/gm;
  let m;
  while ((m = importRe.exec(entrySource)) !== null) {
    const spec = m[1];
    let targetUrl = null;
    if (spec.startsWith("./") || spec.startsWith("../") || spec.startsWith("/")) {
      const base = new URL(entryUrl, window.location.href);
      const withExt = spec.endsWith(".ms") || spec.endsWith(".msx") ? spec : `${spec}.ms`;
      targetUrl = new URL(withExt, base).pathname;
    } else if (importMap[spec]) {
      targetUrl = importMap[spec];
    }
    if (targetUrl && !seen.has(targetUrl)) {
      try {
        const res = await fetch(targetUrl);
        if (res.ok) {
          const text = await res.text();
          await prefetchImports(targetUrl, text, vfs, importMap, seen);
        }
      } catch {}
    }
  }
}

async function getCompilerBytes(wasmUrl) {
  if (!cachedCompilerBytes) {
    const res = await fetch(wasmUrl || DEFAULT_MSX_WASM_URL);
    if (!res.ok) throw new Error(`Failed to fetch msx.wasm: ${res.status}`);
    cachedCompilerBytes = await res.arrayBuffer();
  }
  return cachedCompilerBytes;
}

function makeEnv(getMem, getTable, vfs, args, outTargetEl) {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();

  const readUtf8 = (ptr, len) => {
    const m = getMem();
    return decoder.decode(new Uint8Array(m.buffer, ptr >>> 0, len >>> 0));
  };

  const writeBytes = (ptr, bytes, maxLen) => {
    const m = getMem();
    const n = Math.min(bytes.length, maxLen >>> 0);
    new Uint8Array(m.buffer, ptr >>> 0, n).set(bytes.subarray(0, n));
    return n;
  };

  return {
    host_print(ptr, len) {
      const text = readUtf8(ptr, len);
      if (outTargetEl) {
        outTargetEl.textContent += text;
      } else {
        console.log(text);
      }
    },
    host_eprint(ptr, len) {
      console.error(readUtf8(ptr, len));
    },
    host_read_file(pathPtr, pathLen, outPtr, maxLen) {
      const key = readUtf8(pathPtr, pathLen);
      const data = vfs.get(key) || vfs.get("/" + key.replace(/^\.\//, ""));
      if (!data) return -1;
      if (data.length > maxLen >>> 0) return -2;
      return writeBytes(outPtr, data, maxLen);
    },
    host_write_file(pathPtr, pathLen, dataPtr, dataLen) {
      const key = readUtf8(pathPtr, pathLen);
      const m = getMem();
      const copy = new Uint8Array(m.buffer, dataPtr >>> 0, dataLen >>> 0).slice();
      vfs.set(key, copy);
      return 0;
    },
    host_list_dir: () => -1,
    host_exec: () => -1,
    host_arg_count: () => args.length,
    host_arg_get(idx, outPtr, maxLen) {
      if (idx < 0 || idx >= args.length) return -1;
      return writeBytes(outPtr, encoder.encode(args[idx]), maxLen);
    },
    host_exit(code) {
      if ((code | 0) !== 0) throw new Error(`ModelScript exited with code ${code | 0}`);
    },
    host_thread_id: () => 0,
    host_thread_spawn: () => -1,
    host_http_post: () => -1,
    // DOM host bindings for <script type="text/modelscript"> & JSX runtime
    dom_query(selPtr, selLen) {
      const el = document.querySelector(readUtf8(selPtr, selLen));
      return el ? allocNode(el) : 0;
    },
    dom_create_elem(tagPtr, tagLen) {
      return allocNode(document.createElement(readUtf8(tagPtr, tagLen)));
    },
    dom_create_text(txtPtr, txtLen) {
      return allocNode(document.createTextNode(readUtf8(txtPtr, txtLen)));
    },
    dom_set_attr(handle, kPtr, kLen, vPtr, vLen) {
      const el = domNodes[handle];
      if (el && el.setAttribute) el.setAttribute(readUtf8(kPtr, kLen), readUtf8(vPtr, vLen));
    },
    dom_append(parentHandle, childHandle) {
      const p = domNodes[parentHandle];
      const c = domNodes[childHandle];
      if (p && c) p.appendChild(c);
    },
    dom_on(handle, evPtr, evLen, fnIdx) {
      const el = domNodes[handle];
      const tbl = getTable ? getTable() : null;
      if (el && tbl) {
        const fn = tbl.get(fnIdx | 0);
        if (typeof fn === "function") {
          el.addEventListener(readUtf8(evPtr, evLen), () => fn());
        }
      }
    },
    abort(_m, _f, line, col) {
      throw new Error(`ModelScript WASM abort at ${line}:${col}`);
    },
  };
}

export async function runModelScriptElement(scriptEl, opts = {}) {
  const srcAttr = scriptEl.getAttribute("src");
  const entryPath = srcAttr
    ? new URL(srcAttr, window.location.href).pathname
    : `/__inline_${Math.random().toString(36).slice(2)}.ms`;
  const source = srcAttr ? await (await fetch(srcAttr)).text() : scriptEl.textContent || "";

  const targetSel = scriptEl.getAttribute("data-target");
  const outTargetEl = targetSel ? document.querySelector(targetSel) : null;
  const canvasSel = scriptEl.getAttribute("data-canvas");
  const canvasEl = canvasSel ? document.querySelector(canvasSel) : document.querySelector("canvas");

  const vfs = new Map();
  const importMap = parseImportMap();
  await prefetchImports(entryPath, source, vfs, importMap);

  const outPath = "/__out.wasm";
  const compilerBytes = await getCompilerBytes(opts.wasmUrl || window.MODELSCRIPT_WASM_URL);
  let compilerMem = null;
  const compilerEnv = makeEnv(
    () => compilerMem,
    () => null,
    vfs,
    [entryPath, "-o", outPath],
    null,
  );
  const { instance: compilerInst } = await WebAssembly.instantiate(compilerBytes, { env: compilerEnv });
  compilerMem = compilerInst.exports.memory;
  if (typeof compilerInst.exports._start === "function") {
    compilerInst.exports._start();
  } else if (typeof compilerInst.exports.main === "function") {
    compilerInst.exports.main();
  }

  const programBytes = vfs.get(outPath);
  if (!programBytes) throw new Error("ModelScript compilation produced no WASM output");

  let progMem = null;
  let progTable = null;
  const progEnv = makeEnv(
    () => progMem,
    () => progTable,
    vfs,
    [],
    outTargetEl,
  );
  const wgpuEnv = createWebGpuImports(() => progMem, canvasEl);
  const mediaEnv = createMediaHostImports(() => progMem, canvasEl);
  const { instance: progInst } = await WebAssembly.instantiate(programBytes, {
    env: { ...wgpuEnv, ...mediaEnv, ...progEnv },
    wgpu: wgpuEnv,
    media: mediaEnv,
  });
  progMem = progInst.exports.memory;
  progTable = progInst.exports.__indirect_function_table || progInst.exports.table || null;
  if (typeof progInst.exports._start === "function") {
    progInst.exports._start();
  } else if (typeof progInst.exports.main === "function") {
    progInst.exports.main();
  }
  return progInst;
}

export async function runAllModelScripts() {
  const tags = Array.from(document.querySelectorAll('script[type="text/modelscript"]'));
  for (const tag of tags) {
    if (!tag.dataset.msExecuted) {
      tag.dataset.msExecuted = "1";
      await runModelScriptElement(tag);
    }
  }
}

if (typeof window !== "undefined" && typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => {
      runAllModelScripts();
    });
  } else {
    runAllModelScripts();
  }
}
