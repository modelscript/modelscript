// SPDX-License-Identifier: AGPL-3.0-or-later

import type { LanguagePanelProps } from "@modelscript/design-tokens/panel";
import { PanelKpiStrip, PanelShell, PanelTabBar, PanelToolbar } from "@modelscript/design-tokens/panel";
import React, { useMemo, useState } from "react";
import { scanScadDeclarations } from "../lsp-providers.js";

interface ScadSymbol {
  kind: "module" | "function" | "param";
  name: string;
  detail: string;
}

const SCAD_PRIMITIVE_NAMES = new Set([
  "cube",
  "sphere",
  "cylinder",
  "polyhedron",
  "circle",
  "square",
  "polygon",
  "text",
  "torus",
  "linear_extrude",
  "rotate_extrude",
  "projection",
  "offset",
]);

function countScadPrimitives(source: string): string[] {
  const primitives: string[] = [];
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i]!;
    if (ch === "/" && source[i + 1] === "/") {
      while (i < len && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const close = source.indexOf("*/", i + 2);
      i = close !== -1 ? close + 2 : len;
      continue;
    }
    if (ch === '"') {
      i++;
      while (i < len && source[i] !== '"') {
        if (source[i] === "\\" && i + 1 < len) i += 2;
        else i++;
      }
      i++;
      continue;
    }
    const c = source.charCodeAt(i);
    if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95) {
      const start = i;
      i++;
      while (i < len) {
        const cc = source.charCodeAt(i);
        if ((cc >= 65 && cc <= 90) || (cc >= 97 && cc <= 122) || (cc >= 48 && cc <= 57) || cc === 95) i++;
        else break;
      }
      const word = source.slice(start, i);
      if (SCAD_PRIMITIVE_NAMES.has(word)) {
        let j = i;
        while (j < len && (source[j] === " " || source[j] === "\t" || source[j] === "\r" || source[j] === "\n")) j++;
        if (source[j] === "(") primitives.push(word);
      }
      continue;
    }
    i++;
  }
  return primitives;
}

function inspectScadSource(source: string): { symbols: ScadSymbol[]; primitives: string[] } {
  const declarations = scanScadDeclarations(source);
  const symbols: ScadSymbol[] = declarations.map((decl) => ({
    kind: decl.kind === "variable" ? "param" : decl.kind,
    name: decl.name,
    detail: decl.detail,
  }));
  const primitives = countScadPrimitives(source);
  return { symbols, primitives };
}

type ScadTab = "params" | "modules";

export const ScadPanel: React.FC<LanguagePanelProps> = ({ code, colorMode, mode, isFullScreen }) => {
  const [tab, setTab] = useState<ScadTab>("params");
  const { symbols, primitives } = useMemo(() => inspectScadSource(code || ""), [code]);
  const params = useMemo(() => symbols.filter((s) => s.kind === "param"), [symbols]);
  const modules = useMemo(() => symbols.filter((s) => s.kind !== "param"), [symbols]);

  return (
    <PanelShell mode={mode} colorMode={colorMode} isFullScreen={isFullScreen}>
      <PanelToolbar
        title="OpenSCAD Parametric CSG Inspector"
        subtitle={`${modules.length} modules/functions · ${params.length} parameters · ${primitives.length} CSG primitives`}
      />
      <PanelKpiStrip
        items={[
          { label: "Parameters", value: params.length },
          { label: "Modules / Fns", value: modules.length },
          { label: "CSG Primitives", value: primitives.length },
        ]}
      />
      <PanelTabBar
        activeTab={tab}
        onSelect={(id) => setTab(id as ScadTab)}
        tabs={[
          { id: "params", label: `Parameters (${params.length})` },
          { id: "modules", label: `Modules & Functions (${modules.length})` },
        ]}
      />
      <div style={{ overflow: "auto", flex: 1, fontSize: 12 }}>
        <table style={{ width: "100%", borderCollapse: "collapse" }}>
          <thead>
            <tr style={{ textAlign: "left", borderBottom: "1px solid var(--ms-border-default, #30363d)" }}>
              <th style={{ padding: "6px 8px" }}>Name</th>
              <th style={{ padding: "6px 8px" }}>{tab === "params" ? "Value" : "Signature"}</th>
            </tr>
          </thead>
          <tbody>
            {(tab === "params" ? params : modules).map((s, idx) => (
              <tr
                key={`${s.name}-${idx}`}
                style={{ borderBottom: "1px solid var(--ms-border-subtle, rgba(128,128,128,0.15))" }}
              >
                <td style={{ padding: "5px 8px", fontFamily: "monospace" }}>{s.name}</td>
                <td style={{ padding: "5px 8px", fontFamily: "monospace", opacity: 0.85 }}>{s.detail}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </PanelShell>
  );
};

export default ScadPanel;
