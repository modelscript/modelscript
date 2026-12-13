// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { LspFacade, TreeSitterParser as WasmCstParser } from "@modelscript/dsl";

const require = createRequire(import.meta.url);

export interface LanguageManifest {
  id: string;
  name: string;
  extensions: string[];
  wasmPath?: string | undefined;
  wrapperPath?: string | undefined;
  languageDefPath?: string | undefined;
  isBuiltIn?: boolean | undefined;
  registeredAt?: string | undefined;
  sourceDir?: string | undefined;
}

export interface FormatOptions {
  write?: boolean | undefined;
  check?: boolean | undefined;
  indentSize?: number | undefined;
  preserveFormatting?: boolean | undefined;
  structural?: boolean | undefined;
  oneOfEachSection?: boolean | undefined;
  importsFirst?: boolean | undefined;
  extendsAtTop?: boolean | undefined;
  componentsBeforeClasses?: boolean | undefined;
  declarationOrder?: boolean | undefined;
}

export interface ResolvedLanguage {
  manifest: LanguageManifest;
  loadParser(): Promise<{ parser: WasmCstParser; facade?: LspFacade | undefined; binding?: unknown }>;
  format(content: string, options?: FormatOptions): Promise<string>;
  unparse(content: string, options?: FormatOptions): Promise<string>;
}

export interface UserRegistryCatalog {
  version: string;
  languages: Record<string, LanguageManifest>;
}

// ---------------------------------------------------------------------------
// Well-known Registry Directory Path
// ---------------------------------------------------------------------------

export function getRegistryDir(): string {
  if (process.env["MODELSCRIPT_LANGUAGES_DIR"]) {
    return path.resolve(process.env["MODELSCRIPT_LANGUAGES_DIR"]);
  }
  return path.join(os.homedir(), ".modelscript", "languages");
}

function getRegistryJsonPath(): string {
  return path.join(getRegistryDir(), "registry.json");
}

export function ensureRegistryDir(): void {
  const dir = getRegistryDir();
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export function loadUserCatalog(): UserRegistryCatalog {
  const regPath = getRegistryJsonPath();
  if (!fs.existsSync(regPath)) {
    return { version: "1.0.0", languages: {} };
  }
  try {
    const raw = fs.readFileSync(regPath, "utf-8");
    return JSON.parse(raw);
  } catch {
    return { version: "1.0.0", languages: {} };
  }
}

export function saveUserCatalog(catalog: UserRegistryCatalog): void {
  ensureRegistryDir();
  fs.writeFileSync(getRegistryJsonPath(), JSON.stringify(catalog, null, 2), "utf-8");
}

// ---------------------------------------------------------------------------
// Built-in Language Definitions
// ---------------------------------------------------------------------------

export const BUILT_IN_LANGUAGES: LanguageManifest[] = [
  { id: "modelscript", name: "ModelScript", extensions: [".modelscript", ".msx"], isBuiltIn: true },
  { id: "modelica", name: "Modelica-compat", extensions: [".mo", ".mos", ".msim"], isBuiltIn: true },
  {
    id: "sysml2",
    name: "SysML v2-compat",
    extensions: [".sysml", ".kerml", ".sysml2", ".sysmlx", ".sys2"],
    isBuiltIn: true,
  },
  { id: "scad", name: "OpenSCAD", extensions: [".scad"], isBuiltIn: true },
  { id: "step", name: "STEP", extensions: [".step", ".stp", ".p21"], isBuiltIn: true },
  { id: "owl2", name: "OWL2", extensions: [".owl", ".owl2", ".ttl", ".ofn", ".rdf"], isBuiltIn: true },
  { id: "csv", name: "CSV", extensions: [".csv"], isBuiltIn: true },
  { id: "las", name: "LAS Well Log", extensions: [".las"], isBuiltIn: true },
  { id: "ssp", name: "SSP", extensions: [".ssp", ".ssd", ".ssv", ".ssm"], isBuiltIn: true },
  { id: "ampl", name: "AMPL-compat", extensions: [".mod", ".ampl"], isBuiltIn: true },
  { id: "cfd", name: "CFD", extensions: [".cfg", ".cfgt", ".su2", ".cfd", ".foam"], isBuiltIn: true },
  { id: "fea", name: "FEA", extensions: [".inp", ".inpt", ".bdf", ".fea", ".dat"], isBuiltIn: true },
  { id: "pscad", name: "PSCAD-compat", extensions: [".pscx", ".pslx", ".pswx", ".psmx"], isBuiltIn: true },
  {
    id: "olga",
    name: "OLGA-compat",
    extensions: [".opi", ".olga", ".genkey", ".key", ".tpl", ".ppl"],
    isBuiltIn: true,
  },
  {
    id: "lps",
    name: "PipelineStudio-compat",
    extensions: [".lps", ".tgx", ".tlx", ".tgn", ".tln", ".psg", ".psl"],
    isBuiltIn: true,
  },
  { id: "fortran", name: "Fortran", extensions: [".f", ".for", ".f90", ".f95", ".f03", ".f08"], isBuiltIn: true },
  { id: "c", name: "C", extensions: [".c", ".h"], isBuiltIn: true },
  {
    id: "easy5",
    name: "EASY5-compat",
    extensions: [".ez5", ".ezm", ".ezd", ".eas", ".ezmf", ".ezan"],
    isBuiltIn: true,
  },
  { id: "rocets", name: "ROCETS", extensions: [".roc", ".deck", ".rct", ".rocets.inp"], isBuiltIn: true },
  { id: "sima", name: "SIMA-compat", extensions: [".sima", ".stask", ".sys", ".hyd", ".sima.inp"], isBuiltIn: true },
  { id: "gtsuite", name: "GT-SUITE-compat", extensions: [".gtm", ".gtd", ".gtx", ".gt", ".gts"], isBuiltIn: true },
  { id: "adams", name: "Adams-compat", extensions: [".adm", ".acf", ".cmd"], isBuiltIn: true },
  { id: "asam-osi", name: "ASAM OSI", extensions: [".osi", ".osi.json"], isBuiltIn: true },
  { id: "aspen", name: "Aspen-compat", extensions: [".bkp", ".apw", ".in", ".aspen.inp"], isBuiltIn: true },
  { id: "atopile", name: "atopile", extensions: [".ato"], isBuiltIn: true },
  { id: "autosar", name: "AUTOSAR-compat", extensions: [".arxml"], isBuiltIn: true },
  { id: "can-dbc", name: "CAN DBC-compat", extensions: [".dbc"], isBuiltIn: true },
  { id: "lin-ldf", name: "LIN LDF", extensions: [".ldf"], isBuiltIn: true },
  { id: "a2l", name: "ASAM A2L", extensions: [".a2l"], isBuiltIn: true },
  { id: "wireviz", name: "WireViz Harness", extensions: [".wireviz.yml", ".wv.yml"], isBuiltIn: true },
  { id: "kbl", name: "KBL Harness", extensions: [".kbl"], isBuiltIn: true },
  { id: "vec", name: "VEC Harness", extensions: [".vec"], isBuiltIn: true },
  { id: "ccsds", name: "CCSDS", extensions: [".oem", ".opm", ".omm", ".tdm", ".xtce"], isBuiltIn: true },
  { id: "eclipse", name: "ECLIPSE-compat", extensions: [".data", ".ecl", ".inc"], isBuiltIn: true },
  { id: "energyplus", name: "EnergyPlus", extensions: [".idf", ".epJSON"], isBuiltIn: true },
  { id: "epanet", name: "EPANET", extensions: [".epanet", ".epanet.inp"], isBuiltIn: true },
  {
    id: "gensys",
    name: "GENSYS-compat",
    extensions: [".gensys", ".gpf", ".tsimf", ".calc", ".run", ".sub", ".geom", ".trax", ".wheel"],
    isBuiltIn: true,
  },
  { id: "gtfs", name: "GTFS", extensions: [".gtfs", ".gtfs.txt", ".gtfs-rt"], isBuiltIn: true },
  {
    id: "hec-ras",
    name: "HEC-RAS",
    extensions: [".g01", ".g02", ".g03", ".rasgeo", ".u01", ".f01", ".prj"],
    isBuiltIn: true,
  },
  { id: "ibis", name: "IBIS", extensions: [".ibs", ".ebd", ".pkg"], isBuiltIn: true },
  { id: "jsbsim", name: "JSBSim", extensions: [".jsbsim", ".xml", ".jsbsim.xml"], isBuiltIn: true },
  {
    id: "kicad",
    name: "KiCad",
    extensions: [".kicad_pcb", ".kicad_sch", ".kicad_sym", ".kicad_mod"],
    isBuiltIn: true,
  },
  { id: "landgem", name: "LandGEM", extensions: [".landgem", ".lfg", ".biogas"], isBuiltIn: true },
  { id: "mcap", name: "MCAP / ROS 2", extensions: [".mcap"], isBuiltIn: true },
  { id: "mdf4", name: "ASAM MDF4", extensions: [".mf4", ".mdf"], isBuiltIn: true },
  {
    id: "modflow",
    name: "MODFLOW",
    extensions: [".dis", ".dis6", ".npf", ".npf6", ".wel", ".wel6", ".riv", ".riv6", ".chd", ".chd6"],
    isBuiltIn: true,
  },
  { id: "ocpp", name: "OCPP", extensions: [".ocpp", ".ocpp.json", ".cpo", ".evse"], isBuiltIn: true },
  { id: "openadr", name: "OpenADR", extensions: [".oadr", ".oadr.xml", ".oadr.json", ".oadr.yaml"], isBuiltIn: true },
  { id: "opendrive", name: "OpenDRIVE", extensions: [".xodr", ".opendrive.xml"], isBuiltIn: true },
  { id: "opendss", name: "OpenDSS", extensions: [".dss"], isBuiltIn: true },
  { id: "openscenario", name: "OpenSCENARIO", extensions: [".xosc", ".osc", ".openscenario.xml"], isBuiltIn: true },
  {
    id: "plcopen",
    name: "PLCopen-compat IEC 61131-3",
    extensions: [".plcopen", ".st", ".iec", ".plcopen.xml"],
    isBuiltIn: true,
  },
  { id: "psse", name: "PSS/E-compat", extensions: [".raw", ".dyr", ".seq"], isBuiltIn: true },
  { id: "qif", name: "QIF", extensions: [".qif", ".qif.xml"], isBuiltIn: true },
  { id: "relap5", name: "RELAP5-compat", extensions: [".i", ".relap", ".r5", ".relap5.inp"], isBuiltIn: true },
  { id: "magicdraw", name: "MagicDraw / Cameo-compat", extensions: [".mdzip", ".mdxml", ".xmi"], isBuiltIn: true },
  { id: "reqif", name: "ReqIF", extensions: [".reqif", ".reqifz", ".reqif.xml"], isBuiltIn: true },
  { id: "sbml", name: "SBML", extensions: [".sbml", ".sbml.xml"], isBuiltIn: true },
  { id: "simpack", name: "SIMPACK-compat", extensions: [".spck", ".sim", ".mbs"], isBuiltIn: true },
  { id: "simulink", name: "Simulink-compat", extensions: [".mdl", ".slx"], isBuiltIn: true },
  { id: "spice", name: "SPICE", extensions: [".cir", ".sp", ".lib", ".net"], isBuiltIn: true },
  { id: "swmm", name: "SWMM", extensions: [".swmm", ".swmm.inp"], isBuiltIn: true },
  { id: "tough", name: "TOUGH", extensions: [".tough", ".dat", ".tgh"], isBuiltIn: true },
  { id: "twentysim", name: "20-sim-compat", extensions: [".emx", ".emxz", ".sid"], isBuiltIn: true },
  {
    id: "touchstone",
    name: "Touchstone",
    extensions: [".s1p", ".s2p", ".s3p", ".s4p", ".snp", ".ts2"],
    isBuiltIn: true,
  },
  { id: "urdf", name: "URDF / SDF", extensions: [".urdf", ".sdf", ".xacro"], isBuiltIn: true },
  { id: "verilog-a", name: "Verilog-A-compat", extensions: [".va", ".vams"], isBuiltIn: true },
  { id: "opensim", name: "OpenSim", extensions: [".osim"], isBuiltIn: true },
  { id: "dicom-rt", name: "DICOM-RT", extensions: [".rtplan", ".rtstruct", ".rtdose"], isBuiltIn: true },
  { id: "cellml", name: "CellML", extensions: [".cellml"], isBuiltIn: true },
  { id: "febio", name: "FEBio / SOFA", extensions: [".feb", ".scn"], isBuiltIn: true },
  { id: "nifti", name: "NIfTI / NRRD", extensions: [".nii", ".nrrd", ".nhdr"], isBuiltIn: true },
  { id: "topas", name: "TOPAS / GATE", extensions: [".topas", ".mac"], isBuiltIn: true },
  { id: "three-mf", name: "3MF Medical", extensions: [".3mf"], isBuiltIn: true },
  { id: "igtl", name: "OpenIGTLink / PLUS", extensions: [".igtl", ".plus.xml"], isBuiltIn: true },
];

/**
 * Resolves the WASM parser binary path for a built-in language.
 */
export function resolveBuiltInWasmPath(id: string): string | undefined {
  for (const suffix of ["parser.tables.bin", "dist/parser.tables.bin", "parser.wasm", "dist/parser.wasm"]) {
    try {
      return require.resolve(`@modelscript/${id}/${suffix}`);
    } catch {
      // ignore
    }
  }

  // Monorepo relative fallback
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  for (const rel of ["parser.tables.bin", "parser.wasm"]) {
    const monorepoPath = path.resolve(__dirname, `../../../../languages/${id}/dist/${rel}`);
    if (fs.existsSync(monorepoPath)) {
      return monorepoPath;
    }
  }

  return undefined;
}

// ---------------------------------------------------------------------------
// Language Registration Management
// ---------------------------------------------------------------------------

/**
 * Sanitizes and validates a language identifier against path traversal and invalid characters.
 */
export function sanitizeLanguageId(id: string): string {
  const norm = (id || "").trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(norm)) {
    throw new Error(`Invalid language identifier '${id}'. Must match /^[a-z0-9][a-z0-9_-]{0,63}$/`);
  }
  return norm;
}

/**
 * Registers a language manifest into the user catalog (~/.modelscript/languages/).
 */
export function registerLanguage(manifest: LanguageManifest): void {
  ensureRegistryDir();
  const catalog = loadUserCatalog();
  const normId = sanitizeLanguageId(manifest.id);
  const langDir = path.join(getRegistryDir(), normId);
  if (!fs.existsSync(langDir)) {
    fs.mkdirSync(langDir, { recursive: true });
  }

  // Copy WASM binary if local file
  let storedWasmPath = manifest.wasmPath;
  if (manifest.wasmPath && fs.existsSync(manifest.wasmPath)) {
    const destWasm = path.join(langDir, "parser.wasm");
    if (path.resolve(manifest.wasmPath) !== path.resolve(destWasm)) {
      fs.copyFileSync(manifest.wasmPath, destWasm);
      storedWasmPath = destWasm;
    }
  }

  // Copy wrapper JS if exists
  let storedWrapperPath = manifest.wrapperPath;
  if (manifest.wrapperPath && fs.existsSync(manifest.wrapperPath)) {
    const destWrapper = path.join(langDir, "index.js");
    if (path.resolve(manifest.wrapperPath) !== path.resolve(destWrapper)) {
      fs.copyFileSync(manifest.wrapperPath, destWrapper);
      storedWrapperPath = destWrapper;
    }
  }

  const updatedManifest: LanguageManifest = {
    ...manifest,
    id: normId,
    wasmPath: storedWasmPath,
    wrapperPath: storedWrapperPath,
    registeredAt: new Date().toISOString(),
  };

  fs.writeFileSync(path.join(langDir, "manifest.json"), JSON.stringify(updatedManifest, null, 2), "utf-8");

  catalog.languages[normId] = updatedManifest;
  saveUserCatalog(catalog);
}

/**
 * Unregisters a language from the user catalog.
 */
export function unregisterLanguage(id: string): boolean {
  const catalog = loadUserCatalog();
  const normId = sanitizeLanguageId(id);
  if (!catalog.languages[normId]) {
    return false;
  }
  Reflect.deleteProperty(catalog.languages, normId);
  saveUserCatalog(catalog);

  const langDir = path.join(getRegistryDir(), normId);
  if (fs.existsSync(langDir)) {
    try {
      fs.rmSync(langDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
  return true;
}

/**
 * Lists all known languages: built-ins and user-registered.
 */
export function listAllLanguages(): { builtIn: LanguageManifest[]; userRegistered: LanguageManifest[] } {
  const catalog = loadUserCatalog();
  const userList = Object.values(catalog.languages);
  return {
    builtIn: BUILT_IN_LANGUAGES,
    userRegistered: userList,
  };
}

/**
 * Registers a language from a project directory containing language.ts or build/src-gen.
 */
export async function registerLanguageFromDirectory(dir: string): Promise<LanguageManifest> {
  const absDir = path.resolve(dir);
  const packageJsonPath = path.join(absDir, "package.json");
  let langId = path.basename(absDir).toLowerCase();
  let langName = path.basename(absDir);
  let extensions: string[] = [];

  if (fs.existsSync(packageJsonPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(packageJsonPath, "utf-8"));
      if (pkg.name) {
        langId = pkg.name.split("/").pop() || langId;
        langName = langId;
      }
      if (pkg.modelscript?.extensions && Array.isArray(pkg.modelscript.extensions)) {
        extensions = pkg.modelscript.extensions;
      }
    } catch {
      // ignore
    }
  }

  // Look for language.ts to extract name and extension
  const langTsPaths = [path.join(absDir, "src", "language.ts"), path.join(absDir, "language.ts")];
  for (const p of langTsPaths) {
    if (fs.existsSync(p)) {
      try {
        const content = fs.readFileSync(p, "utf-8");
        const nameMatch = content.match(/name:\s*["']([^"']+)["']/);
        if (nameMatch && nameMatch[1]) {
          langId = nameMatch[1].toLowerCase();
          langName = nameMatch[1];
        }
        const extMatch = content.match(/fileExtension:\s*["']([^"']+)["']/);
        if (extMatch && extMatch[1]) {
          const ext = extMatch[1].startsWith(".") ? extMatch[1] : `.${extMatch[1]}`;
          if (!extensions.includes(ext)) extensions.push(ext);
        }
      } catch {
        // ignore
      }
      break;
    }
  }

  if (extensions.length === 0) {
    extensions = [`.${langId}`];
  }

  // Look for compiled GLR WASM file
  const distDir = path.join(absDir, "dist");
  let wasmPath = "";
  const wasmCandidates = [path.join(distDir, "parser.wasm"), path.join(absDir, "parser.wasm")];
  const foundCandidate = wasmCandidates.find(fs.existsSync);
  if (foundCandidate) {
    wasmPath = foundCandidate;
  } else if (fs.existsSync(distDir)) {
    const files = fs.readdirSync(distDir);
    const foundWasm = files.find((f) => f.endsWith(".wasm"));
    if (foundWasm) {
      wasmPath = path.join(distDir, foundWasm);
    }
  }

  // Look for JS wrapper
  let wrapperPath = "";
  const candidateWrappers = [
    path.join(absDir, "build", "src-gen", "index.js"),
    path.join(absDir, "src-gen", "bindings.js"),
    path.join(distDir, "index.js"),
  ];
  for (const cw of candidateWrappers) {
    if (fs.existsSync(cw)) {
      wrapperPath = cw;
      break;
    }
  }

  langId = sanitizeLanguageId(langId);
  // Ensure parser.wasm is copied into ~/.modelscript/languages/<langId>/
  const userLangDir = path.join(getRegistryDir(), langId);
  fs.mkdirSync(userLangDir, { recursive: true });
  if (wasmPath && fs.existsSync(wasmPath)) {
    const destWasm = path.join(userLangDir, "parser.wasm");
    if (path.resolve(wasmPath) !== path.resolve(destWasm)) {
      fs.copyFileSync(wasmPath, destWasm);
    }
  }

  const manifest: LanguageManifest = {
    id: langId,
    name: langName,
    extensions,
    wasmPath: wasmPath || undefined,
    wrapperPath: wrapperPath || undefined,
    sourceDir: absDir,
  };

  fs.writeFileSync(path.join(userLangDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf-8");

  registerLanguage(manifest);
  return manifest;
}

// ---------------------------------------------------------------------------
// Language Resolver & Operations Service
// ---------------------------------------------------------------------------

/**
 * Disambiguates shared engineering file extensions (`.inp`, `.xml`, `.dat`, `.net`, `.cfg`)
 * using compound extension suffixes or lightweight file header inspection.
 */
export function sniffLanguageByContent(fileOrExt: string, textContent?: string): string | undefined {
  const lower = fileOrExt.toLowerCase();

  // 1. Compound extension suffixes
  if (lower.endsWith(".swmm.inp")) return "swmm";
  if (lower.endsWith(".epanet.inp")) return "epanet";
  if (lower.endsWith(".sima.inp")) return "sima";
  if (lower.endsWith(".relap5.inp")) return "relap5";
  if (lower.endsWith(".aspen.inp")) return "aspen";
  if (lower.endsWith(".rocets.inp")) return "rocets";
  if (lower.endsWith(".jsbsim.xml")) return "jsbsim";
  if (lower.endsWith(".plcopen.xml")) return "plcopen";
  if (lower.endsWith(".sbml.xml")) return "sbml";
  if (lower.endsWith(".opendrive.xml")) return "opendrive";
  if (lower.endsWith(".openscenario.xml")) return "openscenario";
  if (lower.endsWith(".reqif.xml")) return "reqif";
  if (lower.endsWith(".qif.xml")) return "qif";

  const ext = path.extname(lower);
  if (![".inp", ".xml", ".dat", ".net", ".cfg"].includes(ext)) {
    return undefined;
  }

  let header = textContent !== undefined ? textContent.slice(0, 4096) : undefined;
  if (header === undefined && !fileOrExt.startsWith(".")) {
    try {
      if (fs.existsSync(fileOrExt) && fs.statSync(fileOrExt).isFile()) {
        const fd = fs.openSync(fileOrExt, "r");
        try {
          const buf = Buffer.alloc(4096);
          const bytesRead = fs.readSync(fd, buf, 0, 4096, 0);
          header = buf.toString("utf-8", 0, bytesRead);
        } finally {
          fs.closeSync(fd);
        }
      }
    } catch {
      // ignore I/O errors during sniffing
    }
  }

  if (!header) return undefined;

  if (ext === ".inp" || ext === ".net") {
    if (/^\s*\[(?:SUBCATCHMENTS|RAINGAGES|INFILTRATION|CONDUITS|OUTFALLS)\]/im.test(header)) {
      return "swmm";
    }
    if (/^\s*\[(?:JUNCTIONS|PIPES|RESERVOIRS|TANKS|DEMANDS)\]/im.test(header)) {
      return "epanet";
    }
    if (/^\s*\*(?:HEADING|NODE|ELEMENT|MATERIAL|STEP|SOLID SECTION)/im.test(header)) {
      return "fea";
    }
    if (/\b(?:SIMO|RIFLEX|STASK|SIMA|ENVIRON|BODY)\b/i.test(header)) {
      return "sima";
    }
    if (/\b(?:FLOWSHEET|PROPERTIES|COMPONENTS|STREAM|BLOCK)\b/i.test(header)) {
      return "aspen";
    }
    if (/^\s*=\s*\S+|\b(?:HYDRO|HTSTR|TMDPVOL|SNGLJUN|MFLOWJ)\b/im.test(header)) {
      return "relap5";
    }
  } else if (ext === ".xml") {
    if (/<REQ-IF\b/i.test(header)) return "reqif";
    if (/<AUTOSAR\b/i.test(header)) return "autosar";
    if (/<kbl:KBL\b|KBL_container/i.test(header)) return "kbl";
    if (/<vec:VecContent\b|VecContent/i.test(header)) return "vec";
    if (/<OpenDRIVE\b/i.test(header)) return "opendrive";
    if (/<OpenSCENARIO\b/i.test(header)) return "openscenario";
    if (/<sbml\b|sbml\.org/i.test(header)) return "sbml";
    if (/<(?:Dicom|NativeDicomModel|RTPlan|RTStruct|RTDose)\b/i.test(header)) return "dicom-rt";
    if (/<fdm_config\b/i.test(header)) return "jsbsim";
    if (/<project\b[^>]*plcopen/i.test(header)) return "plcopen";
  } else if (ext === ".yml" || ext === ".yaml") {
    if (/^connectors:/m.test(header) && /^cables:/m.test(header) && /^connections:/m.test(header)) {
      return "wireviz";
    }
  } else if (ext === ".dat") {
    if (/\b(?:SOL\s+\d+|BEGIN\s+BULK|CEND)\b/i.test(header)) {
      return "fea";
    }
    if (/\b(?:RUNSPEC|DIMENS|PROPS|SOLUTION|SCHEDULE|WELSPECS)\b/i.test(header)) {
      return "eclipse";
    }
  }

  return undefined;
}

const BUILT_IN_EXTENSION_TO_ID: ReadonlyMap<string, string> = (() => {
  const map = new Map<string, string>();
  for (const lang of BUILT_IN_LANGUAGES) {
    for (const ext of lang.extensions) {
      const norm = ext.toLowerCase();
      if (!map.has(norm)) {
        map.set(norm, lang.id);
      }
    }
  }
  return map;
})();

/**
 * Synchronously resolves a built-in language ID from a file path or extension,
 * using compound-suffix and content sniffing for shared extensions.
 */
export function resolveBuiltInLanguageId(fileOrExt: string, textContent?: string): string | undefined {
  const sniffedId = sniffLanguageByContent(fileOrExt, textContent);
  if (sniffedId) {
    return sniffedId;
  }

  let ext = fileOrExt;
  if (fileOrExt.includes(".") && !fileOrExt.startsWith(".")) {
    ext = path.extname(fileOrExt);
  }
  if (!ext.startsWith(".")) {
    ext = `.${ext}`;
  }
  const normExt = ext.toLowerCase();

  if (/^\.s\d+p$/i.test(normExt)) {
    return "touchstone";
  }

  return BUILT_IN_EXTENSION_TO_ID.get(normExt);
}

export const LanguageResolver = {
  /**
   * Resolves a language either by explicit override name or by file extension (with content disambiguation).
   */
  async resolve(
    fileOrExt?: string,
    languageOverride?: string,
    cwd: string = process.cwd(),
    textContent?: string,
  ): Promise<ResolvedLanguage> {
    const catalog = loadUserCatalog();

    // 1. Language Override (e.g. -l modelica, --language sysml2, --lang sysml)
    if (languageOverride) {
      const rawNorm = languageOverride.toLowerCase().trim();
      const norm = rawNorm === "sysml" ? "sysml2" : rawNorm;

      // Check user-registered
      const userLang = catalog.languages[norm];
      if (userLang) {
        return createResolvedLanguage(userLang);
      }

      // Check built-ins
      const builtIn = BUILT_IN_LANGUAGES.find((l) => l.id === norm || l.name.toLowerCase() === norm);
      if (builtIn) {
        const wasm = resolveBuiltInWasmPath(builtIn.id);
        return createResolvedLanguage({ ...builtIn, wasmPath: wasm });
      }

      // Check local project in cwd
      const local = tryResolveLocalDirectory(cwd);
      if (local && (local.id === norm || local.name.toLowerCase() === norm)) {
        return createResolvedLanguage(local);
      }

      const available = [...BUILT_IN_LANGUAGES.map((l) => l.id), ...Object.keys(catalog.languages)].join(", ");
      throw new Error(`Language '${languageOverride}' not found. Available languages: ${available}`);
    }

    // 2. Resolve by File Extension (and content sniffing for shared extensions)
    if (fileOrExt) {
      const sniffedId = sniffLanguageByContent(fileOrExt, textContent);
      if (sniffedId) {
        const sniffedBuiltIn = BUILT_IN_LANGUAGES.find((l) => l.id === sniffedId);
        if (sniffedBuiltIn) {
          const wasm = resolveBuiltInWasmPath(sniffedBuiltIn.id);
          return createResolvedLanguage({ ...sniffedBuiltIn, wasmPath: wasm });
        }
      }

      let ext = fileOrExt;
      if (fileOrExt.includes(".") && !fileOrExt.startsWith(".")) {
        ext = path.extname(fileOrExt);
      }
      if (!ext.startsWith(".")) {
        ext = `.${ext}`;
      }
      const normExt = ext.toLowerCase();

      // Check user catalog first
      for (const lang of Object.values(catalog.languages)) {
        if (lang.extensions.some((e) => e.toLowerCase() === normExt)) {
          return createResolvedLanguage(lang);
        }
      }

      // Dynamic Touchstone N-port extension match (.s1p .. .s99p)
      if (/^\.s\d+p$/i.test(normExt)) {
        const tsBuiltIn = BUILT_IN_LANGUAGES.find((l) => l.id === "touchstone");
        if (tsBuiltIn) {
          const wasm = resolveBuiltInWasmPath(tsBuiltIn.id);
          return createResolvedLanguage({ ...tsBuiltIn, wasmPath: wasm });
        }
      }

      // Check built-in languages
      const builtIn = BUILT_IN_LANGUAGES.find((l) => l.extensions.some((e) => e.toLowerCase() === normExt));
      if (builtIn) {
        const wasm = resolveBuiltInWasmPath(builtIn.id);
        return createResolvedLanguage({ ...builtIn, wasmPath: wasm });
      }

      // Check local project in cwd
      const local = tryResolveLocalDirectory(cwd);
      if (local && local.extensions.some((e) => e.toLowerCase() === normExt)) {
        return createResolvedLanguage(local);
      }

      const allExts = LanguageResolver.getAllExtensions().join(", ");
      throw new Error(
        `Unknown file extension '${ext}' for file '${fileOrExt}'.\nSupported extensions: ${allExts}\nUse '--language <name>' to override.`,
      );
    }

    // 3. Fallback to Local Project in cwd
    const local = tryResolveLocalDirectory(cwd);
    if (local) {
      return createResolvedLanguage(local);
    }

    throw new Error("Could not determine language. Please provide a file path or use '--language <name>'.");
  },

  /**
   * Returns a deduplicated list of all recognized file extensions across built-in and user languages.
   */
  getAllExtensions(): string[] {
    const catalog = loadUserCatalog();
    const set = new Set<string>();
    for (const b of BUILT_IN_LANGUAGES) {
      for (const ext of b.extensions) set.add(ext.toLowerCase());
    }
    for (const u of Object.values(catalog.languages)) {
      for (const ext of u.extensions) set.add(ext.toLowerCase());
    }
    return Array.from(set);
  },
};

/**
 * Attempts to inspect cwd to see if it defines a ModelScript DSL.
 */
function tryResolveLocalDirectory(cwd: string): LanguageManifest | undefined {
  const wrapperPath = path.join(cwd, "build", "src-gen", "index.js");
  const distDir = path.join(cwd, "dist");
  let wasmPath: string | undefined;

  if (fs.existsSync(distDir)) {
    const files = fs.readdirSync(distDir);
    const foundWasm = files.find((f) => f.endsWith(".wasm"));
    if (foundWasm) {
      wasmPath = path.join(distDir, foundWasm);
    }
  }

  if (fs.existsSync(wrapperPath) || wasmPath) {
    const pkgPath = path.join(cwd, "package.json");
    let langId = path.basename(cwd).toLowerCase();
    let extensions: string[] = [];

    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
        if (pkg.name) langId = pkg.name.split("/").pop() || langId;
        if (pkg.modelscript?.extensions) extensions = pkg.modelscript.extensions;
      } catch {
        // ignore
      }
    }

    if (extensions.length === 0) {
      extensions = [`.${langId}`];
    }

    return {
      id: langId,
      name: langId,
      extensions,
      wasmPath,
      wrapperPath: fs.existsSync(wrapperPath) ? wrapperPath : undefined,
      sourceDir: cwd,
    };
  }

  return undefined;
}

/**
 * Creates the ResolvedLanguage instance containing parser loading, formatting, and unparsing routines.
 */
function createResolvedLanguage(manifest: LanguageManifest): ResolvedLanguage {
  let cachedParserPromise: Promise<{
    parser: WasmCstParser;
    facade?: LspFacade | undefined;
    binding?: unknown;
  }> | null = null;
  return {
    manifest,

    async loadParser() {
      if (cachedParserPromise) return cachedParserPromise;
      const wasmPath = manifest.wasmPath || resolveBuiltInWasmPath(manifest.id);
      if (!wasmPath || !fs.existsSync(wasmPath)) {
        throw new Error(
          `Parser binary for language '${manifest.name}' not found at: ${wasmPath || "(unresolved)"}.\nRun 'msx build' to compile the parser.`,
        );
      }

      cachedParserPromise = (async () => {
        const { createWasmParser } = await import("@modelscript/dsl");
        return await createWasmParser(wasmPath);
      })();
      try {
        return await cachedParserPromise;
      } catch (err) {
        cachedParserPromise = null;
        throw err;
      }
    },

    async format(content: string, options?: FormatOptions): Promise<string> {
      const indentSize = options?.indentSize ?? 2;
      const preserveFormatting = options?.preserveFormatting ?? false;

      // 1. Modelica Specialization
      if (manifest.id === "modelica") {
        const { parser } = await this.loadParser();
        const tree = parser.parse(content);
        if (!tree) return content;
        try {
          const { formatModelicaTree } = await import("@modelscript/lsp/providers/formattingProvider.js");
          const fmtOpts: Record<string, unknown> = { indentSize, parser };
          if (options?.preserveFormatting !== undefined) fmtOpts["preserveFormatting"] = options.preserveFormatting;
          if (options?.structural !== undefined) fmtOpts["structural"] = options.structural;
          if (options?.oneOfEachSection !== undefined) fmtOpts["oneOfEachSection"] = options.oneOfEachSection;
          if (options?.importsFirst !== undefined) fmtOpts["importsFirst"] = options.importsFirst;
          if (options?.extendsAtTop !== undefined) fmtOpts["extendsAtTop"] = options.extendsAtTop;
          if (options?.componentsBeforeClasses !== undefined)
            fmtOpts["componentsBeforeClasses"] = options.componentsBeforeClasses;
          if (options?.declarationOrder !== undefined) fmtOpts["declarationOrder"] = options.declarationOrder;
          return formatModelicaTree(tree, content, fmtOpts as unknown as Parameters<typeof formatModelicaTree>[2]);
        } catch {
          // Fallback below
        }
      }

      // 2. STEP Specialization
      if (manifest.id === "step") {
        try {
          const { formatStepDocument } = await import("@modelscript/lsp/providers/formattingProvider.js");
          const lines = content.split("\n");
          const edits = formatStepDocument({
            getText: () => content,
            lineCount: lines.length,
            offsetAt: (pos: { line: number; character?: number | undefined }) => {
              let off = 0;
              for (let i = 0; i < pos.line && i < lines.length; i++) {
                off += (lines[i]?.length ?? 0) + 1;
              }
              return off + (pos.character || 0);
            },
          });
          if (edits && edits.length > 0 && edits[0]?.newText) {
            return edits[0].newText;
          }
        } catch {
          // ignore
        }
      }

      // 3. SysML v2 Specialization (Brace-based + section alignment)
      if (manifest.id === "sysml2") {
        return formatBraceIndented(content, indentSize);
      }

      // 4. WASM Zero-GC Unparser / Formatter Engine
      try {
        const { facade, parser } = await this.loadParser();
        if (facade?.exports?.lsp_formatDocument && facade?.exports?.lsp_getBinaryBuffer) {
          const tree = parser.parse(content);
          if (tree) {
            const rootPtr = tree.rootNode ? tree.rootNode.ptr : 0;
            const numBytes = facade.exports.lsp_formatDocument(rootPtr, preserveFormatting ? 1 : 0);
            if (numBytes > 0) {
              const dirPtr = facade.exports.lsp_getBinaryBuffer();
              const mem = new Uint8Array(facade.exports.memory.buffer, dirPtr, numBytes);
              const formatted = new TextDecoder("utf-8").decode(mem);
              if (formatted && formatted.trim().length > 0) {
                return formatted;
              }
            }
          }
        }
      } catch {
        // Fall back to clean indentation formatting
      }

      // 5. Canonical fallback formatting
      return formatBraceIndented(content, indentSize);
    },

    async unparse(content: string, options?: FormatOptions): Promise<string> {
      // Re-synthesizes clean code from the syntax tree using the WASM unparser
      return await this.format(content, { ...options, preserveFormatting: false });
    },
  };
}

/**
 * Robust brace and block-based indentation formatter for DSL code.
 */
function formatBraceIndented(content: string, indentSize = 2): string {
  const indent = " ".repeat(indentSize);
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const formatted: string[] = [];
  let depth = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      // Preserve single empty line
      if (formatted.length > 0 && formatted[formatted.length - 1] !== "") {
        formatted.push("");
      }
      continue;
    }

    // Dedent leading closing braces or block ends
    if (trimmed.startsWith("}") || trimmed.startsWith("]") || trimmed.startsWith(")") || trimmed.startsWith("end ")) {
      depth = Math.max(0, depth - 1);
    }

    formatted.push(indent.repeat(depth) + trimmed);

    // Count open vs close delimiters
    const openBraces = (trimmed.match(/[{[(]/g) || []).length;
    const closeBraces = (trimmed.match(/[}\])]/g) || []).length;
    depth = Math.max(0, depth + openBraces - closeBraces);

    // If line ended with '}' and also started with '}', depth was already decremented
    if ((trimmed.startsWith("}") || trimmed.startsWith("]") || trimmed.startsWith(")")) && closeBraces > openBraces) {
      // already counted
    }
  }

  // Trim trailing empty lines
  while (formatted.length > 0 && formatted[formatted.length - 1] === "") {
    formatted.pop();
  }

  return formatted.join("\n") + "\n";
}
