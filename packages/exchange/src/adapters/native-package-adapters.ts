// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseXmlSync, type XmlElement } from "@modelscript/dsl/xml";
import { crc32 } from "@modelscript/runtime";
import { deflateRaw, inflateRaw } from "pako";
import type {
  CanonicalBOMItem,
  CanonicalSubmodelDescriptor,
  CanonicalWorkspaceManifest,
  DataPackageResourceDescriptor,
  DataPackageSchemaField,
  PackageJsonProjection,
} from "../lens/types.js";

function localXmlName(tag: string): string {
  const idx = tag.indexOf(":");
  return idx >= 0 ? tag.slice(idx + 1) : tag;
}

function matchXmlTag(element: XmlElement, expected: string): boolean {
  return localXmlName(element.name).toUpperCase() === expected.toUpperCase();
}

function findXmlDescendant(element: XmlElement, predicate: (e: XmlElement) => boolean): XmlElement | undefined {
  for (const child of element.children) {
    if (predicate(child)) return child;
    const found = findXmlDescendant(child, predicate);
    if (found) return found;
  }
  return undefined;
}

function findXmlDescendants(element: XmlElement, predicate: (e: XmlElement) => boolean): XmlElement[] {
  const result: XmlElement[] = [];
  function walk(node: XmlElement) {
    for (const child of node.children) {
      if (predicate(child)) result.push(child);
      walk(child);
    }
  }
  walk(element);
  return result;
}

/**
 * Complete extension-to-language mapping across all ModelScript languages.
 */
export const EXTENSION_TO_LANGUAGE_ID: Record<string, string> = {
  ".a2l": "a2l",
  ".adm": "adams",
  ".acf": "adams",
  ".cmd": "adams",
  ".aml": "automationml",
  ".caex": "automationml",
  ".bkp": "aspen",
  ".mod": "ampl",
  ".ampl": "ampl",
  ".arxml": "autosar",
  ".osi": "asam-osi",
  ".dbc": "can-dbc",
  ".mcap": "mcap",
  ".mf4": "mdf4",
  ".mdf": "mdf4",
  ".c": "c",
  ".h": "c",
  ".oem": "ccsds",
  ".omm": "ccsds",
  ".opm": "ccsds",
  ".tdm": "ccsds",
  ".cgmes": "cgmes",
  ".cim": "cgmes",
  ".cfg": "cfd",
  ".foam": "cfd",
  ".su2": "cfd",
  ".msh": "cfd",
  ".csv": "csv",
  ".tsv": "csv",
  ".ezmf": "easy5",
  ".ezanl": "easy5",
  ".data": "eclipse",
  ".inc": "eclipse",
  ".grdecl": "eclipse",
  ".idf": "energyplus",
  ".epw": "energyplus",
  ".epanet": "epanet",
  ".bdf": "fea",
  ".dat": "fea",
  ".fem": "fea",
  ".f90": "fortran",
  ".f": "fortran",
  ".for": "fortran",
  ".gensys": "gensys",
  ".tsimf": "gensys",
  ".runf": "gensys",
  ".mrund": "gensys",
  ".gtm": "gtsuite",
  ".gtsub": "gtsuite",
  ".ibs": "ibis",
  ".ebd": "ibis",
  ".pkg": "ibis",
  ".jsbsim": "jsbsim",
  ".kbl": "kbl",
  ".ldf": "lin-ldf",
  ".lps": "lps",
  ".pl": "lps",
  ".swmm": "swmm",
  ".mlxtran": "mlxtran",
  ".mo": "modelica",
  ".mos": "modelica",
  ".mol": "modelica",
  ".msx": "modelscript",
  ".modelscript": "modelscript",
  ".nmodl": "nmodl",
  ".olga": "olga",
  ".opi": "olga",
  ".tab": "olga",
  ".oscal": "oscal",
  ".xodr": "opendrive",
  ".dss": "opendss",
  ".xosc": "openscenario",
  ".owl": "owl2",
  ".owl2": "owl2",
  ".ofn": "owl2",
  ".omn": "owl2",
  ".owx": "owl2",
  ".ttl": "owl2",
  ".plcopen": "plcopen",
  ".st": "plcopen",
  ".iec": "plcopen",
  ".pscx": "pscad",
  ".pslx": "pscad",
  ".pswx": "pscad",
  ".qif": "qif",
  ".raw": "psse",
  ".dyr": "psse",
  ".seq": "psse",
  ".r5": "relap5",
  ".i": "relap5",
  ".reqif": "reqif",
  ".reqifz": "reqif",
  ".roc": "rocets",
  ".rocin": "rocets",
  ".sbml": "sbml",
  ".omex": "sbml",
  ".scad": "scad",
  ".csg": "scad",
  ".sima": "sima",
  ".riflex": "sima",
  ".simo": "sima",
  ".stask": "sima",
  ".spck": "simpack",
  ".sim": "simpack",
  ".sbr": "simpack",
  ".slx": "simulink",
  ".mdl": "simulink",
  ".cir": "spice",
  ".sp": "spice",
  ".spice": "spice",
  ".net": "spice",
  ".lib": "spice",
  ".sub": "spice",
  ".ssp": "ssp",
  ".ssd": "ssp",
  ".ssv": "ssp",
  ".ssm": "ssp",
  ".step": "step",
  ".stp": "step",
  ".vec": "vec",
  ".wireviz.yml": "wireviz",
  ".wv.yml": "wireviz",
  ".p21": "step",
  ".sysml": "sysml2",
  ".kerml": "sysml2",
  ".sysml2": "sysml2",
  ".sysmlx": "sysml2",
  ".kpar": "sysml2",
  ".s1p": "touchstone",
  ".s2p": "touchstone",
  ".s3p": "touchstone",
  ".s4p": "touchstone",
  ".s5p": "touchstone",
  ".s6p": "touchstone",
  ".s7p": "touchstone",
  ".s8p": "touchstone",
  ".snp": "touchstone",
  ".urdf": "urdf",
  ".mjcf": "urdf",
  ".sdf": "urdf",
  ".xacro": "urdf",
  ".va": "verilog-a",
  ".vams": "verilog-a",
  ".ams": "verilog-a",
  ".osim": "opensim",
  ".rtplan": "dicom-rt",
  ".rtstruct": "dicom-rt",
  ".rtdose": "dicom-rt",
  ".cellml": "cellml",
  ".feb": "febio",
  ".scn": "febio",
  ".nii": "nifti",
  ".nrrd": "nifti",
  ".nhdr": "nifti",
  ".topas": "topas",
  ".3mf": "three-mf",
  ".igtl": "igtl",
  ".ant": "antimony",
  ".bngl": "bngl",
  ".cti": "cantera",
  ".gb": "genbank",
  ".gbk": "genbank",
  ".fasta": "genbank",
  ".fa": "genbank",
  ".gproms": "gproms",
  ".pml": "gproms",
  ".ctl": "nmtran",
  ".pdb": "pdb",
  ".ent": "pdb",
  ".cif": "pdb",
  ".mmcif": "mmcif",
  ".pqi": "phreeqc",
  ".phr": "phreeqc",
  ".sbol": "sbol",
  ".sedml": "sedml",
  ".smi": "smiles",
  ".smarts": "smiles",
  ".usd": "usd",
  ".usda": "usd",
  ".usdc": "usd",
  ".usdz": "usd",
  ".asm": "asm",
  ".bsm": "asm",
  ".wrrf": "asm",
  ".atp": "atp",
  ".cff": "comtrade",
  ".dnp3": "dnp3",
  ".fiber.geojson": "fiber",
  ".osp.json": "fiber",
  ".gtfs": "gtfs",
  ".gtfs.txt": "gtfs",
  ".gtfs-rt": "gtfs",
  ".basin": "hec-hms",
  ".hms": "hec-hms",
  ".met": "hec-hms",
  ".las": "las",
  ".rasgeo": "hec-ras",
  ".g01": "hec-ras",
  ".g02": "hec-ras",
  ".u01": "hec-ras",
  ".f01": "hec-ras",
  ".landgem": "landgem",
  ".lfg": "landgem",
  ".biogas": "landgem",
  ".matpower": "matpower",
  ".dis": "modflow",
  ".dis6": "modflow",
  ".npf": "modflow",
  ".npf6": "modflow",
  ".wel": "modflow",
  ".wel6": "modflow",
  ".riv": "modflow",
  ".riv6": "modflow",
  ".chd": "modflow",
  ".chd6": "modflow",
  ".ocpp": "ocpp",
  ".cpo": "ocpp",
  ".olx": "oneliner",
  ".dxt": "oneliner",
  ".oadr": "openadr",
  ".sor": "optical",
  ".pfd": "powerfactory",
  ".dz": "powerfactory",
  ".epc": "pslf",
  ".dyd": "pslf",
  ".nsma": "ran",
  ".adf": "ran",
  ".planet": "ran",
  ".scd": "scl",
  ".cid": "scl",
  ".icd": "scl",
  ".iid": "scl",
  ".scl": "scl",
  ".rcf": "sel",
  ".rdb": "sel",
  ".sel": "sel",
  ".tough": "tough",
  ".tgh": "tough",
  ".waterml": "waterml",
  ".wml2": "waterml",
  ".acsl": "acsl",
  ".csl": "acsl",
  ".apdl": "apdl",
  ".apt": "apt",
  ".arinc429": "arinc429",
  ".a429": "arinc429",
  ".asn": "asn1",
  ".asn1": "asn1",
  ".ato": "atopile",
  ".bufr": "bufr",
  ".c37118": "c37118",
  ".cea": "cea",
  ".ck": "chemkin",
  ".chemkin": "chemkin",
  ".caltech": "cif",
  ".lp": "cplex-lp",
  ".csmp": "csmp",
  ".sxst": "cyme",
  ".cyme": "cyme",
  ".datcom": "datcom",
  ".doe2": "doe2",
  ".dxf": "dxf",
  ".dyn": "dynamo",
  ".dynamo": "dynamo",
  ".edf": "edif",
  ".edif": "edif",
  ".endf": "endf6",
  ".endf6": "endf6",
  ".esl": "esl",
  ".strl": "esterel",
  ".fits": "fits",
  ".gms": "gams",
  ".gjf": "gaussian",
  ".gcode": "gcode",
  ".nc": "gcode",
  ".gds": "gdsii",
  ".gdsii": "gdsii",
  ".gbr": "gerber",
  ".gerber": "gerber",
  ".gps": "gpss",
  ".gpss": "gpss",
  ".grib": "grib",
  ".grib2": "grib",
  ".glm": "gridlabd",
  ".hdf": "hdf4",
  ".hdf4": "hdf4",
  ".hec1": "hec1",
  ".hec2": "hec2",
  ".iec104": "iec104",
  ".cdf": "ieee-cdf",
  ".iges": "iges",
  ".igs": "iges",
  ".hex": "ihex",
  ".ihex": "ihex",
  ".ch10": "irig106",
  ".irig106": "irig106",
  ".mcif": "iucr-cif",
  ".iucr-cif": "iucr-cif",
  ".jdx": "jcamp-dx",
  ".dx": "jcamp-dx",
  ".jed": "jedec",
  ".kicad_sch": "kicad",
  ".kicad_pcb": "kicad",
  ".k": "lsdyna",
  ".lsdyna": "lsdyna",
  ".lus": "lustre",
  ".mdzip": "magicdraw",
  ".mdxml": "magicdraw",
  ".mcnp": "mcnp",
  ".melcor": "melcor",
  ".mol2": "molfile",
  ".mps": "mps",
  ".nasa-cdf": "nasa-cdf",
  ".nec": "nec2",
  ".cdl": "netcdf",
  ".netcdf": "netcdf",
  ".nmea": "nmea0183",
  ".obj": "obj",
  ".xyz": "plot3d",
  ".plot3d": "plot3d",
  ".plscadd": "plscadd",
  ".pwb": "powerworld",
  ".pwd": "powerworld",
  ".pypsa": "pypsa",
  ".rnx": "rinex",
  ".rinex": "rinex",
  ".rtds": "rtds",
  ".scale": "scale",
  ".sdl": "sdl",
  ".sgy": "segy",
  ".segy": "segy",
  ".simscript": "simscript",
  ".sinda": "sinda",
  ".slam": "slam",
  ".rq": "sparql",
  ".sparql": "sparql",
  ".srec": "srec",
  ".s19": "srec",
  ".stl": "stl",
  ".trasys": "trasys",
  ".dck": "trnsys",
  ".trnsys": "trnsys",
  ".emx": "twentysim",
  ".20sim": "twentysim",
  ".dem": "usgs-dem",
  ".v": "verilog",
  ".sv": "verilog",
  ".vhd": "vhdl",
  ".vhdl": "vhdl",
  ".abc": "abc",
  ".adb": "ada",
  ".ads": "ada",
  ".ada": "ada",
  ".alg": "algol60",
  ".a60": "algol60",
  ".algol": "algol60",
  ".asm.json": "allotrope",
  ".allotrope.json": "allotrope",
  ".aql": "annisql",
  ".annis": "annisql",
  ".apl": "apl",
  ".aplf": "apl",
  ".dyalog": "apl",
  ".a4c": "ascend",
  ".a4l": "ascend",
  ".asc": "ascend",
  ".ap.json": "autoprotocol",
  ".autoprotocol.json": "autoprotocol",
  ".avl": "avl",
  ".mass": "avl",
  ".run": "avl",
  ".airfoil": "avl",
  ".batchml": "batchml",
  ".b2mml.xml": "batchml",
  ".bib": "bibtex",
  ".blif": "blif",
  ".mv": "blif",
  ".bg": "bondgraph",
  ".enp": "bondgraph",
  ".enport": "bondgraph",
  ".crm": "cidoc-crm",
  ".cidoc": "cidoc-crm",
  ".gml": "citygml",
  ".citygml": "citygml",
  ".cldf.json": "cldf",
  ".cobra.json": "cobra",
  ".escher.json": "cobra",
  ".cobra": "cobra",
  ".escher": "cobra",
  ".conllu": "conllu",
  ".cqp": "cqp",
  ".orc": "csound",
  ".sco": "csound",
  ".csd": "csound",
  ".cex": "cts",
  ".dexpi": "dexpi",
  ".pid.xml": "dexpi",
  ".dwxmz": "dwsim",
  ".dwsim.xml": "dwsim",
  ".eac": "eac-cpf",
  ".eac-cpf.xml": "eac-cpf",
  ".ead": "ead3",
  ".ead3.xml": "ead3",
  ".edtf": "edtf",
  ".eaf": "elan",
  ".drl": "excellon",
  ".xln": "excellon",
  ".exc": "excellon",
  ".fastq": "fasta",
  ".fna": "fasta",
  ".faa": "fasta",
  ".fth": "forth",
  ".4th": "forth",
  ".forth": "forth",
  ".fs": "forth",
  ".fountain": "fountain",
  ".mop": "gamess",
  ".zmat": "gamess",
  ".gasp": "gasp4",
  ".g4": "gasp4",
  ".ged": "gedcom",
  ".gedcom": "gedcom",
  ".mdp": "gromacs",
  ".top": "gromacs",
  ".itp": "gromacs",
  ".hm": "harris-matrix",
  ".harris": "harris-matrix",
  ".hpgl": "hpgl",
  ".plt": "hpgl",
  ".hpg": "hpgl",
  ".krn": "humdrum",
  ".pro": "idl",
  ".idl": "idl",
  ".ifc": "ifc",
  ".ifcspf": "ifc",
  ".iiif.json": "iiif",
  ".iiif": "iiif",
  ".inchi": "inchi",
  ".smirks": "inchi",
  ".ka": "kappa",
  ".in": "lammps",
  ".lmp": "lammps",
  ".lammps": "lammps",
  ".lef": "lef-def",
  ".def": "lef-def",
  ".ly": "lilypond",
  ".lsp": "lisp",
  ".lisp": "lisp",
  ".mac": "lisp",
  ".max": "lisp",
  ".lmnl": "lmnl",
  ".lpf.json": "lpf",
  ".m": "matlab",
  ".mei": "mei",
  ".mim": "mimic",
  ".mimic": "mimic",
  ".midas": "mimic",
  ".mods": "mods",
  ".mods.xml": "mods",
  ".musicxml": "musicxml",
  ".mxl.xml": "musicxml",
  ".om": "omola",
  ".omola": "omola",
  ".ontolex": "ontolex",
  ".lemon": "ontolex",
  ".ori": "origen",
  ".origen": "origen",
  ".o2": "origen",
  ".pal": "palasm",
  ".abl": "palasm",
  ".pld": "palasm",
  ".cupl": "palasm",
  ".lbl": "pds3",
  ".pds": "pds3",
  ".odl": "pds3",
  ".pharmml": "pharmml",
  ".physicell.xml": "physicell",
  ".multicellds.xml": "physicell",
  ".pk": "plankalkul",
  ".plk": "plankalkul",
  ".plankalkul": "plankalkul",
  ".ris": "ris",
  ".s2k": "sap",
  ".sap": "sap",
  ".sap4": "sap",
  ".scpi": "scpi",
  ".gpib": "scpi",
  ".sdf3": "sdf",
  ".sim67": "simula67",
  ".tf": "spice-kernels",
  ".tpc": "spice-kernels",
  ".tls": "spice-kernels",
  ".tm": "spice-kernels",
  ".ti": "spice-kernels",
  ".tsc": "spice-kernels",
  ".strudl": "strudl",
  ".gti": "strudl",
  ".tagml": "tagml",
  ".tei": "tei",
  ".epidoc.xml": "tei",
  ".textgrid": "textgrid",
  ".thermoml": "thermoml",
  ".tml.xml": "thermoml",
  ".tle": "tle",
  ".3le": "tle",
  ".vtk": "vtk",
  ".zmx": "zemax",
  ".len": "zemax",
  ".zen": "zener",
};

/**
 * Detect all ModelScript language IDs present in a list of file paths.
 */
export function detectLanguagesFromPaths(
  filePaths: string[],
  contentLookup?: (relPath: string) => string | undefined,
): string[] {
  const langs = new Set<string>();
  for (const rawPath of filePaths) {
    const lower = rawPath.toLowerCase();
    const base = lower.slice(lower.lastIndexOf("/") + 1);
    const firstDot = base.indexOf(".");
    if (firstDot >= 0) {
      let searchFrom = firstDot;
      let matchedCompound = false;
      while (searchFrom >= 0) {
        const candidateExt = base.slice(searchFrom);
        if (candidateExt.indexOf(".", 1) >= 0) {
          const compoundLang = EXTENSION_TO_LANGUAGE_ID[candidateExt];
          if (compoundLang) {
            langs.add(compoundLang);
            matchedCompound = true;
            break;
          }
        }
        searchFrom = base.indexOf(".", searchFrom + 1);
      }
      if (matchedCompound) continue;
    }

    const dotIdx = lower.lastIndexOf(".");
    const ext = dotIdx >= 0 ? lower.slice(dotIdx) : "";

    if (ext === ".inp") {
      const sample = contentLookup?.(rawPath) ?? "";
      if (/\[JUNCTIONS\]|\[PIPES\]|\[RESERVOIRS\]/i.test(sample)) langs.add("epanet");
      else if (/\[SUBCATCHMENTS\]|\[CONDUITS\]|\[OUTFALLS\]/i.test(sample)) langs.add("swmm");
      else if (/\bOLGA\b|\bPVTTABLE\b|\bBRANCH\b/i.test(sample)) langs.add("olga");
      else if (/^\s*\*(?:HEADING|NODE|ELEMENT|MATERIAL|STEP)/im.test(sample)) langs.add("fea");
      else if (/\bTITLE\b[\s\S]*\bCOMPONENTS\b|\bFLOWSHEET\b/i.test(sample)) langs.add("aspen");
      else if (/^=\s*|^0000100/m.test(sample)) langs.add("relap5");
      else langs.add("fea");
      continue;
    }

    if (ext === ".xml") {
      const sample = contentLookup?.(rawPath) ?? "";
      if (/<fdm_config\b/i.test(sample)) langs.add("jsbsim");
      else if (/<sbml\b/i.test(sample)) langs.add("sbml");
      else if (/<project\b[^>]*plcopen/i.test(sample) || /<pous\b/i.test(sample)) langs.add("plcopen");
      continue;
    }

    const mapped = EXTENSION_TO_LANGUAGE_ID[ext];
    if (mapped) {
      langs.add(mapped);
    }
  }
  return Array.from(langs);
}

/**
 * Normalize non-semver strings (e.g. "4.1", "2026-03", "v1.2") into valid SemVer.
 */
export function normalizeToSemver(raw?: string | null, fallback = "1.0.0"): string {
  if (!raw || typeof raw !== "string") return fallback;
  const cleaned = raw.trim().replace(/^[vV]/, "");
  if (/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(cleaned)) {
    return cleaned;
  }
  // e.g. "2026-03" -> "2026.3.0"
  const dateMatch = cleaned.match(/^(\d{4})[-.]0*(\d{1,2})(?:[-.]0*(\d{1,2}))?$/);
  if (dateMatch) {
    return `${dateMatch[1]}.${Number(dateMatch[2])}.${dateMatch[3] ? Number(dateMatch[3]) : 0}`;
  }
  // e.g. "4.1" -> "4.1.0"
  const twoPart = cleaned.match(/^(\d+)\.(\d+)$/);
  if (twoPart) {
    return `${twoPart[1]}.${twoPart[2]}.0`;
  }
  // e.g. "4" -> "4.0.0"
  const onePart = cleaned.match(/^(\d+)$/);
  if (onePart) {
    return `${onePart[1]}.0.0`;
  }
  return fallback;
}

/* ============================================================================
 * 1. OMG KerML / SysML v2 Package Archive (.kpar) Adapter
 * ============================================================================ */

export interface KparUsageEntry {
  resource: string;
  versionConstraint?: string | undefined;
}

export interface KparMetaJson {
  name: string;
  version: string;
  description?: string | undefined;
  license?: string | undefined;
  created?: string | undefined;
  maintainer?: string | { name: string; email?: string | undefined } | undefined;
  usage?: KparUsageEntry[] | undefined;
}

export type KparIndexJson = Record<string, string>;

export class KparPackageAdapter {
  /**
   * Ingest an OMG .kpar `.meta.json` and optional `.Index.json` into a CanonicalWorkspaceManifest.
   */
  static ingestFromKpar(
    metaJson: string | KparMetaJson,
    indexJson?: string | KparIndexJson,
  ): {
    manifest: CanonicalWorkspaceManifest;
    dependencies: Record<string, string>;
    entryPoint?: string | undefined;
  } {
    const meta: KparMetaJson = typeof metaJson === "string" ? JSON.parse(metaJson) : metaJson;
    const index: KparIndexJson = typeof indexJson === "string" ? JSON.parse(indexJson) : (indexJson ?? {});

    const rawName = (meta.name || "sysml-package").trim();
    const scope = rawName.startsWith("@") ? rawName.split("/")[0] : undefined;
    const idShort = rawName.startsWith("@") ? (rawName.split("/")[1] ?? rawName) : rawName;
    const version = normalizeToSemver(meta.version, "1.0.0");

    const dependencies: Record<string, string> = {};
    const bom: CanonicalBOMItem[] = [];
    if (Array.isArray(meta.usage)) {
      for (const u of meta.usage) {
        if (!u.resource) continue;
        // Extract package name from URI or direct identifier
        const depName = u.resource.includes("/")
          ? (u.resource.split("/").filter(Boolean).pop() ?? u.resource)
          : u.resource;
        const verConstraint = u.versionConstraint || "*";
        dependencies[depName] = verConstraint;
        bom.push({
          name: depName,
          quantity: 1,
          packageDependency: `${depName}@${verConstraint}`,
          category: "other",
        });
      }
    }

    const requirements: CanonicalWorkspaceManifest["requirements"] = [];
    let firstFile: string | undefined;
    for (const [pkgName, relPath] of Object.entries(index)) {
      if (!firstFile) firstFile = relPath;
      requirements.push({
        id: pkgName,
        path: relPath,
        format: relPath.endsWith(".kerml") ? "KerML 1.0" : "SysML v2",
        description: `SysML v2 / KerML package ${pkgName}`,
      });
    }

    const author =
      typeof meta.maintainer === "string"
        ? { name: meta.maintainer }
        : meta.maintainer
          ? { name: meta.maintainer.name, email: meta.maintainer.email }
          : undefined;

    const manifest: CanonicalWorkspaceManifest = {
      globalAssetId: `urn:omg:sysml2:kpar:${idShort}:${version}`,
      idShort,
      title: meta.description || idShort,
      version,
      scope,
      description: meta.description ?? `OMG SysML v2 / KerML Package Archive (${idShort})`,
      author,
      license: meta.license ?? "OMG-SysML-2.0",
      bom: bom.length > 0 ? bom : undefined,
      requirements: requirements.length > 0 ? requirements : undefined,
    };

    return { manifest, dependencies, entryPoint: firstFile };
  }

  /**
   * Project a CanonicalWorkspaceManifest into OMG `.kpar` `.meta.json` and `.Index.json`.
   */
  static projectToKpar(
    manifest: CanonicalWorkspaceManifest,
    sysmlFiles?: { packageName: string; path: string }[],
  ): { metaJson: KparMetaJson; indexJson: KparIndexJson } {
    const usage: KparUsageEntry[] = [];
    if (manifest.bom) {
      for (const item of manifest.bom) {
        if (item.packageDependency) {
          const atIdx = item.packageDependency.lastIndexOf("@");
          const pkg = atIdx > 0 ? item.packageDependency.slice(0, atIdx) : item.packageDependency;
          const ver = atIdx > 0 ? item.packageDependency.slice(atIdx + 1) : undefined;
          usage.push({
            resource: `https://hub.modelscript.org/api/v1/libraries/${pkg}`,
            versionConstraint: ver,
          });
        }
      }
    }

    const indexJson: KparIndexJson = {};
    if (sysmlFiles && sysmlFiles.length > 0) {
      for (const f of sysmlFiles) {
        indexJson[f.packageName] = f.path;
      }
    } else if (manifest.requirements) {
      for (const req of manifest.requirements) {
        if (req.path.endsWith(".sysml") || req.path.endsWith(".kerml")) {
          indexJson[req.id] = req.path;
        }
      }
    }

    const metaJson: KparMetaJson = {
      name: manifest.scope ? `${manifest.scope}/${manifest.idShort}` : manifest.idShort,
      version: manifest.version,
      description: manifest.description ?? manifest.title,
      license: manifest.license,
      created: new Date().toISOString(),
      maintainer: manifest.author ? { name: manifest.author.name, email: manifest.author.email } : undefined,
      usage: usage.length > 0 ? usage : undefined,
    };

    return { metaJson, indexJson };
  }

  /**
   * Build a standard OMG `.kpar` ZIP archive buffer containing `.meta.json`, `.Index.json`,
   * `package.json` (for NPM registry compatibility), and all `.sysml`/`.kerml` source files.
   */
  static buildKparArchive(options: {
    manifest: CanonicalWorkspaceManifest;
    files: { path: string; data: string | Uint8Array }[];
    packageJson?: PackageJsonProjection | undefined;
  }): Uint8Array {
    const discoveredSysml: { packageName: string; path: string }[] = [];
    for (const f of options.files) {
      if (f.path.endsWith(".sysml") || f.path.endsWith(".kerml")) {
        const text = typeof f.data === "string" ? f.data : new TextDecoder().decode(f.data);
        const pkgMatch = text.match(/\bpackage\s+(?:'([^']+)'|([A-Za-z_][A-Za-z0-9_]*))/);
        const pkgName =
          pkgMatch?.[1] ??
          pkgMatch?.[2] ??
          f.path
            .replace(/\.(sysml|kerml)$/i, "")
            .split("/")
            .pop()!;
        discoveredSysml.push({ packageName: pkgName, path: f.path });
      }
    }

    const { metaJson, indexJson } = KparPackageAdapter.projectToKpar(options.manifest, discoveredSysml);
    const entries: { path: string; data: Uint8Array }[] = [
      { path: ".meta.json", data: new TextEncoder().encode(JSON.stringify(metaJson, null, 2)) },
      { path: ".Index.json", data: new TextEncoder().encode(JSON.stringify(indexJson, null, 2)) },
    ];

    if (options.packageJson) {
      entries.push({
        path: "package.json",
        data: new TextEncoder().encode(JSON.stringify(options.packageJson, null, 2)),
      });
    }

    for (const f of options.files) {
      if (f.path === ".meta.json" || f.path === ".Index.json") continue;
      entries.push({
        path: f.path,
        data: typeof f.data === "string" ? new TextEncoder().encode(f.data) : f.data,
      });
    }

    return buildDeterministicZip(entries);
  }
}

/* ============================================================================
 * 2. Native Manifest Adapters Across the 44 Engineering Languages
 * ============================================================================ */

export type NativeArchiveFormat =
  | "npm"
  | "modelscript"
  | "kpar"
  | "modelica"
  | "fmu"
  | "ssp"
  | "ddp"
  | "aasx"
  | "okh"
  | "omex"
  | "reqifz"
  | "slx"
  | "sima"
  | "ros"
  | "gazebo"
  | "fpm"
  | "pscad"
  | "datapackage"
  | "ipxact"
  | "autosar"
  | "plcopen"
  | "ibis"
  | "spice"
  | "polyglot";

export interface AdaptedPackageManifest {
  format: NativeArchiveFormat;
  name: string;
  version: string;
  description?: string | undefined;
  license?: string | undefined;
  author?: string | undefined;
  main?: string | undefined;
  dependencies: Record<string, string>;
  languages: string[];
  canonical: CanonicalWorkspaceManifest;
  packageJson: PackageJsonProjection;
}

/**
 * Parse Modelica `package.mo` and optional `impact.json`.
 */
export function adaptModelicaPackageMo(
  packageMoContent: string,
  impactJsonContent?: string,
  fallbackName = "ModelicaPackage",
  fallbackVersion = "1.0.0",
): {
  name: string;
  version: string;
  description?: string | undefined;
  license?: string | undefined;
  author?: string | undefined;
  dependencies: Record<string, string>;
} {
  let name = fallbackName;
  let description: string | undefined;
  let version = fallbackVersion;
  let license: string | undefined;
  let author: string | undefined;
  const dependencies: Record<string, string> = {};

  if (impactJsonContent) {
    try {
      const impact = JSON.parse(impactJsonContent) as Record<string, unknown>;
      if (typeof impact["name"] === "string") name = impact["name"];
      if (typeof impact["version"] === "string") version = normalizeToSemver(impact["version"], fallbackVersion);
      if (typeof impact["description"] === "string") description = impact["description"];
      if (typeof impact["license"] === "string") license = impact["license"];
      if (typeof impact["author"] === "string") {
        author = impact["author"];
      } else if (
        impact["author"] &&
        typeof impact["author"] === "object" &&
        typeof (impact["author"] as Record<string, unknown>)["name"] === "string"
      ) {
        author = (impact["author"] as Record<string, unknown>)["name"] as string;
      }
      if (Array.isArray(impact["dependencies"])) {
        for (const dep of impact["dependencies"]) {
          if (dep && typeof dep === "object") {
            const depRec = dep as Record<string, unknown>;
            if (typeof depRec["name"] === "string") {
              dependencies[depRec["name"]] = String(depRec["version"] || "*");
            }
          }
        }
      }
    } catch {
      // ignore
    }
  }

  const headerMatch = packageMoContent.match(/\bpackage\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s+"([^"]*)")?/);
  if (headerMatch) {
    if (headerMatch[1]) name = headerMatch[1];
    if (headerMatch[2]) description = headerMatch[2];
  }

  if (!author) {
    const authorMatch = packageMoContent.match(/\bauthor\s*=\s*"([^"]+)"/i);
    if (authorMatch?.[1]) author = authorMatch[1].trim();
  }

  // Extract annotation(version="...") at package level (not inside uses(...))
  const strippedUses = packageMoContent.replace(/\buses\s*\([\s\S]*?\)\s*(?=[,)])/g, "");
  const verMatch = strippedUses.match(/\bversion\s*=\s*"([^"]+)"/);
  if (verMatch?.[1]) {
    version = normalizeToSemver(verMatch[1], version);
  }

  // Extract uses(Lib(version="..."))
  const usesBlockMatch = packageMoContent.match(/\buses\s*\(([\s\S]*?)\)\s*(?:,|\))/);
  if (usesBlockMatch?.[1]) {
    for (const part of usesBlockMatch[1].split(",")) {
      const trimmed = part.trim();
      const parenIdx = trimmed.indexOf("(");
      if (parenIdx > 0) {
        const depName = trimmed.slice(0, parenIdx).trim();
        const verMatch = trimmed.slice(parenIdx).match(/\bversion\s*=\s*"([^"]+)"/i);
        if (depName && verMatch?.[1]) {
          dependencies[depName] = verMatch[1];
        }
      }
    }
  }

  return { name, version, description, license, author, dependencies };
}

/**
 * Parse FMI 2.0 / 3.0 `modelDescription.xml`.
 */
export function adaptFmuModelDescription(
  xml: string,
  fallbackName = "fmu-model",
  fallbackVersion = "1.0.0",
): {
  name: string;
  version: string;
  description?: string | undefined;
  license?: string | undefined;
  author?: string | undefined;
  guid?: string | undefined;
  fmiVersion?: string | undefined;
} {
  const doc = parseXmlSync(xml);
  const root = doc.root;
  const getAttr = (attrName: string): string | undefined => {
    if (!root) return undefined;
    const target = attrName.toUpperCase();
    const a = root.attributes.find((x) => localXmlName(x.name).toUpperCase() === target);
    return a?.value?.trim() || undefined;
  };
  const name = getAttr("modelName") || fallbackName;
  const version = normalizeToSemver(getAttr("version"), fallbackVersion);
  const description = getAttr("description");
  const license = getAttr("license");
  const author = getAttr("author");
  const guid = getAttr("guid") || getAttr("instantiationToken");
  const fmiVersion = getAttr("fmiVersion");
  return { name, version, description, license, author, guid, fmiVersion };
}

/**
 * Parse Modelica Association SSP `SystemStructure.ssd`.
 */
export function adaptSspSystemStructure(
  xml: string,
  fallbackName = "ssp-system",
  fallbackVersion = "1.0.0",
): {
  name: string;
  version: string;
  description?: string | undefined;
  author?: string | undefined;
  submodels: CanonicalSubmodelDescriptor[];
} {
  const doc = parseXmlSync(xml);
  const root = doc.root;
  const sysEl = root
    ? matchXmlTag(root, "System")
      ? root
      : findXmlDescendant(root, (e) => matchXmlTag(e, "System"))
    : undefined;

  const getAttr = (el: XmlElement | undefined, attrName: string): string | undefined => {
    if (!el) return undefined;
    const target = attrName.toUpperCase();
    const a = el.attributes.find((x) => localXmlName(x.name).toUpperCase() === target);
    return a?.value?.trim() || undefined;
  };

  const name = getAttr(sysEl, "name") || getAttr(root ?? undefined, "name") || fallbackName;
  const version = normalizeToSemver(
    getAttr(sysEl, "version") || getAttr(root ?? undefined, "version"),
    fallbackVersion,
  );
  const description = getAttr(sysEl, "description") || getAttr(root ?? undefined, "description");
  const author = getAttr(sysEl, "author") || getAttr(root ?? undefined, "author");

  const submodels: CanonicalSubmodelDescriptor[] = [];
  if (root) {
    const compEls = findXmlDescendants(root, (e) => matchXmlTag(e, "Component"));
    for (const compEl of compEls) {
      const compName = getAttr(compEl, "name");
      const source = getAttr(compEl, "source");
      if (compName) {
        submodels.push({
          idShort: compName,
          category: "FMU",
          path: source,
          description: getAttr(compEl, "description") ?? `SSP Component ${compName}`,
        });
      }
    }
  }
  return { name, version, description, author, submodels };
}

/**
 * Parse ROS 1 / ROS 2 `package.xml` or Gazebo `model.config`.
 */
export function adaptRosOrGazeboXml(
  xml: string,
  fallbackName = "ros-robot-pkg",
  fallbackVersion = "1.0.0",
): {
  name: string;
  version: string;
  description?: string | undefined;
  license?: string | undefined;
  author?: string | undefined;
  dependencies: Record<string, string>;
} {
  const doc = parseXmlSync(xml);
  const root = doc.root;

  const getTagText = (tag: string): string | undefined => {
    if (!root) return undefined;
    const el = findXmlDescendant(root, (e) => matchXmlTag(e, tag));
    return el?.text?.trim() || undefined;
  };

  const name = getTagText("name") || fallbackName;
  const version = normalizeToSemver(getTagText("version"), fallbackVersion);
  const description = getTagText("description");
  const license = getTagText("license");

  let author: string | undefined;
  const maintainerEl = root ? findXmlDescendant(root, (e) => matchXmlTag(e, "maintainer")) : undefined;
  if (maintainerEl) {
    const emailAttr = maintainerEl.attributes.find((a) => localXmlName(a.name).toUpperCase() === "EMAIL");
    const mEmail = emailAttr?.value?.trim();
    const mName = maintainerEl.text.trim();
    author = mEmail ? `${mName} <${mEmail}>` : mName;
  } else {
    author = getTagText("author");
  }

  const dependencies: Record<string, string> = {};
  if (root) {
    const depEls = findXmlDescendants(root, (e) => {
      const u = localXmlName(e.name).toUpperCase();
      return u === "DEPEND" || u === "EXEC_DEPEND" || u === "BUILD_DEPEND";
    });
    for (const d of depEls) {
      const dep = d.text.trim();
      if (dep && dep !== "xacro" && dep !== "roscpp" && dep !== "rospy" && dep !== "rclcpp" && dep !== "rclpy") {
        dependencies[dep] = "*";
      }
    }
  }
  return { name, version, description, license, author, dependencies };
}

/**
 * Parse Fortran Package Manager `fpm.toml`.
 */
export function adaptFpmToml(
  toml: string,
  fallbackName = "fortran-pkg",
  fallbackVersion = "1.0.0",
): {
  name: string;
  version: string;
  description?: string | undefined;
  license?: string | undefined;
  author?: string | undefined;
  dependencies: Record<string, string>;
} {
  const getField = (key: string): string | undefined => {
    const m = toml.match(new RegExp(`^\\s*${key}\\s*=\\s*["']([^"']+)["']`, "m"));
    return m?.[1]?.trim() || undefined;
  };
  const name = getField("name") || fallbackName;
  const version = normalizeToSemver(getField("version"), fallbackVersion);
  const description = getField("description");
  const license = getField("license");
  const author = getField("author") || getField("maintainer");
  const dependencies: Record<string, string> = {};

  let inDependencies = false;
  for (const rawLine of toml.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("[") && line.endsWith("]")) {
      const section = line.slice(1, -1).trim();
      inDependencies = section.toLowerCase() === "dependencies";
      continue;
    }
    if (inDependencies) {
      if (!line || line.startsWith("#")) continue;
      const eqIdx = line.indexOf("=");
      if (eqIdx !== -1) {
        const key = line.slice(0, eqIdx).trim();
        if (/^[A-Za-z0-9_-]+$/.test(key)) {
          dependencies[key] = "*";
        }
      }
    }
  }

  return { name, version, description, license, author, dependencies };
}

/**
 * Parse and normalize an array of Frictionless / Engineering Data Package resource descriptors.
 */
export function parseDataPackageResources(rawResources: unknown): DataPackageResourceDescriptor[] {
  if (!Array.isArray(rawResources)) return [];
  const resources: DataPackageResourceDescriptor[] = [];

  for (let i = 0; i < rawResources.length; i++) {
    const item = rawResources[i];
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const rawPath =
      typeof rec["path"] === "string"
        ? rec["path"]
        : Array.isArray(rec["path"]) && typeof rec["path"][0] === "string"
          ? rec["path"][0]
          : "";
    if (!rawPath) continue;

    const fallbackSlug =
      rawPath
        .split("/")
        .pop()
        ?.replace(/\.[^.]+$/, "")
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "-") || `resource-${i + 1}`;
    const name = typeof rec["name"] === "string" && rec["name"].trim() ? rec["name"].trim() : fallbackSlug;

    let schema: DataPackageResourceDescriptor["schema"];
    if (rec["schema"] && typeof rec["schema"] === "object") {
      const schemaObj = rec["schema"] as Record<string, unknown>;
      if (Array.isArray(schemaObj["fields"])) {
        const fields: DataPackageSchemaField[] = [];
        for (const f of schemaObj["fields"]) {
          if (!f || typeof f !== "object") continue;
          const fObj = f as Record<string, unknown>;
          if (typeof fObj["name"] !== "string" || !fObj["name"].trim()) continue;
          const rawType = typeof fObj["type"] === "string" ? fObj["type"].toLowerCase() : "string";
          const normalizedType: DataPackageSchemaField["type"] =
            rawType === "number" ||
            rawType === "integer" ||
            rawType === "boolean" ||
            rawType === "datetime" ||
            rawType === "object" ||
            rawType === "array"
              ? rawType
              : "string";
          fields.push({
            name: fObj["name"].trim(),
            type: normalizedType,
            title: typeof fObj["title"] === "string" ? fObj["title"] : undefined,
            description: typeof fObj["description"] === "string" ? fObj["description"] : undefined,
            unit: typeof fObj["unit"] === "string" ? fObj["unit"] : undefined,
            min: typeof fObj["min"] === "number" ? fObj["min"] : undefined,
            max: typeof fObj["max"] === "number" ? fObj["max"] : undefined,
            mean: typeof fObj["mean"] === "number" ? fObj["mean"] : undefined,
            unique: typeof fObj["unique"] === "number" ? fObj["unique"] : undefined,
          });
        }
        schema = {
          fields,
          primaryKey:
            typeof schemaObj["primaryKey"] === "string" || Array.isArray(schemaObj["primaryKey"])
              ? (schemaObj["primaryKey"] as string | string[])
              : undefined,
        };
      }
    }

    const rawStorage = typeof rec["storage"] === "string" ? rec["storage"].toLowerCase() : undefined;
    const storage: "inline" | "cas" | "s3" | undefined =
      rawStorage === "cas" || rawStorage === "s3" || rawStorage === "inline" ? rawStorage : undefined;

    resources.push({
      name,
      path: rawPath,
      title: typeof rec["title"] === "string" ? rec["title"] : undefined,
      description: typeof rec["description"] === "string" ? rec["description"] : undefined,
      profile: typeof rec["profile"] === "string" ? rec["profile"] : undefined,
      format: typeof rec["format"] === "string" ? rec["format"] : undefined,
      mediatype: typeof rec["mediatype"] === "string" ? rec["mediatype"] : undefined,
      bytes: typeof rec["bytes"] === "number" ? rec["bytes"] : undefined,
      hash: typeof rec["hash"] === "string" ? rec["hash"] : undefined,
      storage,
      rowCount: typeof rec["rowCount"] === "number" ? rec["rowCount"] : undefined,
      schema,
    });
  }

  return resources;
}

/**
 * Inspect a map of archive/directory files and automatically adapt any supported native manifest
 * across the 44 engineering languages into a CanonicalWorkspaceManifest and NPM PackageJsonProjection.
 */
export function detectAndAdaptArchiveManifest(
  files: Map<string, string>,
  options?: { fallbackName?: string | undefined; fallbackVersion?: string | undefined },
): AdaptedPackageManifest {
  const fallbackName = options?.fallbackName || "engineering-package";
  const fallbackVersion = normalizeToSemver(options?.fallbackVersion, "1.0.0");

  // Helper to find shallowest matching file
  const findShallowest = (
    predicate: (baseName: string, relPath: string) => boolean,
  ): { path: string; content: string } | null => {
    let best: { depth: number; path: string; content: string } | null = null;
    for (const [rawPath, content] of files.entries()) {
      const normalized = rawPath.replace(/\\/g, "/").replace(/^\/+/, "");
      const parts = normalized.split("/").filter(Boolean);
      if (parts.length === 0) continue;
      const baseName = parts[parts.length - 1]!;
      if (predicate(baseName, normalized)) {
        if (!best || parts.length < best.depth) {
          best = { depth: parts.length, path: normalized, content };
        }
      }
    }
    return best ? { path: best.path, content: best.content } : null;
  };

  const allPaths = Array.from(files.keys());
  const detectedLangs = detectLanguagesFromPaths(allPaths, (p) => files.get(p));

  let format: NativeArchiveFormat = "polyglot";
  let name = fallbackName;
  let version = fallbackVersion;
  let profile: string | undefined;
  let description: string | undefined;
  let license: string | undefined;
  let author: string | undefined;
  let main: string | undefined;
  let dependencies: Record<string, string> = {};
  let submodels: CanonicalSubmodelDescriptor[] = [];
  let resources: DataPackageResourceDescriptor[] = [];

  // 1. Check modelscript.json or package.json
  const msxJsonEntry = findShallowest((b) => b === "modelscript.json");
  const pkgJsonEntry = findShallowest((b) => b === "package.json");
  const metaJsonEntry = findShallowest((b) => b === ".meta.json");
  const indexJsonEntry = findShallowest((b) => b === ".Index.json");
  const ddpEntry = findShallowest((b) => b === "ddp-manifest.json");
  const aasEntry = findShallowest((b, p) => b === "aas.json" || p.endsWith("aasx/aas.json"));
  const okhEntry = findShallowest((b) => b === "okh.json");
  const pkgMoEntry = findShallowest((b) => b === "package.mo");
  const impactEntry = findShallowest((b) => b === "impact.json");
  const fmuEntry = findShallowest((b) => b === "modelDescription.xml");
  const sspEntry = findShallowest((b) => b === "SystemStructure.ssd" || b.endsWith(".ssd"));
  const omexEntry = findShallowest((b) => b === "manifest.xml");
  const reqifEntry = findShallowest((b) => b.toLowerCase().endsWith(".reqif"));
  const slxEntry = findShallowest((_b, p) => p.endsWith("simulink/blockdiagram.xml"));
  const simaEntry = findShallowest((b) => b === "workspace.xml" || b.endsWith(".stask") || b.endsWith(".sima"));
  const rosEntry = findShallowest((b) => b === "package.xml");
  const gazeboEntry = findShallowest((b) => b === "model.config");
  const fpmEntry = findShallowest((b) => b === "fpm.toml");
  const dataPkgEntry = findShallowest((b) => b === "datapackage.json");
  const pscadEntry = findShallowest((b) => b.endsWith(".pswx") || b.endsWith(".pslx") || b.endsWith(".pscx"));
  const ipxactEntry = findShallowest((b) => b === "component.xml");

  if (pkgJsonEntry || msxJsonEntry) {
    const target = pkgJsonEntry ?? msxJsonEntry!;
    format = pkgJsonEntry ? "npm" : "modelscript";
    try {
      const parsed = JSON.parse(target.content) as Record<string, unknown>;
      const parsedAuthor =
        parsed["author"] && typeof parsed["author"] === "object"
          ? (parsed["author"] as Record<string, unknown>)
          : undefined;
      const parsedMsx =
        parsed["modelscript"] && typeof parsed["modelscript"] === "object"
          ? (parsed["modelscript"] as Record<string, unknown>)
          : undefined;
      name = typeof parsed["name"] === "string" && parsed["name"].trim() ? parsed["name"].trim() : fallbackName;
      version = normalizeToSemver(
        typeof parsed["version"] === "string" ? parsed["version"] : undefined,
        fallbackVersion,
      );
      profile =
        typeof parsed["profile"] === "string"
          ? parsed["profile"]
          : typeof parsedMsx?.["profile"] === "string"
            ? parsedMsx["profile"]
            : undefined;
      description =
        typeof parsed["description"] === "string"
          ? parsed["description"]
          : typeof parsed["title"] === "string"
            ? parsed["title"]
            : undefined;
      license = typeof parsed["license"] === "string" ? parsed["license"] : undefined;
      author =
        typeof parsed["author"] === "string"
          ? parsed["author"]
          : typeof parsedAuthor?.["name"] === "string"
            ? parsedAuthor["name"]
            : undefined;
      main =
        typeof parsed["main"] === "string"
          ? parsed["main"]
          : typeof parsedMsx?.["main"] === "string"
            ? parsedMsx["main"]
            : undefined;
      dependencies = {
        ...(typeof parsed["dependencies"] === "object" && parsed["dependencies"]
          ? (parsed["dependencies"] as Record<string, string>)
          : {}),
        ...(typeof parsedMsx?.["dependencies"] === "object" && parsedMsx["dependencies"]
          ? (parsedMsx["dependencies"] as Record<string, string>)
          : {}),
      };
      resources = parseDataPackageResources(parsed["resources"] ?? parsedMsx?.["resources"]);
      if (Array.isArray(parsedMsx?.["languages"])) {
        for (const l of parsedMsx["languages"]) {
          if (typeof l === "string" && !detectedLangs.includes(l)) detectedLangs.push(l);
        }
      }
    } catch {
      // fall through
    }
  } else if (metaJsonEntry) {
    format = "kpar";
    try {
      const kpar = KparPackageAdapter.ingestFromKpar(metaJsonEntry.content, indexJsonEntry?.content);
      name = kpar.manifest.scope ? `${kpar.manifest.scope}/${kpar.manifest.idShort}` : kpar.manifest.idShort;
      version = kpar.manifest.version;
      description = kpar.manifest.description;
      license = kpar.manifest.license;
      author = kpar.manifest.author?.name;
      dependencies = kpar.dependencies;
      main = kpar.entryPoint;
      if (!detectedLangs.includes("sysml2")) detectedLangs.push("sysml2");
    } catch {
      // fall through
    }
  } else if (pkgMoEntry || impactEntry) {
    format = "modelica";
    const mo = adaptModelicaPackageMo(pkgMoEntry?.content ?? "", impactEntry?.content, fallbackName, fallbackVersion);
    name = mo.name;
    version = mo.version;
    description = mo.description;
    license = mo.license;
    author = mo.author;
    dependencies = mo.dependencies;
    main = pkgMoEntry?.path ?? "package.mo";
    if (!detectedLangs.includes("modelica")) detectedLangs.push("modelica");
  } else if (ddpEntry) {
    format = "ddp";
    try {
      const ddp = JSON.parse(ddpEntry.content) as Record<string, unknown>;
      const pkgId = typeof ddp["packageId"] === "string" ? ddp["packageId"].split(":").pop() : undefined;
      const ddpTitle = typeof ddp["title"] === "string" ? ddp["title"] : undefined;
      const ddpDesc = typeof ddp["description"] === "string" ? ddp["description"] : undefined;
      const creator =
        ddp["creator"] && typeof ddp["creator"] === "object" ? (ddp["creator"] as Record<string, unknown>) : undefined;
      name = pkgId || ddpTitle || fallbackName;
      version = normalizeToSemver(typeof ddp["version"] === "string" ? ddp["version"] : undefined, fallbackVersion);
      description = ddpDesc || ddpTitle;
      author =
        typeof creator?.["name"] === "string"
          ? creator["name"]
          : typeof creator?.["organization"] === "string"
            ? creator["organization"]
            : undefined;
    } catch {
      // ignore
    }
  } else if (aasEntry) {
    format = "aasx";
    try {
      const aas = JSON.parse(aasEntry.content) as Record<string, unknown>;
      const shells = Array.isArray(aas["assetAdministrationShells"]) ? aas["assetAdministrationShells"] : undefined;
      const shell = shells?.[0] && typeof shells[0] === "object" ? (shells[0] as Record<string, unknown>) : undefined;
      name = (typeof shell?.["idShort"] === "string" ? shell["idShort"] : undefined) || fallbackName;
      description = `Industrie 4.0 Asset Administration Shell (${name})`;
    } catch {
      // ignore
    }
  } else if (okhEntry) {
    format = "okh";
    try {
      const okh = JSON.parse(okhEntry.content) as Record<string, unknown>;
      const okhName = typeof okh["name"] === "string" ? okh["name"] : undefined;
      const okhTitle = typeof okh["title"] === "string" ? okh["title"] : undefined;
      const okhDesc = typeof okh["description"] === "string" ? okh["description"] : undefined;
      name = okhName || okhTitle || fallbackName;
      version = normalizeToSemver(typeof okh["version"] === "string" ? okh["version"] : undefined, fallbackVersion);
      description = okhDesc || okhTitle;
      license = typeof okh["license"] === "string" ? okh["license"] : undefined;
    } catch {
      // ignore
    }
  } else if (sspEntry) {
    format = "ssp";
    const ssp = adaptSspSystemStructure(sspEntry.content, fallbackName, fallbackVersion);
    name = ssp.name;
    version = ssp.version;
    description = ssp.description ?? `SSP System Structure (${ssp.name})`;
    author = ssp.author;
    submodels = ssp.submodels;
    main = sspEntry.path;
    if (!detectedLangs.includes("ssp")) detectedLangs.push("ssp");
  } else if (fmuEntry) {
    format = "fmu";
    const fmu = adaptFmuModelDescription(fmuEntry.content, fallbackName, fallbackVersion);
    name = fmu.name;
    version = fmu.version;
    description = fmu.description ?? `FMI ${fmu.fmiVersion ?? "2.0"} Functional Mock-up Unit (${fmu.name})`;
    license = fmu.license;
    author = fmu.author;
    main = fmuEntry.path;
  } else if (omexEntry && /omexManifest/i.test(omexEntry.content)) {
    format = "omex";
    const sbmlEntry = findShallowest((b) => b.endsWith(".sbml") || b.endsWith(".xml"));
    const modelNameMatch = sbmlEntry?.content.match(/<model\b[^>]*\b(?:name|id)\s*=\s*"([^"]+)"/i);
    name = modelNameMatch?.[1] || fallbackName;
    description = `COMBINE Systems Biology Archive (${name})`;
    main = sbmlEntry?.path ?? omexEntry.path;
    if (!detectedLangs.includes("sbml")) detectedLangs.push("sbml");
  } else if (reqifEntry) {
    format = "reqifz";
    const titleMatch = reqifEntry.content.match(/<TITLE\b[^>]*>([^<]*)<\/TITLE>/i);
    const commentMatch = reqifEntry.content.match(/<COMMENT\b[^>]*>([^<]*)<\/COMMENT>/i);
    name = titleMatch?.[1]?.trim().replace(/\s+/g, "-") || fallbackName;
    description = commentMatch?.[1]?.trim() || titleMatch?.[1]?.trim() || `OMG ReqIF Requirements Package (${name})`;
    main = reqifEntry.path;
    if (!detectedLangs.includes("reqif")) detectedLangs.push("reqif");
  } else if (slxEntry) {
    format = "slx";
    const coreProps = findShallowest((_b, p) => p.endsWith("metadata/coreProperties.xml"));
    const titleMatch = coreProps?.content.match(/<dc:title\b[^>]*>([^<]*)<\/dc:title>/i);
    const creatorMatch = coreProps?.content.match(/<dc:creator\b[^>]*>([^<]*)<\/dc:creator>/i);
    const verMatch = slxEntry.content.match(/<P\s+Name="ModelVersionFormat">([^<]+)<\/P>/i);
    name = titleMatch?.[1]?.trim() || fallbackName;
    version = normalizeToSemver(verMatch?.[1]?.replace(/[^0-9.]/g, ""), fallbackVersion);
    author = creatorMatch?.[1]?.trim();
    description = `Simulink Block Diagram Model (${name})`;
    main = slxEntry.path;
    if (!detectedLangs.includes("simulink")) detectedLangs.push("simulink");
  } else if (rosEntry && /<package\b/i.test(rosEntry.content)) {
    format = "ros";
    const ros = adaptRosOrGazeboXml(rosEntry.content, fallbackName, fallbackVersion);
    name = ros.name;
    version = ros.version;
    description = ros.description;
    license = ros.license;
    author = ros.author;
    dependencies = ros.dependencies;
    main = rosEntry.path;
    if (!detectedLangs.includes("urdf")) detectedLangs.push("urdf");
  } else if (gazeboEntry && /<model\b/i.test(gazeboEntry.content)) {
    format = "gazebo";
    const gaz = adaptRosOrGazeboXml(gazeboEntry.content, fallbackName, fallbackVersion);
    name = gaz.name;
    version = gaz.version;
    description = gaz.description;
    author = gaz.author;
    main = gazeboEntry.path;
    if (!detectedLangs.includes("urdf")) detectedLangs.push("urdf");
  } else if (fpmEntry) {
    format = "fpm";
    const fpm = adaptFpmToml(fpmEntry.content, fallbackName, fallbackVersion);
    name = fpm.name;
    version = fpm.version;
    description = fpm.description;
    license = fpm.license;
    author = fpm.author;
    dependencies = fpm.dependencies;
    main = fpmEntry.path;
    if (!detectedLangs.includes("fortran")) detectedLangs.push("fortran");
  } else if (dataPkgEntry) {
    format = "datapackage";
    try {
      const dp = JSON.parse(dataPkgEntry.content) as Record<string, unknown>;
      const dpName = typeof dp["name"] === "string" ? dp["name"] : undefined;
      const dpDesc = typeof dp["description"] === "string" ? dp["description"] : undefined;
      const dpTitle = typeof dp["title"] === "string" ? dp["title"] : undefined;
      const dpLicenses = Array.isArray(dp["licenses"]) ? dp["licenses"] : undefined;
      const firstLic =
        dpLicenses?.[0] && typeof dpLicenses[0] === "object" ? (dpLicenses[0] as Record<string, unknown>) : undefined;
      const dpContribs = Array.isArray(dp["contributors"]) ? dp["contributors"] : undefined;
      const firstContrib =
        dpContribs?.[0] && typeof dpContribs[0] === "object" ? (dpContribs[0] as Record<string, unknown>) : undefined;
      name = dpName || fallbackName;
      version = normalizeToSemver(typeof dp["version"] === "string" ? dp["version"] : undefined, fallbackVersion);
      profile = typeof dp["profile"] === "string" ? dp["profile"] : "engineering-data-package";
      description = dpDesc || dpTitle;
      author =
        typeof dp["author"] === "string"
          ? dp["author"]
          : typeof firstContrib?.["title"] === "string"
            ? firstContrib["title"]
            : typeof firstContrib?.["name"] === "string"
              ? firstContrib["name"]
              : undefined;
      license =
        typeof firstLic?.["name"] === "string"
          ? firstLic["name"]
          : typeof dp["license"] === "string"
            ? dp["license"]
            : undefined;
      if (dp["dependencies"] && typeof dp["dependencies"] === "object") {
        dependencies = { ...(dp["dependencies"] as Record<string, string>) };
      }
      resources = parseDataPackageResources(dp["resources"]);
      main = dataPkgEntry.path;
      if (!detectedLangs.includes("csv")) detectedLangs.push("csv");
    } catch {
      // ignore
    }
  } else if (pscadEntry) {
    format = "pscad";
    const projMatch = pscadEntry.content.match(/<project\b[^>]*\bname="([^"]+)"/i);
    const descMatch = pscadEntry.content.match(/<param\b[^>]*\bname="description"[^>]*\bvalue="([^"]*)"/i);
    name = projMatch?.[1] || fallbackName;
    description = descMatch?.[1] || `PSCAD EMT Power Systems Workspace (${name})`;
    main = pscadEntry.path;
    if (!detectedLangs.includes("pscad")) detectedLangs.push("pscad");
  } else if (simaEntry) {
    format = "sima";
    name = fallbackName;
    description = `SINTEF Ocean SIMA / RIFLEX / SIMO Marine Package (${name})`;
    main = simaEntry.path;
    if (!detectedLangs.includes("sima")) detectedLangs.push("sima");
  } else if (ipxactEntry && /(?:spirit|ipxact):component/i.test(ipxactEntry.content)) {
    format = "ipxact";
    const doc = parseXmlSync(ipxactEntry.content);
    const root = doc.root;
    const nameEl = root ? findXmlDescendant(root, (e) => matchXmlTag(e, "name")) : undefined;
    const verEl = root ? findXmlDescendant(root, (e) => matchXmlTag(e, "version")) : undefined;
    const descEl = root ? findXmlDescendant(root, (e) => matchXmlTag(e, "description")) : undefined;
    name = nameEl?.text.trim() || fallbackName;
    version = normalizeToSemver(verEl?.text.trim(), fallbackVersion);
    description = descEl?.text.trim();
    main = ipxactEntry.path;
  }

  // Also merge resources from a co-located datapackage.json if package.json/package.mo was primary
  if (resources.length === 0 && dataPkgEntry && format !== "datapackage") {
    try {
      const dp = JSON.parse(dataPkgEntry.content) as Record<string, unknown>;
      resources = parseDataPackageResources(dp["resources"]);
      if (!profile && typeof dp["profile"] === "string") {
        profile = dp["profile"];
      }
    } catch {
      // ignore
    }
  }

  const scope = name.startsWith("@") ? name.split("/")[0] : undefined;
  const idShort = name.startsWith("@") ? (name.split("/")[1] ?? name) : name;

  const canonical: CanonicalWorkspaceManifest = {
    globalAssetId: `urn:modelscript:${name}:${version}`,
    idShort,
    title: description || idShort,
    version,
    scope,
    profile: profile ?? (resources.length > 0 ? "engineering-data-package" : undefined),
    description: description ?? `ModelScript polyglot package (${idShort})`,
    author: author ? { name: author } : undefined,
    license: license ?? "UNLICENSED",
    submodels: submodels.length > 0 ? submodels : undefined,
    resources: resources.length > 0 ? resources : undefined,
    dependencies: Object.keys(dependencies).length > 0 ? dependencies : undefined,
  };

  const packageJson: PackageJsonProjection = {
    name,
    version,
    profile: canonical.profile,
    description: canonical.description,
    main: main ?? allPaths[0] ?? "index.msx",
    author,
    license: canonical.license,
    dependencies: Object.keys(dependencies).length > 0 ? dependencies : undefined,
    resources: resources.length > 0 ? resources : undefined,
    modelscript: {
      globalAssetId: canonical.globalAssetId,
      profile: canonical.profile,
      submodels: submodels.length > 0 ? submodels.map((s) => s.idShort) : undefined,
      languages: detectedLangs,
      nativeFormat: format,
      resourcesCount: resources.length > 0 ? resources.length : undefined,
    },
  };

  return {
    format,
    name,
    version,
    description: canonical.description,
    license: canonical.license,
    author,
    main: packageJson.main,
    dependencies,
    languages: detectedLangs,
    canonical,
    packageJson,
  };
}

/* ============================================================================
 * Minimal Deterministic ZIP Builder & Reader (No Node-only dependencies)
 * ============================================================================ */

export function buildDeterministicZip(entries: { path: string; data: Uint8Array }[]): Uint8Array {
  const sorted = [...entries].sort((a, b) => a.path.localeCompare(b.path));
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of sorted) {
    const nameBytes = new TextEncoder().encode(entry.path.replace(/\\/g, "/"));
    const uncompressed = entry.data;
    const compressed = deflateRaw(uncompressed);
    const crc = crc32(uncompressed);

    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0, true);
    lv.setUint16(8, 8, true); // DEFLATE
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0x21, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, compressed.length, true);
    lv.setUint32(22, uncompressed.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    localHeader.set(nameBytes, 30);

    localParts.push(localHeader, compressed);

    const cdHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cdHeader.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0, true);
    cv.setUint16(10, 8, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0x21, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, compressed.length, true);
    cv.setUint32(24, uncompressed.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    cdHeader.set(nameBytes, 46);
    cdParts.push(cdHeader);

    offset += localHeader.length + compressed.length;
  }

  const cdSize = cdParts.reduce((s, p) => s + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, sorted.length, true);
  ev.setUint16(10, sorted.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const totalLen = offset + cdSize + 22;
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const p of localParts) {
    out.set(p, pos);
    pos += p.length;
  }
  for (const p of cdParts) {
    out.set(p, pos);
    pos += p.length;
  }
  out.set(eocd, pos);
  return out;
}

export function readZipTextEntries(
  zipData: Uint8Array,
  maxEntryBytes: number = 2 * 1024 * 1024,
): {
  allFiles: string[];
  textFiles: Map<string, string>;
} {
  const allFiles: string[] = [];
  const textFiles = new Map<string, string>();

  let eocdOffset = -1;
  for (let i = zipData.length - 22; i >= 0; i--) {
    if (zipData[i] === 0x50 && zipData[i + 1] === 0x4b && zipData[i + 2] === 0x05 && zipData[i + 3] === 0x06) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) return { allFiles, textFiles };

  const view = new DataView(zipData.buffer, zipData.byteOffset, zipData.byteLength);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdEnd = cdOffset + cdSize;

  let pos = cdOffset;
  while (pos < cdEnd && pos + 46 <= zipData.byteLength) {
    if (view.getUint32(pos, true) !== 0x02014b50) break;
    const compressionMethod = view.getUint16(pos + 10, true);
    const compressedSize = view.getUint32(pos + 20, true);
    const uncompressedSize = view.getUint32(pos + 24, true);
    const fileNameLength = view.getUint16(pos + 28, true);
    const extraLength = view.getUint16(pos + 30, true);
    const commentLength = view.getUint16(pos + 32, true);
    const localHeaderOffset = view.getUint32(pos + 42, true);
    const fileName = new TextDecoder().decode(zipData.subarray(pos + 46, pos + 46 + fileNameLength));

    if (!fileName.endsWith("/")) {
      allFiles.push(fileName);
      if (uncompressedSize <= maxEntryBytes && localHeaderOffset + 30 <= zipData.byteLength) {
        if (view.getUint32(localHeaderOffset, true) === 0x04034b50) {
          const localNameLen = view.getUint16(localHeaderOffset + 26, true);
          const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
          const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
          if (dataStart + compressedSize <= zipData.byteLength) {
            try {
              let raw: Uint8Array | null = null;
              if (compressionMethod === 0) {
                raw = zipData.subarray(dataStart, dataStart + compressedSize);
              } else if (compressionMethod === 8) {
                raw = inflateRaw(zipData.subarray(dataStart, dataStart + compressedSize));
              }
              if (raw) {
                textFiles.set(fileName, new TextDecoder().decode(raw));
              }
            } catch {
              // ignore binary / corrupt entry
            }
          }
        }
      }
    }

    pos += 46 + fileNameLength + extraLength + commentLength;
  }

  return { allFiles, textFiles };
}
