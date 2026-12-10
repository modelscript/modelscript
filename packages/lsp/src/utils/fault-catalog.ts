// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Polyglot CST/Unparser multi-fault catalog and stacking engine.
 *
 * Exposes 3–4 domain-authentic faults (syntax, semantic, type, physics, topology,
 * digital-thread) for every one of the 250 supported engineering & humanities languages & formats.
 *
 * Faults are designed to stack in ANY order:
 * - Edits are resolved against the clean original document using the parsed WASM GLR
 *   or streaming XML CST (via `CstDocumentSession` and `CstUnparser`) when available,
 *   or deterministic structural anchors as fallback.
 * - Resolved edits are accumulated in canonical catalog order inside a `CstTransaction`
 *   (from `@modelscript/dsl/unparser`) so `tx.commit()` coalesces coincident insertions
 *   deterministically and applies all byte edits in a single reverse-offset pass.
 * - Consequently, stacking `[A, B]` produces the exact same output as `[B, A]`.
 */

import type { SyntaxNode } from "@modelscript/dsl";
import { CstDocumentSession, CstTransaction, CstUnparser } from "@modelscript/dsl/unparser";
import type { AppliedFaultSummary, FaultDefinition, StackedFaultResult } from "./fault-catalog-types.js";
import { ALPHA_AND_CORE_EXTRAS_FAULTS } from "./fault-catalogs/alpha-and-core-extras.js";
import { BIO_CHEM_PROCESS_EXTRAS_FAULTS } from "./fault-catalogs/bio-chem-process-extras.js";
import { BIO_MEDICAL_HERITAGE_SIM_FAULTS } from "./fault-catalogs/bio-medical-heritage-sim.js";
import { CORE_AND_POWER_FAULTS } from "./fault-catalogs/core-and-power.js";
import { FLUID_MULTIBODY_AERO_CAD_FAULTS } from "./fault-catalogs/fluid-multibody-aero-cad.js";
import { HERITAGE_DATA_FORMATS_FAULTS } from "./fault-catalogs/heritage-data-formats.js";
import { HERITAGE_SIM_CAD_EXTRAS_FAULTS } from "./fault-catalogs/heritage-sim-cad-extras.js";
import { HUMANITIES_AND_SPATIAL_EXTRAS_FAULTS } from "./fault-catalogs/humanities-and-spatial-extras.js";

export type {
  AppliedFaultSummary,
  FaultAnchorSpec,
  FaultCategory,
  FaultDefinition,
  StackedFaultResult,
} from "./fault-catalog-types.js";

const XML_DIALECTS = new Set([
  "urdf",
  "reqif",
  "autosar",
  "ssp",
  "sbml",
  "cellml",
  "sbol",
  "sedml",
  "opensim",
  "febio",
  "automationml",
  "opendrive",
  "openscenario",
  "pscad",
  "qif",
  "scl",
  "waterml",
  "three-mf",
  "jsbsim",
  "magicdraw",
  "simpack",
  "dicom-rt",
  "igtl",
  "simulink",
  "plcopen",
  "tei",
  "mei",
  "dexpi",
  "batchml",
  "dwsim",
  "thermoml",
  "pharmml",
  "physicell",
  "citygml",
  "musicxml",
  "elan",
  "mods",
  "eac-cpf",
  "ead3",
]);

const SECTION_INI_DIALECTS = new Set(["epanet", "swmm", "ibis", "mlxtran", "nmtran"]);

const FAULT_CATALOG: Record<string, readonly FaultDefinition[]> = {
  ...CORE_AND_POWER_FAULTS,
  ...FLUID_MULTIBODY_AERO_CAD_FAULTS,
  ...BIO_MEDICAL_HERITAGE_SIM_FAULTS,
  ...HERITAGE_DATA_FORMATS_FAULTS,
  ...ALPHA_AND_CORE_EXTRAS_FAULTS,
  ...BIO_CHEM_PROCESS_EXTRAS_FAULTS,
  ...HERITAGE_SIM_CAD_EXTRAS_FAULTS,
  ...HUMANITIES_AND_SPATIAL_EXTRAS_FAULTS,
};

function buildFallbackCatalog(langSlug: string): readonly FaultDefinition[] {
  const upper = langSlug.toUpperCase();
  if (XML_DIALECTS.has(langSlug)) {
    return [
      {
        id: "xml-dangling-ref",
        title: `Dangling ${upper} reference`,
        description: `Adds a reference to an undefined ${upper} element ID (M2003)`,
        category: "semantic",
        code: "M2003",
        anchor: {
          fallbackRegex: /<\/[A-Za-z_][\w:.-]*>\s*$/,
          position: "before",
          snippet: `  <FaultRef id="fault_ref_999" target="NON_EXISTENT_ID" />\n`,
        },
      },
      {
        id: "xml-negative-param",
        title: `Out-of-range physical parameter`,
        description: `Injects a negative physical value violating positivity bounds (M8105)`,
        category: "physics",
        code: "M8105",
        anchor: {
          fallbackRegex: /<\/[A-Za-z_][\w:.-]*>\s*$/,
          position: "before",
          snippet: `  <FaultParameter name="negative_bound" value="-999.0" />\n`,
        },
      },
      {
        id: "xml-unclosed-tag",
        title: `Malformed unclosed ${upper} tag`,
        description: `Introduces an unclosed XML element syntax error (M1001)`,
        category: "syntax",
        code: "M1001",
        anchor: {
          fallbackRegex: /<\/[A-Za-z_][\w:.-]*>\s*$/,
          position: "before",
          snippet: `  <unclosed_fault_tag attr="broken">\n`,
        },
      },
    ];
  }

  if (SECTION_INI_DIALECTS.has(langSlug)) {
    return [
      {
        id: "ini-missing-ref",
        title: `Unresolved ${upper} section reference`,
        description: `Adds a record referencing an undefined entity (M2003)`,
        category: "topology",
        code: "M2003",
        anchor: {
          position: "after",
          snippet: `\n; Fault: unresolved reference\nFAULT_ITEM  MISSING_REF_1  MISSING_REF_2  -10.0`,
        },
      },
      {
        id: "ini-thread-drift",
        title: "@thread cross-file parameter drift",
        description: "Injects a cross-file digital-thread mismatch (T2001)",
        category: "digital-thread",
        code: "T2001",
        anchor: {
          position: "after",
          snippet: `\n; @thread: missing_param <-> SysML::Missing.param`,
        },
      },
      {
        id: "ini-malformed-header",
        title: `Malformed ${upper} section header`,
        description: `Introduces an unclosed section bracket syntax error (M1001)`,
        category: "syntax",
        code: "M1001",
        anchor: {
          position: "after",
          snippet: `\n[UNCLOSED_FAULT_SECTION`,
        },
      },
    ];
  }

  return [
    {
      id: "thread-drift",
      title: "@thread cross-file parameter drift",
      description: `Injects an unresolved digital-thread @thread binding for ${upper} (T2001)`,
      category: "digital-thread",
      code: "T2001",
      anchor: {
        position: "after",
        snippet: `\n// @thread: missing_param <-> SysML::Missing.param`,
      },
    },
    {
      id: "undefined-symbol",
      title: `Unresolved ${upper} symbol reference`,
      description: `References an undeclared identifier in ${upper} (M2002)`,
      category: "semantic",
      code: "M2002",
      anchor: {
        position: "after",
        snippet: `\nFAULT_UNDECLARED_SYMBOL = MISSING_TARGET_999;`,
      },
    },
    {
      id: "syntax-error",
      title: `${upper} syntax fault`,
      description: `Injects an invalid token sequence to trigger GLR parse error (M1001)`,
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: `\n__INVALID_TOKEN__(;;;)`,
      },
    },
  ];
}

/**
 * Returns true if `langSlug` has a dedicated, domain-tailored fault catalog.
 */
export function hasDedicatedFaultCatalog(langSlug: string): boolean {
  return Object.prototype.hasOwnProperty.call(FAULT_CATALOG, langSlug);
}

/**
 * Returns all language slugs that have a dedicated fault catalog.
 */
export function getRegisteredFaultCatalogSlugs(): string[] {
  return Object.keys(FAULT_CATALOG);
}

export interface ContextualFaultDefinition extends FaultDefinition {
  whenPattern: RegExp;
}

const CONTEXTUAL_FAULT_CATALOG: Record<string, readonly ContextualFaultDefinition[]> = {
  c: [
    {
      id: "hbridge-shoot-through",
      title: "H-bridge shoot-through (DEADTIME_NS = 0)",
      description: "Zeros hardware PWM dead-time, violating DeadTimeInterlockReq >= 500 ns (C_HBRIDGE_SHOOT_THROUGH)",
      category: "physics",
      code: "C_HBRIDGE_SHOOT_THROUGH",
      whenPattern: /(?:static\s+const\s+int\s+DEADTIME_NS\s*=\s*500\b|#define\s+DEADTIME_NS\s+500\b)/,
      anchor: {
        position: "replace-match",
        replacePattern: /(?:static\s+const\s+int\s+DEADTIME_NS\s*=\s*500|#define\s+DEADTIME_NS\s+500)\b/,
        snippet: "static const int DEADTIME_NS = 0",
      },
    },
    {
      id: "int16-torque-wraparound",
      title: "Signed int16 torque wraparound (TAU_MAX_RAW = 45000)",
      description: "Exceeds INT16_MAX (32767) before (int16_t) cast, causing BitVectorTheoryOracle overflow",
      category: "type",
      code: "BITVECTOR_INT16_OVERFLOW",
      whenPattern: /(?:static\s+const\s+int\s+TAU_MAX_RAW\s*=\s*4500\b|#define\s+TAU_MAX_RAW\s+4500\b)/,
      anchor: {
        position: "replace-match",
        replacePattern: /(?:static\s+const\s+int\s+TAU_MAX_RAW\s*=\s*4500|#define\s+TAU_MAX_RAW\s+4500)\b/,
        snippet: "static const int TAU_MAX_RAW = 45000",
      },
    },
  ],
  kicad: [
    {
      id: "shunt-value-drift",
      title: "Current-sense shunt drift (5m → 50m)",
      description: "Changes R_SHUNT from 5 mOhm to 50 mOhm, breaking firmware/PCB parity",
      category: "digital-thread",
      code: "POLYGLOT_KICAD_SCH_PCB_DRIFT",
      whenPattern: /\(property\s+"Reference"\s+"R_SHUNT"[\s\S]*?\(property\s+"Value"\s+"5m"\)/,
      anchor: {
        position: "replace-match",
        replacePattern: /\(property\s+"Value"\s+"5m"\)/,
        snippet: '(property "Value" "50m")',
      },
    },
  ],
  "can-dbc": [
    {
      id: "ev-dbc-bit-truncation",
      title: "Truncate TorqueCmdL bit-width (12 → 10 bits)",
      description:
        "Truncates TorqueCmdL from 12 to 10 bits, causing raw overflow (M9611 / BITVECTOR_DBC_OVERFLOW) and cross-domain drift",
      category: "type",
      code: "M9611",
      whenPattern: /SG_\s+TorqueCmdL\s*:\s*0\|12@1\+/,
      anchor: {
        position: "replace-match",
        replacePattern: /0\|12@1\+/,
        snippet: "0|10@1+",
      },
    },
    {
      id: "ev-dbc-drop-e2e-crc",
      title: "Remove ASIL-D E2E CRC8_E2E signal",
      description: "Strips CRC8_E2E from E2E-protected TORQUE_CMD_FD frame (M9612)",
      category: "semantic",
      code: "M9612",
      whenPattern: /SG_\s+CRC8_E2E\s*:\s*40\|8@1\+/,
      anchor: {
        position: "replace-match",
        replacePattern: /\r?\n\s*SG_\s+CRC8_E2E\s*:\s*40\|8@1\+[^\n]*/,
        snippet: "",
      },
    },
    {
      id: "ev-dbc-scale-drift",
      title: "CAN torque scale drift (0.25 → 0.5 Nm/LSB)",
      description:
        "Changes TorqueCmdL scaling from 0.25 to 0.5 Nm/LSB, breaking AUTOSAR CM_TorqueCmd & SysML v2 parity",
      category: "digital-thread",
      code: "POLYGLOT_THREAD_DRIFT",
      whenPattern: /SG_\s+TorqueCmdL\s*:[^\n]*\(0\.25,-500\)/,
      anchor: {
        position: "replace-match",
        replacePattern: /\(0\.25,-500\)/,
        snippet: "(0.5,-500)",
      },
    },
    {
      id: "can-scale-drift",
      title: "CAN torque scale drift (0.01 → 0.1)",
      description: "Changes TorqueCmd scaling from 0.01 to 0.1 Nm/LSB (10x actuator command mismatch)",
      category: "digital-thread",
      code: "POLYGLOT_THREAD_DRIFT",
      whenPattern: /SG_\s+TorqueCmd\s*:[^\n]*\(0\.01,0\)/,
      anchor: {
        position: "replace-match",
        replacePattern: /\(0\.01,0\)/,
        snippet: "(0.1,0)",
      },
    },
  ],
  autosar: [
    {
      id: "ev-arxml-period-overrun",
      title: "Runnable period overrun (10 ms → 25 ms)",
      description: "Slows TE_TV_10ms TIMING-EVENT period to 0.025 s, violating ControlLoopLatencyReq <= 10 ms",
      category: "digital-thread",
      code: "POLYGLOT_THREAD_DRIFT",
      whenPattern: /<SHORT-NAME>TE_TV_10ms<\/SHORT-NAME>[\s\S]*?<PERIOD>0\.01<\/PERIOD>/,
      anchor: {
        cstNodeTypes: ["TIMING-EVENT"],
        cstNodeTextPattern: /<SHORT-NAME>TE_TV_10ms<\/SHORT-NAME>/,
        occurrence: "last",
        position: "replace-match",
        replacePattern: /<PERIOD>0\.01<\/PERIOD>/,
        snippet: "<PERIOD>0.025</PERIOD>",
      },
    },
    {
      id: "ev-arxml-wcet-breach",
      title: "WCET exceeds 10 ms period (2 ms → 15 ms)",
      description: "Raises Run_TorqueVectoring_10ms MINIMUM-START-INTERVAL to 0.015 s > 0.01 s period (M7405)",
      category: "physics",
      code: "M7405",
      whenPattern: /<MINIMUM-START-INTERVAL>0\.002<\/MINIMUM-START-INTERVAL>/,
      anchor: {
        position: "replace-match",
        replacePattern: /<MINIMUM-START-INTERVAL>0\.002<\/MINIMUM-START-INTERVAL>/,
        snippet: "<MINIMUM-START-INTERVAL>0.015</MINIMUM-START-INTERVAL>",
      },
    },
    {
      id: "ev-arxml-torque-constr-drift",
      title: "DATA-CONSTR upper limit mismatch (450 → 300 Nm)",
      description: "Lowers DC_TorqueCmd UPPER-LIMIT to 300 Nm, breaking Modelica/DBC/SysML v2 torque envelope parity",
      category: "digital-thread",
      code: "POLYGLOT_THREAD_DRIFT",
      whenPattern: /<UPPER-LIMIT>450<\/UPPER-LIMIT>/,
      anchor: {
        position: "replace-match",
        replacePattern: /<UPPER-LIMIT>450<\/UPPER-LIMIT>/,
        snippet: "<UPPER-LIMIT>300</UPPER-LIMIT>",
      },
    },
  ],
  modelica: [
    {
      id: "ev-mo-torque-spike",
      title: "Unclamped peak rear torque (450 → 620 Nm)",
      description: "Raises EvTorqueVectoring.tau_max to 620.0 Nm, violating PeakTorqueEnvelopeReq <= 450.0 Nm",
      category: "digital-thread",
      code: "POLYGLOT_THREAD_DRIFT",
      whenPattern: /parameter\s+Real\s+tau_max\s*=\s*450\.0\b/,
      anchor: {
        position: "replace-match",
        replacePattern: /parameter\s+Real\s+tau_max\s*=\s*450\.0\b/,
        snippet: "parameter Real tau_max = 620.0",
      },
    },
    {
      id: "vla-torque-spike",
      title: "Unclamped actuator torque envelope (45 → 65 Nm)",
      description: "Raises SmartActuatorDrive.tau_max to 65.0 Nm, violating TorqueEnvelopeReq <= 45.0 Nm",
      category: "digital-thread",
      code: "POLYGLOT_THREAD_DRIFT",
      whenPattern: /parameter\s+Real\s+tau_max\s*=\s*45\.0\b/,
      anchor: {
        position: "replace-match",
        replacePattern: /parameter\s+Real\s+tau_max\s*=\s*45\.0\b/,
        snippet: "parameter Real tau_max = 65.0",
      },
    },
  ],
  sysml2: [
    {
      id: "apollo11-missing-g0",
      title: "Omit g0 in calculateDeltaV (S3015 arity bug)",
      description: "Reproduces Airbus's exact missing-g0 bug at CalculationsPackage.sysml:123",
      category: "type",
      code: "S3015",
      whenPattern: /package\s+Apollo11MissionSubset\b/,
      anchor: {
        position: "replace-match",
        replacePattern: /calculateDeltaV\(314 \[s\], 9\.80665 \[m\/s\^2\], 45380 \[kg\], 26940 \[kg\]\)/,
        snippet: "calculateDeltaV(314 [s], 45380 [kg], 26940 [kg])",
      },
    },
    {
      id: "apollo11-saturn-v-cap",
      title: "Enforce Saturn V 43,500 kg cap (3-Element MUS)",
      description: "Lowers maxTliPayloadMass from 46,000 kg to Airbus's 43,500 kg Saturn V limit",
      category: "semantic",
      code: "UNSAT",
      whenPattern: /package\s+Apollo11MissionSubset\b/,
      anchor: {
        position: "replace-match",
        replacePattern: /tliPayloadMass <= 46000 \[kg\];/,
        snippet: "tliPayloadMass <= 43500 [kg];",
      },
    },
    {
      id: "apollo11-unit-mismatch",
      title: "Inject SI unit mismatch on touchdownVerticalSpeed (S3003)",
      description: "Assigns 0.45 [kg] to SpeedValue attribute touchdownVerticalSpeed",
      category: "type",
      code: "S3003",
      whenPattern: /package\s+Apollo11MissionSubset\b/,
      anchor: {
        position: "replace-match",
        replacePattern: /attribute touchdownVerticalSpeed : SpeedValue = 0\.45 \[m\/s\];/,
        snippet: "attribute touchdownVerticalSpeed : SpeedValue = 0.45 [kg];",
      },
    },
    {
      id: "apollo11-sample-power-breach",
      title: "Breach sample return & fuel-cell bus requirements",
      description: "Drops returnedSamples to 18,000 [g] (< 20 kg) and csmFuelCellBus to 2.4 [kW] (< 3 kW)",
      category: "semantic",
      code: "S5009",
      whenPattern: /package\s+Apollo11MissionSubset\b/,
      anchor: {
        position: "replace-match",
        replacePattern:
          /attribute csmFuelCellBus : PowerValue = 3 \[kW\];\r?\n\s*attribute returnedSamples : MassValue = 21550 \[g\];/,
        snippet:
          "attribute csmFuelCellBus : PowerValue = 2.4 [kW];\n    attribute returnedSamples : MassValue = 18000 [g];",
      },
    },
    {
      id: "ev-sysml-latency-tighten",
      title: "Tighten ASIL-D loop latency requirement (10 ms → 5 ms)",
      description: "Tightens EvChassisSafetySystem.controlPeriodS to 0.005 s, flagging 10 ms AUTOSAR & Modelica drift",
      category: "digital-thread",
      code: "POLYGLOT_THREAD_DRIFT",
      whenPattern: /attribute\s+controlPeriodS\s*:\s*Real\s*=\s*0\.01\s*;/,
      anchor: {
        position: "replace-match",
        replacePattern: /attribute\s+controlPeriodS\s*:\s*Real\s*=\s*0\.01\s*;/,
        snippet: "attribute controlPeriodS : Real = 0.005;",
      },
    },
  ],
};

/**
 * Returns the ordered list of stackable faults available for a given language slug.
 */
export function getFaultCatalogForLanguage(langSlug: string): readonly FaultDefinition[] {
  return FAULT_CATALOG[langSlug] ?? buildFallbackCatalog(langSlug);
}

/**
 * Returns contextual document-matching Physical AI / digital-thread faults (when applicable)
 * followed by the base language fault catalog.
 */
export function getFaultCatalogForDocument(langSlug: string, code: string): readonly FaultDefinition[] {
  const base = getFaultCatalogForLanguage(langSlug);
  const contextual = (CONTEXTUAL_FAULT_CATALOG[langSlug] ?? []).filter((f) => f.whenPattern.test(code));
  return contextual.length > 0 ? [...contextual, ...base] : base;
}

/**
 * Walks a CST tree depth-first and collects all nodes matching `nodeTypes` and optional `textPattern`.
 * Supports both WASM GLR `SyntaxNode`s (`element` / `Element` / language rules) and streaming `XmlCstNode`s
 * (where `node.type` equals the XML tag name).
 */
function findMatchingCstNodes(root: SyntaxNode, nodeTypes: readonly string[], textPattern?: RegExp): SyntaxNode[] {
  const typeSet = new Set(nodeTypes);
  const acceptsXmlElement = typeSet.has("element") || typeSet.has("Element");
  const closingTagMatch = textPattern ? /^\\?<\\?\/([A-Za-z_][\w:.-]*)>/.exec(textPattern.source) : null;
  const targetXmlTag = closingTagMatch?.[1] ?? null;

  const matches: SyntaxNode[] = [];
  const stack: SyntaxNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    const isDirectType = typeSet.has(node.type);
    const isXmlElementNode =
      acceptsXmlElement &&
      node.isNamed &&
      node.type !== "ERROR" &&
      node.type !== "document" &&
      node.type === node.grammarType;

    if (isDirectType || isXmlElementNode) {
      const text = node.text ?? "";
      if (targetXmlTag && isXmlElementNode) {
        if (node.type === targetXmlTag || new RegExp(`</${targetXmlTag}>\\s*$`).test(text)) {
          matches.push(node);
        }
      } else if (!textPattern || textPattern.test(text)) {
        matches.push(node);
      }
    }
    const children = node.children;
    if (children && children.length > 0) {
      for (let i = children.length - 1; i >= 0; i--) {
        const child = children[i];
        if (child) stack.push(child);
      }
    }
  }
  return matches;
}

/**
 * Computes the closing-token offset inside a CST node (e.g. before `}`, `)`, `</tag>`, `ENDSEC;`).
 */
function findBeforeCloseIndex(nodeText: string, nodeStartIndex: number): number {
  const closingTag = /<\/[A-Za-z_][\w:.-]*>\s*$/.exec(nodeText);
  if (closingTag) return nodeStartIndex + closingTag.index;
  const endSec = /ENDSEC;\s*$/.exec(nodeText);
  if (endSec) return nodeStartIndex + endSec.index;
  const endDelim = /[})]\s*$/.exec(nodeText);
  if (endDelim) return nodeStartIndex + endDelim.index;
  return nodeStartIndex + nodeText.length;
}

/**
 * Computes the offset right after the opening header/keyword of a CST node (e.g. after `equation`, `{`, `<tag>`).
 */
function findAfterOpenIndex(nodeText: string, nodeStartIndex: number): number {
  const firstNewline = nodeText.indexOf("\n");
  if (firstNewline >= 0) {
    return nodeStartIndex + firstNewline;
  }
  return nodeStartIndex + nodeText.length;
}

interface RecordedFaultMutation {
  fault: FaultDefinition;
  usedCst: boolean;
  start: number;
  end: number;
}

/**
 * Resolves a single fault definition against `originalCode` and an optional CST `rootNode`,
 * emitting its edit into `tx` (`CstTransaction` / `CstUnparser`).
 */
function recordFaultIntoTransaction(
  tx: CstTransaction,
  originalCode: string,
  fault: FaultDefinition,
  rootNode?: SyntaxNode | null,
): RecordedFaultMutation {
  const { anchor } = fault;
  let matchedNode: SyntaxNode | null = null;

  if (rootNode && anchor.cstNodeTypes && anchor.cstNodeTypes.length > 0) {
    const candidates = findMatchingCstNodes(rootNode, anchor.cstNodeTypes, anchor.cstNodeTextPattern);
    if (candidates.length > 0) {
      matchedNode = anchor.occurrence === "first" ? candidates[0]! : candidates[candidates.length - 1]!;
    }
  }

  if (matchedNode) {
    const nodeStart = matchedNode.startIndex;
    const nodeEnd = matchedNode.endIndex;
    const nodeText = originalCode.slice(nodeStart, nodeEnd);

    if (anchor.position === "replace-match" && anchor.replacePattern) {
      const m = anchor.replacePattern.exec(nodeText);
      if (m) {
        const replacedNodeText = nodeText.slice(0, m.index) + anchor.snippet + nodeText.slice(m.index + m[0].length);
        // If replacing the matched text within the node, emit via CstUnparser.patchAndUnparse when full node,
        // or surgical replaceRange at exact match span so sibling insertions inside the same node stay disjoint.
        if (m.index === 0 && m[0].length === nodeText.length) {
          const patchRes = CstUnparser.patchAndUnparse({
            target: matchedNode,
            replaceText: replacedNodeText,
          });
          tx.replaceRange(patchRes.startIndex, patchRes.endIndex, patchRes.text);
          return { fault, usedCst: true, start: patchRes.startIndex, end: patchRes.endIndex };
        }
        const repStart = nodeStart + m.index;
        const repEnd = repStart + m[0].length;
        tx.replaceRange(repStart, repEnd, anchor.snippet);
        return { fault, usedCst: true, start: repStart, end: repEnd };
      }
    } else if (anchor.position === "after-open") {
      const idx = findAfterOpenIndex(nodeText, nodeStart);
      tx.insertAt(idx, anchor.snippet);
      return { fault, usedCst: true, start: idx, end: idx };
    } else if (anchor.position === "before-close") {
      const idx = findBeforeCloseIndex(nodeText, nodeStart);
      tx.insertAt(idx, anchor.snippet);
      return { fault, usedCst: true, start: idx, end: idx };
    } else if (anchor.position === "before") {
      tx.insertAt(nodeStart, anchor.snippet);
      return { fault, usedCst: true, start: nodeStart, end: nodeStart };
    } else if (anchor.position === "after") {
      tx.insertAt(nodeEnd, anchor.snippet);
      return { fault, usedCst: true, start: nodeEnd, end: nodeEnd };
    }
  }

  // Structural fallback when CST node is not present
  if (anchor.position === "replace-match") {
    const rx = anchor.replacePattern ?? anchor.fallbackRegex;
    if (rx) {
      const m = rx.exec(originalCode);
      if (m) {
        const repStart = m.index;
        const repEnd = m.index + m[0].length;
        tx.replaceRange(repStart, repEnd, anchor.snippet);
        return { fault, usedCst: false, start: repStart, end: repEnd };
      }
    }
  }

  if (anchor.fallbackRegex) {
    const m = anchor.fallbackRegex.exec(originalCode);
    if (m) {
      const idx = anchor.position === "after-open" || anchor.position === "after" ? m.index + m[0].length : m.index;
      tx.insertAt(idx, anchor.snippet);
      return { fault, usedCst: false, start: idx, end: idx };
    }
  }

  // Final fallback: append at end of trimmed document
  const trimmedEnd = originalCode.trimEnd().length;
  const prefix = anchor.snippet.startsWith("\n") ? "" : "\n";
  tx.insertAt(trimmedEnd, `${prefix}${anchor.snippet}`);
  return { fault, usedCst: false, start: trimmedEnd, end: trimmedEnd };
}

/**
 * Applies any subset of faults for `langSlug` onto `originalCode` in a canonical,
 * order-independent pass using `CstDocumentSession`, `CstTransaction`, and `CstUnparser`
 * (backed by the parsed WASM GLR `rootNode` or streaming XML CST when available).
 *
 * Because faults are collected in canonical catalog order and committed through
 * `CstTransaction`, applying `[faultA, faultB]` produces the exact same output as `[faultB, faultA]`.
 */
export function applyStackedFaults(
  langSlug: string,
  originalCode: string,
  faultIds: readonly string[],
  rootNode?: SyntaxNode | null,
): StackedFaultResult {
  const catalog = getFaultCatalogForDocument(langSlug, originalCode);
  const requestedSet = new Set(faultIds);

  // Preserve canonical catalog order so stacking order never alters output
  const selected: FaultDefinition[] = [];
  for (const f of catalog) {
    if (requestedSet.has(f.id)) {
      selected.push(f);
    }
  }

  if (selected.length === 0) {
    return {
      code: originalCode,
      applied: [],
      label: "",
    };
  }

  const isXml = XML_DIALECTS.has(langSlug) || /^\s*<\?xml\b|^\s*<[A-Za-z_][\w:.-]*[\s>]/.test(originalCode);
  let session: CstDocumentSession;
  try {
    session = new CstDocumentSession({
      uri: `file:///sandbox/${langSlug}`,
      text: originalCode,
      xmlFallback: !rootNode && isXml,
    });
  } catch {
    session = new CstDocumentSession({
      uri: `file:///sandbox/${langSlug}`,
      text: originalCode,
      xmlFallback: false,
    });
  }

  try {
    const effectiveRoot = rootNode ?? session.rootNode;
    const tx = new CstTransaction(session);
    const recorded: RecordedFaultMutation[] = [];

    for (const fault of selected) {
      recorded.push(recordFaultIntoTransaction(tx, originalCode, fault, effectiveRoot));
    }

    const committed = tx.commit();
    const nextCode = committed.applyToString(originalCode);

    // Filter out any mutation whose exact replacement was dropped due to an overlap
    const skippedRanges = new Set(
      committed.skipped
        .map((s) => /\[(\d+),(\d+)\)/.exec(s.reason))
        .filter((m): m is RegExpExecArray => Boolean(m))
        .map((m) => `${m[1]}:${m[2]}`),
    );

    const applied: AppliedFaultSummary[] = recorded
      .filter((r) => r.start === r.end || !skippedRanges.has(`${r.start}:${r.end}`))
      .map((r) => ({
        id: r.fault.id,
        title: r.fault.title,
        category: r.fault.category,
        code: r.fault.code,
        usedCst: r.usedCst,
      }));

    const label =
      applied.length === 1
        ? `Injected ${applied[0]!.title}${applied[0]!.code ? ` (${applied[0]!.code})` : ""}`
        : `Injected ${applied.length} stacked faults: ${applied.map((a) => a.title).join(" + ")}`;

    return {
      code: nextCode,
      applied,
      label,
    };
  } finally {
    session.dispose();
  }
}
