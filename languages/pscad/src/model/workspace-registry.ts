// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  buildStepFunction,
  parseFortranModule,
  type FortranModuleAst,
  type FortranStepFunction,
  type FortranUnitAst,
} from "@modelscript/fortran";
import {
  buildProjectModel,
  type ExternalDefinitions,
  type ModelDefinition,
  type PscadProjectModel,
} from "./pscad-model.js";

interface CompiledWorkspaceFortranUnit {
  unit: FortranUnitAst;
  moduleAst: FortranModuleAst;
  step: FortranStepFunction;
}

/** Fast header scan extracting `<project ... name="...">` within the first 4 KB without full XML parsing. */
function extractPscadProjectNameFast(text: string): string | undefined {
  const head = text.length > 4096 ? text.slice(0, 4096) : text;
  const projMatch = /<project\b([^>]*)>/i.exec(head);
  if (!projMatch) return undefined;
  const nameMatch = /\bname\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(projMatch[1]!);
  const name = (nameMatch?.[1] ?? nameMatch?.[2] ?? "").trim();
  return name.length > 0 ? name : undefined;
}

/**
 * Scoped PSCAD workspace registry caching parsed `PscadProjectModel` entries **per URI**
 * so editing a `.pscx` project file never re-parses loaded `.pslx` libraries.
 */
export class PscadWorkspaceRegistry {
  private readonly sources = new Map<string, string>();
  private readonly nameByUri = new Map<string, string>();
  private readonly uriRevision = new Map<string, number>();
  private nextRev = 1;
  private fortranRev = 1;
  private readonly modelCache = new Map<string, { text: string; model: PscadProjectModel }>();
  private byName: Map<string, PscadProjectModel> | undefined;
  private masterDiscoverAttempted = false;
  private readonly fortranSources = new Map<string, string>();
  private compiledFortranUnits: Map<string, CompiledWorkspaceFortranUnit> | undefined;

  private static normalizeUri(uri: string): string {
    return uri.startsWith("file://") ? uri.slice(7) : uri;
  }

  registerSource(uri: string, text: string): void {
    const key = PscadWorkspaceRegistry.normalizeUri(uri);
    if (this.sources.get(key) === text) return;
    this.sources.set(key, text);
    this.uriRevision.set(key, this.nextRev++);
    const fastName = extractPscadProjectNameFast(text);
    if (fastName !== undefined) {
      this.nameByUri.set(key, fastName);
    } else {
      this.nameByUri.delete(key);
    }
    this.modelCache.delete(key);
    this.byName = undefined;
  }

  unregisterSource(uri: string): void {
    const key = PscadWorkspaceRegistry.normalizeUri(uri);
    const deleted = this.sources.delete(key);
    this.nameByUri.delete(key);
    this.uriRevision.delete(key);
    this.modelCache.delete(key);
    if (deleted) this.byName = undefined;
  }

  clearSources(): void {
    this.sources.clear();
    this.nameByUri.clear();
    this.uriRevision.clear();
    this.modelCache.clear();
    this.byName = undefined;
    this.masterDiscoverAttempted = false;
  }

  registerFortranSource(uri: string, text: string): void {
    if (this.fortranSources.get(uri) === text) return;
    this.fortranSources.set(uri, text);
    this.fortranRev++;
    this.compiledFortranUnits = undefined;
  }

  unregisterFortranSource(uri: string): void {
    if (this.fortranSources.delete(uri)) {
      this.fortranRev++;
      this.compiledFortranUnits = undefined;
    }
  }

  clearFortranSources(): void {
    this.fortranSources.clear();
    this.fortranRev++;
    this.compiledFortranUnits = undefined;
  }

  private getCompiledFortranUnits(): Map<string, CompiledWorkspaceFortranUnit> {
    if (this.compiledFortranUnits) return this.compiledFortranUnits;
    const map = new Map<string, CompiledWorkspaceFortranUnit>();
    for (const text of this.fortranSources.values()) {
      try {
        const mod = parseFortranModule(text);
        for (const [upperName, unit] of mod.units.entries()) {
          if (unit.kind !== "subroutine" && unit.kind !== "function") continue;
          const mergedConstants = { ...mod.moduleConstants, ...unit.signature.constants };
          const step = buildStepFunction(unit.stmts, mergedConstants, unit.signature.arrays, mod);
          map.set(upperName.toUpperCase(), { unit, moduleAst: mod, step });
        }
      } catch {
        // Ignore unparseable Fortran sources; diagnostics are surfaced by the Fortran linter.
      }
    }
    this.compiledFortranUnits = map;
    return map;
  }

  hasRegisteredFortranUnit(subName: string): boolean {
    if (this.fortranSources.size === 0) return false;
    return this.getCompiledFortranUnits().has(subName.toUpperCase());
  }

  invokeRegisteredFortranUnit(
    subName: string,
    args: number[],
    ctx?: {
      time?: number | undefined;
      dt?: number | undefined;
      firstStep?: boolean | undefined;
      storf?: Float64Array | undefined;
      stori?: Int32Array | undefined;
      storl?: Uint8Array | Int32Array | undefined;
      timezero?: boolean | undefined;
      lastStep?: boolean | undefined;
    },
  ): number | undefined {
    const entry = this.getCompiledFortranUnits().get(subName.toUpperCase());
    if (!entry) return undefined;

    const { unit, moduleAst, step } = entry;
    const locals: Record<string, number | boolean | string> = {
      ...moduleAst.moduleConstants,
      ...unit.signature.constants,
    };

    const formalArgs = unit.signature.args;
    for (let i = 0; i < formalArgs.length && i < args.length; i++) {
      locals[formalArgs[i]!] = args[i]!;
    }

    step({
      time: ctx?.time ?? 0,
      dt: ctx?.dt ?? 50e-6,
      firstStep: ctx?.firstStep ?? false,
      storf: ctx?.storf,
      stori: ctx?.stori,
      storl: ctx?.storl,
      timezero: ctx?.timezero,
      lastStep: ctx?.lastStep,
      locals,
    });

    const outSet = new Set(unit.signature.outputs.map((o) => o.toUpperCase()));
    const inOnlySet = new Set(
      unit.signature.inputs.filter((inp) => !outSet.has(inp.toUpperCase())).map((inp) => inp.toUpperCase()),
    );
    for (let i = 0; i < formalArgs.length && i < args.length; i++) {
      const formal = formalArgs[i]!;
      if (inOnlySet.has(formal.toUpperCase())) continue;
      const candidates = [locals[formal], locals[formal.toLowerCase()], locals[formal.toUpperCase()]];
      const orig = args[i]!;
      for (const c of candidates) {
        if (typeof c === "number" && c !== orig) {
          args[i] = c;
          break;
        }
      }
    }

    if (unit.kind === "function") {
      const retName = unit.returnVar ?? unit.signature.returnVar ?? unit.name;
      const retVal = locals[retName] ?? locals[retName.toLowerCase()] ?? locals[retName.toUpperCase()];
      return typeof retVal === "number" ? retVal : Number(retVal ?? 0);
    }
    return 0;
  }

  private tryAutoDiscoverMaster(): void {
    if (this.masterDiscoverAttempted) return;
    this.masterDiscoverAttempted = true;
    if (typeof process === "undefined" || !process.env) return;
    try {
      const nodeFs =
        typeof (process as { getBuiltinModule?: (m: string) => typeof import("node:fs") }).getBuiltinModule ===
        "function"
          ? (process as { getBuiltinModule: (m: string) => typeof import("node:fs") }).getBuiltinModule("node:fs")
          : undefined;
      if (!nodeFs) return;
      const candidates = [
        process.env["PSCAD_MASTER_LIB_PATH"],
        "master.pslx",
        ".pscad/master.pslx",
        ".cache/pscad-corpus/master.pslx",
        ".cache/pscad-corpus/DC-EMT_v0/master.pslx",
      ].filter((p): p is string => typeof p === "string" && p.length > 0);

      for (const cand of candidates) {
        if (nodeFs.existsSync(cand)) {
          const text = nodeFs.readFileSync(cand, "utf-8");
          this.registerSource("file:///master.pslx", text);
          break;
        }
      }
    } catch {
      // Environment does not support synchronous fs lookup; ignore
    }
  }

  registerMasterLibrary(text: string): void {
    this.registerSource("file:///master.pslx", text);
  }

  private projects(): Map<string, PscadProjectModel> {
    if (this.byName) return this.byName;
    if (!this.sources.has("file:///master.pslx")) {
      this.tryAutoDiscoverMaster();
    }
    const map = new Map<string, PscadProjectModel>();
    for (const [uri, text] of this.sources.entries()) {
      try {
        let cached = this.modelCache.get(uri);
        if (!cached || cached.text !== text) {
          const model = buildProjectModel(text);
          cached = { text, model };
          this.modelCache.set(uri, cached);
        }
        const m = cached.model;
        if (m.name) {
          if (!map.has(m.name)) map.set(m.name, m);
          const lower = m.name.toLowerCase();
          if (!map.has(lower)) map.set(lower, m);
        }
        if (uri.toLowerCase().endsWith("master.pslx")) {
          if (!map.has("master")) map.set("master", m);
        }
      } catch {
        // Unparseable sources simply do not contribute definitions.
      }
    }
    this.byName = map;
    return map;
  }

  private getModelForUri(uri: string, text: string): PscadProjectModel | undefined {
    try {
      let cached = this.modelCache.get(uri);
      if (!cached || cached.text !== text) {
        const model = buildProjectModel(text);
        cached = { text, model };
        this.modelCache.set(uri, cached);
        if (model.name) {
          this.nameByUri.set(uri, model.name);
        }
      }
      return cached.model;
    } catch {
      return undefined;
    }
  }

  private getProjectByLibraryName(libName: string): PscadProjectModel | undefined {
    if (this.byName) {
      return this.byName.get(libName) ?? this.byName.get(libName.toLowerCase());
    }
    const lowerLib = libName.toLowerCase();
    for (const [uri, text] of this.sources.entries()) {
      const fastName = this.nameByUri.get(uri);
      const isMasterMatch = lowerLib === "master" && uri.toLowerCase().endsWith("master.pslx");
      if (isMasterMatch || (fastName !== undefined && fastName.toLowerCase() === lowerLib)) {
        const m = this.getModelForUri(uri, text);
        if (m) return m;
      }
    }
    // Only build models for headerless entries rather than eagerly reparsing unrelated .pscx files.
    for (const [uri, text] of this.sources.entries()) {
      if (this.nameByUri.has(uri)) continue;
      const m = this.getModelForUri(uri, text);
      if (!m) continue;
      if (
        (m.name && m.name.toLowerCase() === lowerLib) ||
        (lowerLib === "master" && uri.toLowerCase().endsWith("master.pslx"))
      ) {
        return m;
      }
    }
    return undefined;
  }

  getRegisteredMasterProject(): PscadProjectModel | undefined {
    if (!this.sources.has("file:///master.pslx")) {
      this.tryAutoDiscoverMaster();
    }
    return this.getProjectByLibraryName("master");
  }

  registeredExternalDefinitions(): ExternalDefinitions | undefined {
    if (this.sources.size === 0) {
      this.tryAutoDiscoverMaster();
    }
    if (this.sources.size === 0) return undefined;
    return (lib: string, name: string): ModelDefinition | undefined => {
      return this.getProjectByLibraryName(lib)?.definitions.get(name);
    };
  }

  registeredPscadSourceTexts(): string[] {
    return [...this.sources.values()];
  }

  registeredPscadSourceEntries(): Array<{ uri: string; name?: string | undefined; text: string }> {
    const out: Array<{ uri: string; name?: string | undefined; text: string }> = [];
    for (const [uri, text] of this.sources.entries()) {
      out.push({ uri, name: this.nameByUri.get(uri), text });
    }
    return out;
  }

  getExternalLibraryRevisionKey(excludeProjectName?: string): string {
    const excl = excludeProjectName?.toLowerCase();
    const parts: string[] = [`F@${this.fortranRev}`];
    for (const uri of this.sources.keys()) {
      if (uri.toLowerCase().endsWith("master.pslx")) continue;
      const name = this.nameByUri.get(uri);
      if (excl && name && name.toLowerCase() === excl) continue;
      if (name && name.toLowerCase() === "master") continue;
      parts.push(`${uri}@${this.uriRevision.get(uri) ?? 0}`);
    }
    return parts.join("|");
  }

  getModelCacheSize(): number {
    return this.modelCache.size;
  }

  /** Returns the cached `PscadProjectModel` for a specific URI (building it on demand if registered). */
  getModel(uri: string): PscadProjectModel | undefined {
    const text = this.sources.get(uri);
    if (text === undefined) return undefined;
    const cached = this.modelCache.get(uri);
    if (cached && cached.text === text) return cached.model;
    this.projects();
    return this.modelCache.get(uri)?.model;
  }
}

export const defaultPscadWorkspaceRegistry = new PscadWorkspaceRegistry();

export function registerPscadSource(uri: string, text: string): void {
  defaultPscadWorkspaceRegistry.registerSource(uri, text);
}

export function unregisterPscadSource(uri: string): void {
  defaultPscadWorkspaceRegistry.unregisterSource(uri);
}

export function clearPscadSources(): void {
  defaultPscadWorkspaceRegistry.clearSources();
}

/** Registers a workspace Fortran (.f90/.f95/.f/.for) source file for PSCAD external subroutine/function resolution. */
export function registerPscadFortranSource(uri: string, text: string): void {
  defaultPscadWorkspaceRegistry.registerFortranSource(uri, text);
}

/** Unregisters a previously registered workspace Fortran source file. */
export function unregisterPscadFortranSource(uri: string): void {
  defaultPscadWorkspaceRegistry.unregisterFortranSource(uri);
}

/** Clears all registered workspace Fortran source files. */
export function clearPscadFortranSources(): void {
  defaultPscadWorkspaceRegistry.clearFortranSources();
}

/** Returns true if a subroutine or function with the given name is registered from workspace Fortran sources. */
export function hasRegisteredFortranUnit(subName: string): boolean {
  return defaultPscadWorkspaceRegistry.hasRegisteredFortranUnit(subName);
}

/**
 * Invokes a registered workspace Fortran SUBROUTINE or FUNCTION by name, passing positional
 * arguments by reference (mutating `args` in-place for INTENT(OUT)/INTENT(INOUT) parameters)
 * and returning the function result if the unit is a FUNCTION.
 */
export function invokeRegisteredFortranUnit(
  subName: string,
  args: number[],
  ctx?: {
    time?: number | undefined;
    dt?: number | undefined;
    firstStep?: boolean | undefined;
    storf?: Float64Array | undefined;
    stori?: Int32Array | undefined;
    storl?: Uint8Array | Int32Array | undefined;
    timezero?: boolean | undefined;
    lastStep?: boolean | undefined;
  },
): number | undefined {
  return defaultPscadWorkspaceRegistry.invokeRegisteredFortranUnit(subName, args, ctx);
}

/** Registers a master library text (e.g. from user-provided master.pslx). */
export function registerMasterLibrary(text: string): void {
  defaultPscadWorkspaceRegistry.registerMasterLibrary(text);
}

/** Returns the registered master library project model if one is registered or discovered. */
export function getRegisteredMasterProject(): PscadProjectModel | undefined {
  return defaultPscadWorkspaceRegistry.getRegisteredMasterProject();
}

/** Lookup suitable for `buildProjectModel`/`parsePscx`; `undefined` when nothing is registered. */
export function registeredExternalDefinitions(): ExternalDefinitions | undefined {
  return defaultPscadWorkspaceRegistry.registeredExternalDefinitions();
}

/** Raw texts of every registered source (used to resolve cross-file schematic modules). */
export function registeredPscadSourceTexts(): string[] {
  return defaultPscadWorkspaceRegistry.registeredPscadSourceTexts();
}

/** Registered sources with URI and fast header name metadata for selective submodule lookup. */
export function registeredPscadSourceEntries(): Array<{ uri: string; name?: string | undefined; text: string }> {
  return defaultPscadWorkspaceRegistry.registeredPscadSourceEntries();
}

/** Compact monotonic revision stamp covering non-master external library sources and workspace Fortran files. */
export function getExternalLibraryRevisionKey(excludeProjectName?: string): string {
  return defaultPscadWorkspaceRegistry.getExternalLibraryRevisionKey(excludeProjectName);
}
