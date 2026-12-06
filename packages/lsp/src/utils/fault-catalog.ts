// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Polyglot CST/Unparser multi-fault catalog and stacking engine.
 *
 * Exposes 3–4 domain-authentic faults (syntax, semantic, type, physics, topology,
 * digital-thread) for every one of the 169 supported engineering languages & formats.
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
import { BIO_MEDICAL_HERITAGE_SIM_FAULTS } from "./fault-catalogs/bio-medical-heritage-sim.js";
import { CORE_AND_POWER_FAULTS } from "./fault-catalogs/core-and-power.js";
import { FLUID_MULTIBODY_AERO_CAD_FAULTS } from "./fault-catalogs/fluid-multibody-aero-cad.js";
import { HERITAGE_DATA_FORMATS_FAULTS } from "./fault-catalogs/heritage-data-formats.js";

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
]);

const SECTION_INI_DIALECTS = new Set(["epanet", "swmm", "ibis", "mlxtran", "nmtran"]);

const FAULT_CATALOG: Record<string, readonly FaultDefinition[]> = {
  ...CORE_AND_POWER_FAULTS,
  ...FLUID_MULTIBODY_AERO_CAD_FAULTS,
  ...BIO_MEDICAL_HERITAGE_SIM_FAULTS,
  ...HERITAGE_DATA_FORMATS_FAULTS,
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

/**
 * Returns the ordered list of stackable faults available for a given language slug.
 */
export function getFaultCatalogForLanguage(langSlug: string): readonly FaultDefinition[] {
  return FAULT_CATALOG[langSlug] ?? buildFallbackCatalog(langSlug);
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
  const catalog = getFaultCatalogForLanguage(langSlug);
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
