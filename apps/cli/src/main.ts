#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import yargs, { type ArgumentsCamelCase, type Argv, type CommandBuilder, type CommandModule } from "yargs";
import { CliError, isCliError } from "./util/cli-error.js";
import { enforceEnterpriseCliEntitlement } from "./util/entitlement.js";
import { getGlobalOutputOptions, setGlobalOutputOptions, writeError } from "./util/output.js";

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
  describe: string | false,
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
const buildSha = (process.env["MSX_BUILD_SHA"] || process.env["IMAGE_TAG"] || "").trim();
if (buildSha && buildSha !== "latest") {
  const shaMatch = buildSha.match(/^(?:sha-|git-sha-)([0-9a-f]{7})[0-9a-f]*$/i);
  if (shaMatch) {
    pkgVersion = `sha-${shaMatch[1]}`;
  }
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

try {
  await yargs(rawArgs)
    .scriptName(scriptName)
    .usage(
      `ModelScript (msx ${pkgVersion}) — Web-native neuro-symbolic engineering intelligence\n\nCore workflows: compile · lint · verify · simulate · ingest · thread · align · render · fmu · dataset · rlvr-serve\nRun '${scriptName} <command> --help' for options.`,
    )
    .option("daemon", {
      description: "Execute command using background compiler daemon for instant speed",
      type: "boolean",
    })
    .option("json", {
      description: "Emit output as machine-readable JSON",
      type: "boolean",
      default: false,
      global: true,
    })
    .option("quiet", {
      alias: "q",
      description: "Suppress non-error output",
      type: "boolean",
      default: false,
      global: true,
    })
    .option("verbose", {
      description: "Enable verbose diagnostic logging to stderr",
      type: "boolean",
      default: false,
      global: true,
    })
    .option("no-color", {
      description: "Disable ANSI color output",
      type: "boolean",
      default: false,
      global: true,
    })
    .option("color", {
      hidden: true,
      type: "boolean",
      global: true,
    })
    .middleware((argv) => {
      setGlobalOutputOptions({
        json: Boolean(argv["json"]),
        quiet: Boolean(argv["quiet"]),
        verbose: Boolean(argv["verbose"]),
        noColor: Boolean(argv["noColor"]) || argv["color"] === false,
      });
    }, true)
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
        ["inspect <files..>", "summary <files..>"],
        "Inspect and summarize engineering models across any supported ModelScript language",
        () => import("./commands/inspect.js"),
        "Inspect",
        ["summary"],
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
    .command(
      lazy(
        "cad <action> <file>",
        "Evaluate, mesh, compile WGSL, export STEP/STL, or 3D-drag parametric CAD scripts",
        () => import("./commands/cad.js"),
        "CadKernelCommand",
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
        "ingest <source> [targets..]",
        "Extract BFO/IOF claim triples from unstructured specs and verify against formal models",
        () => import("./commands/ingest.js"),
        "Ingest",
      ),
    )
    .command(
      lazy(
        "thread",
        "Audit the local BFO/IOF digital thread (.modelscript/claims.jsonld) for conflicts and stale sources",
        () => import("./commands/thread.js"),
        "Thread",
      ),
    )
    .command(
      lazy(
        "vendor-job <spec>",
        "Execute an external vendor-tool job and ingest output metrics into the BFO/IOF claim store",
        () => import("./commands/vendor-job.js"),
        "VendorJob",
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
    .command(lazy("reqif <action>", false, () => import("./commands/reqif.js"), "ReqIf"))
    .command(lazy("magicdraw <action> <file>", false, () => import("./commands/magicdraw.js"), "MagicDraw"))
    .command(lazy("spice <action>", false, () => import("./commands/spice.js"), "Spice"))
    .command(lazy("kicad <action>", false, () => import("./commands/kicad.js"), "KiCad"))
    .command(lazy("atopile <action>", false, () => import("./commands/atopile.js"), "Atopile"))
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
    .command(lazy("ampl <action> [files..]", false, () => import("./commands/ampl.js"), "AmplCommand"))
    .command(lazy("aspen <action> [files..]", false, () => import("./commands/aspen.js"), "AspenCommand"))
    .command(lazy("swmm <action> [files..]", false, () => import("./commands/swmm.js"), "SwmmCommand"))
    .command(
      lazy("touchstone <action> [files..]", false, () => import("./commands/touchstone.js"), "TouchstoneCommand"),
    )
    .command(lazy("ibis <action> [files..]", false, () => import("./commands/ibis.js"), "IbisCommand"))
    .command(lazy("opendss <action> [files..]", false, () => import("./commands/opendss.js"), "OpenDssCommand"))
    .command(lazy("c <action> [files..]", false, () => import("./commands/c.js"), "CCommand"))
    .command(
      lazy("openscenario <action> [files..]", false, () => import("./commands/openscenario.js"), "OpenScenarioCommand"),
    )
    .command(lazy("pscad <action> [files..]", false, () => import("./commands/pscad.js"), "PscadCommand"))
    .command(lazy("psse <action> [files..]", false, () => import("./commands/psse.js"), "PsseCommand"))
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
    .command(lazy("matpower <action> [files..]", false, () => import("./commands/matpower.js"), "MatpowerCommand"))
    .command(lazy("comtrade <action> [files..]", false, () => import("./commands/comtrade.js"), "ComtradeCommand"))
    .command(lazy("dbc <action> [files..]", false, () => import("./commands/dbc.js"), "DbcCommand"))
    .command(lazy("mdf4 <action> [files..]", false, () => import("./commands/mdf4.js"), "Mdf4Command"))
    .command(lazy("mcap <action> [files..]", false, () => import("./commands/mcap.js"), "McapCommand"))
    .command(lazy("osi <action> [files..]", false, () => import("./commands/osi.js"), "OsiCommand"))
    .command(
      lazy(
        "qualify <action>",
        "Classify ISO 26262 TCL (TI/TD) and generate ASIL-D / SOTIF tool qualification dossiers",
        () => import("./commands/qualify.js"),
        "QualifyCommand",
      ),
    )
    .command(lazy("scl <action> [files..]", false, () => import("./commands/scl.js"), "SclCommand"))
    .command(lazy("waterml <action> [files..]", false, () => import("./commands/waterml.js"), "WatermlCommand"))
    .command(lazy("atp <action> [files..]", false, () => import("./commands/atp.js"), "AtpCommand"))
    .command(lazy("dnp3 <action> [files..]", false, () => import("./commands/dnp3.js"), "Dnp3Command"))
    .command(
      lazy(
        "scada <action> [files..]",
        "Compile Electric SCADA workspaces, verify supervisory commands, and run what-if surrogates",
        () => import("./commands/scada.js"),
        "ScadaCommand",
      ),
    )
    .command(lazy("oneliner <action> [files..]", false, () => import("./commands/oneliner.js"), "OnelinerCommand"))
    .command(lazy("sel <action> [files..]", false, () => import("./commands/sel.js"), "SelCommand"))
    .command(lazy("hec-hms <action> [files..]", false, () => import("./commands/hec-hms.js"), "HecHmsCommand"))
    .command(lazy("asm <action> [files..]", false, () => import("./commands/asm.js"), "AsmCommand"))
    .command(lazy("pslf <action> [files..]", false, () => import("./commands/pslf.js"), "PslfCommand"))
    .command(lazy("cgmes <action> [files..]", false, () => import("./commands/cgmes.js"), "CgmesCommand"))
    .command(
      lazy(
        "powerfactory <action> [files..]",
        false,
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
    .command(lazy("optical <action> [files..]", false, () => import("./commands/optical.js"), "OpticalCommand"))
    .command(lazy("ran <action> [files..]", false, () => import("./commands/ran.js"), "RanCommand"))
    .command(lazy("fiber <action> [files..]", false, () => import("./commands/fiber.js"), "FiberCommand"))
    .command(lazy("relap5 <action> [files..]", false, () => import("./commands/relap5.js"), "Relap5Command"))
    .command(lazy("eclipse <action> [files..]", false, () => import("./commands/eclipse.js"), "EclipseCommand"))
    .command(lazy("intersect <action> [files..]", false, () => import("./commands/intersect.js"), "IntersectCommand"))
    .command(
      lazy("tnavigator <action> [files..]", false, () => import("./commands/tnavigator.js"), "TNavigatorCommand"),
    )
    .command(lazy("cmg <action> [files..]", false, () => import("./commands/cmg.js"), "CmgCommand"))
    .command(lazy("nexus <action> [files..]", false, () => import("./commands/nexus.js"), "NexusCommand"))
    .command(
      lazy(
        "reservoir <action> [file]",
        "Run reservoir workflows (upscale, hm, uq, surveil, workover, eor, infill, lift, bottleneck, forecast, reserves, fdp, rmp)",
        () => import("./commands/reservoir.js"),
        "ReservoirCommand",
      ),
    )
    .command(lazy("sbml <action> [files..]", false, () => import("./commands/sbml.js"), "SbmlCommand"))
    .command(lazy("jsbsim <action> [files..]", false, () => import("./commands/jsbsim.js"), "JsbsimCommand"))
    .command(lazy("olga <action> [files..]", false, () => import("./commands/olga.js"), "OlgaCommand"))
    .command(lazy("frac <action> [files..]", false, () => import("./commands/frac.js"), "FracCommand"))
    .command(lazy("easy5 <action> [files..]", false, () => import("./commands/easy5.js"), "Easy5Command"))
    .command(lazy("rocets <action> [files..]", false, () => import("./commands/rocets.js"), "RocetsCommand"))
    .command(lazy("gensys <action> [files..]", false, () => import("./commands/gensys.js"), "GensysCommand"))
    .command(lazy("adams <action> [files..]", false, () => import("./commands/adams.js"), "AdamsCommand"))
    .command(lazy("simpack <action> [files..]", false, () => import("./commands/simpack.js"), "SimpackCommand"))
    .command(lazy("urdf <action> [files..]", false, () => import("./commands/urdf.js"), "UrdfCommand"))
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
    .command(lazy("verilog-a <action> [files..]", false, () => import("./commands/verilog-a.js"), "VerilogACommand"))
    .command(lazy("plcopen <action> [files..]", false, () => import("./commands/plcopen.js"), "PlcopenCommand"))
    .command(lazy("opendrive <action> [files..]", false, () => import("./commands/opendrive.js"), "OpenDriveCommand"))
    .command(
      lazy("energyplus <action> [files..]", false, () => import("./commands/energyplus.js"), "EnergyPlusCommand"),
    )
    .command(lazy("epanet <action> [files..]", false, () => import("./commands/epanet.js"), "EpanetCommand"))
    .command(lazy("ccsds <action> [files..]", false, () => import("./commands/ccsds.js"), "CcsdsCommand"))
    .command(lazy("simulink <action> [files..]", false, () => import("./commands/simulink.js"), "SimulinkCommand"))
    .command(lazy("twentysim <action> [files..]", false, () => import("./commands/twentysim.js"), "TwentySimCommand"))
    .command(lazy("autosar <action> [files..]", false, () => import("./commands/autosar.js"), "AutosarCommand"))
    .command(lazy("lps <action> [files..]", false, () => import("./commands/lps.js"), "LpsCommand"))
    .command(lazy("sima <action> [files..]", false, () => import("./commands/sima.js"), "SimaCommand"))
    .command(lazy("gtsuite <action> [files..]", false, () => import("./commands/gtsuite.js"), "GtSuiteCommand"))
    .command(lazy("cfd <action> [files..]", false, () => import("./commands/cfd.js"), "CfdCommand"))
    .command(lazy("fea <action> [files..]", false, () => import("./commands/fea.js"), "FeaCommand"))
    .command(lazy("qif <action> [files..]", false, () => import("./commands/qif.js"), "QifCommand"))
    .command(lazy("ifc <action> [file]", false, () => import("./commands/ifc.js"), "IfcCommand"))
    .command(lazy("oscal <action> [files..]", false, () => import("./commands/oscal.js"), "OscalCommand"))
    .command(
      lazy("aml <action> [files..]", false, () => import("./commands/automationml.js"), "AutomationMLCommand", [
        "automationml",
        "caex",
      ]),
    )
    .command(lazy("opensim <action> [files..]", false, () => import("./commands/medical.js"), "OpenSimCommand"))
    .command(lazy("dicom-rt <action> [files..]", false, () => import("./commands/medical.js"), "DicomRtCommand"))
    .command(lazy("cellml <action> [files..]", false, () => import("./commands/medical.js"), "CellmlCommand"))
    .command(lazy("febio <action> [files..]", false, () => import("./commands/medical.js"), "FebioCommand", ["sofa"]))
    .command(lazy("nifti <action> [files..]", false, () => import("./commands/medical.js"), "NiftiCommand", ["nrrd"]))
    .command(lazy("topas <action> [files..]", false, () => import("./commands/medical.js"), "TopasCommand", ["gate"]))
    .command(
      lazy("three-mf <action> [files..]", false, () => import("./commands/medical.js"), "ThreeMfCommand", ["3mf"]),
    )
    .command(
      lazy("igtl <action> [files..]", false, () => import("./commands/medical.js"), "IgtlCommand", ["openigtlink"]),
    )
    .command(lazy("hec-ras <action> [files..]", false, () => import("./commands/hec-ras.js"), "HecRasCommand", ["ras"]))
    .command(lazy("ocpp <action> [files..]", false, () => import("./commands/ocpp.js"), "OcppCommand"))
    .command(
      lazy("openadr <action> [files..]", false, () => import("./commands/openadr.js"), "OpenAdrCommand", ["oadr"]),
    )
    .command(lazy("tough <action> [files..]", false, () => import("./commands/tough.js"), "ToughCommand", ["tgh"]))
    .command(
      lazy("modflow <action> [files..]", false, () => import("./commands/modflow.js"), "ModflowCommand", ["mf6"]),
    )
    .command(
      lazy("landgem <action> [files..]", false, () => import("./commands/landgem.js"), "LandgemCommand", ["biogas"]),
    )
    .command(lazy("gtfs <action> [files..]", false, () => import("./commands/gtfs.js"), "GtfsCommand"))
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
        "ml-dataset <action> [paths..]",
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
        "dataset <action> [target]",
        "List, preview, and pull verified ModelScript corpus releases (list, preview, pull)",
        () => import("./commands/dataset.js"),
        "DatasetCommand",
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
    .strict()
    .strictCommands()
    .demandCommand()
    .help()
    .version(pkgVersion)
    .epilogue(
      "Notice: ModelScript (msx) is an independent engineering platform. Third-party software titles, formats, and registered trademarks are the property of their respective owners and are referenced solely for file format identification, parsing, and interoperability under nominative fair use.",
    )
    .fail((msg, err, yargsInstance) => {
      if (rawArgs.includes("--json") && !getGlobalOutputOptions().json) {
        setGlobalOutputOptions({ json: true });
      }
      if (rawArgs.includes("--no-color") && !getGlobalOutputOptions().noColor) {
        setGlobalOutputOptions({ noColor: true });
      }
      if ((rawArgs.includes("--quiet") || rawArgs.includes("-q")) && !getGlobalOutputOptions().quiet) {
        setGlobalOutputOptions({ quiet: true });
      }
      if (rawArgs.includes("--verbose") && !getGlobalOutputOptions().verbose) {
        setGlobalOutputOptions({ verbose: true });
      }

      const exitCode = isCliError(err) ? err.exitCode : 1;
      process.exitCode = exitCode;

      if (err) {
        writeError(err);
      } else if (msg) {
        if (!getGlobalOutputOptions().json) {
          yargsInstance.showHelp("error");
          console.error();
        }
        writeError(new CliError(msg, { exitCode, code: "CLI_VALIDATION_ERROR" }));
      }

      process.exit(exitCode);
    })
    .parse();
} catch (err) {
  if (rawArgs.includes("--json") && !getGlobalOutputOptions().json) {
    setGlobalOutputOptions({ json: true });
  }
  const exitCode = isCliError(err) ? err.exitCode : 1;
  process.exitCode = exitCode;
  writeError(err);
}
