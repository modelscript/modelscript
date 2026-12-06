// SPDX-License-Identifier: AGPL-3.0-or-later

import React, { useState } from "react";

export interface OntologyTaxonomyViewNode {
  readonly iri: string;
  readonly superClasses: readonly string[];
  readonly subClasses: readonly string[];
}

export interface OntologyThreadViewLink {
  readonly threadId: number;
  readonly relation: string;
  readonly elements: readonly { langId: string; name: string; uri?: string; line?: number }[];
}

export interface OntologyConflictProofView {
  readonly code: "M4101" | "M4102" | "M4103";
  readonly explanation: string;
  readonly proofChain: readonly string[];
  readonly authoritativeLang?: string | undefined;
  readonly locations?: readonly { uri: string; line: number; label: string }[] | undefined;
  readonly repairs?: readonly { title: string; snippet: string }[] | undefined;
}

export interface EditorOntologyExplorerPanelProps {
  readonly taxonomyNodes: readonly OntologyTaxonomyViewNode[];
  readonly threadLinks: readonly OntologyThreadViewLink[];
  readonly conflicts: readonly OntologyConflictProofView[];
  readonly authorityOrder: readonly string[];
  readonly colorMode?: "dark" | "light";
  readonly onNavigate?: ((uri: string, line: number) => void) | undefined;
  readonly onReorderAuthority?: ((newOrder: string[]) => void) | undefined;
  readonly onApplyRepair?: ((conflictIndex: number, repairTitle: string) => void) | undefined;
}

type ExplorerTab = "conflicts" | "taxonomy" | "threads" | "authority";

/**
 * Visual Proof-Chain, BFO/IOF Taxonomy, and Digital Thread Ontology Explorer panel.
 */
export const EditorOntologyExplorerPanel: React.FC<EditorOntologyExplorerPanelProps> = ({
  taxonomyNodes,
  threadLinks,
  conflicts,
  authorityOrder,
  colorMode = "dark",
  onNavigate,
  onReorderAuthority,
  onApplyRepair,
}) => {
  const [activeTab, setActiveTab] = useState<ExplorerTab>("conflicts");
  const isDark = colorMode === "dark";
  const border = isDark ? "#30363d" : "#d0d7de";
  const bg = isDark ? "#0d1117" : "#ffffff";
  const surface = isDark ? "#161b22" : "#f6f8fa";
  const fg = isDark ? "#e6edf3" : "#1f2328";
  const muted = isDark ? "#8b949e" : "#656d76";

  const moveAuthority = (index: number, delta: -1 | 1) => {
    const nextIdx = index + delta;
    if (nextIdx < 0 || nextIdx >= authorityOrder.length || !onReorderAuthority) return;
    const copy = [...authorityOrder];
    const current = copy[index];
    const target = copy[nextIdx];
    if (!current || !target) return;
    copy[index] = target;
    copy[nextIdx] = current;
    onReorderAuthority(copy);
  };

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        backgroundColor: bg,
        color: fg,
        fontSize: "12px",
        borderTop: `1px solid ${border}`,
      }}
    >
      <div
        style={{
          display: "flex",
          gap: "8px",
          padding: "6px 10px",
          backgroundColor: surface,
          borderBottom: `1px solid ${border}`,
          alignItems: "center",
        }}
      >
        <strong style={{ marginRight: "8px" }}>BFO / IOF Ontology Explorer</strong>
        {(
          [
            ["conflicts", `Proofs (${conflicts.length})`],
            ["taxonomy", `Taxonomy (${taxonomyNodes.length})`],
            ["threads", `@twin Links (${threadLinks.length})`],
            ["authority", "Authority Order"],
          ] as const
        ).map(([tab, label]) => (
          <button
            key={tab}
            type="button"
            onClick={() => setActiveTab(tab)}
            style={{
              padding: "3px 8px",
              borderRadius: "4px",
              border: `1px solid ${activeTab === tab ? "#388bfd" : border}`,
              backgroundColor: activeTab === tab ? (isDark ? "#1f6feb33" : "#ddf4ff") : "transparent",
              color: fg,
              cursor: "pointer",
              fontSize: "11px",
            }}
          >
            {label}
          </button>
        ))}
      </div>

      <div style={{ flex: 1, overflowY: "auto", padding: "10px" }}>
        {activeTab === "conflicts" && (
          <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
            {conflicts.length === 0 ? (
              <div style={{ color: muted }}>No ontological contradictions or SHACL completeness findings.</div>
            ) : (
              conflicts.map((c, idx) => (
                <div
                  key={`${c.code}-${idx}`}
                  style={{
                    border: `1px solid ${border}`,
                    borderRadius: "6px",
                    padding: "8px 10px",
                    backgroundColor: surface,
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", marginBottom: "6px" }}>
                    <span style={{ fontWeight: 600 }}>
                      [{c.code}] {c.explanation}
                    </span>
                    {c.authoritativeLang && (
                      <span style={{ color: muted }}>Authoritative: {c.authoritativeLang.toUpperCase()}</span>
                    )}
                  </div>
                  {c.proofChain.length > 0 && (
                    <ol style={{ margin: "4px 0 8px 18px", padding: 0, color: muted }}>
                      {c.proofChain.map((step, sIdx) => (
                        <li key={sIdx}>
                          <code>{step}</code>
                        </li>
                      ))}
                    </ol>
                  )}
                  <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                    {c.locations?.map((loc, lIdx) => (
                      <button
                        key={lIdx}
                        type="button"
                        onClick={() => onNavigate?.(loc.uri, loc.line)}
                        style={{
                          padding: "2px 6px",
                          fontSize: "11px",
                          borderRadius: "4px",
                          border: `1px solid ${border}`,
                          backgroundColor: bg,
                          color: "#58a6ff",
                          cursor: "pointer",
                        }}
                      >
                        {loc.label}:{loc.line}
                      </button>
                    ))}
                    {c.repairs?.map((rep, rIdx) => (
                      <button
                        key={rIdx}
                        type="button"
                        onClick={() => onApplyRepair?.(idx, rep.title)}
                        style={{
                          padding: "2px 8px",
                          fontSize: "11px",
                          borderRadius: "4px",
                          border: "1px solid #238636",
                          backgroundColor: "#23863622",
                          color: fg,
                          cursor: "pointer",
                        }}
                      >
                        Apply: {rep.title}
                      </button>
                    ))}
                  </div>
                </div>
              ))
            )}
          </div>
        )}

        {activeTab === "taxonomy" && (
          <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
            {taxonomyNodes.map((n) => (
              <div
                key={n.iri}
                style={{
                  padding: "6px 8px",
                  border: `1px solid ${border}`,
                  borderRadius: "4px",
                  backgroundColor: surface,
                }}
              >
                <code>{n.iri}</code>
                {n.superClasses.length > 0 && <span style={{ color: muted }}> ⊑ {n.superClasses.join(", ")}</span>}
              </div>
            ))}
          </div>
        )}

        {activeTab === "threads" && (
          <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
            {threadLinks.map((t) => (
              <div
                key={t.threadId}
                style={{
                  padding: "6px 8px",
                  border: `1px solid ${border}`,
                  borderRadius: "4px",
                  backgroundColor: surface,
                }}
              >
                <strong>
                  #{t.threadId} ({t.relation}):
                </strong>{" "}
                {t.elements.map((el, eIdx) => (
                  <button
                    key={eIdx}
                    type="button"
                    onClick={() => el.uri && onNavigate?.(el.uri, el.line ?? 1)}
                    style={{
                      marginRight: "6px",
                      padding: "1px 5px",
                      borderRadius: "3px",
                      border: `1px solid ${border}`,
                      backgroundColor: bg,
                      color: fg,
                      cursor: el.uri ? "pointer" : "default",
                      fontSize: "11px",
                    }}
                  >
                    {el.langId}:{el.name}
                  </button>
                ))}
              </div>
            ))}
          </div>
        )}

        {activeTab === "authority" && (
          <div style={{ display: "flex", flexDirection: "column", gap: "4px", maxWidth: "320px" }}>
            <div style={{ color: muted, marginBottom: "4px" }}>
              Higher entries take precedence in cross-language quick-fix suggestions:
            </div>
            {authorityOrder.map((lang, idx) => (
              <div
                key={lang}
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  padding: "4px 8px",
                  border: `1px solid ${border}`,
                  borderRadius: "4px",
                  backgroundColor: surface,
                }}
              >
                <span>
                  {idx + 1}. <code>{lang}</code>
                </span>
                <span style={{ display: "flex", gap: "4px" }}>
                  <button type="button" disabled={idx === 0} onClick={() => moveAuthority(idx, -1)}>
                    ↑
                  </button>
                  <button
                    type="button"
                    disabled={idx === authorityOrder.length - 1}
                    onClick={() => moveAuthority(idx, 1)}
                  >
                    ↓
                  </button>
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
