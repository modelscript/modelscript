// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Unified Polyglot Domain Dispatcher (`apps/cli/src/util/domain-dispatcher.ts`).
 *
 * Bridges universal top-level CLI lifecycle verbs (`msx inspect`, `msx lint`,
 * `msx compile --to`, `msx simulate`) and the unified `msx domain <lang> <action>`
 * router across all 44 registered engineering languages without duplicating
 * domain logic.
 */

import fs from "node:fs";
import path from "node:path";
import type { ArgumentsCamelCase, CommandModule } from "yargs";
import { normalizeDomainAction, resolveOutputFormat, resolveOutputPath } from "./cli-options.js";
import { enforceEnterpriseCliEntitlement } from "./entitlement.js";
import { LanguageResolver } from "./language-registry.js";

export interface DomainDispatchOptions {
  language?: string | undefined;
  action: string;
  files: string[];
  output?: string | undefined;
  out?: string | undefined;
  format?: string | undefined;
  json?: boolean | undefined;
  extraArgs?: Record<string, unknown> | undefined;
}

type DomainModuleLoader = () => Promise<CommandModule<Record<string, unknown>, Record<string, unknown>>>;

const DOMAIN_COMMAND_LOADERS: Record<string, DomainModuleLoader> = {
  adams: async () => (await import("../commands/adams.js")).AdamsCommand,
  ampl: async () => (await import("../commands/ampl.js")).AmplCommand,
  asm: async () => (await import("../commands/asm.js")).AsmCommand,
  aspen: async () => (await import("../commands/aspen.js")).AspenCommand,
  atopile: async () => {
    const mod = await import("../commands/atopile.js");
    return {
      command: "atopile <action>",
      describe: mod.Atopile.describe ?? "atopile (.ato)",
      handler: async (argv: ArgumentsCamelCase<Record<string, unknown>>) => {
        const action = String(argv["action"] ?? "");
        const file = String(argv["file"] ?? "");
        const format = argv["format"] === "json" ? "json" : "pretty";
        const out = typeof argv["out"] === "string" ? argv["out"] : undefined;
        if (action === "lint") {
          await mod.AtopileLintCommand.handler({ ...argv, file, format } as unknown as ArgumentsCamelCase<never>);
        } else if (action === "netlist") {
          await mod.AtopileNetlistCommand.handler({ ...argv, file, out } as unknown as ArgumentsCamelCase<never>);
        } else if (action === "to-ipc2581") {
          await mod.AtopileToIpc2581Command.handler({ ...argv, file, out } as unknown as ArgumentsCamelCase<never>);
        } else if (action === "uq") {
          await mod.AtopileUqCommand.handler({
            ...argv,
            file,
            samples: typeof argv["samples"] === "number" ? argv["samples"] : 500,
            seed: typeof argv["seed"] === "number" ? argv["seed"] : 42,
            format: format === "json" ? "json" : "table",
          } as unknown as ArgumentsCamelCase<never>);
        } else {
          console.error(`[atopile] Unsupported action '${action}'.`);
          process.exitCode = 1;
        }
      },
    };
  },
  atp: async () => (await import("../commands/atp.js")).AtpCommand,
  automationml: async () => (await import("../commands/automationml.js")).AutomationMLCommand,
  autosar: async () => (await import("../commands/autosar.js")).AutosarCommand,
  c: async () => (await import("../commands/c.js")).CCommand,
  "can-dbc": async () => (await import("../commands/dbc.js")).DbcCommand,
  "asam-osi": async () => (await import("../commands/osi.js")).OsiCommand,
  ccsds: async () => (await import("../commands/ccsds.js")).CcsdsCommand,
  cmg: async () => (await import("../commands/cmg.js")).CmgCommand,
  cellml: async () => (await import("../commands/medical.js")).CellmlCommand,
  cfd: async () => (await import("../commands/cfd.js")).CfdCommand,
  cgmes: async () => (await import("../commands/cgmes.js")).CgmesCommand,
  comtrade: async () => (await import("../commands/comtrade.js")).ComtradeCommand,
  "dicom-rt": async () => (await import("../commands/medical.js")).DicomRtCommand,
  dnp3: async () => (await import("../commands/dnp3.js")).Dnp3Command,
  easy5: async () => (await import("../commands/easy5.js")).Easy5Command,
  eclipse: async () => (await import("../commands/eclipse.js")).EclipseCommand,
  energyplus: async () => (await import("../commands/energyplus.js")).EnergyPlusCommand,
  epanet: async () => (await import("../commands/epanet.js")).EpanetCommand,
  fea: async () => (await import("../commands/fea.js")).FeaCommand,
  febio: async () => (await import("../commands/medical.js")).FebioCommand,
  fiber: async () => (await import("../commands/fiber.js")).FiberCommand,
  frac: async () => (await import("../commands/frac.js")).FracCommand,
  gensys: async () => (await import("../commands/gensys.js")).GensysCommand,
  gtfs: async () => (await import("../commands/gtfs.js")).GtfsCommand,
  gtsuite: async () => (await import("../commands/gtsuite.js")).GtSuiteCommand,
  "hec-hms": async () => (await import("../commands/hec-hms.js")).HecHmsCommand,
  "hec-ras": async () => (await import("../commands/hec-ras.js")).HecRasCommand,
  ibis: async () => (await import("../commands/ibis.js")).IbisCommand,
  intersect: async () => (await import("../commands/intersect.js")).IntersectCommand,
  igtl: async () => (await import("../commands/medical.js")).IgtlCommand,
  jsbsim: async () => (await import("../commands/jsbsim.js")).JsbsimCommand,
  kicad: async () => {
    const mod = await import("../commands/kicad.js");
    return {
      command: "kicad <action>",
      describe: mod.KiCad.describe ?? "KiCad ECAD",
      handler: async (argv: ArgumentsCamelCase<Record<string, unknown>>) => {
        const action = String(argv["action"] ?? "");
        const files = Array.isArray(argv["files"]) ? (argv["files"] as string[]) : [];
        const file = String(argv["file"] ?? files[0] ?? "");
        const format = argv["format"] === "json" ? "json" : "pretty";
        const out = typeof argv["out"] === "string" ? argv["out"] : undefined;
        if (action === "lint") {
          await mod.KiCadLintCommand.handler({ ...argv, file, format } as unknown as ArgumentsCamelCase<never>);
        } else if (action === "parasitics") {
          await mod.KiCadParasiticsCommand.handler({
            ...argv,
            file,
            tempRise: typeof argv["tempRise"] === "number" ? argv["tempRise"] : 10,
            format: format === "json" ? "json" : "table",
          } as unknown as ArgumentsCamelCase<never>);
        } else if (action === "consistency") {
          await mod.KiCadConsistencyCommand.handler({
            ...argv,
            schematic: String(argv["schematic"] ?? files[0] ?? ""),
            pcb: String(argv["pcb"] ?? files[1] ?? ""),
            format,
          } as unknown as ArgumentsCamelCase<never>);
        } else if (action === "drc") {
          await mod.KiCadDrcCommand.handler({ ...argv, file, format } as unknown as ArgumentsCamelCase<never>);
        } else if (action === "to-ipc2581") {
          await mod.KiCadToIpc2581Command.handler({ ...argv, file, out } as unknown as ArgumentsCamelCase<never>);
        } else if (action === "from-ipc2581") {
          await mod.KiCadFromIpc2581Command.handler({ ...argv, file, out } as unknown as ArgumentsCamelCase<never>);
        } else if (action === "to-idx") {
          await mod.KiCadToIdxCommand.handler({ ...argv, file, out } as unknown as ArgumentsCamelCase<never>);
        } else if (action === "to-specctra") {
          await mod.KiCadToSpecctraCommand.handler({ ...argv, file, out } as unknown as ArgumentsCamelCase<never>);
        } else if (action === "to-spice") {
          await mod.KiCadToSpiceCommand.handler({ ...argv, file, out } as unknown as ArgumentsCamelCase<never>);
        } else {
          console.error(`[kicad] Unsupported action '${action}'.`);
          process.exitCode = 1;
        }
      },
    };
  },
  landgem: async () => (await import("../commands/landgem.js")).LandgemCommand,
  lps: async () => (await import("../commands/lps.js")).LpsCommand,
  magicdraw: async () =>
    (await import("../commands/magicdraw.js")).MagicDrawCommand as unknown as CommandModule<
      Record<string, unknown>,
      Record<string, unknown>
    >,
  mcap: async () => (await import("../commands/mcap.js")).McapCommand,
  mdf4: async () => (await import("../commands/mdf4.js")).Mdf4Command,
  modflow: async () => (await import("../commands/modflow.js")).ModflowCommand,
  nexus: async () => (await import("../commands/nexus.js")).NexusCommand,
  nifti: async () => (await import("../commands/medical.js")).NiftiCommand,
  ocpp: async () => (await import("../commands/ocpp.js")).OcppCommand,
  olga: async () => (await import("../commands/olga.js")).OlgaCommand,
  oneliner: async () => (await import("../commands/oneliner.js")).OnelinerCommand,
  openadr: async () => (await import("../commands/openadr.js")).OpenAdrCommand,
  opendrive: async () => (await import("../commands/opendrive.js")).OpenDriveCommand,
  opendss: async () => (await import("../commands/opendss.js")).OpenDssCommand,
  openscenario: async () => (await import("../commands/openscenario.js")).OpenScenarioCommand,
  opensim: async () => (await import("../commands/medical.js")).OpenSimCommand,
  optical: async () => (await import("../commands/optical.js")).OpticalCommand,
  oscal: async () => (await import("../commands/oscal.js")).OscalCommand,
  plcopen: async () => (await import("../commands/plcopen.js")).PlcopenCommand,
  powerfactory: async () => (await import("../commands/powerfactory.js")).PowerFactoryCommand,
  pscad: async () => (await import("../commands/pscad.js")).PscadCommand,
  pslf: async () => (await import("../commands/pslf.js")).PslfCommand,
  psse: async () => (await import("../commands/psse.js")).PsseCommand,
  qif: async () => (await import("../commands/qif.js")).QifCommand,
  ran: async () => (await import("../commands/ran.js")).RanCommand,
  relap5: async () => (await import("../commands/relap5.js")).Relap5Command,
  rocets: async () => (await import("../commands/rocets.js")).RocetsCommand,
  sbml: async () => (await import("../commands/sbml.js")).SbmlCommand,
  scl: async () => (await import("../commands/scl.js")).SclCommand,
  sel: async () => (await import("../commands/sel.js")).SelCommand,
  sima: async () => (await import("../commands/sima.js")).SimaCommand,
  simpack: async () => (await import("../commands/simpack.js")).SimpackCommand,
  simulink: async () => (await import("../commands/simulink.js")).SimulinkCommand,
  swmm: async () => (await import("../commands/swmm.js")).SwmmCommand,
  "three-mf": async () => (await import("../commands/medical.js")).ThreeMfCommand,
  tnavigator: async () => (await import("../commands/tnavigator.js")).TNavigatorCommand,
  topas: async () => (await import("../commands/medical.js")).TopasCommand,
  touchstone: async () => (await import("../commands/touchstone.js")).TouchstoneCommand,
  tough: async () => (await import("../commands/tough.js")).ToughCommand,
  twentysim: async () => (await import("../commands/twentysim.js")).TwentySimCommand,
  urdf: async () => (await import("../commands/urdf.js")).UrdfCommand,
  "verilog-a": async () => (await import("../commands/verilog-a.js")).VerilogACommand,
  waterml: async () => (await import("../commands/waterml.js")).WatermlCommand,
};

/**
 * Translates a canonical normalized lifecycle action (`simulate`, `to-sysml2`, `to-modelica`, etc.)
 * into the specific action token expected by a given domain command module.
 */
export function mapActionForDomain(
  langId: string,
  rawAction: string,
): { action: string; extraArgs?: Record<string, unknown> } {
  const normalized = normalizeDomainAction(rawAction);

  if (normalized === "simulate" && rawAction === normalized) {
    switch (langId) {
      case "ampl":
      case "cfd":
      case "cmg":
      case "eclipse":
      case "epanet":
      case "fea":
      case "intersect":
      case "lps":
      case "nexus":
      case "psse":
      case "tnavigator":
        return { action: "solve" };
      case "aspen":
        return { action: "solve-flash" };
      case "autosar":
        return { action: "simulate-rte" };
      case "plcopen":
        return { action: "run-scan" };
      case "c":
        return { action: "step" };
      case "opendss":
        return { action: "powerflow" };
      case "swmm":
        return { action: "route-flow" };
      case "relap5":
        return { action: "kinetics" };
      case "ccsds":
        return { action: "propagate" };
      case "ibis":
        return { action: "eval" };
      case "easy5":
        return { action: "linearize" };
      case "hec-ras":
        return { action: "profile" };
      case "ocpp":
        return { action: "schedule" };
      case "openadr":
        return { action: "curtail" };
      case "tough":
        return { action: "flash" };
      case "modflow":
        return { action: "balance" };
      case "landgem":
        return { action: "biogas" };
      case "gtfs":
        return { action: "traction" };
      default:
        return { action: "simulate" };
    }
  }

  if (normalized === "to-sysml2") {
    switch (langId) {
      case "autosar":
      case "ccsds":
      case "plcopen":
        return { action: "to-sysml" };
      case "lps":
        return { action: "sysml" };
      case "olga":
        return { action: "convert", extraArgs: { to: "sysml2" } };
      default:
        return { action: "to-sysml2" };
    }
  }

  if (normalized === "to-modelica" && langId === "olga") {
    return { action: "convert", extraArgs: { to: "modelica" } };
  }

  if (normalized === "to-fmu" && langId === "olga") {
    return { action: "fmu" };
  }

  if (normalized === "diagram" && langId === "opendrive") {
    return { action: "render" };
  }

  // Preserve domain-specific specialty actions (e.g. `bode`, `flash`, `passivity`, `rnea`)
  const standardActions = new Set([
    "inspect",
    "lint",
    "to-dae",
    "to-modelica",
    "to-sysml2",
    "to-ssp",
    "to-fmu",
    "simulate",
    "diagram",
  ]);
  if (standardActions.has(normalized)) {
    return { action: normalized };
  }
  return { action: rawAction.trim().toLowerCase() };
}

/**
 * Inspects a generic/core DSL file (`modelica`, `modelscript`, `step`, `scad`, `owl2`, `csv`, `ssp`, `fortran`)
 * and outputs a structured summary in terminal or JSON format.
 */
async function inspectCoreLanguageFile(
  langId: string,
  filePath: string,
  format: "terminal" | "json",
  outPath?: string,
): Promise<void> {
  const absPath = path.resolve(process.cwd(), filePath);
  if (!fs.existsSync(absPath)) {
    console.error(`Error: file not found: ${absPath}`);
    process.exitCode = 1;
    return;
  }

  const content = fs.readFileSync(absPath, "utf-8");
  const lines = content.split(/\r?\n/);

  const summary: Record<string, unknown> = {
    file: path.basename(absPath),
    language: langId,
    lines: lines.length,
    bytes: Buffer.byteLength(content, "utf-8"),
  };

  if (langId === "modelica" || langId === "modelscript") {
    const withinMatch = content.match(/^\s*within\s+([A-Za-z0-9_.]+)\s*;/m);
    const withinPkg = withinMatch?.[1] ?? null;
    const classMatches = [
      ...content.matchAll(
        /^\s*(?:partial\s+)?(model|class|block|connector|record|package|function|type)\s+([A-Za-z_]\w*)/gm,
      ),
    ];
    const classes: Array<{ kind: string; name: string }> = [];
    for (const m of classMatches) {
      if (m[1] && m[2]) classes.push({ kind: m[1], name: m[2] });
    }
    const equations = (content.match(/^\s*equation\b/gm) ?? []).length;
    const connects = (content.match(/\bconnect\s*\(/g) ?? []).length;
    summary["within"] = withinPkg;
    summary["classes"] = classes;
    summary["classCount"] = classes.length;
    summary["equationSections"] = equations;
    summary["connectCount"] = connects;
  } else if (langId === "step") {
    const entities = content.match(/^#\d+\s*=\s*[A-Z0-9_]+\s*\(/gm) ?? [];
    const schemaMatch = content.match(/FILE_SCHEMA\s*\(\s*\(\s*'([^']+)'/i);
    summary["schema"] = schemaMatch?.[1] ?? "AUTOMOTIVE_DESIGN";
    summary["entityCount"] = entities.length;
  } else if (langId === "csv") {
    const nonEmpty = lines.filter((l) => l.trim().length > 0);
    const header = nonEmpty[0]?.split(",").map((c) => c.trim()) ?? [];
    summary["columns"] = header;
    summary["columnCount"] = header.length;
    summary["rowCount"] = Math.max(0, nonEmpty.length - 1);
  } else if (langId === "scad") {
    const modules = [...content.matchAll(/\bmodule\s+([A-Za-z_]\w*)/g)].map((m) => m[1]);
    const functions = [...content.matchAll(/\bfunction\s+([A-Za-z_]\w*)/g)].map((m) => m[1]);
    summary["modules"] = modules;
    summary["functions"] = functions;
  } else if (langId === "owl2") {
    const declarations = (content.match(/\bDeclaration\s*\(/g) ?? []).length;
    const axioms = (
      content.match(/\b(?:SubClassOf|EquivalentClasses|ObjectPropertyDomain|DataPropertyDomain)\s*\(/g) ?? []
    ).length;
    summary["declarations"] = declarations;
    summary["axioms"] = axioms;
  } else if (langId === "fortran") {
    const units = [...content.matchAll(/^\s*(?:program|module|subroutine|function)\s+([A-Za-z_]\w*)/gim)].map(
      (m) => m[1],
    );
    summary["programUnits"] = units;
  }

  try {
    const resolved = await LanguageResolver.resolve(absPath, langId);
    const { parser } = await resolved.loadParser();
    const tree = parser.parse(content);
    const rootNode = tree?.rootNode as unknown as { hasError?: boolean | (() => boolean) } | undefined;
    summary["hasSyntaxErrors"] = Boolean(
      typeof rootNode?.hasError === "function" ? rootNode.hasError() : rootNode?.hasError,
    );
  } catch {
    // Parser binary optional for lightweight inspection
  }

  if (format === "json") {
    const jsonStr = JSON.stringify(summary, null, 2);
    if (outPath) {
      fs.writeFileSync(path.resolve(process.cwd(), outPath), jsonStr, "utf-8");
    } else {
      console.log(jsonStr);
    }
    return;
  }

  console.log(`=== ${langId.toUpperCase()} Model Summary: ${summary["file"]} ===`);
  console.log(`  Language: ${langId}`);
  console.log(`  Size:     ${summary["lines"]} lines (${summary["bytes"]} bytes)`);
  if (Array.isArray(summary["classes"])) {
    const clsList = (summary["classes"] as Array<{ kind: string; name: string }>)
      .map((c) => `${c.kind} ${c.name}`)
      .join(", ");
    console.log(`  Classes:  ${summary["classCount"]}${clsList ? ` (${clsList})` : ""}`);
    console.log(`  Connects: ${summary["connectCount"]}`);
  } else if (summary["entityCount"] !== undefined) {
    console.log(`  Schema:   ${summary["schema"]}`);
    console.log(`  Entities: ${summary["entityCount"]}`);
  } else if (summary["columnCount"] !== undefined) {
    console.log(`  Columns:  ${summary["columnCount"]} (${(summary["columns"] as string[]).join(", ")})`);
    console.log(`  Rows:     ${summary["rowCount"]}`);
  }
  if (outPath) {
    fs.writeFileSync(path.resolve(process.cwd(), outPath), JSON.stringify(summary, null, 2), "utf-8");
  }
}

/**
 * Dispatches an action (`inspect`, `lint`, `to-dae`, `to-modelica`, `to-sysml2`, `to-ssp`, `to-fmu`,
 * `simulate`, `diagram`, or any domain-specific subcommand) to the appropriate domain handler.
 */
export async function dispatchDomainAction(opts: DomainDispatchOptions): Promise<void> {
  const files = opts.files;
  if (files.length === 0) {
    console.error("Error: Please specify at least one file.");
    process.exitCode = 1;
    return;
  }

  const firstFile = files[0]!;
  const resolved = await LanguageResolver.resolve(firstFile, opts.language);
  const langId = resolved.manifest.id;
  await enforceEnterpriseCliEntitlement(langId);
  const normalizedAction = normalizeDomainAction(opts.action);
  const outPath = resolveOutputPath({
    output: opts.output,
    out: opts.out,
    ...(opts.extraArgs ?? {}),
  });
  const format = resolveOutputFormat({
    format: opts.format,
    json: opts.json,
    ...(opts.extraArgs ?? {}),
  });

  // 1. Nested-yargs domain commands: spice, reqif, sysml2
  if (langId === "spice") {
    const spiceMod = await import("../commands/spice.js");
    for (const file of files) {
      const baseArgv = {
        _: ["spice", normalizedAction],
        $0: "msx",
        file,
        out: outPath,
        output: outPath,
        format: format === "json" ? "json" : "pretty",
        ...(opts.extraArgs ?? {}),
      };
      if (normalizedAction === "inspect") {
        await spiceMod.SpiceInspectCommand.handler(baseArgv as unknown as ArgumentsCamelCase<never>);
      } else if (normalizedAction === "lint") {
        await spiceMod.SpiceLintCommand.handler(baseArgv as unknown as ArgumentsCamelCase<never>);
      } else if (normalizedAction === "to-modelica") {
        await spiceMod.SpiceToModelicaCommand.handler(baseArgv as unknown as ArgumentsCamelCase<never>);
      } else if (normalizedAction === "to-dae") {
        await spiceMod.SpiceToDaeCommand.handler(baseArgv as unknown as ArgumentsCamelCase<never>);
      } else if (normalizedAction === "diagram") {
        await spiceMod.SpiceDiagramCommand.handler({
          ...baseArgv,
          format: format === "json" ? "json" : "svg",
        } as unknown as ArgumentsCamelCase<never>);
      } else if (normalizedAction === "simulate") {
        await spiceMod.SpiceSimulateCommand.handler({
          ...baseArgv,
          format: format === "json" ? "json" : "table",
        } as unknown as ArgumentsCamelCase<never>);
      } else {
        console.error(`[spice] Unsupported action '${opts.action}'.`);
        process.exitCode = 1;
      }
    }
    return;
  }

  if (langId === "reqif") {
    const reqifMod = await import("../commands/reqif.js");
    for (const file of files) {
      const baseArgv = {
        _: ["reqif", normalizedAction],
        $0: "msx",
        file,
        out: outPath,
        output: outPath,
        format: format === "json" ? "json" : "table",
        ...(opts.extraArgs ?? {}),
      };
      if (normalizedAction === "inspect") {
        await reqifMod.ReqIfImportCommand.handler(baseArgv as unknown as ArgumentsCamelCase<never>);
      } else if (normalizedAction === "lint") {
        await reqifMod.ReqIfLintCommand.handler(baseArgv as unknown as ArgumentsCamelCase<never>);
      } else if (normalizedAction === "to-sysml2") {
        await reqifMod.ReqIfToSysmlCommand.handler(baseArgv as unknown as ArgumentsCamelCase<never>);
      } else if (normalizedAction === "to-modelica") {
        await reqifMod.ReqIfToModelicaCommand.handler(baseArgv as unknown as ArgumentsCamelCase<never>);
      } else {
        console.error(`[reqif] Unsupported action '${opts.action}'.`);
        process.exitCode = 1;
      }
    }
    return;
  }

  if (langId === "sysml2") {
    const sysmlMod = await import("../commands/sysml.js");
    if (normalizedAction === "inspect") {
      for (const file of files) {
        await sysmlMod.SysMLInfoCommand.handler({
          _: ["sysml", "info"],
          $0: "msx",
          file,
          format: format === "json" ? "json" : "table",
        } as unknown as ArgumentsCamelCase<never>);
      }
      return;
    }
    if (normalizedAction === "lint") {
      await sysmlMod.SysMLCheckCommand.handler({
        _: ["sysml", "check"],
        $0: "msx",
        files,
        format: format === "json" ? "json" : "terminal",
      } as unknown as ArgumentsCamelCase<never>);
      return;
    }
    if (normalizedAction === "to-ssp" || normalizedAction === "to-fmu") {
      for (const file of files) {
        await sysmlMod.SysMLExportCommand.handler({
          _: ["sysml", "export"],
          $0: "msx",
          file,
          format: normalizedAction === "to-ssp" ? "ssp" : "fmu",
          output: outPath,
        } as unknown as ArgumentsCamelCase<never>);
      }
      return;
    }
    if (normalizedAction === "to-dae") {
      const { SysML2DaeLowerer } = await import("@modelscript/sysml2");
      let combined = "";
      for (const f of files) {
        combined += fs.readFileSync(path.resolve(process.cwd(), f), "utf-8") + "\n";
      }
      const arena = await SysML2DaeLowerer.lowerSystem(combined);
      const { printArenaDAE } = await import("@modelscript/runtime");
      const text = printArenaDAE(arena);
      if (outPath) {
        fs.writeFileSync(path.resolve(process.cwd(), outPath), text, "utf-8");
      } else {
        process.stdout.write(text);
      }
      return;
    }
  }

  // 2. Standard 33 domain command modules (`<lang> <action> [files...]`)
  const loader = DOMAIN_COMMAND_LOADERS[langId];
  if (loader) {
    const cmdMod = await loader();
    const mapped = mapActionForDomain(langId, opts.action);
    const argvPayload = {
      _: [langId, mapped.action, ...files],
      $0: "msx",
      action: mapped.action,
      files,
      file: firstFile,
      out: outPath,
      output: outPath,
      format: format === "json" ? "json" : (opts.format ?? "terminal"),
      ...(opts.extraArgs ?? {}),
      ...(mapped.extraArgs ?? {}),
    };
    await cmdMod.handler(argvPayload as unknown as ArgumentsCamelCase<Record<string, unknown>>);
    return;
  }

  // 3. Core DSL languages (`modelica`, `modelscript`, `step`, `scad`, `owl2`, `csv`, `ssp`, `fortran`)
  const coreFormat: "terminal" | "json" = format === "json" ? "json" : "terminal";
  if (normalizedAction === "inspect") {
    for (const file of files) {
      await inspectCoreLanguageFile(langId, file, coreFormat, outPath);
    }
    return;
  }

  if (normalizedAction === "lint") {
    const { Lint } = await import("../commands/lint.js");
    await Lint.handler({
      _: ["lint"],
      $0: "msx",
      path: firstFile,
      paths: files.slice(1),
      language: langId,
      format: coreFormat,
    } as unknown as ArgumentsCamelCase<never>);
    return;
  }

  if ((langId === "modelica" || langId === "modelscript") && normalizedAction === "to-dae") {
    const { Compile } = await import("../commands/compile.js");
    await Compile.handler({
      _: ["compile"],
      $0: "msx",
      name: firstFile,
      paths: files.slice(1),
      output: outPath,
      ...(opts.extraArgs ?? {}),
    } as unknown as ArgumentsCamelCase<never>);
    return;
  }

  if ((langId === "modelica" || langId === "modelscript" || langId === "sysml2") && normalizedAction === "simulate") {
    const { Simulate } = await import("../commands/simulate.js");
    await Simulate.handler({
      _: ["simulate"],
      $0: "msx",
      name: firstFile,
      paths: files.slice(1),
      output: outPath,
      format: format === "json" ? "json" : "csv",
      solver: "dopri5",
      engine: "js",
      jacobian: "sparse",
      ...(opts.extraArgs ?? {}),
    } as unknown as ArgumentsCamelCase<never>);
    return;
  }

  console.error(`Action '${opts.action}' is not supported for language '${langId}'.`);
  process.exitCode = 1;
}
