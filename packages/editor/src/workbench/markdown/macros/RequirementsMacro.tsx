// SPDX-License-Identifier: AGPL-3.0-or-later

import React from "react";

export interface MarkdownRequirementItem {
  id?: string | undefined;
  reqId?: string | undefined;
  name?: string | undefined;
  text?: string | undefined;
  status?: string | undefined;
}

interface RequirementsMacroProps {
  target?: string | undefined;
  requirements?: MarkdownRequirementItem[] | undefined;
}

const thStyle: React.CSSProperties = {
  padding: "6px 10px",
  borderBottom: "1px solid var(--ms-divider, rgba(148, 163, 184, 0.25))",
  fontWeight: 600,
  fontSize: "12px",
  textTransform: "uppercase",
  letterSpacing: "0.03em",
  color: "var(--ms-text-2, #94a3b8)",
};

const tdStyle: React.CSSProperties = {
  padding: "7px 10px",
  borderBottom: "1px solid var(--ms-divider, rgba(148, 163, 184, 0.16))",
  verticalAlign: "top",
};

function statusBadgeStyle(status?: string): React.CSSProperties {
  const s = String(status ?? "").toLowerCase();
  if (s === "satisfied" || s === "pass" || s === "passed" || s === "verified") {
    return {
      background: "rgba(34, 197, 94, 0.16)",
      color: "#22c55e",
      border: "1px solid rgba(34, 197, 94, 0.35)",
    };
  }
  if (s === "violated" || s === "fail" || s === "failed" || s === "error") {
    return {
      background: "rgba(239, 68, 68, 0.16)",
      color: "#ef4444",
      border: "1px solid rgba(239, 68, 68, 0.35)",
    };
  }
  return {
    background: "rgba(245, 158, 11, 0.14)",
    color: "#f59e0b",
    border: "1px solid rgba(245, 158, 11, 0.32)",
  };
}

export function RequirementsMacro(props: RequirementsMacroProps) {
  const allReqs = Array.isArray(props.requirements) ? props.requirements : [];
  const target = (props.target ?? "").trim();
  const filtered =
    target && target.toLowerCase() !== "all"
      ? allReqs.filter((r) => {
          const t = target.toLowerCase();
          return (
            String(r.reqId ?? "")
              .toLowerCase()
              .includes(t) ||
            String(r.id ?? "")
              .toLowerCase()
              .includes(t) ||
            String(r.name ?? "")
              .toLowerCase()
              .includes(t)
          );
        })
      : allReqs;
  const rows = filtered.length > 0 ? filtered : allReqs;

  return (
    <div
      className="requirements-macro"
      style={{
        margin: "12px 0",
        padding: "14px 16px",
        border: "1px solid var(--ms-border, rgba(148, 163, 184, 0.28))",
        borderRadius: "10px",
        background: "var(--ms-bg-alt, rgba(15, 23, 42, 0.35))",
        fontSize: "13px",
      }}
    >
      <h4 style={{ margin: "0 0 10px", fontWeight: 600, fontSize: "14px" }}>
        Requirements{target ? `: ${target}` : ": All"}
      </h4>
      <table style={{ width: "100%", textAlign: "left", borderCollapse: "collapse" }}>
        <thead>
          <tr>
            <th style={thStyle}>ID</th>
            <th style={thStyle}>Specification</th>
            <th style={thStyle}>Status</th>
          </tr>
        </thead>
        <tbody>
          {rows.length > 0 ? (
            rows.map((req, idx) => {
              const displayId = req.reqId || req.id || req.name || `REQ-${idx + 1}`;
              const displayText = req.text || req.name || "—";
              const displayStatus = req.status || "Declared";
              return (
                <tr key={`${displayId}-${idx}`}>
                  <td
                    style={{
                      ...tdStyle,
                      fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                      fontWeight: 600,
                    }}
                  >
                    {displayId}
                  </td>
                  <td style={tdStyle}>{displayText}</td>
                  <td style={tdStyle}>
                    <span
                      style={{
                        display: "inline-block",
                        padding: "2px 8px",
                        borderRadius: "999px",
                        fontSize: "11px",
                        fontWeight: 600,
                        whiteSpace: "nowrap",
                        ...statusBadgeStyle(displayStatus),
                      }}
                    >
                      {displayStatus}
                    </span>
                  </td>
                </tr>
              );
            })
          ) : (
            <tr>
              <td
                colSpan={3}
                style={{
                  padding: "8px 10px",
                  color: "var(--ms-text-2, #94a3b8)",
                  fontStyle: "italic",
                }}
              >
                Verification data will be populated by the backend...
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
