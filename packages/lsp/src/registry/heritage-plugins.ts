// SPDX-License-Identifier: AGPL-3.0-or-later

import { acslLanguage, getAcslDocumentSymbols, getAcslHover, validateAcsl } from "@modelscript/acsl";
import { adaLanguage, getAdaDocumentSymbols, getAdaHover, validateAda } from "@modelscript/ada";
import { algol60Language, getAlgol60DocumentSymbols, getAlgol60Hover, validateAlgol60 } from "@modelscript/algol60";
import { apdlLanguage, getApdlDocumentSymbols, getApdlHover, validateApdl } from "@modelscript/apdl";
import { aplLanguage, getAplDocumentSymbols, getAplHover, validateApl } from "@modelscript/apl";
import { aptLanguage, getAptDocumentSymbols, getAptHover, validateApt } from "@modelscript/apt";
import {
  arinc429Language,
  getArinc429DocumentSymbols,
  getArinc429Hover,
  validateArinc429,
} from "@modelscript/arinc429";
import { ascendLanguage, getAscendDocumentSymbols, getAscendHover, validateAscend } from "@modelscript/ascend";
import { asn1Language, getAsn1DocumentSymbols, getAsn1Hover, validateAsn1 } from "@modelscript/asn1";
import { avlLanguage, getAvlDocumentSymbols, getAvlHover, validateAvl } from "@modelscript/avl";
import { blifLanguage, getBlifDocumentSymbols, getBlifHover, validateBlif } from "@modelscript/blif";
import {
  bondgraphLanguage,
  getBondgraphDocumentSymbols,
  getBondgraphHover,
  validateBondgraph,
} from "@modelscript/bondgraph";
import { bufrLanguage, getBufrDocumentSymbols, getBufrHover, validateBufr } from "@modelscript/bufr";
import { parseObjMeshGroups, parseStlMesh } from "@modelscript/cad";
import { ceaLanguage, getCeaDocumentSymbols, getCeaHover, validateCea } from "@modelscript/cea";
import { chemkinLanguage, getChemkinDocumentSymbols, getChemkinHover, validateChemkin } from "@modelscript/chemkin";
import { cifLanguage, getCifDocumentSymbols, getCifHover, validateCif } from "@modelscript/cif";
import {
  cplexLpLanguage,
  getCplexLpDocumentSymbols,
  getCplexLpHover,
  parseCplexLp,
  solveCplexLp,
  validateCplexLp,
} from "@modelscript/cplex-lp";
import { csmpLanguage, getCsmpDocumentSymbols, getCsmpHover, validateCsmp } from "@modelscript/csmp";
import { csoundLanguage, getCsoundDocumentSymbols, getCsoundHover, validateCsound } from "@modelscript/csound";
import { datcomLanguage, getDatcomDocumentSymbols, getDatcomHover, validateDatcom } from "@modelscript/datcom";
import { doe2Language, getDoe2DocumentSymbols, getDoe2Hover, validateDoe2 } from "@modelscript/doe2";
import { dxfLanguage, getDxfDocumentSymbols, getDxfHover, validateDxf } from "@modelscript/dxf";
import { dynamoLanguage, getDynamoDocumentSymbols, getDynamoHover, validateDynamo } from "@modelscript/dynamo";
import { edifLanguage, getEdifDocumentSymbols, getEdifHover, validateEdif } from "@modelscript/edif";
import { endf6Language, getEndf6DocumentSymbols, getEndf6Hover, validateEndf6 } from "@modelscript/endf6";
import { eslLanguage, getEslDocumentSymbols, getEslHover, validateEsl } from "@modelscript/esl";
import { esterelLanguage, getEsterelDocumentSymbols, getEsterelHover, validateEsterel } from "@modelscript/esterel";
import {
  excellonLanguage,
  getExcellonDocumentSymbols,
  getExcellonHover,
  validateExcellon,
} from "@modelscript/excellon";
import { fastaLanguage, getFastaDocumentSymbols, getFastaHover, validateFasta } from "@modelscript/fasta";
import { fitsLanguage, getFitsDocumentSymbols, getFitsHover, validateFits } from "@modelscript/fits";
import { forthLanguage, getForthDocumentSymbols, getForthHover, validateForth } from "@modelscript/forth";
import { gamessLanguage, getGamessDocumentSymbols, getGamessHover, validateGamess } from "@modelscript/gamess";
import { gamsLanguage, getGamsDocumentSymbols, getGamsHover, solveGams, validateGams } from "@modelscript/gams";
import { gasp4Language, getGasp4DocumentSymbols, getGasp4Hover, validateGasp4 } from "@modelscript/gasp4";
import {
  gaussianLanguage,
  getGaussianDocumentSymbols,
  getGaussianHover,
  validateGaussian,
} from "@modelscript/gaussian";
import { gcodeLanguage, getGCodeDocumentSymbols, getGCodeHover, validateGCode } from "@modelscript/gcode";
import { gdsiiLanguage, getGdsiiDocumentSymbols, getGdsiiHover, validateGdsii } from "@modelscript/gdsii";
import { gerberLanguage, getGerberDocumentSymbols, getGerberHover, validateGerber } from "@modelscript/gerber";
import { getGpssDocumentSymbols, getGpssHover, gpssLanguage, validateGpss } from "@modelscript/gpss";
import { getGribDocumentSymbols, getGribHover, gribLanguage, validateGrib } from "@modelscript/grib";
import { getHdf4DocumentSymbols, getHdf4Hover, hdf4Language, validateHdf4 } from "@modelscript/hdf4";
import {
  getDocumentSymbols as getHec1DocumentSymbols,
  getHover as getHec1Hover,
  hec1Language,
  validateHec1,
} from "@modelscript/hec1";
import { getHec2Diagnostics, getHec2DocumentSymbols, getHec2Hover, hec2Language } from "@modelscript/hec2";
import { getHpglDocumentSymbols, getHpglHover, hpglLanguage, validateHpgl } from "@modelscript/hpgl";
import { getIdlDocumentSymbols, getIdlHover, idlLanguage, validateIdl } from "@modelscript/idl";
import { getIeeeCdfDocumentSymbols, getIeeeCdfHover, ieeeCdfLanguage, validateIeeeCdf } from "@modelscript/ieee-cdf";
import { getIgesDocumentSymbols, getIgesHover, igesLanguage, validateIges } from "@modelscript/iges";
import { getIhexDocumentSymbols, getIhexHover, ihexLanguage, validateIhex } from "@modelscript/ihex";
import { getIrig106DocumentSymbols, getIrig106Hover, irig106Language, validateIrig106 } from "@modelscript/irig106";
import { getIucrCifDocumentSymbols, getIucrCifHover, iucrCifLanguage, validateIucrCif } from "@modelscript/iucr-cif";
import { getJcampDxDocumentSymbols, getJcampDxHover, jcampDxLanguage, validateJcampDx } from "@modelscript/jcamp-dx";
import { getJedecDocumentSymbols, getJedecHover, jedecLanguage, validateJedec } from "@modelscript/jedec";
import { getLefDefDocumentSymbols, getLefDefHover, lefDefLanguage, validateLefDef } from "@modelscript/lef-def";
import { getLispDocumentSymbols, getLispHover, lispLanguage, validateLisp } from "@modelscript/lisp";
import { getLsDynaDocumentSymbols, getLsDynaHover, lsdynaLanguage, validateLsDyna } from "@modelscript/lsdyna";
import { getLustreDocumentSymbols, getLustreHover, lustreLanguage, validateLustre } from "@modelscript/lustre";
import { getMatlabDocumentSymbols, getMatlabHover, matlabLanguage, validateMatlab } from "@modelscript/matlab";
import { getMcnpDocumentSymbols, getMcnpHover, mcnpLanguage, validateMcnp } from "@modelscript/mcnp";
import { getMelcorDocumentSymbols, getMelcorHover, melcorLanguage, validateMelcor } from "@modelscript/melcor";
import { getMimicDocumentSymbols, getMimicHover, mimicLanguage, validateMimic } from "@modelscript/mimic";
import { getMolfileDocumentSymbols, getMolfileHover, molfileLanguage, validateMolfile } from "@modelscript/molfile";
import { getMpsDocumentSymbols, getMpsHover, mpsLanguage, validateMps } from "@modelscript/mps";
import { getNasaCdfDocumentSymbols, getNasaCdfHover, nasaCdfLanguage, validateNasaCdf } from "@modelscript/nasa-cdf";
import { getNec2DocumentSymbols, getNec2Hover, nec2Language, validateNec2 } from "@modelscript/nec2";
import { getNetcdfDocumentSymbols, getNetcdfHover, netcdfLanguage, validateNetcdf } from "@modelscript/netcdf";
import {
  getNmea0183DocumentSymbols,
  getNmea0183Hover,
  nmea0183Language,
  validateNmea0183,
} from "@modelscript/nmea0183";
import { getObjDocumentSymbols, getObjHover, objLanguage, validateObj } from "@modelscript/obj";
import { getOmolaDocumentSymbols, getOmolaHover, omolaLanguage, validateOmola } from "@modelscript/omola";
import { getOrigenDocumentSymbols, getOrigenHover, origenLanguage, validateOrigen } from "@modelscript/origen";
import { getPalasmDocumentSymbols, getPalasmHover, palasmLanguage, validatePalasm } from "@modelscript/palasm";
import { getPds3DocumentSymbols, getPds3Hover, pds3Language, validatePds3 } from "@modelscript/pds3";
import {
  getPlankalkulDocumentSymbols,
  getPlankalkulHover,
  plankalkulLanguage,
  validatePlankalkul,
} from "@modelscript/plankalkul";
import { getPlot3dDocumentSymbols, getPlot3dHover, plot3dLanguage, validatePlot3d } from "@modelscript/plot3d";
import { getRinexDocumentSymbols, getRinexHover, rinexLanguage, validateRinex } from "@modelscript/rinex";
import { getSapDocumentSymbols, getSapHover, sapLanguage, validateSap } from "@modelscript/sap";
import { getScaleDocumentSymbols, getScaleHover, scaleLanguage, validateScale } from "@modelscript/scale";
import { getScpiDocumentSymbols, getScpiHover, scpiLanguage, validateScpi } from "@modelscript/scpi";
import { getSdfDocumentSymbols, getSdfHover, sdfLanguage, validateSdf } from "@modelscript/sdf";
import { getSdlDocumentSymbols, getSdlHover, sdlLanguage, validateSdl } from "@modelscript/sdl";
import { getSegyDocumentSymbols, getSegyHover, segyLanguage, validateSegy } from "@modelscript/segy";
import {
  getSimscriptDocumentSymbols,
  getSimscriptHover,
  simscriptLanguage,
  validateSimscript,
} from "@modelscript/simscript";
import {
  getSimula67DocumentSymbols,
  getSimula67Hover,
  simula67Language,
  validateSimula67,
} from "@modelscript/simula67";
import { getSindaDocumentSymbols, getSindaHover, sindaLanguage, validateSinda } from "@modelscript/sinda";
import { getSlamDocumentSymbols, getSlamHover, slamLanguage, validateSlam } from "@modelscript/slam";
import {
  getSpiceKernelsDocumentSymbols,
  getSpiceKernelsHover,
  spiceKernelsLanguage,
  validateSpiceKernels,
} from "@modelscript/spice-kernels";
import { getSrecDocumentSymbols, getSrecHover, srecLanguage, validateSrec } from "@modelscript/srec";
import { getStlDocumentSymbols, getStlHover, stlLanguage, validateStl } from "@modelscript/stl";
import { getStrudlDocumentSymbols, getStrudlHover, strudlLanguage, validateStrudl } from "@modelscript/strudl";
import { getTleDocumentSymbols, getTleHover, tleLanguage, validateTle } from "@modelscript/tle";
import { getTrasysDocumentSymbols, getTrasysHover, trasysLanguage, validateTrasys } from "@modelscript/trasys";
import { getTrnsysDocumentSymbols, getTrnsysHover, trnsysLanguage, validateTrnsys } from "@modelscript/trnsys";
import { getUsgsDemDocumentSymbols, getUsgsDemHover, usgsDemLanguage, validateUsgsDem } from "@modelscript/usgs-dem";
import { getVerilogDocumentSymbols, getVerilogHover, validateVerilog, verilogLanguage } from "@modelscript/verilog";
import { getVhdlDocumentSymbols, getVhdlHover, validateVhdl, vhdlLanguage } from "@modelscript/vhdl";
import { getVtkDocumentSymbols, getVtkHover, validateVtk, vtkLanguage } from "@modelscript/vtk";
import { getZemaxDocumentSymbols, getZemaxHover, validateZemax, zemaxLanguage } from "@modelscript/zemax";
import type { WorkspaceManager } from "../services/workspace-manager.js";
import type { LanguageDefLike, PluginCustomHandlers, PluginProtocolHandler } from "./LanguageRegistry.js";
import { registerStandardPlugin } from "./standard-plugin.js";

type CadHandlerContext =
  | { documentManager?: { documents?: { get?: (uri: string) => { getText?: () => string } | undefined } } }
  | null
  | undefined;
type CadHandlerParams = { documentText?: string; text?: string; uri?: string } | null | undefined;

export interface HeritagePluginSpec {
  id: string;
  name: string;
  extensions: string[];
  languageDef: unknown;
  symbols?: (text: string) => unknown;
  hoverPos?: (text: string, pos: { line: number; character: number }) => unknown;
  hoverOffset?: (text: string, offset: number) => unknown;
  validate?: (text: string) => unknown;
  customHandlers?: PluginCustomHandlers;
  handlers?: Record<string, PluginProtocolHandler>;
  actionHandlers?: Record<
    string,
    (ctx: { documentText?: string }, params?: Record<string, unknown>) => Promise<unknown>
  >;
}

/**
 * Registers all 96 heritage 1940s–1990s engineering language and data-format plugins with the LSP server.
 */
export function registerHeritageLanguagePlugins(
  register: (spec: HeritagePluginSpec) => void = registerStandardPlugin,
  workspaceManager?: WorkspaceManager,
): void {
  const plugins: HeritagePluginSpec[] = [
    {
      id: "acsl",
      name: "ACSL",
      extensions: [".csl", ".acsl"],
      languageDef: acslLanguage,
      symbols: getAcslDocumentSymbols,
      hoverPos: getAcslHover,
      validate: validateAcsl,
    },
    {
      id: "csmp",
      name: "CSMP",
      extensions: [".csmp", ".cssl"],
      languageDef: csmpLanguage,
      symbols: getCsmpDocumentSymbols,
      hoverPos: getCsmpHover,
      validate: validateCsmp,
    },
    {
      id: "dynamo",
      name: "DYNAMO",
      extensions: [".dyn", ".dy"],
      languageDef: dynamoLanguage,
      symbols: getDynamoDocumentSymbols,
      hoverPos: getDynamoHover,
      validate: validateDynamo,
    },
    {
      id: "esl",
      name: "ESL",
      extensions: [".esl"],
      languageDef: eslLanguage,
      symbols: getEslDocumentSymbols,
      hoverPos: getEslHover,
      validate: validateEsl,
    },
    {
      id: "gpss",
      name: "GPSS",
      extensions: [".gps", ".gpss"],
      languageDef: gpssLanguage,
      symbols: getGpssDocumentSymbols,
      hoverPos: getGpssHover,
      validate: validateGpss,
    },
    {
      id: "simscript",
      name: "SIMSCRIPT",
      extensions: [".sim", ".simscript"],
      languageDef: simscriptLanguage,
      symbols: getSimscriptDocumentSymbols,
      hoverPos: getSimscriptHover,
      validate: validateSimscript,
    },
    {
      id: "slam",
      name: "SLAM II",
      extensions: [".slam", ".slm"],
      languageDef: slamLanguage,
      symbols: getSlamDocumentSymbols,
      hoverPos: getSlamHover,
      validate: validateSlam,
    },
    {
      id: "vhdl",
      name: "VHDL",
      extensions: [".vhd", ".vhdl"],
      languageDef: vhdlLanguage,
      symbols: getVhdlDocumentSymbols,
      hoverPos: getVhdlHover,
      validate: validateVhdl,
    },
    {
      id: "verilog",
      name: "Verilog",
      extensions: [".v", ".vh"],
      languageDef: verilogLanguage,
      symbols: getVerilogDocumentSymbols,
      hoverPos: getVerilogHover,
      validate: validateVerilog,
    },
    {
      id: "lustre",
      name: "Lustre",
      extensions: [".lus", ".ec"],
      languageDef: lustreLanguage,
      symbols: getLustreDocumentSymbols,
      hoverPos: getLustreHover,
      validate: validateLustre,
    },
    {
      id: "esterel",
      name: "Esterel",
      extensions: [".strl"],
      languageDef: esterelLanguage,
      symbols: getEsterelDocumentSymbols,
      hoverPos: getEsterelHover,
      validate: validateEsterel,
    },
    {
      id: "sdl",
      name: "SDL-88",
      extensions: [".sdl", ".pr"],
      languageDef: sdlLanguage,
      symbols: getSdlDocumentSymbols,
      hoverPos: getSdlHover,
      validate: validateSdl,
    },
    {
      id: "edif",
      name: "EDIF",
      extensions: [".edf", ".edif", ".edn"],
      languageDef: edifLanguage,
      symbols: getEdifDocumentSymbols,
      hoverPos: getEdifHover,
      validate: validateEdif,
    },
    {
      id: "gdsii",
      name: "GDSII",
      extensions: [".gds", ".gdsii", ".gdt"],
      languageDef: gdsiiLanguage,
      symbols: getGdsiiDocumentSymbols,
      hoverPos: getGdsiiHover,
      validate: validateGdsii,
    },
    {
      id: "cif",
      name: "CIF",
      extensions: [".cif"],
      languageDef: cifLanguage,
      symbols: getCifDocumentSymbols,
      hoverPos: getCifHover,
      validate: validateCif,
    },
    {
      id: "gerber",
      name: "Gerber",
      extensions: [".gbr", ".ger", ".gtl", ".gbl"],
      languageDef: gerberLanguage,
      symbols: getGerberDocumentSymbols,
      hoverPos: getGerberHover,
      validate: validateGerber,
    },
    {
      id: "mcnp",
      name: "MCNP",
      extensions: [".mcnp", ".i"],
      languageDef: mcnpLanguage,
      symbols: getMcnpDocumentSymbols,
      hoverPos: getMcnpHover,
      validate: validateMcnp,
    },
    {
      id: "melcor",
      name: "MELCOR",
      extensions: [".mel", ".melcor"],
      languageDef: melcorLanguage,
      symbols: getMelcorDocumentSymbols,
      hoverPos: getMelcorHover,
      validate: validateMelcor,
    },
    {
      id: "scale",
      name: "SCALE",
      extensions: [".scale"],
      languageDef: scaleLanguage,
      symbols: getScaleDocumentSymbols,
      hoverPos: getScaleHover,
      validate: validateScale,
    },
    {
      id: "sinda",
      name: "SINDA",
      extensions: [".sin", ".sinda"],
      languageDef: sindaLanguage,
      symbols: getSindaDocumentSymbols,
      hoverPos: getSindaHover,
      validate: validateSinda,
    },
    {
      id: "trasys",
      name: "TRASYS",
      extensions: [".tra", ".trasys"],
      languageDef: trasysLanguage,
      symbols: getTrasysDocumentSymbols,
      hoverPos: getTrasysHover,
      validate: validateTrasys,
    },
    {
      id: "nec2",
      name: "NEC-2",
      extensions: [".nec"],
      languageDef: nec2Language,
      symbols: getNec2DocumentSymbols,
      hoverPos: getNec2Hover,
      validate: validateNec2,
    },
    {
      id: "datcom",
      name: "DATCOM",
      extensions: [".dcm", ".datcom"],
      languageDef: datcomLanguage,
      symbols: getDatcomDocumentSymbols,
      hoverPos: getDatcomHover,
      validate: validateDatcom,
    },
    {
      id: "cea",
      name: "NASA CEA",
      extensions: [".cea"],
      languageDef: ceaLanguage,
      symbols: getCeaDocumentSymbols,
      hoverPos: getCeaHover,
      validate: validateCea,
    },
    {
      id: "gams",
      name: "GAMS",
      extensions: [".gms"],
      languageDef: gamsLanguage,
      symbols: getGamsDocumentSymbols,
      hoverPos: getGamsHover,
      validate: validateGams,
      actionHandlers: {
        gams_solve: async (ctx, params) => {
          const text = (params?.["documentText"] as string | undefined) ?? ctx.documentText;
          if (!text) return null;
          const opts = (params?.["options"] as { maxIterations?: number; maxNodes?: number } | undefined) ?? {};
          const t0 = Date.now();
          const res = solveGams(text, opts);
          return {
            status: res.status,
            objectiveValue: res.objectiveValue,
            iterations: res.iterations,
            nodesExplored: res.nodesExplored,
            solveTimeMs: Date.now() - t0,
            variables: res.variableValues,
            duals: res.duals,
            solverUsed: `gams-${res.solverType}`,
          };
        },
      },
    },
    {
      id: "mps",
      name: "IBM MPS",
      extensions: [".mps", ".qps"],
      languageDef: mpsLanguage,
      symbols: getMpsDocumentSymbols,
      hoverPos: getMpsHover,
      validate: validateMps,
    },
    {
      id: "cplex-lp",
      name: "CPLEX LP",
      extensions: [".lp", ".ltx", ".lindo"],
      languageDef: cplexLpLanguage,
      symbols: getCplexLpDocumentSymbols,
      hoverPos: getCplexLpHover,
      validate: validateCplexLp,
      actionHandlers: {
        cplex_lp_solve: async (ctx, params) => {
          const text = (params?.["documentText"] as string | undefined) ?? ctx.documentText;
          if (!text) return null;
          const opts = (params?.["options"] as { maxIterations?: number; maxNodes?: number } | undefined) ?? {};
          const t0 = Date.now();
          const parsed = parseCplexLp(text);
          const res = solveCplexLp(parsed, opts);
          return {
            status: res.status,
            objectiveValue: res.objectiveValue,
            iterations: res.iterations,
            nodesExplored: res.nodesExplored,
            gap: res.gap,
            solveTimeMs: Date.now() - t0,
            variables: res.values,
            solverUsed: "cplex-lp-pure-js",
          };
        },
      },
    },
    {
      id: "iges",
      name: "IGES",
      extensions: [".igs", ".iges"],
      languageDef: igesLanguage,
      symbols: getIgesDocumentSymbols,
      hoverPos: getIgesHover,
      validate: validateIges,
    },
    {
      id: "dxf",
      name: "DXF",
      extensions: [".dxf"],
      languageDef: dxfLanguage,
      symbols: getDxfDocumentSymbols,
      hoverPos: getDxfHover,
      validate: validateDxf,
    },
    {
      id: "gcode",
      name: "G-code",
      extensions: [".gcode", ".nc", ".ngc", ".tap"],
      languageDef: gcodeLanguage,
      symbols: getGCodeDocumentSymbols,
      hoverPos: getGCodeHover,
      validate: validateGCode,
    },
    {
      id: "apt",
      name: "APT",
      extensions: [".apt", ".aptsource", ".cls"],
      languageDef: aptLanguage,
      symbols: getAptDocumentSymbols,
      hoverPos: getAptHover,
      validate: validateApt,
    },
    {
      id: "lsdyna",
      name: "LS-DYNA",
      extensions: [".k", ".key"],
      languageDef: lsdynaLanguage,
      symbols: getLsDynaDocumentSymbols,
      hoverPos: getLsDynaHover,
      validate: validateLsDyna,
    },
    {
      id: "apdl",
      name: "ANSYS APDL",
      extensions: [".apdl", ".mac", ".ans"],
      languageDef: apdlLanguage,
      symbols: getApdlDocumentSymbols,
      hoverPos: getApdlHover,
      validate: validateApdl,
    },
    {
      id: "plot3d",
      name: "PLOT3D",
      extensions: [".xyz", ".p3d", ".q"],
      languageDef: plot3dLanguage,
      symbols: getPlot3dDocumentSymbols,
      hoverPos: getPlot3dHover,
      validate: validatePlot3d,
    },
    {
      id: "trnsys",
      name: "TRNSYS",
      extensions: [".dck", ".trd"],
      languageDef: trnsysLanguage,
      symbols: getTrnsysDocumentSymbols,
      hoverPos: getTrnsysHover,
      validate: validateTrnsys,
    },
    {
      id: "doe2",
      name: "DOE-2 BDL",
      extensions: [".bdl"],
      languageDef: doe2Language,
      symbols: getDoe2DocumentSymbols,
      hoverOffset: getDoe2Hover,
      validate: validateDoe2,
    },
    {
      id: "chemkin",
      name: "CHEMKIN",
      extensions: [".ck", ".therm"],
      languageDef: chemkinLanguage,
      symbols: getChemkinDocumentSymbols,
      hoverPos: getChemkinHover,
      validate: validateChemkin,
    },
    {
      id: "molfile",
      name: "MDL Molfile",
      extensions: [".mol", ".sdf"],
      languageDef: molfileLanguage,
      symbols: getMolfileDocumentSymbols,
      hoverPos: getMolfileHover,
      validate: validateMolfile,
    },
    {
      id: "gaussian",
      name: "Gaussian",
      extensions: [".gjf", ".com"],
      languageDef: gaussianLanguage,
      symbols: getGaussianDocumentSymbols,
      hoverPos: getGaussianHover,
      validate: validateGaussian,
    },
    {
      id: "ieee-cdf",
      name: "IEEE CDF",
      extensions: [".cdf", ".ipf"],
      languageDef: ieeeCdfLanguage,
      symbols: getIeeeCdfDocumentSymbols,
      hoverPos: getIeeeCdfHover,
      validate: validateIeeeCdf,
    },
    {
      id: "hec1",
      name: "HEC-1",
      extensions: [".hc1", ".hec1"],
      languageDef: hec1Language,
      symbols: getHec1DocumentSymbols,
      hoverPos: getHec1Hover,
      validate: validateHec1,
    },
    {
      id: "hec2",
      name: "HEC-2",
      extensions: [".hc2", ".hec2"],
      languageDef: hec2Language,
      symbols: getHec2DocumentSymbols,
      hoverPos: getHec2Hover,
      validate: getHec2Diagnostics,
    },
    {
      id: "segy",
      name: "SEG-Y",
      extensions: [".sgy", ".segy"],
      languageDef: segyLanguage,
      symbols: getSegyDocumentSymbols,
      hoverPos: getSegyHover,
      validate: validateSegy,
    },
    {
      id: "fits",
      name: "FITS",
      extensions: [".fits", ".fit", ".fts"],
      languageDef: fitsLanguage,
      symbols: getFitsDocumentSymbols,
      hoverPos: getFitsHover,
      validate: validateFits,
    },
    {
      id: "netcdf",
      name: "NetCDF",
      extensions: [".cdl", ".nc"],
      languageDef: netcdfLanguage,
      symbols: getNetcdfDocumentSymbols,
      hoverPos: getNetcdfHover,
      validate: validateNetcdf,
    },
    {
      id: "nasa-cdf",
      name: "NASA CDF",
      extensions: [".skt"],
      languageDef: nasaCdfLanguage,
      symbols: getNasaCdfDocumentSymbols,
      hoverPos: getNasaCdfHover,
      validate: validateNasaCdf,
    },
    {
      id: "grib",
      name: "WMO GRIB",
      extensions: [".grb", ".grib", ".grib1"],
      languageDef: gribLanguage,
      symbols: getGribDocumentSymbols,
      hoverPos: getGribHover,
      validate: validateGrib,
    },
    {
      id: "bufr",
      name: "WMO BUFR",
      extensions: [".bufr", ".bfr"],
      languageDef: bufrLanguage,
      symbols: getBufrDocumentSymbols,
      hoverPos: (t, p) => getBufrHover(t, p.line, p.character),
      validate: validateBufr,
    },
    {
      id: "usgs-dem",
      name: "USGS DEM",
      extensions: [".dem"],
      languageDef: usgsDemLanguage,
      symbols: getUsgsDemDocumentSymbols,
      hoverPos: getUsgsDemHover,
      validate: validateUsgsDem,
    },
    {
      id: "hdf4",
      name: "NCSA HDF4",
      extensions: [".hdf", ".h4", ".hdf4", ".eos"],
      languageDef: hdf4Language,
      symbols: getHdf4DocumentSymbols,
      hoverPos: getHdf4Hover,
      validate: validateHdf4,
    },
    {
      id: "arinc429",
      name: "ARINC 429",
      extensions: [".a429", ".arinc429"],
      languageDef: arinc429Language,
      symbols: getArinc429DocumentSymbols,
      hoverPos: getArinc429Hover,
      validate: validateArinc429,
    },
    {
      id: "nmea0183",
      name: "NMEA 0183",
      extensions: [".nmea", ".nma"],
      languageDef: nmea0183Language,
      symbols: getNmea0183DocumentSymbols,
      hoverPos: getNmea0183Hover,
      validate: validateNmea0183,
    },
    {
      id: "rinex",
      name: "RINEX v2",
      extensions: [".obs", ".nav", ".rnx"],
      languageDef: rinexLanguage,
      symbols: getRinexDocumentSymbols,
      hoverPos: getRinexHover,
      validate: validateRinex,
    },
    {
      id: "irig106",
      name: "IRIG 106",
      extensions: [".tmats", ".tmt", ".irig106"],
      languageDef: irig106Language,
      symbols: getIrig106DocumentSymbols,
      hoverPos: (t, p) => getIrig106Hover(t, p.line, p.character),
      validate: validateIrig106,
    },
    {
      id: "endf6",
      name: "ENDF-6",
      extensions: [".endf", ".endf6", ".pendf"],
      languageDef: endf6Language,
      symbols: getEndf6DocumentSymbols,
      hoverPos: getEndf6Hover,
      validate: validateEndf6,
    },
    {
      id: "jcamp-dx",
      name: "JCAMP-DX",
      extensions: [".jdx", ".dx", ".jcm"],
      languageDef: jcampDxLanguage,
      symbols: getJcampDxDocumentSymbols,
      hoverPos: getJcampDxHover,
      validate: validateJcampDx,
    },
    {
      id: "iucr-cif",
      name: "IUCr CIF",
      extensions: [".mcif", ".icif", ".star"],
      languageDef: iucrCifLanguage,
      symbols: getIucrCifDocumentSymbols,
      hoverPos: getIucrCifHover,
      validate: validateIucrCif,
    },
    {
      id: "stl",
      name: "STL",
      extensions: [".stl"],
      languageDef: stlLanguage,
      symbols: getStlDocumentSymbols,
      hoverPos: getStlHover,
      validate: validateStl,
      handlers: {
        "modelscript/getCadComponents": (context: CadHandlerContext, params: CadHandlerParams) => {
          const text =
            params?.documentText ??
            params?.text ??
            context?.documentManager?.documents?.get?.(params?.uri ?? "")?.getText?.() ??
            "";
          if (typeof text !== "string" || !text.trim()) return [];
          const mesh = parseStlMesh(text);
          if (mesh.vertices.length < 9 || mesh.indices.length < 3) return [];
          const baseName = ((params?.uri ?? "").split("/").pop() ?? "StlMesh").replace(/\.stl$/i, "") || "StlMesh";
          return [
            {
              name: baseName,
              shapeType: "mesh",
              cad: {
                uri: params?.uri ?? `stl://${baseName}`,
                position: [0, 0, 0] as [number, number, number],
              },
              proceduralMesh: {
                vertices: Array.from(mesh.vertices),
                indices: Array.from(mesh.indices),
                normals: Array.from(mesh.normals),
                color: [0.66, 0.72, 0.8, 1] as [number, number, number, number],
                metallic: 0.25,
                roughness: 0.42,
              },
            },
          ];
        },
      },
    },
    {
      id: "obj",
      name: "Wavefront OBJ",
      extensions: [".obj", ".mtl"],
      languageDef: objLanguage,
      symbols: getObjDocumentSymbols,
      hoverPos: getObjHover,
      validate: validateObj,
      handlers: {
        "modelscript/getCadComponents": (context: CadHandlerContext, params: CadHandlerParams) => {
          const text =
            params?.documentText ??
            params?.text ??
            context?.documentManager?.documents?.get?.(params?.uri ?? "")?.getText?.() ??
            "";
          if (typeof text !== "string" || !text.trim()) return [];
          const defaultName =
            ((params?.uri ?? "").split("/").pop() ?? "ObjMesh").replace(/\.(obj|mtl)$/i, "") || "ObjMesh";
          const groups = parseObjMeshGroups(text, { defaultName });
          const seenNames = new Map<string, number>();
          return groups.map((g) => {
            const count = (seenNames.get(g.name) ?? 0) + 1;
            seenNames.set(g.name, count);
            const uniqueName = count === 1 ? g.name : `${g.name}#${count}`;
            return {
              name: uniqueName,
              shapeType: "mesh",
              cad: {
                uri: params?.uri ?? `obj://${uniqueName}`,
                position: [0, 0, 0] as [number, number, number],
              },
              proceduralMesh: {
                vertices: Array.from(g.vertices),
                indices: Array.from(g.indices),
                normals: Array.from(g.normals),
                color: g.color ?? ([0.66, 0.72, 0.8, 1] as [number, number, number, number]),
                metallic: 0.25,
                roughness: 0.42,
              },
            };
          });
        },
      },
    },
    {
      id: "ihex",
      name: "Intel HEX",
      extensions: [".hex", ".ihx", ".ihex"],
      languageDef: ihexLanguage,
      symbols: getIhexDocumentSymbols,
      hoverPos: getIhexHover,
      validate: validateIhex,
    },
    {
      id: "srec",
      name: "Motorola SREC",
      extensions: [".srec", ".s19", ".s28", ".s37"],
      languageDef: srecLanguage,
      symbols: getSrecDocumentSymbols,
      hoverPos: getSrecHover,
      validate: validateSrec,
    },
    {
      id: "jedec",
      name: "JEDEC JESD3",
      extensions: [".jed", ".jedec"],
      languageDef: jedecLanguage,
      symbols: getJedecDocumentSymbols,
      hoverPos: getJedecHover,
      validate: validateJedec,
    },
    {
      id: "asn1",
      name: "ASN.1",
      extensions: [".asn", ".asn1"],
      languageDef: asn1Language,
      symbols: getAsn1DocumentSymbols,
      hoverPos: getAsn1Hover,
      validate: validateAsn1,
    },
    {
      id: "simula67",
      name: "SIMULA 67",
      extensions: [".sim67", ".sim"],
      languageDef: simula67Language,
      symbols: getSimula67DocumentSymbols,
      hoverPos: getSimula67Hover,
      validate: validateSimula67,
    },
    {
      id: "mimic",
      name: "MIMIC / MIDAS",
      extensions: [".mim", ".mimic", ".midas"],
      languageDef: mimicLanguage,
      symbols: getMimicDocumentSymbols,
      hoverPos: getMimicHover,
      validate: validateMimic,
    },
    {
      id: "ascend",
      name: "ASCEND",
      extensions: [".a4c", ".a4l", ".asc"],
      languageDef: ascendLanguage,
      symbols: getAscendDocumentSymbols,
      hoverPos: getAscendHover,
      validate: validateAscend,
    },
    {
      id: "omola",
      name: "OMOLA",
      extensions: [".om", ".omola"],
      languageDef: omolaLanguage,
      symbols: getOmolaDocumentSymbols,
      hoverPos: getOmolaHover,
      validate: validateOmola,
    },
    {
      id: "bondgraph",
      name: "ENPORT / Bond Graph",
      extensions: [".bg", ".enp", ".enport"],
      languageDef: bondgraphLanguage,
      symbols: getBondgraphDocumentSymbols,
      hoverPos: getBondgraphHover,
      validate: validateBondgraph,
    },
    {
      id: "gasp4",
      name: "GASP IV",
      extensions: [".gasp", ".g4"],
      languageDef: gasp4Language,
      symbols: getGasp4DocumentSymbols,
      hoverPos: getGasp4Hover,
      validate: validateGasp4,
    },
    {
      id: "matlab",
      name: "Classic MATLAB M-File",
      extensions: [".m"],
      languageDef: matlabLanguage,
      symbols: getMatlabDocumentSymbols,
      hoverPos: getMatlabHover,
      validate: validateMatlab,
    },
    {
      id: "ada",
      name: "Ada 83 / Ada 95",
      extensions: [".adb", ".ads", ".ada"],
      languageDef: adaLanguage,
      symbols: getAdaDocumentSymbols,
      hoverPos: getAdaHover,
      validate: validateAda,
    },
    {
      id: "algol60",
      name: "ALGOL 60",
      extensions: [".alg", ".a60", ".algol"],
      languageDef: algol60Language,
      symbols: getAlgol60DocumentSymbols,
      hoverPos: getAlgol60Hover,
      validate: validateAlgol60,
    },
    {
      id: "apl",
      name: "APL",
      extensions: [".apl", ".aplf", ".dyalog"],
      languageDef: aplLanguage,
      symbols: getAplDocumentSymbols,
      hoverPos: getAplHover,
      validate: validateApl,
    },
    {
      id: "forth",
      name: "Forth",
      extensions: [".fth", ".4th", ".forth", ".fs"],
      languageDef: forthLanguage,
      symbols: getForthDocumentSymbols,
      hoverPos: getForthHover,
      validate: validateForth,
    },
    {
      id: "idl",
      name: "IDL (Interactive Data Language)",
      extensions: [".pro", ".idl"],
      languageDef: idlLanguage,
      symbols: getIdlDocumentSymbols,
      hoverPos: getIdlHover,
      validate: validateIdl,
    },
    {
      id: "plankalkul",
      name: "Plankalkul",
      extensions: [".pk", ".plk", ".plankalkul"],
      languageDef: plankalkulLanguage,
      symbols: getPlankalkulDocumentSymbols,
      hoverPos: getPlankalkulHover,
      validate: validatePlankalkul,
    },
    {
      id: "lisp",
      name: "LISP 1.5 / Macsyma",
      extensions: [".lsp", ".lisp", ".mac", ".max"],
      languageDef: lispLanguage,
      symbols: getLispDocumentSymbols,
      hoverPos: getLispHover,
      validate: validateLisp,
    },
    {
      id: "tle",
      name: "NORAD TLE",
      extensions: [".tle", ".3le"],
      languageDef: tleLanguage,
      symbols: getTleDocumentSymbols,
      hoverPos: getTleHover,
      validate: validateTle,
    },
    {
      id: "spice-kernels",
      name: "NASA JPL SPICE Text Kernels",
      extensions: [".tf", ".tpc", ".tls", ".tm", ".ti", ".tsc"],
      languageDef: spiceKernelsLanguage,
      symbols: getSpiceKernelsDocumentSymbols,
      hoverPos: getSpiceKernelsHover,
      validate: validateSpiceKernels,
    },
    {
      id: "avl",
      name: "Athena Vortex Lattice & XFOIL",
      extensions: [".avl", ".mass", ".run", ".airfoil"],
      languageDef: avlLanguage,
      symbols: getAvlDocumentSymbols,
      hoverPos: getAvlHover,
      validate: validateAvl,
    },
    {
      id: "origen",
      name: "ORNL ORIGEN / ORIGEN2",
      extensions: [".ori", ".origen", ".o2"],
      languageDef: origenLanguage,
      symbols: getOrigenDocumentSymbols,
      hoverPos: getOrigenHover,
      validate: validateOrigen,
    },
    {
      id: "pds3",
      name: "NASA PDS3 ODL",
      extensions: [".lbl", ".pds", ".odl"],
      languageDef: pds3Language,
      symbols: getPds3DocumentSymbols,
      hoverPos: getPds3Hover,
      validate: validatePds3,
    },
    {
      id: "palasm",
      name: "PALASM / ABEL / CUPL",
      extensions: [".pal", ".abl", ".pld", ".cupl"],
      languageDef: palasmLanguage,
      symbols: getPalasmDocumentSymbols,
      hoverPos: getPalasmHover,
      validate: validatePalasm,
    },
    {
      id: "blif",
      name: "BLIF",
      extensions: [".blif", ".mv"],
      languageDef: blifLanguage,
      symbols: getBlifDocumentSymbols,
      hoverPos: getBlifHover,
      validate: validateBlif,
    },
    {
      id: "sdf",
      name: "IEEE 1497 SDF",
      extensions: [".sdf", ".sdf3"],
      languageDef: sdfLanguage,
      symbols: getSdfDocumentSymbols,
      hoverPos: getSdfHover,
      validate: validateSdf,
    },
    {
      id: "lef-def",
      name: "Cadence LEF / DEF",
      extensions: [".lef", ".def"],
      languageDef: lefDefLanguage,
      symbols: getLefDefDocumentSymbols,
      hoverPos: getLefDefHover,
      validate: validateLefDef,
    },
    {
      id: "excellon",
      name: "Excellon NC Drill",
      extensions: [".drl", ".xln", ".exc"],
      languageDef: excellonLanguage,
      symbols: getExcellonDocumentSymbols,
      hoverPos: getExcellonHover,
      validate: validateExcellon,
    },
    {
      id: "hpgl",
      name: "HP-GL / HP-GL/2",
      extensions: [".hpgl", ".plt", ".hpg"],
      languageDef: hpglLanguage,
      symbols: getHpglDocumentSymbols,
      hoverPos: getHpglHover,
      validate: validateHpgl,
    },
    {
      id: "scpi",
      name: "SCPI / IEEE-488.2 GPIB",
      extensions: [".scpi", ".gpib"],
      languageDef: scpiLanguage,
      symbols: getScpiDocumentSymbols,
      hoverPos: getScpiHover,
      validate: validateScpi,
    },
    {
      id: "strudl",
      name: "MIT ICES STRUDL / GT STRUDL",
      extensions: [".strudl", ".gti"],
      languageDef: strudlLanguage,
      symbols: getStrudlDocumentSymbols,
      hoverPos: getStrudlHover,
      validate: validateStrudl,
    },
    {
      id: "sap",
      name: "UC Berkeley SAP IV / SAP2000",
      extensions: [".s2k", ".sap", ".sap4"],
      languageDef: sapLanguage,
      symbols: getSapDocumentSymbols,
      hoverPos: getSapHover,
      validate: validateSap,
    },
    {
      id: "vtk",
      name: "Legacy ASCII VTK",
      extensions: [".vtk"],
      languageDef: vtkLanguage,
      symbols: getVtkDocumentSymbols,
      hoverPos: getVtkHover,
      validate: validateVtk,
    },
    {
      id: "csound",
      name: "Csound / MUSIC-N",
      extensions: [".orc", ".sco", ".csd"],
      languageDef: csoundLanguage,
      symbols: getCsoundDocumentSymbols,
      hoverPos: getCsoundHover,
      validate: validateCsound,
    },
    {
      id: "zemax",
      name: "Zemax / CODE V",
      extensions: [".zmx", ".len", ".seq"],
      languageDef: zemaxLanguage,
      symbols: getZemaxDocumentSymbols,
      hoverPos: getZemaxHover,
      validate: validateZemax,
    },
    {
      id: "gamess",
      name: "GAMESS / MOPAC",
      extensions: [".gms", ".mop", ".zmat"],
      languageDef: gamessLanguage,
      symbols: getGamessDocumentSymbols,
      hoverPos: getGamessHover,
      validate: validateGamess,
    },
    {
      id: "fasta",
      name: "FASTA / FASTQ",
      extensions: [".fastq", ".fna", ".faa", ".fasta", ".fa"],
      languageDef: fastaLanguage,
      symbols: getFastaDocumentSymbols,
      hoverPos: getFastaHover,
      validate: validateFasta,
    },
  ];

  const registerLanguageDef =
    workspaceManager?.unifiedWorkspace && typeof workspaceManager.unifiedWorkspace.registerLanguageDef === "function"
      ? workspaceManager.unifiedWorkspace.registerLanguageDef.bind(workspaceManager.unifiedWorkspace)
      : undefined;

  for (const plugin of plugins) {
    register(plugin);
    if (registerLanguageDef && plugin.languageDef) {
      registerLanguageDef(plugin.id, plugin.languageDef as LanguageDefLike);
    }
  }
}
