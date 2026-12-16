// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ActionExecutionContext, LanguageAction } from "@modelscript/dsl";
import { DAEBuilder } from "@modelscript/runtime";
import type { LspContext } from "../lsp-context.js";
import { globalLanguageRegistry, type LanguagePlugin } from "../registry/LanguageRegistry.js";
import { ensureLazyLanguagePluginLoaded } from "../registry/lazy-clusters.js";
import { detectPolyglotLanguage } from "../utils/polyglot-detector.js";

export interface PolyglotSimParams {
  uri: string;
  className?: string | undefined;
  startTime?: number | undefined;
  stopTime?: number | undefined;
  interval?: number | undefined;
  numberOfIntervals?: number | undefined;
  solver?: string | undefined;
  parameterOverrides?: Record<string, number> | undefined;
}

export interface PolyglotSimResult {
  t: number[];
  y: number[][];
  states: string[];
  parameters?:
    | Array<{
        name: string;
        type: "real" | "integer" | "boolean" | "enumeration";
        defaultValue: number;
        min?: number | undefined;
        max?: number | undefined;
        step: number;
        unit?: string | undefined;
        description?: string | undefined;
      }>
    | undefined;
  variableMetadata?: Record<string, { unit?: string | undefined; description?: string | undefined }> | undefined;
  experiment?:
    | {
        startTime?: number | undefined;
        stopTime?: number | undefined;
        interval?: number | undefined;
        tolerance?: number | undefined;
      }
    | undefined;
  error?: string | undefined;
  telemetry?: { executionTimeMs: number; stepCount: number } | undefined;
  simulationReport?: unknown | undefined;
}

export type PolyglotDispatchOutcome =
  | { handled: false }
  | {
      handled: true;
      arena: DAEBuilder;
      modelName: string;
      slug: string;
      fallbackResult?: PolyglotSimResult | undefined;
    }
  | { handled: true; result: PolyglotSimResult; slug: string };

type ModuleLoader = () => Promise<Record<string, unknown>>;

/**
 * Static lazy module loaders for all 250 non-Modelica language packages.
 * Uses literal dynamic import specifiers so Vite / esbuild browser bundles can code-split cleanly.
 */
export const POLYGLOT_SIM_MODULE_LOADERS: Record<string, ModuleLoader> = {
  a2l: () => import("@modelscript/a2l") as Promise<Record<string, unknown>>,
  abc: () => import("@modelscript/abc") as Promise<Record<string, unknown>>,
  acsl: () => import("@modelscript/acsl") as Promise<Record<string, unknown>>,
  ada: () => import("@modelscript/ada") as Promise<Record<string, unknown>>,
  adams: () => import("@modelscript/adams") as Promise<Record<string, unknown>>,
  algol60: () => import("@modelscript/algol60") as Promise<Record<string, unknown>>,
  allotrope: () => import("@modelscript/allotrope") as Promise<Record<string, unknown>>,
  ampl: () => import("@modelscript/ampl") as Promise<Record<string, unknown>>,
  annisql: () => import("@modelscript/annisql") as Promise<Record<string, unknown>>,
  antimony: () => import("@modelscript/antimony") as Promise<Record<string, unknown>>,
  apdl: () => import("@modelscript/apdl") as Promise<Record<string, unknown>>,
  apl: () => import("@modelscript/apl") as Promise<Record<string, unknown>>,
  apt: () => import("@modelscript/apt") as Promise<Record<string, unknown>>,
  arinc429: () => import("@modelscript/arinc429") as Promise<Record<string, unknown>>,
  "asam-osi": () => import("@modelscript/asam-osi") as Promise<Record<string, unknown>>,
  ascend: () => import("@modelscript/ascend") as Promise<Record<string, unknown>>,
  asm: () => import("@modelscript/asm") as Promise<Record<string, unknown>>,
  asn1: () => import("@modelscript/asn1") as Promise<Record<string, unknown>>,
  aspen: () => import("@modelscript/aspen") as Promise<Record<string, unknown>>,
  atopile: () => import("@modelscript/atopile") as Promise<Record<string, unknown>>,
  atp: () => import("@modelscript/atp") as Promise<Record<string, unknown>>,
  automationml: () => import("@modelscript/automationml") as Promise<Record<string, unknown>>,
  autoprotocol: () => import("@modelscript/autoprotocol") as Promise<Record<string, unknown>>,
  autosar: () => import("@modelscript/autosar") as Promise<Record<string, unknown>>,
  avl: () => import("@modelscript/avl") as Promise<Record<string, unknown>>,
  batchml: () => import("@modelscript/batchml") as Promise<Record<string, unknown>>,
  bibtex: () => import("@modelscript/bibtex") as Promise<Record<string, unknown>>,
  blif: () => import("@modelscript/blif") as Promise<Record<string, unknown>>,
  bngl: () => import("@modelscript/bngl") as Promise<Record<string, unknown>>,
  bondgraph: () => import("@modelscript/bondgraph") as Promise<Record<string, unknown>>,
  bufr: () => import("@modelscript/bufr") as Promise<Record<string, unknown>>,
  c: () => import("@modelscript/c") as Promise<Record<string, unknown>>,
  c37118: () => import("@modelscript/c37118") as Promise<Record<string, unknown>>,
  "can-dbc": () => import("@modelscript/can-dbc") as Promise<Record<string, unknown>>,
  cantera: () => import("@modelscript/cantera") as Promise<Record<string, unknown>>,
  ccsds: () => import("@modelscript/ccsds") as Promise<Record<string, unknown>>,
  cea: () => import("@modelscript/cea") as Promise<Record<string, unknown>>,
  cellml: () => import("@modelscript/cellml") as Promise<Record<string, unknown>>,
  cfd: () => import("@modelscript/cfd") as Promise<Record<string, unknown>>,
  cgmes: () => import("@modelscript/cgmes") as Promise<Record<string, unknown>>,
  chemkin: () => import("@modelscript/chemkin") as Promise<Record<string, unknown>>,
  "cidoc-crm": () => import("@modelscript/cidoc-crm") as Promise<Record<string, unknown>>,
  cif: () => import("@modelscript/cif") as Promise<Record<string, unknown>>,
  cmg: () => import("@modelscript/cmg") as Promise<Record<string, unknown>>,
  citygml: () => import("@modelscript/citygml") as Promise<Record<string, unknown>>,
  cldf: () => import("@modelscript/cldf") as Promise<Record<string, unknown>>,
  cobra: () => import("@modelscript/cobra") as Promise<Record<string, unknown>>,
  comtrade: () => import("@modelscript/comtrade") as Promise<Record<string, unknown>>,
  conllu: () => import("@modelscript/conllu") as Promise<Record<string, unknown>>,
  "cplex-lp": () => import("@modelscript/cplex-lp") as Promise<Record<string, unknown>>,
  cqp: () => import("@modelscript/cqp") as Promise<Record<string, unknown>>,
  csmp: () => import("@modelscript/csmp") as Promise<Record<string, unknown>>,
  csound: () => import("@modelscript/csound") as Promise<Record<string, unknown>>,
  csv: () => import("@modelscript/csv") as Promise<Record<string, unknown>>,
  cts: () => import("@modelscript/cts") as Promise<Record<string, unknown>>,
  cyme: () => import("@modelscript/cyme") as Promise<Record<string, unknown>>,
  datcom: () => import("@modelscript/datcom") as Promise<Record<string, unknown>>,
  dexpi: () => import("@modelscript/dexpi") as Promise<Record<string, unknown>>,
  "dicom-rt": () => import("@modelscript/dicom-rt") as Promise<Record<string, unknown>>,
  dnp3: () => import("@modelscript/dnp3") as Promise<Record<string, unknown>>,
  doe2: () => import("@modelscript/doe2") as Promise<Record<string, unknown>>,
  dwsim: () => import("@modelscript/dwsim") as Promise<Record<string, unknown>>,
  dxf: () => import("@modelscript/dxf") as Promise<Record<string, unknown>>,
  dynamo: () => import("@modelscript/dynamo") as Promise<Record<string, unknown>>,
  "eac-cpf": () => import("@modelscript/eac-cpf") as Promise<Record<string, unknown>>,
  ead3: () => import("@modelscript/ead3") as Promise<Record<string, unknown>>,
  easy5: () => import("@modelscript/easy5") as Promise<Record<string, unknown>>,
  eclipse: () => import("@modelscript/eclipse") as Promise<Record<string, unknown>>,
  edif: () => import("@modelscript/edif") as Promise<Record<string, unknown>>,
  edtf: () => import("@modelscript/edtf") as Promise<Record<string, unknown>>,
  elan: () => import("@modelscript/elan") as Promise<Record<string, unknown>>,
  endf6: () => import("@modelscript/endf6") as Promise<Record<string, unknown>>,
  energyplus: () => import("@modelscript/energyplus") as Promise<Record<string, unknown>>,
  epanet: () => import("@modelscript/epanet") as Promise<Record<string, unknown>>,
  esl: () => import("@modelscript/esl") as Promise<Record<string, unknown>>,
  esterel: () => import("@modelscript/esterel") as Promise<Record<string, unknown>>,
  excellon: () => import("@modelscript/excellon") as Promise<Record<string, unknown>>,
  fasta: () => import("@modelscript/fasta") as Promise<Record<string, unknown>>,
  fea: () => import("@modelscript/fea") as Promise<Record<string, unknown>>,
  febio: () => import("@modelscript/febio") as Promise<Record<string, unknown>>,
  fiber: () => import("@modelscript/fiber") as Promise<Record<string, unknown>>,
  fits: () => import("@modelscript/fits") as Promise<Record<string, unknown>>,
  forth: () => import("@modelscript/forth") as Promise<Record<string, unknown>>,
  fortran: () => import("@modelscript/fortran") as Promise<Record<string, unknown>>,
  fountain: () => import("@modelscript/fountain") as Promise<Record<string, unknown>>,
  gamess: () => import("@modelscript/gamess") as Promise<Record<string, unknown>>,
  gams: () => import("@modelscript/gams") as Promise<Record<string, unknown>>,
  gasp4: () => import("@modelscript/gasp4") as Promise<Record<string, unknown>>,
  gaussian: () => import("@modelscript/gaussian") as Promise<Record<string, unknown>>,
  gcode: () => import("@modelscript/gcode") as Promise<Record<string, unknown>>,
  gdsii: () => import("@modelscript/gdsii") as Promise<Record<string, unknown>>,
  gedcom: () => import("@modelscript/gedcom") as Promise<Record<string, unknown>>,
  genbank: () => import("@modelscript/genbank") as Promise<Record<string, unknown>>,
  gensys: () => import("@modelscript/gensys") as Promise<Record<string, unknown>>,
  gerber: () => import("@modelscript/gerber") as Promise<Record<string, unknown>>,
  gproms: () => import("@modelscript/gproms") as Promise<Record<string, unknown>>,
  gpss: () => import("@modelscript/gpss") as Promise<Record<string, unknown>>,
  grib: () => import("@modelscript/grib") as Promise<Record<string, unknown>>,
  gridlabd: () => import("@modelscript/gridlabd") as Promise<Record<string, unknown>>,
  gromacs: () => import("@modelscript/gromacs") as Promise<Record<string, unknown>>,
  gtfs: () => import("@modelscript/gtfs") as Promise<Record<string, unknown>>,
  gtsuite: () => import("@modelscript/gtsuite") as Promise<Record<string, unknown>>,
  "harris-matrix": () => import("@modelscript/harris-matrix") as Promise<Record<string, unknown>>,
  hdf4: () => import("@modelscript/hdf4") as Promise<Record<string, unknown>>,
  "hec-hms": () => import("@modelscript/hec-hms") as Promise<Record<string, unknown>>,
  "hec-ras": () => import("@modelscript/hec-ras") as Promise<Record<string, unknown>>,
  hec1: () => import("@modelscript/hec1") as Promise<Record<string, unknown>>,
  hec2: () => import("@modelscript/hec2") as Promise<Record<string, unknown>>,
  hpgl: () => import("@modelscript/hpgl") as Promise<Record<string, unknown>>,
  humdrum: () => import("@modelscript/humdrum") as Promise<Record<string, unknown>>,
  ibis: () => import("@modelscript/ibis") as Promise<Record<string, unknown>>,
  idl: () => import("@modelscript/idl") as Promise<Record<string, unknown>>,
  iec104: () => import("@modelscript/iec104") as Promise<Record<string, unknown>>,
  "ieee-cdf": () => import("@modelscript/ieee-cdf") as Promise<Record<string, unknown>>,
  ifc: () => import("@modelscript/ifc") as Promise<Record<string, unknown>>,
  iges: () => import("@modelscript/iges") as Promise<Record<string, unknown>>,
  igtl: () => import("@modelscript/igtl") as Promise<Record<string, unknown>>,
  ihex: () => import("@modelscript/ihex") as Promise<Record<string, unknown>>,
  intersect: () => import("@modelscript/intersect") as Promise<Record<string, unknown>>,
  iiif: () => import("@modelscript/iiif") as Promise<Record<string, unknown>>,
  inchi: () => import("@modelscript/inchi") as Promise<Record<string, unknown>>,
  irig106: () => import("@modelscript/irig106") as Promise<Record<string, unknown>>,
  "iucr-cif": () => import("@modelscript/iucr-cif") as Promise<Record<string, unknown>>,
  "jcamp-dx": () => import("@modelscript/jcamp-dx") as Promise<Record<string, unknown>>,
  jedec: () => import("@modelscript/jedec") as Promise<Record<string, unknown>>,
  jsbsim: () => import("@modelscript/jsbsim") as Promise<Record<string, unknown>>,
  kappa: () => import("@modelscript/kappa") as Promise<Record<string, unknown>>,
  kbl: () => import("@modelscript/kbl") as Promise<Record<string, unknown>>,
  kicad: () => import("@modelscript/kicad") as Promise<Record<string, unknown>>,
  lammps: () => import("@modelscript/lammps") as Promise<Record<string, unknown>>,
  landgem: () => import("@modelscript/landgem") as Promise<Record<string, unknown>>,
  las: () => import("@modelscript/las") as Promise<Record<string, unknown>>,
  "lef-def": () => import("@modelscript/lef-def") as Promise<Record<string, unknown>>,
  lilypond: () => import("@modelscript/lilypond") as Promise<Record<string, unknown>>,
  "lin-ldf": () => import("@modelscript/lin-ldf") as Promise<Record<string, unknown>>,
  lisp: () => import("@modelscript/lisp") as Promise<Record<string, unknown>>,
  lmnl: () => import("@modelscript/lmnl") as Promise<Record<string, unknown>>,
  lpf: () => import("@modelscript/lpf") as Promise<Record<string, unknown>>,
  lps: () => import("@modelscript/lps") as Promise<Record<string, unknown>>,
  lsdyna: () => import("@modelscript/lsdyna") as Promise<Record<string, unknown>>,
  lustre: () => import("@modelscript/lustre") as Promise<Record<string, unknown>>,
  magicdraw: () => import("@modelscript/magicdraw") as Promise<Record<string, unknown>>,
  matlab: () => import("@modelscript/matlab") as Promise<Record<string, unknown>>,
  matpower: () => import("@modelscript/matpower") as Promise<Record<string, unknown>>,
  mcap: () => import("@modelscript/mcap") as Promise<Record<string, unknown>>,
  mcnp: () => import("@modelscript/mcnp") as Promise<Record<string, unknown>>,
  mdf4: () => import("@modelscript/mdf4") as Promise<Record<string, unknown>>,
  mei: () => import("@modelscript/mei") as Promise<Record<string, unknown>>,
  melcor: () => import("@modelscript/melcor") as Promise<Record<string, unknown>>,
  mimic: () => import("@modelscript/mimic") as Promise<Record<string, unknown>>,
  mlxtran: () => import("@modelscript/mlxtran") as Promise<Record<string, unknown>>,
  mmcif: () => import("@modelscript/mmcif") as Promise<Record<string, unknown>>,
  modelscript: () => import("@modelscript/modelscript") as Promise<Record<string, unknown>>,
  modflow: () => import("@modelscript/modflow") as Promise<Record<string, unknown>>,
  mods: () => import("@modelscript/mods") as Promise<Record<string, unknown>>,
  molfile: () => import("@modelscript/molfile") as Promise<Record<string, unknown>>,
  mps: () => import("@modelscript/mps") as Promise<Record<string, unknown>>,
  musicxml: () => import("@modelscript/musicxml") as Promise<Record<string, unknown>>,
  "nasa-cdf": () => import("@modelscript/nasa-cdf") as Promise<Record<string, unknown>>,
  nec2: () => import("@modelscript/nec2") as Promise<Record<string, unknown>>,
  netcdf: () => import("@modelscript/netcdf") as Promise<Record<string, unknown>>,
  nexus: () => import("@modelscript/nexus") as Promise<Record<string, unknown>>,
  nifti: () => import("@modelscript/nifti") as Promise<Record<string, unknown>>,
  nmea0183: () => import("@modelscript/nmea0183") as Promise<Record<string, unknown>>,
  nmodl: () => import("@modelscript/nmodl") as Promise<Record<string, unknown>>,
  nmtran: () => import("@modelscript/nmtran") as Promise<Record<string, unknown>>,
  obj: () => import("@modelscript/obj") as Promise<Record<string, unknown>>,
  ocpp: () => import("@modelscript/ocpp") as Promise<Record<string, unknown>>,
  olga: () => import("@modelscript/olga") as Promise<Record<string, unknown>>,
  omola: () => import("@modelscript/omola") as Promise<Record<string, unknown>>,
  oneliner: () => import("@modelscript/oneliner") as Promise<Record<string, unknown>>,
  ontolex: () => import("@modelscript/ontolex") as Promise<Record<string, unknown>>,
  openadr: () => import("@modelscript/openadr") as Promise<Record<string, unknown>>,
  opendrive: () => import("@modelscript/opendrive") as Promise<Record<string, unknown>>,
  opendss: () => import("@modelscript/opendss") as Promise<Record<string, unknown>>,
  openscenario: () => import("@modelscript/openscenario") as Promise<Record<string, unknown>>,
  opensim: () => import("@modelscript/opensim") as Promise<Record<string, unknown>>,
  optical: () => import("@modelscript/optical") as Promise<Record<string, unknown>>,
  origen: () => import("@modelscript/origen") as Promise<Record<string, unknown>>,
  oscal: () => import("@modelscript/oscal") as Promise<Record<string, unknown>>,
  owl2: () => import("@modelscript/owl2") as Promise<Record<string, unknown>>,
  palasm: () => import("@modelscript/palasm") as Promise<Record<string, unknown>>,
  pdb: () => import("@modelscript/pdb") as Promise<Record<string, unknown>>,
  pds3: () => import("@modelscript/pds3") as Promise<Record<string, unknown>>,
  pharmml: () => import("@modelscript/pharmml") as Promise<Record<string, unknown>>,
  phreeqc: () => import("@modelscript/phreeqc") as Promise<Record<string, unknown>>,
  physicell: () => import("@modelscript/physicell") as Promise<Record<string, unknown>>,
  plankalkul: () => import("@modelscript/plankalkul") as Promise<Record<string, unknown>>,
  plcopen: () => import("@modelscript/plcopen") as Promise<Record<string, unknown>>,
  plot3d: () => import("@modelscript/plot3d") as Promise<Record<string, unknown>>,
  plscadd: () => import("@modelscript/plscadd") as Promise<Record<string, unknown>>,
  powerfactory: () => import("@modelscript/powerfactory") as Promise<Record<string, unknown>>,
  powerworld: () => import("@modelscript/powerworld") as Promise<Record<string, unknown>>,
  pscad: () => import("@modelscript/pscad") as Promise<Record<string, unknown>>,
  pslf: () => import("@modelscript/pslf") as Promise<Record<string, unknown>>,
  psse: () => import("@modelscript/psse") as Promise<Record<string, unknown>>,
  pypsa: () => import("@modelscript/pypsa") as Promise<Record<string, unknown>>,
  qif: () => import("@modelscript/qif") as Promise<Record<string, unknown>>,
  ran: () => import("@modelscript/ran") as Promise<Record<string, unknown>>,
  relap5: () => import("@modelscript/relap5") as Promise<Record<string, unknown>>,
  reqif: () => import("@modelscript/reqif") as Promise<Record<string, unknown>>,
  rinex: () => import("@modelscript/rinex") as Promise<Record<string, unknown>>,
  ris: () => import("@modelscript/ris") as Promise<Record<string, unknown>>,
  rocets: () => import("@modelscript/rocets") as Promise<Record<string, unknown>>,
  rtds: () => import("@modelscript/rtds") as Promise<Record<string, unknown>>,
  sap: () => import("@modelscript/sap") as Promise<Record<string, unknown>>,
  sbml: () => import("@modelscript/sbml") as Promise<Record<string, unknown>>,
  sbol: () => import("@modelscript/sbol") as Promise<Record<string, unknown>>,
  scad: () => import("@modelscript/scad") as Promise<Record<string, unknown>>,
  scale: () => import("@modelscript/scale") as Promise<Record<string, unknown>>,
  scl: () => import("@modelscript/scl") as Promise<Record<string, unknown>>,
  scpi: () => import("@modelscript/scpi") as Promise<Record<string, unknown>>,
  sdf: () => import("@modelscript/sdf") as Promise<Record<string, unknown>>,
  sdl: () => import("@modelscript/sdl") as Promise<Record<string, unknown>>,
  sedml: () => import("@modelscript/sedml") as Promise<Record<string, unknown>>,
  segy: () => import("@modelscript/segy") as Promise<Record<string, unknown>>,
  sel: () => import("@modelscript/sel") as Promise<Record<string, unknown>>,
  sima: () => import("@modelscript/sima") as Promise<Record<string, unknown>>,
  simpack: () => import("@modelscript/simpack") as Promise<Record<string, unknown>>,
  simscript: () => import("@modelscript/simscript") as Promise<Record<string, unknown>>,
  simula67: () => import("@modelscript/simula67") as Promise<Record<string, unknown>>,
  simulink: () => import("@modelscript/simulink") as Promise<Record<string, unknown>>,
  sinda: () => import("@modelscript/sinda") as Promise<Record<string, unknown>>,
  slam: () => import("@modelscript/slam") as Promise<Record<string, unknown>>,
  smiles: () => import("@modelscript/smiles") as Promise<Record<string, unknown>>,
  sparql: () => import("@modelscript/sparql") as Promise<Record<string, unknown>>,
  spice: () => import("@modelscript/spice") as Promise<Record<string, unknown>>,
  "spice-kernels": () => import("@modelscript/spice-kernels") as Promise<Record<string, unknown>>,
  srec: () => import("@modelscript/srec") as Promise<Record<string, unknown>>,
  ssp: () => import("@modelscript/ssp") as Promise<Record<string, unknown>>,
  step: () => import("@modelscript/step") as Promise<Record<string, unknown>>,
  stl: () => import("@modelscript/stl") as Promise<Record<string, unknown>>,
  strudl: () => import("@modelscript/strudl") as Promise<Record<string, unknown>>,
  swmm: () => import("@modelscript/swmm") as Promise<Record<string, unknown>>,
  sysml2: () => import("@modelscript/sysml2") as Promise<Record<string, unknown>>,
  tagml: () => import("@modelscript/tagml") as Promise<Record<string, unknown>>,
  tei: () => import("@modelscript/tei") as Promise<Record<string, unknown>>,
  textgrid: () => import("@modelscript/textgrid") as Promise<Record<string, unknown>>,
  thermoml: () => import("@modelscript/thermoml") as Promise<Record<string, unknown>>,
  "three-mf": () => import("@modelscript/three-mf") as Promise<Record<string, unknown>>,
  tle: () => import("@modelscript/tle") as Promise<Record<string, unknown>>,
  tnavigator: () => import("@modelscript/tnavigator") as Promise<Record<string, unknown>>,
  topas: () => import("@modelscript/topas") as Promise<Record<string, unknown>>,
  touchstone: () => import("@modelscript/touchstone") as Promise<Record<string, unknown>>,
  tough: () => import("@modelscript/tough") as Promise<Record<string, unknown>>,
  trasys: () => import("@modelscript/trasys") as Promise<Record<string, unknown>>,
  trnsys: () => import("@modelscript/trnsys") as Promise<Record<string, unknown>>,
  twentysim: () => import("@modelscript/twentysim") as Promise<Record<string, unknown>>,
  urdf: () => import("@modelscript/urdf") as Promise<Record<string, unknown>>,
  usd: () => import("@modelscript/usd") as Promise<Record<string, unknown>>,
  "usgs-dem": () => import("@modelscript/usgs-dem") as Promise<Record<string, unknown>>,
  vec: () => import("@modelscript/vec") as Promise<Record<string, unknown>>,
  verilog: () => import("@modelscript/verilog") as Promise<Record<string, unknown>>,
  "verilog-a": () => import("@modelscript/verilog-a") as Promise<Record<string, unknown>>,
  vhdl: () => import("@modelscript/vhdl") as Promise<Record<string, unknown>>,
  vtk: () => import("@modelscript/vtk") as Promise<Record<string, unknown>>,
  waterml: () => import("@modelscript/waterml") as Promise<Record<string, unknown>>,
  wireviz: () => import("@modelscript/wireviz") as Promise<Record<string, unknown>>,
  zemax: () => import("@modelscript/zemax") as Promise<Record<string, unknown>>,
  zener: () => import("@modelscript/zener") as Promise<Record<string, unknown>>,
};

const GENERIC_LANGUAGE_IDS = new Set(["", "xml", "json", "yaml", "yml", "plaintext", "text", "txt", "ini", "cfg"]);

const NON_SIMULATABLE_FORMAT_DESCRIPTIONS: Record<string, string> = {
  a2l: "ASAM MCD-2 MC / ASAP2 (ECU calibration metadata)",
  abc: "ABC Notation (music notation)",
  annisql: "ANNIS Query Language (corpus linguistics query)",
  bibtex: "BibTeX / BibLaTeX (bibliographic references)",
  "cidoc-crm": "CIDOC-CRM (cultural heritage ontology)",
  cif: "Caltech Intermediate Form (IC mask geometry)",
  citygml: "OGC CityGML (3D urban geospatial model)",
  cldf: "CLDF (cross-linguistic data format)",
  conllu: "CoNLL-U (linguistic dependency treebank)",
  cqp: "CQP (corpus query processor)",
  csv: "CSV (tabular telemetry / parameter data)",
  cts: "CITE / CTS (canonical text services)",
  dxf: "AutoCAD DXF (2D/3D CAD geometry)",
  "eac-cpf": "EAC-CPF (archival authority records)",
  ead3: "EAD3 (encoded archival description)",
  edtf: "ISO 8601-2 EDTF (extended date/time format)",
  elan: "ELAN EAF (linguistic annotation)",
  fountain: "Fountain (screenplay markup)",
  gedcom: "GEDCOM (genealogical data)",
  "harris-matrix": "Harris Matrix (archaeological stratigraphy)",
  humdrum: "Humdrum **kern (musicological score)",
  ifc: "IFC ISO 16739 (3D BIM building geometry)",
  iges: "IGES (3D CAD geometry exchange)",
  iiif: "IIIF Presentation (digital image manifest)",
  kbl: "VDA 4964 / KBL (wiring harness XML)",
  lilypond: "GNU LilyPond (music engraving)",
  "lin-ldf": "LIN Description File (LDF network schedule)",
  lmnl: "LMNL (layered markup and annotation)",
  lpf: "Linked Places Format (historical gazetteer)",
  mei: "MEI XML (music encoding)",
  mods: "LOC MODS XML (bibliographic metadata)",
  musicxml: "MusicXML (sheet music interchange)",
  ontolex: "OntoLex-Lemon (ontology-lexicon)",
  owl2: "OWL 2 (knowledge ontology)",
  reqif: "ReqIF (requirements interchange)",
  ris: "RIS (bibliographic citations)",
  scad: "OpenSCAD (parametric 3D CAD geometry)",
  segy: "SEG-Y (binary seismic trace data)",
  sparql: "SPARQL (RDF graph query)",
  step: "STEP AP214/AP242 (3D B-Rep CAD geometry)",
  tagml: "TAGML (hypergraph text markup)",
  tei: "TEI P5 / EpiDoc (scholarly text encoding)",
  textgrid: "Praat TextGrid (phonetic annotation)",
  vec: "VDA 4968 / VEC (vehicle electric container XML)",
  wireviz: "WireViz (YAML harness & connector specification)",
};

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function isNumericArray(v: unknown): v is number[] {
  return Array.isArray(v) && v.length > 0 && isFiniteNumber(v[0]);
}

export function isDaeArenaLike(v: unknown): v is DAEBuilder {
  return (
    typeof v === "object" &&
    v !== null &&
    typeof (v as { getVarCount?: unknown }).getVarCount === "function" &&
    typeof (v as { getEqCount?: unknown }).getEqCount === "function"
  );
}

function extractDaeArena(v: unknown): DAEBuilder | null {
  if (isDaeArenaLike(v)) return v;
  if (isRecord(v)) {
    if (isDaeArenaLike(v["dae"])) return v["dae"];
    if (isDaeArenaLike(v["arena"])) return v["arena"];
    if (isDaeArenaLike(v["builder"])) return v["builder"];
  }
  return null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function readSeriesEntries(container: unknown): Array<[string, number[]]> {
  const out: Array<[string, number[]]> = [];
  if (container instanceof Map) {
    for (const [k, v] of container.entries()) {
      if (isNumericArray(v)) out.push([String(k), v]);
    }
  } else if (isRecord(container)) {
    for (const [k, v] of Object.entries(container)) {
      if (isNumericArray(v)) out.push([k, v]);
    }
  }
  return out;
}

function readScalarEntries(obj: unknown, prefix: string, out: Map<string, number>, depth = 0, maxStates = 64): void {
  if (out.size >= maxStates || depth > 2 || obj == null) return;
  if (obj instanceof Map) {
    for (const [k, v] of obj.entries()) {
      if (out.size >= maxStates) break;
      const key = prefix ? `${prefix}.${String(k)}` : String(k);
      if (isFiniteNumber(v)) {
        out.set(key, v);
      } else if (isRecord(v) && depth < 2) {
        readScalarEntries(v, key, out, depth + 1, maxStates);
      }
    }
    return;
  }
  if (Array.isArray(obj)) {
    const limit = Math.min(obj.length, 8);
    for (let i = 0; i < limit && out.size < maxStates; i++) {
      const item = obj[i];
      if (isFiniteNumber(item)) {
        out.set(`${prefix || "value"}[${i}]`, item);
      } else if (isRecord(item)) {
        const label =
          typeof item["name"] === "string"
            ? item["name"]
            : typeof item["id"] === "string"
              ? item["id"]
              : typeof item["busId"] === "string" || typeof item["busId"] === "number"
                ? `bus_${item["busId"]}`
                : `${prefix || "item"}_${i}`;
        readScalarEntries(item, label, out, depth + 1, maxStates);
      }
    }
    return;
  }
  if (!isRecord(obj)) return;

  const skipKeys = new Set([
    "stepsCount",
    "stepCount",
    "steps",
    "iterations",
    "statusCode",
    "executionTimeMs",
    "line",
    "column",
    "startLine",
    "endLine",
    "startOffset",
    "endOffset",
  ]);
  for (const [k, v] of Object.entries(obj)) {
    if (out.size >= maxStates) break;
    if (skipKeys.has(k)) continue;
    const key = prefix ? `${prefix}.${k}` : k;
    if (isFiniteNumber(v)) {
      out.set(key, v);
    } else if (typeof v === "boolean") {
      // Only include boolean flags if we have no numeric metrics yet at top-level
      continue;
    } else if ((isRecord(v) || v instanceof Map) && depth < 2) {
      readScalarEntries(v, key, out, depth + 1, maxStates);
    }
  }
}

function buildMatrixResult(
  t: number[],
  seriesMap: Map<string, number[]>,
  raw: unknown,
  params: PolyglotSimParams,
  t0: number,
): PolyglotSimResult {
  const states = Array.from(seriesMap.keys());
  const n = t.length;
  const y: number[][] = new Array(n);
  for (let i = 0; i < n; i++) {
    const row = new Array<number>(states.length);
    for (let j = 0; j < states.length; j++) {
      const arr = seriesMap.get(states[j]!);
      row[j] = arr && i < arr.length && isFiniteNumber(arr[i]) ? arr[i]! : 0;
    }
    y[i] = row;
  }
  const startTime = t[0] ?? params.startTime ?? 0;
  const stopTime = t[n - 1] ?? params.stopTime ?? 1;
  const interval = n > 1 ? Math.abs(t[1]! - t[0]!) || 0.01 : (params.interval ?? 0.01);
  return {
    t,
    y,
    states,
    experiment: { startTime, stopTime, interval, tolerance: 1e-4 },
    telemetry: { executionTimeMs: Date.now() - t0, stepCount: n },
    simulationReport: raw,
  };
}

/**
 * Normalizes arbitrary polyglot solver/action output into the canonical `modelscript/simulate` shape.
 */
export function normalizePolyglotSimResult(
  raw: unknown,
  params: PolyglotSimParams,
  t0: number,
): PolyglotSimResult | null {
  if (raw == null) return null;

  // 1. Already canonical { t, y, states }
  if (isRecord(raw) && isNumericArray(raw["t"]) && Array.isArray(raw["y"]) && Array.isArray(raw["states"])) {
    const t = raw["t"] as number[];
    const states = (raw["states"] as unknown[]).map(String);
    if (states.length > 0 && raw["y"].length === t.length) {
      return {
        ...(raw as unknown as PolyglotSimResult),
        t,
        states,
        telemetry: (raw["telemetry"] as { executionTimeMs: number; stepCount: number } | undefined) ?? {
          executionTimeMs: Date.now() - t0,
          stepCount: t.length,
        },
      };
    }
  }

  // Unwrap wrapper like { simulationResult: ... } (e.g. PSCAD)
  if (isRecord(raw) && isRecord(raw["simulationResult"])) {
    const inner = normalizePolyglotSimResult(raw["simulationResult"], params, t0);
    if (inner) {
      return { ...inner, simulationReport: raw };
    }
  }

  // 2. Time vector + named series maps or matching top-level numeric arrays
  if (isRecord(raw)) {
    const timeKey = ["time", "times", "timeSec", "timePoints", "t", "frequenciesHz", "frequencyHz"].find((k) =>
      isNumericArray(raw[k]),
    );
    if (timeKey) {
      const t = raw[timeKey] as number[];
      const seriesMap = new Map<string, number[]>();
      const containerKeys = [
        "variables",
        "states",
        "trajectories",
        "series",
        "nodeVoltages",
        "branchCurrents",
        "concentrations",
        "amounts",
        "coordinates",
        "muscles",
        "currents",
        "trends",
        "profiles",
        "moleFractionTrajectories",
      ];
      for (const ck of containerKeys) {
        for (const [k, arr] of readSeriesEntries(raw[ck])) {
          if (arr.length === t.length && !seriesMap.has(k)) {
            seriesMap.set(k, arr);
          }
        }
      }
      // Also pick up top-level numeric arrays of the same length (e.g. `v`, `temperatureTrajectory`, `magnitudeRms`)
      for (const [k, v] of Object.entries(raw)) {
        if (k === timeKey || seriesMap.has(k)) continue;
        if (isNumericArray(v) && v.length === t.length) {
          seriesMap.set(k, v);
        }
      }
      if (seriesMap.size > 0) {
        return buildMatrixResult(t, seriesMap, raw, params, t0);
      }
    }

    // 3. Trajectory / history / telemetry / stations / annualLfg / polar array of records
    const trajKey = ["trajectory", "history", "telemetry", "steps", "stations", "annualLfg", "tracks", "polar"].find(
      (k) => Array.isArray(raw[k]) && (raw[k] as unknown[]).length > 0 && isRecord((raw[k] as unknown[])[0]),
    );
    if (trajKey) {
      const rows = raw[trajKey] as Record<string, unknown>[];
      const t: number[] = [];
      const seriesMap = new Map<string, number[]>();
      const timeFieldKeys = new Set([
        "time",
        "t",
        "timeSec",
        "timeMs",
        "step",
        "cycle",
        "year",
        "station",
        "x",
        "alphaDeg",
      ]);

      // Discover all numeric keys across rows
      const firstRow = rows[0]!;
      const valueKeys: Array<{ name: string; nested: boolean }> = [];
      if (isRecord(firstRow["values"])) {
        for (const [k, v] of Object.entries(firstRow["values"])) {
          if (isFiniteNumber(v)) valueKeys.push({ name: k, nested: true });
        }
      }
      if (isRecord(firstRow["states"])) {
        for (const [k, v] of Object.entries(firstRow["states"])) {
          if (isFiniteNumber(v)) valueKeys.push({ name: k, nested: true });
        }
      }
      for (const [k, v] of Object.entries(firstRow)) {
        if (timeFieldKeys.has(k)) continue;
        if (isFiniteNumber(v)) valueKeys.push({ name: k, nested: false });
      }

      if (valueKeys.length > 0) {
        for (const vk of valueKeys) seriesMap.set(vk.name, []);
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i]!;
          const tVal =
            (isFiniteNumber(row["time"]) ? row["time"] : undefined) ??
            (isFiniteNumber(row["t"]) ? row["t"] : undefined) ??
            (isFiniteNumber(row["timeSec"]) ? row["timeSec"] : undefined) ??
            (isFiniteNumber(row["timeMs"]) ? row["timeMs"] : undefined) ??
            (isFiniteNumber(row["year"]) ? row["year"] : undefined) ??
            (isFiniteNumber(row["station"]) ? row["station"] : undefined) ??
            (isFiniteNumber(row["step"]) ? row["step"] : undefined) ??
            (isFiniteNumber(row["cycle"]) ? row["cycle"] : undefined) ??
            (isFiniteNumber(row["alphaDeg"]) ? row["alphaDeg"] : undefined) ??
            i;
          t.push(tVal);
          const nestedVals = isRecord(row["values"])
            ? row["values"]
            : isRecord(row["states"])
              ? row["states"]
              : undefined;
          for (const vk of valueKeys) {
            const val = vk.nested ? nestedVals?.[vk.name] : row[vk.name];
            seriesMap.get(vk.name)!.push(isFiniteNumber(val) ? val : 0);
          }
        }
        return buildMatrixResult(t, seriesMap, raw, params, t0);
      }
    }

    // 4. SED-ML dataGeneratorValues
    if (isRecord(raw["dataGeneratorValues"])) {
      const entries = readSeriesEntries(raw["dataGeneratorValues"]);
      if (entries.length > 0) {
        const timeEntry = entries.find(([k]) => /^(t|time|dg_time)$/i.test(k));
        const len = (timeEntry?.[1] ?? entries[0]![1]).length;
        const t = timeEntry ? timeEntry[1] : Array.from({ length: len }, (_, i) => i);
        const seriesMap = new Map<string, number[]>();
        for (const [k, arr] of entries) {
          if (timeEntry && k === timeEntry[0]) continue;
          if (arr.length === len) seriesMap.set(k, arr);
        }
        if (seriesMap.size === 0 && timeEntry) {
          seriesMap.set(timeEntry[0], timeEntry[1]);
        }
        if (seriesMap.size > 0) {
          return buildMatrixResult(t, seriesMap, raw, params, t0);
        }
      }
    }
  }

  // 5. Steady-state / single-point / array-of-records solver output
  const scalars = new Map<string, number>();
  readScalarEntries(raw, "", scalars, 0, 48);
  if (scalars.size > 0) {
    const startTime = params.startTime ?? 0;
    const stopTime = params.stopTime ?? 1;
    const t = [startTime, stopTime > startTime ? stopTime : startTime + 1];
    const seriesMap = new Map<string, number[]>();
    for (const [k, v] of scalars.entries()) {
      seriesMap.set(k, [v, v]);
    }
    return buildMatrixResult(t, seriesMap, raw, params, t0);
  }

  return null;
}

function findPrimarySimulateAction(plugin: LanguagePlugin | undefined): LanguageAction | undefined {
  const actions = plugin?.languageDef?.actions ?? [];
  if (actions.length === 0) return undefined;
  return (
    actions.find((a) => a.category === "simulate") ??
    actions.find((a) => /(simulate|solve|run_tran|run_op|run_scan|transient|steady)/i.test(a.id))
  );
}

async function resolvePolyglotSlug(
  context: LspContext,
  uri: string,
  docLanguageId: string | undefined,
  activeText: string,
): Promise<{ slug: string | undefined; plugin: LanguagePlugin | undefined }> {
  if (/\.(mo|mos|msim)($|\?|#)/i.test(uri) || docLanguageId === "modelica") {
    return { slug: "modelica", plugin: undefined };
  }

  const normalizedDocLang = (docLanguageId ?? "").trim().toLowerCase();
  let slug: string | undefined =
    normalizedDocLang && !GENERIC_LANGUAGE_IDS.has(normalizedDocLang) ? normalizedDocLang : undefined;

  if (!slug) {
    const detected = detectPolyglotLanguage(activeText, uri);
    if (detected?.slug) {
      slug = detected.slug;
    }
  }

  if (slug === "modelica") {
    return { slug: "modelica", plugin: undefined };
  }

  // Ensure lazy language cluster and WASM parser are loaded
  const loadTarget = slug || uri;
  if (loadTarget) {
    try {
      await ensureLazyLanguagePluginLoaded(loadTarget, {
        workspaceManager: context.workspaceManager,
        parserService: context.parserService,
        connection: context.connection,
      });
    } catch {
      // ignore lazy load errors
    }
    try {
      await context.parserService?.ensureLanguageParserLoaded?.(loadTarget);
    } catch {
      // ignore parser load errors
    }
  }

  let plugin =
    (slug ? globalLanguageRegistry.getPluginById(slug) : undefined) ?? globalLanguageRegistry.getPluginForUri(uri);
  if (!slug && plugin?.id) {
    slug = plugin.id;
  }

  return { slug, plugin };
}

function pickModuleFunction(
  mod: Record<string, unknown>,
  predicates: Array<(name: string) => boolean>,
): ((...args: unknown[]) => unknown) | undefined {
  const entries = Object.entries(mod).filter(([, v]) => typeof v === "function") as Array<
    [string, (...args: unknown[]) => unknown]
  >;
  for (const pred of predicates) {
    const found = entries.find(([name]) => pred(name));
    if (found) return found[1];
  }
  return undefined;
}

type ModuleFn = (...args: unknown[]) => unknown;

function collectModuleCandidates(mod: Record<string, unknown>, slug: string, uri: string) {
  const slugNorm = slug.replace(/[^a-z0-9]/gi, "").toLowerCase();
  const extMatch = uri.toLowerCase().match(/\.([a-z0-9]+)(?:$|\?|#)/);
  const extToken = extMatch?.[1] ?? "";
  const fnEntries = Object.entries(mod).filter(([, v]) => typeof v === "function") as Array<[string, ModuleFn]>;

  const parseCandidates = fnEntries
    .filter(
      ([n]) =>
        (/^parse[A-Z]/.test(n) || n === "parse") &&
        !/(expr|unit|header|line|token|attr|comment|number|table|map)/i.test(n),
    )
    .sort(([a], [b]) => {
      const score = (n: string) => {
        const l = n.toLowerCase();
        if (
          l === `parse${slugNorm}` ||
          l === `parse${slugNorm}document` ||
          l === `parse${slugNorm}deck` ||
          l === `parse${slugNorm}model` ||
          l === `parse${slugNorm}input` ||
          l === `parse${slugNorm}file` ||
          (extToken && extToken.length >= 2 && l === `parse${extToken}`)
        ) {
          return 0;
        }
        if (/(complex|length|power|voltage|implied|duration|note|meter|date|time)/i.test(l)) return 4;
        if (l.includes(slugNorm)) return 1;
        if (extToken && extToken.length >= 2 && l.includes(extToken)) return 2;
        return 3;
      };
      return score(a) - score(b);
    });

  const lowerCandidates = fnEntries
    .filter(([n]) => /^lower[A-Z].*ToDae$/.test(n) || /^[a-z][A-Za-z0-9]*ToDae$/.test(n) || n === "toDae")
    .sort(([a], [b]) => {
      const score = (n: string) => {
        const l = n.toLowerCase();
        if (l === `${slugNorm}todae`) return 0;
        if (l === `lower${slugNorm}todae`) return 1;
        if (l.includes(slugNorm)) return 2;
        if (l.includes("link")) return 3;
        if (l.includes("network")) return 4;
        return 5;
      };
      return score(a) - score(b);
    });

  return { slugNorm, parseCandidates, lowerCandidates };
}

/** Expands parsed document containers (e.g. `{ modules: [...] }`, `{ cases: [...] }`, `{ jobs: [...] }`) into candidate subjects. */
function expandParsedSubjects(parsed: unknown): unknown[] {
  const out: unknown[] = [parsed];
  if (!isRecord(parsed)) return out;
  for (const arrayKey of [
    "modules",
    "cases",
    "jobs",
    "jobSteps",
    "entities",
    "systems",
    "networks",
    "circuits",
    "models",
  ]) {
    const arr = parsed[arrayKey];
    if (Array.isArray(arr) && arr.length > 0 && arr[0] != null) {
      out.push(arr[0]);
    }
  }
  for (const propKey of ["program", "model", "document", "design", "deck"]) {
    const sub = parsed[propKey];
    if (isRecord(sub)) {
      out.push(sub);
    }
  }
  return out;
}

function parseModuleDocuments(parseCandidates: Array<[string, ModuleFn]>, text: string, uri: string) {
  const parsedDocs: unknown[] = [];
  const subjects: unknown[] = [];
  for (const [, pFn] of parseCandidates.slice(0, 4)) {
    try {
      const parsed = pFn(text, uri);
      if (parsed !== undefined && parsed !== null) {
        parsedDocs.push(parsed);
        subjects.push(...expandParsedSubjects(parsed));
      }
    } catch {
      // try next parser
    }
  }
  return { parsedDocs, subjects };
}

/** Invokes a `lower*ToDae` / `*ToDae` function across 1-arg and `(builder, input)` / `(input, builder)` signatures. */
async function invokeLowerCandidatesToDae(
  lowerCandidates: Array<[string, ModuleFn]>,
  slug: string,
  subjects: unknown[],
  activeText: string,
  uri: string,
): Promise<DAEBuilder | null> {
  for (const [, lFn] of lowerCandidates.slice(0, 4)) {
    // 1. Single-arg / direct-return forms: lFn(subj), lFn(activeText), lFn(activeText, uri)
    const directArgSets: unknown[][] = [];
    for (const subj of subjects) directArgSets.push([subj]);
    directArgSets.push([activeText], [activeText, uri]);

    for (const args of directArgSets) {
      try {
        const raw = await Promise.resolve(lFn(...args));
        const arena = extractDaeArena(raw);
        if (arena && arena.getVarCount() > 0) {
          return arena;
        }
      } catch {
        // try next calling convention
      }
    }

    // 2. Two-arg builder-mutating forms: lFn(builder, subj), lFn(subj, builder), lFn(builder, activeText)
    const builderArgSets: Array<(builder: DAEBuilder) => unknown[]> = [];
    for (const subj of subjects) {
      builderArgSets.push((b) => [b, subj]);
      builderArgSets.push((b) => [subj, b]);
    }
    builderArgSets.push((b) => [b, activeText]);

    for (const buildArgs of builderArgSets) {
      try {
        const builder = new DAEBuilder(undefined, slug);
        const raw = await Promise.resolve(lFn(...buildArgs(builder)));
        const arena = extractDaeArena(raw) ?? (builder.getVarCount() > 0 ? builder : null);
        if (arena && arena.getVarCount() > 0) {
          return arena;
        }
      } catch {
        // try next calling convention
      }
    }
  }
  return null;
}

async function tryModuleSimulateOrDae(
  slug: string,
  activeText: string,
  params: PolyglotSimParams,
  t0: number,
  fallbackResult?: PolyglotSimResult | undefined,
): Promise<PolyglotDispatchOutcome | null> {
  const loader = POLYGLOT_SIM_MODULE_LOADERS[slug];
  if (!loader) return null;

  let mod: Record<string, unknown>;
  try {
    mod = await loader();
  } catch {
    return null;
  }

  const startTime = params.startTime ?? 0;
  const stopTime = params.stopTime ?? 10.0;
  const duration = Math.max(1e-6, stopTime - startTime);
  const dt =
    typeof params.interval === "number" && params.interval > 0
      ? params.interval
      : typeof params.numberOfIntervals === "number" && params.numberOfIntervals > 0
        ? duration / params.numberOfIntervals
        : Math.min(0.01, duration / 100);

  const { slugNorm, parseCandidates, lowerCandidates } = collectModuleCandidates(mod, slug, params.uri);

  // 0. If the module exports a languageDef with a simulate action and no fallbackResult yet, try it
  if (!fallbackResult) {
    for (const [k, v] of Object.entries(mod)) {
      if (!/Language$/i.test(k) || !isRecord(v) || !Array.isArray(v["actions"])) continue;
      const actions = v["actions"] as LanguageAction[];
      const simAct =
        actions.find((a) => a.category === "simulate") ??
        actions.find((a) => /(simulate|solve|run_tran|run_op|run_scan|transient|steady)/i.test(a.id));
      if (simAct?.execute) {
        try {
          const raw = await Promise.resolve(
            simAct.execute(
              { languageId: slug, documentText: activeText, documentUri: params.uri } as ActionExecutionContext,
              { documentText: activeText, code: activeText, uri: params.uri, duration, dt, startTime, stopTime },
            ),
          );
          const arena = extractDaeArena(raw);
          if (arena && arena.getVarCount() > 0) {
            return { handled: true, arena, modelName: slug, slug };
          }
          const normalized = normalizePolyglotSimResult(raw, params, t0);
          if (normalized) {
            if (normalized.t.length > 2) {
              return { handled: true, result: normalized, slug };
            }
            fallbackResult = normalized;
          }
        } catch {
          // continue to module functions
        }
      }
    }
  }

  const { subjects } = parseModuleDocuments(parseCandidates, activeText, params.uri);

  // 1. Try exported simulate* / solve* functions
  const simFn = pickModuleFunction(mod, [
    (n) => n.toLowerCase() === `simulate${slugNorm}`,
    (n) => n.toLowerCase() === `solve${slugNorm}`,
    (n) => /^simulate[A-Z]/.test(n) && !/(batch|helper|step)/i.test(n),
    (n) => /^run[A-Z].*Simulation$/.test(n),
    (n) => /^solve[A-Z]/.test(n) && !/(sub|helper|step|linear|loop)/i.test(n),
  ]);

  if (simFn && !fallbackResult) {
    const simOpts = { duration, dt, timeStep: dt, startTime, stopTime, tstart: startTime, tstop: stopTime, tstep: dt };
    const argSets: unknown[][] = [];
    for (const subj of subjects) argSets.push([subj, simOpts]);
    argSets.push([activeText, simOpts]);
    for (const args of argSets) {
      try {
        const raw = await Promise.resolve(simFn(...args));
        const arena = extractDaeArena(raw);
        if (arena && arena.getVarCount() > 0) {
          return { handled: true, arena, modelName: slug, slug };
        }
        const normalized = normalizePolyglotSimResult(raw, params, t0);
        if (normalized) {
          return { handled: true, result: normalized, slug };
        }
      } catch {
        // try next calling convention
      }
    }
  }

  // 2. Try exported lower*ToDae / *ToDae / toDae -> DAEBuilder arena
  const arena = await invokeLowerCandidatesToDae(lowerCandidates, slug, subjects, activeText, params.uri);
  if (arena) {
    return {
      handled: true,
      arena,
      modelName: slug,
      slug,
      ...(fallbackResult ? { fallbackResult } : {}),
    };
  }

  return null;
}

/**
 * Universal registry-driven polyglot simulation dispatcher for all 250 non-Modelica languages.
 */
export async function dispatchPolyglotSimulation(
  context: LspContext,
  params: PolyglotSimParams,
  doc: { uri: string; languageId?: string | undefined; getText: () => string } | undefined,
  activeText: string,
): Promise<PolyglotDispatchOutcome> {
  const t0 = Date.now();
  const { slug, plugin } = await resolvePolyglotSlug(context, params.uri, doc?.languageId, activeText);

  if (!slug || slug === "modelica") {
    return { handled: false };
  }

  if (!activeText.trim()) {
    return {
      handled: true,
      slug,
      result: { t: [], y: [], states: [], error: `Could not read ${slug} source for ${params.uri}` },
    };
  }

  const startTime = params.startTime ?? 0;
  const stopTime = params.stopTime ?? 10.0;
  const duration = Math.max(1e-6, stopTime - startTime);
  const dt =
    typeof params.interval === "number" && params.interval > 0
      ? params.interval
      : typeof params.numberOfIntervals === "number" && params.numberOfIntervals > 0
        ? duration / params.numberOfIntervals
        : Math.min(0.01, duration / 100);

  let actionFallbackResult: PolyglotSimResult | undefined;

  // 1. Plugin-registered modelscript/simulate handler (e.g. from createStandardPlugin)
  const pluginSimHandler =
    plugin?.handlers?.["modelscript/simulate"] ?? plugin?.languageDef?.lsp?.handlers?.["modelscript/simulate"];
  if (typeof pluginSimHandler === "function") {
    try {
      const raw = await Promise.resolve(pluginSimHandler({ code: activeText, documentUri: params.uri }, params));
      if (isDaeArenaLike(raw) && raw.getVarCount() > 0) {
        return { handled: true, arena: raw, modelName: plugin?.name ?? slug, slug };
      }
      const normalized = normalizePolyglotSimResult(raw, params, t0);
      if (normalized) {
        return { handled: true, result: normalized, slug };
      }
    } catch {
      // fall through to declarative simulate action
    }
  }

  // 2. Plugin's declarative `category: "simulate"` action
  const simAction = findPrimarySimulateAction(plugin);
  const actionExec =
    simAction?.execute ??
    (simAction?.id ? plugin?.actionHandlers?.[simAction.id] : undefined) ??
    (simAction?.id ? plugin?.languageDef?.actionHandlers?.[simAction.id] : undefined);

  if (typeof actionExec === "function") {
    try {
      const ctx: ActionExecutionContext = {
        languageId: slug,
        documentText: activeText,
        documentUri: params.uri,
        workspaceFiles: new Map<string, string>([[params.uri, activeText]]),
      } as ActionExecutionContext;
      const actionParams = {
        documentText: activeText,
        code: activeText,
        uri: params.uri,
        startTime,
        stopTime,
        duration,
        dt,
        interval: dt,
        parameterOverrides: params.parameterOverrides,
        options: {
          duration,
          dt,
          timeStep: dt,
          startTime,
          stopTime,
          tstart: startTime,
          tstop: stopTime,
          tstep: dt,
        },
      };
      const raw = await Promise.resolve(actionExec(ctx, actionParams));
      if (isDaeArenaLike(raw) && raw.getVarCount() > 0) {
        return { handled: true, arena: raw, modelName: plugin?.name ?? slug, slug };
      }
      const normalized = normalizePolyglotSimResult(raw, params, t0);
      if (normalized) {
        // If it produced a real multi-point trajectory (> 2 points), return immediately.
        // If it only produced a 2-point steady-state summary, still return it cleanly!
        if (normalized.t.length > 2) {
          return { handled: true, result: normalized, slug };
        }
        actionFallbackResult = normalized;
      }
    } catch {
      // fall through to module solver / DAE lowering
    }
  }

  // 3. Direct module simulate* / solve* / lower*ToDae
  const modOutcome = await tryModuleSimulateOrDae(slug, activeText, params, t0, actionFallbackResult);
  if (modOutcome) {
    // If action already produced a clean steady-state simulation report (e.g., power flow, optimization, dosimetry),
    // prefer returning it directly when module only produced a parameter-only DAE; otherwise return modOutcome.
    if (actionFallbackResult && "arena" in modOutcome && modOutcome.arena.getEqCount() === 0) {
      return { handled: true, result: actionFallbackResult, slug };
    }
    return modOutcome;
  }

  if (actionFallbackResult) {
    return { handled: true, result: actionFallbackResult, slug };
  }

  // 4. Clear diagnostic for non-simulatable formats (never fall through to Modelica "No class definition found")
  const formatDesc = NON_SIMULATABLE_FORMAT_DESCRIPTIONS[slug];
  const displayName = plugin?.name ?? slug;
  return {
    handled: true,
    slug,
    result: {
      t: [],
      y: [],
      states: [],
      error: formatDesc
        ? `${formatDesc} does not define an executable simulation model.`
        : `No executable simulation model or solver output was produced for ${displayName} ('${params.uri}').`,
    },
  };
}

export type PolyglotDaeLoweringOutcome =
  | { handled: false }
  | { handled: true; arena: DAEBuilder; modelName: string; slug: string }
  | { handled: true; error: string; slug: string };

/**
 * Lowers any non-Modelica polyglot document into a `DAEBuilder` arena using the language's
 * exported `lower*ToDae` / `*ToDae` / `toDae` pipeline. Used by all arena-backed LSP APIs
 * (BLT analysis, parameters, intervals, optimization, calibration, Monte Carlo, surrogates,
 * formal verification, FMU export, WASM compilation, and debugging).
 */
export async function lowerPolyglotToDae(
  context: LspContext,
  uri: string,
  doc?: { uri: string; languageId?: string | undefined; getText: () => string } | undefined,
  activeText?: string | undefined,
): Promise<PolyglotDaeLoweringOutcome> {
  const resolvedDoc = doc ?? context.documents?.get?.(uri);
  const text = activeText ?? resolvedDoc?.getText?.() ?? context.state?.sharedContext?.fs?.read?.(uri) ?? "";
  const { slug, plugin } = await resolvePolyglotSlug(context, uri, resolvedDoc?.languageId, text);

  if (!slug || slug === "modelica") {
    return { handled: false };
  }

  if (!text.trim()) {
    return { handled: true, slug, error: `Could not read ${slug} source for '${uri}'.` };
  }

  const loader = POLYGLOT_SIM_MODULE_LOADERS[slug];
  if (!loader) {
    return {
      handled: true,
      slug,
      error: `Language '${plugin?.name ?? slug}' does not expose a DAE lowering module.`,
    };
  }

  let mod: Record<string, unknown>;
  try {
    mod = await loader();
  } catch (e: unknown) {
    return {
      handled: true,
      slug,
      error: `Failed to load @modelscript/${slug}: ${e instanceof Error ? e.message : String(e)}`,
    };
  }

  const { parseCandidates, lowerCandidates } = collectModuleCandidates(mod, slug, uri);
  const { parsedDocs, subjects } = parseModuleDocuments(parseCandidates, text, uri);
  const baseName =
    uri
      .split("/")
      .pop()
      ?.replace(/\.[^.]+$/, "") ||
    plugin?.name ||
    slug;

  const arena = await invokeLowerCandidatesToDae(lowerCandidates, slug, subjects, text, uri);
  if (arena) {
    const firstParsed = parsedDocs[0];
    const parsedName =
      firstParsed && isRecord(firstParsed) && typeof firstParsed["name"] === "string" ? firstParsed["name"] : undefined;
    return { handled: true, arena, modelName: parsedName || baseName, slug };
  }

  const formatDesc = NON_SIMULATABLE_FORMAT_DESCRIPTIONS[slug];
  return {
    handled: true,
    slug,
    error: formatDesc
      ? `${formatDesc} does not define a DAE equation system.`
      : `Could not lower ${plugin?.name ?? slug} document '${uri}' to a DAE arena.`,
  };
}
