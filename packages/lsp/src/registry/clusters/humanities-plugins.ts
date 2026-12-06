// SPDX-License-Identifier: AGPL-3.0-or-later

import { abcLanguage, getAbcCompletions, getAbcDocumentSymbols, getAbcHover, validateAbc } from "@modelscript/abc";
import {
  annisqlLanguage,
  getAnnisqlCompletions,
  getAnnisqlDocumentSymbols,
  getAnnisqlHover,
  validateAnnisql,
} from "@modelscript/annisql";
import {
  bibtexLanguage,
  getBibtexCompletions,
  getBibtexDefinition,
  getBibtexDocumentSymbols,
  getBibtexHover,
  lintBibtexDocument,
  lintBibtexSource,
} from "@modelscript/bibtex";
import {
  cidocCrmLanguage,
  getCidocCrmCompletions,
  getCidocCrmDefinition,
  getCidocCrmDocumentSymbols,
  getCidocCrmHover,
  lintCidocCrmDocument,
  lintCidocCrmSource,
} from "@modelscript/cidoc-crm";
import {
  citygmlLanguage,
  getCityGmlCompletions,
  getCityGmlDocumentSymbols,
  getCityGmlHover,
  validateCityGml,
} from "@modelscript/citygml";
import {
  cldfLanguage,
  getCldfCompletions,
  getCldfDocumentSymbols,
  getCldfHover,
  validateCldf,
} from "@modelscript/cldf";
import {
  conlluLanguage,
  getConlluCompletions,
  getConlluDefinition,
  getConlluDocumentSymbols,
  getConlluHover,
  lintConlluDocument,
  lintConlluSource,
} from "@modelscript/conllu";
import { cqpLanguage, getCqpCompletions, getCqpDocumentSymbols, getCqpHover, validateCqp } from "@modelscript/cqp";
import { ctsLanguage, getCtsCompletions, getCtsDocumentSymbols, getCtsHover, validateCts } from "@modelscript/cts";
import {
  eacCpfLanguage,
  getEacCpfCompletions,
  getEacCpfDocumentSymbols,
  getEacCpfHover,
  validateEacCpf,
} from "@modelscript/eac-cpf";
import {
  ead3Language,
  getEad3Completions,
  getEad3DocumentSymbols,
  getEad3Hover,
  validateEad3,
} from "@modelscript/ead3";
import {
  edtfLanguage,
  getEdtfCompletions,
  getEdtfDocumentSymbols,
  getEdtfHover,
  lintEdtfDocument,
  lintEdtfSource,
} from "@modelscript/edtf";
import {
  elanLanguage,
  getElanCompletions,
  getElanDocumentSymbols,
  getElanHover,
  validateElan,
} from "@modelscript/elan";
import {
  fountainLanguage,
  getFountainCompletions,
  getFountainDocumentSymbols,
  getFountainHover,
  validateFountain,
} from "@modelscript/fountain";
import {
  gedcomLanguage,
  getGedcomCompletions,
  getGedcomDefinition,
  getGedcomDocumentSymbols,
  getGedcomHover,
  validateGedcom,
} from "@modelscript/gedcom";
import {
  getHarrisMatrixCompletions,
  getHarrisMatrixDefinition,
  getHarrisMatrixDocumentSymbols,
  getHarrisMatrixHover,
  harrisMatrixLanguage,
  lintHarrisMatrixDocument,
} from "@modelscript/harris-matrix";
import {
  getHumdrumCompletions,
  getHumdrumDocumentSymbols,
  getHumdrumHover,
  humdrumLanguage,
  validateHumdrum,
} from "@modelscript/humdrum";
import {
  getIiifCompletions,
  getIiifDefinition,
  getIiifDocumentSymbols,
  getIiifHover,
  iiifLanguage,
  lintIiifDocument,
  lintIiifSource,
} from "@modelscript/iiif";
import {
  getLilypondCompletions,
  getLilypondDocumentSymbols,
  getLilypondHover,
  lilypondLanguage,
  validateLilypond,
} from "@modelscript/lilypond";
import {
  getLmnlCompletions,
  getLmnlDocumentSymbols,
  getLmnlHover,
  lmnlLanguage,
  validateLmnl,
} from "@modelscript/lmnl";
import { getLpfCompletions, getLpfDocumentSymbols, getLpfHover, lpfLanguage, validateLpf } from "@modelscript/lpf";
import {
  getMeiCompletions,
  getMeiDocumentSymbols,
  getMeiHover,
  lintMeiDocument,
  lintMeiSource,
  meiLanguage,
} from "@modelscript/mei";
import {
  getModsCompletions,
  getModsDocumentSymbols,
  getModsHover,
  modsLanguage,
  validateMods,
} from "@modelscript/mods";
import {
  getMusicXmlCompletions,
  getMusicXmlDocumentSymbols,
  getMusicXmlHover,
  musicxmlLanguage,
  validateMusicXml,
} from "@modelscript/musicxml";
import {
  getOntolexCompletions,
  getOntolexDefinition,
  getOntolexDocumentSymbols,
  getOntolexHover,
  ontolexLanguage,
  validateOntolex,
} from "@modelscript/ontolex";
import { getRisCompletions, getRisDocumentSymbols, getRisHover, risLanguage, validateRis } from "@modelscript/ris";
import {
  getTagmlCompletions,
  getTagmlDocumentSymbols,
  getTagmlHover,
  tagmlLanguage,
  validateTagml,
} from "@modelscript/tagml";
import {
  getTeiCompletions,
  getTeiDefinition,
  getTeiDocumentSymbols,
  getTeiHover,
  lintTeiDocument,
  lintTeiSource,
  teiLanguage,
} from "@modelscript/tei";
import {
  getTextGridCompletions,
  getTextGridDocumentSymbols,
  getTextGridHover,
  textgridLanguage,
  validateTextGrid,
} from "@modelscript/textgrid";
import type { WorkspaceManager } from "../../services/workspace-manager.js";
import { globalLanguageRegistry, type PluginCustomHandlers } from "../LanguageRegistry.js";
import { offsetToPos, registerStandardPlugin, toCompletionItems } from "../standard-plugin.js";

export const HUMANITIES_PLUGIN_IDS: readonly string[] = [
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
];

type DefinitionFn = NonNullable<PluginCustomHandlers["definition"]>;

/**
 * Registers all 29 Digital Humanities & Cultural Heritage language plugins.
 */
export function registerHumanitiesPlugins(workspaceManager?: WorkspaceManager): void {
  // 1. TEI-XML / EpiDoc
  registerStandardPlugin({
    id: "tei",
    name: "TEI-XML / EpiDoc",
    extensions: [".tei", ".epidoc.xml"],
    languageDef: teiLanguage,
    symbols: getTeiDocumentSymbols,
    hoverPos: getTeiHover,
    validateWithTree: (text: string, tree?: { rootNode?: Parameters<typeof lintTeiDocument>[0] }) =>
      tree?.rootNode ? lintTeiDocument(tree.rootNode, text) : lintTeiSource(text),
    customHandlers: {
      complete: (offset: number, text: string) => toCompletionItems(getTeiCompletions(text, offsetToPos(text, offset))),
      definition: ((offset: number, text: string, uri?: string) =>
        getTeiDefinition(text, offsetToPos(text, offset), uri)) as unknown as DefinitionFn,
    },
  });

  // 2. BibTeX / BibLaTeX
  registerStandardPlugin({
    id: "bibtex",
    name: "BibTeX",
    extensions: [".bib"],
    languageDef: bibtexLanguage,
    symbols: getBibtexDocumentSymbols,
    hoverPos: getBibtexHover,
    validateWithTree: (text: string, tree?: { rootNode?: Parameters<typeof lintBibtexDocument>[0] }) =>
      tree?.rootNode ? lintBibtexDocument(tree.rootNode, text) : lintBibtexSource(text),
    customHandlers: {
      complete: (offset: number, text: string) =>
        toCompletionItems(getBibtexCompletions(text, offsetToPos(text, offset))),
      definition: ((offset: number, text: string, uri?: string) =>
        getBibtexDefinition(text, offsetToPos(text, offset), uri)) as unknown as DefinitionFn,
    },
  });

  // 3. EDTF (ISO 8601-2)
  registerStandardPlugin({
    id: "edtf",
    name: "EDTF",
    extensions: [".edtf"],
    languageDef: edtfLanguage,
    symbols: getEdtfDocumentSymbols,
    hoverPos: getEdtfHover,
    validateWithTree: (text: string, tree?: { rootNode?: Parameters<typeof lintEdtfDocument>[0] }) =>
      tree?.rootNode ? lintEdtfDocument(tree.rootNode, text) : lintEdtfSource(text),
    customHandlers: {
      complete: (offset: number, text: string) =>
        toCompletionItems(getEdtfCompletions(text, offsetToPos(text, offset))),
    },
  });

  // 4. CoNLL-U (Universal Dependencies)
  registerStandardPlugin({
    id: "conllu",
    name: "CoNLL-U",
    extensions: [".conllu"],
    languageDef: conlluLanguage,
    symbols: getConlluDocumentSymbols,
    hoverPos: getConlluHover,
    validateWithTree: (text: string, tree?: { rootNode?: Parameters<typeof lintConlluDocument>[0] }) =>
      tree?.rootNode ? lintConlluDocument(tree.rootNode, text) : lintConlluSource(text),
    customHandlers: {
      complete: (offset: number, text: string) =>
        toCompletionItems(getConlluCompletions(text, offsetToPos(text, offset))),
      definition: ((offset: number, text: string, uri?: string) =>
        getConlluDefinition(text, offsetToPos(text, offset), uri)) as unknown as DefinitionFn,
    },
  });

  // 5. MEI (Music Encoding Initiative)
  registerStandardPlugin({
    id: "mei",
    name: "MEI",
    extensions: [".mei"],
    languageDef: meiLanguage,
    symbols: getMeiDocumentSymbols,
    hoverPos: getMeiHover,
    validateWithTree: (text: string, tree?: { rootNode?: Parameters<typeof lintMeiDocument>[0] }) =>
      tree?.rootNode ? lintMeiDocument(tree.rootNode, text) : lintMeiSource(text),
    customHandlers: {
      complete: (offset: number, text: string) => toCompletionItems(getMeiCompletions(text, offsetToPos(text, offset))),
    },
  });

  // 6. Harris Matrix
  registerStandardPlugin({
    id: "harris-matrix",
    name: "Harris Matrix",
    extensions: [".hm", ".harris"],
    languageDef: harrisMatrixLanguage,
    symbols: getHarrisMatrixDocumentSymbols,
    hoverPos: getHarrisMatrixHover,
    validateWithTree: (text: string, tree?: { rootNode?: Parameters<typeof lintHarrisMatrixDocument>[0] }) =>
      tree?.rootNode ? lintHarrisMatrixDocument(tree.rootNode, text) : [],
    customHandlers: {
      complete: (offset: number, text: string) =>
        toCompletionItems(getHarrisMatrixCompletions(text, offsetToPos(text, offset))),
      definition: ((offset: number, text: string, uri?: string) =>
        getHarrisMatrixDefinition(text, offsetToPos(text, offset), uri)) as unknown as DefinitionFn,
    },
  });

  // 7. CIDOC-CRM (ISO 21127)
  registerStandardPlugin({
    id: "cidoc-crm",
    name: "CIDOC-CRM",
    extensions: [".crm", ".cidoc"],
    languageDef: cidocCrmLanguage,
    symbols: getCidocCrmDocumentSymbols,
    hoverPos: getCidocCrmHover,
    validateWithTree: (text: string, tree?: { rootNode?: Parameters<typeof lintCidocCrmDocument>[0] }) =>
      tree?.rootNode ? lintCidocCrmDocument(tree.rootNode, text) : lintCidocCrmSource(text),
    customHandlers: {
      complete: (offset: number, text: string) =>
        toCompletionItems(getCidocCrmCompletions(text, offsetToPos(text, offset))),
      definition: ((offset: number, text: string, uri?: string) =>
        getCidocCrmDefinition(text, offsetToPos(text, offset), uri)) as unknown as DefinitionFn,
    },
  });

  // 8. IIIF Presentation API 3.0
  registerStandardPlugin({
    id: "iiif",
    name: "IIIF Manifest",
    extensions: [".iiif.json", ".iiif"],
    languageDef: iiifLanguage,
    symbols: getIiifDocumentSymbols,
    hoverPos: getIiifHover,
    validateWithTree: (text: string, tree?: { rootNode?: Parameters<typeof lintIiifDocument>[0] }) =>
      tree?.rootNode ? lintIiifDocument(tree.rootNode, text) : lintIiifSource(text),
    customHandlers: {
      complete: (offset: number, text: string) =>
        toCompletionItems(getIiifCompletions(text, offsetToPos(text, offset))),
      definition: ((offset: number, text: string, uri?: string) =>
        getIiifDefinition(text, offsetToPos(text, offset), uri)) as unknown as DefinitionFn,
    },
  });

  // 9. TAGML (Overlapping Markup)
  registerStandardPlugin({
    id: "tagml",
    name: "TAGML",
    extensions: [".tagml"],
    languageDef: tagmlLanguage,
    symbols: getTagmlDocumentSymbols,
    hoverPos: getTagmlHover,
    validate: validateTagml,
    customHandlers: {
      complete: (offset: number, text: string) =>
        toCompletionItems(getTagmlCompletions(text, offsetToPos(text, offset))),
    },
  });

  // 10. CTS / CITE (.cex)
  registerStandardPlugin({
    id: "cts",
    name: "CTS / CITE",
    extensions: [".cex"],
    languageDef: ctsLanguage,
    symbols: getCtsDocumentSymbols,
    hoverPos: getCtsHover,
    validate: validateCts,
    customHandlers: {
      complete: (offset: number, text: string) => toCompletionItems(getCtsCompletions(text, offsetToPos(text, offset))),
    },
  });

  // 11. EAD3 (Encoded Archival Description)
  registerStandardPlugin({
    id: "ead3",
    name: "EAD3",
    extensions: [".ead", ".ead3.xml"],
    languageDef: ead3Language,
    symbols: getEad3DocumentSymbols,
    hoverPos: getEad3Hover,
    validate: validateEad3,
    customHandlers: {
      complete: (offset: number, text: string) =>
        toCompletionItems(getEad3Completions(text, offsetToPos(text, offset))),
    },
  });

  // 12. ELAN (.eaf)
  registerStandardPlugin({
    id: "elan",
    name: "ELAN",
    extensions: [".eaf"],
    languageDef: elanLanguage,
    symbols: getElanDocumentSymbols,
    hoverPos: getElanHover,
    validate: validateElan,
    customHandlers: {
      complete: (offset: number, text: string) =>
        toCompletionItems(getElanCompletions(text, offsetToPos(text, offset))),
    },
  });

  // 13. CLDF (.cldf.json)
  registerStandardPlugin({
    id: "cldf",
    name: "CLDF",
    extensions: [".cldf.json"],
    languageDef: cldfLanguage,
    symbols: getCldfDocumentSymbols,
    hoverPos: getCldfHover,
    validate: validateCldf,
    customHandlers: {
      complete: (offset: number, text: string) =>
        toCompletionItems(getCldfCompletions(text, offsetToPos(text, offset))),
    },
  });

  // 14. CQP (Corpus Query Processor)
  registerStandardPlugin({
    id: "cqp",
    name: "CQP",
    extensions: [".cqp"],
    languageDef: cqpLanguage,
    symbols: getCqpDocumentSymbols,
    hoverPos: getCqpHover,
    validate: validateCqp,
    customHandlers: {
      complete: (offset: number, text: string) => toCompletionItems(getCqpCompletions(text, offsetToPos(text, offset))),
    },
  });

  // 15. Humdrum **kern
  registerStandardPlugin({
    id: "humdrum",
    name: "Humdrum",
    extensions: [".krn"],
    languageDef: humdrumLanguage,
    symbols: getHumdrumDocumentSymbols,
    hoverPos: getHumdrumHover,
    validate: validateHumdrum,
    customHandlers: {
      complete: (offset: number, text: string) =>
        toCompletionItems(getHumdrumCompletions(text, offsetToPos(text, offset))),
    },
  });

  // 16. Fountain
  registerStandardPlugin({
    id: "fountain",
    name: "Fountain",
    extensions: [".fountain"],
    languageDef: fountainLanguage,
    symbols: getFountainDocumentSymbols,
    hoverPos: getFountainHover,
    validate: validateFountain,
    customHandlers: {
      complete: (offset: number, text: string) =>
        toCompletionItems(getFountainCompletions(text, offsetToPos(text, offset))),
    },
  });

  // 17. Linked Places Format (LPF / GeoJSON-T)
  registerStandardPlugin({
    id: "lpf",
    name: "Linked Places Format",
    extensions: [".lpf.json"],
    languageDef: lpfLanguage,
    symbols: getLpfDocumentSymbols,
    hoverPos: getLpfHover,
    validate: validateLpf,
    customHandlers: {
      complete: (offset: number, text: string) => toCompletionItems(getLpfCompletions(text, offsetToPos(text, offset))),
    },
  });

  // 18. GEDCOM
  registerStandardPlugin({
    id: "gedcom",
    name: "GEDCOM",
    extensions: [".ged", ".gedcom"],
    languageDef: gedcomLanguage,
    symbols: getGedcomDocumentSymbols,
    hoverPos: getGedcomHover,
    validate: validateGedcom,
    customHandlers: {
      complete: (offset: number, text: string) =>
        toCompletionItems(getGedcomCompletions(text, offsetToPos(text, offset))),
      definition: ((offset: number, text: string, uri?: string) =>
        getGedcomDefinition(text, offsetToPos(text, offset), uri)) as unknown as DefinitionFn,
    },
  });

  // 19. EAC-CPF (Encoded Archival Context)
  registerStandardPlugin({
    id: "eac-cpf",
    name: "EAC-CPF",
    extensions: [".eac-cpf.xml"],
    languageDef: eacCpfLanguage,
    symbols: getEacCpfDocumentSymbols,
    hoverPos: getEacCpfHover,
    validate: validateEacCpf,
    customHandlers: {
      complete: (offset: number, text: string) =>
        toCompletionItems(getEacCpfCompletions(text, offsetToPos(text, offset))),
    },
  });

  // 20. MODS
  registerStandardPlugin({
    id: "mods",
    name: "MODS",
    extensions: [".mods", ".mods.xml"],
    languageDef: modsLanguage,
    symbols: getModsDocumentSymbols,
    hoverPos: getModsHover,
    validate: validateMods,
    customHandlers: {
      complete: (offset: number, text: string) =>
        toCompletionItems(getModsCompletions(text, offsetToPos(text, offset))),
    },
  });

  // 21. RIS
  registerStandardPlugin({
    id: "ris",
    name: "RIS",
    extensions: [".ris"],
    languageDef: risLanguage,
    symbols: getRisDocumentSymbols,
    hoverPos: getRisHover,
    validate: validateRis,
    customHandlers: {
      complete: (offset: number, text: string) => toCompletionItems(getRisCompletions(text, offsetToPos(text, offset))),
    },
  });

  // 22. LMNL
  registerStandardPlugin({
    id: "lmnl",
    name: "LMNL",
    extensions: [".lmnl"],
    languageDef: lmnlLanguage,
    symbols: getLmnlDocumentSymbols,
    hoverPos: getLmnlHover,
    validate: validateLmnl,
    customHandlers: {
      complete: (offset: number, text: string) =>
        toCompletionItems(getLmnlCompletions(text, offsetToPos(text, offset))),
    },
  });

  // 23. Praat TextGrid
  registerStandardPlugin({
    id: "textgrid",
    name: "Praat TextGrid",
    extensions: [".textgrid"],
    languageDef: textgridLanguage,
    symbols: getTextGridDocumentSymbols,
    hoverPos: getTextGridHover,
    validate: validateTextGrid,
    customHandlers: {
      complete: (offset: number, text: string) =>
        toCompletionItems(getTextGridCompletions(text, offsetToPos(text, offset))),
    },
  });

  // 24. OntoLex-Lemon
  registerStandardPlugin({
    id: "ontolex",
    name: "OntoLex-Lemon",
    extensions: [".ontolex", ".lemon"],
    languageDef: ontolexLanguage,
    symbols: getOntolexDocumentSymbols,
    hoverPos: getOntolexHover,
    validate: validateOntolex,
    customHandlers: {
      complete: (offset: number, text: string) =>
        toCompletionItems(getOntolexCompletions(text, offsetToPos(text, offset))),
      definition: ((offset: number, text: string, uri?: string) =>
        getOntolexDefinition(text, offsetToPos(text, offset), uri)) as unknown as DefinitionFn,
    },
  });

  // 25. ANNIS-QL
  registerStandardPlugin({
    id: "annisql",
    name: "ANNIS-QL",
    extensions: [".aql", ".annis"],
    languageDef: annisqlLanguage,
    symbols: getAnnisqlDocumentSymbols,
    hoverPos: getAnnisqlHover,
    validate: validateAnnisql,
    customHandlers: {
      complete: (offset: number, text: string) =>
        toCompletionItems(getAnnisqlCompletions(text, offsetToPos(text, offset))),
    },
  });

  // 26. MusicXML
  registerStandardPlugin({
    id: "musicxml",
    name: "MusicXML",
    extensions: [".musicxml", ".mxl.xml"],
    languageDef: musicxmlLanguage,
    symbols: getMusicXmlDocumentSymbols,
    hoverPos: getMusicXmlHover,
    validate: validateMusicXml,
    customHandlers: {
      complete: (offset: number, text: string) =>
        toCompletionItems(getMusicXmlCompletions(text, offsetToPos(text, offset))),
    },
  });

  // 27. ABC Notation
  registerStandardPlugin({
    id: "abc",
    name: "ABC Notation",
    extensions: [".abc"],
    languageDef: abcLanguage,
    symbols: getAbcDocumentSymbols,
    hoverPos: getAbcHover,
    validate: validateAbc,
    customHandlers: {
      complete: (offset: number, text: string) => toCompletionItems(getAbcCompletions(text, offsetToPos(text, offset))),
    },
  });

  // 28. GNU LilyPond
  registerStandardPlugin({
    id: "lilypond",
    name: "LilyPond",
    extensions: [".ly"],
    languageDef: lilypondLanguage,
    symbols: getLilypondDocumentSymbols,
    hoverPos: getLilypondHover,
    validate: validateLilypond,
    customHandlers: {
      complete: (offset: number, text: string) =>
        toCompletionItems(getLilypondCompletions(text, offsetToPos(text, offset))),
    },
  });

  // 29. CityGML Heritage BIM
  registerStandardPlugin({
    id: "citygml",
    name: "CityGML",
    extensions: [".gml", ".citygml"],
    languageDef: citygmlLanguage,
    symbols: getCityGmlDocumentSymbols,
    hoverPos: getCityGmlHover,
    validate: validateCityGml,
    customHandlers: {
      complete: (offset: number, text: string) =>
        toCompletionItems(getCityGmlCompletions(text, offsetToPos(text, offset))),
    },
  });

  if (
    workspaceManager?.unifiedWorkspace &&
    typeof workspaceManager.unifiedWorkspace.registerLanguageDef === "function"
  ) {
    for (const id of HUMANITIES_PLUGIN_IDS) {
      const plugin = globalLanguageRegistry.getPluginById(id);
      if (plugin?.languageDef) {
        workspaceManager.unifiedWorkspace.registerLanguageDef(plugin.id, plugin.languageDef);
      }
    }
  }
}
