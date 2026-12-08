// SPDX-License-Identifier: AGPL-3.0-or-later

import type { CorePluginsOptions } from "./core-plugin-helpers.js";
import { globalLanguageRegistry } from "./LanguageRegistry.js";

export type { CorePluginsOptions };

export const CORE_LANGUAGE_IDS: ReadonlySet<string> = new Set([
  "modelica",
  "sysml",
  "sysml2",
  "step",
  "owl2",
  "csv",
  "las",
  "scad",
  "modelscript",
]);

export const CORE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".mo",
  ".mos",
  ".msim",
  ".sysml",
  ".sysml2",
  ".kerml",
  ".stp",
  ".step",
  ".p21",
  ".owl",
  ".owl2",
  ".ofn",
  ".omn",
  ".ttl",
  ".fss",
  ".owx",
  ".csv",
  ".tsv",
  ".las",
  ".scad",
  ".modelscript",
  ".msx",
]);

/**
 * Lightweight static routing table of all 96 heritage 1940s–1990s engineering
 * language & data-format IDs handled by `./heritage-plugins.js`.
 */
export const HERITAGE_LANGUAGE_IDS: ReadonlySet<string> = new Set([
  "acsl",
  "csmp",
  "dynamo",
  "esl",
  "gpss",
  "simscript",
  "slam",
  "vhdl",
  "verilog",
  "lustre",
  "esterel",
  "sdl",
  "edif",
  "gdsii",
  "cif",
  "gerber",
  "mcnp",
  "melcor",
  "scale",
  "sinda",
  "trasys",
  "nec2",
  "datcom",
  "cea",
  "gams",
  "mps",
  "cplex-lp",
  "iges",
  "dxf",
  "gcode",
  "apt",
  "lsdyna",
  "apdl",
  "plot3d",
  "trnsys",
  "doe2",
  "chemkin",
  "molfile",
  "gaussian",
  "ieee-cdf",
  "hec1",
  "hec2",
  "segy",
  "fits",
  "netcdf",
  "nasa-cdf",
  "grib",
  "bufr",
  "usgs-dem",
  "hdf4",
  "arinc429",
  "nmea0183",
  "rinex",
  "irig106",
  "endf6",
  "jcamp-dx",
  "iucr-cif",
  "stl",
  "obj",
  "ihex",
  "srec",
  "jedec",
  "asn1",
  "simula67",
  "mimic",
  "ascend",
  "omola",
  "bondgraph",
  "gasp4",
  "matlab",
  "ada",
  "algol60",
  "apl",
  "forth",
  "idl",
  "plankalkul",
  "lisp",
  "tle",
  "spice-kernels",
  "avl",
  "origen",
  "pds3",
  "palasm",
  "blif",
  "sdf",
  "lef-def",
  "excellon",
  "hpgl",
  "scpi",
  "strudl",
  "sap",
  "vtk",
  "csound",
  "zemax",
  "gamess",
  "fasta",
]);

/**
 * Unambiguous file extensions handled exclusively by `./heritage-plugins.js`.
 */
export const HERITAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".csl",
  ".acsl",
  ".csmp",
  ".cssl",
  ".dyn",
  ".dy",
  ".esl",
  ".gps",
  ".gpss",
  ".simscript",
  ".slam",
  ".slm",
  ".vhd",
  ".vhdl",
  ".v",
  ".vh",
  ".lus",
  ".ec",
  ".strl",
  ".sdl",
  ".pr",
  ".edf",
  ".edif",
  ".edn",
  ".gds",
  ".gdsii",
  ".gdt",
  ".gbr",
  ".ger",
  ".gtl",
  ".gbl",
  ".mcnp",
  ".mel",
  ".melcor",
  ".scale",
  ".sin",
  ".sinda",
  ".tra",
  ".trasys",
  ".nec",
  ".dcm",
  ".datcom",
  ".cea",
  ".gms",
  ".qps",
  ".lp",
  ".ltx",
  ".lindo",
  ".igs",
  ".iges",
  ".dxf",
  ".gcode",
  ".nc",
  ".ngc",
  ".tap",
  ".apt",
  ".aptsource",
  ".cls",
  ".k",
  ".apdl",
  ".mac",
  ".ans",
  ".xyz",
  ".p3d",
  ".q",
  ".dck",
  ".trd",
  ".bdl",
  ".ck",
  ".therm",
  ".mol",
  ".gjf",
  ".com",
  ".cdf",
  ".ipf",
  ".hc1",
  ".hec1",
  ".hc2",
  ".hec2",
  ".sgy",
  ".segy",
  ".fits",
  ".fit",
  ".fts",
  ".cdl",
  ".skt",
  ".grb",
  ".grib",
  ".grib1",
  ".bufr",
  ".bfr",
  ".dem",
  ".hdf",
  ".h4",
  ".hdf4",
  ".eos",
  ".a429",
  ".arinc429",
  ".nmea",
  ".nma",
  ".obs",
  ".nav",
  ".rnx",
  ".tmats",
  ".tmt",
  ".irig106",
  ".endf",
  ".endf6",
  ".pendf",
  ".jdx",
  ".dx",
  ".jcm",
  ".mcif",
  ".icif",
  ".star",
  ".stl",
  ".obj",
  ".mtl",
  ".hex",
  ".ihx",
  ".ihex",
  ".srec",
  ".s19",
  ".s28",
  ".s37",
  ".jed",
  ".jedec",
  ".asn",
  ".asn1",
  ".sim67",
  ".mim",
  ".mimic",
  ".midas",
  ".a4c",
  ".a4l",
  ".asc",
  ".om",
  ".omola",
  ".bg",
  ".enp",
  ".enport",
  ".gasp",
  ".g4",
  ".adb",
  ".ads",
  ".ada",
  ".alg",
  ".a60",
  ".algol",
  ".apl",
  ".aplf",
  ".dyalog",
  ".fth",
  ".4th",
  ".forth",
  ".fs",
  ".pro",
  ".idl",
  ".pk",
  ".plk",
  ".plankalkul",
  ".lsp",
  ".lisp",
  ".max",
  ".tle",
  ".3le",
  ".tf",
  ".tpc",
  ".tls",
  ".tm",
  ".ti",
  ".tsc",
  ".avl",
  ".mass",
  ".airfoil",
  ".ori",
  ".origen",
  ".o2",
  ".lbl",
  ".pds",
  ".odl",
  ".pal",
  ".abl",
  ".pld",
  ".cupl",
  ".blif",
  ".mv",
  ".sdf3",
  ".lef",
  ".def",
  ".drl",
  ".xln",
  ".exc",
  ".hpgl",
  ".plt",
  ".hpg",
  ".scpi",
  ".gpib",
  ".strudl",
  ".gti",
  ".s2k",
  ".sap",
  ".sap4",
  ".vtk",
  ".orc",
  ".sco",
  ".csd",
  ".zmx",
  ".len",
  ".mop",
  ".zmat",
  ".fastq",
  ".fna",
  ".faa",
]);

export type DomainPluginCluster =
  | "pscad"
  | "psse"
  | "power-electronics"
  | "fluid-process-nuclear"
  | "multibody-robotics"
  | "aerospace-controls"
  | "cad-continuum"
  | "bio-chem-medical"
  | "systems-scientific"
  | "humanities";

export type LoadablePluginCluster = "heritage" | DomainPluginCluster;

export type LazyPluginCluster = "core" | LoadablePluginCluster | "all";

export const ALL_LOADABLE_CLUSTERS: readonly LoadablePluginCluster[] = [
  "heritage",
  "pscad",
  "psse",
  "power-electronics",
  "fluid-process-nuclear",
  "multibody-robotics",
  "aerospace-controls",
  "cad-continuum",
  "bio-chem-medical",
  "systems-scientific",
  "humanities",
];

/**
 * Lightweight static routing tables mapping each domain cluster
 * to its exact set of language IDs.
 */
export const DOMAIN_CLUSTER_LANGUAGE_IDS: Readonly<Record<DomainPluginCluster, ReadonlySet<string>>> = {
  pscad: new Set(["pscad"]),
  psse: new Set(["psse"]),
  "power-electronics": new Set([
    "cgmes",
    "opendss",
    "powerfactory",
    "pslf",
    "ocpp",
    "openadr",
    "spice",
    "atopile",
    "zener",
    "kicad",
    "verilog-a",
    "ibis",
    "touchstone",
    "optical",
    "ran",
    "fiber",
    "matpower",
    "comtrade",
    "scl",
    "atp",
    "dnp3",
    "oneliner",
    "sel",
    "c37118",
    "cyme",
    "gridlabd",
    "iec104",
    "plscadd",
    "powerworld",
    "pypsa",
    "rtds",
  ]),
  "fluid-process-nuclear": new Set([
    "olga",
    "lps",
    "aspen",
    "eclipse",
    "epanet",
    "swmm",
    "relap5",
    "energyplus",
    "hec-ras",
    "tough",
    "modflow",
    "landgem",
    "hec-hms",
    "waterml",
    "asm",
  ]),
  "multibody-robotics": new Set([
    "adams",
    "simpack",
    "gensys",
    "gtsuite",
    "sima",
    "urdf",
    "opendrive",
    "openscenario",
    "autosar",
    "gtfs",
    "can-dbc",
    "mdf4",
    "mcap",
    "asam-osi",
  ]),
  "aerospace-controls": new Set([
    "simulink",
    "easy5",
    "jsbsim",
    "rocets",
    "ccsds",
    "plcopen",
    "automationml",
    "twentysim",
  ]),
  "cad-continuum": new Set(["qif", "usd", "fea", "cfd", "three-mf", "ifc"]),
  "bio-chem-medical": new Set([
    "sbml",
    "antimony",
    "cantera",
    "smiles",
    "nmtran",
    "mlxtran",
    "nmodl",
    "sbol",
    "bngl",
    "sedml",
    "pdb",
    "genbank",
    "gproms",
    "phreeqc",
    "opensim",
    "dicom-rt",
    "cellml",
    "febio",
    "nifti",
    "topas",
    "igtl",
    "dexpi",
    "batchml",
    "dwsim",
    "thermoml",
    "lammps",
    "gromacs",
    "inchi",
    "pharmml",
    "mmcif",
    "cobra",
    "kappa",
    "autoprotocol",
    "allotrope",
    "physicell",
  ]),
  "systems-scientific": new Set(["ampl", "magicdraw", "ssp", "reqif", "oscal", "sparql", "fortran", "c"]),
  humanities: new Set([
    "tei",
    "bibtex",
    "edtf",
    "conllu",
    "mei",
    "harris-matrix",
    "cidoc-crm",
    "iiif",
    "tagml",
    "cts",
    "ead3",
    "elan",
    "cldf",
    "cqp",
    "humdrum",
    "fountain",
    "lpf",
    "gedcom",
    "eac-cpf",
    "mods",
    "ris",
    "lmnl",
    "textgrid",
    "ontolex",
    "annisql",
    "musicxml",
    "abc",
    "lilypond",
    "citygml",
  ]),
};

/**
 * Unambiguous file extensions handled exclusively by each of the 7 domain clusters.
 */
export const DOMAIN_CLUSTER_EXTENSIONS: Readonly<Record<DomainPluginCluster, ReadonlySet<string>>> = {
  pscad: new Set([".pscx", ".pslx", ".pswx", ".psmx", ".psout"]),
  psse: new Set([".raw", ".dyr", ".con", ".mon", ".sav", ".out"]),
  "power-electronics": new Set([
    ".cgmes",
    ".cim",
    ".rdf",
    ".dss",
    ".pfd",
    ".dz",
    ".dsl",
    ".epc",
    ".dyd",
    ".ocpp",
    ".ocpp.json",
    ".cpo",
    ".evse",
    ".oadr",
    ".oadr.xml",
    ".oadr.json",
    ".oadr.yaml",
    ".cir",
    ".sp",
    ".net",
    ".lib",
    ".ato",
    ".zen",
    ".kicad_pcb",
    ".kicad_sch",
    ".kicad_sym",
    ".kicad_mod",
    ".va",
    ".vams",
    ".ibs",
    ".s1p",
    ".s2p",
    ".s3p",
    ".s4p",
    ".s5p",
    ".s6p",
    ".s7p",
    ".s8p",
    ".s9p",
    ".s10p",
    ".s12p",
    ".s16p",
    ".s24p",
    ".s32p",
    ".ts2",
    ".sor",
    ".openroadm.json",
    ".adf",
    ".nsma",
    ".msi",
    ".planet",
    ".fiber.geojson",
    ".osp.json",
    ".matpower",
    ".cff",
    ".scd",
    ".cid",
    ".icd",
    ".iid",
    ".scl",
    ".atp",
    ".dnp3",
    ".olx",
    ".dxt",
    ".rcf",
    ".rdb",
    ".sel",
    ".txt",
    ".c37118",
    ".pmu",
    ".sxst",
    ".cyme",
    ".glm",
    ".iec104",
    ".104",
    ".pol",
    ".loa",
    ".plscadd",
    ".aux",
    ".pypsa",
    ".pypsa.json",
    ".dft",
    ".rtds",
  ]),
  "fluid-process-nuclear": new Set([
    ".genkey",
    ".opi",
    ".olga",
    ".pvt",
    ".tab",
    ".lps",
    ".tgx",
    ".tlx",
    ".tgn",
    ".tln",
    ".psg",
    ".psl",
    ".bkp",
    ".data",
    ".inc",
    ".r5",
    ".idf",
    ".epjson",
    ".g01",
    ".g02",
    ".g03",
    ".rasgeo",
    ".u01",
    ".f01",
    ".prj",
    ".tough",
    ".tgh",
    ".dis",
    ".dis6",
    ".npf",
    ".npf6",
    ".wel",
    ".wel6",
    ".riv",
    ".riv6",
    ".chd",
    ".chd6",
    ".landgem",
    ".lfg",
    ".biogas",
    ".basin",
    ".hms",
    ".met",
    ".control",
    ".waterml",
    ".wml2",
    ".asm",
    ".bsm",
    ".wrrf",
  ]),
  "multibody-robotics": new Set([
    ".adm",
    ".cmd",
    ".acf",
    ".spck",
    ".mbs",
    ".calc",
    ".geom",
    ".trax",
    ".wheel",
    ".ins",
    ".gtm",
    ".gtd",
    ".gtx",
    ".gt",
    ".sima",
    ".sys",
    ".hyd",
    ".urdf",
    ".xacro",
    ".xodr",
    ".xosc",
    ".osc",
    ".arxml",
    ".gtfs",
    ".gtfs.txt",
    ".gtfs-rt",
    ".dbc",
    ".mf4",
    ".mdf",
    ".mcap",
    ".osi",
    ".osi.json",
  ]),
  "aerospace-controls": new Set([
    ".slx",
    ".mdl",
    ".ez5",
    ".ezm",
    ".ezd",
    ".eas",
    ".roc",
    ".deck",
    ".ccsds",
    ".oem",
    ".opm",
    ".omm",
    ".xtce",
    ".plcopen",
    ".st",
    ".aml",
    ".amlx",
    ".emx",
    ".emxz",
    ".sid",
  ]),
  "cad-continuum": new Set([
    ".qif",
    ".qif.xml",
    ".qif.json",
    ".usda",
    ".usd",
    ".usdc",
    ".usdz",
    ".fea",
    ".inpt",
    ".bdf",
    ".cfd",
    ".cfgt",
    ".su2",
    ".foam",
    ".3mf",
    ".3mf.model",
    ".ifc",
    ".ifcspf",
  ]),
  "bio-chem-medical": new Set([
    ".sbml",
    ".ant",
    ".cti",
    ".ctml",
    ".smi",
    ".smiles",
    ".ctl",
    ".nmtran",
    ".mlxtran",
    ".nmodl",
    ".sbol",
    ".sbol.xml",
    ".bngl",
    ".sedml",
    ".pdb",
    ".ent",
    ".gb",
    ".gbk",
    ".genbank",
    ".gproms",
    ".pqi",
    ".phreeqc",
    ".osim",
    ".dcm.json",
    ".dicom-rt",
    ".rtplan.json",
    ".rtdose.json",
    ".rtstruct.json",
    ".cellml",
    ".feb",
    ".nii",
    ".nii.json",
    ".topas",
    ".tps",
    ".igtl",
    ".igtl.json",
    ".dexpi",
    ".pid.xml",
    ".batchml",
    ".b2mml.xml",
    ".dwxmz",
    ".dwsim.xml",
    ".thermoml",
    ".tml.xml",
    ".lmp",
    ".lammps",
    ".mdp",
    ".top",
    ".itp",
    ".inchi",
    ".smarts",
    ".smirks",
    ".pharmml",
    ".mmcif",
    ".cobra.json",
    ".escher.json",
    ".cobra",
    ".escher",
    ".ka",
    ".ap.json",
    ".autoprotocol.json",
    ".asm.json",
    ".allotrope.json",
    ".physicell.xml",
    ".multicellds.xml",
  ]),
  "systems-scientific": new Set([
    ".ampl",
    ".mdzip",
    ".mdxml",
    ".xmi",
    ".ssv",
    ".ssm",
    ".ssp",
    ".reqif",
    ".reqifz",
    ".oscal",
    ".oscal.json",
    ".oscal.yaml",
    ".oscal.xml",
    ".rq",
    ".sparql",
    ".f",
    ".for",
    ".f77",
    ".f90",
    ".f95",
    ".f03",
    ".f08",
    ".c",
    ".h",
  ]),
  humanities: new Set([
    ".tei",
    ".epidoc.xml",
    ".bib",
    ".edtf",
    ".conllu",
    ".mei",
    ".hm",
    ".harris",
    ".crm",
    ".cidoc",
    ".iiif.json",
    ".iiif",
    ".tagml",
    ".cex",
    ".ead",
    ".ead3.xml",
    ".eaf",
    ".cldf.json",
    ".cqp",
    ".krn",
    ".fountain",
    ".lpf.json",
    ".ged",
    ".gedcom",
    ".eac-cpf.xml",
    ".mods",
    ".mods.xml",
    ".ris",
    ".lmnl",
    ".textgrid",
    ".ontolex",
    ".lemon",
    ".aql",
    ".annis",
    ".musicxml",
    ".mxl.xml",
    ".abc",
    ".ly",
    ".gml",
    ".citygml",
  ]),
};

/**
 * Extensions shared across multiple clusters (disambiguated via content sniffing
 * in `LanguageRegistry.getPluginForUri`). Opening one of these extensions loads
 * only the matching clusters listed here.
 */
export const AMBIGUOUS_EXTENSION_CLUSTERS: Readonly<Record<string, readonly LoadablePluginCluster[]>> = {
  ".i": ["heritage", "fluid-process-nuclear"],
  ".key": ["heritage", "fluid-process-nuclear"],
  ".m": ["heritage", "power-electronics"],
  ".sdf": ["heritage", "multibody-robotics"],
  ".seq": ["heritage", "psse"],
  ".sim": ["heritage", "multibody-robotics"],
  ".fasta": ["heritage", "bio-chem-medical"],
  ".fa": ["heritage", "bio-chem-medical"],
  ".cif": ["heritage", "bio-chem-medical"],
  ".in": ["fluid-process-nuclear", "bio-chem-medical"],
  ".inp": ["cad-continuum", "fluid-process-nuclear", "multibody-robotics"],
  ".dat": ["cad-continuum", "fluid-process-nuclear", "power-electronics", "systems-scientific"],
  ".cfg": ["cad-continuum", "power-electronics"],
  ".sub": ["psse", "power-electronics", "multibody-robotics"],
  ".mod": ["systems-scientific", "bio-chem-medical"],
  ".mps": ["heritage", "systems-scientific"],
  ".run": ["heritage", "multibody-robotics", "systems-scientific"],
  ".ssd": ["systems-scientific", "power-electronics"],
  ".xml": [
    "aerospace-controls",
    "bio-chem-medical",
    "fluid-process-nuclear",
    "multibody-robotics",
    "power-electronics",
  ],
  ".json": ["fluid-process-nuclear", "power-electronics"],
};

export const AMBIGUOUS_SHARED_EXTENSIONS: ReadonlySet<string> = new Set(Object.keys(AMBIGUOUS_EXTENSION_CLUSTERS));

const LANGUAGE_ID_TO_CLUSTER: ReadonlyMap<string, LoadablePluginCluster> = (() => {
  const map = new Map<string, LoadablePluginCluster>();
  for (const id of HERITAGE_LANGUAGE_IDS) {
    map.set(id, "heritage");
  }
  for (const [cluster, ids] of Object.entries(DOMAIN_CLUSTER_LANGUAGE_IDS) as Array<
    [DomainPluginCluster, ReadonlySet<string>]
  >) {
    for (const id of ids) {
      map.set(id, cluster);
    }
  }
  return map;
})();

const EXTENSION_TO_CLUSTER: ReadonlyMap<string, LoadablePluginCluster> = (() => {
  const map = new Map<string, LoadablePluginCluster>();
  for (const ext of HERITAGE_EXTENSIONS) {
    map.set(ext, "heritage");
  }
  for (const [cluster, exts] of Object.entries(DOMAIN_CLUSTER_EXTENSIONS) as Array<
    [DomainPluginCluster, ReadonlySet<string>]
  >) {
    for (const ext of exts) {
      map.set(ext, cluster);
    }
  }
  return map;
})();

export type LazyClusterLoaders = Record<LoadablePluginCluster, (options: CorePluginsOptions) => Promise<void>>;

function isMissingOptionalModuleError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") return true;
  const msg = (err as { message?: unknown }).message;
  return typeof msg === "string" && (msg.includes("Cannot find package") || msg.includes("Cannot find module"));
}

async function loadOptionalCluster(
  cluster: LoadablePluginCluster,
  options: CorePluginsOptions,
  loader: () => Promise<void>,
): Promise<void> {
  try {
    await loader();
  } catch (err) {
    if (isMissingOptionalModuleError(err)) {
      options.connection?.console.info(
        `[lsp] Optional language packages for cluster '${cluster}' are not installed; skipping.`,
      );
      return;
    }
    throw err;
  }
}

const DEFAULT_CLUSTER_LOADERS: LazyClusterLoaders = {
  heritage: async (options: CorePluginsOptions) =>
    loadOptionalCluster("heritage", options, async () => {
      const { registerHeritageLanguagePlugins } = await import("./heritage-plugins.js");
      registerHeritageLanguagePlugins(undefined, options.workspaceManager);
      options.connection?.console.info("[lsp] Heritage language plugins registered.");
    }),
  pscad: async (options: CorePluginsOptions) =>
    loadOptionalCluster("pscad", options, async () => {
      const { registerPscadPlugin } = await import("./clusters/pscad-plugin.js");
      registerPscadPlugin(options.workspaceManager);
      options.connection?.console.info("[lsp] PSCAD language plugin registered.");
    }),
  psse: async (options: CorePluginsOptions) =>
    loadOptionalCluster("psse", options, async () => {
      const { registerPssePlugin } = await import("./clusters/psse-plugin.js");
      registerPssePlugin(options.workspaceManager);
      options.connection?.console.info("[lsp] PSS/E language plugin registered.");
    }),
  "power-electronics": async (options: CorePluginsOptions) =>
    loadOptionalCluster("power-electronics", options, async () => {
      const { registerPowerElectronicsPlugins } = await import("./clusters/power-electronics-plugins.js");
      registerPowerElectronicsPlugins(options.workspaceManager);
      options.connection?.console.info("[lsp] Power & electronics language plugins registered.");
    }),
  "fluid-process-nuclear": async (options: CorePluginsOptions) =>
    loadOptionalCluster("fluid-process-nuclear", options, async () => {
      const { registerFluidProcessNuclearPlugins } = await import("./clusters/fluid-process-nuclear-plugins.js");
      registerFluidProcessNuclearPlugins(options.workspaceManager);
      options.connection?.console.info("[lsp] Fluid, process & nuclear language plugins registered.");
    }),
  "multibody-robotics": async (options: CorePluginsOptions) =>
    loadOptionalCluster("multibody-robotics", options, async () => {
      const { registerMultibodyRoboticsPlugins } = await import("./clusters/multibody-robotics-plugins.js");
      registerMultibodyRoboticsPlugins(options.workspaceManager);
      options.connection?.console.info("[lsp] Multibody & robotics language plugins registered.");
    }),
  "aerospace-controls": async (options: CorePluginsOptions) =>
    loadOptionalCluster("aerospace-controls", options, async () => {
      const { registerAerospaceControlsPlugins } = await import("./clusters/aerospace-controls-plugins.js");
      registerAerospaceControlsPlugins(options.workspaceManager);
      options.connection?.console.info("[lsp] Aerospace & controls language plugins registered.");
    }),
  "cad-continuum": async (options: CorePluginsOptions) =>
    loadOptionalCluster("cad-continuum", options, async () => {
      const { registerCadContinuumPlugins } = await import("./clusters/cad-continuum-plugins.js");
      registerCadContinuumPlugins(options.workspaceManager);
      options.connection?.console.info("[lsp] CAD & continuum physics language plugins registered.");
    }),
  "bio-chem-medical": async (options: CorePluginsOptions) =>
    loadOptionalCluster("bio-chem-medical", options, async () => {
      const { registerBioChemMedicalPlugins } = await import("./clusters/bio-chem-medical-plugins.js");
      registerBioChemMedicalPlugins(options.workspaceManager);
      options.connection?.console.info("[lsp] Bio, chemistry & medical language plugins registered.");
    }),
  "systems-scientific": async (options: CorePluginsOptions) =>
    loadOptionalCluster("systems-scientific", options, async () => {
      const { registerSystemsScientificPlugins } = await import("./clusters/systems-scientific-plugins.js");
      registerSystemsScientificPlugins(options.workspaceManager);
      options.connection?.console.info("[lsp] Systems & scientific language plugins registered.");
    }),
  humanities: async (options: CorePluginsOptions) =>
    loadOptionalCluster("humanities", options, async () => {
      const { registerHumanitiesPlugins } = await import("./clusters/humanities-plugins.js");
      registerHumanitiesPlugins(options.workspaceManager);
      options.connection?.console.info("[lsp] Digital humanities & cultural heritage language plugins registered.");
    }),
};

let activeClusterLoaders: LazyClusterLoaders = DEFAULT_CLUSTER_LOADERS;
const lazyClusterPromises = new Map<LoadablePluginCluster, Promise<void>>();
const coreSubPluginPromises = new Map<string, Promise<void>>();

const CORE_EXT_TO_SUBPLUGIN: Readonly<Record<string, string>> = {
  ".sysml": "sysml2",
  ".sysml2": "sysml2",
  ".kerml": "sysml2",
  ".step": "step",
  ".stp": "step",
  ".p21": "step",
  ".owl": "owl2",
  ".owl2": "owl2",
  ".ofn": "owl2",
  ".omn": "owl2",
  ".ttl": "owl2",
  ".fss": "owl2",
  ".owx": "owl2",
  ".csv": "csv",
  ".tsv": "csv",
  ".las": "las",
  ".scad": "scad",
  ".modelscript": "modelscript",
  ".msx": "modelscript",
};

function extractNormalizedExtensions(langIdOrExt: string): string[] {
  const trimmed = langIdOrExt.trim().toLowerCase();
  if (!trimmed) return [];
  const clean = trimmed.split(/[?#]/, 1)[0] ?? trimmed;
  const lastSlash = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  const base = lastSlash >= 0 ? clean.slice(lastSlash + 1) : clean;
  const lastDot = base.lastIndexOf(".");
  if (lastDot < 0) return [];
  const singleExt = base.slice(lastDot);
  const prevDot = lastDot > 0 ? base.lastIndexOf(".", lastDot - 1) : -1;
  if (prevDot >= 0) {
    const compoundExt = base.slice(prevDot);
    return [compoundExt, singleExt];
  }
  return [singleExt];
}

function resolveCoreSubPluginKeys(langIdOrExt: string): string[] {
  const norm = langIdOrExt.trim().toLowerCase();
  if (!norm || norm === "modelica") return [];
  if (norm === "__all__" || norm === "all") {
    return ["sysml2", "step", "owl2", "scad", "csv", "las", "modelscript"];
  }
  if (norm === "sysml" || norm === "sysml2") return ["sysml2"];
  if (
    norm === "step" ||
    norm === "owl2" ||
    norm === "scad" ||
    norm === "csv" ||
    norm === "las" ||
    norm === "modelscript"
  ) {
    return [norm];
  }
  for (const ext of extractNormalizedExtensions(norm)) {
    const hit = CORE_EXT_TO_SUBPLUGIN[ext];
    if (hit) return [hit];
  }
  return [];
}

async function loadCoreSubPlugin(key: string, options: CorePluginsOptions): Promise<void> {
  if (globalLanguageRegistry.getPluginById(key)) return;
  const existing = coreSubPluginPromises.get(key);
  if (existing) {
    return existing;
  }
  const promise = (async () => {
    switch (key) {
      case "sysml2": {
        const { registerSysml2CorePlugin } = await import("./subplugins/sysml2.js");
        registerSysml2CorePlugin(options);
        break;
      }
      case "step": {
        const { registerStepCorePlugin } = await import("./subplugins/step.js");
        registerStepCorePlugin(options);
        break;
      }
      case "owl2": {
        const { registerOwl2CorePlugin } = await import("./subplugins/owl2.js");
        registerOwl2CorePlugin(options);
        break;
      }
      case "scad": {
        const { registerScadCorePlugin } = await import("./subplugins/scad.js");
        registerScadCorePlugin(options);
        break;
      }
      case "csv": {
        const { registerCsvCorePlugin } = await import("./subplugins/csv.js");
        registerCsvCorePlugin(options);
        break;
      }
      case "las": {
        const { registerLasCorePlugin } = await import("./subplugins/las.js");
        registerLasCorePlugin(options);
        break;
      }
      case "modelscript": {
        const { registerModelscriptCorePlugin } = await import("./subplugins/modelscript.js");
        registerModelscriptCorePlugin(options);
        break;
      }
    }
  })().catch((err) => {
    coreSubPluginPromises.delete(key);
    throw err;
  });
  coreSubPluginPromises.set(key, promise);
  return promise;
}

/**
 * Lazily loads non-Modelica core sub-plugins (SysML v2, STEP, OWL2, SCAD, CSV, LAS, ModelScript)
 * on demand in browser mode so initial worker boot does not parse ~7 MB of unused language code.
 */
export async function ensureCoreSubPluginLoaded(langIdOrExt: string, options: CorePluginsOptions): Promise<void> {
  const keys = resolveCoreSubPluginKeys(langIdOrExt);
  if (keys.length === 0) return;
  if (keys.length === 1) {
    await loadCoreSubPlugin(keys[0]!, options);
    return;
  }
  await Promise.all(keys.map((k) => loadCoreSubPlugin(k, options)));
}

export function resolveLazyPluginClusters(langIdOrExt: string): readonly LoadablePluginCluster[] {
  const norm = langIdOrExt.trim().toLowerCase();
  if (!norm) return [];
  if (norm === "__all__" || norm === "all") {
    return ALL_LOADABLE_CLUSTERS;
  }
  if (CORE_LANGUAGE_IDS.has(norm)) {
    return [];
  }
  const directCluster = LANGUAGE_ID_TO_CLUSTER.get(norm);
  if (directCluster) {
    return [directCluster];
  }
  const exts = extractNormalizedExtensions(norm);
  for (const ext of exts) {
    if (CORE_EXTENSIONS.has(ext)) {
      return [];
    }
    const exactCluster = EXTENSION_TO_CLUSTER.get(ext);
    if (exactCluster) {
      return [exactCluster];
    }
    const ambiguous = AMBIGUOUS_EXTENSION_CLUSTERS[ext];
    if (ambiguous) {
      return ambiguous;
    }
  }
  return ALL_LOADABLE_CLUSTERS;
}

export function resolveLazyPluginCluster(langIdOrExt: string): LazyPluginCluster {
  const clusters = resolveLazyPluginClusters(langIdOrExt);
  if (clusters.length === 0) return "core";
  if (clusters.length === 1) return clusters[0]!;
  return "all";
}

export function setLazyClusterLoadersForTest(loaders: Partial<LazyClusterLoaders> | null): void {
  activeClusterLoaders = loaders ? { ...DEFAULT_CLUSTER_LOADERS, ...loaders } : DEFAULT_CLUSTER_LOADERS;
  lazyClusterPromises.clear();
}

export function resetLazyPluginLoaderStateForTest(): void {
  lazyClusterPromises.clear();
  coreSubPluginPromises.clear();
}

function ensureClusterLoaded(cluster: LoadablePluginCluster, options: CorePluginsOptions): Promise<void> {
  const existing = lazyClusterPromises.get(cluster);
  if (existing) {
    return existing;
  }
  const promise = activeClusterLoaders[cluster](options).catch((err: unknown) => {
    lazyClusterPromises.delete(cluster);
    throw err;
  });
  lazyClusterPromises.set(cluster, promise);
  return promise;
}

export async function ensureLazyLanguagePluginLoaded(langIdOrExt: string, options: CorePluginsOptions): Promise<void> {
  await ensureCoreSubPluginLoaded(langIdOrExt, options);
  const clusters = resolveLazyPluginClusters(langIdOrExt);
  if (clusters.length === 0) {
    return;
  }

  if (clusters.length === 1) {
    const norm = langIdOrExt.trim().toLowerCase();
    if (globalLanguageRegistry.getPluginById(norm)) {
      return;
    }
    await ensureClusterLoaded(clusters[0]!, options);
    return;
  }

  await Promise.all(clusters.map((cluster) => ensureClusterLoaded(cluster, options)));
}
