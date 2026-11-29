// SPDX-License-Identifier: AGPL-3.0-or-later

import type { XmlElement } from "@modelscript/dsl/xml";
import { createZip, generateFmiLsEmtAnnotationXml } from "@modelscript/exchange";
import type { DiagramComponentSpec, LibrarySymbolStub, ModelscriptLibraryManifest } from "@modelscript/runtime";
import * as fs from "node:fs";
import * as path from "node:path";
import { readDefinitionForm } from "../model/definition-form.js";
import { buildProjectModel, type ModelDefinition } from "../model/pscad-model.js";

export interface PscadExtractOptions {
  /** Package name for `package.json` (defaults to project name). */
  packageName?: string | undefined;
  /** Package version (default `"0.1.0"`). */
  version?: string | undefined;
  /** Implementation stub language for component physics (default `"assemblyscript"`). */
  implLang?: "assemblyscript" | "c" | "fortran" | undefined;
  /** Include FlyBy/help comments & parameter descriptions (default `false` — stripped for clean-room IP safety). */
  includeComments?: boolean | undefined;
  /** Include raw `<graphic>` SVG/vector snippets if present (default `false`). */
  includeGraphics?: boolean | undefined;
  /** Include raw Fortran/Computations/Dsdyn/Dsout script segments (default `false`). */
  includeScripts?: boolean | undefined;
}

export interface ExtractedPscadPackage {
  packageJson: Record<string, unknown>;
  symbols: LibrarySymbolStub[];
  diagrams: DiagramComponentSpec[];
  files: Map<string, string>;
}

function sanitizeIdent(name: string): string {
  return name.replace(/[^A-Za-z0-9_]/g, "_");
}

interface RlcCompanionParams {
  rOhm: number;
  lHenry: number;
  cFarad: number;
  gFallback: number;
}

function parseParamWithUnit(raw: string, unitHint = ""): number | undefined {
  const num = Number.parseFloat(raw);
  if (!Number.isFinite(num)) return undefined;
  const bracketUnit = raw.match(/\[\s*([^\]]+)\s*\]/)?.[1] ?? "";
  const u = (bracketUnit || unitHint).trim().toLowerCase();
  if (u === "mohm" || u === "mω" || u === "mh" || u === "mf") return num * 1e-3;
  if (u === "uohm" || u === "uh" || u === "μh" || u === "uf" || u === "μf") return num * 1e-6;
  if (u === "nf") return num * 1e-9;
  if (u === "pf") return num * 1e-12;
  if (u === "kohm" || u === "kω") return num * 1e3;
  if (u === "mohm_mega" || u === "megohm") return num * 1e6;
  return num;
}

function extractRlcCompanionParams(
  def: ModelDefinition,
  paramMeta: ReadonlyArray<{ key: string; defaultValue: string; unit?: string | undefined }> = [],
): RlcCompanionParams {
  const entries: Array<{ key: string; val: number }> = [];
  const seen = new Set<string>();
  for (const p of paramMeta) {
    const val = parseParamWithUnit(p.defaultValue || def.params.get(p.key) || "", p.unit);
    if (val !== undefined) {
      entries.push({ key: p.key.trim().toLowerCase(), val });
      seen.add(p.key);
    }
  }
  for (const [k, v] of def.params.entries()) {
    if (seen.has(k)) continue;
    const val = parseParamWithUnit(v);
    if (val !== undefined) entries.push({ key: k.trim().toLowerCase(), val });
  }

  const pickByKeys = (candidates: readonly string[]): number | undefined => {
    for (const cand of candidates) {
      const hit = entries.find((e) => e.key === cand);
      if (hit !== undefined && hit.val >= 0) return hit.val;
    }
    return undefined;
  };

  const rOhm = pickByKeys(["r", "r1", "rohm", "r_ohm", "resistance", "rcls", "ron", "r_src", "r0"]) ?? 0.0;
  const lHenry = pickByKeys(["l", "l1", "lhenry", "l_henry", "l_h", "inductance", "l_leak", "l0"]) ?? 0.0;
  const cFarad = pickByKeys(["c", "c1", "cfarad", "c_farad", "c_f", "capacitance", "c0"]) ?? 0.0;
  const gVal = pickByKeys(["g", "g1", "conductance", "g_shunt"]);
  const gFallback = gVal !== undefined && gVal > 0 ? gVal : 1e-6;

  return { rOhm, lHenry, cFarad, gFallback };
}

function fmtFloat(n: number): string {
  if (!Number.isFinite(n)) return "0.0";
  const s = String(n);
  return s.includes(".") || s.includes("e") || s.includes("E") ? s : `${s}.0`;
}

function generateAssemblyScriptStub(
  def: ModelDefinition,
  paramKeys: string[],
  paramMeta: ReadonlyArray<{ key: string; defaultValue: string; unit?: string | undefined }> = [],
): string {
  const safe = sanitizeIdent(def.name);
  const { rOhm, lHenry, cFarad, gFallback } = extractRlcCompanionParams(def, paramMeta);
  const paramComments = paramKeys.map((k) => `//   param: ${k}`).join("\n");
  return [
    `// Clean-room AssemblyScript/WASM fmi-ls-emt Norton-companion for PSCAD component '${def.name}'`,
    `// Implements Dommel trapezoidal conductance stamping (gEq) and history current updates (iHist).`,
    paramComments || "//   (no parameters)",
    ``,
    `const R_OHM: f64 = ${fmtFloat(rOhm)};`,
    `const L_HENRY: f64 = ${fmtFloat(lHenry)};`,
    `const C_FARAD: f64 = ${fmtFloat(cFarad)};`,
    `const G_FALLBACK: f64 = ${fmtFloat(gFallback)};`,
    ``,
    `const iHistL = new Float64Array(3);`,
    `const iHistC = new Float64Array(3);`,
    ``,
    `function computeConductanceTerms(dtSec: f64): StaticArray<f64> {`,
    `  const dt = dtSec > 1e-9 ? dtSec : 50e-6;`,
    `  const gL: f64 = L_HENRY > 0.0 ? dt / (2.0 * L_HENRY + R_OHM * dt) : 0.0;`,
    `  const alphaL: f64 = L_HENRY > 0.0 ? (2.0 * L_HENRY - R_OHM * dt) / (2.0 * L_HENRY + R_OHM * dt) : 0.0;`,
    `  const gC: f64 = C_FARAD > 0.0 ? (2.0 * C_FARAD) / dt : 0.0;`,
    `  const gR: f64 = (L_HENRY <= 0.0 && R_OHM > 0.0) ? (1.0 / R_OHM) : 0.0;`,
    `  const gRaw = gL + gC + gR;`,
    `  const gEqDiag: f64 = gRaw > 0.0 ? gRaw : G_FALLBACK;`,
    `  const terms = new StaticArray<f64>(4);`,
    `  terms[0] = gEqDiag;`,
    `  terms[1] = gL;`,
    `  terms[2] = alphaL;`,
    `  terms[3] = gC;`,
    `  return terms;`,
    `}`,
    ``,
    `export function ${safe}_stampCompanion(tSec: f64, dtSec: f64, gEqPtr: usize, iHistPtr: usize): void {`,
    `  const terms = computeConductanceTerms(dtSec);`,
    `  const gEqDiag = terms[0];`,
    `  for (let i: i32 = 0; i < 9; i++) {`,
    `    store<f64>(gEqPtr + (<usize>i << 3), (i == 0 || i == 4 || i == 8) ? gEqDiag : 0.0);`,
    `  }`,
    `  store<f64>(iHistPtr + 0, iHistL[0] + iHistC[0]);`,
    `  store<f64>(iHistPtr + 8, iHistL[1] + iHistC[1]);`,
    `  store<f64>(iHistPtr + 16, iHistL[2] + iHistC[2]);`,
    `}`,
    ``,
    `export function ${safe}_doStep(tSec: f64, dtSec: f64, vNodePtr: usize): void {`,
    `  const terms = computeConductanceTerms(dtSec);`,
    `  const gL = terms[1];`,
    `  const alphaL = terms[2];`,
    `  const gC = terms[3];`,
    `  for (let p: i32 = 0; p < 3; p++) {`,
    `    const v = load<f64>(vNodePtr + (<usize>p << 3));`,
    `    if (gL > 0.0) {`,
    `      const iL = gL * v + iHistL[p];`,
    `      iHistL[p] = alphaL * iL + gL * v;`,
    `    }`,
    `    if (gC > 0.0) {`,
    `      const iC = gC * v + iHistC[p];`,
    `      iHistC[p] = -iC - gC * v;`,
    `    }`,
    `  }`,
    `}`,
    ``,
  ].join("\n");
}

function generateCStub(
  def: ModelDefinition,
  paramKeys: string[],
  paramMeta: ReadonlyArray<{ key: string; defaultValue: string; unit?: string | undefined }> = [],
): string {
  const safe = sanitizeIdent(def.name);
  const { rOhm, lHenry, cFarad, gFallback } = extractRlcCompanionParams(def, paramMeta);
  const paramComments = paramKeys.map((k) => ` *   param: ${k}`).join("\n");
  return [
    `/* Clean-room C/WASM fmi-ls-emt Norton-companion for PSCAD component '${def.name}' */`,
    `/*`,
    paramComments || " *   (no parameters)",
    ` */`,
    `#include <stdint.h>`,
    ``,
    `static const double ${safe}_R_OHM = ${fmtFloat(rOhm)};`,
    `static const double ${safe}_L_HENRY = ${fmtFloat(lHenry)};`,
    `static const double ${safe}_C_FARAD = ${fmtFloat(cFarad)};`,
    `static const double ${safe}_G_FALLBACK = ${fmtFloat(gFallback)};`,
    `static double ${safe}_iHistL[3] = {0.0, 0.0, 0.0};`,
    `static double ${safe}_iHistC[3] = {0.0, 0.0, 0.0};`,
    ``,
    `static void ${safe}_terms(double dtSec, double* gEqDiag, double* gL, double* alphaL, double* gC) {`,
    `  double dt = dtSec > 1e-9 ? dtSec : 50e-6;`,
    `  *gL = ${safe}_L_HENRY > 0.0 ? dt / (2.0 * ${safe}_L_HENRY + ${safe}_R_OHM * dt) : 0.0;`,
    `  *alphaL = ${safe}_L_HENRY > 0.0 ? (2.0 * ${safe}_L_HENRY - ${safe}_R_OHM * dt) / (2.0 * ${safe}_L_HENRY + ${safe}_R_OHM * dt) : 0.0;`,
    `  *gC = ${safe}_C_FARAD > 0.0 ? (2.0 * ${safe}_C_FARAD) / dt : 0.0;`,
    `  double gR = (${safe}_L_HENRY <= 0.0 && ${safe}_R_OHM > 0.0) ? (1.0 / ${safe}_R_OHM) : 0.0;`,
    `  double gRaw = *gL + *gC + gR;`,
    `  *gEqDiag = gRaw > 0.0 ? gRaw : ${safe}_G_FALLBACK;`,
    `}`,
    ``,
    `void ${safe}_stampCompanion(double tSec, double dtSec, double* gEq, double* iHist) {`,
    `  (void)tSec;`,
    `  double gEqDiag = 0.0, gL = 0.0, alphaL = 0.0, gC = 0.0;`,
    `  ${safe}_terms(dtSec, &gEqDiag, &gL, &alphaL, &gC);`,
    `  for (int i = 0; i < 9; i++) {`,
    `    gEq[i] = (i == 0 || i == 4 || i == 8) ? gEqDiag : 0.0;`,
    `  }`,
    `  for (int p = 0; p < 3; p++) {`,
    `    iHist[p] = ${safe}_iHistL[p] + ${safe}_iHistC[p];`,
    `  }`,
    `}`,
    ``,
    `void ${safe}_doStep(double tSec, double dtSec, const double* vNode) {`,
    `  (void)tSec;`,
    `  double gEqDiag = 0.0, gL = 0.0, alphaL = 0.0, gC = 0.0;`,
    `  ${safe}_terms(dtSec, &gEqDiag, &gL, &alphaL, &gC);`,
    `  for (int p = 0; p < 3; p++) {`,
    `    double v = vNode[p];`,
    `    if (gL > 0.0) {`,
    `      double iL = gL * v + ${safe}_iHistL[p];`,
    `      ${safe}_iHistL[p] = alphaL * iL + gL * v;`,
    `    }`,
    `    if (gC > 0.0) {`,
    `      double iC = gC * v + ${safe}_iHistC[p];`,
    `      ${safe}_iHistC[p] = -iC - gC * v;`,
    `    }`,
    `  }`,
    `}`,
    ``,
  ].join("\n");
}

function generateFortranStub(
  def: ModelDefinition,
  paramKeys: string[],
  paramMeta: ReadonlyArray<{ key: string; defaultValue: string; unit?: string | undefined }> = [],
): string {
  const safe = sanitizeIdent(def.name);
  const { rOhm, lHenry, cFarad, gFallback } = extractRlcCompanionParams(def, paramMeta);
  const paramComments = paramKeys.map((k) => `!   param: ${k}`).join("\n");
  return [
    `! Clean-room Fortran fmi-ls-emt Norton-companion for PSCAD component '${def.name}'`,
    paramComments || "!   (no parameters)",
    `module ${safe}_norton_state`,
    `  use iso_c_binding`,
    `  implicit none`,
    `  real(c_double), parameter :: R_OHM = ${fmtFloat(rOhm)}d0`,
    `  real(c_double), parameter :: L_HENRY = ${fmtFloat(lHenry)}d0`,
    `  real(c_double), parameter :: C_FARAD = ${fmtFloat(cFarad)}d0`,
    `  real(c_double), parameter :: G_FALLBACK = ${fmtFloat(gFallback)}d0`,
    `  real(c_double) :: i_hist_l(3) = 0.0d0`,
    `  real(c_double) :: i_hist_c(3) = 0.0d0`,
    `end module ${safe}_norton_state`,
    ``,
    `subroutine ${safe}_stamp_companion(t_sec, dt_sec, g_eq, i_hist) bind(C)`,
    `  use iso_c_binding`,
    `  use ${safe}_norton_state`,
    `  implicit none`,
    `  real(c_double), value :: t_sec, dt_sec`,
    `  real(c_double), intent(out) :: g_eq(9), i_hist(3)`,
    `  real(c_double) :: dt, g_l, g_c, g_r, g_raw, g_eq_diag`,
    `  dt = merge(dt_sec, 50.0d-6, dt_sec > 1.0d-9)`,
    `  g_l = merge(dt / (2.0d0 * L_HENRY + R_OHM * dt), 0.0d0, L_HENRY > 0.0d0)`,
    `  g_c = merge((2.0d0 * C_FARAD) / dt, 0.0d0, C_FARAD > 0.0d0)`,
    `  g_r = merge(1.0d0 / R_OHM, 0.0d0, L_HENRY <= 0.0d0 .and. R_OHM > 0.0d0)`,
    `  g_raw = g_l + g_c + g_r`,
    `  g_eq_diag = merge(g_raw, G_FALLBACK, g_raw > 0.0d0)`,
    `  g_eq = 0.0d0`,
    `  g_eq(1) = g_eq_diag`,
    `  g_eq(5) = g_eq_diag`,
    `  g_eq(9) = g_eq_diag`,
    `  i_hist = i_hist_l + i_hist_c`,
    `end subroutine ${safe}_stamp_companion`,
    ``,
    `subroutine ${safe}_do_step(t_sec, dt_sec, v_node) bind(C)`,
    `  use iso_c_binding`,
    `  use ${safe}_norton_state`,
    `  implicit none`,
    `  real(c_double), value :: t_sec, dt_sec`,
    `  real(c_double), intent(in) :: v_node(3)`,
    `  real(c_double) :: dt, g_l, alpha_l, g_c, i_l, i_c`,
    `  integer :: p`,
    `  dt = merge(dt_sec, 50.0d-6, dt_sec > 1.0d-9)`,
    `  g_l = merge(dt / (2.0d0 * L_HENRY + R_OHM * dt), 0.0d0, L_HENRY > 0.0d0)`,
    `  alpha_l = merge((2.0d0 * L_HENRY - R_OHM * dt) / (2.0d0 * L_HENRY + R_OHM * dt), 0.0d0, L_HENRY > 0.0d0)`,
    `  g_c = merge((2.0d0 * C_FARAD) / dt, 0.0d0, C_FARAD > 0.0d0)`,
    `  do p = 1, 3`,
    `    if (g_l > 0.0d0) then`,
    `      i_l = g_l * v_node(p) + i_hist_l(p)`,
    `      i_hist_l(p) = alpha_l * i_l + g_l * v_node(p)`,
    `    end if`,
    `    if (g_c > 0.0d0) then`,
    `      i_c = g_c * v_node(p) + i_hist_c(p)`,
    `      i_hist_c(p) = -i_c - g_c * v_node(p)`,
    `    end if`,
    `  end do`,
    `end subroutine ${safe}_do_step`,
    ``,
  ].join("\n");
}

function buildFmuXmls(
  def: ModelDefinition,
  paramKeys: string[],
  description?: string,
): {
  modelDescriptionXml: string;
  terminalsAndIconsXml: string;
} {
  const safe = sanitizeIdent(def.name);
  const elecPorts = def.ports.filter((p) => p.electype > 0 || p.dim > 1);
  const terminalBindings = (elecPorts.length > 0 ? elecPorts : [{ name: "Term", dim: 3 }]).map((p) => ({
    terminalName: p.name,
    phases: p.dim > 1 ? 3 : 1,
    vNodeVar: `${p.name}_v`,
    gEqVar: `${p.name}_G_eq`,
    iHistVar: `${p.name}_I_hist`,
  }));

  const fmiLsEmtAnn = generateFmiLsEmtAnnotationXml({
    version: "1.0",
    supportsHalfStepCda: true,
    supportsNewtonIteration: false,
    terminals: terminalBindings,
  });

  const paramVars = paramKeys
    .map(
      (k, idx) =>
        `    <Float64 name="${k}" valueReference="${idx + 1}" causality="parameter" variability="fixed" start="0.0"/>`,
    )
    .join("\n");

  const modelDescriptionXml = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<fmiModelDescription fmiVersion="3.0" modelName="${safe}" instantiationToken="{${safe}-emt}">`,
    ...(description ? [`  <!-- ${description.replace(/--/g, "-")} -->`] : []),
    `  <CoSimulation modelIdentifier="${safe}"/>`,
    `  <ModelVariables>`,
    paramVars,
    `  </ModelVariables>`,
    `  <Annotations>`,
    fmiLsEmtAnn
      .split("\n")
      .map((l) => `    ${l}`)
      .join("\n"),
    `  </Annotations>`,
    `</fmiModelDescription>`,
    ``,
  ].join("\n");

  const termEls = def.ports
    .map((p) => {
      const kind = p.electype > 0 || p.dim > 1 ? "electrical" : "signal";
      return [
        `    <Terminal name="${p.name}" terminalKind="${kind}">`,
        `      <Position x="${p.x}" y="${p.y}"/>`,
        `    </Terminal>`,
      ].join("\n");
    })
    .join("\n");

  const terminalsAndIconsXml = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<fmiTerminalsAndIcons fmiVersion="3.0">`,
    `  <Terminals>`,
    termEls,
    `  </Terminals>`,
    `</fmiTerminalsAndIcons>`,
    ``,
  ].join("\n");

  return { modelDescriptionXml, terminalsAndIconsXml };
}

/**
 * Extracts a `.pscx` or `.pslx` file into a `package.json#modelscript` library package
 * with IP stripping enabled by default and AssemblyScript/C/Fortran + FMI 3.0 (`fmi-ls-emt`) stubs.
 */
export function extractPscadLibraryPackage(
  pscxOrPslxText: string,
  options: PscadExtractOptions = {},
): ExtractedPscadPackage {
  const model = buildProjectModel(pscxOrPslxText);
  const pkgName = options.packageName ?? `@modelscript/pscad-${sanitizeIdent(model.name || "library").toLowerCase()}`;
  const version = options.version ?? "0.1.0";
  const implLang = options.implLang ?? "assemblyscript";
  const includeComments = options.includeComments ?? false;
  const includeGraphics = options.includeGraphics ?? false;
  const includeScripts = options.includeScripts ?? false;

  const symbols: LibrarySymbolStub[] = [];
  const diagrams: DiagramComponentSpec[] = [];
  const files = new Map<string, string>();

  for (const def of model.definitions.values()) {
    const form = readDefinitionForm(def);
    const paramList: Array<{
      key: string;
      label: string;
      kind: string;
      defaultValue: string;
      unit?: string;
      description?: string;
    }> = [];
    const seenKeys = new Set<string>();

    if (form) {
      for (const cat of form.categories) {
        for (const p of cat.parameters) {
          if (seenKeys.has(p.name)) continue;
          seenKeys.add(p.name);
          paramList.push({
            key: p.name,
            label: includeComments ? p.label : p.name,
            kind: p.type === "Choice" || p.type === "Text" ? "string" : "number",
            defaultValue: p.defaultValue || def.params.get(p.name) || "",
            ...(p.unit ? { unit: p.unit } : {}),
            ...(includeComments && p.unit ? { description: `Unit: ${p.unit}` } : {}),
          });
        }
      }
    }
    for (const [k, v] of def.params.entries()) {
      if (seenKeys.has(k)) continue;
      seenKeys.add(k);
      paramList.push({ key: k, label: k, kind: "number", defaultValue: v });
    }

    const namePath = `${model.name}:${def.name}`;
    const paramKeys = paramList.map((p) => p.key);
    const flyByDesc = includeComments && def.flyBy ? def.flyBy.summary : undefined;

    symbols.push({
      name: def.name,
      kind: "pscad_component",
      ruleName: "UserCmpDefn",
      namePath,
      exports: paramKeys,
      inherits: [],
      metadata: {
        label: def.name,
        domain: def.ports.some((p) => p.electype > 0 || p.dim > 1) ? "electrical" : "control",
        parameters: paramList,
        ...(flyByDesc ? { description: flyByDesc } : {}),
      },
    });

    let svgSnippet: string | undefined;
    if (includeGraphics) {
      const findGraphic = (el: XmlElement): XmlElement | undefined => {
        for (const ch of el.children) {
          if (ch.name.toLowerCase() === "graphic") return ch;
          const nested = findGraphic(ch);
          if (nested) return nested;
        }
        return undefined;
      };
      const graphicEl = findGraphic(def.element);
      if (graphicEl) {
        svgSnippet = pscxOrPslxText.slice(graphicEl.start, graphicEl.end);
      }
    }

    diagrams.push({
      namePath,
      label: def.name,
      domain: def.ports.some((p) => p.electype > 0 || p.dim > 1) ? "electrical" : "control",
      width: 64,
      height: Math.max(48, def.ports.length * 20),
      ports: def.ports.map((p) => ({
        name: p.name,
        kind: p.electype > 0 || p.dim > 1 ? "electrical" : "signal",
        side: Math.abs(p.x) >= Math.abs(p.y) ? (p.x < 0 ? "left" : "right") : p.y < 0 ? "top" : "bottom",
        dx: p.x,
        dy: p.y,
      })),
      ...(svgSnippet ? { svg: svgSnippet } : {}),
    });

    const safe = sanitizeIdent(def.name);
    if (implLang === "c") {
      files.set(`src/${safe}.c`, generateCStub(def, paramKeys, paramList));
    } else if (implLang === "fortran") {
      files.set(`src/${safe}.f90`, generateFortranStub(def, paramKeys, paramList));
    } else {
      files.set(`src/${safe}.ts`, generateAssemblyScriptStub(def, paramKeys, paramList));
    }

    if (includeScripts && def.scripts) {
      for (const [segName, seg] of def.scripts.entries()) {
        files.set(`src/legacy/${safe}.${segName}.txt`, seg.content);
      }
    }

    const { modelDescriptionXml, terminalsAndIconsXml } = buildFmuXmls(def, paramKeys, flyByDesc);
    files.set(`fmus/${safe}/modelDescription.xml`, modelDescriptionXml);
    files.set(`fmus/${safe}/terminalsAndIcons.xml`, terminalsAndIconsXml);
  }

  const manifest: ModelscriptLibraryManifest = {
    category: "library",
    language: "pscad",
    symbols: "./dist/symbols.json",
    diagrams: "./dist/diagrams.json",
    runtime: {
      wasm: "./dist/runtime.wasm",
      fmus: "./fmus/",
    },
  };

  const packageJson: Record<string, unknown> = {
    name: pkgName,
    version,
    type: "module",
    scripts: implLang === "assemblyscript" ? { build: "asc src/index.ts --outFile dist/runtime.wasm --optimize" } : {},
    modelscript: manifest,
  };

  if (implLang === "assemblyscript") {
    const indexExports = Array.from(model.definitions.values())
      .map((d) => `export * from "./${sanitizeIdent(d.name)}.js";`)
      .join("\n");
    files.set("src/index.ts", indexExports + "\n");
  }

  files.set("package.json", JSON.stringify(packageJson, null, 2) + "\n");
  files.set("dist/symbols.json", JSON.stringify(symbols, null, 2) + "\n");
  files.set("dist/diagrams.json", JSON.stringify(diagrams, null, 2) + "\n");

  return { packageJson, symbols, diagrams, files };
}

/**
 * Writes an `ExtractedPscadPackage` to disk at `outDir`.
 */
export function writeExtractedPscadPackage(outDir: string, extracted: ExtractedPscadPackage): void {
  for (const [relPath, content] of extracted.files.entries()) {
    const full = path.join(outDir, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf-8");
  }
}

/**
 * Builds an `.fmu` zip archive for a single component inside an extracted `package.json#modelscript`
 * library directory (including `modelDescription.xml`, `terminalsAndIcons.xml`, and optional `runtime.wasm`).
 */
export function buildFmuFromLibraryPackage(pkgDir: string, componentName: string, outFmuPath: string): Uint8Array {
  const safe = sanitizeIdent(componentName);
  const fmuDir = path.join(pkgDir, "fmus", safe);
  const mdPath = path.join(fmuDir, "modelDescription.xml");
  if (!fs.existsSync(mdPath)) {
    throw new Error(`Component FMU metadata not found at ${mdPath}`);
  }

  const zipFiles = new Map<string, Uint8Array>();
  zipFiles.set("modelDescription.xml", fs.readFileSync(mdPath));

  const tiPath = path.join(fmuDir, "terminalsAndIcons.xml");
  if (fs.existsSync(tiPath)) {
    zipFiles.set("terminalsAndIcons.xml", fs.readFileSync(tiPath));
  }

  const wasmPath = path.join(pkgDir, "dist", "runtime.wasm");
  if (fs.existsSync(wasmPath)) {
    zipFiles.set("binaries/wasm32/runtime.wasm", fs.readFileSync(wasmPath));
  }

  const bytes = createZip(zipFiles);
  fs.mkdirSync(path.dirname(outFmuPath), { recursive: true });
  fs.writeFileSync(outFmuPath, bytes);
  return bytes;
}
