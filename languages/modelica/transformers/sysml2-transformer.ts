// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Modelica to SysML v2 AST Transformation and Code Generation.
 * Translates Modelica model definitions into SysML v2 part definitions.
 */

export interface ModelicaComponent {
  name: string;
  typeSpecifier: string;
  variability?: string | undefined;
  causality?: string | undefined;
  defaultValue?: string | undefined;
  isInherited?: boolean | undefined;
}

export interface ModelicaConnection {
  source: string;
  target: string;
}

export interface ModelicaModel {
  name: string;
  kind?: "model" | "block" | "class" | undefined;
  isPartial?: boolean | undefined;
  extends?: string[] | undefined;
  components: ModelicaComponent[];
  connections: ModelicaConnection[];
}

export interface ReasonerFeatureProvider {
  getInferredFeatures?: ((className: string) => { name: string; type: string }[]) | undefined;
}

const PRIMITIVE_TYPES = new Set(["Real", "Integer", "Boolean", "String"]);

const CONNECTOR_TYPES = new Set([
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
  "BooleanInput",
  "BooleanOutput",
  "IntegerInput",
  "IntegerOutput",
]);

function isPrimitiveType(typeSpec: string): boolean {
  const leaf = typeSpec.split(".").pop()?.split("::").pop()?.trim() || typeSpec.trim();
  return PRIMITIVE_TYPES.has(leaf);
}

function isConnectorComponent(comp: ModelicaComponent, directPortEndpoints: Set<string>): boolean {
  const leaf = comp.typeSpecifier.split(".").pop()?.trim() || comp.typeSpecifier.trim();
  if (CONNECTOR_TYPES.has(leaf)) return true;
  if (comp.typeSpecifier.includes(".Interfaces.")) return true;
  if (directPortEndpoints.has(comp.name)) return true;
  return (
    leaf.endsWith("Pin") ||
    leaf.endsWith("Port") ||
    leaf.endsWith("Flange") ||
    leaf.endsWith("Connector") ||
    leaf.endsWith("Input") ||
    leaf.endsWith("Output")
  );
}

/**
 * Transforms a Modelica AST model into SysML v2 textual code.
 */
export function emitSysML2(modelica: ModelicaModel, provider?: ReasonerFeatureProvider): string {
  const lines: string[] = [];
  const prefix = modelica.isPartial ? "abstract " : "";
  const extendsStr = modelica.extends && modelica.extends.length > 0 ? ` :> ${modelica.extends.join(", ")}` : "";
  lines.push(`${prefix}part def ${modelica.name}${extendsStr} {`);

  const directPortEndpoints = new Set<string>();
  for (const conn of modelica.connections) {
    if (!conn.source.includes(".")) directPortEndpoints.add(conn.source);
    if (!conn.target.includes(".")) directPortEndpoints.add(conn.target);
  }

  // Components (attributes, ports, and subcomponent parts)
  for (const comp of modelica.components) {
    const valStr = comp.defaultValue ? ` = ${comp.defaultValue}` : "";
    if (isPrimitiveType(comp.typeSpecifier)) {
      lines.push(`  attribute ${comp.name} : ${comp.typeSpecifier}${valStr};`);
    } else if (isConnectorComponent(comp, directPortEndpoints)) {
      lines.push(`  port ${comp.name} : ${comp.typeSpecifier};`);
    } else {
      lines.push(`  part ${comp.name} : ${comp.typeSpecifier};`);
    }
  }

  // Reasoner-inferred features from base classes
  const inferred = provider?.getInferredFeatures ? provider.getInferredFeatures(modelica.name) : [];
  for (const feat of inferred) {
    if (!modelica.components.some((c) => c.name === feat.name)) {
      lines.push(`  attribute ${feat.name}: ${feat.type}; // inferred from base`);
    }
  }

  let connIdx = 1;
  for (const conn of modelica.connections) {
    lines.push(`  connection c${connIdx++} connect ${conn.source} to ${conn.target};`);
  }

  lines.push(`}`);
  return lines.join("\n");
}

/**
 * Convenience helper to convert a Modelica AST model to SysML v2 code.
 */
export function modelicaToSysML2(modelica: ModelicaModel, provider?: ReasonerFeatureProvider): string {
  return emitSysML2(modelica, provider);
}
