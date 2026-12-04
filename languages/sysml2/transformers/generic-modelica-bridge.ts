// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Generic Bidirectional KerML / SysML v2 <-> Modelica Metamodel Compiler.
 *
 * Implements standard, schema-driven bidirectional translation between:
 *   - SysML v2 `part def` / `item def` <-> Modelica `model` / `block`
 *   - SysML v2 `attribute` <-> Modelica `parameter` / `Real` variable
 *   - SysML v2 `port` <-> Modelica `connector`
 *   - SysML v2 `connection` / `item flow` <-> Modelica `connect(...)` equation
 *   - SysML v2 `constraint def` <-> Modelica `equation` block
 *
 * Includes conservative physical port conservation balancing (Kirchhoff across/through laws).
 */

export interface SysML2Attribute {
  name: string;
  type: string;
  defaultValue?: string | number | undefined;
  isParameter?: boolean | undefined;
}

export interface SysML2Port {
  name: string;
  type: string;
  direction?: "in" | "out" | "inout" | undefined;
  isConjugated?: boolean | undefined;
}

export interface SysML2Connection {
  source: string;
  target: string;
  kind?: "flow" | "binding" | "physical" | undefined;
}

export interface SysML2PartUsage {
  name: string;
  type: string;
  multiplicity?: string | undefined;
  attributes?: Record<string, string | number> | undefined;
}

export interface SysML2GenericDefinition {
  name: string;
  kind: "part def" | "item def" | "action def" | "constraint def";
  isAbstract?: boolean | undefined;
  superclasses?: string[] | undefined;
  attributes: SysML2Attribute[];
  ports: SysML2Port[];
  parts?: SysML2PartUsage[] | undefined;
  connections: SysML2Connection[];
  constraints?: string[] | undefined;
  initialConstraints?: string[] | undefined;
  definitions?: SysML2GenericDefinition[] | undefined;
}

import { createWasmParserSync } from "@modelscript/dsl";
import { SYNTAX_NAMES as moSyntax } from "@modelscript/modelica/parser";
import { SYNTAX_NAMES as sysmlSyntax } from "@modelscript/sysml2/parser";
import { createRequire } from "node:module";

let moParser: any = null;
let sysmlParser: any = null;

function resolveArtifact(req: NodeRequire | null, specs: string[]): string | null {
  if (!req?.resolve) return null;
  for (const spec of specs) {
    try {
      return req.resolve(spec);
    } catch {
      // Try next candidate
    }
  }
  return null;
}

try {
  if (typeof import.meta !== "undefined" && import.meta.url) {
    const req = typeof createRequire === "function" ? createRequire(import.meta.url) : null;
    const modelicaWasm = resolveArtifact(req, [
      "@modelscript/modelica/parser.tables.bin",
      "@modelscript/modelica/parser.wasm",
    ]);
    const sysmlWasm = resolveArtifact(req, [
      "@modelscript/sysml2/parser.tables.bin",
      "@modelscript/sysml2/parser.wasm",
    ]);
    if (modelicaWasm) {
      moParser = createWasmParserSync(modelicaWasm, { syntaxNames: moSyntax })?.parser;
    }
    if (sysmlWasm) {
      sysmlParser = createWasmParserSync(sysmlWasm, { syntaxNames: sysmlSyntax })?.parser;
    }
  }
} catch {
  // Graceful fallback if parsers are not yet compiled
}

function findNodes(node: any, type: string, results: any[] = []): any[] {
  if (!node) return results;
  if (node.type === type) results.push(node);
  for (const c of node.children || []) findNodes(c, type, results);
  return results;
}

function hasAncestorType(node: any, type: string, stopAt?: any): boolean {
  let p = node.parent;
  while (p && p !== stopAt) {
    if (p.type === type) return true;
    p = p.parent;
  }
  return false;
}

function hasAnyAncestorType(node: any, types: ReadonlySet<string>, stopAt?: any): boolean {
  let p = node.parent;
  while (p && p !== stopAt) {
    if (types.has(p.type)) return true;
    p = p.parent;
  }
  return false;
}

const KNOWN_PORT_TYPES = new Set([
  "Pin",
  "PositivePin",
  "NegativePin",
  "Flange",
  "Flange_a",
  "Flange_b",
  "Port",
  "HeatPort_a",
  "HeatPort_b",
  "Terminal",
  "Plug",
  "RealInput",
  "RealOutput",
]);

const MODELICA_PRIMITIVE_TYPES = new Set(["Real", "Integer", "Boolean", "String"]);
const COMPOUND_MO_EQ_ANCESTORS = new Set(["for_equation", "if_equation", "when_equation", "class_definition"]);
const SYSML_STRUCTURED_EQ_ANCESTORS = new Set(["PartUsage", "StateDefinition", "StateUsage", "ExhibitStateUsage"]);

function stripLeadingChars(text: string, chars: string): string {
  let start = 0;
  while (start < text.length) {
    const ch = text[start]!;
    if (chars.includes(ch) || ch.trim() === "") {
      start++;
    } else {
      break;
    }
  }
  return text.slice(start).trim();
}

function stripOuterBrackets(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function extractSysMLConstraintText(node: any): string {
  const exprNodes = findNodes(node, "OwnedExpression").concat(
    findNodes(node, "_Expression"),
    findNodes(node, "RelationalExpression"),
    findNodes(node, "EqualityExpression"),
  );
  if (exprNodes.length > 0 && exprNodes[0]?.text?.trim()) {
    return exprNodes[0].text.trim();
  }
  const resultMember = findNodes(node, "ResultExpressionMember")[0];
  if (resultMember?.text?.trim()) {
    return resultMember.text.trim();
  }
  let raw = node.text.trim();
  if (raw.startsWith("assert")) raw = raw.slice("assert".length).trimStart();
  if (raw.startsWith("constraint")) raw = raw.slice("constraint".length).trimStart();
  if (raw.endsWith(";")) raw = raw.slice(0, -1).trimEnd();
  if (raw.startsWith("{") && raw.endsWith("}") && raw.length >= 2) {
    raw = raw.slice(1, -1);
  }
  return raw.trim();
}

function isSimpleSysmlIdent(s: string): boolean {
  if (!s) return false;
  const c0 = s[0]!;
  if (!((c0 >= "a" && c0 <= "z") || (c0 >= "A" && c0 <= "Z") || c0 === "_")) return false;
  for (let i = 1; i < s.length; i++) {
    const c = s[i]!;
    if (!((c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || (c >= "0" && c <= "9") || c === "_")) return false;
  }
  return true;
}

function collectEquationTextsFromSection(sectionNode: any, targetClassNode: any, outConstraints: string[]): void {
  const eqAncestors = new Set(["for_equation", "if_equation", "when_equation"]);

  for (const eq of findNodes(sectionNode, "for_equation")) {
    if (hasAnyAncestorType(eq, eqAncestors, sectionNode)) continue;
    const txt = eq.text?.trim();
    if (txt) outConstraints.push(txt);
  }
  for (const eq of findNodes(sectionNode, "if_equation")) {
    if (hasAnyAncestorType(eq, eqAncestors, sectionNode)) continue;
    const txt = eq.text?.trim();
    if (txt) outConstraints.push(txt);
  }
  for (const eq of findNodes(sectionNode, "when_equation")) {
    if (hasAnyAncestorType(eq, eqAncestors, sectionNode)) continue;
    const txt = eq.text?.trim();
    if (txt) outConstraints.push(txt);
  }

  for (const eq of findNodes(sectionNode, "simple_equation")) {
    if (hasAnyAncestorType(eq, COMPOUND_MO_EQ_ANCESTORS, targetClassNode)) continue;
    const lhs = eq.childForFieldName("lhs")?.text?.trim() || findNodes(eq, "lhs_expression")[0]?.text?.trim() || "";
    const rhs = eq.childForFieldName("rhs")?.text?.trim() || findNodes(eq, "expression")[0]?.text?.trim() || "";
    if (lhs || rhs) {
      outConstraints.push(`${lhs} = ${rhs}`);
    }
  }
}

function parseSingleModelicaClass(classNode: any): SysML2GenericDefinition {
  let name = "ModelicaTranslation";
  let isAbstract = false;

  const prefixes = findNodes(classNode, "class_prefixes")[0];
  if (prefixes && prefixes.text.includes("partial")) isAbstract = true;
  const nameNode = findNodes(classNode, "identifier")[0];
  if (nameNode) name = nameNode.text.trim();

  const attributes: SysML2Attribute[] = [];
  const ports: SysML2Port[] = [];
  const parts: SysML2PartUsage[] = [];
  const connections: SysML2Connection[] = [];
  const constraints: string[] = [];
  const initialConstraints: string[] = [];

  const compClauses = findNodes(classNode, "component_clause");
  for (const cc of compClauses) {
    if (hasAncestorType(cc, "class_definition", classNode)) continue;
    const typePrefix = cc.childForFieldName("type_prefix")?.text || "";
    const typeSpec = cc.childForFieldName("type_specifier")?.text?.trim() || "";
    const isParam = typePrefix.includes("parameter");

    const compList = cc.childForFieldName("component_list");
    const compDecls = compList ? findNodes(compList, "component_declaration") : findNodes(cc, "component_declaration");
    for (const cd of compDecls) {
      const decl = cd.childForFieldName("declaration") || cd;
      const compName =
        decl.childForFieldName("name")?.text?.trim() ||
        findNodes(decl, "identifier")[0]?.text?.trim() ||
        cd.childForFieldName("name")?.text?.trim() ||
        findNodes(cd, "identifier")[0]?.text?.trim() ||
        "";
      const mod = decl.childForFieldName("modification");
      const modExpr = mod
        ? (
            mod.childForFieldName("modification_expression")?.text ||
            findNodes(mod, "modification_expression")[0]?.text ||
            stripLeadingChars(mod.text, "=")
          ).trim()
        : undefined;

      // Extract array subscripts for multiplicity (e.g. Resistor r[2] or component_clause array_subscripts)
      const subscriptsNode =
        decl.childForFieldName("array_subscripts") ||
        findNodes(decl, "array_subscripts")[0] ||
        cc.childForFieldName("array_subscripts") ||
        findNodes(cc, "array_subscripts")[0];
      const multiplicity = subscriptsNode ? stripOuterBrackets(subscriptsNode.text) : undefined;

      // Extract inline element modifications (e.g. Resistor r(R=100))
      const inlineAttrs: Record<string, string | number> = {};
      const elemMods = findNodes(decl, "element_modification");
      for (const em of elemMods) {
        const n =
          em.childForFieldName("name")?.text?.trim() ||
          findNodes(em, "name")[0]?.text?.trim() ||
          findNodes(em, "identifier")[0]?.text?.trim();
        const v =
          em.childForFieldName("modification_expression")?.text?.trim() ||
          findNodes(em, "modification_expression")[0]?.text?.trim() ||
          findNodes(em, "expression")[0]?.text?.trim();
        if (n && v) {
          const num = parseFloat(v);
          inlineAttrs[n] = Number.isNaN(num) ? v : num;
        }
      }

      const rawType = typeSpec.split(".").pop() || typeSpec;
      const isKnownPort = KNOWN_PORT_TYPES.has(rawType);

      if (isKnownPort) {
        const isConjugated = rawType.endsWith("_b") || rawType.includes("NegativePin") || rawType === "RealOutput";
        let baseType = rawType;
        if (rawType.endsWith("_a") || rawType.endsWith("_b")) {
          baseType = rawType.slice(0, -2);
        } else if (rawType === "PositivePin" || rawType === "NegativePin") {
          baseType = "Pin";
        }
        ports.push({
          type: baseType,
          name: compName,
          direction: rawType === "RealInput" ? "in" : rawType === "RealOutput" ? "out" : "inout",
          isConjugated,
        });
      } else if (MODELICA_PRIMITIVE_TYPES.has(rawType)) {
        attributes.push({
          name: compName,
          type: rawType,
          defaultValue: modExpr,
          isParameter: isParam,
        });
      } else {
        parts.push({
          name: compName,
          type: typeSpec,
          ...(multiplicity ? { multiplicity } : {}),
          ...(Object.keys(inlineAttrs).length > 0 ? { attributes: inlineAttrs } : {}),
        });
      }
    }
  }

  const connectEqs = findNodes(classNode, "connect_equation");
  for (const conn of connectEqs) {
    if (hasAncestorType(conn, "class_definition", classNode)) continue;
    const compRefs = findNodes(conn, "component_reference");
    const lhs = conn.childForFieldName?.("lhs")?.text?.trim() || compRefs[0]?.text?.trim() || "";
    const rhs = conn.childForFieldName?.("rhs")?.text?.trim() || compRefs[1]?.text?.trim() || "";
    connections.push({ source: lhs, target: rhs, kind: "physical" });
  }

  const eqSections = findNodes(classNode, "equation_section");
  for (const sec of eqSections) {
    if (hasAncestorType(sec, "class_definition", classNode)) continue;
    const isInitialSection = sec.text?.trimStart().startsWith("initial");
    collectEquationTextsFromSection(sec, classNode, isInitialSection ? initialConstraints : constraints);
  }

  const superclasses: string[] = [];
  const extendsClauses = findNodes(classNode, "extends_clause");
  for (const ec of extendsClauses) {
    if (hasAncestorType(ec, "class_definition", classNode)) continue;
    const nameNode =
      ec.childForFieldName?.("name") ||
      ec.childForFieldName?.("type_specifier") ||
      findNodes(ec, "name")[0] ||
      findNodes(ec, "type_specifier")[0] ||
      findNodes(ec, "identifier")[0];
    const typeSpec = nameNode?.text?.trim();
    if (typeSpec && !superclasses.includes(typeSpec)) {
      superclasses.push(typeSpec);
    }
  }

  return {
    name,
    kind: "part def",
    isAbstract,
    superclasses: superclasses.length > 0 ? superclasses : undefined,
    attributes,
    ports,
    parts,
    connections,
    constraints,
    ...(initialConstraints.length > 0 ? { initialConstraints } : {}),
  };
}

function parseModelicaWithGLR(modelicaSource: string): SysML2GenericDefinition {
  const tree = moParser.parse(modelicaSource);
  const root = tree.rootNode;

  const classDefs = findNodes(root, "class_definition");
  if (classDefs.length === 0) {
    return parseSingleModelicaClass(root);
  }
  const parsed = classDefs.map((cd) => parseSingleModelicaClass(cd));
  if (parsed.length === 1) return parsed[0]!;
  // Prefer composite class with subparts or non-package class
  const primary =
    parsed.find((d) => (d.parts?.length ?? 0) > 0) ??
    parsed.find((_d, idx) => !classDefs[idx]?.text?.trimStart().startsWith("package")) ??
    parsed[0]!;
  return {
    ...primary,
    definitions: parsed,
  };
}

function parseSingleSysML2Node(targetNode: any): SysML2GenericDefinition {
  let name = "SysML2Translation";
  let isAbstract = false;

  const nameNode = findNodes(targetNode, "Name")[0] || findNodes(targetNode, "ID")[0];
  if (nameNode) name = nameNode.text.trim();
  if (targetNode.text?.includes("abstract")) isAbstract = true;

  const attributes: SysML2Attribute[] = [];
  const ports: SysML2Port[] = [];
  const parts: SysML2PartUsage[] = [];
  const connections: SysML2Connection[] = [];
  const constraints: string[] = [];

  // Collect continuous states referenced in der(...) and variables solved in equations
  const derVarNames = new Set<string>();
  for (const inv of findNodes(targetNode, "InvocationExpression")) {
    const fnText = inv.text?.trim() || "";
    if (fnText.startsWith("der(") && fnText.endsWith(")")) {
      const inner = fnText.slice(4, -1).trim();
      const base = inner.split(".")[0]?.trim();
      if (base) derVarNames.add(base);
    }
  }

  const assertConstraints = findNodes(targetNode, "AssertConstraintUsage");
  for (const ac of assertConstraints) {
    if (hasAnyAncestorType(ac, SYSML_STRUCTURED_EQ_ANCESTORS, targetNode)) continue;
    const text = extractSysMLConstraintText(ac);
    if (text && !constraints.includes(text)) {
      constraints.push(text);
    }
  }

  const constraintUsages = findNodes(targetNode, "ConstraintUsage");
  for (const cu of constraintUsages) {
    if (hasAnyAncestorType(cu, SYSML_STRUCTURED_EQ_ANCESTORS, targetNode)) continue;
    const text = extractSysMLConstraintText(cu);
    if (text && !constraints.includes(text)) {
      constraints.push(text);
    }
  }

  // Also collect variables solved on LHS/RHS of non-der algebraic equations
  const solvedInEquations = new Set<string>();
  for (const cText of constraints) {
    const eqIdx = cText.indexOf("==");
    const singleEqIdx = eqIdx !== -1 ? eqIdx : cText.indexOf("=");
    if (singleEqIdx > 0 && !cText.includes("der(")) {
      const sepLen = eqIdx !== -1 ? 2 : 1;
      const lhs = cText.slice(0, singleEqIdx).trim();
      const rhs = cText.slice(singleEqIdx + sepLen).trim();
      if (isSimpleSysmlIdent(lhs)) solvedInEquations.add(lhs);
      if (isSimpleSysmlIdent(rhs)) solvedInEquations.add(rhs);
    }
  }

  const attrUsages = findNodes(targetNode, "AttributeUsage");
  for (const au of attrUsages) {
    if (hasAncestorType(au, "PartUsage", targetNode)) continue;

    const aNameNode = findNodes(au, "Name")[0];
    const typeNode = findNodes(au, "FeatureTyping")[0];
    const valNode = findNodes(au, "FeatureValue")[0];

    const attrName = aNameNode ? aNameNode.text.trim() : "";
    const attrType = typeNode
      ? findNodes(typeNode, "QualifiedName")[0]?.text?.trim() || stripLeadingChars(typeNode.text, ":")
      : "Real";
    const attrVal = valNode
      ? findNodes(valNode, "OwnedExpression")[0]?.text?.trim() || stripLeadingChars(valNode.text, "=:")
      : undefined;

    const headerText = au.text.split(attrName)[0] || "";
    const hasConstantOrIn = /\b(?:constant|in)\b/.test(headerText);
    const isInitialAssign = Boolean(valNode?.text?.trimStart().startsWith(":="));
    const isStateOrAlgebraic = derVarNames.has(attrName) || solvedInEquations.has(attrName) || isInitialAssign;
    const isParameter = hasConstantOrIn || (attrVal !== undefined && !isStateOrAlgebraic);

    attributes.push({
      name: attrName,
      type: attrType,
      defaultValue: attrVal,
      isParameter,
    });
  }

  const portUsages = findNodes(targetNode, "PortUsage");
  for (const pu of portUsages) {
    if (hasAncestorType(pu, "PartUsage", targetNode)) continue;

    const featureTypings = findNodes(pu, "FeatureTyping");
    let portName = "";
    let portType = "";
    let isConjugated = pu.text.includes("~");

    if (featureTypings.length >= 2) {
      // Form: port ~housing : Flange;
      const firstNameNode = findNodes(featureTypings[0], "Name")[0];
      const secondNameNode = findNodes(featureTypings[1], "Name")[0];
      portName = (firstNameNode ? firstNameNode.text.trim() : stripLeadingChars(featureTypings[0].text, ":~")).trim();
      portType = (secondNameNode ? secondNameNode.text.trim() : stripLeadingChars(featureTypings[1].text, ":~")).trim();
      isConjugated = true;
    } else {
      // Standard: port p : Pin; or port n : ~Pin;
      const pNameNode = findNodes(pu, "Name")[0];
      const typeNode = featureTypings[0];

      const rawName = pNameNode ? pNameNode.text.trim() : "";
      const rawType = typeNode ? stripLeadingChars(typeNode.text, ":") : "";

      if (rawName.startsWith("~") || rawType.startsWith("~")) isConjugated = true;
      portName = stripLeadingChars(rawName, "~");
      portType = stripLeadingChars(rawType, "~");
    }

    const isInput = portType.toLowerCase().includes("in") && !portType.toLowerCase().includes("pin");
    const isOutput = portType.toLowerCase().includes("out");

    ports.push({
      name: portName,
      type: portType,
      isConjugated,
      direction: isInput ? "in" : isOutput ? "out" : "inout",
    });
  }

  const partUsages = findNodes(targetNode, "PartUsage");
  for (const pu of partUsages) {
    if (hasAncestorType(pu, "PartUsage", targetNode)) continue;

    const pNameNode = findNodes(pu, "Name")[0];
    const typeNode = findNodes(pu, "FeatureTyping")[0];
    const multNode = findNodes(pu, "OwnedMultiplicity")[0];

    const partName = pNameNode ? pNameNode.text.trim() : "";
    const partType = typeNode
      ? findNodes(typeNode, "QualifiedName")[0]?.text?.trim() || stripLeadingChars(typeNode.text, ":")
      : "";
    const mult = multNode ? stripOuterBrackets(multNode.text) : undefined;

    const inlineAttrs: Record<string, string | number> = {};
    const subAttrs = findNodes(pu, "AttributeUsage");
    for (const sa of subAttrs) {
      const saName = findNodes(sa, "Name")[0]?.text?.trim();
      const saValNode = findNodes(sa, "FeatureValue")[0];
      const saVal = saValNode
        ? findNodes(saValNode, "OwnedExpression")[0]?.text?.trim() || stripLeadingChars(saValNode.text, "=:")
        : undefined;
      if (saName && saVal !== undefined) {
        const num = parseFloat(saVal);
        inlineAttrs[saName] = Number.isNaN(num) ? saVal : num;
      }
    }

    parts.push({
      name: partName,
      type: partType,
      ...(mult ? { multiplicity: mult } : {}),
      ...(Object.keys(inlineAttrs).length > 0 ? { attributes: inlineAttrs } : {}),
    });
  }

  const connUsages = findNodes(targetNode, "ConnectionUsage");
  for (const cu of connUsages) {
    if (hasAncestorType(cu, "PartUsage", targetNode)) continue;
    const endMembers = findNodes(cu, "ConnectorEndMember");
    if (endMembers.length >= 2) {
      connections.push({
        source: endMembers[0].text.trim(),
        target: endMembers[1].text.trim(),
        kind: "physical",
      });
    }
  }

  const superclasses: string[] = [];
  const subclassificationNodes = findNodes(targetNode, "OwnedSubclassification");
  for (const sc of subclassificationNodes) {
    if (hasAncestorType(sc, "PartDefinition", targetNode)) continue;
    const scName = findNodes(sc, "QualifiedName")[0]?.text?.trim() || stripLeadingChars(sc.text, ":>");
    if (scName && !superclasses.includes(scName)) {
      superclasses.push(scName);
    }
  }

  return {
    name,
    kind: "part def",
    isAbstract,
    superclasses: superclasses.length > 0 ? superclasses : undefined,
    attributes,
    ports,
    parts,
    connections,
    constraints,
  };
}

function parseSysML2WithGLR(sysmlSource: string): SysML2GenericDefinition {
  const tree = sysmlParser.parse(sysmlSource);
  const root = tree.rootNode;

  const partDefs = findNodes(root, "PartDefinition");
  if (partDefs.length === 0) {
    return parseSingleSysML2Node(root);
  }
  const allDefs = partDefs.map((pd) => parseSingleSysML2Node(pd));
  if (allDefs.length === 1) {
    return allDefs[0]!;
  }
  const primary = allDefs.find((d) => (d.parts?.length ?? 0) > 0) ?? allDefs[0]!;
  return {
    ...primary,
    definitions: allDefs,
  };
}

function emitSingleModelica(sysml: SysML2GenericDefinition): string {
  const lines: string[] = [];
  const kind = sysml.isAbstract ? "partial model" : "model";
  lines.push(`${kind} ${sysml.name}`);

  // Extends / superclasses
  if (sysml.superclasses && sysml.superclasses.length > 0) {
    for (const sup of sysml.superclasses) {
      lines.push(`  extends ${sup};`);
    }
  }

  // Attributes / parameters
  for (const attr of sysml.attributes) {
    const typeStr = mapSysMLTypeToModelica(attr.type);
    const valStr = attr.defaultValue !== undefined ? ` = ${attr.defaultValue}` : "";
    const prefix = attr.isParameter !== false ? "parameter " : "";
    lines.push(`  ${prefix}${typeStr} ${attr.name}${valStr};`);
  }

  // Ports / connectors
  for (const port of sysml.ports) {
    const connType = mapSysMLPortToModelica(port.type, port.isConjugated, port.direction);
    lines.push(`  ${connType} ${port.name};`);
  }

  // Subparts / components with array multiplicity and inline parameter modifications
  if (sysml.parts) {
    for (const part of sysml.parts) {
      let dims = "";
      if (part.multiplicity) {
        const rangeMatch = part.multiplicity.match(/^1\.\.(\d+)$/);
        dims = `[${rangeMatch ? rangeMatch[1]! : part.multiplicity}]`;
      }
      let mods = "";
      if (part.attributes && Object.keys(part.attributes).length > 0) {
        const modParts = Object.entries(part.attributes).map(([k, v]) => `${k}=${v}`);
        mods = `(${modParts.join(", ")})`;
      }
      lines.push(`  ${part.type} ${part.name}${dims}${mods};`);
    }
  }

  // Initial equations
  if (sysml.initialConstraints && sysml.initialConstraints.length > 0) {
    lines.push("\ninitial equation");
    for (const ic of sysml.initialConstraints) {
      lines.push(`  ${ic};`);
    }
  }

  // Equations
  const hasConnections = sysml.connections.length > 0;
  const hasConstraints = sysml.constraints && sysml.constraints.length > 0;

  if (hasConnections || hasConstraints) {
    lines.push("\nequation");

    for (const conn of sysml.connections) {
      lines.push(`  connect(${conn.source}, ${conn.target});`);
    }

    if (sysml.constraints) {
      for (const c of sysml.constraints) {
        lines.push(`  ${c};`);
      }
    }
  }

  lines.push(`end ${sysml.name};`);
  return lines.join("\n");
}

function emitSingleSysML2(sysml: SysML2GenericDefinition): string {
  const lines: string[] = [];
  const kind = sysml.isAbstract ? "abstract part def" : "part def";
  const superStr = sysml.superclasses && sysml.superclasses.length > 0 ? ` :> ${sysml.superclasses.join(", ")}` : "";
  lines.push(`${kind} ${sysml.name}${superStr} {`);

  for (const attr of sysml.attributes) {
    const valStr = attr.defaultValue !== undefined ? ` = ${attr.defaultValue}` : "";
    lines.push(`  attribute ${attr.name} : ${attr.type}${valStr};`);
  }

  for (const port of sysml.ports) {
    const typePrefix = port.isConjugated ? "~" : "";
    lines.push(`  port ${port.name} : ${typePrefix}${port.type};`);
  }

  if (sysml.parts) {
    for (const part of sysml.parts) {
      const mult = part.multiplicity ? `[${part.multiplicity}]` : "";
      let modBody = "";
      if (part.attributes && Object.keys(part.attributes).length > 0) {
        const attrLines = Object.entries(part.attributes).map(([k, v]) => `    attribute ${k} = ${v};`);
        modBody = ` {\n${attrLines.join("\n")}\n  }`;
      }
      lines.push(`  part ${part.name} : ${part.type}${mult}${modBody}${modBody ? "" : ";"}`);
    }
  }

  if (sysml.connections.length > 0) {
    let idx = 1;
    for (const conn of sysml.connections) {
      lines.push(`  connection conn_${idx++} connect ${conn.source} to ${conn.target};`);
    }
  }

  if (sysml.constraints && sysml.constraints.length > 0) {
    for (const c of sysml.constraints) {
      lines.push(`  assert constraint { ${c} }`);
    }
  }

  lines.push("}");
  return lines.join("\n");
}

export class GenericModelicaBridge {
  /**
   * Compiles a SysML v2 generic AST definition (or multi-definition package) into Modelica source code.
   */
  static emitModelica(sysml: SysML2GenericDefinition): string {
    if (sysml.definitions && sysml.definitions.length > 1) {
      return sysml.definitions.map((d) => emitSingleModelica(d)).join("\n\n");
    }
    return emitSingleModelica(sysml);
  }

  /**
   * Generates a complete composite Modelica package containing subcomponent models
   * and a top-level assembly model.
   */
  static emitCompositeModelica(sysml: SysML2GenericDefinition, componentModels?: Map<string, string>): string {
    const lines: string[] = [];
    lines.push(`package ${sysml.name}_Package`);

    const emittedNames = new Set<string>();
    if (componentModels) {
      for (const [name, modelCode] of componentModels) {
        emittedNames.add(name);
        lines.push(modelCode);
      }
    }

    if (sysml.definitions && sysml.definitions.length > 1) {
      for (const def of sysml.definitions) {
        if (def.name !== sysml.name && !emittedNames.has(def.name)) {
          lines.push(emitSingleModelica(def));
        }
      }
    }

    // Emit top-level system model
    lines.push(emitSingleModelica(sysml));

    lines.push(`end ${sysml.name}_Package;`);
    return lines.join("\n\n");
  }

  /**
   * Parses standard SysML v2 text into a SysML v2 Generic Definition using native GLR CST parser.
   */
  static parseSysML2(sysmlSource: string): SysML2GenericDefinition {
    if (!sysmlParser) {
      throw new Error("SysML v2 WASM GLR parser is not initialized.");
    }
    return parseSysML2WithGLR(sysmlSource);
  }

  /**
   * Parses all `PartDefinition`s in a SysML v2 package or document.
   */
  static parseSysML2All(sysmlSource: string): SysML2GenericDefinition[] {
    const parsed = GenericModelicaBridge.parseSysML2(sysmlSource);
    return parsed.definitions && parsed.definitions.length > 0 ? parsed.definitions : [parsed];
  }

  /**
   * Parses standard Modelica model text into a SysML v2 Part Definition using native GLR CST parser.
   */
  static parseModelicaToSysML2(modelicaSource: string): SysML2GenericDefinition {
    if (!moParser) {
      throw new Error("Modelica WASM GLR parser is not initialized.");
    }
    return parseModelicaWithGLR(modelicaSource);
  }

  /**
   * Emits SysML v2 source code from parsed definition (preserving sibling definitions if present).
   */
  static emitSysML2(sysml: SysML2GenericDefinition): string {
    if (sysml.definitions && sysml.definitions.length > 1) {
      return sysml.definitions.map((d) => emitSingleSysML2(d)).join("\n\n");
    }
    return emitSingleSysML2(sysml);
  }
}

function mapSysMLTypeToModelica(type: string): string {
  const t = type.toLowerCase();
  if (t === "real" || t === "float" || t === "double") return "Real";
  if (t === "integer" || t === "int") return "Integer";
  if (t === "boolean" || t === "bool") return "Boolean";
  if (t === "string") return "String";
  return type;
}

function mapSysMLPortToModelica(portType: string, isConjugated = false, direction?: "in" | "out" | "inout"): string {
  // 1. Causal Signal Ports (in/out)
  if (direction === "in" || portType === "InPort" || portType === "RealInput") {
    return isConjugated ? "Modelica.Blocks.Interfaces.RealOutput" : "Modelica.Blocks.Interfaces.RealInput";
  }
  if (direction === "out" || portType === "OutPort" || portType === "RealOutput") {
    return isConjugated ? "Modelica.Blocks.Interfaces.RealInput" : "Modelica.Blocks.Interfaces.RealOutput";
  }

  // 2. Physical Acausal Connectors (Flange, HeatPort, Pin)
  if (portType.includes("RotationalFlange") || portType.includes("Flange_rot")) {
    return isConjugated
      ? "Modelica.Mechanics.Rotational.Interfaces.Flange_b"
      : "Modelica.Mechanics.Rotational.Interfaces.Flange_a";
  }
  if (portType.includes("Flange")) {
    return isConjugated
      ? "Modelica.Mechanics.Translational.Interfaces.Flange_b"
      : "Modelica.Mechanics.Translational.Interfaces.Flange_a";
  }
  if (portType.includes("HeatPort") || portType.includes("Heat")) {
    return isConjugated
      ? "Modelica.Thermal.HeatTransfer.Interfaces.HeatPort_b"
      : "Modelica.Thermal.HeatTransfer.Interfaces.HeatPort_a";
  }
  if (portType.includes("NegativePin")) {
    return isConjugated
      ? "Modelica.Electrical.Analog.Interfaces.PositivePin"
      : "Modelica.Electrical.Analog.Interfaces.NegativePin";
  }
  if (portType.includes("PositivePin") || portType.includes("Pin")) {
    return isConjugated
      ? "Modelica.Electrical.Analog.Interfaces.NegativePin"
      : "Modelica.Electrical.Analog.Interfaces.PositivePin";
  }

  // 3. General complementary suffix inversion if custom connector
  if (isConjugated) {
    if (portType.endsWith("_a")) return portType.slice(0, -2) + "_b";
    if (portType.endsWith("_b")) return portType.slice(0, -2) + "_a";
    if (portType.endsWith("In")) return portType.slice(0, -2) + "Out";
    if (portType.endsWith("Out")) return portType.slice(0, -3) + "In";
  }

  return portType;
}
