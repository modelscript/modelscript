// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * OMG SysML v2 / KerML XMI Interchange (.xmi / .sysml.xmi).
 *
 * Implements standard OMG XMI 2.5.1 serialization and deserialization for SysML v2 & KerML
 * models, interoperable with `.sysmlx` JSON-LD via `SysML2ModelInterchange`.
 */

import { randomUUID } from "node:crypto";
import {
  OMG_SYSML2_CONTEXT,
  SysML2ModelInterchange,
  type SysmlxDocument,
  type SysmlxElement,
  type SysmlxRelationship,
} from "./sysmlx-interchange.js";

export const OMG_XMI_NS = "http://www.omg.org/spec/XMI/20131001";
export const OMG_SYSML2_XMI_NS = "https://www.omg.org/spec/SysML/20250201";
export const OMG_KERML_XMI_NS = "https://www.omg.org/spec/KerML/20250201";

export interface XmiExportOptions {
  sourceUri?: string | undefined;
  description?: string | undefined;
  includeStandardLibrary?: boolean | undefined;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function unescapeXml(value: string): string {
  return value
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&");
}

function parseXmlAttributes(attrText: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRegex = /([A-Za-z_][A-Za-z0-9_:-]*)\s*=\s*"([^"]*)"/g;
  let match: RegExpExecArray | null;
  while ((match = attrRegex.exec(attrText)) !== null) {
    attrs[match[1]!] = unescapeXml(match[2]!);
  }
  return attrs;
}

export class SysML2XmiInterchange {
  /**
   * Exports SysML v2 textual source code to OMG XMI 2.5.1 XML.
   */
  public static async exportToXmi(sysmlSource: string, options: XmiExportOptions = {}): Promise<string> {
    const doc = await SysML2ModelInterchange.exportToSysmlx(sysmlSource, options);
    return this.sysmlxToXmi(doc);
  }

  /**
   * Converts a `.sysmlx` JSON-LD document into OMG XMI 2.5.1 XML.
   */
  public static sysmlxToXmi(doc: SysmlxDocument): string {
    const elements = doc["@graph"].filter((e): e is SysmlxElement => !("relationshipType" in e));
    const elemById = new Map<string, SysmlxElement>();
    for (const el of elements) {
      elemById.set(el["@id"], el);
    }

    const roots = elements.filter((e) => !e.owner || !elemById.has(e.owner["@id"]));
    const lines: string[] = [
      `<?xml version="1.0" encoding="UTF-8"?>`,
      `<xmi:XMI xmlns:xmi="${OMG_XMI_NS}" xmlns:sysml="${OMG_SYSML2_XMI_NS}" xmlns:kerml="${OMG_KERML_XMI_NS}">`,
    ];

    for (const root of roots) {
      lines.push(this.renderXmiElement(root, elemById, 1, "ownedMember"));
    }

    lines.push(`</xmi:XMI>`);
    return lines.join("\n") + "\n";
  }

  private static renderXmiElement(
    elem: SysmlxElement,
    elemById: Map<string, SysmlxElement>,
    level: number,
    tagName: string,
  ): string {
    const indent = "  ".repeat(level);
    const xmiId = elem["@id"];
    const xmiType = `sysml:${elem["@type"]}`;
    const attrs: string[] = [`xmi:type="${escapeXml(xmiType)}"`, `xmi:id="${escapeXml(xmiId)}"`];

    if (elem.name) attrs.push(`declaredName="${escapeXml(elem.name)}"`);
    if (elem.qualifiedName) attrs.push(`qualifiedName="${escapeXml(elem.qualifiedName)}"`);
    if (elem.isAbstract) attrs.push(`isAbstract="true"`);
    if (elem.attributes?.["type"]) attrs.push(`type="${escapeXml(String(elem.attributes["type"]))}"`);
    if (elem.attributes?.["direction"]) attrs.push(`direction="${escapeXml(String(elem.attributes["direction"]))}"`);
    if (elem.attributes?.["isConjugated"]) attrs.push(`isConjugated="true"`);
    if (elem.attributes?.["isReturn"]) attrs.push(`isReturn="true"`);
    if (elem.attributes?.["defaultValue"] !== undefined) {
      attrs.push(`defaultValue="${escapeXml(String(elem.attributes["defaultValue"]))}"`);
    }
    if (elem.attributes?.["expression"]) attrs.push(`expression="${escapeXml(String(elem.attributes["expression"]))}"`);
    if (elem.attributes?.["constraintKind"]) {
      attrs.push(`constraintKind="${escapeXml(String(elem.attributes["constraintKind"]))}"`);
    }
    if (elem.attributes?.["trigger"]) attrs.push(`trigger="${escapeXml(String(elem.attributes["trigger"]))}"`);
    if (elem.attributes?.["guard"]) attrs.push(`guard="${escapeXml(String(elem.attributes["guard"]))}"`);
    if (elem.attributes?.["effect"]) attrs.push(`effect="${escapeXml(String(elem.attributes["effect"]))}"`);
    if (elem.attributes?.["returnExpression"]) {
      attrs.push(`returnExpression="${escapeXml(String(elem.attributes["returnExpression"]))}"`);
    }
    if (elem.attributes?.["source"]) attrs.push(`source="${escapeXml(String(elem.attributes["source"]))}"`);
    if (elem.attributes?.["target"]) attrs.push(`target="${escapeXml(String(elem.attributes["target"]))}"`);

    const children: SysmlxElement[] = [];
    if (elem.ownedElement && elem.ownedElement.length > 0) {
      for (const ref of elem.ownedElement) {
        const child = elemById.get(ref["@id"]);
        if (child) children.push(child);
      }
    } else {
      for (const candidate of elemById.values()) {
        if (candidate.owner?.["@id"] === xmiId) children.push(candidate);
      }
    }

    const superclasses = elem.superclasses ?? [];
    if (children.length === 0 && superclasses.length === 0) {
      return `${indent}<${tagName} ${attrs.join(" ")} />`;
    }

    const lines: string[] = [`${indent}<${tagName} ${attrs.join(" ")}>`];
    for (const sup of superclasses) {
      const relId = `urn:uuid:${randomUUID()}`;
      lines.push(
        `${indent}  <ownedRelationship xmi:type="kerml:Subclassification" xmi:id="${escapeXml(relId)}" general="${escapeXml(sup)}" />`,
      );
    }
    for (const child of children) {
      lines.push(this.renderXmiElement(child, elemById, level + 1, "ownedMember"));
    }
    lines.push(`${indent}</${tagName}>`);
    return lines.join("\n");
  }

  /**
   * Parses an OMG XMI 2.5.1 document into a `.sysmlx` JSON-LD document.
   */
  public static xmiToSysmlx(xmiText: string): SysmlxDocument {
    const elements: SysmlxElement[] = [];
    const relationships: SysmlxRelationship[] = [];
    const stack: SysmlxElement[] = [];

    const tagRegex = /<(\/?)([A-Za-z_][A-Za-z0-9_:-]*)([^>]*?)(\/?)>/g;
    let match: RegExpExecArray | null;
    while ((match = tagRegex.exec(xmiText)) !== null) {
      const isClosing = match[1] === "/";
      const tagName = match[2]!;
      const attrText = match[3] ?? "";
      const isSelfClosing = match[4] === "/";

      if (tagName === "xmi:XMI" || tagName.startsWith("?")) continue;

      if (isClosing) {
        if (tagName === "ownedMember" && stack.length > 0) {
          stack.pop();
        }
        continue;
      }

      const attrs = parseXmlAttributes(attrText);
      const rawType = attrs["xmi:type"] ?? "";
      const metaclass = rawType.includes(":") ? rawType.split(":")[1]! : rawType || "Element";

      if (tagName === "ownedRelationship" && stack.length > 0) {
        const parent = stack[stack.length - 1]!;
        const general = attrs["general"];
        if (general && (metaclass === "Subclassification" || metaclass === "Specialization")) {
          parent.superclasses = parent.superclasses ?? [];
          parent.superclasses.push(general);
          relationships.push({
            "@id": attrs["xmi:id"] ?? `urn:uuid:${randomUUID()}`,
            "@type": "Subclassification",
            relationshipType: "specialization",
            source: [{ "@id": parent["@id"] }],
            target: [{ "@id": `urn:sysml2:type:${general}` }],
          });
        }
        continue;
      }

      if (tagName === "ownedMember" || rawType) {
        const id = attrs["xmi:id"] ?? `urn:uuid:${randomUUID()}`;
        const parent = stack.length > 0 ? stack[stack.length - 1]! : null;

        const elemAttrs: Record<string, unknown> = {};
        for (const key of [
          "type",
          "direction",
          "defaultValue",
          "expression",
          "constraintKind",
          "trigger",
          "guard",
          "effect",
          "returnExpression",
          "source",
          "target",
        ]) {
          if (attrs[key] !== undefined) elemAttrs[key] = attrs[key];
        }
        if (attrs["isConjugated"] === "true") elemAttrs["isConjugated"] = true;
        if (attrs["isReturn"] === "true") elemAttrs["isReturn"] = true;

        const elem: SysmlxElement = {
          "@id": id,
          "@type": metaclass,
          name: attrs["declaredName"] ?? attrs["name"],
          qualifiedName: attrs["qualifiedName"],
          isAbstract: attrs["isAbstract"] === "true" ? true : undefined,
          owner: parent ? { "@id": parent["@id"] } : null,
          attributes: Object.keys(elemAttrs).length > 0 ? elemAttrs : undefined,
        };

        if (parent) {
          parent.ownedElement = parent.ownedElement ?? [];
          parent.ownedElement.push({ "@id": id });
        }

        elements.push(elem);
        if (!isSelfClosing) {
          stack.push(elem);
        }
      }
    }

    return {
      "@context": OMG_SYSML2_CONTEXT,
      metadata: {
        generator: "ModelScript SysML v2 XMI Interchange Engine",
        version: "1.0",
        created: new Date().toISOString(),
        description: "Imported from OMG XMI 2.5.1",
      },
      "@graph": [...elements, ...relationships],
    };
  }

  /**
   * Imports an OMG XMI 2.5.1 document and reconstructs textual SysML v2 source code.
   */
  public static importFromXmi(xmiText: string): string {
    const doc = this.xmiToSysmlx(xmiText);
    return SysML2ModelInterchange.importFromSysmlx(doc);
  }
}
