// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * High-Performance WebAssembly Linear-Memory Simulation Step Compiler for C.
 *
 * Compiles procedural C11 AST into linear-memory VM bytecode (`wasm-c-compiler.ts`)
 * executed inside `c-vm.wasm` (`wasm-c-runner.ts`) for time-stepping simulation runners
 * (PSCAD C segments, Simulink S-functions, discrete filters, and standard C11/POSIX programs).
 */

import { mergeCProgramTypeMetadata, parseCScript, type CExpr, type CInitItem, type CStmt } from "../ast.js";
import { lintCSource } from "../lints/index.js";
import { preprocessCSegment, type CPreprocessOptions, type PreprocessedC } from "../preprocessor.js";
import { CStdlibRuntime } from "../stdlib/sim-runtime.js";
import { compileCProgramToWasmBytecode } from "./wasm-c-compiler.js";
import { createWasmCStepFunction } from "./wasm-c-runner.js";

type CAssignTarget = Extract<CStmt, { kind: "assign" }>["target"];

export interface CExecutionContext {
  time: number;
  dt: number;
  firstStep: boolean;
  inputs?: ((portName: string) => number) | undefined;
  getInput?: ((portName: string) => number) | undefined;
  setOutput: (portName: string, value: number) => void;
  statesReal: Float64Array;
  statesInt: Int32Array;
  staticState?: Map<string, number | boolean | string | number[] | Float64Array> | undefined;
  locals?: Record<string, number | boolean | string> | undefined;
  stdlib?: CStdlibRuntime | undefined;
  onStatementSync?: ((line: number, locals: Record<string, number | boolean | string>) => void) | undefined;
}

export type CStepFunction = (ctx: CExecutionContext) => void;

export interface CompiledCComponent {
  numRealStates: number;
  numIntStates: number;
  referencedPorts: string[];
  assignedPorts: string[];
  step: CStepFunction;
  ast: CStmt[];
  metadata: PreprocessedC;
  entryFunctionName?: string | undefined;
}

type CFuncStmt = Extract<CStmt, { kind: "func" }>;

function findEntryFunction(stmts: CStmt[], explicitName?: string): CFuncStmt | undefined {
  const hasImperativeTopLevel = stmts.some(
    (s) =>
      s.kind !== "func" &&
      s.kind !== "decl" &&
      s.kind !== "structDef" &&
      s.kind !== "enumDef" &&
      s.kind !== "typedef" &&
      s.kind !== "staticAssert",
  );
  if (hasImperativeTopLevel) {
    return undefined;
  }
  const funcs = stmts.filter((s): s is CFuncStmt => s.kind === "func" && s.body.length > 0);
  if (funcs.length === 0) return undefined;
  return (
    (explicitName ? funcs.find((f) => f.name === explicitName) : undefined) ??
    funcs.find((f) => f.name.toLowerCase() === "step") ??
    funcs.find((f) => f.name.toLowerCase() === "main") ??
    funcs[funcs.length - 1]
  );
}

export function compileCStep(
  scriptText: string,
  params: Record<string, string | number> = {},
  options: CPreprocessOptions = {},
): CompiledCComponent {
  // Pass 1: Preprocessor & macro evaluation
  const prep = preprocessCSegment(scriptText, params, options);

  // Pass 2: Procedural AST parsing
  const ast = parseCScript(prep.lines.join("\n"));
  const entryFunc = findEntryFunction(ast);

  // Pass 3: Compile typed C11 bytecode & instantiate WASM linear-memory VM
  const step = buildCStepFunction(ast, prep.staticVars, entryFunc?.name);

  return {
    numRealStates: Math.max(prep.numRealStates, 1),
    numIntStates: Math.max(prep.numIntStates, 1),
    referencedPorts: Array.from(prep.referencedPorts),
    assignedPorts: Array.from(prep.assignedPorts),
    step,
    ast,
    metadata: prep,
    ...(entryFunc ? { entryFunctionName: entryFunc.name } : {}),
  };
}

export function buildCStepFunction(
  stmts: CStmt[],
  staticVars: ReadonlySet<string> = new Set(),
  entryFunctionName?: string,
): CStepFunction {
  const program = compileCProgramToWasmBytecode(stmts, staticVars, entryFunctionName);
  return createWasmCStepFunction(program);
}

export interface CWorkspaceFile {
  path: string;
  source: string;
}

function renameExprSymbols(expr: CExpr, renames: ReadonlyMap<string, string>, shadowed: ReadonlySet<string>): CExpr {
  const mapName = (n: string): string => (!shadowed.has(n) ? (renames.get(n) ?? n) : n);
  const mapInitItem = (item: CInitItem): CInitItem => ({
    ...item,
    ...(item.expr ? { expr: renameExprSymbols(item.expr, renames, shadowed) } : {}),
    ...(item.nested ? { nested: item.nested.map(mapInitItem) } : {}),
  });
  switch (expr.kind) {
    case "var": {
      const next = mapName(expr.name);
      return next === expr.name ? expr : { ...expr, name: next };
    }
    case "subscript":
      return {
        ...expr,
        arrayName: expr.baseExpr ? expr.arrayName : mapName(expr.arrayName),
        ...(expr.baseExpr ? { baseExpr: renameExprSymbols(expr.baseExpr, renames, shadowed) } : {}),
        indexExpr: renameExprSymbols(expr.indexExpr, renames, shadowed),
      };
    case "binary":
      return {
        ...expr,
        left: renameExprSymbols(expr.left, renames, shadowed),
        right: renameExprSymbols(expr.right, renames, shadowed),
      };
    case "unary":
    case "cast":
    case "deref":
      return { ...expr, expr: renameExprSymbols(expr.expr, renames, shadowed) };
    case "update":
      return { ...expr, target: renameExprSymbols(expr.target, renames, shadowed) };
    case "ternary":
      return {
        ...expr,
        cond: renameExprSymbols(expr.cond, renames, shadowed),
        thenExpr: renameExprSymbols(expr.thenExpr, renames, shadowed),
        elseExpr: renameExprSymbols(expr.elseExpr, renames, shadowed),
      };
    case "addressof":
      return {
        ...expr,
        varName: mapName(expr.varName),
        ...(expr.target ? { target: renameExprSymbols(expr.target, renames, shadowed) } : {}),
      };
    case "member":
      return { ...expr, object: renameExprSymbols(expr.object, renames, shadowed) };
    case "call":
      return {
        ...expr,
        callee: mapName(expr.callee),
        args: expr.args.map((a) => renameExprSymbols(a, renames, shadowed)),
      };
    case "indirectCall":
      return {
        ...expr,
        calleeExpr: renameExprSymbols(expr.calleeExpr, renames, shadowed),
        args: expr.args.map((a) => renameExprSymbols(a, renames, shadowed)),
      };
    case "math":
      return { ...expr, args: expr.args.map((a) => renameExprSymbols(a, renames, shadowed)) };
    case "compoundLiteral":
      return { ...expr, initItems: expr.initItems.map(mapInitItem) };
    case "assignExpr":
      return {
        ...expr,
        target: renameExprSymbols(expr.target, renames, shadowed),
        value: renameExprSymbols(expr.value, renames, shadowed),
      };
    case "sizeof":
    case "alignof":
      return expr.targetExpr ? { ...expr, targetExpr: renameExprSymbols(expr.targetExpr, renames, shadowed) } : expr;
    case "comma":
      return { ...expr, exprs: expr.exprs.map((e) => renameExprSymbols(e, renames, shadowed)) };
    case "generic":
      return {
        ...expr,
        controlExpr: renameExprSymbols(expr.controlExpr, renames, shadowed),
        associations: expr.associations.map((a) => ({
          ...a,
          expr: renameExprSymbols(a.expr, renames, shadowed),
        })),
      };
    default:
      return expr;
  }
}

function renameAssignTargetSymbols(
  target: CAssignTarget,
  renames: ReadonlyMap<string, string>,
  shadowed: ReadonlySet<string>,
): CAssignTarget {
  const mapName = (n: string): string => (!shadowed.has(n) ? (renames.get(n) ?? n) : n);
  switch (target.type) {
    case "var":
      return { ...target, name: mapName(target.name) };
    case "deref":
      return { ...target, pointerName: mapName(target.pointerName) };
    case "derefExpr":
      return { ...target, expr: renameExprSymbols(target.expr, renames, shadowed) };
    case "subscript":
      return {
        ...target,
        arrayName: mapName(target.arrayName),
        indexExpr: renameExprSymbols(target.indexExpr, renames, shadowed),
      };
    case "subscriptExpr":
      return {
        ...target,
        base: renameExprSymbols(target.base, renames, shadowed),
        indexExpr: renameExprSymbols(target.indexExpr, renames, shadowed),
      };
    case "member":
      return { ...target, object: renameExprSymbols(target.object, renames, shadowed) };
    default:
      return target;
  }
}

function renameTuStaticSymbols(
  stmts: CStmt[],
  renames: ReadonlyMap<string, string>,
  isTopLevel = true,
  shadowed: Set<string> = new Set(),
): CStmt[] {
  const mapInitItem = (item: CInitItem, curShadow: ReadonlySet<string>): CInitItem => ({
    ...item,
    ...(item.expr ? { expr: renameExprSymbols(item.expr, renames, curShadow) } : {}),
    ...(item.nested ? { nested: item.nested.map((n) => mapInitItem(n, curShadow)) } : {}),
  });
  const blockShadow = new Set(shadowed);
  const out: CStmt[] = [];
  for (const s of stmts) {
    switch (s.kind) {
      case "func": {
        const nextName = renames.get(s.name) ?? s.name;
        const fnShadow = new Set(blockShadow);
        for (const p of s.params) fnShadow.add(p.name);
        out.push({
          ...s,
          name: nextName,
          body: renameTuStaticSymbols(s.body, renames, false, fnShadow),
        });
        break;
      }
      case "decl": {
        const declName = isTopLevel && !s.isExtern ? (renames.get(s.name) ?? s.name) : s.name;
        if (!isTopLevel) blockShadow.add(s.name);
        out.push({
          ...s,
          name: declName,
          ...(s.vlaSizeExpr ? { vlaSizeExpr: renameExprSymbols(s.vlaSizeExpr, renames, blockShadow) } : {}),
          ...(s.init ? { init: renameExprSymbols(s.init, renames, blockShadow) } : {}),
          ...(s.initElements
            ? { initElements: s.initElements.map((e) => renameExprSymbols(e, renames, blockShadow)) }
            : {}),
          ...(s.initItems ? { initItems: s.initItems.map((it) => mapInitItem(it, blockShadow)) } : {}),
        });
        break;
      }
      case "assign":
        out.push({
          ...s,
          target: renameAssignTargetSymbols(s.target, renames, blockShadow),
          expr: renameExprSymbols(s.expr, renames, blockShadow),
        });
        break;
      case "call":
        out.push({
          ...s,
          callee: !blockShadow.has(s.callee) ? (renames.get(s.callee) ?? s.callee) : s.callee,
          args: s.args.map((a) => renameExprSymbols(a, renames, blockShadow)),
        });
        break;
      case "expr":
        out.push({ ...s, expr: renameExprSymbols(s.expr, renames, blockShadow) });
        break;
      case "block":
        out.push({ ...s, body: renameTuStaticSymbols(s.body, renames, false, new Set(blockShadow)) });
        break;
      case "if":
        out.push({
          ...s,
          condition: renameExprSymbols(s.condition, renames, blockShadow),
          thenBody: renameTuStaticSymbols(s.thenBody, renames, false, new Set(blockShadow)),
          ...(s.elseBody ? { elseBody: renameTuStaticSymbols(s.elseBody, renames, false, new Set(blockShadow)) } : {}),
        });
        break;
      case "while":
      case "doWhile":
        out.push({
          ...s,
          condition: renameExprSymbols(s.condition, renames, blockShadow),
          body: renameTuStaticSymbols(s.body, renames, false, new Set(blockShadow)),
        });
        break;
      case "for": {
        const forShadow = new Set(blockShadow);
        const init = s.init ? renameTuStaticSymbols([s.init], renames, false, forShadow)[0] : undefined;
        out.push({
          ...s,
          ...(init ? { init } : {}),
          ...(s.condition ? { condition: renameExprSymbols(s.condition, renames, forShadow) } : {}),
          ...(s.step ? { step: renameTuStaticSymbols([s.step], renames, false, forShadow)[0] } : {}),
          body: renameTuStaticSymbols(s.body, renames, false, new Set(forShadow)),
        });
        break;
      }
      case "switch":
        out.push({
          ...s,
          expr: renameExprSymbols(s.expr, renames, blockShadow),
          cases: s.cases.map((c) => ({
            ...c,
            values: c.values.map((v) => renameExprSymbols(v, renames, blockShadow)),
            body: renameTuStaticSymbols(c.body, renames, false, new Set(blockShadow)),
          })),
        });
        break;
      case "return":
        out.push({ ...s, ...(s.expr ? { expr: renameExprSymbols(s.expr, renames, blockShadow) } : {}) });
        break;
      default:
        out.push(s);
    }
  }
  return out;
}

/**
 * Compiles and links a multi-file C workspace (`.c` and `.h` files) into one
 * unified linear-memory WebAssembly VM component.
 */
export function compileCWorkspace(
  files: CWorkspaceFile[] | Record<string, string>,
  options: {
    entryFunction?: string | undefined;
    params?: Record<string, string | number> | undefined;
  } = {},
): CompiledCComponent {
  const fileMap: Record<string, string> = Array.isArray(files)
    ? Object.fromEntries(files.map((f) => [f.path, f.source]))
    : { ...files };

  const entries = Object.entries(fileMap);
  const cUnits = entries.filter(([p]) => !p.toLowerCase().endsWith(".h"));
  const unitsToCompile = cUnits.length > 0 ? cUnits : entries;

  const mergedAst: CStmt[] = [];
  const parsedUnitAsts: CStmt[][] = [];
  const seenStructs = new Set<string>();
  const seenEnums = new Set<string>();
  const seenTypedefs = new Set<string>();
  const mergedStaticVars = new Set<string>();
  const mergedReferencedPorts = new Set<string>();
  const mergedAssignedPorts = new Set<string>();
  const mergedIncludes: string[] = [];
  const mergedDefines = new Map<string, string>();
  const mergedFuncMacros = new Map<string, PreprocessedC["funcMacros"] extends Map<string, infer V> ? V : never>();
  const mergedLines: string[] = [];
  let maxRealStates = 1;
  let maxIntStates = 1;

  for (let tuIdx = 0; tuIdx < unitsToCompile.length; tuIdx++) {
    const [unitPath, src] = unitsToCompile[tuIdx]!;
    const prep = preprocessCSegment(src, options.params ?? {}, { files: fileMap, filename: unitPath });
    const rawUnitAst = parseCScript(prep.lines.join("\n"));

    // Isolate file-scoped `static` functions and `static` variables to this translation unit
    const tuRenames = new Map<string, string>();
    for (const fnName of prep.staticFuncs ?? []) {
      if (fnName !== options.entryFunction && fnName !== "main" && fnName !== "step") {
        tuRenames.set(fnName, `__tu${tuIdx}__${fnName}`);
      }
    }
    for (const st of rawUnitAst) {
      if (st.kind === "decl" && !st.isExtern && prep.staticVars.has(st.name)) {
        tuRenames.set(st.name, `__tu${tuIdx}__${st.name}`);
      }
    }
    const unitAst = tuRenames.size > 0 ? renameTuStaticSymbols(rawUnitAst, tuRenames, true) : rawUnitAst;
    parsedUnitAsts.push(unitAst);

    maxRealStates = Math.max(maxRealStates, prep.numRealStates);
    maxIntStates = Math.max(maxIntStates, prep.numIntStates);
    for (const s of prep.staticVars) mergedStaticVars.add(tuRenames.get(s) ?? s);
    for (const p of prep.referencedPorts) mergedReferencedPorts.add(p);
    for (const p of prep.assignedPorts) mergedAssignedPorts.add(p);
    mergedIncludes.push(...prep.includes);
    for (const [k, v] of prep.defines) mergedDefines.set(k, v);
    for (const [k, v] of prep.funcMacros) mergedFuncMacros.set(k, v);
    mergedLines.push(...prep.lines);

    for (const stmt of unitAst) {
      if (stmt.kind === "structDef") {
        const key = `${stmt.isUnion ? "union" : "struct"}:${stmt.name}`;
        if (seenStructs.has(key) && stmt.fields.length === 0) continue;
        if (stmt.fields.length > 0) seenStructs.add(key);
      } else if (stmt.kind === "enumDef") {
        if (stmt.name && seenEnums.has(stmt.name) && stmt.values.length === 0) continue;
        if (stmt.name && stmt.values.length > 0) seenEnums.add(stmt.name);
      } else if (stmt.kind === "typedef") {
        if (seenTypedefs.has(stmt.alias)) continue;
        seenTypedefs.add(stmt.alias);
      } else if (stmt.kind === "func" && stmt.body.length === 0) {
        // Forward declaration; definitions carry full body
        continue;
      }
      mergedAst.push(stmt);
    }
  }

  mergeCProgramTypeMetadata(mergedAst, parsedUnitAsts);
  const entryFunc = findEntryFunction(mergedAst, options.entryFunction);
  const step = buildCStepFunction(mergedAst, mergedStaticVars, entryFunc?.name);

  return {
    numRealStates: maxRealStates,
    numIntStates: maxIntStates,
    referencedPorts: Array.from(mergedReferencedPorts),
    assignedPorts: Array.from(mergedAssignedPorts),
    step,
    ast: mergedAst,
    metadata: {
      lines: mergedLines,
      numRealStates: maxRealStates,
      numIntStates: maxIntStates,
      referencedPorts: mergedReferencedPorts,
      assignedPorts: mergedAssignedPorts,
      includes: mergedIncludes,
      defines: mergedDefines,
      funcMacros: mergedFuncMacros,
      staticVars: mergedStaticVars,
    },
    ...(entryFunc ? { entryFunctionName: entryFunc.name } : {}),
  };
}

export interface CSimulationOptions {
  startTime?: number | undefined;
  stopTime?: number | undefined;
  dt?: number | undefined;
  inputs?: Record<string, number | ((t: number) => number)> | undefined;
  params?: Record<string, string | number> | undefined;
  stdin?: string | undefined;
  files?: Record<string, string> | undefined;
  onStatement?: ((line: number, env: Record<string, number>) => Promise<void> | void) | undefined;
  backend?: "auto" | "wasm" | "ts" | undefined;
}

export interface CSimulationResult {
  routineName: string;
  t: number[];
  states: string[];
  y: number[][];
  finalLocals: Record<string, number>;
  stdout?: string[] | undefined;
  stderr?: string[] | undefined;
  assertions?: string[] | undefined;
  files?: Record<string, string> | undefined;
}

function defaultExcitationForCInput(t: number, stopTime: number, index: number): number {
  const phase = index * 0.7;
  return 2.0 + 1.5 * Math.sin((2 * Math.PI * t) / Math.max(stopTime, 1e-3) + phase);
}

/**
 * Simulates a C routine, function, or time-stepping segment in-memory,
 * with optional statement-level async debugging hook (`onStatement`) for DAP integration.
 */
export async function simulateCRoutine(
  scriptText: string,
  options: CSimulationOptions = {},
): Promise<CSimulationResult> {
  const compiled = compileCStep(scriptText, options.params ?? {}, { files: options.files });
  const isStandardTranslationUnit =
    !/\$[A-Za-z_]/.test(scriptText) && !/^\s*#STORAGE\b/im.test(scriptText) && compiled.entryFunctionName !== undefined;

  if (isStandardTranslationUnit) {
    const lintErrors = lintCSource(scriptText).filter((d) => d.severity === "error");
    if (lintErrors.length > 0) {
      const first = lintErrors[0]!;
      const loc = first.line ? ` (line ${first.line})` : "";
      throw new Error(`C compilation failed${loc}: ${first.message}`);
    }
  }

  return runCompiledCSimulation(compiled, options);
}

export async function simulateCWorkspace(
  files: CWorkspaceFile[] | Record<string, string>,
  options: CSimulationOptions & { entryFunction?: string | undefined } = {},
): Promise<CSimulationResult> {
  const compiled = compileCWorkspace(files, {
    entryFunction: options.entryFunction,
    params: options.params,
  });
  return runCompiledCSimulation(compiled, options);
}

async function runCompiledCSimulation(
  compiled: CompiledCComponent,
  options: CSimulationOptions = {},
): Promise<CSimulationResult> {
  const startTime = options.startTime ?? 0;
  const stopTime = options.stopTime ?? 1.0;
  const dt = options.dt ?? Math.max((stopTime - startTime) / 100, 0.001);

  const statesReal = new Float64Array(Math.max(compiled.numRealStates, 8));
  const statesInt = new Int32Array(Math.max(compiled.numIntStates, 8));
  const staticState = new Map<string, number | boolean | string | number[] | Float64Array>();
  const portInputs = new Map<string, number>();
  const portOutputs = new Map<string, number>();
  const stdlib = new CStdlibRuntime({
    stdin: options.stdin,
    files: options.files,
  });

  const entryFunc = compiled.entryFunctionName
    ? compiled.ast.find((s): s is CFuncStmt => s.kind === "func" && s.name === compiled.entryFunctionName)
    : undefined;

  const trackedVars: string[] = [];
  const seenVars = new Set<string>();
  const addTracked = (name: string) => {
    if (!seenVars.has(name)) {
      seenVars.add(name);
      trackedVars.push(name);
    }
  };

  for (const p of compiled.assignedPorts) addTracked(p);
  if (entryFunc) {
    if (entryFunc.returnType.trim().toLowerCase() !== "void") {
      addTracked(entryFunc.name);
    }
    for (const p of entryFunc.params) {
      if (p.isPointer) addTracked(p.name);
    }
    for (const p of entryFunc.params) {
      if (!p.isPointer) addTracked(p.name);
    }
  }
  for (const p of compiled.referencedPorts) addTracked(p);

  const scanStatements = (stmts: CStmt[]) => {
    for (const s of stmts) {
      if (s.kind === "assign") {
        if (s.target.type === "var") addTracked(s.target.name);
        else if (s.target.type === "port") addTracked(s.target.portName);
        else if (s.target.type === "deref") addTracked(s.target.pointerName);
      } else if (s.kind === "decl") {
        if (s.arraySize === undefined) addTracked(s.name);
      } else if (s.kind === "if") {
        scanStatements(s.thenBody);
        if (s.elseBody) scanStatements(s.elseBody);
      } else if (s.kind === "switch") {
        for (const c of s.cases) scanStatements(c.body);
      } else if (s.kind === "while" || s.kind === "doWhile") {
        scanStatements(s.body);
      } else if (s.kind === "for") {
        if (s.init) scanStatements([s.init]);
        scanStatements(s.body);
      } else if (s.kind === "block") {
        scanStatements(s.body);
      }
    }
  };
  scanStatements(entryFunc ? entryFunc.body : compiled.ast);

  if (trackedVars.length === 0) {
    addTracked("statesReal_0");
  }

  const tSeries: number[] = [];
  const ySeries: number[][] = [];
  const persistentLocals: Record<string, number | boolean | string> = {};

  const nonPointerInputs = entryFunc ? entryFunc.params.filter((p) => !p.isPointer) : [];
  const numSteps = Math.max(1, Math.min(2000, Math.round((stopTime - startTime) / dt)));

  const resolveInputValue = (name: string, t: number, index: number): number => {
    const custom =
      options.inputs?.[name] ?? options.inputs?.[name.toLowerCase()] ?? options.inputs?.[name.toUpperCase()];
    if (typeof custom === "function") return custom(t);
    if (typeof custom === "number") return custom;
    return defaultExcitationForCInput(t, stopTime, index);
  };

  for (let stepIdx = 0; stepIdx <= numSteps; stepIdx++) {
    const t = startTime + stepIdx * dt;
    const firstStep = stepIdx === 0;

    nonPointerInputs.forEach((inp, idx) => {
      persistentLocals[inp.name] = resolveInputValue(inp.name, t, idx);
    });

    const inputFn = (portName: string): number => {
      const val = resolveInputValue(portName, t, 0);
      portInputs.set(portName, val);
      return val;
    };
    const setOutputFn = (portName: string, val: number): void => {
      portOutputs.set(portName, val);
      persistentLocals[portName] = val;
    };

    if (options.onStatement) {
      const hookedLines: { line: number; snapshot: Record<string, number> }[] = [];
      compiled.step({
        time: t,
        dt,
        firstStep,
        inputs: inputFn,
        setOutput: setOutputFn,
        statesReal,
        statesInt,
        staticState,
        locals: persistentLocals,
        stdlib,
        onStatementSync: (line, env) => {
          const numericSnap: Record<string, number> = { time: t, dt };
          for (const [k, v] of Object.entries(env)) {
            if (typeof v === "number") numericSnap[k] = v;
          }
          hookedLines.push({ line, snapshot: numericSnap });
        },
      });
      for (const h of hookedLines) {
        await options.onStatement(h.line, h.snapshot);
      }
    } else {
      compiled.step({
        time: t,
        dt,
        firstStep,
        inputs: inputFn,
        setOutput: setOutputFn,
        statesReal,
        statesInt,
        staticState,
        locals: persistentLocals,
        stdlib,
      });
    }

    tSeries.push(Number(t.toFixed(6)));
    const stepRow: number[] = [];
    for (const vName of trackedVars) {
      let val = 0;
      if (vName === "statesReal_0") {
        val = statesReal[0] ?? 0;
      } else if (portOutputs.has(vName)) {
        val = portOutputs.get(vName)!;
      } else if (vName in persistentLocals) {
        const raw = persistentLocals[vName];
        val = typeof raw === "number" ? raw : 0;
      } else if (portInputs.has(vName)) {
        val = portInputs.get(vName)!;
      } else {
        val = 0;
      }
      stepRow.push(val);
    }
    ySeries.push(stepRow);
    if (stdlib.exited) break;
  }

  const finalLocals: Record<string, number> = {};
  for (const [k, v] of Object.entries(persistentLocals)) {
    if (typeof v === "number") finalLocals[k] = v;
  }

  const filesOut = stdlib.virtualFiles.size > 0 ? Object.fromEntries(stdlib.virtualFiles.entries()) : undefined;

  return {
    routineName: compiled.entryFunctionName ?? "c_routine",
    t: tSeries,
    states: trackedVars,
    y: ySeries,
    finalLocals,
    ...(stdlib.stdout.length > 0 ? { stdout: stdlib.stdout } : {}),
    ...(stdlib.stderr.length > 0 ? { stderr: stdlib.stderr } : {}),
    ...(stdlib.assertions.length > 0 ? { assertions: stdlib.assertions } : {}),
    ...(filesOut ? { files: filesOut } : {}),
  };
}
