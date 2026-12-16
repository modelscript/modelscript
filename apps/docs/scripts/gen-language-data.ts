// SPDX-License-Identifier: AGPL-3.0-or-later
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");
const languagesDir = path.resolve(repoRoot, "languages");

const cliDataPath = path.resolve(__dirname, "../docs/.vitepress/theme/data/cli.generated.json");
const cliList = JSON.parse(fs.readFileSync(cliDataPath, "utf8"));
const cliByCmd: Record<string, any> = {};
for (const cmd of cliList) {
  cliByCmd[cmd.name] = cmd;
}

const lintRulesPath = path.resolve(__dirname, "../docs/.vitepress/theme/data/lint-rules.generated.json");
const lintRulesData: { slug: string; rules: any[] }[] = JSON.parse(fs.readFileSync(lintRulesPath, "utf8"));
const rulesBySlug: Record<string, number> = {};
for (const entry of lintRulesData) {
  rulesBySlug[entry.slug] = entry.rules.length;
}

import { EDITOR_LANGUAGE_MAP, getDefaultLanguageView } from "@modelscript/editor/workbench/constants";
import { LANGUAGES } from "../docs/.vitepress/theme/data/languages.js";

const declaredLanguages = LANGUAGES;

export interface GeneratedLanguageData {
  slug: string;
  name: string;
  sidebar: string;
  ext: string;
  role: string;
  group: string;
  pkgName: string;
  version: string;
  tier: "beta" | "alpha" | "pre-alpha";
  cliCommand: string | null;
  actions: string[];
  capabilities: {
    parse: boolean;
    lint: boolean;
    dae: boolean;
    simulate: boolean;
    projections: string[];
  };
  workbenchViews: {
    diagram: boolean;
    simulation: boolean;
    threeD: boolean;
    inspector: boolean;
    defaultView: "diagram" | "code" | "simulation" | "3d" | "inspector";
  };
  ruleCount: number;
}

const PURE_INSPECTION_FORMATS = new Set([
  "arinc429",
  "asn1",
  "bufr",
  "endf6",
  "fiber",
  "fits",
  "grib",
  "hdf4",
  "ihex",
  "irig106",
  "iucr-cif",
  "jcamp-dx",
  "jedec",
  "las",
  "nasa-cdf",
  "netcdf",
  "nmea0183",
  "obj",
  "plot3d",
  "ran",
  "segy",
  "srec",
  "stl",
  "usgs-dem",
]);

export function generateLanguagesManifest(): GeneratedLanguageData[] {
  return declaredLanguages.map((lang) => {
    const dir = path.join(languagesDir, lang.slug);
    const pkgJsonPath = path.join(dir, "package.json");
    const pkg = fs.existsSync(pkgJsonPath) ? JSON.parse(fs.readFileSync(pkgJsonPath, "utf8")) : null;

    const pkgName = pkg?.name || `@modelscript/${lang.slug}`;
    const version = pkg?.version || "0.0.0";
    const tier: "beta" | "alpha" | "pre-alpha" = pkg?.modelscript?.tier || "pre-alpha";
    const allDeps = { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) };

    // Determine primary CLI command
    let cliCmd = lang.slug;
    if (!cliByCmd[cliCmd]) {
      if (lang.slug === "sysml2") cliCmd = "sysml";
      else if (lang.slug === "scad") cliCmd = "csg";
      else if (lang.slug === "modelica") cliCmd = "simulate";
      else if (lang.slug === "modelscript") cliCmd = "compile";
      else if (lang.slug === "step") cliCmd = "csg";
      else if (lang.slug === "ssp") cliCmd = "fmu";
      else if (lang.slug === "automationml") cliCmd = "aml";
      else if (
        [
          "gproms",
          "cantera",
          "phreeqc",
          "smiles",
          "antimony",
          "bngl",
          "genbank",
          "nmtran",
          "mlxtran",
          "nmodl",
          "pdb",
          "sbol",
          "sedml",
          "dexpi",
          "batchml",
          "pharmml",
          "lammps",
          "dwsim",
          "thermoml",
          "gromacs",
          "mmcif",
          "inchi",
          "cobra",
          "kappa",
          "autoprotocol",
          "allotrope",
          "physicell",
        ].includes(lang.slug)
      )
        cliCmd = "lint";
      else cliCmd = "";
    }

    const cmdData = cliCmd ? cliByCmd[cliCmd] : null;
    const actionChoices: string[] = cmdData?.positionals?.find((p: any) => p.name === "action")?.choices || [];
    const subChoices: string[] = (cmdData?.subcommands || []).map((s: any) => s.name);
    const actions: string[] = Array.from(new Set([...actionChoices, ...subChoices]));

    // Capabilities
    const hasDaeDir = fs.existsSync(path.join(dir, "src/dae"));
    const hasSolverDir = fs.existsSync(path.join(dir, "src/solver")) || fs.existsSync(path.join(dir, "src/solvers"));
    const hasDaeLowering =
      hasDaeDir ||
      actions.some((a) => a.includes("dae") || a === "compile") ||
      [
        "modelica",
        "modelscript",
        "ampl",
        "powerfactory",
        "pslf",
        "ocpp",
        "openadr",
        "hec-ras",
        "tough",
        "modflow",
        "landgem",
        "gtfs",
        "c",
        "simpack",
        "gensys",
        "adams",
        "urdf",
        "spice",
        "gproms",
        "cantera",
        "antimony",
        "bngl",
        "nmtran",
        "mlxtran",
        "nmodl",
        "opensim",
        "cellml",
      ].includes(lang.slug);

    const hasSimulate =
      !PURE_INSPECTION_FORMATS.has(lang.slug) &&
      (hasSolverDir ||
        actions.some((a) =>
          [
            "simulate",
            "solve",
            "sim",
            "powerflow",
            "run-scan",
            "simulate-rte",
            "propagate",
            "kinetics",
            "solve-flash",
            "route-flow",
            "inverse-dynamics",
            "dosimetry",
            "bragg-peak",
            "osnr",
            "link-budget",
            "coverage",
            "loss-budget",
          ].includes(a),
        ) ||
        [
          "modelica",
          "ampl",
          "powerfactory",
          "pslf",
          "ocpp",
          "openadr",
          "optical",
          "hec-ras",
          "tough",
          "modflow",
          "landgem",
          "gtfs",
          "spice",
          "jsbsim",
          "relap5",
          "eclipse",
          "intersect",
          "tnavigator",
          "cmg",
          "nexus",
          "swmm",
          "epanet",
          "opendss",
          "pscad",
          "psse",
          "cgmes",
          "olga",
          "lps",
          "sbml",
          "gensys",
          "simpack",
          "adams",
          "gproms",
          "cantera",
          "phreeqc",
          "antimony",
          "bngl",
          "nmtran",
          "mlxtran",
          "nmodl",
          "sedml",
          "opensim",
          "dicom-rt",
          "cellml",
          "febio",
          "topas",
          "fortran",
          "edif",
          "genbank",
          "molfile",
          "pdb",
          "sbol",
          "smiles",
        ].includes(lang.slug) ||
        "@modelscript/simulate" in allDeps);

    // Projections
    const projections: string[] = [];
    for (const a of actions) {
      if (a.startsWith("to-") || a.startsWith("export-")) {
        const target = a.replace(/^(to-|export-)/, "");
        if (target === "modelica") projections.push("Modelica");
        else if (target === "psse") projections.push("PSS/E");
        else if (target === "sysml" || target === "sysml2") projections.push("SysML v2");
        else if (target === "simpack") projections.push("SIMPACK");
        else if (target === "adams") projections.push("MSC Adams");
        else if (target === "gensys") projections.push("GENSYS");
        else if (target === "ssp") projections.push("SSP");
        else if (target === "fmu") projections.push("FMU");
        else if (target === "spice") projections.push("SPICE");
        else if (target === "ecad") projections.push("ECAD");
      }
    }
    if (lang.slug === "modelica") projections.push("DAE", "C", "FMU");
    if (lang.slug === "ampl") projections.push("DAE", "Modelica", "ASL .nl");
    if (lang.slug === "powerfactory") projections.push("Modelica", "PSS/E", "DAE");
    if (lang.slug === "pslf") projections.push("PSS/E", "Modelica", "DAE");
    if (["ocpp", "openadr", "gtfs"].includes(lang.slug)) projections.push("Modelica", "DAE");
    if (["hec-ras", "tough", "modflow", "landgem"].includes(lang.slug)) projections.push("Modelica", "DAE");
    if (["optical", "ran", "fiber"].includes(lang.slug)) projections.push("SysML v2", "OWL2");
    if (lang.slug === "usd") projections.push("STEP", "URDF", "Modelica");
    if (lang.slug === "sysml2") projections.push("Modelica", "ReqIF");
    if (lang.slug === "step") projections.push("Modelica", "CSG");
    if (lang.slug === "scad") projections.push("CSG", "STEP");
    if (lang.slug === "ssp") projections.push("FMU", "Modelica");
    if (lang.slug === "owl2") projections.push("SPARQL", "SysML v2");
    if (lang.slug === "csv") projections.push("Modelica", "DAE");
    if (lang.slug === "simulink") projections.push("Modelica", "DAE");
    if (lang.slug === "oscal") projections.push("SysML v2", "ReqIF");
    if (lang.slug === "qif") projections.push("STEP", "SysML v2");
    if (lang.slug === "automationml") projections.push("URDF", "Modelica", "SysML v2");
    if (["gproms", "cantera", "phreeqc", "cellml", "opensim", "nmtran", "mlxtran", "nmodl"].includes(lang.slug)) {
      projections.push("Modelica", "DAE");
    }
    if (["antimony", "bngl", "sedml"].includes(lang.slug)) {
      projections.push("SBML", "Modelica");
    }
    if (["genbank", "sbol", "smiles", "pdb"].includes(lang.slug)) {
      projections.push("SBML", "OWL2");
    }
    if (["dicom-rt", "nifti", "topas"].includes(lang.slug)) {
      projections.push("NIfTI", "DICOM-RT");
    }
    if (["febio", "three-mf"].includes(lang.slug)) {
      projections.push("STEP", "OpenSCAD");
    }
    if (lang.slug === "igtl") {
      projections.push("URDF", "DICOM-RT");
    }

    const ruleCount = rulesBySlug[lang.slug] || 0;
    const hasLint =
      ruleCount > 0 ||
      actions.includes("lint") ||
      actions.includes("check") ||
      ["csv", "ccsds", "simulink"].includes(lang.slug);

    const editorInfo = EDITOR_LANGUAGE_MAP.get(lang.slug);
    const supportsDiagram = editorInfo ? Boolean(editorInfo.supportsDiagram) : false;
    const supportsSimulation = editorInfo ? Boolean(editorInfo.supportsSimulation) : false;
    const supports3d = editorInfo ? Boolean(editorInfo.supports3d) : false;
    const uiDir = path.join(dir, "src/ui");
    const supportsInspector =
      (fs.existsSync(uiDir) && fs.readdirSync(uiDir).some((f) => /Panel\.tsx$/i.test(f))) ||
      [
        "verilog",
        "vhdl",
        "kicad",
        "atopile",
        "gerber",
        "csv",
        "gtfs",
        "ocpp",
        "jsbsim",
        "opendrive",
        "openscenario",
        "cgmes",
        "reqif",
        "pdb",
        "las",
        "hec-ras",
        "openadr",
        "plcopen",
        "automationml",
      ].includes(lang.slug);
    const rawDefault = editorInfo ? getDefaultLanguageView(editorInfo).view : "code";
    const defaultView: "diagram" | "code" | "simulation" | "3d" | "inspector" =
      rawDefault === "diagram" && supportsDiagram
        ? "diagram"
        : rawDefault === "3d" && supports3d
          ? "3d"
          : rawDefault === "simulation" && supportsSimulation
            ? "simulation"
            : rawDefault === "inspector" && supportsInspector
              ? "inspector"
              : "code";

    return {
      slug: lang.slug,
      name: lang.name,
      sidebar: lang.sidebar,
      ext: lang.ext,
      role: lang.role,
      group: lang.group,
      pkgName,
      version,
      tier,
      cliCommand: cliCmd ? `msx ${cliCmd}` : null,
      actions,
      capabilities: {
        parse: true,
        lint: hasLint,
        dae: hasDaeLowering,
        simulate: hasSimulate,
        projections: Array.from(new Set(projections)),
      },
      workbenchViews: {
        diagram: supportsDiagram,
        simulation: supportsSimulation,
        threeD: supports3d,
        inspector: supportsInspector,
        defaultView,
      },
      ruleCount,
    };
  });
}

const HUMANITIES_ORACLE_FILES = new Set([
  "chronology_oracle.ts",
  "music_theory_oracle.ts",
  "stratigraphy_oracle.ts",
  "textual_criticism_oracle.ts",
]);

export interface GeneratedPlatformMetrics {
  cleanroomStdlibs: number;
  cleanroomStdlibSlugs: string[];
  theoryOracles: number;
  engineeringTheoryOracles: number;
  psseModels: number;
  simulinkBlocks: number;
  aspenUnitOps: number;
}

function countCatalogKind(relPath: string, kind: string): number {
  const fullPath = path.resolve(repoRoot, relPath);
  if (!fs.existsSync(fullPath)) return 0;
  const entries = JSON.parse(fs.readFileSync(fullPath, "utf8")) as Array<{ kind?: string }>;
  return entries.filter((entry) => entry.kind === kind).length;
}

export function generatePlatformMetrics(): GeneratedPlatformMetrics {
  const stdlibSlugs: string[] = [];
  if (fs.existsSync(languagesDir)) {
    for (const entry of fs.readdirSync(languagesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const srcDir = path.join(languagesDir, entry.name, "src");
      if (!fs.existsSync(srcDir)) continue;
      const hasStdlibBundle = ["catalog", "stdlib"].some((sub) => {
        const subDir = path.join(srcDir, sub);
        if (!fs.existsSync(subDir)) return false;
        return fs.readdirSync(subDir).some((f) => /-(?:std|master)-lib-data\.ts$/.test(f));
      });
      if (hasStdlibBundle) stdlibSlugs.push(entry.name);
    }
  }
  stdlibSlugs.sort();

  const oraclesDir = path.resolve(repoRoot, "packages/runtime/src/formal/oracles");
  let theoryOracles = 0;
  let engineeringTheoryOracles = 0;
  if (fs.existsSync(oraclesDir)) {
    for (const file of fs.readdirSync(oraclesDir)) {
      if (!file.endsWith("_oracle.ts")) continue;
      const content = fs.readFileSync(path.join(oraclesDir, file), "utf8");
      const matches = content.match(/export\s+class\s+\w+Oracle\s+implements\s+TheoryOracle\b/g);
      const count = matches ? matches.length : 0;
      theoryOracles += count;
      if (!HUMANITIES_ORACLE_FILES.has(file)) {
        engineeringTheoryOracles += count;
      }
    }
  }

  const psseModels = countCatalogKind("languages/psse/src/catalog/psse-std-lib-symbols.json", "psse_dyr_model");
  const simulinkBlocks = countCatalogKind(
    "languages/simulink/src/catalog/simulink-std-lib-symbols.json",
    "simulink_block",
  );
  const aspenUnitOps = countCatalogKind(
    "languages/aspen/src/catalog/aspen-std-lib-symbols.json",
    "aspen_unit_operation",
  );

  return {
    cleanroomStdlibs: stdlibSlugs.length,
    cleanroomStdlibSlugs: stdlibSlugs,
    theoryOracles,
    engineeringTheoryOracles,
    psseModels,
    simulinkBlocks,
    aspenUnitOps,
  };
}

const outputPath = path.resolve(__dirname, "../docs/.vitepress/theme/data/languages.generated.json");
const platformMetricsPath = path.resolve(__dirname, "../docs/.vitepress/theme/data/platform-metrics.generated.json");

if (process.argv.includes("--check")) {
  const current = fs.existsSync(outputPath) ? fs.readFileSync(outputPath, "utf8") : "";
  const next = JSON.stringify(generateLanguagesManifest(), null, 2) + "\n";
  if (current !== next) {
    console.error("languages.generated.json is out of date. Run `npm run gen:lang` to update.");
    process.exit(1);
  }
  const currentMetrics = fs.existsSync(platformMetricsPath) ? fs.readFileSync(platformMetricsPath, "utf8") : "";
  const nextMetrics = JSON.stringify(generatePlatformMetrics(), null, 2) + "\n";
  if (currentMetrics !== nextMetrics) {
    console.error("platform-metrics.generated.json is out of date. Run `npm run gen:lang` to update.");
    process.exit(1);
  }
  console.log("✓ languages.generated.json and platform-metrics.generated.json are up to date.");
  process.exit(0);
}

const data = generateLanguagesManifest();
fs.writeFileSync(outputPath, JSON.stringify(data, null, 2) + "\n", "utf8");
const platformMetrics = generatePlatformMetrics();
fs.writeFileSync(platformMetricsPath, JSON.stringify(platformMetrics, null, 2) + "\n", "utf8");
console.log(
  `✓ Wrote ${data.length} language manifests and platform metrics (${platformMetrics.cleanroomStdlibs} stdlibs, ${platformMetrics.theoryOracles} oracles)`,
);
