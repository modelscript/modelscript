// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  PanelButton,
  PanelDataGrid,
  PanelKpiStrip,
  PanelShell,
  PanelSvgStage,
  PanelTabBar,
  PanelToolbar,
  type LanguagePanelProps,
  type PanelDataGridColumn,
  type PanelKpiItem,
} from "@modelscript/design-tokens/panel";
import React, { useMemo, useState } from "react";
import { ENDF6_MT_DESCRIPTORS } from "../catalog/endf6-std-schemas.js";
import { renderEndf6CrossSectionSvg } from "../diagram/cross-section-svg.js";
import { lintEndf6Tape } from "../lints/index.js";
import { parseEndf6Tape } from "../parser/tape-parser.js";
import { DEFAULT_TWO_GROUP_BOUNDS, collapseMaterialMultigroup } from "../solver/multigroup.js";

type Endf6TabId = "plot" | "sections" | "multigroup" | "lints";

export const Endf6Panel: React.FC<LanguagePanelProps> = ({
  code,
  dialect,
  colorMode,
  mode,
  viewConfig,
  isFullScreen = false,
  host,
}) => {
  const [activeTab, setActiveTab] = useState<Endf6TabId>("plot");
  const [showResonances, setShowResonances] = useState<boolean>(true);

  const computed = useMemo(() => {
    if (!code.trim()) {
      return { tape: null, lints: [] as ReturnType<typeof lintEndf6Tape>, error: undefined as string | undefined };
    }
    try {
      const tape = parseEndf6Tape(code);
      const lints = lintEndf6Tape(tape);
      return { tape, lints, error: undefined };
    } catch (err) {
      return { tape: null, lints: [], error: err instanceof Error ? err.message : String(err) };
    }
  }, [code]);

  const firstMaterial = useMemo(() => {
    if (!computed.tape) return undefined;
    return computed.tape.materials.values().next().value;
  }, [computed.tape]);

  const title =
    (typeof viewConfig?.["title"] === "string" && viewConfig["title"]) ||
    (firstMaterial ? `${firstMaterial.name} (MAT=${firstMaterial.mat})` : undefined) ||
    computed.tape?.tpid ||
    "ENDF-6 Nuclear Data Viewer";

  const svg = useMemo(() => {
    if (!computed.tape) return "";
    try {
      return renderEndf6CrossSectionSvg(computed.tape, {
        colorMode: colorMode === "light" ? "light" : "dark",
        showResonances,
      });
    } catch {
      return "";
    }
  }, [computed.tape, colorMode, showResonances]);

  const multigroup = useMemo(() => {
    if (!firstMaterial) return null;
    return collapseMaterialMultigroup(firstMaterial, DEFAULT_TWO_GROUP_BOUNDS);
  }, [firstMaterial]);

  const totalMtCount = useMemo(() => {
    if (!computed.tape) return 0;
    let count = 0;
    for (const m of computed.tape.materials.values()) {
      count += m.crossSections.size;
    }
    return count;
  }, [computed.tape]);

  const sectionRows = useMemo(
    () =>
      [...(computed.tape?.materials.values() ?? [])].flatMap((mat) =>
        [...mat.crossSections.values()].map((xs) => {
          const desc = ENDF6_MT_DESCRIPTORS.get(xs.mt);
          return {
            mat: mat.mat,
            nuclide: mat.name,
            mf: 3,
            mt: xs.mt,
            reaction: desc?.name ?? `MT=${xs.mt}`,
            points: xs.tab1.np,
            line: xs.line,
          };
        }),
      ),
    [computed.tape],
  );
  type SectionRow = (typeof sectionRows)[number];

  const sectionColumns = useMemo<PanelDataGridColumn<SectionRow>[]>(
    () => [
      { key: "mat", label: "MAT", mono: true, sortValue: (r) => r.mat, render: (r) => r.mat },
      { key: "nuclide", label: "Nuclide", sortValue: (r) => r.nuclide, render: (r) => r.nuclide },
      { key: "mf", label: "MF", mono: true, align: "right", sortValue: (r) => r.mf, render: (r) => r.mf },
      { key: "mt", label: "MT", mono: true, align: "right", sortValue: (r) => r.mt, render: (r) => r.mt },
      { key: "reaction", label: "Reaction", sortValue: (r) => r.reaction, render: (r) => r.reaction },
      {
        key: "points",
        label: "Points",
        mono: true,
        align: "right",
        sortValue: (r) => r.points,
        render: (r) => r.points,
      },
    ],
    [],
  );

  const multigroupRows = multigroup?.groups ?? [];
  type MultigroupRow = (typeof multigroupRows)[number];

  const multigroupColumns = useMemo<PanelDataGridColumn<MultigroupRow>[]>(
    () => [
      {
        key: "group",
        label: "Group",
        mono: true,
        sortValue: (g) => g.group,
        render: (g) => `G${g.group}`,
      },
      {
        key: "energy",
        label: "Energy Range (eV)",
        mono: true,
        sortValue: (g) => g.eLow,
        render: (g) => `${g.eLow.toExponential(2)} – ${g.eHigh.toExponential(2)}`,
      },
      {
        key: "sigmaTotal",
        label: "σ_total (b)",
        mono: true,
        align: "right",
        sortValue: (g) => g.sigmaTotal,
        render: (g) => g.sigmaTotal.toFixed(4),
      },
      {
        key: "sigmaElastic",
        label: "σ_elastic (b)",
        mono: true,
        align: "right",
        sortValue: (g) => g.sigmaElastic,
        render: (g) => g.sigmaElastic.toFixed(4),
      },
      {
        key: "sigmaFission",
        label: "σ_fission (b)",
        mono: true,
        align: "right",
        sortValue: (g) => g.sigmaFission,
        render: (g) => g.sigmaFission.toFixed(4),
      },
      {
        key: "sigmaCapture",
        label: "σ_capture (b)",
        mono: true,
        align: "right",
        sortValue: (g) => g.sigmaCapture,
        render: (g) => g.sigmaCapture.toFixed(4),
      },
    ],
    [],
  );

  const kpis = useMemo<PanelKpiItem[]>(() => {
    const matCount = computed.tape?.materials.size ?? 0;
    const diagCount = computed.lints.length;
    return [
      { label: "Materials", value: matCount, tone: "info" },
      { label: "MF=3 Reactions", value: totalMtCount },
      { label: "Diagnostics", value: diagCount, tone: diagCount > 0 ? "warning" : "success" },
    ];
  }, [computed.tape, totalMtCount, computed.lints]);

  return (
    <PanelShell mode={mode} colorMode={colorMode} isFullScreen={isFullScreen}>
      <PanelToolbar
        title={title}
        subtitle="ENDF-6 Evaluated Nuclear Data"
        badge={computed.error ? { label: "Parse Error", tone: "danger" } : { label: "ENDF-6", tone: "info" }}
        actions={
          <>
            {activeTab === "plot" && (
              <PanelButton onClick={() => setShowResonances((v) => !v)}>
                {showResonances ? "Hide SLBW" : "Show SLBW"}
              </PanelButton>
            )}
            {activeTab === "plot" && host.exportFile && (
              <PanelButton
                onClick={() => host.exportFile?.("endf6-cross-sections.svg", svg, "image/svg+xml")}
                disabled={!svg}
              >
                Export SVG
              </PanelButton>
            )}
            {mode === "artifact" && host.openInModelScriptEditor && code && (
              <PanelButton
                variant="primary"
                onClick={() => host.openInModelScriptEditor?.(code, dialect || "endf6", title)}
              >
                Open in ModelScript Editor
              </PanelButton>
            )}
          </>
        }
      />

      <PanelKpiStrip items={kpis} />

      <PanelTabBar<Endf6TabId>
        activeTab={activeTab}
        onSelect={setActiveTab}
        tabs={[
          { id: "plot", label: "Cross-Sections σ(E)" },
          { id: "sections", label: "MF/MT Sections", count: totalMtCount },
          { id: "multigroup", label: "Multigroup Collapse", count: multigroup?.groups.length ?? 0 },
          { id: "lints", label: "Lints", count: computed.lints.length },
        ]}
      />

      {activeTab === "plot" && (
        <PanelSvgStage
          svg={svg}
          onRevealLine={host.onRevealLine}
          emptyMessage={
            computed.error ?? "Load an ENDF-6 (.endf / .endf6) tape to render the log-log cross-section plot."
          }
        />
      )}

      {activeTab === "sections" && (
        <PanelDataGrid
          rows={sectionRows}
          columns={sectionColumns}
          rowKey={(r) => `${r.mat}-${r.mt}`}
          onRowClick={host.onRevealLine ? (r) => r.line && host.onRevealLine?.(r.line) : undefined}
          searchPlaceholder="Filter MF/MT sections by MAT, nuclide, or reaction…"
          emptyMessage="No ENDF-6 MF=3 cross-section tables parsed."
        />
      )}

      {activeTab === "multigroup" && (
        <PanelDataGrid
          rows={multigroupRows}
          columns={multigroupColumns}
          rowKey={(g) => `G${g.group}`}
          searchPlaceholder="Filter multigroup bins…"
          emptyMessage="No multigroup collapse data available."
        />
      )}

      {activeTab === "lints" && (
        <div style={{ flex: 1, minHeight: 0, overflow: "auto", padding: "10px 12px" }}>
          {computed.lints.length === 0 ? (
            <div style={{ color: "var(--ms-text-2)", fontSize: "12px" }}>No ENDF-6 validation diagnostics.</div>
          ) : (
            <ul
              style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: "6px" }}
            >
              {computed.lints.map((d, idx) => {
                const clickable = Boolean(d.line && host.onRevealLine);
                return (
                  <li
                    key={`${d.id}-${d.line}-${idx}`}
                    role={clickable ? "button" : undefined}
                    tabIndex={clickable ? 0 : undefined}
                    onClick={clickable ? () => host.onRevealLine?.(d.line) : undefined}
                    onKeyDown={
                      clickable
                        ? (e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              host.onRevealLine?.(d.line);
                            }
                          }
                        : undefined
                    }
                    style={{
                      cursor: clickable ? "pointer" : "default",
                      padding: "6px 8px",
                      borderRadius: "4px",
                      border: "1px solid var(--ms-border)",
                      fontSize: "11px",
                    }}
                  >
                    <strong>[{d.id}]</strong> Line {d.line}: {d.message}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </PanelShell>
  );
};

export default Endf6Panel;
