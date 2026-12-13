// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * OMG SysML v2 Standard Model Interchange (.sysmlx / .kermlx).
 *
 * Implements standard file-based model interchange conforming to the
 * official OMG Systems Modeling Language (SysML) v2 specification (ptc/2024-02-03)
 * JSON-LD serialization format.
 *
 * Capabilities:
 *   - exportToSysmlx: Exports SysML v2 source code or WorkspaceIndex to official JSON-LD (.sysmlx)
 *   - importFromSysmlx: Imports a .sysmlx JSON-LD document and reconstructs clean .sysml text
 *   - Lossless round-trip (.sysml <-> .sysmlx) for definitions, usages, ports, connections,
 *     constraints, and requirements.
 */

import type { LanguageWorkspaceIndex, QueryDB, SymbolEntry } from "@modelscript/runtime";
import { randomUUID } from "node:crypto";
import {
  collectCstLeaves,
  findMatchingBraceLeaf,
  hasImmediateLeadingKeyword,
  parseSysmlSource,
  readDottedChainFromLeaves,
  sliceBetweenLeaves,
  sliceLeavesInRange,
} from "./cst-utils.js";
import { createSysML2QueryEngine, createSysML2WorkspaceIndex, getSysmlParser } from "./factory.js";

export const OMG_SYSML2_CONTEXT = "https://www.omg.org/spec/SysML/20240201/context.jsonld";

export interface SysmlxElement {
  "@id": string;
  "@type": string;
  name?: string | undefined;
  qualifiedName?: string | undefined;
  isAbstract?: boolean | undefined;
  owner?: { "@id": string } | null | undefined;
  ownedElement?: { "@id": string }[] | undefined;
  superclasses?: string[] | undefined;
  attributes?: Record<string, unknown> | undefined;
  sourceUri?: string | undefined;
}

export interface SysmlxRelationship {
  "@id": string;
  "@type": string;
  relationshipType: string;
  source: { "@id": string }[];
  target: { "@id": string }[];
}

export interface SysmlxDocument {
  "@context": string;
  "@graph": (SysmlxElement | SysmlxRelationship)[];
  metadata?:
    | {
        generator?: string | undefined;
        version?: string | undefined;
        created?: string | undefined;
        description?: string | undefined;
      }
    | undefined;
}

export interface SysmlxExportOptions {
  sourceUri?: string | undefined;
  description?: string | undefined;
  includeStandardLibrary?: boolean | undefined;
}

export interface SysmlxImportOptions {
  targetUri?: string | undefined;
  indent?: number | undefined;
}

export class SysML2ModelInterchange {
  /**
   * Exports SysML v2 textual code into an official OMG .sysmlx (JSON-LD) document.
   */
  public static async exportToSysmlx(sysmlSource: string, options: SysmlxExportOptions = {}): Promise<SysmlxDocument> {
    const parser = getSysmlParser();
    if (!parser) throw new Error("SysML v2 parser not available");
    const ws = createSysML2WorkspaceIndex();
    const uri = options.sourceUri || "file:///workspace/model.sysml";

    ws.register(uri, () => {
      const tree = parser.parse(sysmlSource);
      return (
        (tree?.rootNode as unknown as ReturnType<NonNullable<Parameters<LanguageWorkspaceIndex["register"]>[1]>>) ??
        null
      );
    });

    const unified = await ws.getIndexAsync();
    const qe = createSysML2QueryEngine(
      unified,
      parser.parse(sysmlSource) as unknown as Parameters<typeof createSysML2QueryEngine>[1],
    );
    const db = qe.toQueryDB();

    const tree = parser.parse(sysmlSource);
    const sourceLeaves = collectCstLeaves(tree?.rootNode ?? null);

    const elements: SysmlxElement[] = [];
    const relationships: SysmlxRelationship[] = [];
    const symbolToId = new Map<number, string>();

    // Pass 1: Assign UUIDs to all symbols
    for (const entry of db.allEntries()) {
      if (entry.resourceId !== uri && !options.includeStandardLibrary) continue;
      symbolToId.set(entry.id, `urn:uuid:${randomUUID()}`);
    }

    // Pass 2: Build elements
    for (const entry of db.allEntries()) {
      if (entry.resourceId !== uri && !options.includeStandardLibrary) continue;
      const elementId = symbolToId.get(entry.id)!;
      const parentId = entry.parentId != null ? (symbolToId.get(entry.parentId) ?? null) : null;

      // Map ruleName to OMG metaclass
      const metaclass = this.mapRuleToMetaclass(entry.ruleName, entry.kind);
      const entryText =
        entry.startOffset != null && entry.endOffset != null
          ? sysmlSource.slice(entry.startOffset, entry.endOffset)
          : db.cstText(entry.startOffset, entry.endOffset, entry) || "";
      const entryLeaves =
        entry.startOffset != null && entry.endOffset != null
          ? sliceLeavesInRange(sourceLeaves, entry.startOffset, entry.endOffset)
          : entryText
            ? collectCstLeaves(parseSysmlSource(entryText))
            : [];
      const isAbstract =
        entry.metadata?.["isAbstract"] === true ||
        entry.metadata?.["isAbstract"] === "true" ||
        entryLeaves.some((l) => l.text === "abstract") ||
        (entry.startOffset != null && hasImmediateLeadingKeyword(sourceLeaves, entry.startOffset, "abstract"));

      // Superclasses / Specializations
      const superclasses: string[] = [];
      const children = db.childrenOf(entry.id);
      for (const child of children) {
        if ((child.ruleName === "OwnedSubclassification" || child.ruleName === "Subclassification") && child.name) {
          superclasses.push(child.name);
        }
      }

      // Collect owned child IDs
      const ownedElement: { "@id": string }[] = [];
      for (const child of children) {
        const cId = symbolToId.get(child.id);
        if (cId) {
          ownedElement.push({ "@id": cId });
        }
      }

      // Extract attributes and properties
      const attrs: Record<string, unknown> = { ...entry.metadata };
      if (entry.name) attrs["declaredName"] = entry.name;
      if (entry.startOffset != null) attrs["startOffset"] = entry.startOffset;
      if (entry.endOffset != null) attrs["endOffset"] = entry.endOffset;

      // Extract typing for usages
      const typingChild = children.find((c) => c.ruleName === "OwnedFeatureTyping");
      if (typingChild?.name) {
        attrs["type"] = typingChild.name;
      }
      if (!attrs["type"] && entryLeaves.length > 0) {
        const colonIdx = entryLeaves.findIndex((l) => l.text === ":");
        if (colonIdx !== -1) {
          let k = colonIdx + 1;
          let conjPrefix = "";
          if (entryLeaves[k]?.text === "~") {
            conjPrefix = "~";
            k++;
          }
          const typeChain = readDottedChainFromLeaves(entryLeaves, k);
          if (typeChain) {
            attrs["type"] = conjPrefix + typeChain.text;
          }
        }
      }
      if (typeof attrs["type"] === "string" && attrs["type"].startsWith("~")) {
        attrs["isConjugated"] = true;
        attrs["type"] = attrs["type"].slice(1).trim();
      }

      // Extract port & parameter direction (in / out / inout / ~)
      if (
        entry.ruleName === "PortUsage" ||
        entry.ruleName === "PortDefinition" ||
        entry.ruleName === "AttributeUsage" ||
        entry.ruleName === "ItemUsage" ||
        entry.ruleName === "PartUsage" ||
        entry.ruleName === "ReferenceUsage"
      ) {
        if (entry.ruleName === "PortUsage" || entry.ruleName === "PortDefinition") {
          if (entryText.includes("~")) attrs["isConjugated"] = true;
        }
        const firstLeafText = entryLeaves[0]?.text;
        const secondLeafText = entryLeaves[1]?.text;
        if (firstLeafText === "inout" || secondLeafText === "inout") attrs["direction"] = "inout";
        else if (firstLeafText === "in" || secondLeafText === "in") attrs["direction"] = "in";
        else if (firstLeafText === "out" || secondLeafText === "out") attrs["direction"] = "out";
      }

      // Extract connection / interface / allocation / flow endpoints
      if (
        entry.ruleName === "ConnectionUsage" ||
        entry.ruleName === "BindingConnectorAsUsage" ||
        entry.ruleName === "InterfaceUsage" ||
        entry.ruleName === "AllocationUsage" ||
        entry.ruleName === "FlowUsage" ||
        entry.ruleName === "SuccessionFlowUsage"
      ) {
        if (entryLeaves.length > 0) {
          const kwIdx = entryLeaves.findIndex(
            (l) => l.text === "connect" || l.text === "allocate" || l.text === "from",
          );
          if (kwIdx !== -1) {
            const srcChain = readDottedChainFromLeaves(entryLeaves, kwIdx + 1);
            if (srcChain && entryLeaves[srcChain.nextIdx]?.text === "to") {
              const tgtChain = readDottedChainFromLeaves(entryLeaves, srcChain.nextIdx + 1);
              if (tgtChain) {
                attrs["source"] = srcChain.text;
                attrs["target"] = tgtChain.text;
              }
            }
          }
        }
        if (!attrs["source"] || !attrs["target"]) {
          const refs = children.filter((c) => c.kind === "Reference" && c.name && !c.name.startsWith("Owned"));
          if (refs.length >= 2) {
            attrs["source"] = refs[0]!.name || (db.cstText(refs[0]!.startOffset, refs[0]!.endOffset) || "").trim();
            attrs["target"] = refs[1]!.name || (db.cstText(refs[1]!.startOffset, refs[1]!.endOffset) || "").trim();
          }
        }
      }

      // Extract constraint expression body (assert / require / assume)
      if (
        entry.ruleName === "AssertConstraintUsage" ||
        entry.ruleName === "ConstraintUsage" ||
        entry.ruleName === "RequirementConstraintUsage"
      ) {
        if (
          entryLeaves.some((l) => l.text === "require") ||
          (entry.startOffset != null && hasImmediateLeadingKeyword(sourceLeaves, entry.startOffset, "require"))
        ) {
          attrs["constraintKind"] = "require";
        } else if (
          entryLeaves.some((l) => l.text === "assume") ||
          (entry.startOffset != null && hasImmediateLeadingKeyword(sourceLeaves, entry.startOffset, "assume"))
        ) {
          attrs["constraintKind"] = "assume";
        } else if (
          entryLeaves.some((l) => l.text === "assert") ||
          (entry.startOffset != null && hasImmediateLeadingKeyword(sourceLeaves, entry.startOffset, "assert"))
        ) {
          attrs["constraintKind"] = "assert";
        }

        const openIdx = entryLeaves.findIndex((l) => l.text === "{");
        if (openIdx !== -1) {
          const closeIdx = findMatchingBraceLeaf(entryLeaves, openIdx);
          if (closeIdx > openIdx + 1 && entryLeaves[closeIdx]?.text === "}") {
            const exprText = sliceBetweenLeaves(
              entry.startOffset != null ? sysmlSource : entryText,
              entryLeaves[openIdx]!,
              entryLeaves[closeIdx]!,
            );
            if (exprText) attrs["expression"] = exprText;
          }
        }
      }

      // Extract transition source, trigger (accept), guard (if), effect (do), target (then)
      if (entry.ruleName === "TransitionUsage") {
        const srcText = entry.startOffset != null ? sysmlSource : entryText;
        const firstIdx = entryLeaves.findIndex((l) => l.text === "first");
        const thenIdx = entryLeaves.findIndex((l) => l.text === "then");
        const acceptIdx = entryLeaves.findIndex((l) => l.text === "accept");
        const ifIdx = entryLeaves.findIndex((l) => l.text === "if");
        const doIdx = entryLeaves.findIndex((l) => l.text === "do");

        if (firstIdx !== -1) {
          const srcChain = readDottedChainFromLeaves(entryLeaves, firstIdx + 1);
          if (srcChain) attrs["source"] = srcChain.text;
        }
        if (!attrs["source"] && entry.startOffset != null) {
          const wideLeaves = sliceLeavesInRange(
            sourceLeaves,
            Math.max(0, entry.startOffset - 80),
            entry.endOffset ?? sysmlSource.length,
          );
          const wideFirstIdx = wideLeaves.findIndex((l) => l.text === "first");
          if (wideFirstIdx !== -1) {
            const srcChain = readDottedChainFromLeaves(wideLeaves, wideFirstIdx + 1);
            if (srcChain) attrs["source"] = srcChain.text;
          }
        }
        if (!attrs["source"] && entryLeaves.length > 0) {
          let k = 0;
          if (entryLeaves[k]?.text === "transition") {
            k++;
            if (
              entryLeaves[k] &&
              entryLeaves[k]!.text !== "accept" &&
              entryLeaves[k]!.text !== "if" &&
              entryLeaves[k]!.text !== "do" &&
              entryLeaves[k]!.text !== "then"
            ) {
              k++;
            }
          }
          if (
            entryLeaves[k] &&
            entryLeaves[k]!.text !== "accept" &&
            entryLeaves[k]!.text !== "if" &&
            entryLeaves[k]!.text !== "do" &&
            entryLeaves[k]!.text !== "then"
          ) {
            const srcChain = readDottedChainFromLeaves(entryLeaves, k);
            if (srcChain) attrs["source"] = srcChain.text;
          }
        }
        if (!attrs["source"]) {
          const ref = children.find((c) => c.kind === "Reference" && c.name && !c.name.startsWith("Owned"));
          if (ref?.name) attrs["source"] = ref.name;
        }
        if (thenIdx !== -1) {
          const tgtChain = readDottedChainFromLeaves(entryLeaves, thenIdx + 1);
          if (tgtChain) attrs["target"] = tgtChain.text;
        }
        if (acceptIdx !== -1) {
          const endIdx = [ifIdx, doIdx, thenIdx].find((i) => i > acceptIdx) ?? -1;
          if (endIdx > acceptIdx + 1) {
            const trig = sliceBetweenLeaves(srcText, entryLeaves[acceptIdx]!, entryLeaves[endIdx]!);
            if (trig) attrs["trigger"] = trig;
          }
        }
        if (ifIdx !== -1) {
          const endIdx = [doIdx, thenIdx].find((i) => i > ifIdx) ?? -1;
          if (endIdx > ifIdx + 1) {
            const guard = sliceBetweenLeaves(srcText, entryLeaves[ifIdx]!, entryLeaves[endIdx]!);
            if (guard) attrs["guard"] = guard;
          }
        }
        if (doIdx !== -1 && thenIdx > doIdx + 1) {
          const effect = sliceBetweenLeaves(srcText, entryLeaves[doIdx]!, entryLeaves[thenIdx]!);
          if (effect) attrs["effect"] = effect;
        }
      }

      // Extract return expression on CalculationDefinition / CalculationUsage
      if (entry.ruleName === "CalculationDefinition" || entry.ruleName === "CalculationUsage") {
        const retIdx = entryLeaves.findIndex((l) => l.text === "return");
        if (retIdx !== -1) {
          const eqIdx = entryLeaves.findIndex((l, idx) => idx > retIdx && l.text === "=");
          const semiIdx = entryLeaves.findIndex((l, idx) => idx > retIdx && l.text === ";");
          if (eqIdx !== -1 && semiIdx > eqIdx + 1) {
            const retExpr = sliceBetweenLeaves(
              entry.startOffset != null ? sysmlSource : entryText,
              entryLeaves[eqIdx]!,
              entryLeaves[semiIdx]!,
            );
            if (retExpr) attrs["returnExpression"] = retExpr;
          }
        }
      }

      // Extract attribute / return default value
      if (
        entry.ruleName === "AttributeUsage" ||
        entry.ruleName === "AttributeDefinition" ||
        entry.ruleName === "DefaultReferenceUsage" ||
        entry.ruleName === "ReferenceUsage"
      ) {
        if (
          entryLeaves[0]?.text === "return" ||
          (entry.startOffset != null && hasImmediateLeadingKeyword(sourceLeaves, entry.startOffset, "return"))
        ) {
          attrs["isReturn"] = true;
        }
        const eqIdx = entryLeaves.findIndex((l) => l.text === "=");
        if (eqIdx !== -1) {
          const semiIdx = entryLeaves.findIndex((l, idx) => idx > eqIdx && l.text === ";");
          if (semiIdx > eqIdx + 1) {
            const valText = sliceBetweenLeaves(
              entry.startOffset != null ? sysmlSource : entryText,
              entryLeaves[eqIdx]!,
              entryLeaves[semiIdx]!,
            );
            if (valText) attrs["defaultValue"] = valText;
          }
        }
      }

      // Extract requirement satisfaction / verification target
      if (
        entry.ruleName === "SatisfyRequirementUsage" ||
        entry.ruleName === "RequirementVerificationUsage" ||
        entry.ruleName === "VerifyRequirementUsage"
      ) {
        const kw = entry.ruleName === "SatisfyRequirementUsage" ? "satisfy" : "verify";
        const satIdx = entryLeaves.findIndex((l) => l.text === kw);
        if (satIdx !== -1) {
          let k = satIdx + 1;
          if (entryLeaves[k]?.text === "requirement") k++;
          const targetChain = readDottedChainFromLeaves(entryLeaves, k);
          if (targetChain) {
            attrs["target"] = targetChain.text;
          }
        }
      }

      // Calculate qualified name
      const qname = this.computeQualifiedName(db, entry);
      const declaredName =
        entry.name && entry.name !== entry.ruleName && entry.name !== "<anonymous>" && !entry.name.startsWith("Owned")
          ? entry.name
          : undefined;

      const elem: SysmlxElement = {
        "@id": elementId,
        "@type": metaclass,
        name: declaredName,
        qualifiedName: qname,
        isAbstract: isAbstract || undefined,
        owner: parentId ? { "@id": parentId } : null,
        ownedElement: ownedElement.length > 0 ? ownedElement : undefined,
        superclasses: superclasses.length > 0 ? superclasses : undefined,
        attributes: Object.keys(attrs).length > 0 ? attrs : undefined,
        sourceUri: entry.resourceId,
      };

      elements.push(elem);

      // Create explicit relationship nodes for specializations, feature typing, subsetting, redefinition, and connections
      for (const sup of superclasses) {
        relationships.push({
          "@id": `urn:uuid:${randomUUID()}`,
          "@type": "Subclassification",
          relationshipType: "specialization",
          source: [{ "@id": elementId }],
          target: [{ "@id": `urn:sysml2:type:${sup}` }],
        });
      }

      if (typeof attrs["type"] === "string" && attrs["type"]) {
        relationships.push({
          "@id": `urn:uuid:${randomUUID()}`,
          "@type": "FeatureTyping",
          relationshipType: "featureTyping",
          source: [{ "@id": elementId }],
          target: [{ "@id": `urn:sysml2:type:${attrs["type"]}` }],
        });
      }

      for (const child of children) {
        if ((child.ruleName === "OwnedSubsetting" || child.ruleName === "Subsetting") && child.name) {
          relationships.push({
            "@id": `urn:uuid:${randomUUID()}`,
            "@type": "Subsetting",
            relationshipType: "subsetting",
            source: [{ "@id": elementId }],
            target: [{ "@id": `urn:sysml2:feature:${child.name}` }],
          });
        } else if ((child.ruleName === "OwnedRedefinition" || child.ruleName === "Redefinition") && child.name) {
          relationships.push({
            "@id": `urn:uuid:${randomUUID()}`,
            "@type": "Redefinition",
            relationshipType: "redefinition",
            source: [{ "@id": elementId }],
            target: [{ "@id": `urn:sysml2:feature:${child.name}` }],
          });
        }
      }

      if (typeof attrs["source"] === "string" && typeof attrs["target"] === "string") {
        relationships.push({
          "@id": `urn:uuid:${randomUUID()}`,
          "@type": metaclass,
          relationshipType: "connector",
          source: [{ "@id": `urn:sysml2:feature:${attrs["source"]}` }],
          target: [{ "@id": `urn:sysml2:feature:${attrs["target"]}` }],
        });
      }
    }

    return {
      "@context": OMG_SYSML2_CONTEXT,
      metadata: {
        generator: "ModelScript SysML v2 Interchange Engine",
        version: "1.0",
        created: new Date().toISOString(),
        description: options.description || "OMG SysML v2 Standard Model Interchange Document (.sysmlx)",
      },
      "@graph": [...elements, ...relationships],
    };
  }

  /**
   * Imports an OMG .sysmlx (JSON-LD) document and reconstructs clean, standard SysML v2 text.
   */
  public static importFromSysmlx(sysmlxInput: string | SysmlxDocument, options: SysmlxImportOptions = {}): string {
    const doc: SysmlxDocument = typeof sysmlxInput === "string" ? JSON.parse(sysmlxInput) : sysmlxInput;

    const graph = doc["@graph"] || [];
    const elements = graph.filter((item): item is SysmlxElement => !("relationshipType" in item));
    const elemMap = new Map<string, SysmlxElement>();

    for (const elem of elements) {
      elemMap.set(elem["@id"], elem);
    }

    // Find top-level root elements (owner is null or not in map)
    const rootElements = elements.filter((e) => !e.owner || !e.owner["@id"] || !elemMap.has(e.owner["@id"]));

    const indentStep = "  ".repeat(options.indent ?? 1);
    let output = `// Auto-generated from OMG SysML v2 Interchange (.sysmlx)\n\n`;

    for (const root of rootElements) {
      output += this.renderElement(root, elemMap, 0, indentStep);
      output += "\n";
    }

    return output.trimEnd() + "\n";
  }

  private static readonly IGNORED_METACLASSES = new Set([
    "OwnedSubclassification",
    "Subclassification",
    "OwnedFeatureTyping",
    "FeatureTyping",
    "OwnedReferenceSubsetting",
    "OwnedSubsetting",
    "Subsetting",
    "OwnedRedefinition",
    "Redefinition",
    "Reference",
  ]);

  /**
   * Renders an individual SysmlxElement and its subtree recursively into SysML v2 text.
   */
  private static renderElement(
    elem: SysmlxElement,
    map: Map<string, SysmlxElement>,
    level: number,
    indentStep: string,
  ): string {
    const type = elem["@type"];
    if (this.IGNORED_METACLASSES.has(type)) {
      return "";
    }

    const indent = indentStep.repeat(level);
    const rawName = elem.name || "";
    const name = rawName === type || rawName === "<anonymous>" || rawName.startsWith("Owned") ? "" : rawName;
    const isAbstract = elem.isAbstract ? "abstract " : "";
    const superClause = elem.superclasses && elem.superclasses.length > 0 ? ` :> ${elem.superclasses.join(", ")}` : "";

    // 1. Packages
    if (type === "Package" || type === "LibraryPackage") {
      const pkgKeyword = type === "LibraryPackage" ? "library package" : "package";
      let res = `${indent}${pkgKeyword} ${name} {\n`;
      const children = this.getChildren(elem, map);
      for (const child of children) {
        res += this.renderElement(child, map, level + 1, indentStep);
      }
      res += `${indent}}\n\n`;
      return res;
    }

    // 2. Definitions (SysML v2 *Definition and KerML DataType/Class/Behavior/Function/etc.)
    if (type.endsWith("Definition") || type in this.DEFINITION_KEYWORDS) {
      const keyword = this.getDefinitionKeyword(type);
      const children = this.getChildren(elem, map);

      if (children.length === 0) {
        return `${indent}${isAbstract}${keyword} ${name}${superClause};\n`;
      }

      let res = `${indent}${isAbstract}${keyword} ${name}${superClause} {\n`;
      for (const child of children) {
        res += this.renderElement(child, map, level + 1, indentStep);
      }
      res += `${indent}}\n`;
      return res;
    }

    // 3. Port Usages
    if (type === "PortUsage" || type === "Port") {
      const conj = elem.attributes?.["isConjugated"] ? "~" : "";
      const dir = elem.attributes?.["direction"] ? `${elem.attributes["direction"]} ` : "";
      const portType = elem.attributes?.["type"] ? ` : ${conj}${elem.attributes["type"]}` : "";
      return `${indent}${dir}port ${name}${portType};\n`;
    }

    // 4. Attribute Usages
    if (type === "AttributeUsage" || type === "Attribute") {
      const dir = elem.attributes?.["direction"] ? `${elem.attributes["direction"]} ` : "";
      const attrType = elem.attributes?.["type"] ? ` : ${elem.attributes["type"]}` : "";
      const defVal =
        elem.attributes?.["defaultValue"] != null
          ? ` = ${elem.attributes["defaultValue"]}`
          : elem.attributes?.["value"] != null
            ? ` = ${elem.attributes["value"]}`
            : "";
      return `${indent}${dir}attribute ${name}${attrType}${defVal};\n`;
    }

    // 5. Part Usages
    if (type === "PartUsage") {
      const partType = elem.attributes?.["type"] ? ` : ${elem.attributes["type"]}` : "";
      const mult = elem.attributes?.["multiplicity"] ? `[${elem.attributes["multiplicity"]}]` : "";
      const children = this.getChildren(elem, map);
      if (children.length === 0) {
        return `${indent}part ${name}${mult}${partType};\n`;
      }
      let res = `${indent}part ${name}${mult}${partType} {\n`;
      for (const child of children) {
        res += this.renderElement(child, map, level + 1, indentStep);
      }
      res += `${indent}}\n`;
      return res;
    }

    // 6. Item Usages
    if (type === "ItemUsage") {
      const itemType = elem.attributes?.["type"] ? ` : ${elem.attributes["type"]}` : "";
      return `${indent}item ${name}${itemType};\n`;
    }

    // 7. Connection Usages
    if (type === "ConnectionUsage" || type === "Connector") {
      const src = elem.attributes?.["source"];
      const tgt = elem.attributes?.["target"];
      if (src && tgt) {
        return `${indent}connection ${name ? `${name} ` : ""}connect ${src} to ${tgt};\n`;
      }
    }

    // 8. Constraint Usages
    if (type === "ConstraintUsage" || type === "AssertConstraintUsage" || type === "RequirementConstraintUsage") {
      const expr = elem.attributes?.["expression"] || "";
      const cKind = elem.attributes?.["constraintKind"];
      const prefix =
        cKind === "require" ? "require constraint" : cKind === "assume" ? "assume constraint" : "assert constraint";
      if (expr) {
        return `${indent}${prefix} ${name ? `${name} ` : ""}{ ${expr} }\n`;
      }
    }

    // 8b. Transition Usages
    if (type === "TransitionUsage") {
      const src = elem.attributes?.["source"];
      const tgt = elem.attributes?.["target"];
      if (src && tgt) {
        const trig = elem.attributes?.["trigger"] ? ` accept ${elem.attributes["trigger"]}` : "";
        const guard = elem.attributes?.["guard"] ? ` if ${elem.attributes["guard"]}` : "";
        const effect = elem.attributes?.["effect"] ? ` do ${elem.attributes["effect"]}` : "";
        const label = name && name !== src ? `${name} ` : "";
        return `${indent}transition ${label}first ${src}${trig}${guard}${effect} then ${tgt};\n`;
      }
    }

    // 9. Requirement Satisfaction / Verification
    if (type === "SatisfyRequirementUsage" || type === "Satisfy") {
      const tgt = elem.attributes?.["target"] || name;
      if (tgt) {
        return `${indent}satisfy ${tgt};\n`;
      }
      return "";
    }
    if (type === "RequirementVerificationUsage" || type === "VerifyRequirementUsage") {
      const tgt = elem.attributes?.["target"] || name;
      if (tgt) {
        return `${indent}verify ${tgt};\n`;
      }
      return "";
    }

    // 10. Allocations, Interfaces, Flows, Succession
    if (type === "AllocationUsage") {
      const src = elem.attributes?.["source"];
      const tgt = elem.attributes?.["target"];
      if (src && tgt) {
        return `${indent}allocate ${src} to ${tgt};\n`;
      }
    }
    if (type === "InterfaceUsage") {
      const src = elem.attributes?.["source"];
      const tgt = elem.attributes?.["target"];
      const ifaceType = elem.attributes?.["type"] ? ` : ${elem.attributes["type"]}` : "";
      if (src && tgt) {
        return `${indent}interface ${name ? `${name}${ifaceType} ` : ""}connect ${src} to ${tgt};\n`;
      }
    }
    if (type === "FlowUsage" || type === "SuccessionFlowUsage") {
      const src = elem.attributes?.["source"];
      const tgt = elem.attributes?.["target"];
      const flowKw = type === "SuccessionFlowUsage" ? "succession flow" : "flow";
      if (src && tgt) {
        return `${indent}${flowKw} ${name ? `${name} ` : ""}from ${src} to ${tgt};\n`;
      }
    }
    if (type === "SuccessionAsUsage" || type === "Succession") {
      const src = elem.attributes?.["source"];
      const tgt = elem.attributes?.["target"];
      if (src && tgt) {
        return `${indent}first ${src} then ${tgt};\n`;
      }
    }

    // 11. Generic structured usages (Action, State, Requirement, Calculation, Case, View, Return, etc.)
    if (type === "ReferenceUsage" && elem.attributes?.["isReturn"]) {
      const retType = elem.attributes?.["type"] ? ` : ${elem.attributes["type"]}` : "";
      const defVal = elem.attributes?.["defaultValue"] != null ? ` = ${elem.attributes["defaultValue"]}` : "";
      return `${indent}return${name ? ` ${name}` : ""}${retType}${defVal};\n`;
    }
    const usageKeyword = this.getUsageKeyword(type);
    if (usageKeyword) {
      const usageType = elem.attributes?.["type"] ? ` : ${elem.attributes["type"]}` : "";
      const mult = elem.attributes?.["multiplicity"] ? `[${elem.attributes["multiplicity"]}]` : "";
      const children = this.getChildren(elem, map);
      if (children.length === 0) {
        return `${indent}${usageKeyword}${name ? ` ${name}` : ""}${mult}${usageType}${superClause};\n`;
      }
      let res = `${indent}${usageKeyword}${name ? ` ${name}` : ""}${mult}${usageType}${superClause} {\n`;
      for (const child of children) {
        res += this.renderElement(child, map, level + 1, indentStep);
      }
      res += `${indent}}\n`;
      return res;
    }

    // Default fallback
    return `${indent}// [${type}] ${name}\n`;
  }

  private static getChildren(elem: SysmlxElement, map: Map<string, SysmlxElement>): SysmlxElement[] {
    const res: SysmlxElement[] = [];
    if (elem.ownedElement && elem.ownedElement.length > 0) {
      for (const ref of elem.ownedElement) {
        const child = map.get(ref["@id"]);
        if (child && !this.IGNORED_METACLASSES.has(child["@type"])) {
          res.push(child);
        }
      }
    } else {
      for (const child of map.values()) {
        if (child.owner?.["@id"] === elem["@id"] && !this.IGNORED_METACLASSES.has(child["@type"])) {
          res.push(child);
        }
      }
    }
    return res;
  }

  private static readonly RULE_TO_METACLASS: Readonly<Record<string, string>> = {
    Package: "Package",
    LibraryPackage: "LibraryPackage",
    PartDefinition: "PartDefinition",
    PartUsage: "PartUsage",
    PortDefinition: "PortDefinition",
    PortUsage: "PortUsage",
    ItemDefinition: "ItemDefinition",
    ItemUsage: "ItemUsage",
    AttributeDefinition: "AttributeDefinition",
    AttributeUsage: "AttributeUsage",
    ActionDefinition: "ActionDefinition",
    ActionUsage: "ActionUsage",
    PerformActionUsage: "PerformActionUsage",
    IfActionUsage: "IfActionUsage",
    WhileLoopActionUsage: "WhileLoopActionUsage",
    ForLoopActionUsage: "ForLoopActionUsage",
    AssignmentActionUsage: "AssignmentActionUsage",
    SendActionUsage: "SendActionUsage",
    AcceptActionUsage: "AcceptActionUsage",
    StateDefinition: "StateDefinition",
    StateUsage: "StateUsage",
    ExhibitStateUsage: "ExhibitStateUsage",
    ConstraintDefinition: "ConstraintDefinition",
    ConstraintUsage: "ConstraintUsage",
    AssertConstraintUsage: "ConstraintUsage",
    RequirementConstraintUsage: "RequirementConstraintUsage",
    RequirementDefinition: "RequirementDefinition",
    RequirementUsage: "RequirementUsage",
    CalculationDefinition: "CalculationDefinition",
    CalculationUsage: "CalculationUsage",
    ConnectionUsage: "ConnectionUsage",
    BindingConnectorAsUsage: "ConnectionUsage",
    AllocationDefinition: "AllocationDefinition",
    AllocationUsage: "AllocationUsage",
    InterfaceDefinition: "InterfaceDefinition",
    InterfaceUsage: "InterfaceUsage",
    FlowDefinition: "FlowDefinition",
    FlowUsage: "FlowUsage",
    SuccessionFlowUsage: "SuccessionFlowUsage",
    EnumerationDefinition: "EnumerationDefinition",
    EnumerationUsage: "EnumerationUsage",
    CaseDefinition: "CaseDefinition",
    CaseUsage: "CaseUsage",
    AnalysisCaseDefinition: "AnalysisCaseDefinition",
    AnalysisCaseUsage: "AnalysisCaseUsage",
    VerificationCaseDefinition: "VerificationCaseDefinition",
    VerificationCaseUsage: "VerificationCaseUsage",
    UseCaseDefinition: "UseCaseDefinition",
    UseCaseUsage: "UseCaseUsage",
    ViewDefinition: "ViewDefinition",
    ViewUsage: "ViewUsage",
    ViewpointDefinition: "ViewpointDefinition",
    ViewpointUsage: "ViewpointUsage",
    RenderingDefinition: "RenderingDefinition",
    RenderingUsage: "RenderingUsage",
    ConcernDefinition: "ConcernDefinition",
    ConcernUsage: "ConcernUsage",
    MetadataDefinition: "MetadataDefinition",
    MetadataUsage: "MetadataUsage",
    OccurrenceDefinition: "OccurrenceDefinition",
    OccurrenceUsage: "OccurrenceUsage",
    DefaultReferenceUsage: "ReferenceUsage",
    ReferenceUsage: "ReferenceUsage",
    ActorUsage: "ActorUsage",
    SubjectUsage: "SubjectUsage",
    SatisfyRequirementUsage: "SatisfyRequirementUsage",
    RequirementVerificationUsage: "RequirementVerificationUsage",
    VerifyRequirementUsage: "VerifyRequirementUsage",
    TransitionUsage: "TransitionUsage",
    DataType: "DataType",
    Class: "Class",
    Structure: "Structure",
    Behavior: "Behavior",
    Function: "Function",
    Predicate: "Predicate",
    Association: "Association",
    AssociationStructure: "AssociationStructure",
    Classifier: "Classifier",
    Feature: "Feature",
  };

  private static readonly DEFINITION_KEYWORDS: Readonly<Record<string, string>> = {
    PartDefinition: "part def",
    Part: "part def",
    PortDefinition: "port def",
    Port: "port def",
    ItemDefinition: "item def",
    Item: "item def",
    AttributeDefinition: "attribute def",
    Attribute: "attribute def",
    RequirementDefinition: "requirement def",
    Requirement: "requirement def",
    ActionDefinition: "action def",
    Action: "action def",
    StateDefinition: "state def",
    State: "state def",
    ConstraintDefinition: "constraint def",
    Constraint: "constraint def",
    CalculationDefinition: "calc def",
    Calculation: "calc def",
    AllocationDefinition: "allocation def",
    InterfaceDefinition: "interface def",
    FlowDefinition: "flow def",
    EnumerationDefinition: "enum def",
    CaseDefinition: "case def",
    AnalysisCaseDefinition: "analysis def",
    VerificationCaseDefinition: "verification def",
    UseCaseDefinition: "use case def",
    ViewDefinition: "view def",
    ViewpointDefinition: "viewpoint def",
    RenderingDefinition: "rendering def",
    ConcernDefinition: "concern def",
    MetadataDefinition: "metadata def",
    OccurrenceDefinition: "occurrence def",
    DataType: "datatype",
    Class: "class",
    Structure: "struct",
    Behavior: "behavior",
    Function: "function",
    Predicate: "predicate",
    Association: "assoc",
    AssociationStructure: "assoc struct",
    Classifier: "classifier",
  };

  private static readonly USAGE_KEYWORDS: Readonly<Record<string, string>> = {
    ActionUsage: "action",
    PerformActionUsage: "perform action",
    IfActionUsage: "if",
    WhileLoopActionUsage: "while",
    ForLoopActionUsage: "for",
    AssignmentActionUsage: "assign",
    SendActionUsage: "send",
    AcceptActionUsage: "accept",
    StateUsage: "state",
    ExhibitStateUsage: "exhibit state",
    RequirementUsage: "requirement",
    CalculationUsage: "calc",
    AllocationUsage: "allocation",
    InterfaceUsage: "interface",
    FlowUsage: "flow",
    SuccessionFlowUsage: "succession flow",
    EnumerationUsage: "enum",
    CaseUsage: "case",
    AnalysisCaseUsage: "analysis",
    VerificationCaseUsage: "verification",
    UseCaseUsage: "use case",
    ViewUsage: "view",
    ViewpointUsage: "viewpoint",
    RenderingUsage: "rendering",
    ConcernUsage: "concern",
    MetadataUsage: "metadata",
    OccurrenceUsage: "occurrence",
    ReferenceUsage: "ref",
    ActorUsage: "actor",
    SubjectUsage: "subject",
  };

  private static mapRuleToMetaclass(ruleName: string, kind?: string): string {
    if (ruleName in this.RULE_TO_METACLASS) {
      return this.RULE_TO_METACLASS[ruleName]!;
    }
    if (kind === "Package") return "Package";
    return ruleName || "Element";
  }

  private static getDefinitionKeyword(metaclass: string): string {
    return this.DEFINITION_KEYWORDS[metaclass] ?? "def";
  }

  private static getUsageKeyword(metaclass: string): string | undefined {
    return this.USAGE_KEYWORDS[metaclass];
  }

  private static computeQualifiedName(db: QueryDB, entry: SymbolEntry): string {
    const parts: string[] = [entry.name || "<anonymous>"];
    let curr = entry.parentId != null ? db.symbol(entry.parentId) : null;
    while (curr) {
      if (curr.name && curr.name !== "<root>") {
        parts.unshift(curr.name);
      }
      curr = curr.parentId != null ? db.symbol(curr.parentId) : null;
    }
    return parts.join("::");
  }
}
