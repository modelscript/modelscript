// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  allotropeLanguage,
  getAllotropeDocumentSymbols,
  getAllotropeHover,
  validateAllotrope,
} from "@modelscript/allotrope";
import {
  antimonyLanguage,
  getAntimonyDocumentSymbols,
  getAntimonyHover,
  validateAntimony,
} from "@modelscript/antimony";
import {
  autoprotocolLanguage,
  getAutoprotocolDocumentSymbols,
  getAutoprotocolHover,
  validateAutoprotocol,
} from "@modelscript/autoprotocol";
import { batchmlLanguage, getBatchmlDocumentSymbols, getBatchmlHover, validateBatchml } from "@modelscript/batchml";
import { bnglLanguage, getBnglDocumentSymbols, getBnglHover, validateBngl } from "@modelscript/bngl";
import {
  canteraLanguage,
  extractCanteraTheoryConstraints,
  getCanteraDocumentSymbols,
  getCanteraHover,
  validateCantera,
} from "@modelscript/cantera";
import { cellmlLanguage, getCellmlDocumentSymbols, getCellmlHover, validateCellml } from "@modelscript/cellml";
import { cobraLanguage, getCobraDocumentSymbols, getCobraHover, validateCobra } from "@modelscript/cobra";
import { dexpiLanguage, getDexpiDocumentSymbols, getDexpiHover, validateDexpi } from "@modelscript/dexpi";
import { dicomRtLanguage, getDicomRtDocumentSymbols, getDicomRtHover, validateDicomRt } from "@modelscript/dicom-rt";
import { dwsimLanguage, getDwsimDocumentSymbols, getDwsimHover, validateDwsim } from "@modelscript/dwsim";
import { febioLanguage, getFebioDocumentSymbols, getFebioHover, validateFebio } from "@modelscript/febio";
import { genbankLanguage, getGenbankDocumentSymbols, getGenbankHover, validateGenbank } from "@modelscript/genbank";
import { getGpromsDocumentSymbols, getGpromsHover, gpromsLanguage, validateGproms } from "@modelscript/gproms";
import { getGromacsDocumentSymbols, getGromacsHover, gromacsLanguage, validateGromacs } from "@modelscript/gromacs";
import { getIgtlDocumentSymbols, getIgtlHover, igtlLanguage, validateIgtl } from "@modelscript/igtl";
import { getInchiDocumentSymbols, getInchiHover, inchiLanguage, validateInchi } from "@modelscript/inchi";
import { getKappaDocumentSymbols, getKappaHover, kappaLanguage, validateKappa } from "@modelscript/kappa";
import { getLammpsDocumentSymbols, getLammpsHover, lammpsLanguage, validateLammps } from "@modelscript/lammps";
import { getMlxtranDocumentSymbols, getMlxtranHover, mlxtranLanguage, validateMlxtran } from "@modelscript/mlxtran";
import { getMmcifDocumentSymbols, getMmcifHover, mmcifLanguage, validateMmcif } from "@modelscript/mmcif";
import { getNiftiDocumentSymbols, getNiftiHover, niftiLanguage, validateNifti } from "@modelscript/nifti";
import {
  getNmodlDocumentSymbols,
  getNmodlHover,
  nmodlLanguage,
  provideNmodlCompletions,
  validateNmodl,
} from "@modelscript/nmodl";
import { getNmtranDocumentSymbols, getNmtranHover, nmtranLanguage, validateNmtran } from "@modelscript/nmtran";
import { getOpenSimDocumentSymbols, getOpenSimHover, openSimLanguage, validateOpenSim } from "@modelscript/opensim";
import { getPdbDocumentSymbols, getPdbHover, pdbLanguage, validatePdb } from "@modelscript/pdb";
import { getPharmmlDocumentSymbols, getPharmmlHover, pharmmlLanguage, validatePharmml } from "@modelscript/pharmml";
import { getPhreeqcDocumentSymbols, getPhreeqcHover, phreeqcLanguage, validatePhreeqc } from "@modelscript/phreeqc";
import {
  getPhysicellDocumentSymbols,
  getPhysicellHover,
  physicellLanguage,
  validatePhysicell,
} from "@modelscript/physicell";
import {
  getSbmlDocumentSymbols,
  getSbmlHover,
  sbmlActionHandlers,
  sbmlLanguage,
  validateSbml,
} from "@modelscript/sbml";
import { getSbolDocumentSymbols, getSbolHover, sbolLanguage, validateSbol } from "@modelscript/sbol";
import { getSedmlDocumentSymbols, getSedmlHover, sedmlLanguage, validateSedml } from "@modelscript/sedml";
import { getSmilesDocumentSymbols, getSmilesHover, smilesLanguage, validateSmiles } from "@modelscript/smiles";
import {
  getThermoMLDocumentSymbols,
  getThermoMLHover,
  thermomlLanguage,
  validateThermoML,
} from "@modelscript/thermoml";
import { getTopasDocumentSymbols, getTopasHover, topasLanguage, validateTopas } from "@modelscript/topas";
import type { WorkspaceManager } from "../../services/workspace-manager.js";
import { globalLanguageRegistry } from "../LanguageRegistry.js";
import { offsetToPos, registerStandardPlugin, toCompletionItems, toHover } from "../standard-plugin.js";
import { buildOpenSimCadComponents, simulateOpenSimWalkingGait } from "./opensim-3d-anatomy.js";

type OpenSimCadContext =
  | {
      code?: string;
      documentUri?: string;
      documentManager?: { documents?: { get?: (uri: string) => { getText?: () => string } | undefined } };
    }
  | null
  | undefined;
type OpenSimCadParams =
  | {
      documentText?: string;
      text?: string;
      uri?: string;
      atlasBaseUrl?: string;
      startTime?: number;
      stopTime?: number;
      interval?: number;
    }
  | null
  | undefined;

export const BIO_CHEM_MEDICAL_PLUGIN_IDS: readonly string[] = [
  "sbml",
  "antimony",
  "bngl",
  "cantera",
  "cellml",
  "dicom-rt",
  "febio",
  "genbank",
  "gproms",
  "igtl",
  "nifti",
  "nmtran",
  "opensim",
  "pdb",
  "phreeqc",
  "sbol",
  "sedml",
  "smiles",
  "topas",
  "mlxtran",
  "nmodl",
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
];

/**
 * Registers the 35 chemistry, systems/synthetic biology, pharmacology, radiology, and medical language plugins.
 */
export function registerBioChemMedicalPlugins(workspaceManager?: WorkspaceManager): void {
  // 1. SBML
  registerStandardPlugin({
    id: "sbml",
    name: "SBML",
    extensions: [".sbml", ".xml"],
    languageDef: sbmlLanguage,
    symbols: getSbmlDocumentSymbols,
    hoverPos: getSbmlHover,
    validateWithTree: validateSbml,
    actionHandlers: sbmlActionHandlers,
  });

  // 2. Antimony
  registerStandardPlugin({
    id: "antimony",
    name: "Antimony",
    extensions: [".ant"],
    languageDef: antimonyLanguage,
    symbols: getAntimonyDocumentSymbols,
    validate: validateAntimony,
    customHandlers: {
      hover: (offset: number, text: string) => getAntimonyHover(text, offsetToPos(text, offset)),
    },
  });

  // 3. BNGL
  registerStandardPlugin({
    id: "bngl",
    name: "BNGL",
    extensions: [".bngl"],
    languageDef: bnglLanguage,
    symbols: getBnglDocumentSymbols,
    validate: validateBngl,
    customHandlers: {
      hover: (offset: number, text: string) => getBnglHover(text, offsetToPos(text, offset)),
    },
  });

  // 4. Cantera
  registerStandardPlugin({
    id: "cantera",
    name: "Cantera",
    extensions: [".cti", ".ctml"],
    languageDef: canteraLanguage,
    extractTheoryConstraints: extractCanteraTheoryConstraints,
    symbols: getCanteraDocumentSymbols,
    validate: validateCantera,
    customHandlers: {
      hover: (offset: number, text: string) => getCanteraHover(text, offsetToPos(text, offset)),
    },
  });

  // 5. CellML
  registerStandardPlugin({
    id: "cellml",
    name: "CellML",
    extensions: [".cellml"],
    languageDef: cellmlLanguage,
    symbols: getCellmlDocumentSymbols,
    hoverOffset: getCellmlHover,
    validateWithTree: validateCellml,
  });

  // 6. DICOM-RT
  registerStandardPlugin({
    id: "dicom-rt",
    name: "DICOM-RT",
    extensions: [".dcm.json", ".dicom-rt", ".rtplan.json", ".rtdose.json", ".rtstruct.json"],
    languageDef: dicomRtLanguage,
    symbols: getDicomRtDocumentSymbols,
    hoverOffset: getDicomRtHover,
    validateWithTree: validateDicomRt,
  });

  // 7. FEBio
  registerStandardPlugin({
    id: "febio",
    name: "FEBio",
    extensions: [".feb"],
    languageDef: febioLanguage,
    symbols: getFebioDocumentSymbols,
    hoverOffset: getFebioHover,
    validateWithTree: validateFebio,
  });

  // 8. GenBank
  registerStandardPlugin({
    id: "genbank",
    name: "GenBank",
    extensions: [".gb", ".gbk", ".genbank"],
    languageDef: genbankLanguage,
    symbols: getGenbankDocumentSymbols,
    validate: validateGenbank,
    customHandlers: {
      hover: (offset: number, text: string) => toHover(getGenbankHover(text, offsetToPos(text, offset))),
    },
  });

  // 9. gPROMS
  registerStandardPlugin({
    id: "gproms",
    name: "gPROMS",
    extensions: [".gPROMS", ".gproms"],
    languageDef: gpromsLanguage,
    symbols: getGpromsDocumentSymbols,
    validate: validateGproms,
    customHandlers: {
      hover: (offset: number, text: string) => toHover(getGpromsHover(text, offsetToPos(text, offset))),
    },
  });

  // 10. OpenIGTLink (IGTL)
  registerStandardPlugin({
    id: "igtl",
    name: "OpenIGTLink",
    extensions: [".igtl", ".igtl.json"],
    languageDef: igtlLanguage,
    symbols: getIgtlDocumentSymbols,
    hoverOffset: getIgtlHover,
    validateWithTree: validateIgtl,
  });

  // 11. NIfTI
  registerStandardPlugin({
    id: "nifti",
    name: "NIfTI",
    extensions: [".nii", ".nii.json"],
    languageDef: niftiLanguage,
    symbols: getNiftiDocumentSymbols,
    hoverOffset: getNiftiHover,
    validate: validateNifti,
  });

  // 12. NM-TRAN
  registerStandardPlugin({
    id: "nmtran",
    name: "NM-TRAN",
    extensions: [".ctl", ".nmtran"],
    languageDef: nmtranLanguage,
    symbols: getNmtranDocumentSymbols,
    validate: validateNmtran,
    customHandlers: {
      hover: (offset: number, text: string) => toHover(getNmtranHover(text, offsetToPos(text, offset))),
    },
  });

  // 13. OpenSim
  registerStandardPlugin({
    id: "opensim",
    name: "OpenSim",
    extensions: [".osim"],
    languageDef: openSimLanguage,
    symbols: getOpenSimDocumentSymbols,
    hoverOffset: getOpenSimHover,
    validateWithTree: validateOpenSim,
    handlers: {
      "modelscript/getCadComponents": async (context: OpenSimCadContext, params: OpenSimCadParams) => {
        const text =
          params?.documentText ??
          params?.text ??
          context?.documentManager?.documents?.get?.(params?.uri ?? "")?.getText?.() ??
          "";
        if (typeof text !== "string" || !text.trim()) return [];
        return buildOpenSimCadComponents(text, { uri: params?.uri, atlasBaseUrl: params?.atlasBaseUrl });
      },
      "modelscript/simulate": async (context: OpenSimCadContext, params: OpenSimCadParams) => {
        const text =
          context?.code ??
          params?.documentText ??
          params?.text ??
          context?.documentManager?.documents?.get?.(params?.uri ?? "")?.getText?.() ??
          "";
        if (typeof text !== "string" || !text.trim()) return null;
        return simulateOpenSimWalkingGait(text, {
          uri: context?.documentUri ?? params?.uri,
          startTime: params?.startTime,
          stopTime: params?.stopTime,
          interval: params?.interval,
        });
      },
    },
  });

  // 14. PDB
  registerStandardPlugin({
    id: "pdb",
    name: "PDB",
    extensions: [".pdb", ".ent"],
    languageDef: pdbLanguage,
    symbols: getPdbDocumentSymbols,
    validate: validatePdb,
    customHandlers: {
      hover: (offset: number, text: string) => toHover(getPdbHover(text, offsetToPos(text, offset))),
    },
  });

  // 15. PHREEQC
  registerStandardPlugin({
    id: "phreeqc",
    name: "PHREEQC",
    extensions: [".pqi", ".phreeqc"],
    languageDef: phreeqcLanguage,
    symbols: getPhreeqcDocumentSymbols,
    validate: validatePhreeqc,
    customHandlers: {
      hover: (offset: number, text: string) => toHover(getPhreeqcHover(text, offsetToPos(text, offset))),
    },
  });

  // 16. SBOL
  registerStandardPlugin({
    id: "sbol",
    name: "SBOL",
    extensions: [".sbol", ".sbol.xml"],
    languageDef: sbolLanguage,
    symbols: getSbolDocumentSymbols,
    validateWithTree: validateSbol,
    customHandlers: {
      hover: (offset: number, text: string) => toHover(getSbolHover(text, offsetToPos(text, offset))),
    },
  });

  // 17. SED-ML
  registerStandardPlugin({
    id: "sedml",
    name: "SED-ML",
    extensions: [".sedml"],
    languageDef: sedmlLanguage,
    symbols: getSedmlDocumentSymbols,
    validateWithTree: validateSedml,
    customHandlers: {
      hover: (offset: number, text: string) => toHover(getSedmlHover(text, offsetToPos(text, offset))),
    },
  });

  // 18. SMILES
  registerStandardPlugin({
    id: "smiles",
    name: "SMILES",
    extensions: [".smi", ".smiles"],
    languageDef: smilesLanguage,
    symbols: getSmilesDocumentSymbols,
    validate: validateSmiles,
    customHandlers: {
      hover: (offset: number, text: string) => toHover(getSmilesHover(text, offsetToPos(text, offset))),
    },
  });

  // 19. TOPAS
  registerStandardPlugin({
    id: "topas",
    name: "TOPAS",
    extensions: [".topas", ".tps"],
    languageDef: topasLanguage,
    symbols: getTopasDocumentSymbols,
    hoverOffset: getTopasHover,
    validate: validateTopas,
  });

  // 20. Monolix MLXTRAN
  registerStandardPlugin({
    id: "mlxtran",
    name: "MLXTRAN",
    extensions: [".mlxtran"],
    languageDef: mlxtranLanguage,
    symbols: getMlxtranDocumentSymbols,
    validate: validateMlxtran,
    customHandlers: {
      hover: (offset: number, text: string) => toHover(getMlxtranHover(text, offsetToPos(text, offset))),
    },
  });

  // 21. NMODL
  registerStandardPlugin({
    id: "nmodl",
    name: "NMODL",
    extensions: [".nmodl", ".mod"],
    languageDef: nmodlLanguage,
    symbols: getNmodlDocumentSymbols,
    hoverPos: getNmodlHover,
    validate: validateNmodl,
    customHandlers: {
      complete: (offset: number, text: string) =>
        toCompletionItems(provideNmodlCompletions(text, offsetToPos(text, offset))),
    },
  });

  // 22. DEXPI
  registerStandardPlugin({
    id: "dexpi",
    name: "DEXPI / Proteus P&ID",
    extensions: [".dexpi", ".pid.xml"],
    languageDef: dexpiLanguage,
    symbols: getDexpiDocumentSymbols,
    hoverPos: getDexpiHover,
    validateWithTree: validateDexpi,
  });

  // 23. BatchML
  registerStandardPlugin({
    id: "batchml",
    name: "ISA-88 BatchML",
    extensions: [".batchml", ".b2mml.xml"],
    languageDef: batchmlLanguage,
    symbols: getBatchmlDocumentSymbols,
    hoverPos: getBatchmlHover,
    validateWithTree: validateBatchml,
  });

  // 24. DWSIM
  registerStandardPlugin({
    id: "dwsim",
    name: "DWSIM",
    extensions: [".dwxmz", ".dwsim.xml", ".xml"],
    languageDef: dwsimLanguage,
    symbols: getDwsimDocumentSymbols,
    hoverPos: getDwsimHover,
    validateWithTree: validateDwsim,
  });

  // 25. ThermoML
  registerStandardPlugin({
    id: "thermoml",
    name: "ThermoML",
    extensions: [".thermoml", ".tml.xml", ".xml"],
    languageDef: thermomlLanguage,
    symbols: getThermoMLDocumentSymbols,
    hoverPos: getThermoMLHover,
    validateWithTree: validateThermoML,
  });

  // 26. LAMMPS
  registerStandardPlugin({
    id: "lammps",
    name: "LAMMPS",
    extensions: [".in", ".lmp", ".lammps"],
    languageDef: lammpsLanguage,
    symbols: getLammpsDocumentSymbols,
    hoverPos: getLammpsHover,
    validate: validateLammps,
  });

  // 27. GROMACS
  registerStandardPlugin({
    id: "gromacs",
    name: "GROMACS",
    extensions: [".mdp", ".top", ".itp"],
    languageDef: gromacsLanguage,
    symbols: getGromacsDocumentSymbols,
    hoverPos: getGromacsHover,
    validate: validateGromacs,
  });

  // 28. InChI / SMARTS / SMIRKS
  registerStandardPlugin({
    id: "inchi",
    name: "InChI",
    extensions: [".inchi", ".smarts", ".smirks"],
    languageDef: inchiLanguage,
    symbols: getInchiDocumentSymbols,
    hoverPos: getInchiHover,
    validate: validateInchi,
  });

  // 29. PharmML
  registerStandardPlugin({
    id: "pharmml",
    name: "PharmML",
    extensions: [".pharmml", ".xml"],
    languageDef: pharmmlLanguage,
    symbols: getPharmmlDocumentSymbols,
    hoverPos: getPharmmlHover,
    validateWithTree: validatePharmml,
  });

  // 30. mmCIF
  registerStandardPlugin({
    id: "mmcif",
    name: "mmCIF",
    extensions: [".cif", ".mmcif"],
    languageDef: mmcifLanguage,
    symbols: getMmcifDocumentSymbols,
    hoverPos: getMmcifHover,
    validate: validateMmcif,
  });

  // 31. COBRA / Escher
  registerStandardPlugin({
    id: "cobra",
    name: "COBRA",
    extensions: [".cobra.json", ".escher.json", ".cobra", ".escher"],
    languageDef: cobraLanguage,
    symbols: getCobraDocumentSymbols,
    hoverPos: getCobraHover,
    validate: validateCobra,
  });

  // 32. Kappa
  registerStandardPlugin({
    id: "kappa",
    name: "Kappa",
    extensions: [".ka"],
    languageDef: kappaLanguage,
    symbols: getKappaDocumentSymbols,
    hoverPos: getKappaHover,
    validate: validateKappa,
  });

  // 33. Autoprotocol
  registerStandardPlugin({
    id: "autoprotocol",
    name: "Autoprotocol",
    extensions: [".ap.json", ".autoprotocol.json"],
    languageDef: autoprotocolLanguage,
    symbols: getAutoprotocolDocumentSymbols,
    hoverPos: getAutoprotocolHover,
    validate: validateAutoprotocol,
  });

  // 34. Allotrope ASM
  registerStandardPlugin({
    id: "allotrope",
    name: "Allotrope ASM",
    extensions: [".asm.json", ".allotrope.json"],
    languageDef: allotropeLanguage,
    symbols: getAllotropeDocumentSymbols,
    hoverPos: getAllotropeHover,
    validateWithTree: validateAllotrope,
  });

  // 35. PhysiCell / MultiCellDS
  registerStandardPlugin({
    id: "physicell",
    name: "PhysiCell",
    extensions: [".physicell.xml", ".multicellds.xml", ".xml"],
    languageDef: physicellLanguage,
    symbols: getPhysicellDocumentSymbols,
    hoverPos: getPhysicellHover,
    validateWithTree: validatePhysicell,
  });

  if (
    workspaceManager?.unifiedWorkspace &&
    typeof workspaceManager.unifiedWorkspace.registerLanguageDef === "function"
  ) {
    for (const id of BIO_CHEM_MEDICAL_PLUGIN_IDS) {
      const plugin = globalLanguageRegistry.getPluginById(id);
      if (plugin?.languageDef) {
        workspaceManager.unifiedWorkspace.registerLanguageDef(plugin.id, plugin.languageDef);
      }
    }
  }
}
