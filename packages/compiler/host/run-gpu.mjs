#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

// --- WGSL Lexer ---

function tokenizeWgsl(src) {
  const tokens = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++;
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      i += 2;
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      i += 2;
      let depth = 1;
      while (i < n && depth > 0) {
        if (src[i] === "/" && src[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (src[i] === "*" && src[i + 1] === "/") {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      continue;
    }
    // Number literal
    if ((ch >= "0" && ch <= "9") || (ch === "." && src[i + 1] >= "0" && src[i + 1] <= "9")) {
      const start = i;
      if (ch === "0" && (src[i + 1] === "x" || src[i + 1] === "X")) {
        i += 2;
        while (i < n && /[0-9a-fA-F]/.test(src[i])) i++;
        let suffix = "";
        if (src[i] === "u" || src[i] === "i") {
          suffix = src[i];
          i++;
        }
        tokens.push({ kind: "num", raw: src.slice(start, i), isFloat: false, suffix });
        continue;
      }
      let isFloat = false;
      while (i < n && src[i] >= "0" && src[i] <= "9") i++;
      if (src[i] === ".") {
        isFloat = true;
        i++;
        while (i < n && src[i] >= "0" && src[i] <= "9") i++;
      }
      if (src[i] === "e" || src[i] === "E") {
        isFloat = true;
        i++;
        if (src[i] === "+" || src[i] === "-") i++;
        while (i < n && src[i] >= "0" && src[i] <= "9") i++;
      }
      let suffix = "";
      if (src[i] === "f" || src[i] === "h") {
        isFloat = true;
        suffix = src[i];
        i++;
      } else if (!isFloat && (src[i] === "u" || src[i] === "i")) {
        suffix = src[i];
        i++;
      }
      tokens.push({ kind: "num", raw: src.slice(start, i), isFloat, suffix });
      continue;
    }
    // Identifier / Keyword
    if ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_") {
      const start = i;
      i++;
      while (
        i < n &&
        ((src[i] >= "a" && src[i] <= "z") ||
          (src[i] >= "A" && src[i] <= "Z") ||
          (src[i] >= "0" && src[i] <= "9") ||
          src[i] === "_")
      ) {
        i++;
      }
      tokens.push({ kind: "id", value: src.slice(start, i) });
      continue;
    }
    // 3-char ops
    const three = src.slice(i, i + 3);
    if (three === "<<=" || three === ">>=") {
      tokens.push({ kind: "op", value: three });
      i += 3;
      continue;
    }
    // 2-char ops
    const two = src.slice(i, i + 2);
    if (
      two === "->" ||
      two === "<=" ||
      two === ">=" ||
      two === "==" ||
      two === "!=" ||
      two === "&&" ||
      two === "||" ||
      two === "<<" ||
      two === ">>" ||
      two === "+=" ||
      two === "-=" ||
      two === "*=" ||
      two === "/=" ||
      two === "%=" ||
      two === "&=" ||
      two === "|=" ||
      two === "^=" ||
      two === "++" ||
      two === "--"
    ) {
      tokens.push({ kind: "op", value: two });
      i += 2;
      continue;
    }
    tokens.push({ kind: "op", value: ch });
    i++;
  }
  tokens.push({ kind: "eof", value: "" });
  return tokens;
}

// --- WGSL Parser ---

function parseWgslProgram(src) {
  const tokens = tokenizeWgsl(src);
  let pos = 0;
  const peek = (off = 0) => tokens[pos + off] || tokens[tokens.length - 1];
  const next = () => tokens[pos++];
  const match = (val) => {
    const t = peek();
    if ((t.kind === "op" || t.kind === "id") && t.value === val) {
      pos++;
      return true;
    }
    return false;
  };
  const expect = (val) => {
    if (!match(val)) {
      const t = peek();
      throw new Error(`WGSL parse error: expected '${val}', got '${t.value || t.raw || t.kind}' at token ${pos}`);
    }
  };

  function parseType() {
    const t = next();
    const name = t.value;
    if (match("<")) {
      const params = [];
      while (!match(">") && peek().kind !== "eof") {
        if (peek().kind === "num") {
          params.push({ kind: "const", value: parseInt(next().raw, 10) });
        } else if (
          peek().kind === "id" &&
          (peek().value === "read" || peek().value === "write" || peek().value === "read_write")
        ) {
          params.push({ kind: "access", value: next().value });
        } else {
          params.push(parseType());
        }
        if (!match(",")) {
          expect(">");
          break;
        }
      }
      return { name, params };
    }
    return { name, params: [] };
  }

  function parseAttributes() {
    const attrs = [];
    while (match("@")) {
      const name = next().value;
      const args = [];
      if (match("(")) {
        while (!match(")") && peek().kind !== "eof") {
          args.push(parseExpr());
          if (!match(",")) {
            expect(")");
            break;
          }
        }
      }
      attrs.push({ name, args });
    }
    return attrs;
  }

  function skipGenericArgsIfTypeCall() {
    if (peek().value !== "<") return null;
    const saved = pos;
    try {
      pos++; // skip '<'
      const params = [];
      while (peek().value !== ">" && peek().kind !== "eof") {
        if (peek().kind === "num") {
          params.push({ kind: "const", value: parseInt(next().raw, 10) });
        } else {
          params.push(parseType());
        }
        if (!match(",")) break;
      }
      if (!match(">") || peek().value !== "(") {
        pos = saved;
        return null;
      }
      return params;
    } catch {
      pos = saved;
      return null;
    }
  }

  function parsePrimary() {
    const t = peek();
    if (t.kind === "num") {
      next();
      if (t.isFloat) {
        return { kind: "lit", litType: "f32", value: Math.fround(parseFloat(t.raw)) };
      }
      const val =
        t.raw.startsWith("0x") || t.raw.startsWith("0X")
          ? parseInt(t.raw.replace(/[ui]$/, ""), 16)
          : parseInt(t.raw.replace(/[ui]$/, ""), 10);
      if (t.suffix === "u") {
        return { kind: "lit", litType: "u32", value: val >>> 0 };
      }
      return { kind: "lit", litType: "i32", value: val | 0 };
    }
    if (t.kind === "id" && (t.value === "true" || t.value === "false")) {
      next();
      return { kind: "lit", litType: "bool", value: t.value === "true" };
    }
    if (t.kind === "id") {
      next();
      const name = t.value;
      const typeArgs = skipGenericArgsIfTypeCall();
      if (match("(")) {
        const args = [];
        while (!match(")") && peek().kind !== "eof") {
          args.push(parseExpr());
          if (!match(",")) {
            expect(")");
            break;
          }
        }
        return { kind: "call", name, typeArgs, args };
      }
      return { kind: "ident", name };
    }
    if (match("(")) {
      const e = parseExpr();
      expect(")");
      return e;
    }
    throw new Error(`WGSL parse error: unexpected token '${t.value || t.raw || t.kind}' at token ${pos}`);
  }

  function parsePostfix() {
    let expr = parsePrimary();
    while (true) {
      if (match(".")) {
        const prop = next().value;
        expr = { kind: "member", object: expr, prop };
      } else if (match("[")) {
        const index = parseExpr();
        expect("]");
        expr = { kind: "index", object: expr, index };
      } else {
        break;
      }
    }
    return expr;
  }

  function parseUnary() {
    if (match("-")) return { kind: "unary", op: "-", expr: parseUnary() };
    if (match("!")) return { kind: "unary", op: "!", expr: parseUnary() };
    if (match("~")) return { kind: "unary", op: "~", expr: parseUnary() };
    if (match("&")) return { kind: "addr", expr: parseUnary() };
    if (match("*")) return { kind: "deref", expr: parseUnary() };
    return parsePostfix();
  }

  const BIN_PREC = {
    "||": 1,
    "&&": 2,
    "|": 3,
    "^": 4,
    "&": 5,
    "==": 6,
    "!=": 6,
    "<": 7,
    "<=": 7,
    ">": 7,
    ">=": 7,
    "<<": 8,
    ">>": 8,
    "+": 9,
    "-": 9,
    "*": 10,
    "/": 10,
    "%": 10,
  };

  function parseBinary(minPrec = 1) {
    let left = parseUnary();
    while (true) {
      const op = peek().value;
      const prec = BIN_PREC[op];
      if (!prec || prec < minPrec) break;
      next();
      const right = parseBinary(prec + 1);
      left = { kind: "binary", op, left, right };
    }
    return left;
  }

  const ASSIGN_OPS = new Set(["=", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "<<=", ">>="]);

  function parseExpr() {
    const left = parseBinary(1);
    const op = peek().value;
    if (ASSIGN_OPS.has(op)) {
      next();
      const right = parseExpr();
      return { kind: "assign", op, left, right };
    }
    return left;
  }

  function parseBlock() {
    expect("{");
    const stmts = [];
    while (!match("}") && peek().kind !== "eof") {
      stmts.push(parseStmt());
    }
    return { kind: "block", stmts };
  }

  function parseVarDecl(allowNoSemi = false) {
    const declKind = next().value; // var or let
    const name = next().value;
    let varType = null;
    if (match(":")) {
      varType = parseType();
    }
    let init = null;
    if (match("=")) {
      init = parseExpr();
    }
    if (!allowNoSemi) expect(";");
    return { kind: "var", declKind, name, varType, init };
  }

  function parseForInitOrStep(isInit) {
    if (peek().value === ";" || peek().value === ")") return null;
    if (isInit && (peek().value === "var" || peek().value === "let")) {
      return parseVarDecl(true);
    }
    return parseExpr();
  }

  function parseStmt() {
    if (peek().value === ";") {
      next();
      return { kind: "empty" };
    }
    if (peek().value === "{") return parseBlock();
    if (peek().value === "var" || peek().value === "let") return parseVarDecl(false);
    if (match("return")) {
      let expr = null;
      if (peek().value !== ";") expr = parseExpr();
      expect(";");
      return { kind: "return", expr };
    }
    if (match("break")) {
      expect(";");
      return { kind: "break" };
    }
    if (match("continue")) {
      expect(";");
      return { kind: "continue" };
    }
    if (match("if")) {
      const hasParen = match("(");
      const cond = parseExpr();
      if (hasParen) expect(")");
      const thenBranch = parseBlock();
      let elseBranch = null;
      if (match("else")) {
        if (peek().value === "if") elseBranch = parseStmt();
        else elseBranch = parseBlock();
      }
      return { kind: "if", cond, thenBranch, elseBranch };
    }
    if (match("while")) {
      const hasParen = match("(");
      const cond = parseExpr();
      if (hasParen) expect(")");
      const body = parseBlock();
      return { kind: "while", cond, body };
    }
    if (match("for")) {
      expect("(");
      const init = parseForInitOrStep(true);
      expect(";");
      const cond = parseForInitOrStep(false);
      expect(";");
      const step = parseForInitOrStep(false);
      expect(")");
      const body = parseBlock();
      return { kind: "for", init, cond, step, body };
    }
    if (match("loop")) {
      const body = parseBlock();
      return { kind: "loop", body };
    }
    if (match("switch")) {
      const hasParen = match("(");
      const disc = parseExpr();
      if (hasParen) expect(")");
      expect("{");
      const cases = [];
      let defaultCase = null;
      while (!match("}") && peek().kind !== "eof") {
        if (match("case")) {
          const selectors = [];
          while (peek().value !== ":" && peek().value !== "{" && peek().kind !== "eof") {
            selectors.push(parseExpr());
            match(",");
          }
          match(":");
          const body = parseBlock();
          cases.push({ selectors, body });
        } else if (match("default")) {
          match(":");
          defaultCase = parseBlock();
        } else {
          throw new Error(`WGSL switch parse error near '${peek().value}'`);
        }
      }
      return { kind: "switch", disc, cases, defaultCase };
    }
    const expr = parseExpr();
    expect(";");
    return { kind: "expr", expr };
  }

  const prog = {
    enables: [],
    structs: new Map(),
    consts: [],
    storageVars: [],
    workgroupVars: [],
    privateVars: [],
    functions: new Map(),
    computeEntry: null,
  };

  while (peek().kind !== "eof") {
    if (match("enable")) {
      while (!match(";") && peek().kind !== "eof") {
        prog.enables.push(next().value);
        match(",");
      }
      continue;
    }
    const attrs = parseAttributes();
    if (match("struct")) {
      const name = next().value;
      expect("{");
      const fields = [];
      while (!match("}") && peek().kind !== "eof") {
        const fname = next().value;
        expect(":");
        const ftype = parseType();
        fields.push({ name: fname, type: ftype });
        match(",");
      }
      match(";");
      prog.structs.set(name, fields);
      continue;
    }
    if (match("const")) {
      const name = next().value;
      let constType = null;
      if (match(":")) constType = parseType();
      expect("=");
      const init = parseExpr();
      expect(";");
      prog.consts.push({ name, type: constType, init });
      continue;
    }
    if (match("var")) {
      let addrSpace = "private";
      if (match("<")) {
        addrSpace = next().value;
        if (match(",")) next(); // read_write / read
        expect(">");
      }
      const name = next().value;
      expect(":");
      const varType = parseType();
      let init = null;
      if (match("=")) init = parseExpr();
      expect(";");
      if (addrSpace === "storage") {
        let group = 0;
        let binding = 0;
        for (const a of attrs) {
          if (a.name === "group" && a.args[0]?.kind === "lit") group = a.args[0].value;
          if (a.name === "binding" && a.args[0]?.kind === "lit") binding = a.args[0].value;
        }
        prog.storageVars.push({ name, group, binding, varType });
      } else if (addrSpace === "workgroup") {
        prog.workgroupVars.push({ name, varType });
      } else {
        prog.privateVars.push({ name, varType, init });
      }
      continue;
    }
    if (match("fn")) {
      const name = next().value;
      expect("(");
      const params = [];
      while (!match(")") && peek().kind !== "eof") {
        const pAttrs = parseAttributes();
        const pName = next().value;
        expect(":");
        const pType = parseType();
        params.push({ name: pName, type: pType, attrs: pAttrs });
        if (!match(",")) {
          expect(")");
          break;
        }
      }
      let retType = null;
      if (match("->")) {
        retType = parseType();
      }
      const body = parseBlock();
      const fnDef = { name, params, retType, body, attrs };
      prog.functions.set(name, fnDef);
      if (attrs.some((a) => a.name === "compute")) {
        prog.computeEntry = fnDef;
      }
      continue;
    }
    throw new Error(`WGSL top-level parse error at token '${peek().value || peek().raw || peek().kind}'`);
  }

  return prog;
}

// --- Type helpers & Buffer Allocation ---

function elemTypeOfStorage(varType) {
  if (!varType) return "f32";
  if (varType.name === "array" && varType.params.length > 0) {
    const inner = varType.params[0];
    if (inner.name === "atomic" && inner.params.length > 0) return inner.params[0].name;
    return inner.name;
  }
  return varType.name;
}

function defaultTypedArray(elemType, len) {
  if (elemType === "i32") return new Int32Array(len);
  if (elemType === "u32") return new Uint32Array(len);
  return new Float32Array(len);
}

function coerceBuffer(val, elemType, defaultLen) {
  if (val == null) return defaultTypedArray(elemType, defaultLen);
  if (elemType === "i32") {
    if (val instanceof Int32Array) return val;
    return Int32Array.from(val);
  }
  if (elemType === "u32") {
    if (val instanceof Uint32Array) return val;
    return Uint32Array.from(val);
  }
  if (val instanceof Float32Array) return val;
  return Float32Array.from(val);
}

function getWorkgroupSizeFromProgram(prog, overrideWgSize) {
  if (overrideWgSize != null) return Math.max(1, overrideWgSize | 0);
  if (prog.computeEntry) {
    const wgAttr = prog.computeEntry.attrs.find((a) => a.name === "workgroup_size");
    if (wgAttr && wgAttr.args.length > 0 && wgAttr.args[0].kind === "lit") {
      const x = wgAttr.args[0].value | 0;
      const y = wgAttr.args[1]?.kind === "lit" ? wgAttr.args[1].value | 0 : 1;
      const z = wgAttr.args[2]?.kind === "lit" ? wgAttr.args[2].value | 0 : 1;
      return Math.max(1, x * y * z);
    }
  }
  return 64;
}

function prepareBuffers(prog, workgroups, wgSize, inputBuffers) {
  const defaultLen = Math.max(256, workgroups * wgSize);
  const byName = {};
  const byBinding = {};
  const meta = [];
  for (const sv of prog.storageVars) {
    const elemType = elemTypeOfStorage(sv.varType);
    let raw = null;
    if (Array.isArray(inputBuffers)) {
      raw = inputBuffers[sv.binding];
    } else if (inputBuffers && typeof inputBuffers === "object") {
      if (Object.prototype.hasOwnProperty.call(inputBuffers, sv.name)) raw = inputBuffers[sv.name];
      else if (Object.prototype.hasOwnProperty.call(inputBuffers, String(sv.binding)))
        raw = inputBuffers[String(sv.binding)];
    }
    const arr = coerceBuffer(raw, elemType, defaultLen);
    byName[sv.name] = arr;
    byBinding[sv.binding] = arr;
    meta.push({ ...sv, elemType, arr });
  }
  return { byName, byBinding, meta };
}

// --- WebGPU Path (if available) ---

async function tryWebGpuDispatch(wgsl, prog, workgroups, wgSize, subgroupSize, prepared) {
  let gpu = globalThis.navigator?.gpu;
  if (!gpu) {
    try {
      const wgpu = await import("webgpu");
      gpu = wgpu.default?.gpu || wgpu.gpu || null;
    } catch {
      gpu = null;
    }
  }
  if (!gpu) return null;

  let adapter = null;
  let device = null;
  try {
    adapter = await gpu.requestAdapter();
    if (!adapter) return null;
    const needsSubgroups = prog.enables.includes("subgroups");
    const requiredFeatures = [];
    if (needsSubgroups) {
      if (!adapter.features?.has("subgroups")) return null;
      requiredFeatures.push("subgroups");
    }
    device = await adapter.requestDevice({ requiredFeatures });
    const shaderModule = device.createShaderModule({ code: wgsl });
    if (typeof shaderModule.getCompilationInfo === "function") {
      const info = await shaderModule.getCompilationInfo();
      if (info.messages.some((m) => m.type === "error")) return null;
    }
    const entryName = prog.computeEntry ? prog.computeEntry.name : "main";
    const pipeline = device.createComputePipeline({
      layout: "auto",
      compute: { module: shaderModule, entryPoint: entryName },
    });

    const gpuBufs = new Map();
    const readbacks = [];
    const byGroup = new Map();
    for (const m of prepared.meta) {
      const GPUBufferUsage = globalThis.GPUBufferUsage || {
        STORAGE: 0x0080,
        COPY_SRC: 0x0004,
        COPY_DST: 0x0008,
        MAP_READ: 0x0001,
      };
      const byteSize = Math.max(4, m.arr.byteLength);
      const buf = device.createBuffer({
        size: byteSize,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
      });
      device.queue.writeBuffer(buf, 0, m.arr);
      gpuBufs.set(m, buf);
      if (!byGroup.has(m.group)) byGroup.set(m.group, []);
      byGroup.get(m.group).push({ binding: m.binding, resource: { buffer: buf } });
    }

    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    for (const [grp, entries] of byGroup.entries()) {
      const bg = device.createBindGroup({ layout: pipeline.getBindGroupLayout(grp), entries });
      pass.setBindGroup(grp, bg);
    }
    pass.dispatchWorkgroups(workgroups, 1, 1);
    pass.end();

    const GPUBufferUsage = globalThis.GPUBufferUsage || { COPY_DST: 0x0008, MAP_READ: 0x0001 };
    const GPUMapMode = globalThis.GPUMapMode || { READ: 0x0001 };
    for (const m of prepared.meta) {
      const staging = device.createBuffer({
        size: Math.max(4, m.arr.byteLength),
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      encoder.copyBufferToBuffer(gpuBufs.get(m), 0, staging, 0, Math.max(4, m.arr.byteLength));
      readbacks.push({ meta: m, staging });
    }

    device.queue.submit([encoder.finish()]);
    for (const rb of readbacks) {
      await rb.staging.mapAsync(GPUMapMode.READ);
      const mapped = rb.staging.getMappedRange();
      const Ctor = rb.meta.arr.constructor;
      rb.meta.arr.set(new Ctor(mapped.slice(0)));
      rb.staging.unmap();
    }
    return {
      backend: "webgpu",
      workgroups,
      wgSize,
      subgroupSize,
      entry: entryName,
      buffers: prepared.byName,
      byBinding: prepared.byBinding,
    };
  } catch {
    return null;
  } finally {
    device?.destroy?.();
  }
}

// --- Deterministic CPU SIMT Compute Executor ---

function scalarKindFromType(t) {
  if (!t) return "i32";
  if (typeof t === "string") return t;
  if (t.name === "f32" || t.name === "f16") return "f32";
  if (t.name === "u32") return "u32";
  if (t.name === "bool") return "bool";
  if (t.name === "i32") return "i32";
  return t.name;
}

function defaultValForType(t, structs) {
  if (!t) return 0;
  if (t.name === "bool") return false;
  if (t.name === "f32" || t.name === "f16") return 0.0;
  if (t.name === "i32" || t.name === "u32") return 0;
  if (t.name === "vec2") return { x: 0, y: 0 };
  if (t.name === "vec3") return { x: 0, y: 0, z: 0 };
  if (t.name === "vec4") return { x: 0, y: 0, z: 0, w: 0 };
  if (t.name === "array") {
    const elemT = t.params[0];
    const len = t.params[1]?.kind === "const" ? t.params[1].value : 1;
    const ek = scalarKindFromType(elemT);
    if (ek === "f32") return new Float32Array(len);
    if (ek === "u32") return new Uint32Array(len);
    if (ek === "i32") return new Int32Array(len);
    return Array.from({ length: len }, () => defaultValForType(elemT, structs));
  }
  if (structs.has(t.name)) {
    const obj = {};
    for (const f of structs.get(t.name)) obj[f.name] = defaultValForType(f.type, structs);
    return obj;
  }
  return 0;
}

function castScalar(val, targetType) {
  if (targetType === "f32") return Math.fround(Number(val));
  if (targetType === "u32") return Number(val) >>> 0;
  if (targetType === "i32") return Number(val) | 0;
  if (targetType === "bool") return Boolean(val);
  return val;
}

function runCpuSimt(prog, workgroups, wgSize, subgroupSize, prepared) {
  const entry = prog.computeEntry;
  if (!entry) throw new Error("WGSL shader does not contain a @compute entry point");

  const storageMap = new Map();
  for (const m of prepared.meta) {
    storageMap.set(m.name, m);
  }

  const constMap = new Map();
  const wgTemplates = prog.workgroupVars;

  function makeEnv(parent = null) {
    return { vars: new Map(), types: new Map(), parent };
  }

  function lookupVar(env, name) {
    let cur = env;
    while (cur) {
      if (cur.vars.has(name)) return { env: cur, val: cur.vars.get(name), type: cur.types.get(name) };
      cur = cur.parent;
    }
    return null;
  }

  function inferExprType(expr, env) {
    if (!expr) return "i32";
    if (expr.kind === "lit") return expr.litType;
    if (expr.kind === "ident") {
      const found = lookupVar(env, expr.name);
      if (found && found.type) return found.type;
      if (constMap.has(expr.name)) return constMap.get(expr.name).type;
      return "i32";
    }
    if (expr.kind === "member") {
      if (
        expr.object.kind === "ident" &&
        (expr.object.name === "gid" ||
          expr.object.name === "wid" ||
          expr.object.name === "lid" ||
          expr.object.name === "_ms_gid" ||
          expr.object.name === "_ms_wid" ||
          expr.object.name === "_ms_lid")
      ) {
        return "u32";
      }
      if (expr.prop === "old_value") return "i32";
      if (expr.prop === "exchanged") return "bool";
      return "u32";
    }
    if (expr.kind === "index") {
      if (expr.object.kind === "ident" && storageMap.has(expr.object.name)) {
        return storageMap.get(expr.object.name).elemType;
      }
      if (expr.object.kind === "ident") {
        const found = lookupVar(env, expr.object.name);
        if (found?.val instanceof Float32Array) return "f32";
        if (found?.val instanceof Int32Array) return "i32";
        if (found?.val instanceof Uint32Array) return "u32";
      }
      return "f32";
    }
    if (expr.kind === "call") {
      if (expr.name === "f32" || expr.name === "subgroupAdd" || expr.name === "subgroupShuffle") return "f32";
      if (expr.name === "u32") return "u32";
      if (expr.name === "i32" || expr.name === "atomicLoad" || expr.name === "atomicAdd") return "i32";
      if (expr.name === "bool") return "bool";
      if (expr.name === "select") return inferExprType(expr.args[1], env);
      const fn = prog.functions.get(expr.name);
      if (fn && fn.retType) return scalarKindFromType(fn.retType);
      return "i32";
    }
    if (expr.kind === "unary") return inferExprType(expr.expr, env);
    if (expr.kind === "binary") {
      if (["==", "!=", "<", "<=", ">", ">=", "&&", "||"].includes(expr.op)) return "bool";
      const lt = inferExprType(expr.left, env);
      const rt = inferExprType(expr.right, env);
      if (lt === "f32" || rt === "f32") return "f32";
      if (lt === "u32" || rt === "u32") return "u32";
      return "i32";
    }
    return "i32";
  }

  function applyBinary(op, l, r, lt, rt) {
    const isFloat = lt === "f32" || rt === "f32";
    const isUnsigned = !isFloat && (lt === "u32" || rt === "u32");
    if (op === "==") return l === r;
    if (op === "!=") return l !== r;
    if (op === "<") return l < r;
    if (op === "<=") return l <= r;
    if (op === ">") return l > r;
    if (op === ">=") return l >= r;
    if (op === "&&") return Boolean(l) && Boolean(r);
    if (op === "||") return Boolean(l) || Boolean(r);
    if (isFloat) {
      const a = Number(l);
      const b = Number(r);
      if (op === "+") return Math.fround(a + b);
      if (op === "-") return Math.fround(a - b);
      if (op === "*") return Math.fround(a * b);
      if (op === "/") return Math.fround(a / b);
      if (op === "%") return Math.fround(a % b);
    }
    const a = isUnsigned ? l >>> 0 : l | 0;
    const b = isUnsigned ? r >>> 0 : r | 0;
    let res = 0;
    if (op === "+") res = a + b;
    else if (op === "-") res = a - b;
    else if (op === "*") res = Math.imul(a, b);
    else if (op === "/") res = b === 0 ? 0 : Math.trunc(a / b);
    else if (op === "%") res = b === 0 ? 0 : a % b;
    else if (op === "&") res = a & b;
    else if (op === "|") res = a | b;
    else if (op === "^") res = a ^ b;
    else if (op === "<<") res = a << (b & 31);
    else if (op === ">>") res = isUnsigned ? a >>> (b & 31) : a >> (b & 31);
    return isUnsigned ? res >>> 0 : res | 0;
  }

  // Evaluate top-level constants once
  const rootConstEnv = makeEnv(null);
  function evalConstExpr(e) {
    if (!e) return 0;
    if (e.kind === "lit") return e.value;
    if (e.kind === "ident") return constMap.get(e.name)?.value ?? 0;
    if (e.kind === "unary") {
      const v = evalConstExpr(e.expr);
      if (e.op === "-") return -v;
      if (e.op === "!") return !v;
      if (e.op === "~") return ~v;
      return v;
    }
    if (e.kind === "binary") {
      return applyBinary(
        e.op,
        evalConstExpr(e.left),
        evalConstExpr(e.right),
        inferExprType(e.left, rootConstEnv),
        inferExprType(e.right, rootConstEnv),
      );
    }
    return 0;
  }
  for (const c of prog.consts) {
    const val = evalConstExpr(c.init);
    const ty = c.type ? scalarKindFromType(c.type) : inferExprType(c.init, rootConstEnv);
    constMap.set(c.name, { value: castScalar(val, ty), type: ty });
  }

  function* evalAddr(expr, env) {
    if (expr.kind === "addr") return yield* evalAddr(expr.expr, env);
    if (expr.kind === "index") {
      const idx = (yield* evalExpr(expr.index, env)) | 0;
      if (expr.object.kind === "ident") {
        const name = expr.object.name;
        if (storageMap.has(name)) {
          return { arr: storageMap.get(name).arr, idx, elemType: storageMap.get(name).elemType };
        }
        const found = lookupVar(env, name);
        if (found) return { arr: found.val, idx, elemType: found.type };
      }
      const arr = yield* evalExpr(expr.object, env);
      return { arr, idx, elemType: "f32" };
    }
    return null;
  }

  function* evalExpr(expr, env) {
    if (!expr) return 0;
    if (expr.kind === "lit") return expr.value;
    if (expr.kind === "ident") {
      const found = lookupVar(env, expr.name);
      if (found) return found.val;
      if (constMap.has(expr.name)) return constMap.get(expr.name).value;
      if (storageMap.has(expr.name)) return storageMap.get(expr.name).arr;
      return 0;
    }
    if (expr.kind === "member") {
      const obj = yield* evalExpr(expr.object, env);
      if (obj && typeof obj === "object") return obj[expr.prop];
      return 0;
    }
    if (expr.kind === "index") {
      const arr = yield* evalExpr(expr.object, env);
      const idx = (yield* evalExpr(expr.index, env)) | 0;
      return arr ? (arr[idx] ?? 0) : 0;
    }
    if (expr.kind === "unary") {
      const v = yield* evalExpr(expr.expr, env);
      if (expr.op === "-") {
        return inferExprType(expr.expr, env) === "f32" ? Math.fround(-v) : -v | 0;
      }
      if (expr.op === "!") return !v;
      if (expr.op === "~") return ~v;
      return v;
    }
    if (expr.kind === "binary") {
      if (expr.op === "&&") {
        const l = yield* evalExpr(expr.left, env);
        if (!l) return false;
        return Boolean(yield* evalExpr(expr.right, env));
      }
      if (expr.op === "||") {
        const l = yield* evalExpr(expr.left, env);
        if (l) return true;
        return Boolean(yield* evalExpr(expr.right, env));
      }
      const l = yield* evalExpr(expr.left, env);
      const r = yield* evalExpr(expr.right, env);
      return applyBinary(expr.op, l, r, inferExprType(expr.left, env), inferExprType(expr.right, env));
    }
    if (expr.kind === "assign") {
      let val = yield* evalExpr(expr.right, env);
      const op = expr.op;
      if (expr.left.kind === "ident") {
        const found = lookupVar(env, expr.left.name);
        if (!found) throw new Error(`Unknown variable '${expr.left.name}'`);
        if (op !== "=") {
          const baseOp = op.slice(0, -1);
          val = applyBinary(baseOp, found.val, val, found.type, inferExprType(expr.right, env));
        }
        val = castScalar(val, found.type);
        found.env.vars.set(expr.left.name, val);
        return val;
      }
      if (expr.left.kind === "index") {
        const arr = yield* evalExpr(expr.left.object, env);
        const idx = (yield* evalExpr(expr.left.index, env)) | 0;
        const elemType = inferExprType(expr.left, env);
        if (op !== "=") {
          const baseOp = op.slice(0, -1);
          val = applyBinary(baseOp, arr[idx] ?? 0, val, elemType, inferExprType(expr.right, env));
        }
        val = castScalar(val, elemType);
        arr[idx] = val;
        return val;
      }
      if (expr.left.kind === "member") {
        const obj = yield* evalExpr(expr.left.object, env);
        obj[expr.left.prop] = val;
        return val;
      }
      return val;
    }
    if (expr.kind === "call") {
      const name = expr.name;
      // Barriers & subgroup collectives
      if (name === "workgroupBarrier" || name === "storageBarrier") {
        yield { op: "barrier" };
        return undefined;
      }
      if (name === "subgroupAdd") {
        const v = Math.fround(Number(yield* evalExpr(expr.args[0], env)));
        return yield { op: "subgroupAdd", val: v };
      }
      if (name === "subgroupShuffle") {
        const v = Math.fround(Number(yield* evalExpr(expr.args[0], env)));
        const lane = (yield* evalExpr(expr.args[1], env)) >>> 0;
        return yield { op: "subgroupShuffle", val: v, lane };
      }
      if (name === "subgroupBallot") {
        const pred = Boolean(yield* evalExpr(expr.args[0], env));
        return yield { op: "subgroupBallot", pred };
      }
      // Atomics
      if (name === "atomicLoad") {
        const ref = yield* evalAddr(expr.args[0], env);
        return ref.arr[ref.idx] | 0;
      }
      if (name === "atomicStore") {
        const ref = yield* evalAddr(expr.args[0], env);
        const val = (yield* evalExpr(expr.args[1], env)) | 0;
        ref.arr[ref.idx] = val;
        return undefined;
      }
      if (name === "atomicAdd") {
        const ref = yield* evalAddr(expr.args[0], env);
        const delta = (yield* evalExpr(expr.args[1], env)) | 0;
        const old = ref.arr[ref.idx] | 0;
        ref.arr[ref.idx] = (old + delta) | 0;
        return old;
      }
      if (name === "atomicCompareExchangeWeak") {
        const ref = yield* evalAddr(expr.args[0], env);
        const expected = (yield* evalExpr(expr.args[1], env)) | 0;
        const desired = (yield* evalExpr(expr.args[2], env)) | 0;
        const old = ref.arr[ref.idx] | 0;
        const exchanged = old === expected;
        if (exchanged) ref.arr[ref.idx] = desired;
        return { old_value: old, exchanged };
      }
      // Type constructors & math builtins
      if (name === "f32") return Math.fround(Number(yield* evalExpr(expr.args[0], env)));
      if (name === "i32") return Number(yield* evalExpr(expr.args[0], env)) | 0;
      if (name === "u32") return Number(yield* evalExpr(expr.args[0], env)) >>> 0;
      if (name === "bool") return Boolean(yield* evalExpr(expr.args[0], env));
      if (name === "select") {
        const fVal = yield* evalExpr(expr.args[0], env);
        const tVal = yield* evalExpr(expr.args[1], env);
        const cond = yield* evalExpr(expr.args[2], env);
        return cond ? tVal : fVal;
      }
      if (name === "vec2" || name === "vec3" || name === "vec4") {
        const vals = [];
        for (const a of expr.args) vals.push(yield* evalExpr(a, env));
        return { x: vals[0] ?? 0, y: vals[1] ?? 0, z: vals[2] ?? 0, w: vals[3] ?? 0 };
      }
      if (name === "array") {
        const vals = [];
        for (const a of expr.args) vals.push(yield* evalExpr(a, env));
        const elemKind = expr.typeArgs?.[0] ? scalarKindFromType(expr.typeArgs[0]) : "i32";
        if (elemKind === "f32") return Float32Array.from(vals);
        if (elemKind === "u32") return Uint32Array.from(vals);
        if (elemKind === "i32") return Int32Array.from(vals);
        return vals;
      }
      if (prog.structs.has(name)) {
        const fields = prog.structs.get(name);
        const obj = {};
        for (let i = 0; i < fields.length; i++) {
          obj[fields[i].name] =
            i < expr.args.length ? yield* evalExpr(expr.args[i], env) : defaultValForType(fields[i].type, prog.structs);
        }
        return obj;
      }
      if (name === "min") return Math.min(yield* evalExpr(expr.args[0], env), yield* evalExpr(expr.args[1], env));
      if (name === "max") return Math.max(yield* evalExpr(expr.args[0], env), yield* evalExpr(expr.args[1], env));
      if (name === "abs") return Math.abs(yield* evalExpr(expr.args[0], env));
      if (name === "sqrt") return Math.fround(Math.sqrt(yield* evalExpr(expr.args[0], env)));
      // User-defined function
      const fn = prog.functions.get(name);
      if (!fn) throw new Error(`Unknown WGSL function '${name}'`);
      const argVals = [];
      for (const a of expr.args) argVals.push(yield* evalExpr(a, env));
      return yield* execFunction(fn, argVals, env.rootEnv);
    }
    return 0;
  }

  function* execStmt(stmt, env) {
    if (!stmt || stmt.kind === "empty") return null;
    if (stmt.kind === "block") {
      const bEnv = makeEnv(env);
      bEnv.rootEnv = env.rootEnv;
      for (const s of stmt.stmts) {
        const res = yield* execStmt(s, bEnv);
        if (res && res.ctrl) return res;
      }
      return null;
    }
    if (stmt.kind === "var") {
      const ty = stmt.varType ? scalarKindFromType(stmt.varType) : inferExprType(stmt.init, env);
      let val = stmt.init ? yield* evalExpr(stmt.init, env) : defaultValForType(stmt.varType, prog.structs);
      if (typeof val === "number" || typeof val === "boolean") val = castScalar(val, ty);
      env.vars.set(stmt.name, val);
      env.types.set(stmt.name, ty);
      return null;
    }
    if (stmt.kind === "expr") {
      yield* evalExpr(stmt.expr, env);
      return null;
    }
    if (stmt.kind === "return") {
      const value = stmt.expr ? yield* evalExpr(stmt.expr, env) : undefined;
      return { ctrl: "return", value };
    }
    if (stmt.kind === "break") return { ctrl: "break" };
    if (stmt.kind === "continue") return { ctrl: "continue" };
    if (stmt.kind === "if") {
      const cond = yield* evalExpr(stmt.cond, env);
      if (cond) return yield* execStmt(stmt.thenBranch, env);
      if (stmt.elseBranch) return yield* execStmt(stmt.elseBranch, env);
      return null;
    }
    if (stmt.kind === "while") {
      while (yield* evalExpr(stmt.cond, env)) {
        const res = yield* execStmt(stmt.body, env);
        if (res) {
          if (res.ctrl === "return") return res;
          if (res.ctrl === "break") break;
        }
      }
      return null;
    }
    if (stmt.kind === "for") {
      const fEnv = makeEnv(env);
      fEnv.rootEnv = env.rootEnv;
      if (stmt.init) yield* execStmt(stmt.init, fEnv);
      while (!stmt.cond || (yield* evalExpr(stmt.cond, fEnv))) {
        const res = yield* execStmt(stmt.body, fEnv);
        if (res) {
          if (res.ctrl === "return") return res;
          if (res.ctrl === "break") break;
        }
        if (stmt.step) yield* evalExpr(stmt.step, fEnv);
      }
      return null;
    }
    if (stmt.kind === "loop") {
      while (true) {
        const res = yield* execStmt(stmt.body, env);
        if (res) {
          if (res.ctrl === "return") return res;
          if (res.ctrl === "break") break;
        }
      }
      return null;
    }
    if (stmt.kind === "switch") {
      const disc = (yield* evalExpr(stmt.disc, env)) | 0;
      let matched = null;
      for (const c of stmt.cases) {
        for (const sel of c.selectors) {
          if (((yield* evalExpr(sel, env)) | 0) === disc) {
            matched = c.body;
            break;
          }
        }
        if (matched) break;
      }
      const target = matched || stmt.defaultCase;
      if (target) {
        const res = yield* execStmt(target, env);
        if (res) {
          if (res.ctrl === "break") return null; // break exits switch
          return res; // continue / return propagates out
        }
      }
      return null;
    }
    return null;
  }

  function* execFunction(fnDef, argVals, rootEnv) {
    const fnEnv = makeEnv(rootEnv);
    fnEnv.rootEnv = rootEnv;
    for (let i = 0; i < fnDef.params.length; i++) {
      const p = fnDef.params[i];
      fnEnv.vars.set(p.name, argVals[i]);
      fnEnv.types.set(p.name, scalarKindFromType(p.type));
    }
    const res = yield* execStmt(fnDef.body, fnEnv);
    if (res && res.ctrl === "return") return res.value;
    return undefined;
  }

  for (let wid = 0; wid < workgroups; wid++) {
    // Allocate fresh workgroup shared memory per workgroup
    const wgShared = new Map();
    for (const wv of wgTemplates) {
      wgShared.set(wv.name, defaultValForType(wv.varType, prog.structs));
    }

    const lanes = [];
    for (let lid = 0; lid < wgSize; lid++) {
      const gidX = wid * wgSize + lid;
      const rootEnv = makeEnv(null);
      rootEnv.rootEnv = rootEnv;
      for (const [k, v] of wgShared.entries()) {
        rootEnv.vars.set(k, v);
        rootEnv.types.set(k, "f32");
      }
      for (const pv of prog.privateVars) {
        rootEnv.vars.set(pv.name, defaultValForType(pv.varType, prog.structs));
        rootEnv.types.set(pv.name, scalarKindFromType(pv.varType));
      }

      const builtins = {
        global_invocation_id: { x: gidX >>> 0, y: 0, z: 0 },
        workgroup_id: { x: wid >>> 0, y: 0, z: 0 },
        local_invocation_id: { x: lid >>> 0, y: 0, z: 0 },
        local_invocation_index: lid >>> 0,
        subgroup_invocation_id: (lid % subgroupSize) >>> 0,
        subgroup_id: Math.floor(lid / subgroupSize) >>> 0,
        subgroup_size: subgroupSize >>> 0,
        num_subgroups: Math.ceil(wgSize / subgroupSize) >>> 0,
      };
      const entryArgs = entry.params.map((p) => {
        const bAttr = p.attrs.find((a) => a.name === "builtin");
        const bName = bAttr?.args[0]?.name;
        return builtins[bName] ?? 0;
      });
      const gen = execFunction(entry, entryArgs, rootEnv);
      lanes.push({ lid, gen, done: false, blocked: false, req: null, nextVal: undefined });
    }

    while (lanes.some((l) => !l.done)) {
      let progressed = false;
      for (const lane of lanes) {
        if (lane.done || lane.blocked) continue;
        const step = lane.gen.next(lane.nextVal);
        lane.nextVal = undefined;
        progressed = true;
        if (step.done) {
          lane.done = true;
        } else {
          lane.blocked = true;
          lane.req = step.value;
        }
      }

      // Resolve subgroup collectives for any subgroup whose active lanes are all blocked on a subgroup op
      const numSg = Math.ceil(wgSize / subgroupSize);
      for (let s = 0; s < numSg; s++) {
        const start = s * subgroupSize;
        const end = Math.min(wgSize, start + subgroupSize);
        const active = [];
        let allSubgroupBlocked = true;
        let opKind = null;
        for (let i = start; i < end; i++) {
          const lane = lanes[i];
          if (lane.done) continue;
          if (!lane.blocked || !lane.req || lane.req.op === "barrier") {
            allSubgroupBlocked = false;
            break;
          }
          if (opKind === null) opKind = lane.req.op;
          else if (opKind !== lane.req.op) {
            allSubgroupBlocked = false;
            break;
          }
          active.push(lane);
        }
        if (allSubgroupBlocked && active.length > 0) {
          progressed = true;
          if (opKind === "subgroupAdd") {
            let sum = 0.0;
            for (const l of active) sum = Math.fround(sum + l.req.val);
            for (const l of active) {
              l.nextVal = sum;
              l.blocked = false;
              l.req = null;
            }
          } else if (opKind === "subgroupShuffle") {
            const bySubLane = new Map();
            for (const l of active) {
              bySubLane.set(l.lid - start, l.req.val);
            }
            for (const l of active) {
              l.nextVal = bySubLane.get(l.req.lane) ?? 0.0;
              l.blocked = false;
              l.req = null;
            }
          } else if (opKind === "subgroupBallot") {
            let mask = 0;
            for (const l of active) {
              if (l.req.pred) mask |= 1 << (l.lid - start);
            }
            const ballotVec = { x: mask >>> 0, y: 0, z: 0, w: 0 };
            for (const l of active) {
              l.nextVal = ballotVec;
              l.blocked = false;
              l.req = null;
            }
          }
        }
      }

      // Release workgroupBarrier if all active lanes in the workgroup are at a barrier
      const activeLanes = lanes.filter((l) => !l.done);
      if (activeLanes.length > 0 && activeLanes.every((l) => l.blocked && l.req?.op === "barrier")) {
        progressed = true;
        for (const l of activeLanes) {
          l.blocked = false;
          l.req = null;
          l.nextVal = undefined;
        }
      }

      if (!progressed && lanes.some((l) => !l.done)) {
        throw new Error("SIMT execution deadlock: divergent workgroupBarrier() or subgroup collective");
      }
    }
  }

  return {
    backend: "cpu-simt",
    workgroups,
    wgSize,
    subgroupSize,
    entry: entry.name,
    buffers: prepared.byName,
    byBinding: prepared.byBinding,
  };
}

export async function dispatchWgslKernel({ wgsl, workgroups = 1, wgSize = null, subgroupSize = 8, buffers = {} }) {
  const prog = parseWgslProgram(wgsl);
  const effWgSize = getWorkgroupSizeFromProgram(prog, wgSize);
  const effWgCount = Math.max(1, workgroups | 0);
  const effSgSize = Math.max(1, Math.min(32, subgroupSize | 0));
  const prepared = prepareBuffers(prog, effWgCount, effWgSize, buffers);

  const gpuRes = await tryWebGpuDispatch(wgsl, prog, effWgCount, effWgSize, effSgSize, prepared);
  if (gpuRes) return gpuRes;

  return runCpuSimt(prog, effWgCount, effWgSize, effSgSize, prepared);
}

// --- CLI Entrypoint ---

async function runCli() {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    console.error(
      "Usage: run-gpu.mjs <shader.wgsl> [--workgroups=N] [--wg-size=M] [--subgroup-size=S] [--in=json] [--out=json]",
    );
    process.exit(1);
  }
  const shaderPath = path.resolve(args[0]);
  let workgroups = 1;
  let wgSize = null;
  let subgroupSize = 8;
  let inArg = null;
  let outPath = null;

  for (const a of args.slice(1)) {
    if (a.startsWith("--workgroups=")) workgroups = parseInt(a.slice("--workgroups=".length), 10);
    else if (a.startsWith("--wg-size=")) wgSize = parseInt(a.slice("--wg-size=".length), 10);
    else if (a.startsWith("--subgroup-size=")) subgroupSize = parseInt(a.slice("--subgroup-size=".length), 10);
    else if (a.startsWith("--in=")) inArg = a.slice("--in=".length);
    else if (a.startsWith("--out=")) outPath = a.slice("--out=".length);
  }

  let buffers = {};
  if (inArg) {
    if (inArg.trim().startsWith("{") || inArg.trim().startsWith("[")) {
      buffers = JSON.parse(inArg);
    } else {
      buffers = JSON.parse(fs.readFileSync(path.resolve(inArg), "utf8"));
    }
  }

  const wgsl = fs.readFileSync(shaderPath, "utf8");
  const res = await dispatchWgslKernel({ wgsl, workgroups, wgSize, subgroupSize, buffers });
  const serialized = {
    backend: res.backend,
    entry: res.entry,
    workgroups: res.workgroups,
    wgSize: res.wgSize,
    subgroupSize: res.subgroupSize,
    buffers: Object.fromEntries(Object.entries(res.buffers).map(([k, v]) => [k, Array.from(v)])),
  };
  const jsonText = JSON.stringify(serialized);
  if (outPath) {
    const resolvedOut = path.resolve(outPath);
    fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
    fs.writeFileSync(resolvedOut, jsonText + "\n");
  }
  process.stdout.write(jsonText + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli().catch((err) => {
    console.error(err?.stack || String(err));
    process.exit(1);
  });
}
