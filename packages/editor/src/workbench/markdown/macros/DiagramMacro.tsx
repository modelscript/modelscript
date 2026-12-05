// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DiagramData } from "@modelscript/diagram/protocol";
import DOMPurify from "dompurify";
import Diagram from "../../Diagram.js";

interface DiagramMacroProps {
  model?: string | undefined;
  type?: string | undefined;
  svg?: string | undefined;
  diagramData?: DiagramData | null | undefined;
  colorMode?: "light" | "dark" | undefined;
}

export function DiagramMacro(props: DiagramMacroProps) {
  const theme = props.colorMode ?? "light";
  if (props.svg) {
    const purifier =
      typeof DOMPurify.sanitize === "function"
        ? DOMPurify
        : typeof DOMPurify === "function" && typeof window !== "undefined"
          ? (DOMPurify as unknown as (win: Window) => typeof DOMPurify)(window)
          : null;
    const sanitizedSvg = purifier
      ? purifier.sanitize(props.svg, { USE_PROFILES: { svg: true, svgFilters: true } })
      : "";
    return (
      <div
        className="diagram-macro"
        style={{
          margin: "12px 0",
          border: "1px solid var(--ms-border, rgba(148, 163, 184, 0.28))",
          borderRadius: "10px",
          overflow: "hidden",
          background: theme === "dark" ? "#0f172a" : "#ffffff",
        }}
      >
        {props.model ? (
          <div
            style={{
              padding: "6px 12px",
              fontSize: "11px",
              fontWeight: 600,
              fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
              borderBottom: "1px solid var(--ms-divider, rgba(148, 163, 184, 0.2))",
              color: theme === "dark" ? "#cbd5e1" : "#334155",
              background: theme === "dark" ? "rgba(30, 41, 59, 0.7)" : "rgba(241, 245, 249, 0.85)",
            }}
          >
            Diagram: {props.model}
          </div>
        ) : null}
        <div
          style={{ width: "100%", overflowX: "auto", padding: "8px" }}
          dangerouslySetInnerHTML={{ __html: sanitizedSvg }}
        />
      </div>
    );
  }

  return (
    <div className="diagram-macro my-4 border rounded shadow-sm overflow-hidden" style={{ minHeight: "300px" }}>
      <Diagram diagramData={props.diagramData ?? null} theme={theme === "dark" ? "vs-dark" : "light"} />
    </div>
  );
}
