// SPDX-License-Identifier: AGPL-3.0-or-later

import React from "react";
import type { RlvrThemeTokens, RlvrWorkspaceFileKey } from "./types";

export interface WorkspaceFileEntry {
  title: string;
  locked: boolean;
  dialect: string;
  content: string;
}

interface WorkspaceExplorerProps {
  selectedFile: RlvrWorkspaceFileKey;
  currentFileEntry: WorkspaceFileEntry;
  pythonSnippet: string;
  copyNotice: string | null;
  canLoadIntoEditor: boolean;
  theme: RlvrThemeTokens;
  onSelectFile: (key: RlvrWorkspaceFileKey) => void;
  onLoadCurrentIntoEditor: () => void;
  onCopySnippet: () => void;
}

const AGENT_FILES: readonly (readonly [RlvrWorkspaceFileKey, string, string | null])[] = [
  ["prompt.md", "prompt.md", null],
  ["Controller.mo", "Controller.mo", "EDIT"],
  ["PublicPlant.mo", "PublicPlant.mo", "RO"],
  ["modelscript.yaml:agent", "modelscript.yaml", "REDACTED"],
];

const LOCKED_FILES: readonly (readonly [RlvrWorkspaceFileKey, string, string])[] = [
  ["HiddenLoadStepHarness.mo", "HiddenLoadStepHarness.mo", "LOCK"],
  ["modelscript.yaml:locked", "modelscript.yaml", "FULL"],
  ["modelscript.lock", "modelscript.lock", "SHA256"],
];

export const WorkspaceExplorer: React.FC<WorkspaceExplorerProps> = ({
  selectedFile,
  currentFileEntry,
  pythonSnippet,
  copyNotice,
  canLoadIntoEditor,
  theme,
  onSelectFile,
  onLoadCurrentIntoEditor,
  onCopySnippet,
}) => {
  const { bg, bgSubtle, bgInset, border, fg, fgMuted, accent, green, amber, pillBtn } = theme;

  return (
    <div style={{ display: "grid", gridTemplateColumns: "240px minmax(0, 1fr)", gap: 12 }}>
      {/* Split Workspace File Tree */}
      <div
        style={{
          background: bgSubtle,
          border: `1px solid ${border}`,
          borderRadius: 8,
          padding: 10,
          display: "flex",
          flexDirection: "column",
          gap: 10,
        }}
      >
        <div>
          <div
            style={{
              fontSize: 10,
              fontWeight: 700,
              textTransform: "uppercase",
              color: green,
              marginBottom: 6,
              letterSpacing: "0.04em",
            }}
          >
            Agent View (Public)
          </div>
          {AGENT_FILES.map(([key, label, badge]) => (
            <button
              key={key}
              type="button"
              onClick={() => onSelectFile(key)}
              style={{
                width: "100%",
                textAlign: "left",
                padding: "5px 8px",
                marginBottom: 3,
                borderRadius: 5,
                border: `1px solid ${selectedFile === key ? accent : "transparent"}`,
                background: selectedFile === key ? bg : "transparent",
                color: fg,
                fontFamily: "monospace",
                fontSize: 11,
                cursor: "pointer",
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
              }}
            >
              <span>{label}</span>
              {badge && (
                <span
                  style={{
                    fontSize: 9,
                    padding: "1px 4px",
                    borderRadius: 4,
                    background: badge === "REDACTED" ? "rgba(210,153,34,0.18)" : bgInset,
                    color: badge === "REDACTED" ? amber : fgMuted,
                    fontWeight: 700,
                  }}
                >
                  {badge}
                </span>
              )}
            </button>
          ))}
        </div>

        <div style={{ borderTop: `1px solid ${border}`, paddingTop: 8 }}>
          <div
            style={{
              fontSize: 10,
              fontWeight: 700,
              textTransform: "uppercase",
              color: amber,
              marginBottom: 6,
              letterSpacing: "0.04em",
            }}
          >
            Hidden Verifier Harness (Locked)
          </div>
          {LOCKED_FILES.map(([key, label, badge]) => (
            <button
              key={key}
              type="button"
              onClick={() => onSelectFile(key)}
              style={{
                width: "100%",
                textAlign: "left",
                padding: "5px 8px",
                marginBottom: 3,
                borderRadius: 5,
                border: `1px solid ${selectedFile === key ? amber : "transparent"}`,
                background: selectedFile === key ? bg : "transparent",
                color: fg,
                fontFamily: "monospace",
                fontSize: 11,
                cursor: "pointer",
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
              }}
            >
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{label}</span>
              <span
                style={{
                  fontSize: 9,
                  padding: "1px 4px",
                  borderRadius: 4,
                  background: "rgba(210,153,34,0.16)",
                  color: amber,
                  fontWeight: 700,
                  flexShrink: 0,
                }}
              >
                {badge}
              </span>
            </button>
          ))}
        </div>
      </div>

      {/* Right: File Preview + Python SDK Snippet */}
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <div
          style={{
            background: bgSubtle,
            border: `1px solid ${border}`,
            borderRadius: 8,
            padding: 10,
            display: "flex",
            flexDirection: "column",
            gap: 6,
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <strong style={{ fontFamily: "monospace", fontSize: 11 }}>{currentFileEntry.title}</strong>
              {currentFileEntry.locked && (
                <span
                  style={{
                    fontSize: 9,
                    fontWeight: 700,
                    padding: "1px 5px",
                    borderRadius: 4,
                    background: "rgba(210,153,34,0.18)",
                    color: amber,
                  }}
                >
                  LOCKED HARNESS
                </span>
              )}
            </div>
            {canLoadIntoEditor && currentFileEntry.dialect === "modelica" && !currentFileEntry.locked && (
              <button type="button" onClick={onLoadCurrentIntoEditor} style={pillBtn(true, green)}>
                Open in Editor
              </button>
            )}
          </div>
          <pre
            style={{
              margin: 0,
              maxHeight: 190,
              overflow: "auto",
              background: bgInset,
              border: `1px solid ${border}`,
              borderRadius: 6,
              padding: 8,
              fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
              fontSize: 11,
              lineHeight: 1.45,
              color: fg,
            }}
          >
            {currentFileEntry.content}
          </pre>
        </div>

        {/* Copyable Python `modelscript-rlvr` SDK Snippet */}
        <div
          style={{
            background: bgSubtle,
            border: `1px solid ${border}`,
            borderRadius: 8,
            padding: 10,
            display: "flex",
            flexDirection: "column",
            gap: 6,
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
            <strong style={{ fontSize: 11 }}>Python `modelscript-rlvr` SDK Snippet</strong>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              {copyNotice && <span style={{ fontSize: 10, color: green, fontFamily: "monospace" }}>{copyNotice}</span>}
              <button type="button" onClick={onCopySnippet} style={pillBtn(false)}>
                Copy Python SDK
              </button>
            </div>
          </div>
          <pre
            style={{
              margin: 0,
              overflow: "auto",
              background: bgInset,
              border: `1px solid ${border}`,
              borderRadius: 6,
              padding: 8,
              fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
              fontSize: 11,
              lineHeight: 1.45,
              color: fg,
            }}
          >
            {pythonSnippet}
          </pre>
        </div>
      </div>
    </div>
  );
};
