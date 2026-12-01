// SPDX-License-Identifier: AGPL-3.0-or-later

import type {
  ComponentPropertyData,
  EntityPropertySchema,
  PropertyFieldConfig,
  PropertyGroupConfig,
  PropertyTabConfig,
} from "@modelscript/diagram/protocol";
import { Cst } from "../../../src-gen/bindings.js";
import { containsWholeWordOutsideStrings, isAsciiWhitespaceCode } from "../../flattener/expressions/index.js";
import { ModelicaVariability } from "../../types.js";
import { AnnotationEvaluator } from "../annotation-evaluator.js";
import type { ModelicaClassInstance } from "../types.js";
import { extractCstModifierValue, extractCstNestedModifierValue, resolveElementUnit } from "./cst-macros.js";
import {
  asDataSyntaxNode,
  collectAllComponents,
  extractNamedModAssignmentFallback,
  formatPropertyValue,
  readValueAfterEqualsExcluding,
  stripAnnotationsAndComments,
  stripCommentsAndStrings,
  stripLeadingEqualsAndTrailingSemi,
  stripQuotes,
  toDashedSlugId,
  type ChoicesAnnotationLike,
  type DataElementLike,
  type DataModificationLike,
  type DataQueryDbLike,
  type DataResourceContextLike,
  type DataSyntaxNode,
  type DialogAnnotationLike,
} from "./shared.js";
import { getClassIconSvg } from "./x6-renderer.js";

function stripEnvelopeTagPair(html: string, tagName: string): string {
  let s = html.trim();
  const lowerStart = `<${tagName}`;
  if (s.toLowerCase().startsWith(lowerStart)) {
    const nextCh = s[lowerStart.length];
    if (nextCh === ">" || (nextCh !== undefined && isAsciiWhitespaceCode(s.charCodeAt(lowerStart.length)))) {
      const closeBracket = s.indexOf(">", lowerStart.length);
      if (closeBracket >= 0) {
        s = s.slice(closeBracket + 1).trimStart();
      }
    }
  }
  const lowerClose = `</${tagName}`;
  if (s.endsWith(">")) {
    const closeIdx = s.toLowerCase().lastIndexOf(lowerClose);
    if (closeIdx >= 0 && closeIdx + lowerClose.length < s.length) {
      const between = s.slice(closeIdx + lowerClose.length, s.length - 1);
      if (between.trim() === "") {
        s = s.slice(0, closeIdx).trimEnd();
      }
    }
  }
  return s;
}

function stripHtmlEnvelope(html: string): string {
  return stripEnvelopeTagPair(stripEnvelopeTagPair(html, "html"), "body").trim();
}

function processHtml(html: string | undefined, context: DataResourceContextLike | undefined): string | undefined {
  if (!html) return html;
  const stripped = stripHtmlEnvelope(html);
  if (!context) return stripped;

  const lower = stripped.toLowerCase();
  let out = "";
  let pos = 0;

  while (pos < stripped.length) {
    const imgStart = lower.indexOf("<img", pos);
    if (imgStart < 0) {
      out += stripped.slice(pos);
      break;
    }
    if (imgStart + 4 >= stripped.length || !isAsciiWhitespaceCode(stripped.charCodeAt(imgStart + 4))) {
      out += stripped.slice(pos, imgStart + 4);
      pos = imgStart + 4;
      continue;
    }
    // Find tag closing '>' outside quotes
    let quoteChar: string | null = null;
    let tagEnd = -1;
    for (let k = imgStart + 4; k < stripped.length; k++) {
      const ch = stripped[k]!;
      if (quoteChar) {
        if (ch === quoteChar) quoteChar = null;
      } else if (ch === '"' || ch === "'") {
        quoteChar = ch;
      } else if (ch === ">") {
        tagEnd = k;
        break;
      }
    }
    if (tagEnd < 0) {
      out += stripped.slice(pos);
      break;
    }

    const tag = stripped.slice(imgStart, tagEnd + 1);
    const tagLower = tag.toLowerCase();
    let srcAttrStart = -1;
    let srcValStart = -1;
    let srcValEnd = -1;
    let srcScan = 4;
    while (srcScan < tagLower.length) {
      const sIdx = tagLower.indexOf("src=", srcScan);
      if (sIdx < 0) break;
      const beforeWs = isAsciiWhitespaceCode(tagLower.charCodeAt(sIdx - 1));
      const q = tag[sIdx + 4];
      if (beforeWs && (q === '"' || q === "'")) {
        const closeQ = tag.indexOf(q, sIdx + 5);
        if (closeQ > sIdx + 5 && tag.startsWith("modelica://", sIdx + 5)) {
          srcAttrStart = sIdx;
          srcValStart = sIdx + 5;
          srcValEnd = closeQ;
          break;
        }
      }
      srcScan = sIdx + 4;
    }

    out += stripped.slice(pos, imgStart);
    if (srcAttrStart < 0) {
      out += tag;
    } else {
      const fullUri = tag.slice(srcValStart, srcValEnd);
      const resolvedPath = context.resolveURI?.(fullUri);
      let replacement: string | null = null;
      if (resolvedPath && context.fs?.readBinary && context.fs?.extname) {
        try {
          const binary = context.fs.readBinary(resolvedPath);
          if (binary) {
            const chunks: string[] = [];
            const chunkSize = 8192;
            for (let i = 0; i < binary.length; i += chunkSize) {
              chunks.push(String.fromCharCode(...binary.subarray(i, i + chunkSize)));
            }
            const base64 = btoa(chunks.join(""));
            const ext = context.fs.extname(resolvedPath).toLowerCase().substring(1);
            const mimeType = ext === "svg" ? "image/svg+xml" : `image/${ext}`;
            replacement = tag.slice(0, srcValStart) + `data:${mimeType};base64,${base64}` + tag.slice(srcValEnd);
          }
        } catch (e) {
          console.warn(`Failed to read image ${fullUri}:`, e);
        }
      }
      if (replacement !== null) {
        out += replacement;
      } else {
        out += tag.slice(0, srcAttrStart) + 'style="display:none"' + tag.slice(srcValEnd + 1);
      }
    }
    pos = tagEnd + 1;
  }

  return out;
}

function extractFirstQuotedString(text?: string): string | undefined {
  if (!text) return undefined;
  const start = text.indexOf('"');
  if (start === -1) return undefined;
  let end = start + 1;
  const len = text.length;
  while (end < len) {
    if (text[end] === "\\") {
      end += 2;
    } else if (text[end] === '"') {
      return text.slice(start + 1, end);
    } else {
      end++;
    }
  }
  return undefined;
}

export function buildComponentProperties(
  classInstance: ModelicaClassInstance,
  componentName: string,
): ComponentPropertyData | null {
  const component = classInstance?.components?.find((c) => c.name === componentName);
  if (!component) return null;

  const componentClassInstance = component.classInstance;
  if (!componentClassInstance) return null;

  const evaluator = new AnnotationEvaluator(componentClassInstance);

  // Extract parameters and build structured tabs & groups
  const parameters: ComponentPropertyData["parameters"] = [];
  const tabMap = new Map<string, Map<string, PropertyFieldConfig[]>>();
  const values: Record<string, unknown> = {
    name: component.name ?? "",
    description: component.description ?? "",
  };

  const getOrCreateGroup = (tabName: string, groupName: string): PropertyFieldConfig[] => {
    if (!tabMap.has(tabName)) {
      tabMap.set(tabName, new Map());
    }
    const groups = tabMap.get(tabName)!;
    if (!groups.has(groupName)) {
      groups.set(groupName, []);
    }
    return groups.get(groupName)!;
  };

  // Collect candidate elements across elements (tests), inherited components, and direct components
  const candidateElements: DataElementLike[] = [];
  const visitedNames = new Set<string>();

  if (Array.isArray(componentClassInstance["elements"])) {
    for (const el of componentClassInstance["elements"] as DataElementLike[]) {
      if (el && el.name && !visitedNames.has(el.name)) {
        visitedNames.add(el.name);
        candidateElements.push(el);
      }
    }
  }

  const inheritedComponents = collectAllComponents(componentClassInstance);
  for (const comp of inheritedComponents) {
    if (comp && comp.name && !visitedNames.has(comp.name)) {
      visitedNames.add(comp.name);
      candidateElements.push(comp as DataElementLike);
    }
  }

  if (Array.isArray(componentClassInstance.components)) {
    for (const comp of componentClassInstance.components) {
      if (comp && comp.name && !visitedNames.has(comp.name)) {
        visitedNames.add(comp.name);
        candidateElements.push(comp as DataElementLike);
      }
    }
  }

  const compClassDb = componentClassInstance.db as DataQueryDbLike | undefined;
  const compMod = component["modification"] as DataModificationLike | undefined;
  const compDirectCst = (component["cstNode"] ?? component["abstractSyntaxNode"]) as DataSyntaxNode | undefined;

  for (const element of candidateElements) {
    const isComp =
      element.isComponentInstance === true ||
      element.kind === "Component" ||
      element.declaration?.kind === "Component" ||
      element.kind === "Variable" ||
      element.declaration?.kind === "Variable";

    let variability: unknown = element.variability;
    if (!variability && element.declaration?.metadata?.variability) {
      variability = element.declaration.metadata.variability;
    }
    if (!variability && element.declaration?.id != null && compClassDb?.query) {
      try {
        variability = compClassDb.query("variability", element.declaration.id);
      } catch {}
    }
    if (!variability) {
      const node = element.cstNode ?? element.abstractSyntaxNode;
      let p = node?.parent;
      while (p && !variability) {
        if (Cst.ComponentClause.is(asDataSyntaxNode(p))) {
          const tp =
            (Cst.ComponentClause.is(asDataSyntaxNode(p))
              ? Cst.ComponentClause.typePrefix(asDataSyntaxNode(p))
              : null) ?? p.children?.find((c) => Cst.TypePrefix.is(asDataSyntaxNode(c)));
          if (tp?.text?.includes("parameter")) variability = ModelicaVariability.PARAMETER;
          else if (tp?.text?.includes("constant")) variability = ModelicaVariability.CONSTANT;
          break;
        }
        p = p.parent;
      }
      if (!variability) {
        const text = node?.parent?.text || node?.text || "";
        const cleanText = stripCommentsAndStrings(text);
        if (containsWholeWordOutsideStrings(cleanText, "parameter")) {
          variability = ModelicaVariability.PARAMETER;
        }
      }
    }

    const isParameter = variability === ModelicaVariability.PARAMETER || variability === "parameter";

    if (isComp && isParameter) {
      // 1. Caller override (e.g. R(R = 100))
      let value: string | undefined = undefined;
      const compArgExpr = compMod?.getModificationArgument?.(element.name ?? "")?.expression;
      if (compArgExpr != null) {
        value = formatPropertyValue(compArgExpr);
      }
      if (!value) {
        value = extractCstModifierValue(compDirectCst, element.name ?? "");
      }
      if (!value && compDirectCst) {
        const compCstText = stripAnnotationsAndComments(compDirectCst.text ?? "");
        const extracted = extractNamedModAssignmentFallback(compCstText, element.name ?? "", true);
        if (extracted) {
          value = extracted;
        }
      }

      // 2. Element's own default or start attribute
      if (!value) {
        const elemExpr = element.modification?.expression;
        if (elemExpr != null) {
          value = formatPropertyValue(elemExpr);
        }
      }
      if (!value) {
        const elemStartMod = element.modification?.getModificationArgument?.("start")?.expression;
        if (elemStartMod != null) {
          value = formatPropertyValue(elemStartMod);
        }
      }
      if (!value) {
        const elemCst = element.cstNode ?? element.abstractSyntaxNode;
        value = extractCstModifierValue(elemCst, "start") ?? extractCstModifierValue(elemCst, element.name ?? "");
      }
      if (!value && element.cstNode) {
        const valModNode = (element.cstNode.children || []).find(
          (c) => Cst.Modification.is(asDataSyntaxNode(c)) || c.type === "modification",
        );
        if (valModNode) {
          const modText = valModNode.text?.trim();
          if (modText?.startsWith("=")) {
            value = stripLeadingEqualsAndTrailingSemi(modText);
          }
        }
        if (!value) {
          const elemText = stripAnnotationsAndComments(element.cstNode.text ?? "");
          const startExtracted = extractNamedModAssignmentFallback(elemText, "start", false);
          if (startExtracted) {
            value = startExtracted;
          } else {
            const assignVal = readValueAfterEqualsExcluding(elemText, ';"\n');
            if (assignVal) {
              value = assignVal;
            }
          }
        }
      }
      if (!value) {
        const metaDefault = element.declaration?.metadata?.defaultValue ?? element.defaultValue;
        if (metaDefault !== undefined && metaDefault !== null && String(metaDefault) !== "") {
          value = String(metaDefault);
        }
      }
      if (!value) {
        value = "-";
      }

      // Unit
      const unit = resolveElementUnit(element);

      // Description
      let elemDescription = element.description;
      if (!elemDescription && element.declaration?.metadata?.description) {
        elemDescription = element.declaration.metadata.description;
      }
      if (!elemDescription && element.cstNode?.text) {
        elemDescription = extractFirstQuotedString(element.cstNode.text);
      }
      if (elemDescription) {
        elemDescription = stripQuotes(elemDescription);
      }

      const isBoolean =
        element.classInstance?.name === "Boolean" ||
        element.declaration?.metadata?.typeSpecifier === "Boolean" ||
        value === "true" ||
        value === "false";

      // Extract Dialog(...) annotation
      let dialogAnn: DialogAnnotationLike | null = null;
      if (typeof element.annotation === "function") {
        try {
          dialogAnn = element.annotation("Dialog") as DialogAnnotationLike | null;
        } catch {
          // ignore
        }
      }
      const compCst =
        element.cstNode ??
        element.abstractSyntaxNode ??
        (element.id && element.db?.cstNode ? element.db.cstNode(element.id) : null);
      if (!dialogAnn && compCst) {
        try {
          dialogAnn = evaluator.evaluate(compCst, "Dialog") as DialogAnnotationLike | null;
        } catch {
          // ignore
        }
      }

      const tabName =
        dialogAnn && typeof dialogAnn === "object" && typeof dialogAnn.tab === "string" ? dialogAnn.tab : "General";
      const groupName =
        dialogAnn && typeof dialogAnn === "object" && typeof dialogAnn.group === "string"
          ? dialogAnn.group
          : "Parameters";
      const enableCondition =
        dialogAnn && typeof dialogAnn === "object" && dialogAnn.enable !== undefined
          ? String(dialogAnn.enable)
          : undefined;

      // Extract choices/enumeration or choices(...) annotation
      let choices: string[] | undefined = undefined;
      const enumLits = element.classInstance?.enumLiterals;
      if (Array.isArray(enumLits) && enumLits.length > 0) {
        choices = enumLits.map((lit) =>
          typeof lit === "object" && lit !== null ? (lit.name ?? String(lit)) : String(lit),
        );
      }

      let choicesAnn: ChoicesAnnotationLike | null = null;
      if (typeof element.annotation === "function") {
        try {
          choicesAnn = element.annotation("choices") as ChoicesAnnotationLike | null;
        } catch {
          // ignore
        }
      }
      if (!choicesAnn && compCst) {
        try {
          choicesAnn = evaluator.evaluate(compCst, "choices") as ChoicesAnnotationLike | null;
        } catch {
          // ignore
        }
      }
      if (choicesAnn && typeof choicesAnn === "object") {
        const rawChoices = choicesAnn.choice || choicesAnn.choices;
        if (Array.isArray(rawChoices)) {
          choices = rawChoices.map((c: unknown) => {
            if (typeof c === "object" && c !== null) {
              const obj = c as { value?: unknown; name?: unknown };
              return String(obj.value ?? obj.name ?? c);
            }
            return String(c);
          });
        } else if (rawChoices !== undefined) {
          choices = [String(rawChoices)];
        }
      }

      if (!choices) {
        const typeSpec = element.declaration?.metadata?.typeSpecifier ?? element.classInstance?.name ?? "";
        if (
          typeSpec.endsWith("Blocks.Types.Init") ||
          (typeSpec.endsWith(".Init") && element.name === "initType") ||
          (typeSpec === "Init" && element.name === "initType")
        ) {
          choices = [
            "Modelica.Blocks.Types.Init.NoInit",
            "Modelica.Blocks.Types.Init.SteadyState",
            "Modelica.Blocks.Types.Init.InitialState",
            "Modelica.Blocks.Types.Init.InitialOutput",
          ];
        } else if (typeSpec.endsWith("Blocks.Types.InitPID")) {
          choices = [
            "Modelica.Blocks.Types.InitPID.NoInit",
            "Modelica.Blocks.Types.InitPID.SteadyState",
            "Modelica.Blocks.Types.InitPID.InitialState",
            "Modelica.Blocks.Types.InitPID.InitialOutput",
            "Modelica.Blocks.Types.InitPID.DoNotUse_InitialIntegratorState",
          ];
        }
      }

      let kind: PropertyFieldConfig["kind"] = "expression";
      if (dialogAnn && typeof dialogAnn === "object" && dialogAnn.colorSelector) {
        kind = "color";
      } else if (dialogAnn && typeof dialogAnn === "object" && (dialogAnn.loadSelector || dialogAnn.saveSelector)) {
        kind = "filePicker";
      } else if (isBoolean) {
        kind = "boolean";
      } else if (choices && choices.length > 0) {
        kind = "choice";
      } else if (unit) {
        kind = "quantity";
      }

      parameters.push({
        name: element.name ?? "",
        value,
        description: elemDescription ?? undefined,
        isBoolean,
        unit,
        tab: tabName,
        group: groupName,
        enable: enableCondition,
      });

      values[element.name ?? ""] = value;

      const fieldConfig: PropertyFieldConfig = {
        key: element.name ?? "",
        label: element.name ?? "",
        kind,
        description: elemDescription ?? undefined,
        defaultValue: value,
        unit,
        choices,
        enabledIf: enableCondition,
      };

      getOrCreateGroup(tabName, groupName).push(fieldConfig);

      if (dialogAnn && typeof dialogAnn === "object" && dialogAnn.showStartAttribute) {
        const startMod =
          element.classInstance?.modification?.getModificationArgument?.("start") ??
          element.modification?.getModificationArgument?.("start");
        const compStartArg = compMod
          ?.getModificationArgument?.(element.name ?? "")
          ?.classModification?.getModificationArgument?.("start");
        let startVal = formatPropertyValue(compStartArg?.expression) ?? formatPropertyValue(startMod?.expression);

        if (!startVal) {
          const nestedStart = extractCstNestedModifierValue(compDirectCst, element.name ?? "", "start");
          if (nestedStart) {
            startVal = nestedStart;
          } else {
            const elemCst = element.cstNode ?? element.abstractSyntaxNode;
            const elemStart = extractCstModifierValue(elemCst, "start");
            if (elemStart) {
              startVal = elemStart;
            }
          }
        }
        if (!startVal) {
          startVal = "-";
        }
        const startKey = `${element.name}.start`;
        values[startKey] = startVal;
        getOrCreateGroup(tabName, groupName).push({
          key: startKey,
          label: `${element.name}.start`,
          kind: unit ? "quantity" : "expression",
          description: `Start attribute for ${element.name}`,
          defaultValue: startVal,
          unit,
          enabledIf: enableCondition,
        });
      }
    }
  }

  // Extract documentation
  const docAnnotation =
    typeof componentClassInstance.annotation === "function"
      ? (componentClassInstance.annotation("Documentation") as {
          info?: string | undefined;
          revisions?: string | undefined;
        } | null)
      : null;

  const context = classInstance["context"] as DataResourceContextLike | undefined;
  const docInfo = processHtml(docAnnotation?.info, context);
  const docRevisions = processHtml(docAnnotation?.revisions, context);
  if (docInfo) values["docInfo"] = docInfo;
  if (docRevisions) values["docRevisions"] = docRevisions;

  // Render icon SVG
  const iconSvg = getClassIconSvg(componentClassInstance, 80, true, component);

  // Assemble tabs
  const tabs: PropertyTabConfig[] = [];
  for (const [tabId, groupsMap] of tabMap.entries()) {
    const groups: PropertyGroupConfig[] = [];
    for (const [groupId, fields] of groupsMap.entries()) {
      groups.push({
        id: toDashedSlugId(groupId),
        label: groupId,
        fields,
      });
    }
    tabs.push({
      id: toDashedSlugId(tabId),
      label: tabId,
      groups,
    });
  }

  if (docInfo || docRevisions) {
    const docGroups: PropertyGroupConfig[] = [];
    if (docInfo) {
      docGroups.push({
        id: "info",
        label: "Information",
        fields: [
          {
            key: "docInfo",
            label: "Information",
            kind: "html",
            defaultValue: docInfo,
            readOnly: true,
          },
        ],
      });
    }
    if (docRevisions) {
      docGroups.push({
        id: "revisions",
        label: "Revisions",
        fields: [
          {
            key: "docRevisions",
            label: "Revisions",
            kind: "html",
            defaultValue: docRevisions,
            readOnly: true,
          },
        ],
      });
    }
    tabs.push({
      id: "documentation",
      label: "Documentation",
      groups: docGroups,
    });
  }

  const schema: EntityPropertySchema = {
    title: `${component.name ?? ""} : ${componentClassInstance.name ?? ""}`,
    icon: iconSvg,
    tabs,
  };

  return {
    classKind: componentClassInstance.classKind ?? "unknown",
    className: componentClassInstance.compositeName || componentClassInstance.name || "",
    name: component.name ?? "",
    description: component.description ?? "",
    parameters,
    docInfo,
    docRevisions,
    iconSvg,
    schema,
    values,
  };
}
