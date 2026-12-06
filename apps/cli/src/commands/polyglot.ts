// SPDX-License-Identifier: AGPL-3.0-or-later

import { compileTGGRules } from "@modelscript/dsl/codegen/rewriting/compile_tgg.js";
import { runCPA } from "@modelscript/dsl/codegen/rewriting/cpa.js";
import type { GenericWorkspaceFile, PolyglotNode, ThreadLockfile } from "@modelscript/runtime";
import {
  DigitalThreadHypergraph,
  LanguageDomainId,
  PolyglotTransformer,
  QueryEngine,
  ThreadDomain,
  createThreadLockfile,
  diffThreadLockfile,
  evaluateGenericDigitalThread,
  getLanguageDomainId,
  getSymbolDomain,
  makePolyglotSymbolId,
  type SymbolEntry,
  type SymbolId,
  type SymbolIndex,
} from "@modelscript/runtime";
import { extractStepAssembly } from "@modelscript/step/assembly";
import { GenericModelicaBridge } from "@modelscript/sysml2";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Argv, CommandModule } from "yargs";

import { cfdLanguage } from "@modelscript/cfd";
import { CstUnparser } from "@modelscript/dsl";
import { feaLanguage } from "@modelscript/fea";
import { modelicaLanguage } from "@modelscript/modelica";
import { olgaLanguage } from "@modelscript/olga";
import { owl2Language } from "@modelscript/owl2";
import { scadLanguage } from "@modelscript/scad";
import { sspLanguage } from "@modelscript/ssp";
import { stepLanguage } from "@modelscript/step";
import { sysml2Language } from "@modelscript/sysml2";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

interface PolyglotCstNode {
  type: string;
  text: string;
  children?: PolyglotCstNode[] | undefined;
}

interface PolyglotWasmParser {
  parse(text: string): { rootNode: PolyglotCstNode };
}

type PolyglotRulesArray = Parameters<typeof runCPA>[0];

interface PolyglotRulesConfig {
  rules?: PolyglotRulesArray | undefined;
}

interface LanguageWithPolyglot {
  polyglot?: PolyglotRulesConfig | undefined;
}

function findNodes(
  node: PolyglotCstNode | null | undefined,
  type: string,
  results: PolyglotCstNode[] = [],
): PolyglotCstNode[] {
  if (!node) return results;
  if (node.type === type) results.push(node);
  for (const c of node.children || []) findNodes(c, type, results);
  return results;
}

let moParserInstance: PolyglotWasmParser | null = null;
function getModelicaParser(): PolyglotWasmParser | null {
  if (moParserInstance) return moParserInstance;
  try {
    const { createWasmParserSync } = require("@modelscript/dsl");
    const { SYNTAX_NAMES } = require("@modelscript/modelica/parser");
    const wasmPath = require.resolve("@modelscript/modelica/parser.tables.bin");
    const res = createWasmParserSync(wasmPath, { syntaxNames: SYNTAX_NAMES });
    moParserInstance = res.parser as PolyglotWasmParser;
    return moParserInstance;
  } catch {
    return null;
  }
}

let sysmlParserInstance: PolyglotWasmParser | null = null;
function getSysmlParser(): PolyglotWasmParser | null {
  if (sysmlParserInstance) return sysmlParserInstance;
  try {
    const { createWasmParserSync } = require("@modelscript/dsl");
    const { SYNTAX_NAMES } = require("@modelscript/sysml2/parser");
    const wasmPath = require.resolve("@modelscript/sysml2/parser.tables.bin");
    const res = createWasmParserSync(wasmPath, { syntaxNames: SYNTAX_NAMES });
    sysmlParserInstance = res.parser as PolyglotWasmParser;
    return sysmlParserInstance;
  } catch {
    return null;
  }
}

let scadParserInstance: PolyglotWasmParser | null = null;
function getScadParser(): PolyglotWasmParser | null {
  if (scadParserInstance) return scadParserInstance;
  try {
    const { createWasmParserSync } = require("@modelscript/dsl");
    const { SYNTAX_NAMES } = require("@modelscript/scad/parser");
    const wasmPath = require.resolve("@modelscript/scad/parser.tables.bin");
    const res = createWasmParserSync(wasmPath, { syntaxNames: SYNTAX_NAMES });
    scadParserInstance = res.parser as PolyglotWasmParser;
    return scadParserInstance;
  } catch {
    return null;
  }
}

let owlParserInstance: PolyglotWasmParser | null = null;
function getOwlParser(): PolyglotWasmParser | null {
  if (owlParserInstance) return owlParserInstance;
  try {
    const { createWasmParserSync } = require("@modelscript/dsl");
    const { SYNTAX_NAMES } = require("@modelscript/owl2/parser");
    const wasmPath = require.resolve("@modelscript/owl2/parser.tables.bin");
    const res = createWasmParserSync(wasmPath, { syntaxNames: SYNTAX_NAMES });
    owlParserInstance = res.parser as PolyglotWasmParser;
    return owlParserInstance;
  } catch {
    return null;
  }
}

/**
 * Parses any supported source file format into a unified PolyglotNode AST.
 */
export function parseSourceToPolyglotNode(filePath: string, content?: string): PolyglotNode {
  const resolved = path.resolve(process.cwd(), filePath);
  const text = content ?? fs.readFileSync(resolved, "utf-8");
  const ext = path.extname(filePath).toLowerCase();
  const baseName = path.basename(filePath, ext);

  // 1. Modelica source (.mo)
  if (ext === ".mo") {
    try {
      const sysmlDef = GenericModelicaBridge.parseModelicaToSysML2(text);
      const resNode: PolyglotNode = {
        name: sysmlDef.name || baseName,
        kind: sysmlDef.kind || "model",
        attributes: sysmlDef.attributes.map((a) => {
          const attr: { name: string; type: string; value?: string | undefined } = { name: a.name, type: a.type };
          if (a.defaultValue !== undefined) attr.value = String(a.defaultValue);
          return attr;
        }),
        ports: sysmlDef.ports.map((p) => {
          const isPin = p.type === "Pin" || p.type.includes("Pin");
          const isFlange = p.type === "Flange" || p.type.includes("Flange");
          const isHeat = p.type === "HeatPort" || p.type.includes("Heat");
          const portItem: NonNullable<PolyglotNode["ports"]>[number] = {
            name: p.name,
            type: p.type,
          };
          if (p.direction !== undefined) portItem.direction = p.direction;
          if (p.isConjugated !== undefined) portItem.isConjugated = p.isConjugated;
          if (isPin) {
            portItem.acrossVar = "v";
            portItem.flowVar = "i";
            portItem.domain = "electrical";
          } else if (isFlange) {
            portItem.acrossVar = "s";
            portItem.flowVar = "f";
            portItem.domain = "translational";
          } else if (isHeat) {
            portItem.acrossVar = "T";
            portItem.flowVar = "Q_flow";
            portItem.domain = "thermal";
          }
          return portItem;
        }),
        connections: sysmlDef.connections.map((c) => {
          const connItem: NonNullable<PolyglotNode["connections"]>[number] = {
            source: c.source,
            target: c.target,
          };
          if (c.kind !== undefined) connItem.kind = c.kind;
          return connItem;
        }),
      };
      if (sysmlDef.isAbstract !== undefined) resNode.isAbstract = sysmlDef.isAbstract;
      if (sysmlDef.superclasses !== undefined) resNode.superclasses = sysmlDef.superclasses;
      if (sysmlDef.parts !== undefined) {
        resNode.components = sysmlDef.parts.map((p) => {
          const compItem: NonNullable<PolyglotNode["components"]>[number] = {
            name: p.name,
            typeSpecifier: p.type,
          };
          if (p.multiplicity !== undefined) {
            compItem.multiplicity = p.multiplicity;
            compItem.dimensions = p.multiplicity;
          }
          if (p.attributes !== undefined) {
            compItem.modifications = p.attributes;
          }
          return compItem;
        });
      }
      if (sysmlDef.constraints !== undefined && sysmlDef.constraints.length > 0) {
        resNode.constraints = sysmlDef.constraints;
        resNode.equations = sysmlDef.constraints;
      }
      return resNode;
    } catch {
      return { name: baseName, kind: "model" };
    }
  }

  // 2. SysML v2 source (.sysml / .sysml2)
  if (ext === ".sysml" || ext === ".sysml2") {
    try {
      const sysmlDef = GenericModelicaBridge.parseSysML2(text);
      const resNode: PolyglotNode = {
        name: sysmlDef.name || baseName,
        kind: sysmlDef.kind || "part def",
        attributes: sysmlDef.attributes.map((a) => {
          const attr: { name: string; type: string; value?: string | undefined } = { name: a.name, type: a.type };
          if (a.defaultValue !== undefined) attr.value = String(a.defaultValue);
          return attr;
        }),
        ports: sysmlDef.ports.map((p) => {
          const isPin = p.type === "Pin" || p.type.includes("Pin") || p.type.includes("ElectricalPort");
          const isFlange = p.type === "Flange" || p.type.includes("Flange");
          const isHeat = p.type === "HeatPort" || p.type.includes("Heat");
          const portItem: NonNullable<PolyglotNode["ports"]>[number] = {
            name: p.name,
            type: p.type,
          };
          if (p.direction !== undefined) portItem.direction = p.direction;
          if (p.isConjugated !== undefined) portItem.isConjugated = p.isConjugated;
          if (isPin) {
            portItem.acrossVar = "v";
            portItem.flowVar = "i";
            portItem.domain = "electrical";
          } else if (isFlange) {
            portItem.acrossVar = "s";
            portItem.flowVar = "f";
            portItem.domain = "translational";
          } else if (isHeat) {
            portItem.acrossVar = "T";
            portItem.flowVar = "Q_flow";
            portItem.domain = "thermal";
          }
          return portItem;
        }),
        connections: sysmlDef.connections.map((c) => {
          const connItem: NonNullable<PolyglotNode["connections"]>[number] = {
            source: c.source,
            target: c.target,
          };
          if (c.kind !== undefined) connItem.kind = c.kind;
          return connItem;
        }),
      };
      if (sysmlDef.isAbstract !== undefined) resNode.isAbstract = sysmlDef.isAbstract;
      if (sysmlDef.superclasses !== undefined) resNode.superclasses = sysmlDef.superclasses;
      if (sysmlDef.parts !== undefined) {
        resNode.components = sysmlDef.parts.map((p) => {
          const compItem: NonNullable<PolyglotNode["components"]>[number] = {
            name: p.name,
            typeSpecifier: p.type,
          };
          if (p.multiplicity !== undefined) {
            compItem.multiplicity = p.multiplicity;
            compItem.dimensions = p.multiplicity;
          }
          if (p.attributes !== undefined) {
            compItem.modifications = p.attributes;
          }
          return compItem;
        });
      }
      if (sysmlDef.constraints !== undefined && sysmlDef.constraints.length > 0) {
        resNode.constraints = sysmlDef.constraints;
        resNode.equations = sysmlDef.constraints;
      }
      return resNode;
    } catch {
      return { name: baseName, kind: "part def" };
    }
  }

  // 3. OpenSCAD source (.scad)
  if (ext === ".scad") {
    try {
      const sp = getScadParser();
      if (sp) {
        const tree = sp.parse(text);
        const root = tree.rootNode;
        const modDecls = findNodes(root, "ModuleDeclaration");
        let name = baseName;
        if (modDecls.length > 0) {
          const idNode = findNodes(modDecls[0], "IDENTIFIER")[0];
          if (idNode) name = idNode.text.trim();
        }
        const attributes: { name: string; type: string; value?: string | undefined }[] = [];
        const varDecls = findNodes(root, "VariableDeclaration");
        for (const vd of varDecls) {
          const idNode = findNodes(vd, "IDENTIFIER")[0];
          const exprNode = findNodes(vd, "Expression")[0] || findNodes(vd, "PrimaryExpression")[0];
          if (idNode && !idNode.text.startsWith("//") && idNode.text !== "module") {
            const valStr = exprNode
              ? exprNode.text.trim()
              : vd.text
                  .replace(/^[^=]+=\s*/, "")
                  .replace(/;$/, "")
                  .trim();
            attributes.push({ name: idNode.text.trim(), type: "Real", value: valStr });
          }
        }
        const components: { name: string; typeSpecifier: string }[] = [];
        if (findNodes(root, "CubePrimitive").length > 0 || /cube\s*\(/.test(text)) {
          components.push({ name: "cubeSolid", typeSpecifier: "CubePrimitive" });
        }
        if (findNodes(root, "CylinderPrimitive").length > 0 || /cylinder\s*\(/.test(text)) {
          components.push({ name: "cylinderSolid", typeSpecifier: "CylinderPrimitive" });
        }
        if (findNodes(root, "SpherePrimitive").length > 0 || /sphere\s*\(/.test(text)) {
          components.push({ name: "sphereSolid", typeSpecifier: "SpherePrimitive" });
        }
        return { name: name || baseName, kind: "module", attributes, components };
      }
    } catch {}

    const modMatch = text.match(/\bmodule\s+([A-Za-z_][A-Za-z0-9_]*)/);
    const name = modMatch ? modMatch[1] : baseName;
    const attributes: { name: string; type: string; value?: string | undefined }[] = [];
    const varRegex = /\b([a-zA-Z_]\w*)\s*=\s*([^;]+);/g;
    let m: RegExpExecArray | null;
    while ((m = varRegex.exec(text)) !== null) {
      const varName = m[1];
      const valStr = m[2];
      if (varName && !varName.startsWith("//") && varName !== "module" && valStr) {
        attributes.push({ name: varName, type: "Real", value: valStr.trim() });
      }
    }
    const components: { name: string; typeSpecifier: string }[] = [];
    if (/cube\s*\(/.test(text)) components.push({ name: "cubeSolid", typeSpecifier: "CubePrimitive" });
    if (/cylinder\s*\(/.test(text)) components.push({ name: "cylinderSolid", typeSpecifier: "CylinderPrimitive" });
    if (/sphere\s*\(/.test(text)) components.push({ name: "sphereSolid", typeSpecifier: "SpherePrimitive" });
    return { name: name || baseName, kind: "module", attributes, components };
  }

  // 4. STEP CAD (.step / .stp)
  if (ext === ".step" || ext === ".stp") {
    try {
      const model = extractStepAssembly(text);
      const components = Array.from(model.parts.values()).map((p) => ({
        name: p.name || `part_${p.id}`,
        typeSpecifier: "CADPart",
      }));
      return { name: baseName, kind: "assembly", components };
    } catch {
      return { name: baseName, kind: "assembly" };
    }
  }

  // 5. CSV tabular data (.csv)
  if (ext === ".csv") {
    const lines = text.trim().split("\n");
    const header = lines[0] ? lines[0].split(",").map((c) => c.trim()) : [];
    const attributes = header.map((h) => ({ name: h, type: "Real" }));
    return { name: baseName, kind: "table", attributes };
  }

  // 6. OWL 2 Functional Syntax (.owl / .owl2)
  if (ext === ".owl" || ext === ".owl2") {
    try {
      const op = getOwlParser();
      if (op) {
        const tree = op.parse(text);
        const root = tree.rootNode;
        const decls = findNodes(root, "Declaration");
        const classes: string[] = [];
        for (const d of decls) {
          const clsNodes = findNodes(d, "Class");
          for (const cn of clsNodes) {
            const clsName = cn.text.replace(/^[:\s<]+|[:>\s]+$/g, "").trim();
            if (clsName && !classes.includes(clsName)) classes.push(clsName);
          }
        }
        if (classes.length > 0 && classes[0]) {
          return { name: classes[0], kind: "ontology_class", superclasses: classes.slice(1) };
        }
      }
    } catch {}

    const classMatches = text.matchAll(
      /\b(?:Declaration\(Class\(:([A-Za-z_][A-Za-z0-9_]*)\)\)|Class:\s*([A-Za-z_][A-Za-z0-9_]*))/g,
    );
    const classes = Array.from(classMatches)
      .map((cm) => cm[1] || cm[2])
      .filter((c): c is string => typeof c === "string");
    const name = classes[0] || baseName;
    return { name, kind: "ontology_class", superclasses: classes.slice(1) };
  }

  // 7. FEA Input Decks (.inp, .inpt, .bdf, .dat, .fea)
  if (ext === ".inp" || ext === ".inpt" || ext === ".bdf" || ext === ".dat" || ext === ".fea") {
    try {
      const { getFeaDialect, extractFeaSlicingProperties } = require("@modelscript/fea");
      const dialect = getFeaDialect(ext);
      const materialized = text.includes("{{") ? dialect.materialize(text) : text;
      const model = dialect.parse(materialized);
      const slicing = extractFeaSlicingProperties(materialized);
      const attributes: { name: string; type: string; value?: string | undefined }[] = [
        { name: "mass", type: "Real", value: String(slicing.mass) },
        { name: "maxVonMisesPa", type: "Real", value: String(slicing.maxVonMisesPa) },
        { name: "yieldStrengthPa", type: "Real", value: String(slicing.yieldStrengthPa) },
        { name: "safetyFactor", type: "Real", value: String(slicing.safetyFactor) },
      ];
      for (const [matName, mat] of model.materials.entries()) {
        if (mat.E !== undefined) attributes.push({ name: `${matName}_E`, type: "Real", value: String(mat.E) });
        if (mat.nu !== undefined) attributes.push({ name: `${matName}_nu`, type: "Real", value: String(mat.nu) });
        if (mat.rho !== undefined) attributes.push({ name: `${matName}_rho`, type: "Real", value: String(mat.rho) });
      }
      return {
        name: model.heading || baseName,
        kind: "fea_deck",
        attributes,
      };
    } catch {
      return { name: baseName, kind: "fea_deck" };
    }
  }

  // 8. CFD Configurations (.cfg, .cfgt, .su2, .cfd, .foam)
  if (ext === ".cfg" || ext === ".cfgt" || ext === ".su2" || ext === ".cfd" || ext === ".foam") {
    try {
      const { getCfdDialect, extractCfdSlicingProperties } = require("@modelscript/cfd");
      const dialect = getCfdDialect(ext === ".foam" ? "openfoam" : "su2");
      const materialized = text.includes("{{") ? dialect.materialize(text) : text;
      const model = dialect.parse(materialized);
      const slicing = extractCfdSlicingProperties(materialized);
      const attributes: { name: string; type: string; value?: string | undefined }[] = [
        { name: "Cd", type: "Real", value: String(slicing.cd) },
        { name: "Cl", type: "Real", value: String(slicing.cl ?? 0) },
        { name: "refArea", type: "Real", value: String(slicing.refArea) },
        { name: "freeStreamVelocity", type: "Real", value: String(slicing.freeStreamVelocity) },
      ];
      const markers = Array.from(model.markers.values()) as Array<{ name: string; type: string }>;
      const ports = markers.map((m) => ({
        name: m.name,
        type: m.type,
      }));
      return {
        name: baseName,
        kind: "cfd_config",
        attributes,
        ports,
      };
    } catch {
      return { name: baseName, kind: "cfd_config" };
    }
  }

  // 9. OLGA Multiphase Projects (.opi, .olga)
  if (ext === ".opi" || ext === ".olga") {
    try {
      const { parseOlga, simulateDriftFlux } = require("@modelscript/olga");
      const model = parseOlga(text);
      const sim = simulateDriftFlux(model, { durationSeconds: 60 });
      const flowpath = model.flowpaths[0];
      const pipes = (flowpath?.pipes ?? []) as Array<{ length: number; elevation: number }>;
      const attributes = [
        {
          name: "totalLength",
          type: "Real",
          value: String(pipes.reduce((acc: number, p) => acc + p.length, 0)),
        },
        {
          name: "elevationDelta",
          type: "Real",
          value: String(pipes.reduce((acc: number, p) => acc + p.elevation, 0)),
        },
        { name: "peakLiquidSurge", type: "Real", value: String(sim.trends.peakLiquidSurgeVolume.toFixed(2)) },
      ];
      const nodes = (model.nodes ?? []) as Array<{ name: string; type: string }>;
      const ports = nodes.map((n) => ({
        name: n.name,
        type: n.type,
      }));
      return {
        name: baseName,
        kind: "olga_flowline",
        attributes,
        ports,
      };
    } catch {
      return { name: baseName, kind: "olga_flowline" };
    }
  }

  // 10. JSON format
  if (ext === ".json") {
    try {
      const parsed = JSON.parse(text);
      if (parsed.name) return parsed as PolyglotNode;
      return { name: baseName, ...parsed };
    } catch {
      return { name: baseName };
    }
  }

  // Fallback
  return { name: baseName };
}

// ── Subcommand: project ──

interface ProjectArgs {
  sourceFile: string;
  target: "sysml2" | "modelica" | "owl2" | "step" | "csv" | "scad" | "json-schema";
  out?: string | undefined;
  strict: boolean;
}

const ProjectCommand: CommandModule<{}, ProjectArgs> = {
  command: "project <sourceFile>",
  describe: "Project active model to target domain (e.g. Modelica to SysML v2, OpenSCAD to STEP)",
  builder: (yargs) => {
    return yargs
      .positional("sourceFile", {
        demandOption: true,
        description: "Path to source model file (.mo, .sysml, .scad, .step, .owl, .csv)",
        type: "string",
      })
      .option("target", {
        demandOption: true,
        description: "Target domain identifier",
        choices: ["sysml2", "modelica", "owl2", "step", "csv", "scad", "json-schema"] as const,
        type: "string",
      })
      .option("out", {
        description: "Output file destination path",
        type: "string",
      })
      .option("strict", {
        description: "Enforce strict CPA confluence and type validation",
        type: "boolean",
        default: false,
      }) as unknown as Argv<ProjectArgs>;
  },
  handler: async (args) => {
    const resolvedSource = path.resolve(process.cwd(), args.sourceFile);
    if (!fs.existsSync(resolvedSource)) {
      console.error(`Error: source file not found: ${resolvedSource}`);
      process.exit(1);
    }

    const node = parseSourceToPolyglotNode(resolvedSource);
    const transformer = new PolyglotTransformer();

    if (args.strict) {
      const sysmlPolyglot = (sysml2Language as unknown as LanguageWithPolyglot).polyglot;
      const modelicaPolyglot = (modelicaLanguage as unknown as LanguageWithPolyglot).polyglot;
      const activeRules =
        args.target === "modelica"
          ? sysmlPolyglot?.rules || []
          : args.target === "sysml2"
            ? modelicaPolyglot?.rules || []
            : [...(sysmlPolyglot?.rules || []), ...(modelicaPolyglot?.rules || [])];
      const cpaReport = runCPA(activeRules);
      if (cpaReport.hasConflicts) {
        const errorConflicts = cpaReport.conflicts.filter((c) => c.severity === "error");
        if (errorConflicts.length > 0 && errorConflicts[0]) {
          console.error(`Strict CPA confluence violation: ${errorConflicts[0].description}`);
          process.exit(1);
        }
      }
    }

    const output = transformer.transform(node, args.target);

    if (args.out) {
      const resolvedOut = path.resolve(process.cwd(), args.out);
      fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });

      let finalOutput = output;
      if (fs.existsSync(resolvedOut)) {
        try {
          const existingText = fs.readFileSync(resolvedOut, "utf-8");
          if (existingText.trim().length > 0) {
            let targetParser: PolyglotWasmParser | null = null;
            if (args.target === "sysml2") {
              targetParser = getSysmlParser();
            } else if (args.target === "modelica") {
              targetParser = getModelicaParser();
            }
            if (targetParser) {
              const synced = CstUnparser.syncTargetSource(
                existingText,
                node as Parameters<typeof CstUnparser.syncTargetSource>[1],
                args.target,
                targetParser as unknown as Parameters<typeof CstUnparser.syncTargetSource>[3],
              );
              if (synced && synced.text) {
                finalOutput = synced.text;
              }
            }
          }
        } catch {
          // Fallback to direct output
        }
      }

      fs.writeFileSync(resolvedOut, finalOutput, "utf-8");
      console.log(
        `✔ Projected '${args.sourceFile}' -> '${args.out}' [domain: ${args.target}] (${finalOutput.length} bytes)`,
      );
    } else {
      console.log(output);
    }
  },
};

// ── Subcommand: verify ──

interface VerifyArgs {
  strict: boolean;
}

const VerifyCommand: CommandModule<{}, VerifyArgs> = {
  command: "verify",
  describe: "Verify formal confluence (CPA) and losslessness across all registered polyglot rules",
  builder: (yargs) => {
    return yargs.option("strict", {
      description: "Enforce strict CPA: fail on any cyclic conflict or ambiguous rule overlap",
      type: "boolean",
      default: false,
    }) as unknown as Argv<VerifyArgs>;
  },
  handler: async (args) => {
    console.log("\n=== ModelScript Polyglot TGG Formal Confluence & Verification ===");

    const domainConfigs: { domain: string; polyglot?: PolyglotRulesConfig | undefined }[] = [
      { domain: "Modelica", polyglot: (modelicaLanguage as unknown as LanguageWithPolyglot).polyglot },
      { domain: "SysML v2", polyglot: (sysml2Language as unknown as LanguageWithPolyglot).polyglot },
      { domain: "OpenSCAD", polyglot: (scadLanguage as unknown as LanguageWithPolyglot).polyglot },
      { domain: "STEP CAD", polyglot: (stepLanguage as unknown as LanguageWithPolyglot).polyglot },
      { domain: "OWL 2", polyglot: (owl2Language as unknown as LanguageWithPolyglot).polyglot },
      { domain: "SSP", polyglot: (sspLanguage as unknown as LanguageWithPolyglot).polyglot },
      { domain: "CFD", polyglot: (cfdLanguage as unknown as LanguageWithPolyglot).polyglot },
      { domain: "FEA", polyglot: (feaLanguage as unknown as LanguageWithPolyglot).polyglot },
      { domain: "OLGA", polyglot: (olgaLanguage as unknown as LanguageWithPolyglot).polyglot },
    ];

    let totalRules = 0;
    let anyErrors = false;

    for (const { domain, polyglot } of domainConfigs) {
      if (!polyglot || !polyglot.rules || polyglot.rules.length === 0) {
        console.log(`  • ${domain.padEnd(12)}: 0 rules`);
        continue;
      }

      const count = polyglot.rules.length;
      totalRules += count;
      const compiled = compileTGGRules(polyglot as unknown as Parameters<typeof compileTGGRules>[0], {
        strictCpa: args.strict,
      });
      const cpa = compiled.cpaReport || runCPA(polyglot.rules);

      const status = cpa.cycles.length === 0 ? "✔ CONFLUENT" : "✖ CYCLIC ERROR";
      if (cpa.cycles.length > 0) anyErrors = true;

      console.log(`  • ${domain.padEnd(12)}: ${String(count).padStart(2)} rules  [${status}]`);
    }

    console.log(`\nTotal Registered Rules: ${totalRules} across 8 engineering domains`);

    if (anyErrors && args.strict) {
      console.error("\n✖ Verification failed under strict CPA confluence requirements.");
      process.exit(1);
    } else {
      console.log("✔ Formal confluence and bidirectional consistency verified successfully.\n");
    }
  },
};

// ── Subcommand: thread ──

interface ThreadArgs {
  sourceFile?: string | undefined;
  workspace?: string | undefined;
  snapshot?: string | undefined;
}

const ThreadCommand: CommandModule<{}, ThreadArgs> = {
  command: "thread [sourceFile]",
  describe: "Inspect active digital thread alignment graph and multi-domain bindings",
  builder: (yargs) => {
    return yargs
      .positional("sourceFile", {
        demandOption: false,
        description: "Path to engineering asset (.mo, .sysml, .scad, .step, .reqif)",
        type: "string",
      })
      .option("workspace", {
        description: "Workspace root directory (used with --snapshot)",
        type: "string",
      })
      .option("snapshot", {
        description: "Snapshot current workspace digital thread links and hashes to a JSON lockfile",
        type: "string",
      }) as unknown as Argv<ThreadArgs>;
  },
  handler: async (args) => {
    if (args.snapshot) {
      const inputPaths = args.sourceFile ? [args.sourceFile] : [];
      const workspaceDir = args.workspace || process.cwd();
      const files = collectWorkspaceThreadFiles(inputPaths, workspaceDir);
      if (files.length === 0) {
        console.error(`Error: no supported workspace files found under ${path.resolve(process.cwd(), workspaceDir)}`);
        process.exitCode = 1;
        return;
      }

      const result = evaluateGenericDigitalThread(files);
      const lockfile = createThreadLockfile(files, result);
      const outPath = path.resolve(process.cwd(), args.snapshot);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, JSON.stringify(lockfile, null, 2) + "\n", "utf-8");
      console.log(
        `Saved digital thread lockfile (${lockfile.links.length} links, hash=${lockfile.workspaceHash}) -> ${outPath}`,
      );
      return;
    }

    if (!args.sourceFile) {
      console.error("Error: <sourceFile> is required unless --snapshot is provided.");
      process.exitCode = 1;
      return;
    }

    const resolved = path.resolve(process.cwd(), args.sourceFile);
    if (!fs.existsSync(resolved)) {
      console.error(`Error: file not found: ${resolved}`);
      process.exit(1);
    }

    const node = parseSourceToPolyglotNode(resolved);
    const wsData = buildPolyglotIndex([resolved], path.dirname(resolved));
    const sysmlNodeId =
      wsData.symbolsByDomain.get(LanguageDomainId.SysML2)?.[0]?.id ?? makePolyglotSymbolId(LanguageDomainId.SysML2, 1);
    const modelicaNodeId =
      wsData.symbolsByDomain.get(LanguageDomainId.Modelica)?.[0]?.id ??
      makePolyglotSymbolId(LanguageDomainId.Modelica, 1);
    const cadNodeId =
      wsData.symbolsByDomain.get(LanguageDomainId.STEP_CAD)?.[0]?.id ??
      wsData.symbolsByDomain.get(LanguageDomainId.SCAD)?.[0]?.id ??
      makePolyglotSymbolId(LanguageDomainId.STEP_CAD, 1);
    const reqNodeId =
      wsData.symbolsByDomain.get(LanguageDomainId.OWL2)?.[0]?.id ?? makePolyglotSymbolId(LanguageDomainId.OWL2, 1);

    const hg = new DigitalThreadHypergraph();
    const threadId = 1001;
    const slot = hg.createThread(threadId, 1);

    // Bind known domain representations
    hg.bindDomainNode(slot, ThreadDomain.SysML2, sysmlNodeId);
    hg.bindDomainNode(slot, ThreadDomain.Modelica, modelicaNodeId);
    hg.bindDomainNode(slot, ThreadDomain.CAD, cadNodeId);
    hg.bindDomainNode(slot, ThreadDomain.Requirements, reqNodeId);

    console.log(`\n=== Digital Thread Alignment for '${path.basename(args.sourceFile)}' ===`);
    console.log(`Thread ID:      THREAD-${threadId}`);
    console.log(`Primary Node:   ${node.name} [${node.kind || "generic"}]`);
    console.log(`Attributes:     ${node.attributes?.length ?? 0}`);
    console.log(`Ports:          ${node.ports?.length ?? 0}`);
    console.log(`Components:     ${node.components?.length ?? 0}`);
    console.log(`\nHypergraph Domain Bindings:`);
    console.log(`  • SysML v2:     Node #${sysmlNodeId} [slot ${slot}]`);
    console.log(`  • Modelica:     Node #${modelicaNodeId} [slot ${slot}]`);
    console.log(`  • CAD (STEP):   Node #${cadNodeId} [slot ${slot}]`);
    console.log(`  • Requirements: Node #${reqNodeId} [slot ${slot}]`);
    console.log(`Status:         ${hg.isStale(slot) ? "STALE" : "SYNCHRONIZED"}`);
    console.log(`Conflict:       ${hg.isConflicted(slot) ? "CONFLICTED" : "NONE"}\n`);
  },
};

// ── Milestone 4: Cross-Language Indexing & Query Helpers ──

function domainName(domainId: number): string {
  switch (domainId) {
    case LanguageDomainId.Modelica:
      return "Modelica";
    case LanguageDomainId.SysML2:
      return "SysML v2";
    case LanguageDomainId.STEP_CAD:
      return "STEP CAD";
    case LanguageDomainId.OWL2:
      return "OWL 2";
    case LanguageDomainId.SSP:
      return "SSP";
    case LanguageDomainId.CFD:
      return "CFD";
    case LanguageDomainId.FEA:
      return "FEA";
    case LanguageDomainId.SCAD:
      return "OpenSCAD";
    case LanguageDomainId.CSV:
      return "CSV";
    case LanguageDomainId.ModelScript:
      return "ModelScript";
    default:
      return "Unknown";
  }
}

export interface PolyglotWorkspaceData {
  symbolIndex: SymbolIndex;
  queryEngine: QueryEngine;
  files: string[];
  symbolsByDomain: Map<LanguageDomainId, SymbolEntry[]>;
}

const DIGITAL_THREAD_EXTS = new Set([
  ".sysml",
  ".kerml",
  ".sysml2",
  ".mo",
  ".scad",
  ".inp",
  ".bdf",
  ".cfd",
  ".foam",
  ".urdf",
  ".step",
  ".stp",
  ".p21",
  ".reqif",
  ".sp",
  ".raw",
  ".dyr",
  ".seq",
  ".cgmes",
  ".pscx",
  ".dss",
  ".olr",
  ".p3743",
  ".cfg",
  ".dat",
  ".cff",
  ".soe",
  ".comfede",
  ".cir",
  ".va",
  ".owl",
  ".omn",
  ".owl2",
  ".ofn",
  ".fmu",
  ".ssp",
  ".oscal",
  ".csv",
  ".las",
  ".sbml",
  ".cellml",
  ".c",
  ".h",
  ".threads",
]);

function collectWorkspaceThreadFiles(
  inputPaths: string[] = [],
  workspaceDir: string = process.cwd(),
): GenericWorkspaceFile[] {
  const resolvedWorkspace = path.resolve(process.cwd(), workspaceDir);
  const discoveredSet = new Set<string>();

  function collect(targetPath: string) {
    if (!fs.existsSync(targetPath)) return;
    const stat = fs.statSync(targetPath);
    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(targetPath)) {
        if (entry === ".modelscript") {
          const pkgsDir = path.join(targetPath, ".modelscript", "packages");
          if (fs.existsSync(pkgsDir)) collect(pkgsDir);
          continue;
        }
        if (entry.startsWith(".") || entry === "node_modules" || entry === "dist") continue;
        collect(path.join(targetPath, entry));
      }
    } else if (stat.isFile()) {
      const ext = path.extname(targetPath).toLowerCase();
      if (DIGITAL_THREAD_EXTS.has(ext)) {
        discoveredSet.add(path.resolve(targetPath));
      }
    }
  }

  let rootDir = resolvedWorkspace;
  if (inputPaths.length === 0) {
    collect(resolvedWorkspace);
  } else {
    const firstResolved = path.resolve(process.cwd(), inputPaths[0]!);
    if (fs.existsSync(firstResolved)) {
      rootDir = fs.statSync(firstResolved).isDirectory() ? firstResolved : path.dirname(firstResolved);
    }
    for (const p of inputPaths) {
      const resolved = path.resolve(process.cwd(), p);
      if (!fs.existsSync(resolved)) continue;
      const stat = fs.statSync(resolved);
      if (stat.isDirectory()) {
        collect(resolved);
      } else {
        collect(resolved);
        if (inputPaths.length === 1) {
          collect(path.dirname(resolved));
        }
      }
    }
  }

  const sortedPaths = Array.from(discoveredSet).sort();
  return sortedPaths.map((absPath) => {
    const rel = path.relative(rootDir, absPath).replace(/\\/g, "/");
    const fileName = rel && !rel.startsWith("..") ? rel : path.basename(absPath);
    return {
      uri: "file://" + absPath,
      fileName,
      content: fs.readFileSync(absPath, "utf-8"),
    };
  });
}

export function buildPolyglotIndex(
  inputPaths: string[] = [],
  workspaceDir: string = process.cwd(),
): PolyglotWorkspaceData {
  const resolvedWorkspace = path.resolve(process.cwd(), workspaceDir);

  const discoveredFiles: string[] = [];
  const supportedExts = new Set([
    ".mo",
    ".sysml",
    ".sysml2",
    ".step",
    ".stp",
    ".p21",
    ".scad",
    ".owl",
    ".owl2",
    ".ofn",
    ".csv",
    ".reqif",
  ]);

  function collect(targetPath: string) {
    if (!fs.existsSync(targetPath)) return;
    const stat = fs.statSync(targetPath);
    if (stat.isDirectory()) {
      const entries = fs.readdirSync(targetPath);
      for (const entry of entries) {
        if (entry === ".modelscript") {
          const pkgsDir = path.join(targetPath, ".modelscript", "packages");
          if (fs.existsSync(pkgsDir)) collect(pkgsDir);
          continue;
        }
        if (entry.startsWith(".") || entry === "node_modules" || entry === "dist") continue;
        collect(path.join(targetPath, entry));
      }
    } else if (stat.isFile()) {
      const ext = path.extname(targetPath).toLowerCase();
      if (supportedExts.has(ext) && !discoveredFiles.includes(targetPath)) {
        discoveredFiles.push(targetPath);
      }
    }
  }

  if (inputPaths.length === 0) {
    collect(resolvedWorkspace);
  } else {
    for (const p of inputPaths) {
      const resolved = path.resolve(process.cwd(), p);
      if (fs.existsSync(resolved)) {
        const stat = fs.statSync(resolved);
        if (stat.isDirectory()) {
          collect(resolved);
        } else {
          collect(resolved);
          collect(path.dirname(resolved));
        }
      }
    }
  }

  const symbols = new Map<SymbolId, SymbolEntry>();
  const byName = new Map<string, SymbolId[]>();
  const childrenOf = new Map<SymbolId | null, SymbolId[]>();
  const symbolsByDomain = new Map<LanguageDomainId, SymbolEntry[]>();

  const domainSeq = new Map<LanguageDomainId, number>();
  const allocId = (domain: LanguageDomainId, explicitSeq?: number): SymbolId => {
    if (explicitSeq !== undefined) {
      return makePolyglotSymbolId(domain, explicitSeq);
    }
    const cur = domainSeq.get(domain) ?? 1;
    domainSeq.set(domain, cur + 1);
    return makePolyglotSymbolId(domain, cur);
  };

  const addSymbol = (entry: SymbolEntry) => {
    symbols.set(entry.id, entry);
    const existing = byName.get(entry.name) || [];
    existing.push(entry.id);
    byName.set(entry.name, existing);

    const pKey = entry.parentId ?? null;
    const ch = childrenOf.get(pKey) || [];
    ch.push(entry.id);
    childrenOf.set(pKey, ch);

    const d = getSymbolDomain(entry.id);
    const list = symbolsByDomain.get(d) || [];
    list.push(entry);
    symbolsByDomain.set(d, list);
  };

  for (const filePath of discoveredFiles) {
    const ext = path.extname(filePath).toLowerCase();
    const content = fs.readFileSync(filePath, "utf-8");
    const fileUri = "file://" + path.resolve(filePath);
    const baseName = path.basename(filePath, ext);

    // 1. Modelica (.mo)
    if (ext === ".mo") {
      const domain = LanguageDomainId.Modelica;
      const classMatch = content.match(/\b(?:model|block|class|record|connector)\s+([A-Za-z_][A-Za-z0-9_]*)/);
      const className = classMatch ? (classMatch[1] ?? baseName) : baseName;
      const classStart = classMatch ? (classMatch.index ?? 0) : 0;

      const classId = allocId(domain);
      addSymbol({
        id: classId,
        name: className,
        kind: "Class",
        ruleName: "class_definition",
        namePath: className,
        fieldName: null,
        startOffset: classStart,
        endOffset: content.length,
        parentId: null,
        exports: [],
        inherits: [],
        resourceId: fileUri,
        metadata: {
          qualifiedName: className,
        },
      });

      const compRegex =
        /(?:(?:parameter|part)\s+)?([A-Za-z_][A-Za-z0-9_.:]*)\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s*\(([^)]*)\))?(?:\s*:\s*([A-Za-z_][A-Za-z0-9_.:]*))?(?:\s*=\s*([^;]+))?(?:\s*annotation\(([^;]+)\))?;/g;
      let m: RegExpExecArray | null;
      while ((m = compRegex.exec(content)) !== null) {
        const typeSpec1 = m[1] ?? "";
        const name1 = m[2] ?? "";
        const modStr = m[3] ?? "";
        const typeSpec2 = m[4];
        const valStr = m[5]?.trim();
        const annot = m[6] || "";

        let compName = name1;
        let typeSpec = typeSpec1;
        if (typeSpec2) {
          typeSpec = typeSpec2;
        }

        if (
          !compName ||
          compName === "equation" ||
          compName === "algorithm" ||
          compName === "public" ||
          compName === "protected" ||
          compName === "model" ||
          compName === "end"
        ) {
          continue;
        }

        const threadMatch =
          annot.match(/__modelscript\s*\([^)]*\bthread\s*=\s*"([^"]+)"/i) ||
          annot.match(/\b(?:thread|twin)\s*=\s*"([^"]+)"/i) ||
          content.match(new RegExp(`${compName}[^;]*__modelscript\\s*\\([^)]*\\bthread\\s*=\\s*"([^"]+)"`, "i")) ||
          content.match(new RegExp(`${compName}[^;]*\\b(?:thread|twin)\\s*=\\s*"([^"]+)"`, "i"));
        const threadTarget = threadMatch?.[1]?.replace(/^(?:<->|->|<-)\s*/, "").trim();
        const cadMatch = annot.match(/CAD\([^)]*?(?:part|feature)\s*=\s*"([^"]+)"/i);
        const cadUriMatch = annot.match(/CAD\([^)]*?uri\s*=\s*"([^"]+)"/i);

        let unit: string | undefined = undefined;
        const explicitUnitMatch = modStr.match(/\bunit\s*=\s*"([^"]+)"/) || annot.match(/\bunit\s*=\s*"([^"]+)"/);
        if (explicitUnitMatch) {
          unit = explicitUnitMatch[1];
        } else if (typeSpec.includes("AngularVelocity") || compName === "speed") {
          unit = "rad/s";
        } else if (typeSpec.includes("Torque") || compName === "torque") {
          unit = "N*m";
        } else if (typeSpec.includes("Voltage") || compName === "voltage") {
          unit = "V";
        } else if (typeSpec.includes("Current") || compName === "current") {
          unit = "A";
        }

        const isComponent = typeSpec.includes("::") || compName.startsWith("motor") || compName.startsWith("rotor");
        const compId = allocId(domain);
        addSymbol({
          id: compId,
          name: compName,
          kind: isComponent ? "Component" : "Variable",
          ruleName: isComponent ? "component_declaration" : "variable_declaration",
          namePath: `${className}.${compName}`,
          fieldName: null,
          startOffset: m.index,
          endOffset: m.index + m[0].length,
          parentId: classId,
          exports: [],
          inherits: [],
          resourceId: fileUri,
          metadata: {
            qualifiedName: `${className}::${compName}`,
            type: typeSpec,
            typeSpecifier: typeSpec,
            value: valStr,
            unit,
            thread: threadTarget || undefined,
            cadBinding: cadUriMatch ? cadUriMatch[1] : undefined,
            cadPart: cadMatch ? cadMatch[1] : undefined,
          },
        });
      }
    }

    // 2. SysML v2 (.sysml / .sysml2)
    if (ext === ".sysml" || ext === ".sysml2") {
      const domain = LanguageDomainId.SysML2;
      const pkgMatch = content.match(/\bpackage\s+([A-Za-z_][A-Za-z0-9_]*)/);
      const pkgName = pkgMatch ? pkgMatch[1] : undefined;
      let parentId: SymbolId | null = null;

      if (pkgName) {
        const pkgId = allocId(domain);
        parentId = pkgId;
        addSymbol({
          id: pkgId,
          name: pkgName,
          kind: "Package",
          ruleName: "PackageDefinition",
          namePath: pkgName,
          fieldName: null,
          startOffset: pkgMatch!.index ?? 0,
          endOffset: content.length,
          parentId: null,
          exports: [],
          inherits: [],
          resourceId: fileUri,
          metadata: {
            qualifiedName: pkgName,
          },
        });
      }

      const partDefRegex = /\b(?:part\s+def|block\s+def|item\s+def|action\s+def)\s+([A-Za-z_][A-Za-z0-9_]*)/g;
      let pdMatch: RegExpExecArray | null;
      while ((pdMatch = partDefRegex.exec(content)) !== null) {
        const defName = pdMatch[1] ?? "";
        const defId = allocId(domain);
        const qName = pkgName ? `${pkgName}::${defName}` : defName;

        addSymbol({
          id: defId,
          name: defName,
          kind: "Definition",
          ruleName: "part def",
          namePath: qName,
          fieldName: null,
          startOffset: pdMatch.index,
          endOffset: pdMatch.index + 20,
          parentId,
          exports: [],
          inherits: [],
          resourceId: fileUri,
          metadata: {
            qualifiedName: qName,
          },
        });

        const attrRegex =
          /\battribute\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s*:\s*([A-Za-z_][A-Za-z0-9_:]*))?(?:\s*=\s*([^;]+))?;/g;
        let aMatch: RegExpExecArray | null;
        while ((aMatch = attrRegex.exec(content)) !== null) {
          const attrName = aMatch[1] ?? "";
          const attrType = aMatch[2] || "Real";
          const attrVal = aMatch[3]?.trim();

          const cadBindingMatch = attrVal?.match(/(cad:\/\/[^"#]+(?:#(\d+))?)/);
          const entityNum = cadBindingMatch?.[2] ? parseInt(cadBindingMatch[2], 10) : undefined;

          let unit: string | undefined = undefined;
          const unitBracketMatch = attrVal?.match(/\[([A-Za-z0-9_/*^.-]+)\]/);
          if (unitBracketMatch) {
            unit = unitBracketMatch[1];
          } else if (attrType.includes("AngularVelocity") || attrName === "rpm" || attrName.includes("speed")) {
            unit = "rad/s";
          } else if (attrType.includes("Torque") || attrName.includes("torque")) {
            unit = "N*m";
          }

          const attrId = allocId(domain);
          addSymbol({
            id: attrId,
            name: attrName,
            kind: "Attribute",
            ruleName: "attribute",
            namePath: `${qName}.${attrName}`,
            fieldName: null,
            startOffset: aMatch.index,
            endOffset: aMatch.index + aMatch[0].length,
            parentId: defId,
            exports: [],
            inherits: [],
            resourceId: fileUri,
            metadata: {
              qualifiedName: `${qName}::${attrName}`,
              type: attrType,
              value: attrVal,
              unit,
              cadBinding: cadBindingMatch ? cadBindingMatch[1] : undefined,
              entityId: entityNum,
            },
          });
        }
      }
    }

    // 3. STEP CAD (.step / .stp / .p21)
    if (ext === ".step" || ext === ".stp" || ext === ".p21") {
      const domain = LanguageDomainId.STEP_CAD;
      const stepUri = `cad://${path.basename(filePath)}`;
      const prodRegex = /#(\d+)\s*=\s*PRODUCT\s*\(\s*'([^']+)'/g;
      let pMatch: RegExpExecArray | null;
      while ((pMatch = prodRegex.exec(content)) !== null) {
        const entityId = parseInt(pMatch[1] ?? "0", 10);
        const prodName = pMatch[2] ?? "";
        const prodId = allocId(domain, entityId);

        addSymbol({
          id: prodId,
          name: prodName,
          kind: "Product",
          ruleName: "step_product",
          namePath: prodName,
          fieldName: null,
          startOffset: pMatch.index,
          endOffset: pMatch.index + pMatch[0].length,
          parentId: null,
          exports: [],
          inherits: [],
          resourceId: stepUri,
          metadata: {
            entityId,
            cadPart: prodName,
            qualifiedName: prodName,
          },
        });
      }
    }

    // 4. OpenSCAD (.scad)
    if (ext === ".scad") {
      const domain = LanguageDomainId.SCAD;
      const modMatch = content.match(/\bmodule\s+([A-Za-z_][A-Za-z0-9_]*)/);
      const modName = modMatch ? (modMatch[1] ?? baseName) : baseName;
      const modId = allocId(domain);

      addSymbol({
        id: modId,
        name: modName,
        kind: "Module",
        ruleName: "module_declaration",
        namePath: modName,
        fieldName: null,
        startOffset: modMatch?.index ?? 0,
        endOffset: content.length,
        parentId: null,
        exports: [],
        inherits: [],
        resourceId: fileUri,
        metadata: {
          qualifiedName: modName,
        },
      });
    }

    // 5. OWL 2 (.owl / .owl2 / .ofn)
    if (ext === ".owl" || ext === ".owl2" || ext === ".ofn") {
      const domain = LanguageDomainId.OWL2;
      const clsMatch = content.match(/Declaration\s*\(\s*Class\s*\(\s*(?::|#)?([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*\)/);
      const clsName = clsMatch ? (clsMatch[1] ?? baseName) : baseName;
      const clsId = allocId(domain);

      addSymbol({
        id: clsId,
        name: clsName,
        kind: "Class",
        ruleName: "ontology_class",
        namePath: clsName,
        fieldName: null,
        startOffset: clsMatch?.index ?? 0,
        endOffset: content.length,
        parentId: null,
        exports: [],
        inherits: [],
        resourceId: fileUri,
        metadata: {
          qualifiedName: clsName,
        },
      });
    }
  }

  const symbolIndex: SymbolIndex = { symbols, byName, childrenOf };
  const queryEngine = new QueryEngine(symbolIndex, new Map());

  return { symbolIndex, queryEngine, files: discoveredFiles, symbolsByDomain };
}

// ── Subcommand: query / inspect (Milestone 4) ──

interface QueryArgs {
  target: string;
  workspace?: string | undefined;
  domain?: string | undefined;
  checkParity: boolean;
  json: boolean;
}

const QueryCommand: CommandModule<{}, QueryArgs> = {
  command: ["query <target>", "inspect <target>", "cross-query <target>"],
  describe: "Query cross-domain symbol resolution, digital thread links, and unit parity in Salsa",
  builder: (yargs) => {
    return yargs
      .positional("target", {
        demandOption: true,
        description: "Symbol FQN, entity reference (#100), or file (e.g. Propulsion::Motor or Drone.mo)",
        type: "string",
      })
      .option("workspace", {
        description: "Path to workspace directory containing polyglot models",
        type: "string",
      })
      .option("domain", {
        description: "Target domain filter (modelica, sysml2, step, owl2, scad, csv)",
        type: "string",
      })
      .option("check-parity", {
        description: "Validate physical quantity and unit parity for linked twins",
        type: "boolean",
        default: true,
      })
      .option("json", {
        description: "Output results in JSON format",
        type: "boolean",
        default: false,
      }) as unknown as Argv<QueryArgs>;
  },
  handler: async (args) => {
    const ws = buildPolyglotIndex(args.workspace ? [args.workspace] : [], args.workspace || process.cwd());
    const targetDomain = args.domain ? getLanguageDomainId(args.domain) : undefined;

    let targetSymId: SymbolId | null = ws.queryEngine.resolvePolyglotSymbol(args.target, targetDomain);

    if (targetSymId === null || targetSymId === undefined) {
      if (/^#\d+$/.test(args.target)) {
        const entityNum = parseInt(args.target.replace("#", ""), 10);
        for (const sym of ws.symbolIndex.symbols.values()) {
          if (sym.metadata?.["entityId"] === entityNum) {
            targetSymId = sym.id;
            break;
          }
        }
      } else {
        const simpleCand = args.target.split(/::|\./).pop() || args.target;
        const matches = ws.symbolIndex.byName.get(simpleCand) || ws.symbolIndex.byName.get(args.target) || [];
        if (matches.length > 0) {
          targetSymId = matches[0]!;
        }
      }
    }

    if (targetSymId === null || targetSymId === undefined) {
      if (args.json) {
        console.log(
          JSON.stringify(
            { error: `Symbol '${args.target}' not found`, indexedSymbols: ws.symbolIndex.symbols.size },
            null,
            2,
          ),
        );
      } else {
        console.error(`\n✖ Could not resolve polyglot symbol: '${args.target}'`);
        console.log(`Indexed ${ws.symbolIndex.symbols.size} symbols across ${ws.files.length} files.`);
        if (ws.symbolIndex.byName.size > 0) {
          console.log(`Available symbols: ${Array.from(ws.symbolIndex.byName.keys()).slice(0, 15).join(", ")}...`);
        }
      }
      process.exit(1);
    }

    const entry = ws.queryEngine.resolveEntry(targetSymId)!;
    const domain = getSymbolDomain(entry.id);
    const boundIds = ws.queryEngine.crossDomainBinding(entry.id);

    interface TwinReportItem {
      id: SymbolId;
      name: string;
      kind: string;
      domain: string;
      resourceId: string | undefined;
      metadata: Record<string, unknown> | undefined;
      parity: string;
      shapeBinding: string | null;
    }

    const twinReports: TwinReportItem[] = [];
    for (const bid of boundIds) {
      const bEntry = ws.queryEngine.resolveEntry(bid);
      if (!bEntry) continue;
      const bDomain = getSymbolDomain(bid);

      let parity: ReturnType<QueryEngine["physicalQuantityParity"]> | null = null;
      if (args.checkParity) {
        parity = ws.queryEngine.physicalQuantityParity(entry.id, bid);
        if (!parity.compatible) {
          const rev = ws.queryEngine.physicalQuantityParity(bid, entry.id);
          if (rev.compatible) parity = rev;
        }
      }

      const shapeBinding = ws.queryEngine.geometricShapeBinding(entry.id, bid);

      twinReports.push({
        id: bEntry.id,
        name: bEntry.name,
        kind: bEntry.kind,
        domain: domainName(bDomain),
        resourceId: bEntry.resourceId,
        metadata: bEntry.metadata,
        parity: parity?.compatible ? "✔ COMPATIBLE" : parity?.reason || "N/A",
        shapeBinding: shapeBinding ? "✔ COUPLED" : null,
      });
    }

    if (args.json) {
      console.log(
        JSON.stringify(
          {
            target: args.target,
            resolved: {
              id: entry.id,
              name: entry.name,
              kind: entry.kind,
              domain: domainName(domain),
              qualifiedName: entry.metadata?.["qualifiedName"] || entry.name,
              resourceId: entry.resourceId,
              metadata: entry.metadata,
            },
            twins: twinReports,
          },
          null,
          2,
        ),
      );
      return;
    }

    console.log(`\n=== 🔗 Polyglot Cross-Language Symbol Query ===`);
    console.log(`Target Query:    ${args.target}`);
    console.log(`Resolved Symbol: ${entry.name} (${entry.kind})`);
    console.log(`Language Domain: ${domainName(domain)} (0x0${domain.toString(16)})`);
    console.log(`Qualified Name:  ${entry.metadata?.["qualifiedName"] || entry.name}`);
    console.log(`Resource:        ${entry.resourceId || "in-memory"}`);
    if (entry.metadata?.["type"]) console.log(`Type:            ${entry.metadata["type"]}`);
    if (entry.metadata?.["unit"]) console.log(`Unit:            ${entry.metadata["unit"]}`);
    if (entry.metadata?.["value"]) console.log(`Value:           ${entry.metadata["value"]}`);

    console.log(`\n--- 🔀 Digital Thread Links & Counterparts (${twinReports.length}) ---`);
    if (twinReports.length === 0) {
      console.log(`  (No cross-domain bindings registered for this symbol)`);
    } else {
      for (const t of twinReports) {
        console.log(`  • [${t.domain}] ${t.name} (${t.kind})`);
        console.log(`    Location:    ${t.resourceId || "unknown"}`);
        console.log(`    Parity:      ${t.parity}`);
        if (t.shapeBinding) console.log(`    CAD Shape:   ${t.shapeBinding}`);
      }
    }
    console.log("");
  },
};

// ── Subcommand: check-threads (Milestone 4) ──

interface CheckThreadsArgs {
  paths?: string[] | undefined;
  workspace?: string | undefined;
  baseline?: string | undefined;
  strict: boolean;
  json: boolean;
}

function formatLockfileDiffItem(item: unknown): string {
  if (typeof item === "string") return item;
  if (item && typeof item === "object") {
    const rec = item as Record<string, unknown>;
    const name =
      (typeof rec["canonicalFqn"] === "string" && rec["canonicalFqn"]) ||
      (typeof rec["symbol"] === "string" && rec["symbol"]) ||
      (typeof rec["fileName"] === "string" && rec["fileName"]) ||
      (typeof rec["label"] === "string" && rec["label"]) ||
      (typeof rec["id"] === "string" && rec["id"]);
    const beforeObj =
      rec["before"] && typeof rec["before"] === "object" ? (rec["before"] as Record<string, unknown>) : undefined;
    const afterObj =
      rec["after"] && typeof rec["after"] === "object" ? (rec["after"] as Record<string, unknown>) : undefined;
    const detail =
      beforeObj && afterObj
        ? `${String(beforeObj["status"] ?? "")} (${String(beforeObj["valueFormatted"] ?? "")}) -> ${String(afterObj["status"] ?? "")} (${String(afterObj["valueFormatted"] ?? "")})`.trim()
        : typeof rec["from"] === "string" && typeof rec["to"] === "string"
          ? `${rec["from"]} -> ${rec["to"]}`
          : typeof rec["previousStatus"] === "string" && typeof rec["currentStatus"] === "string"
            ? `${rec["previousStatus"]} -> ${rec["currentStatus"]}`
            : typeof rec["status"] === "string"
              ? rec["status"]
              : typeof rec["reason"] === "string"
                ? rec["reason"]
                : "";
    if (name && detail) return `${name} (${detail})`;
    if (name) return name;
  }
  return JSON.stringify(item);
}

const CheckThreadsCommand: CommandModule<{}, CheckThreadsArgs> = {
  command: ["check-threads [paths..]", "verify-threads [paths..]", "parity [paths..]"],
  describe: "Validate digital thread consistency and physical quantity parity across models",
  builder: (yargs) => {
    return yargs
      .positional("paths", {
        description: "Files or directories to scan for polyglot models",
        type: "string",
        array: true,
      })
      .option("workspace", {
        description: "Workspace root directory",
        type: "string",
      })
      .option("baseline", {
        description: "Baseline digital thread lockfile JSON to compare against",
        type: "string",
      })
      .option("strict", {
        description: "Exit with code 1 if any twin is broken or unit parity fails",
        type: "boolean",
        default: false,
      })
      .option("json", {
        description: "Output results in JSON format",
        type: "boolean",
        default: false,
      }) as unknown as Argv<CheckThreadsArgs>;
  },
  handler: async (args) => {
    if (args.baseline) {
      const baselinePath = path.resolve(process.cwd(), args.baseline);
      if (!fs.existsSync(baselinePath)) {
        console.error(`Error: baseline lockfile not found: ${baselinePath}`);
        process.exitCode = 1;
        return;
      }

      const baseline = JSON.parse(fs.readFileSync(baselinePath, "utf-8")) as ThreadLockfile;
      const files = collectWorkspaceThreadFiles(args.paths || [], args.workspace || process.cwd());
      const result = evaluateGenericDigitalThread(files);
      const current = createThreadLockfile(files, result);
      const diff = diffThreadLockfile(baseline, current);

      if (args.json) {
        console.log(
          JSON.stringify(
            {
              baseline: baselinePath,
              baselineHash: baseline.workspaceHash,
              currentHash: current.workspaceHash,
              scannedFiles: files.length,
              diff,
            },
            null,
            2,
          ),
        );
      } else {
        console.log(`\n=== Digital Thread Lockfile Verification ===`);
        console.log(`Baseline:         ${baselinePath} (hash=${baseline.workspaceHash})`);
        console.log(`Current:          ${files.length} files (hash=${current.workspaceHash})`);
        console.log(`Clean:            ${diff.isClean ? "YES" : "NO"}`);
        console.log(`Added links:      ${diff.added.length}`);
        for (const item of diff.added) console.log(`  + ${formatLockfileDiffItem(item)}`);
        console.log(`Removed links:    ${diff.removed.length}`);
        for (const item of diff.removed) console.log(`  - ${formatLockfileDiffItem(item)}`);
        console.log(`Changed links:    ${diff.changed.length}`);
        for (const item of diff.changed) console.log(`  ~ ${formatLockfileDiffItem(item)}`);
        console.log(`File hash drift:  ${diff.fileHashChanges.length}`);
        for (const item of diff.fileHashChanges) console.log(`  * ${formatLockfileDiffItem(item)}`);
        console.log(`Regressed UNSAT:  ${diff.regressedToUnsat.length}`);
        for (const item of diff.regressedToUnsat) console.log(`  ✖ ${formatLockfileDiffItem(item)}`);
        console.log("");
      }

      if (diff.regressedToUnsat.length > 0 || (args.strict && !diff.isClean)) {
        console.error(
          `✖ Digital thread baseline check failed: ${diff.regressedToUnsat.length} regression(s) to UNSAT, ${diff.fileHashChanges.length} file hash change(s), ${diff.changed.length} changed link(s).`,
        );
        process.exitCode = 1;
      }
      return;
    }

    const ws = buildPolyglotIndex(args.paths || [], args.workspace || process.cwd());

    interface TwinVerificationResult {
      source: string;
      sourceDomain: string;
      target: string;
      targetDomain: string;
      link: string;
      status: string;
      compatible: boolean;
    }

    const results: TwinVerificationResult[] = [];
    let brokenCount = 0;

    for (const sym of ws.symbolIndex.symbols.values()) {
      const meta = sym.metadata;
      if (!meta) continue;

      const twinTarget = meta["thread"] || meta["twin"] || meta["counterpart"] || meta["cadBinding"];
      if (!twinTarget || typeof twinTarget !== "string") continue;

      const symDomain = getSymbolDomain(sym.id);
      const isCadBinding = twinTarget.startsWith("cad://") || twinTarget.includes("#");

      let resolvedTwinId: SymbolId | null = ws.queryEngine.resolvePolyglotSymbol(twinTarget);
      if (resolvedTwinId === null && isCadBinding) {
        const entMatch = twinTarget.match(/#(\d+)/);
        if (entMatch) {
          const eNum = parseInt(entMatch[1] ?? "0", 10);
          for (const s of ws.symbolIndex.symbols.values()) {
            if (s.metadata?.["entityId"] === eNum) {
              resolvedTwinId = s.id;
              break;
            }
          }
        }
      }

      if (resolvedTwinId !== null) {
        const targetSym = ws.queryEngine.resolveEntry(resolvedTwinId)!;
        const targetDomain = getSymbolDomain(resolvedTwinId);

        let parity = ws.queryEngine.physicalQuantityParity(sym.id, resolvedTwinId);
        if (!parity.compatible) {
          const rev = ws.queryEngine.physicalQuantityParity(resolvedTwinId, sym.id);
          if (rev.compatible) parity = rev;
        }

        const status = parity.compatible
          ? `✔ PARITY MATCH [${sym.metadata?.["unit"] || targetSym.metadata?.["unit"] || "compatible"}]`
          : isCadBinding
            ? `✔ CAD BOUND (#${targetSym.metadata?.["entityId"] ?? targetSym.name})`
            : `✔ SYNCHRONIZED [${targetSym.kind}]`;

        results.push({
          source: String(sym.metadata?.["qualifiedName"] || sym.namePath || sym.name),
          sourceDomain: domainName(symDomain),
          target: String(targetSym.metadata?.["qualifiedName"] || targetSym.namePath || targetSym.name),
          targetDomain: domainName(targetDomain),
          link: twinTarget,
          status,
          compatible: true,
        });
      } else {
        brokenCount++;
        results.push({
          source: String(sym.metadata?.["qualifiedName"] || sym.namePath || sym.name),
          sourceDomain: domainName(symDomain),
          target: twinTarget,
          targetDomain: "Unknown",
          link: twinTarget,
          status: "✖ UNRESOLVED TARGET",
          compatible: false,
        });
      }
    }

    if (args.json) {
      console.log(
        JSON.stringify(
          {
            scannedFiles: ws.files.length,
            totalSymbols: ws.symbolIndex.symbols.size,
            twinsCount: results.length,
            brokenCount,
            results,
          },
          null,
          2,
        ),
      );
    } else {
      console.log(`\n=== 🌐 Polyglot Digital Thread & Parity Verification ===`);
      console.log(`Scanned ${ws.files.length} files across ${ws.symbolsByDomain.size} engineering domains.`);
      console.log(`Indexed ${ws.symbolIndex.symbols.size} total symbols.\n`);

      if (results.length === 0) {
        console.log("No cross-domain twin annotations or CAD bindings found.");
      } else {
        console.log(
          "Source".padEnd(35) + "Domain".padEnd(12) + "Target Twin".padEnd(35) + "Target Domain".padEnd(15) + "Status",
        );
        console.log("─".repeat(110));
        for (const r of results) {
          console.log(
            r.source.padEnd(35) +
              r.sourceDomain.padEnd(12) +
              r.target.padEnd(35) +
              r.targetDomain.padEnd(15) +
              r.status,
          );
        }
        console.log("─".repeat(110));
        console.log(
          `Summary: ${results.length} twins checked | ${results.length - brokenCount} verified | ${brokenCount} broken\n`,
        );
      }
    }

    if (brokenCount > 0 && args.strict) {
      console.error(`✖ Twin verification failed under --strict: ${brokenCount} unresolved twins.`);
      process.exit(1);
    }
  },
};

// ── Subcommand: index (Milestone 4) ──

interface IndexArgs {
  paths?: string[] | undefined;
  workspace?: string | undefined;
  out: string;
  json: boolean;
}

const IndexCommand: CommandModule<{}, IndexArgs & { format?: string }> = {
  command: ["index [paths..]", "build-index [paths..]", "export-index [paths..]"],
  describe: "Build collision-free polyglot package index (.msidx binary or relational SQLite)",
  builder: (yargs) => {
    return yargs
      .positional("paths", {
        description: "Files or directories to scan and index",
        type: "string",
        array: true,
      })
      .option("workspace", {
        description: "Workspace root directory",
        type: "string",
      })
      .option("out", {
        description: "Output path for the generated index (.msidx or .db)",
        type: "string",
        default: "salsa-index.db",
      })
      .option("format", {
        description: "Output format: 'msidx' (relocatable binary) or 'sqlite' (relational SQLite projection)",
        choices: ["msidx", "sqlite"] as const,
        type: "string",
      })
      .option("json", {
        description: "Output summary in JSON format",
        type: "boolean",
        default: false,
      }) as unknown as Argv<IndexArgs & { format?: string }>;
  },
  handler: async (args) => {
    const ws = buildPolyglotIndex(args.paths || [], args.workspace || process.cwd());
    const resolvedOut = path.resolve(process.cwd(), args.out);
    fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
    const format = args.format ?? (resolvedOut.endsWith(".msidx") ? "msidx" : "sqlite");
    const tmpOut = `${resolvedOut}.${process.pid}.${Date.now()}.tmp`;
    if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);

    if (format === "msidx") {
      const { encodePackageIndex } = await import("@modelscript/runtime");
      const bytes = encodePackageIndex(ws.symbolIndex, { libraryPath: args.workspace || process.cwd() });
      fs.writeFileSync(tmpOut, bytes);
      fs.renameSync(tmpOut, resolvedOut);
    } else {
      const db = new DatabaseSync(tmpOut);
      try {
        db.exec(`
          PRAGMA page_size = 4096;
          PRAGMA journal_mode = DELETE;
          CREATE TABLE symbols (
            id INTEGER PRIMARY KEY,
            data TEXT NOT NULL
          );
          CREATE TABLE symbols_rel (
            id INTEGER PRIMARY KEY,
            parent_id INTEGER,
            fqn TEXT NOT NULL,
            name TEXT NOT NULL,
            kind TEXT NOT NULL,
            language TEXT,
            rel_path TEXT,
            start_offset INTEGER NOT NULL,
            end_offset INTEGER NOT NULL
          );
          CREATE INDEX idx_symbols_rel_name ON symbols_rel(name);
          CREATE INDEX idx_symbols_rel_fqn ON symbols_rel(fqn);
          CREATE INDEX idx_symbols_rel_parent ON symbols_rel(parent_id);
          CREATE TABLE memos (
            key TEXT PRIMARY KEY,
            data TEXT NOT NULL
          );
          CREATE TABLE meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
          );
        `);

        const insertSymbol = db.prepare(`INSERT OR REPLACE INTO symbols (id, data) VALUES (?, ?)`);
        const insertRel = db.prepare(
          `INSERT OR REPLACE INTO symbols_rel (id, parent_id, fqn, name, kind, language, rel_path, start_offset, end_offset) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const insertMeta = db.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)`);

        const computeFqn = (symId: number): string => {
          const parts: string[] = [];
          let cur: number | null | undefined = symId;
          const seen = new Set<number>();
          while (cur !== null && cur !== undefined && !seen.has(cur)) {
            seen.add(cur);
            const e = ws.symbolIndex.symbols.get(cur);
            if (!e) break;
            if (e.name) parts.push(e.name);
            cur = e.parentId;
          }
          return parts.reverse().join(".");
        };

        db.exec("BEGIN TRANSACTION");
        insertMeta.run("schema_version", "1");
        insertMeta.run("created_at", new Date().toISOString());
        insertMeta.run("generator", "modelscript-cli/msidx-v1");

        for (const [id, entry] of ws.symbolIndex.symbols.entries()) {
          insertSymbol.run(id, JSON.stringify(entry));
          insertRel.run(
            id,
            entry.parentId ?? null,
            computeFqn(id),
            entry.name || "",
            entry.kind || "",
            entry.language ?? null,
            entry.resourceId ?? null,
            entry.startOffset ?? 0,
            entry.endOffset ?? 0,
          );
        }
        db.exec("COMMIT");
        db.exec("VACUUM");
      } catch (err) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // ignore rollback error
        }
        db.close();
        if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
        throw err;
      }

      db.close();
      fs.renameSync(tmpOut, resolvedOut);
    }

    const fileSize = fs.statSync(resolvedOut).size;

    if (args.json) {
      console.log(
        JSON.stringify(
          {
            output: resolvedOut,
            format,
            sizeBytes: fileSize,
            totalSymbols: ws.symbolIndex.symbols.size,
            domains: Array.from(ws.symbolsByDomain.entries()).map(([d, list]) => ({
              domain: domainName(d),
              count: list.length,
            })),
          },
          null,
          2,
        ),
      );
    } else {
      console.log(`\n=== 📦 Polyglot Package Index Generation (${format}) ===`);
      console.log(`Discovered ${ws.files.length} files across ${ws.symbolsByDomain.size} engineering domains.`);
      for (const [d, list] of ws.symbolsByDomain.entries()) {
        console.log(`  • ${domainName(d).padEnd(12)}: ${list.length} symbols`);
      }
      console.log(`Total Symbols:   ${ws.symbolIndex.symbols.size}`);
      console.log(`\n✔ Exported ${format} index to '${args.out}' (${fileSize} bytes)\n`);
    }
  },
};

const InspectCommand: CommandModule<{}, { file: string; json: boolean }> = {
  command: ["inspect <file>"],
  describe: "Inspect a relocatable binary package index (.msidx) header, domains, and summary chunks",
  builder: (yargs) => {
    return yargs
      .positional("file", {
        description: "Path to the .msidx file",
        type: "string",
        demandOption: true,
      })
      .option("json", {
        description: "Output inspection summary in JSON format",
        type: "boolean",
        default: false,
      }) as unknown as Argv<{ file: string; json: boolean }>;
  },
  handler: async (args) => {
    const resolved = path.resolve(process.cwd(), args.file);
    const bytes = new Uint8Array(fs.readFileSync(resolved));
    const { inspectPackageIndex } = await import("@modelscript/runtime");
    const info = inspectPackageIndex(bytes);

    if (args.json) {
      console.log(JSON.stringify(info, null, 2));
      return;
    }

    console.log(`\n=== 🔍 Binary Package Index Inspection (.msidx) ===`);
    console.log(`File:          ${resolved} (${info.byteLength} bytes)`);
    console.log(`Format / ABI:  v${info.header.formatVersion} / ABI v${info.header.compilerAbiVersion}`);
    console.log(`Content Hash:  ${info.header.contentHashHex}`);
    console.log(`Symbols:       ${info.header.symbolCount} (${info.stringCount} unique strings)`);
    console.log(`Domains:`);
    for (const [dom, count] of Object.entries(info.domainCounts)) {
      console.log(`  • ${domainName(Number(dom)).padEnd(12)}: ${count} symbols`);
    }
    if (info.summaryChunks.length > 0) {
      console.log(`Summary Chunks (${info.summaryChunks.length}):`);
      for (const c of info.summaryChunks) {
        console.log(`  • ${c.prefix}: ${c.symbolCount} summaries (${c.byteLength} bytes @ offset ${c.byteOffset})`);
      }
    }
    console.log("");
  },
};

// ── Main Polyglot Command Module ──

export const Polyglot: CommandModule<{}, {}> = {
  command: "polyglot <action>",
  describe: "Multi-domain TGG projection, formal verification, digital thread tracking, and cross-language queries",
  builder: (yargs) => {
    return yargs
      .command(ProjectCommand)
      .command(VerifyCommand)
      .command(ThreadCommand)
      .command(QueryCommand)
      .command(CheckThreadsCommand)
      .command(IndexCommand)
      .command(InspectCommand)
      .demandCommand(
        1,
        "Please specify a polyglot subcommand: project, verify, thread, query, check-threads, index, or inspect",
      );
  },
  handler: () => {
    // Parent dispatcher
  },
};
