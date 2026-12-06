#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import yargs, { type ArgumentsCamelCase, type Argv, type CommandBuilder, type CommandModule } from "yargs";
import { enforceEnterpriseCliEntitlement } from "./util/entitlement.js";

process.on("uncaughtException", (err) => {
  console.error("[msx] Uncaught Exception:", err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exit(1);
});

process.on("unhandledRejection", (reason) => {
  console.error(
    "[msx] Unhandled Rejection:",
    reason instanceof Error ? (reason.stack ?? reason.message) : String(reason),
  );
  process.exit(1);
});

/**
 * Wraps a `yargs` `CommandModule` with dynamic `import()` lazy loading so that CLI startup
 * and `--help` only load the specific command module being executed.
 */
function lazy(
  command: string | readonly string[],
  describe: string,
  importFn: () => Promise<Record<string, unknown>>,
  exportName: string,
  aliases?: string | readonly string[],
): CommandModule<Record<string, unknown>, Record<string, unknown>> {
  return {
    command,
    ...(aliases ? { aliases } : {}),
    describe,
    builder: (async (y: Argv) => {
      const mod = await importFn();
      const cmd = mod[exportName] as CommandModule<Record<string, unknown>, Record<string, unknown>>;
      if (typeof cmd.builder === "function") {
        return cmd.builder(y);
      }
      return cmd.builder ?? y;
    }) as unknown as CommandBuilder<Record<string, unknown>, Record<string, unknown>>,
    handler: async (args: ArgumentsCamelCase<Record<string, unknown>>) => {
      await enforceEnterpriseCliEntitlement(command);
      if (typeof args["lang"] === "string") {
        await enforceEnterpriseCliEntitlement(args["lang"]);
      }
      const mod = await importFn();
      const cmd = mod[exportName] as CommandModule<Record<string, unknown>, Record<string, unknown>>;
      return cmd.handler(args);
    },
  };
}

const packageJsonPath = path.resolve(
  import.meta.dirname ?? path.dirname(fileURLToPath(import.meta.url)),
  "../package.json",
);
let pkgVersion = "0.1.0";
try {
  const pkgContent = JSON.parse(fs.readFileSync(packageJsonPath, "utf-8"));
  if (pkgContent.version) pkgVersion = pkgContent.version;
} catch {
  // fallback
}

const rawArgs = process.argv.slice(2);

// Fast-path: when `--daemon` is passed, forward the invocation over the local Unix socket
// to the persistent compiler daemon to bypass Node/WASM cold-start latency.
if (rawArgs.includes("--daemon")) {
  const daemonArgs = rawArgs.filter((a) => a !== "--daemon");
  const { isSocketAlive, startDaemon, forwardToDaemon } = await import("./daemon/daemon-client.js");
  const status = await isSocketAlive(50);
  if (!status.alive) {
    await startDaemon();
  }
  const code = await forwardToDaemon(daemonArgs);
  if (typeof code === "number") {
    process.exit(code);
  }
}

const binName = path.basename(process.argv[1] ?? "").replace(/\.[cm]?[jt]s$/, "");
const scriptName = binName === "msx" ? "msx" : "modelscript";

await yargs(rawArgs)
  .scriptName(scriptName)
  .usage(`CLI for ModelScript ${pkgVersion}`)
  .option("daemon", {
    description: "Execute command using background compiler daemon for instant speed",
    type: "boolean",
  })
  .command(
    lazy(
      "daemon <action>",
      "Manage the background compiler daemon for instant compilation",
      () => import("./commands/daemon.js"),
      "Daemon",
    ),
  )
  .command(
    lazy(
      "cloud <action> [target]",
      "Manage cloud HPC jobs, compute profiles, credit wallet, and live telemetry",
      () => import("./commands/cloud.js"),
      "Cloud",
    ),
  )
  // Modeling & Simulation
  .command(
    lazy(
      ["inspect <files..>", "info <files..>", "summary <files..>"],
      "Inspect and summarize engineering models across any supported ModelScript language",
      () => import("./commands/inspect.js"),
      "Inspect",
      ["info", "summary"],
    ),
  )
  .command(
    lazy(
      ["simulate <name> [paths..]", "sim <name> [paths..]"],
      "Simulate a Modelica model, SysML v2 system, FMU archive, or domain engineering deck",
      () => import("./commands/simulate.js"),
      "Simulate",
      ["sim"],
    ),
  )
  .command(
    lazy(
      ["compile <name> [paths..]", "flatten <name> [paths..]", "convert <name> [paths..]"],
      "Flatten or lower a Modelica, SysML v2, or domain engineering model to DAE, Modelica, SysML v2, SSP, or FMU",
      () => import("./commands/compile.js"),
      "Compile",
      ["flatten", "convert"],
    ),
  )
  .command(
    lazy(
      "instantiate <name> <paths...>",
      "Instantiate and query AST structure of a Modelica model",
      () => import("./commands/instantiate.js"),
      "Instantiate",
    ),
  )
  .command(
    lazy(
      "fmu <name> [paths..]",
      "Export, validate, inspect, build, or simulate an FMU archive",
      () => import("./commands/fmu.js"),
      "Fmu",
      ["export-fmu"],
    ),
  )
  .command(
    lazy(
      "import-fmu <fmu>",
      "Import an FMU archive and generate an acausal or causal Modelica wrapper",
      () => import("./commands/import-fmu.js"),
      "ImportFmu",
      ["fmu-import"],
    ),
  )
  .command(
    lazy(
      "csg <name> <paths...>",
      "Compile and extract CSG topologies to 3D meshes",
      () => import("./commands/csg.js"),
      "BuildCSG",
    ),
  )
  .command(lazy("mc <name> <paths..>", "Run Monte Carlo simulation", () => import("./commands/mc.js"), "MC"))
  .command(
    lazy(
      "uq <name> <paths..>",
      "Run analytical, spectral, or reliability Uncertainty Quantification (FOSM, UT, Sobol, gPCE, FORM, SORM, Subset)",
      () => import("./commands/uq.js"),
      "UQ",
    ),
  )
  .command(
    lazy(
      "optimize <name> <paths..>",
      "Solve an optimal control problem for a Modelica model",
      () => import("./commands/optimize.js"),
      "Optimize",
    ),
  )
  .command(
    lazy(
      "grad <name> <paths..>",
      "Compute exact parameter sensitivities through simulation using continuous adjoints",
      () => import("./commands/grad.js"),
      "Grad",
    ),
  )
  .command(
    lazy(
      ["bifurcation <name>", "bif <name>"],
      "Trace nonlinear steady-state equilibrium curves and detect Fold (LP), Hopf (HB), and Branch (BP) bifurcations",
      () => import("./commands/bifurcation.js"),
      "Bifurcation",
      ["bif"],
    ),
  )
  .command(
    lazy(
      "surrogate <name> [paths..]",
      "Train or import an AI surrogate model (ROM) and generate C, ONNX, or Modelica code",
      () => import("./commands/surrogate.js"),
      "Surrogate",
    ),
  )
  .command(
    lazy(
      "verify [target] [paths..]",
      "Unified formal verification and simulation validation for SysML v2 and Modelica",
      () => import("./commands/verify.js"),
      "Verify",
    ),
  )
  .command(
    lazy(
      "falsify",
      "Run adversarial multi-domain requirement falsification across SysML, Modelica, and CAD",
      () => import("./commands/falsify.js"),
      "Falsify",
    ),
  )
  .command(
    lazy(
      "export-formal <paths..>",
      "Export SysML v2 models to standard formal verification formats (SMT-LIB2, nuXmv, OCRA)",
      () => import("./commands/export-formal.js"),
      "ExportFormal",
    ),
  )
  .command(
    lazy(
      "verify-decisions <paths..>",
      "Formally verify SysML v2 decision tables, decide nodes, and state guards for exhaustiveness and disjointness",
      () => import("./commands/verify-decisions.js"),
      "VerifyDecisions",
    ),
  )
  .command(
    lazy(
      "decompose <paths..>",
      "Perform symbolic state-space region decomposition over SysML v2 decision conditions",
      () => import("./commands/decompose.js"),
      "Decompose",
    ),
  )
  .command(
    lazy(
      "generate-tests <paths..>",
      "Synthesize formal boundary-condition and 100% MC/DC test suites from SysML v2 models",
      () => import("./commands/generate-tests.js"),
      "GenerateTests",
    ),
  )
  .command(
    lazy(
      "db <action>",
      "Database schema migration, health verification, and pre-flight snapshot management",
      () => import("./commands/db.js"),
      "Db",
    ),
  )
  .command(
    lazy(
      "cosim",
      "Co-simulation management (sessions, participants, FMUs, replay)",
      () => import("./commands/cosim.js"),
      "Cosim",
    ),
  )
  // Verification, Linting & Translation
  .command(
    lazy(
      ["lint <path> [paths...]", "check <path> [paths...]", "validate <path> [paths...]"],
      "Lint polyglot libraries using QueryEngine and DSL parsers",
      () => import("./commands/lint.js"),
      "Lint",
      ["check", "validate"],
    ),
  )
  .command(
    lazy(
      "format <files..>",
      "Format source files using their language DSL formatter or unparser",
      () => import("./commands/format.js"),
      "Format",
    ),
  )
  .command(
    lazy(
      "unparse <file>",
      "Unparse and re-synthesize clean source code from the language AST",
      () => import("./commands/unparse.js"),
      "Unparse",
    ),
  )
  .command(
    lazy(
      "diff <file1> <file2>",
      "Compute an AST-aware semantic diff between two model files (supports any registered DSL)",
      () => import("./commands/diff.js"),
      "Diff",
    ),
  )
  .command(
    lazy(
      "pr-diff [file]",
      "Compute visual and semantic pull request diff across Git revisions (SysML v2, Modelica)",
      () => import("./commands/pr-diff.js"),
      "PrDiff",
    ),
  )
  .command(
    lazy(
      "merge [base] [ours] [theirs]",
      "Perform an AST/CST-aware 3-way semantic merge across base, ours, and theirs model files",
      () => import("./commands/merge.js"),
      "Merge",
    ),
  )
  .command(
    lazy(
      "render <name> [paths..]",
      "Render Modelica class diagram or icon to SVG",
      () => import("./commands/render.js"),
      "Render",
    ),
  )
  .command(
    lazy(
      "tapeout <file>",
      "Synthesize, verify (SAT LEC), place, route, and export Verilog RTL to GDSII",
      () => import("./commands/tapeout.js"),
      "Tapeout",
    ),
  )
  .command(
    lazy(
      "pdk <action> [pdk]",
      "List, pull, or inspect cached open-source PDK packs",
      () => import("./commands/pdk.js"),
      "PdkCommand",
    ),
  )
  .command(
    lazy(
      "i18n <paths..>",
      "Extract internationalization (.pot) translation templates from Modelica models",
      () => import("./commands/i18n.js"),
      "I18n",
    ),
  )
  // Digital Thread, Enterprise Coexistence & Brownfield Alignment
  .command(
    lazy(
      "polyglot <action>",
      "Multi-domain TGG projection, formal verification, and digital thread tracking",
      () => import("./commands/polyglot.js"),
      "Polyglot",
    ),
  )
  .command(
    lazy(
      "align <source> <target>",
      "Fuzzy align and correlate brownfield engineering assets (STEP CAD, Modelica, SysML v2, ReqIF)",
      () => import("./commands/align.js"),
      "Align",
    ),
  )
  .command(
    lazy(
      "oslc <action>",
      "OSLC Core 3.0 enterprise coexistence gateway for Teamcenter-, Windchill-, and DOORS-compatible repositories",
      () => import("./commands/oslc.js"),
      "Oslc",
    ),
  )
  .command(
    lazy(
      "sysml <action>",
      "OMG SysML v2 engineering toolkit: standard interchange (.sysmlx), validation, and container export",
      () => import("./commands/sysml.js"),
      "SysML",
    ),
  )
  .command(
    lazy(
      "reqif <action>",
      "Lossless OMG ReqIF 1.2 requirements interchange with DOORS-, Polarion-, and Teamcenter-compatible files",
      () => import("./commands/reqif.js"),
      "ReqIf",
    ),
  )
  .command(
    lazy(
      "magicdraw <action> <file>",
      "MagicDraw / Cameo (.mdzip, .mdxml, .xmi) inspection, linting, diagramming, and SysML v2/ReqIF/Modelica migration",
      () => import("./commands/magicdraw.js"),
      "MagicDraw",
    ),
  )
  .command(
    lazy(
      "spice <action>",
      "SPICE netlist (.cir, .sp, .net) analog & mixed-signal simulation and translation",
      () => import("./commands/spice.js"),
      "Spice",
    ),
  )
  .command(
    lazy(
      "kicad <action>",
      "KiCad ECAD (.kicad_pcb, .kicad_sch) linting, ERC, DRC, RLGC parasitics, consistency, and IPC-2581 translation",
      () => import("./commands/kicad.js"),
      "KiCad",
    ),
  )
  .command(
    lazy(
      "atopile <action>",
      "atopile (.ato) code-first hardware linting, tolerance verification, netlist elaboration, and IPC-2581 export",
      () => import("./commands/atopile.js"),
      "Atopile",
    ),
  )
  .command(
    lazy(
      "ddp <action>",
      "Digital Data Package (prostep ivip PSI 21 / OMG CASCaRA) packaging, inspection, and AASX bridging",
      () => import("./commands/ddp.js"),
      "Ddp",
    ),
  )
  .command(
    lazy(
      "dhf <action> [paths..]",
      "Design History File (FDA 21 CFR 820.30 / ISO 14971 / IEC 62304) regulatory compliance exporter",
      () => import("./commands/dhf.js"),
      "Dhf",
    ),
  )
  // Language Engineering & DSL Tooling
  .command(
    lazy(
      "build [entry]",
      "Compile the generated parser AssemblyScript into WASM and native platform binaries",
      () => import("./commands/build.js"),
      "Build",
    ),
  )
  .command(
    lazy(
      "generate [target] [entries..]",
      "Generate parser tables or a full VS Code extension from DSL language specs",
      () => import("./commands/generate.js"),
      "Generate",
    ),
  )
  .command(
    lazy(
      "parse <file>",
      "Parse a file using its language DSL parser (supports any registered language)",
      () => import("./commands/parse.js"),
      "Parse",
    ),
  )
  .command(
    lazy(
      ["language <action> [target]", "lang <action> [target]"],
      "Manage registered language DSLs (list, register, unregister)",
      () => import("./commands/language.js"),
      "Language",
      ["lang"],
    ),
  )
  .command(
    lazy(
      "lsp",
      "Start the ModelScript polyglot Language Server (over stdio for editor integration)",
      () => import("./commands/lsp.js"),
      "Lsp",
    ),
  )
  .command(
    lazy(
      "editor [lang]",
      "Launch the lightweight single-language UI editor (or dual-editor DSL workbench)",
      () => import("./commands/editor.js"),
      "Editor",
    ),
  )
  .command(
    lazy(
      "sandbox [entries..]",
      "Start a VS Code Web sandbox with on-the-fly compiled multi-language extension",
      () => import("./commands/sandbox.js"),
      "Sandbox",
    ),
  )
  // Package Management & Registry
  .command(
    lazy(
      "init [path]",
      "Initialize a modelscript.yaml manifest for a ModelScript project",
      () => import("./commands/init.js"),
      "Init",
    ),
  )
  .command(
    lazy(
      "login",
      "Log in to the ModelScript Package Registry & Platform",
      () => import("./commands/login.js"),
      "Login",
    ),
  )
  .command(
    lazy(
      "logout",
      "Log out from the ModelScript Package Registry & Platform",
      () => import("./commands/logout.js"),
      "Logout",
    ),
  )
  .command(
    lazy(
      "whoami",
      "Display information about the currently authenticated user",
      () => import("./commands/whoami.js"),
      "WhoAmI",
    ),
  )
  .command(
    lazy(
      "token <action>",
      "Manage granular personal access tokens (create, list, revoke)",
      () => import("./commands/token.js"),
      "Token",
    ),
  )
  .command(
    lazy(
      "keys <action>",
      "Manage cryptographic signing keys and signed account identity",
      () => import("./commands/keys.js"),
      "KeysCommand",
      ["key"],
    ),
  )
  .command(
    lazy(
      "sign <file>",
      "Cryptographically sign a post or verify a W3C Data Integrity proof",
      () => import("./commands/sign.js"),
      "SignCommand",
    ),
  )
  .command(
    lazy(
      "install [package]",
      "Install registry, archive, or ALM remote dependencies into .modelscript/packages/",
      () => import("./commands/install.js"),
      "Install",
      ["i", "add"],
    ),
  )
  .command(
    lazy(
      "search <query>",
      "Search packages in the ModelScript Package Registry",
      () => import("./commands/search.js"),
      "Search",
    ),
  )
  .command(
    lazy(
      "remove <package>",
      "Remove an installed package from .modelscript/packages/, modelscript.yaml, and modelscript.lock",
      () => import("./commands/remove.js"),
      "Remove",
      ["uninstall", "rm"],
    ),
  )
  .command(
    lazy(
      "update [package]",
      "Update one or all workspace dependencies in modelscript.yaml to their latest registry versions",
      () => import("./commands/update.js"),
      "Update",
      ["upgrade", "up"],
    ),
  )
  .command(
    lazy(
      "info <package>",
      "Show package metadata and available versions from the ModelScript Package Registry",
      () => import("./commands/info.js"),
      "Info",
      ["view", "show"],
    ),
  )
  .command(
    lazy(
      "remote <subcommand>",
      "Manage protocol/API ALM remotes (DOORS Next, Jama, Codebeamer, Polarion, Jira) in modelscript.yaml",
      () => import("./commands/remote.js"),
      "Remote",
    ),
  )
  .command(
    lazy(
      "sync <subcommand>",
      "Synchronize protocol/API ALM dependencies (pull, status, push)",
      () => import("./commands/sync.js"),
      "Sync",
    ),
  )
  .command(
    lazy(
      "publish [path]",
      "Publish a library directory or single Modelica file to the ModelScript Package Registry",
      () => import("./commands/publish.js"),
      "Publish",
    ),
  )
  .command(
    lazy(
      "pack [path]",
      "Create an offline distribution zip archive from a package",
      () => import("./commands/pack.js"),
      "Pack",
    ),
  )
  .command(
    lazy(
      "vendor [path]",
      "Vendor all workspace dependencies into a local directory for offline air-gap execution",
      () => import("./commands/vendor.js"),
      "Vendor",
    ),
  )
  .command(
    lazy(
      "mirror [packages..]",
      "Mirror packages to an air-gap directory or bundle, or import an air-gap bundle into local store",
      () => import("./commands/mirror.js"),
      "Mirror",
    ),
  )
  .command(
    lazy(
      "stdlib [action] [pack]",
      "Manage, list, and synchronize polyglot standard libraries across supported ModelScript languages",
      () => import("./commands/stdlib.js"),
      "Stdlib",
    ),
  )
  .command(
    lazy(
      "unpublish [path]",
      "Remove a published library version from the ModelScript Package Registry",
      () => import("./commands/unpublish.js"),
      "Unpublish",
    ),
  )
  .command(
    lazy(
      ["deprecate <package> [reason]", "undeprecate <package>"],
      "Deprecate or un-deprecate a package release in the registry",
      () => import("./commands/deprecate.js"),
      "Deprecate",
      ["undeprecate"],
    ),
  )
  .command(
    lazy(
      ["yank <package> [reason]", "unyank <package>"],
      "Yank (tombstone) or restore a package release in the registry",
      () => import("./commands/yank.js"),
      "Yank",
      ["unyank"],
    ),
  )
  .command(
    lazy(
      "hub <command>",
      "Manage, configure, and inspect ModelScript Network nodes",
      () => import("./commands/hub.js"),
      "Hub",
      ["modelscript", "node"],
    ),
  )
  .command(
    lazy(
      "archive [action] [users..]",
      "GDPR Art. 20 / CCPA data archive export with async worker queue and concurrency limits",
      () => import("./commands/archive.js"),
      "Archive",
    ),
  )
  .command(
    lazy(
      ["domain <lang> <action> [files..]", "tool <lang> <action> [files..]"],
      "Invoke domain-specific engineering actions and solvers for any registered language",
      () => import("./commands/domain.js"),
      "Domain",
      ["tool"],
    ),
  )
  .command(
    lazy(
      "ampl <action> [files..]",
      "Inspect, lint, solve, and lower AMPL mathematical programming models (.mod, .dat)",
      () => import("./commands/ampl.js"),
      "AmplCommand",
    ),
  )
  .command(
    lazy(
      "aspen <action> [files..]",
      "Inspect, lint, solve, and lower Aspen-compatible chemical process flowsheets (.in, .inp, .bkp)",
      () => import("./commands/aspen.js"),
      "AspenCommand",
    ),
  )
  .command(
    lazy(
      "swmm <action> [files..]",
      "Inspect, lint, route, and lower US EPA SWMM 5.x stormwater networks (.inp)",
      () => import("./commands/swmm.js"),
      "SwmmCommand",
    ),
  )
  .command(
    lazy(
      "touchstone <action> [files..]",
      "Inspect, lint, verify passivity, and lower Touchstone N-Port models (.s1p ... .sNp, .ts)",
      () => import("./commands/touchstone.js"),
      "TouchstoneCommand",
    ),
  )
  .command(
    lazy(
      "ibis <action> [files..]",
      "Inspect, lint, evaluate, and lower ANSI/EIA-656-B IBIS buffer models (.ibs)",
      () => import("./commands/ibis.js"),
      "IbisCommand",
    ),
  )
  .command(
    lazy(
      "opendss <action> [files..]",
      "Inspect, lint, solve power flow, and lower EPRI OpenDSS distribution circuits (.dss)",
      () => import("./commands/opendss.js"),
      "OpenDssCommand",
    ),
  )
  .command(
    lazy(
      "c <action> [files..]",
      "Inspect, lint, and bridge C99/ANSI C files and headers (.c, .h)",
      () => import("./commands/c.js"),
      "CCommand",
    ),
  )
  .command(
    lazy(
      "openscenario <action> [files..]",
      "Inspect, lint, simulate, and lower ASAM OpenSCENARIO scenario files (.xosc, .osc)",
      () => import("./commands/openscenario.js"),
      "OpenScenarioCommand",
    ),
  )
  .command(
    lazy(
      "pscad <action> [files..]",
      "Inspect, lint, diff, and simulate PSCAD-compatible projects (.pscx, .pslx)",
      () => import("./commands/pscad.js"),
      "PscadCommand",
    ),
  )
  .command(
    lazy(
      "psse <action> [files..]",
      "Inspect, lint, and visualize PSS/E-compatible RAW power flow cases (.raw)",
      () => import("./commands/psse.js"),
      "PsseCommand",
    ),
  )
  .command(
    lazy(
      "benchmark [suite]",
      "Run industrial SOTA verification and scalability benchmarks for PSS/E and PSCAD",
      () => import("./commands/benchmark.js"),
      "BenchmarkCommand",
    ),
  )
  .command(
    lazy(
      "opf <action> [files..]",
      "Optimal Power Flow: solve DC/AC OPF, export to AMPL or ExaGO, and compute LMPs",
      () => import("./commands/opf.js"),
      "OpfCommand",
    ),
  )
  .command(
    lazy(
      "matpower <action> [files..]",
      "Inspect, lint, solve, and convert MATPOWER power network cases (.m)",
      () => import("./commands/matpower.js"),
      "MatpowerCommand",
    ),
  )
  .command(
    lazy(
      "comtrade <action> [files..]",
      "Inspect, lint, analyze, and convert COMTRADE fault recordings (.cfg, .dat, .cff)",
      () => import("./commands/comtrade.js"),
      "ComtradeCommand",
    ),
  )
  .command(
    lazy(
      "dbc <action> [files..]",
      "Inspect, lint, lower to DAE, and export Vector CAN / CAN-FD signal databases (.dbc)",
      () => import("./commands/dbc.js"),
      "DbcCommand",
    ),
  )
  .command(
    lazy(
      "mdf4 <action> [files..]",
      "Inspect, lint, decode CAN frames, evaluate STL, and lower ASAM MDF4 logs (.mf4, .mdf)",
      () => import("./commands/mdf4.js"),
      "Mdf4Command",
    ),
  )
  .command(
    lazy(
      "mcap <action> [files..]",
      "Inspect, lint, evaluate STL, mine OpenSCENARIO, and lower MCAP / ROS 2 logs (.mcap)",
      () => import("./commands/mcap.js"),
      "McapCommand",
    ),
  )
  .command(
    lazy(
      "osi <action> [files..]",
      "Inspect, lint, convert to OpenSCENARIO, and lower ASAM OSI 3.x traces (.osi, .osi.json)",
      () => import("./commands/osi.js"),
      "OsiCommand",
    ),
  )
  .command(
    lazy(
      "qualify <action>",
      "Classify ISO 26262 TCL (TI/TD) and generate ASIL-D / SOTIF tool qualification dossiers",
      () => import("./commands/qualify.js"),
      "QualifyCommand",
    ),
  )
  .command(
    lazy(
      "scl <action> [files..]",
      "Inspect, lint, audit, and convert IEC 61850 Substation Configuration files (.scd, .cid, .ssd)",
      () => import("./commands/scl.js"),
      "SclCommand",
    ),
  )
  .command(
    lazy(
      "waterml <action> [files..]",
      "Inspect, lint, fit rating curves, and convert OGC WaterML timeseries (.waterml, .wml2, .xml, .json)",
      () => import("./commands/waterml.js"),
      "WatermlCommand",
    ),
  )
  .command(
    lazy(
      "atp <action> [files..]",
      "Inspect, lint, simulate, and convert ATP-EMTP transient card decks (.atp, .dat)",
      () => import("./commands/atp.js"),
      "AtpCommand",
    ),
  )
  .command(
    lazy(
      "dnp3 <action> [files..]",
      "Inspect, lint, process telemetry, and convert IEEE 1815 / DNP3 device profiles (.dnp3, .xml, .json)",
      () => import("./commands/dnp3.js"),
      "Dnp3Command",
    ),
  )
  .command(
    lazy(
      "scada <action> [files..]",
      "Compile Electric SCADA workspaces, verify supervisory commands, and run what-if surrogates",
      () => import("./commands/scada.js"),
      "ScadaCommand",
    ),
  )
  .command(
    lazy(
      "oneliner <action> [files..]",
      "Inspect, lint, solve short-circuit faults, and convert ASPEN OneLiner / CAPE cases (.olx, .dxt)",
      () => import("./commands/oneliner.js"),
      "OnelinerCommand",
    ),
  )
  .command(
    lazy(
      "sel <action> [files..]",
      "Inspect, lint, evaluate protection, and convert SEL relay settings (.rcf, .rdb, .sel, .txt)",
      () => import("./commands/sel.js"),
      "SelCommand",
    ),
  )
  .command(
    lazy(
      "hec-hms <action> [files..]",
      "Inspect, lint, simulate runoff, and convert HEC-HMS hydrologic basin models (.basin, .hms)",
      () => import("./commands/hec-hms.js"),
      "HecHmsCommand",
    ),
  )
  .command(
    lazy(
      "asm <action> [files..]",
      "Inspect, lint, simulate biokinetics, and convert IWA Activated Sludge Models (.asm, .bsm, .wrrf)",
      () => import("./commands/asm.js"),
      "AsmCommand",
    ),
  )
  .command(
    lazy(
      "pslf <action> [files..]",
      "Inspect, lint, solve, and convert GE PSLF transmission cases (.epc, .dyd)",
      () => import("./commands/pslf.js"),
      "PslfCommand",
    ),
  )
  .command(
    lazy(
      "cgmes <action> [files..]",
      "Inspect, lint, convert and solve ENTSO-E CIM / CGMES European grid models",
      () => import("./commands/cgmes.js"),
      "CgmesCommand",
    ),
  )
  .command(
    lazy(
      "powerfactory <action> [files..]",
      "Inspect, solve, lint, and visualize DIgSILENT PowerFactory models (.dz, .pfd, .xml)",
      () => import("./commands/powerfactory.js"),
      "PowerFactoryCommand",
      ["pf"],
    ),
  )
  .command(
    lazy(
      "dossier <action> [files..]",
      "Compile, watermark, and cryptographically sign NERC RSAW & NIST OSCAL compliance dossiers",
      () => import("./commands/dossier.js"),
      "DossierCommand",
    ),
  )
  .command(
    lazy(
      "gatekeeper <action> [files..]",
      "Run automated 5-stage ISO Grid Code screening pipeline or start gatekeeper CI/CD service",
      () => import("./commands/gatekeeper.js"),
      "GatekeeperCommand",
    ),
  )
  .command(
    lazy(
      "optical <action> [files..]",
      "Inspect Telcordia .sor OTDR traces, solve DWDM GSNR transmission budgets, and lint optical networks",
      () => import("./commands/optical.js"),
      "OpticalCommand",
    ),
  )
  .command(
    lazy(
      "ran <action> [files..]",
      "Solve microwave link budgets, parse NSMA/Planet antenna patterns, and compute Fresnel clearance",
      () => import("./commands/ran.js"),
      "RanCommand",
    ),
  )
  .command(
    lazy(
      "fiber <action> [files..]",
      "Locate OTDR faults along GIS cable paths, trace strand continuity, and audit SRLG diversity",
      () => import("./commands/fiber.js"),
      "FiberCommand",
    ),
  )
  .command(
    lazy(
      "relap5 <action> [files..]",
      "Inspect, lint, solve kinetics, and lower RELAP5-3D thermal-hydraulic reactor decks (.i, .inp, .r5)",
      () => import("./commands/relap5.js"),
      "Relap5Command",
    ),
  )
  .command(
    lazy(
      "eclipse <action> [files..]",
      "Inspect, lint, solve reservoir depletion, and lower ECLIPSE-format reservoir decks (.data, .dat, .inc)",
      () => import("./commands/eclipse.js"),
      "EclipseCommand",
    ),
  )
  .command(
    lazy(
      "sbml <action> [files..]",
      "Inspect, lint, simulate biochemical networks, and lower SBML models (.sbml, .xml)",
      () => import("./commands/sbml.js"),
      "SbmlCommand",
    ),
  )
  .command(
    lazy(
      "jsbsim <action> [files..]",
      "Inspect, lint, simulate 6-DOF flight dynamics, and lower JSBSim models (.xml)",
      () => import("./commands/jsbsim.js"),
      "JsbsimCommand",
    ),
  )
  .command(
    lazy(
      "olga <action> [files..]",
      "Simulate, lint, verify, and visualize OLGA-compatible multiphase flow models (.opi, .key, .genkey)",
      () => import("./commands/olga.js"),
      "OlgaCommand",
    ),
  )
  .command(
    lazy(
      "frac <action> [files..]",
      "Real-time hydraulic completions, slurry hydraulics, perforation erosion, fracture compliance, and screen-out analytics",
      () => import("./commands/frac.js"),
      "FracCommand",
    ),
  )
  .command(
    lazy(
      "easy5 <action> [files..]",
      "Inspect, lint, linearize, and project EASY5 continuous simulation models (.ez5, .ezm, .ezd, .eas)",
      () => import("./commands/easy5.js"),
      "Easy5Command",
    ),
  )
  .command(
    lazy(
      "rocets <action> [files..]",
      "Inspect, lint, balance, simulate, and project NASA ROCETS liquid propulsion models (.roc, .deck)",
      () => import("./commands/rocets.js"),
      "RocetsCommand",
    ),
  )
  .command(
    lazy(
      "gensys <action> [files..]",
      "Inspect, lint, and verify GENSYS-compatible railway vehicle models (.calc, .run, .sub)",
      () => import("./commands/gensys.js"),
      "GensysCommand",
    ),
  )
  .command(
    lazy(
      "adams <action> [files..]",
      "Inspect, analyze, solve, and project Adams-compatible multibody models (.adm, .cmd, .acf)",
      () => import("./commands/adams.js"),
      "AdamsCommand",
    ),
  )
  .command(
    lazy(
      "simpack <action> [files..]",
      "Inspect, analyze, and lower SIMPACK-compatible multibody models (.spck, .sim, .mbs)",
      () => import("./commands/simpack.js"),
      "SimpackCommand",
    ),
  )
  .command(
    lazy(
      "urdf <action> [files..]",
      "Inspect, validate, solve kinematics, and project ROS URDF & SDFormat robot models (.urdf, .sdf, .xacro)",
      () => import("./commands/urdf.js"),
      "UrdfCommand",
    ),
  )
  .command(
    lazy(
      "ros2 <action> [target]",
      "Inspect live ROS 2 robots via rosbridge, echo topics, and run sim-to-real trajectory diffs",
      () => import("./commands/ros2.js"),
      "Ros2Command",
    ),
  )
  .command(
    lazy(
      "skills <action> [name]",
      "List and install packaged ModelScript AI agent skills (Claude, Codex, Cursor)",
      () => import("./commands/skills.js"),
      "SkillsCommand",
    ),
  )
  .command(
    lazy(
      "verilog-a <action> [files..]",
      "Inspect, validate, lower to DAE, and project Verilog-A / Verilog-AMS compact models (.va, .vams)",
      () => import("./commands/verilog-a.js"),
      "VerilogACommand",
    ),
  )
  .command(
    lazy(
      "plcopen <action> [files..]",
      "Inspect, validate, simulate, and project IEC 61131-3 PLCopen XML & Structured Text models (.xml, .plcopen, .st)",
      () => import("./commands/plcopen.js"),
      "PlcopenCommand",
    ),
  )
  .command(
    lazy(
      "opendrive <action> [files..]",
      "Inspect, validate, sample clothoids, lower to DAE, and project OpenDRIVE road networks (.xodr, .xml)",
      () => import("./commands/opendrive.js"),
      "OpenDriveCommand",
    ),
  )
  .command(
    lazy(
      "energyplus <action> [files..]",
      "Inspect, validate, lower to DAE, and project US DOE EnergyPlus building models (.idf, .epJSON)",
      () => import("./commands/energyplus.js"),
      "EnergyPlusCommand",
    ),
  )
  .command(
    lazy(
      "epanet <action> [files..]",
      "Inspect, validate, solve hydraulics, lower to DAE, and project US EPA EPANET water networks (.inp)",
      () => import("./commands/epanet.js"),
      "EpanetCommand",
    ),
  )
  .command(
    lazy(
      "ccsds <action> [files..]",
      "Inspect, validate, propagate, lower to DAE, and project CCSDS and XTCE spacecraft data (.oem, .opm, .omm, .xtce)",
      () => import("./commands/ccsds.js"),
      "CcsdsCommand",
    ),
  )
  .command(
    lazy(
      "simulink <action> [files..]",
      "Inspect, lint, lower to DAE, and project Simulink-compatible control models (.slx, .mdl)",
      () => import("./commands/simulink.js"),
      "SimulinkCommand",
    ),
  )
  .command(
    lazy(
      "twentysim <action> [files..]",
      "Inspect, lint (SCAP causality), simulate, render SVG, and lower 20-sim Bond Graph & SIDOPS models (.emx, .emxz, .sid)",
      () => import("./commands/twentysim.js"),
      "TwentySimCommand",
    ),
  )
  .command(
    lazy(
      "autosar <action> [files..]",
      "Inspect, lint, simulate Virtual RTE, lower to DAE, and project AUTOSAR Classic and Adaptive architectures (.arxml)",
      () => import("./commands/autosar.js"),
      "AutosarCommand",
    ),
  )
  .command(
    lazy(
      "lps <action> [files..]",
      "Inspect, lint, simulate, and verify PipelineStudio-compatible gas & liquid networks (.lps, .tgx, .tlx, .tgn, .tln)",
      () => import("./commands/lps.js"),
      "LpsCommand",
    ),
  )
  .command(
    lazy(
      "sima <action> [files..]",
      "Inspect, lint, verify, and project SIMO/RIFLEX-compatible offshore marine models (.inp, .sima, .hyd)",
      () => import("./commands/sima.js"),
      "SimaCommand",
    ),
  )
  .command(
    lazy(
      "gtsuite <action> [files..]",
      "Inspect, lint, simulate, diagram, and project GT-SUITE / GT-POWER-compatible engine models (.gtm, .gtd, .gtx)",
      () => import("./commands/gtsuite.js"),
      "GtSuiteCommand",
    ),
  )
  .command(
    lazy(
      "cfd <action> [files..]",
      "Inspect, lint, solve, and project CFD aerodynamic models (.cfg, .foam, .su2)",
      () => import("./commands/cfd.js"),
      "CfdCommand",
    ),
  )
  .command(
    lazy(
      "fea <action> [files..]",
      "Inspect, lint, solve, and project FEA structural models (.inp, .bdf, .dat)",
      () => import("./commands/fea.js"),
      "FeaCommand",
    ),
  )
  .command(
    lazy(
      "qif <action> [files..]",
      "Inspect, validate ASME Y14.5 GD&T & NIST QIF rules, compute SPC capability, and project ISO 23952 QIF models (.qif)",
      () => import("./commands/qif.js"),
      "QifCommand",
    ),
  )
  .command(
    lazy(
      "ifc <action> [file]",
      "Inspect, lint, validate IDS, detect 3D clashes, verify building codes, slice floorplans, lower to thermal DAE, and run TGG rules for IFC models (.ifc, .ifcspf)",
      () => import("./commands/ifc.js"),
      "IfcCommand",
    ),
  )
  .command(
    lazy(
      "oscal <action> [files..]",
      "Inspect, resolve profiles, verify NIST SP 800-53 / SP 800-82 CPS compliance, and project NIST OSCAL models (.oscal.json, .oscal.yaml, .oscal.xml)",
      () => import("./commands/oscal.js"),
      "OscalCommand",
    ),
  )
  .command(
    lazy(
      "aml <action> [files..]",
      "Inspect, validate, virtually commission, lower to DAE, and project IEC 62714 AutomationML / CAEX models (.aml, .caex, .amlx)",
      () => import("./commands/automationml.js"),
      "AutomationMLCommand",
      ["automationml", "caex"],
    ),
  )
  .command(
    lazy(
      "opensim <action> [files..]",
      "Inspect, validate musculoskeletal kinematics & Hill-type muscles (M9101–M9110), simulate muscle activation, and project OpenSim models (.osim)",
      () => import("./commands/medical.js"),
      "OpenSimCommand",
    ),
  )
  .command(
    lazy(
      "dicom-rt <action> [files..]",
      "Inspect, verify QUANTEC OAR dose constraints & MLC leaf kinematics (M9201–M9210), compute DVH/BED/EQD2, and project DICOM-RT plans (.rtplan, .rtstruct, .rtdose)",
      () => import("./commands/medical.js"),
      "DicomRtCommand",
    ),
  )
  .command(
    lazy(
      "cellml <action> [files..]",
      "Inspect, validate SI dimensional units & component connections (M9301–M9310), integrate electrophysiology ODEs, and project CellML models (.cellml)",
      () => import("./commands/medical.js"),
      "CellmlCommand",
    ),
  )
  .command(
    lazy(
      "febio <action> [files..]",
      "Inspect, validate hyperelastic/biphasic tissue mechanics & SOFA surgical scenes (M9401–M9410), solve strain energy, and project FEBio/SOFA models (.feb, .scn)",
      () => import("./commands/medical.js"),
      "FebioCommand",
      ["sofa"],
    ),
  )
  .command(
    lazy(
      "nifti <action> [files..]",
      "Inspect, validate qform/sform RAS affine transforms (M9501–M9510), extract iso-surface meshes, and project NIfTI/NRRD volumes (.nii, .nrrd, .nhdr)",
      () => import("./commands/medical.js"),
      "NiftiCommand",
      ["nrrd"],
    ),
  )
  .command(
    lazy(
      "topas <action> [files..]",
      "Inspect, validate TOPAS/GATE hadrontherapy beamlines (M9601–M9610), compute analytical Bragg peak depth-dose curves, and project to OpenSCAD/Modelica (.topas, .mac)",
      () => import("./commands/medical.js"),
      "TopasCommand",
      ["gate"],
    ),
  )
  .command(
    lazy(
      "three-mf <action> [files..]",
      "Inspect, verify 2-manifold topology, wall thickness & osteotomy guides (M9701–M9710), and project 3MF Medical surgical guides & implants (.3mf)",
      () => import("./commands/medical.js"),
      "ThreeMfCommand",
      ["3mf"],
    ),
  )
  .command(
    lazy(
      "igtl <action> [files..]",
      "Inspect, validate SE(3) transforms & surgical navigation chains (M9801–M9810), solve stylus pivot calibration & TRE, and project OpenIGTLink/PLUS configs (.igtl, .plus.xml)",
      () => import("./commands/medical.js"),
      "IgtlCommand",
      ["openigtlink"],
    ),
  )
  .command(
    lazy(
      "hec-ras <action> [files..]",
      "Inspect, lint, solve 1D backwater surface profiles, and lower USACE HEC-RAS river hydraulic geometry (.g01, .g02, .rasgeo)",
      () => import("./commands/hec-ras.js"),
      "HecRasCommand",
      ["ras"],
    ),
  )
  .command(
    lazy(
      "ocpp <action> [files..]",
      "Inspect, lint, solve priority smart charging schedules, and lower OCPP 2.0.1/1.6J EV charging networks (.ocpp)",
      () => import("./commands/ocpp.js"),
      "OcppCommand",
    ),
  )
  .command(
    lazy(
      "openadr <action> [files..]",
      "Inspect, lint, evaluate curtailment shed, and lower OpenADR 2.0b/3.0 demand response events (.oadr, .xml, .json)",
      () => import("./commands/openadr.js"),
      "OpenAdrCommand",
      ["oadr"],
    ),
  )
  .command(
    lazy(
      "tough <action> [files..]",
      "Inspect, lint, solve geothermal wellbore flashing thermodynamics, and lower LBNL TOUGH2/3 reservoir decks (.tgh, .dat, .tough)",
      () => import("./commands/tough.js"),
      "ToughCommand",
      ["tgh"],
    ),
  )
  .command(
    lazy(
      "modflow <action> [files..]",
      "Inspect, lint, solve 3D Darcy groundwater balances, and lower USGS MODFLOW 6 aquifer packages (.dis, .dis6, .npf, .wel, .riv)",
      () => import("./commands/modflow.js"),
      "ModflowCommand",
      ["mf6"],
    ),
  )
  .command(
    lazy(
      "landgem <action> [files..]",
      "Inspect, lint, solve first-order methane decay kinetics & ADM1 digestion, and lower LandGEM biogas models (.landgem, .lfg, .biogas)",
      () => import("./commands/landgem.js"),
      "LandgemCommand",
      ["biogas"],
    ),
  )
  .command(
    lazy(
      "gtfs <action> [files..]",
      "Inspect, lint, solve electric transit kinematic traction power, depot charging, and lower GTFS feeds (.gtfs, .zip)",
      () => import("./commands/gtfs.js"),
      "GtfsCommand",
    ),
  )
  .command(
    lazy(
      "sysml-run <file>",
      "Compile AssemblyScript/TypeScript kernels and verify SysML v2 definitions headlessly",
      () => import("./commands/sysml-run.js"),
      "SysmlRunCommand",
    ),
  )
  .command(
    lazy(
      "init-kernel <name>",
      "Scaffold a SysML v2 + AssemblyScript or TypeScript capability package",
      () => import("./commands/init-kernel.js"),
      "InitKernelCommand",
    ),
  )
  .command(
    lazy(
      "algo <task> [input]",
      "Run advanced algorithm kernels (spectral, vector-fit, mor, fault-tree, ctmc, gr1, cbf-qp, nash, rcpsp, stn, max-flow, partition, topopt, lvs, fba, gibbs, ray-optics, dose)",
      () => import("./commands/algo.js"),
      "AlgoCommand",
    ),
  )
  .command(
    lazy(
      "dataset <action> [paths..]",
      "Compile engineering corpora into m_init-bucketed 4-column Relational Zonotope shards or inspect shards",
      () => import("./commands/ml-training.js"),
      "DatasetCommand",
    ),
  )
  .command(
    lazy(
      "memory <action> [query]",
      "Query or inspect the federated/local DiskANN NVMe Vector Memory API",
      () => import("./commands/ml-training.js"),
      "MemoryCommand",
    ),
  )
  .command(
    lazy(
      "train-llm <action> [target]",
      "Run Dynamic-m LoRA smoke training, Formal Eval CI promotion gate, or export PyTorch/Slurm HPC bundles",
      () => import("./commands/ml-training.js"),
      "TrainLlmCommand",
    ),
  )
  .command(
    lazy(
      "model <action> [target]",
      "List, inspect, or formally promote models in the ModelScript Model Registry",
      () => import("./commands/ml-training.js"),
      "ModelCommand",
    ),
  )
  .command(
    lazy(
      "runs <action> [runUid]",
      "List or inspect live Dynamic-m training runs and telemetry time-series",
      () => import("./commands/ml-training.js"),
      "RunsCommand",
    ),
  )
  .command(
    lazy(
      "btx <action> [target]",
      "Inspect hierarchical multi-quant BTX dependency graphs, lazy derivations, or check runnability",
      () => import("./commands/btx.js"),
      "BtxCommand",
    ),
  )
  .command(
    lazy(
      "rlvr <action> [envDir]",
      "Headless RLVR verification daemon, 4-gate Modelica controller verifier, and anti-hack CI gate",
      () => import("./commands/rlvr.js"),
      "RlvrCommand",
    ),
  )
  .command(
    lazy(
      "rlvr-serve",
      "Start headless HTTP RLVR evaluation daemon for Python Gymnasium/GRPO/veRL/TRL SDKs",
      () => import("./commands/rlvr-serve.js"),
      "RlvrServeCommand",
    ),
  )
  .command(
    lazy(
      "org <action> [target]",
      "Manage organizations and organization memberships (list, create, show, members, add-member)",
      () => import("./commands/org.js"),
      "OrgCommand",
    ),
  )
  .command(
    lazy(
      "space <action> [target]",
      "Manage engineering spaces, issues, and ECOs (list, my, create, show, issues, ecos)",
      () => import("./commands/space.js"),
      "SpaceCommand",
    ),
  )
  .command(
    lazy(
      "billing <action>",
      "Inspect compute credit wallet, usage, transactions, and billing summary",
      () => import("./commands/billing.js"),
      "BillingCommand",
    ),
  )
  .command(
    lazy(
      "rlvr-hub <action> [env]",
      "Browse ModelScript RLVR Hub environments and certified leaderboards",
      () => import("./commands/rlvr-hub.js"),
      "RlvrHubCommand",
    ),
  )
  .command(
    lazy(
      "repo <action> [target] [subtarget]",
      "Manage linked Git repositories and CI/CD webhooks (popular, list, link, unlink, webhooks, add-webhook, rm-webhook)",
      () => import("./commands/repo.js"),
      "RepoCommand",
    ),
  )
  .command(
    lazy(
      "twin <action> [target] [subtarget]",
      "Manage operational digital twins and Physics PR proposals (list, create, show, proposals, approve, reject)",
      () => import("./commands/twin.js"),
      "TwinCommand",
    ),
  )
  .command(
    lazy(
      "ssh-key <action> [target]",
      "Manage SSH/PEM public keys for account authentication (list, add, delete)",
      () => import("./commands/ssh-key.js"),
      "SshKeyCommand",
    ),
  )
  .command(
    lazy(
      "pkg-admin <action> [target] [subtarget]",
      "Manage package collaborators and ownership transfers (collaborators, add-collaborator, rm-collaborator, transfer, transfers, accept-transfer, cancel-transfer)",
      () => import("./commands/pkg-admin.js"),
      "PkgAdminCommand",
    ),
  )
  .command(
    lazy(
      "ref <action> [target]",
      "Search scholarly references, resolve citation URNs, and inspect reference libraries (search, facets, resolve, library, collections)",
      () => import("./commands/ref.js"),
      "RefCommand",
    ),
  )
  .command(
    lazy(
      "rlhf <action> [target]",
      "Inspect RLHF arena challenges, annotation queue, campaigns, leaderboard, and reputation (challenges, queue, campaigns, leaderboard, reputation)",
      () => import("./commands/rlhf.js"),
      "RlhfCommand",
    ),
  )
  .command(
    lazy(
      "social <action> [target]",
      "Browse social timelines, trending topics, notifications, bookmarks, and publish posts (explore, timeline, trending, post, notifications, bookmarks)",
      () => import("./commands/social.js"),
      "SocialCommand",
    ),
  )
  .command(
    lazy(
      "cae <action> [target]",
      "Inspect CAE compute profiles, cluster status, HPC jobs, and parametric sweeps (profiles, status, jobs, job, sweeps, cancel)",
      () => import("./commands/cae.js"),
      "CaeCommand",
    ),
  )
  .command(
    lazy(
      "ci <action> [paths..]",
      "Run headless polyglot CI/CD verification gates, SARIF/JUnit/dossier reports, and air-gap bundles (gate, airgap-bundle)",
      () => import("./commands/ci.js"),
      "Ci",
    ),
  )
  .command(
    lazy(
      "sweep <action> [paths..]",
      "Plan, shard, and dispatch headless polyglot parameter sweeps locally or to ModelScript HPC (templates, run)",
      () => import("./commands/sweep.js"),
      "Sweep",
    ),
  )
  .command(
    lazy(
      "mfg <action> [target]",
      "Validate, simulate, optimize, distill, verify, and export Unit Manufacturing Process plans",
      () => import("./commands/mfg.js"),
      "Mfg",
    ),
  )
  .command(
    lazy(
      "factory <action> [target]",
      "Synthesize, lay out, simulate, optimize, animate, and virtually commission complete factories",
      () => import("./commands/factory.js"),
      "Factory",
    ),
  )
  .command(
    lazy(
      "biochem <action> [target]",
      "Run biochemical & chemical engineering balances, PT flash, Joback properties, dFBA, and OMEX/PEtab/DEXPI/BatchML validation",
      () => import("./commands/biochem.js"),
      "BiochemCommand",
    ),
  )
  .command(
    lazy(
      "humanities <action> [target]",
      "Verify historical chronologies, Harris matrices, stemmata, standoff spans, and quantitative humanities DAE models",
      () => import("./commands/humanities.js"),
      "HumanitiesCommand",
    ),
  )
  .command(
    lazy(
      "exchange <action> [target]",
      "Detect, validate, solve, convert, or render engineering exchange files (OpenSees, LandXML, DWSIM, Gmsh, SDF/MJCF, SV/UPF, OPC UA)",
      () => import("./commands/eng-exchange.js"),
      "EngExchangeCommand",
    ),
  )
  .strictCommands()
  .demandCommand()
  .help()
  .version(pkgVersion)
  .epilogue(
    "Notice: ModelScript (msx) is an independent engineering platform. Third-party software titles, formats, and registered trademarks are the property of their respective owners and are referenced solely for file format identification, parsing, and interoperability under nominative fair use.",
  )
  .parse();
