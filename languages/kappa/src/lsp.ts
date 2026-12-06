// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kappa — Language Server Protocol (LSP) Services.
 */

import { lowerKappaToDae } from "./dae/kappa-to-dae.js";
import { lintKappa } from "./lints/index.js";
import { parseKappa } from "./parser/kappa-parser.js";

export interface LspPosition {
  line: number;
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export enum LspSymbolKind {
  File = 1,
  Module = 2,
  Namespace = 3,
  Package = 4,
  Class = 5,
  Method = 6,
  Property = 7,
  Field = 8,
  Constructor = 9,
  Enum = 10,
  Interface = 11,
  Function = 12,
  Variable = 13,
  Constant = 14,
  String = 15,
  Number = 16,
  Boolean = 17,
  Array = 18,
  Object = 19,
  Key = 20,
  Null = 21,
  EnumMember = 22,
  Struct = 23,
  Event = 24,
  Operator = 25,
  TypeParameter = 26,
}

export interface LspDocumentSymbol {
  name: string;
  detail?: string | undefined;
  kind: LspSymbolKind;
  range: LspRange;
  selectionRange: LspRange;
  children?: LspDocumentSymbol[] | undefined;
}

export interface LspDiagnostic {
  range: LspRange;
  severity: 1 | 2 | 3 | 4;
  code: number | string;
  rule?: string | undefined;
  source: string;
  message: string;
}

export interface LspHover {
  contents: {
    kind: "markdown";
    value: string;
  };
}

function kappaSpanToLspRange(
  range: { startLine: number; startColumn: number; endLine: number; endColumn: number } | undefined,
  lines: string[],
): LspRange {
  if (!range) {
    return {
      start: { line: 0, character: 0 },
      end: { line: 0, character: Math.max(1, (lines[0] ?? "").trimEnd().length) },
    };
  }
  const startLine = Math.max(0, range.startLine - 1);
  const startCol = Math.max(0, range.startColumn - 1);
  const endLine = Math.max(startLine, range.endLine - 1);
  const endCol = Math.max(startCol + 1, range.endColumn - 1);
  return {
    start: { line: startLine, character: startCol },
    end: { line: endLine, character: endCol },
  };
}

export function validateKappa(text: string): LspDiagnostic[] {
  const lines = text.split(/\r?\n/);
  const doc = parseKappa(text);
  const diags = lintKappa(doc);

  return diags.map((d) => {
    let sev: 1 | 2 | 3 = 1;
    if (d.severity === "warning") sev = 2;
    if (d.severity === "info") sev = 3;

    return {
      range: kappaSpanToLspRange(d.range, lines),
      severity: sev,
      code: `M${d.code}`,
      rule: d.rule,
      source: "kappa-linter",
      message: d.message,
    };
  });
}

export function getKappaDocumentSymbols(text: string): LspDocumentSymbol[] {
  const doc = parseKappa(text);
  const lines = text.split(/\r?\n/);
  const lastLineIdx = Math.max(0, lines.length - 1);
  const lastLineLen = lines[lastLineIdx]?.trimEnd().length ?? 0;

  const rootRange: LspRange = {
    start: { line: 0, character: 0 },
    end: { line: lastLineIdx, character: Math.max(1, lastLineLen) },
  };

  const children: LspDocumentSymbol[] = [];

  for (const agent of doc.agents.values()) {
    const r = kappaSpanToLspRange(agent.range, lines);
    children.push({
      name: `%agent: ${agent.name}`,
      detail: `(${agent.sites.map((s) => s.name).join(", ")})`,
      kind: LspSymbolKind.Class,
      range: r,
      selectionRange: r,
    });
  }

  for (const v of doc.vars.values()) {
    const r = kappaSpanToLspRange(v.range, lines);
    children.push({
      name: v.name,
      detail: v.numericValue !== undefined ? `= ${v.numericValue}` : v.expr,
      kind: LspSymbolKind.Variable,
      range: r,
      selectionRange: r,
    });
  }

  for (const init of doc.inits) {
    const r = kappaSpanToLspRange(init.range, lines);
    children.push({
      name: `%init: ${init.countExpr}`,
      detail: init.mixture.raw,
      kind: LspSymbolKind.Constant,
      range: r,
      selectionRange: r,
    });
  }

  for (const obs of doc.observables) {
    const r = kappaSpanToLspRange(obs.range, lines);
    children.push({
      name: obs.name,
      detail: obs.expr,
      kind: LspSymbolKind.Property,
      range: r,
      selectionRange: r,
    });
  }

  for (let i = 0; i < doc.rules.length; i++) {
    const rule = doc.rules[i]!;
    const r = kappaSpanToLspRange(rule.range, lines);
    children.push({
      name: rule.name ?? `rule_${i + 1}`,
      detail: `${rule.lhs.raw} ${rule.reversible ? "<->" : "->"} ${rule.rhs.raw} @ ${rule.forwardRateExpr}`,
      kind: LspSymbolKind.Function,
      range: r,
      selectionRange: r,
    });
  }

  return [
    {
      name: doc.sourceFile || "KappaModel",
      detail: `Kappa (${doc.agents.size} agents, ${doc.rules.length} rules, ${doc.observables.length} observables)`,
      kind: LspSymbolKind.Package,
      range: rootRange,
      selectionRange: rootRange,
      children,
    },
  ];
}

export function getKappaHover(text: string, position: LspPosition): LspHover | null {
  const doc = parseKappa(text);
  const targetLine = position.line + 1;

  for (const agent of doc.agents.values()) {
    if (agent.range && targetLine >= agent.range.startLine && targetLine <= agent.range.endLine) {
      const siteDesc = agent.sites
        .map((s) => (s.states.length > 0 ? `${s.name}{${s.states.join(" ")}}` : s.name))
        .join(", ");
      return {
        contents: {
          kind: "markdown",
          value: `### Kappa Agent: **${agent.name}**\n- **Sites:** \`${siteDesc || "none"}\``,
        },
      };
    }
  }

  for (const v of doc.vars.values()) {
    if (v.range && targetLine >= v.range.startLine && targetLine <= v.range.endLine) {
      return {
        contents: {
          kind: "markdown",
          value: [
            `### Kappa Variable: **${v.name}**`,
            `- **Expression:** \`${v.expr}\``,
            v.numericValue !== undefined ? `- **Value:** \`${v.numericValue}\`` : undefined,
          ]
            .filter(Boolean)
            .join("\n"),
        },
      };
    }
  }

  for (const obs of doc.observables) {
    if (obs.range && targetLine >= obs.range.startLine && targetLine <= obs.range.endLine) {
      return {
        contents: {
          kind: "markdown",
          value: `### Kappa Observable: **${obs.name}**\n- **Pattern:** \`${obs.expr}\``,
        },
      };
    }
  }

  for (let i = 0; i < doc.rules.length; i++) {
    const rule = doc.rules[i]!;
    if (rule.range && targetLine >= rule.range.startLine && targetLine <= rule.range.endLine) {
      return {
        contents: {
          kind: "markdown",
          value: [
            `### Kappa Rule: **${rule.name ?? `rule_${i + 1}`}**`,
            `- **LHS:** \`${rule.lhs.raw}\``,
            `- **RHS:** \`${rule.rhs.raw}\``,
            `- **Rate:** \`${rule.forwardRateExpr}\`${rule.reverseRateExpr ? `, \`${rule.reverseRateExpr}\`` : ""}`,
          ].join("\n"),
        },
      };
    }
  }

  return null;
}

export async function executeKappaAction(
  action: string,
  text: string,
): Promise<ReturnType<typeof lintKappa> | { modelName: string; variableCount: number; equationCount: number }> {
  const doc = parseKappa(text);
  switch (action) {
    case "lint_kappa":
      return lintKappa(doc);
    case "kappa_to_dae": {
      const dae = lowerKappaToDae(doc);
      return {
        modelName: doc.sourceFile || "KappaSiteGraphModel",
        variableCount: dae.variables().length,
        equationCount: dae.equations().length,
      };
    }
    default:
      throw new Error(`Unknown Kappa action: ${action}`);
  }
}
