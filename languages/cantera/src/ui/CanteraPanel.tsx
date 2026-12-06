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
} from "@modelscript/design-tokens/panel";
import React, { useMemo, useState } from "react";
import { parseCantera } from "../parser/cantera-parser.js";
import type { CanteraMechanism, CanteraPhase, CanteraReaction, CanteraSpecies } from "../types.js";

type CanteraTab = "diagram" | "species" | "reactions" | "phases";

interface IndexedCanteraReaction {
  index: number;
  reaction: CanteraReaction;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function formatComp(comp: Record<string, number>): string {
  return Object.entries(comp)
    .map(([el, n]) => (n === 1 ? el : `${el}${n}`))
    .join(" ");
}

function renderCanteraNetworkSvg(mech: CanteraMechanism, theme: "dark" | "light"): string {
  const allSpecies = Array.from(mech.species.values());
  const allReactions = mech.reactions ?? [];
  if (allSpecies.length === 0 && allReactions.length === 0) return "";

  const isDark = theme === "dark";
  const bg = isDark ? "#0b0f19" : "#f8fafc";
  const cardBg = isDark ? "#111827" : "#ffffff";
  const rxnBg = isDark ? "#1e1b4b" : "#eef2ff";
  const textPrimary = isDark ? "#f8fafc" : "#0f172a";
  const textMuted = isDark ? "#94a3b8" : "#64748b";
  const speciesStroke = isDark ? "#38bdf8" : "#0284c7";
  const inertStroke = isDark ? "#475569" : "#94a3b8";
  const rxnStroke = isDark ? "#a78bfa" : "#6d28d9";
  const reactantColor = isDark ? "#38bdf8" : "#0284c7";
  const productColor = isDark ? "#34d399" : "#059669";

  const maxRxns = 36;
  const visibleReactions = allReactions.slice(0, maxRxns);
  const participatingNames = new Set<string>();
  for (const r of visibleReactions) {
    for (const s of r.reactants) participatingNames.add(s.species);
    for (const s of r.products) participatingNames.add(s.species);
  }

  const speciesMap = new Map<string, CanteraSpecies>();
  for (const sp of allSpecies) speciesMap.set(sp.name, sp);

  const visibleSpecies: CanteraSpecies[] = [];
  for (const sp of allSpecies) {
    if (allReactions.length <= maxRxns || participatingNames.has(sp.name)) {
      visibleSpecies.push(sp);
    }
  }
  for (const name of participatingNames) {
    if (!speciesMap.has(name)) {
      visibleSpecies.push({ name, composition: {} });
    }
  }
  const cappedSpecies = visibleSpecies.slice(0, 42);
  const visibleSpeciesSet = new Set(cappedSpecies.map((s) => s.name));

  const spW = 164;
  const spH = 34;
  const rxnW = 264;
  const rxnH = 38;
  const gapY = 14;
  const padTop = 66;
  const padBottom = 56;
  const leftX = 36;
  const rightX = 480;
  const svgW = rightX + rxnW + 36;

  const spBlockH = cappedSpecies.length * spH + Math.max(0, cappedSpecies.length - 1) * gapY;
  const rxnBlockH = visibleReactions.length * rxnH + Math.max(0, visibleReactions.length - 1) * gapY;
  const contentH = Math.max(220, spBlockH, rxnBlockH);
  const svgH = padTop + contentH + padBottom;

  const spStartY = padTop + (contentH - spBlockH) / 2;
  const rxnStartY = padTop + (contentH - rxnBlockH) / 2;

  const spPos = new Map<string, { x: number; y: number; cy: number }>();
  cappedSpecies.forEach((sp, i) => {
    const y = spStartY + i * (spH + gapY);
    spPos.set(sp.name, { x: leftX, y, cy: y + spH / 2 });
  });

  const rxnPos = visibleReactions.map((_, i) => {
    const y = rxnStartY + i * (rxnH + gapY);
    return { x: rightX, y, cy: y + rxnH / 2 };
  });

  // Render edges
  const edgesSvg: string[] = [];
  visibleReactions.forEach((rxn, rIdx) => {
    const rp = rxnPos[rIdx]!;
    const lineAttr = rxn.range?.startLine ? ` data-line="${rxn.range.startLine}"` : "";

    rxn.reactants.forEach((r) => {
      if (!visibleSpeciesSet.has(r.species)) return;
      const sp = spPos.get(r.species);
      if (!sp) return;
      const x1 = sp.x + spW;
      const y1 = sp.cy - 4;
      const x2 = rp.x;
      const y2 = rp.cy - 6;
      const dx = (x2 - x1) * 0.45;
      edgesSvg.push(
        `<path d="M ${x1} ${y1} C ${x1 + dx} ${y1 - 8}, ${x2 - dx} ${y2 - 8}, ${x2} ${y2}" fill="none" stroke="${reactantColor}" stroke-width="1.5" stroke-opacity="0.72" marker-end="url(#ct-react-arrow)"${lineAttr}><title>${escapeXml(r.stoichiometry === 1 ? r.species : `${r.stoichiometry} ${r.species}`)} → ${escapeXml(rxn.equation)}</title></path>`,
      );
    });

    rxn.products.forEach((p) => {
      if (!visibleSpeciesSet.has(p.species)) return;
      const sp = spPos.get(p.species);
      if (!sp) return;
      const x1 = rp.x;
      const y1 = rp.cy + 6;
      const x2 = sp.x + spW;
      const y2 = sp.cy + 4;
      const dx = (x1 - x2) * 0.45;
      edgesSvg.push(
        `<path d="M ${x1} ${y1} C ${x1 - dx} ${y1 + 8}, ${x2 + dx} ${y2 + 8}, ${x2} ${y2}" fill="none" stroke="${productColor}" stroke-width="1.5" stroke-opacity="0.72" ${rxn.reversible ? 'stroke-dasharray="5 3" ' : ""}marker-end="url(#ct-prod-arrow)"${lineAttr}><title>${escapeXml(rxn.equation)} → ${escapeXml(p.stoichiometry === 1 ? p.species : `${p.stoichiometry} ${p.species}`)}</title></path>`,
      );
    });
  });

  // Render species nodes
  const speciesSvg = cappedSpecies
    .map((sp) => {
      const pos = spPos.get(sp.name)!;
      const active = participatingNames.has(sp.name);
      const stroke = active ? speciesStroke : inertStroke;
      const compStr = formatComp(sp.composition);
      const lineAttr = sp.range?.startLine ? ` data-line="${sp.range.startLine}"` : "";
      return `<g data-entity-id="species_${escapeXml(sp.name)}" data-entity-kind="species"${lineAttr} transform="translate(${pos.x}, ${pos.y})" style="cursor:pointer;">
        <title>Species ${escapeXml(sp.name)}${compStr ? ` (${escapeXml(compStr)})` : ""}${active ? "" : " [Inert / Bath]"}</title>
        <rect width="${spW}" height="${spH}" rx="17" fill="${cardBg}" stroke="${stroke}" stroke-width="${active ? 1.8 : 1.2}" />
        <text x="16" y="21" font-family="ui-monospace, monospace" font-size="11.5" font-weight="700" fill="${textPrimary}">${escapeXml(sp.name)}</text>
        <text x="${spW - 14}" y="21" text-anchor="end" font-family="ui-monospace, monospace" font-size="9.5" fill="${textMuted}">${escapeXml(compStr || (active ? "species" : "inert"))}</text>
      </g>`;
    })
    .join("\n");

  // Render reaction nodes
  const rxnsSvg = visibleReactions
    .map((rxn, i) => {
      const pos = rxnPos[i]!;
      const lineAttr = rxn.range?.startLine ? ` data-line="${rxn.range.startLine}"` : "";
      const eqShort = rxn.equation.length > 26 ? `${rxn.equation.slice(0, 24)}…` : rxn.equation;
      const dirGlyph = rxn.reversible ? "⇌" : "→";
      const typeTag = `${rxn.type ?? "elementary"} ${dirGlyph}`;
      return `<g data-entity-id="rxn_${i + 1}" data-entity-kind="reaction"${lineAttr} transform="translate(${pos.x}, ${pos.y})" style="cursor:pointer;">
        <title>R${i + 1}: ${escapeXml(rxn.equation)} (${escapeXml(rxn.type ?? "elementary")}, A=${rxn.rateConstant.A}, Ea=${rxn.rateConstant.Ea})</title>
        <rect width="${rxnW}" height="${rxnH}" rx="5" fill="${rxnBg}" stroke="${rxnStroke}" stroke-width="1.6" />
        <text x="10" y="16" font-family="ui-monospace, monospace" font-size="11" font-weight="700" fill="${textPrimary}">R${i + 1}: ${escapeXml(eqShort)}</text>
        <text x="10" y="30" font-family="Inter, system-ui, sans-serif" font-size="9.5" fill="${textMuted}">${escapeXml(typeTag)} · Ea=${rxn.rateConstant.Ea}</text>
      </g>`;
    })
    .join("\n");

  const titleText = mech.name ? `Reaction Network · ${mech.name}` : "Cantera Bipartite Reaction Network";
  const subNote =
    allReactions.length > maxRxns
      ? `Showing ${maxRxns} of ${allReactions.length} reactions · ${cappedSpecies.length} species`
      : `${cappedSpecies.length} species · ${visibleReactions.length} reactions`;
  const legY = svgH - 18;

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${svgW} ${svgH}" width="${svgW}" height="${svgH}" style="background:${bg};">
  <defs>
    <marker id="ct-react-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5.5" markerHeight="5.5" orient="auto">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="${reactantColor}" />
    </marker>
    <marker id="ct-prod-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5.5" markerHeight="5.5" orient="auto">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="${productColor}" />
    </marker>
  </defs>
  <rect width="100%" height="100%" fill="${bg}" />
  <text x="24" y="28" font-family="Inter, system-ui, sans-serif" font-size="14" font-weight="700" fill="${textPrimary}">${escapeXml(titleText)}</text>
  <text x="24" y="44" font-family="Inter, system-ui, sans-serif" font-size="10.5" fill="${textMuted}">${escapeXml(subNote)}</text>
  <text x="${leftX + spW / 2}" y="58" text-anchor="middle" font-family="Inter, system-ui, sans-serif" font-size="10" font-weight="700" fill="${textMuted}">SPECIES</text>
  <text x="${rightX + rxnW / 2}" y="58" text-anchor="middle" font-family="Inter, system-ui, sans-serif" font-size="10" font-weight="700" fill="${textMuted}">REACTIONS</text>
  <g>${edgesSvg.join("\n")}</g>
  <g>${speciesSvg}</g>
  <g>${rxnsSvg}</g>
  <g transform="translate(24, ${legY})" font-family="Inter, system-ui, sans-serif" font-size="10" fill="${textMuted}">
    <rect x="0" y="-10" width="16" height="10" rx="5" fill="${cardBg}" stroke="${speciesStroke}" stroke-width="1.5" />
    <text x="22" y="-1">Species</text>
    <rect x="82" y="-10" width="16" height="10" rx="2" fill="${rxnBg}" stroke="${rxnStroke}" stroke-width="1.5" />
    <text x="104" y="-1">Reaction</text>
    <line x1="170" y1="-5" x2="196" y2="-5" stroke="${reactantColor}" stroke-width="1.8" />
    <text x="202" y="-1">Reactant → Rxn</text>
    <line x1="302" y1="-5" x2="328" y2="-5" stroke="${productColor}" stroke-width="1.8" />
    <text x="334" y="-1">Rxn → Product (dashed = reversible)</text>
  </g>
</svg>`;
}

export const CanteraPanel: React.FC<LanguagePanelProps> = ({ code, dialect, colorMode, mode, isFullScreen, host }) => {
  const isInspectorMode = mode === "inspector";
  const [tab, setTab] = useState<CanteraTab>(() => (isInspectorMode ? "species" : "diagram"));
  const effectiveTab: CanteraTab = isInspectorMode && tab === "diagram" ? "species" : tab;
  const [canvasThemeOverride, setCanvasThemeOverride] = useState<"light" | "dark" | null>(null);
  const canvasTheme = canvasThemeOverride ?? colorMode;

  const { doc, error } = useMemo(() => {
    try {
      return { doc: parseCantera(code || ""), error: null as string | null };
    } catch (e) {
      return { doc: null, error: e instanceof Error ? e.message : String(e) };
    }
  }, [code]);

  const mech = doc?.mechanism;
  const phases = useMemo(() => (mech ? Array.from(mech.phases.values()) : []), [mech]);
  const species = useMemo(() => (mech ? Array.from(mech.species.values()) : []), [mech]);
  const reactions = mech?.reactions ?? [];
  const indexedReactions = useMemo<IndexedCanteraReaction[]>(
    () => reactions.map((reaction, idx) => ({ index: idx + 1, reaction })),
    [reactions],
  );

  const title = mech?.name ? `Cantera: ${mech.name}` : "Cantera Chemical Kinetics Studio";

  const svg = useMemo(() => {
    if (!mech) return "";
    return renderCanteraNetworkSvg(mech, canvasTheme);
  }, [mech, canvasTheme]);

  const speciesColumns = useMemo<PanelDataGridColumn<CanteraSpecies>[]>(
    () => [
      {
        key: "name",
        label: "Species",
        mono: true,
        sortable: true,
        sortValue: (sp) => sp.name,
        render: (sp) => sp.name,
      },
      {
        key: "composition",
        label: "Composition",
        mono: true,
        sortable: true,
        sortValue: (sp) =>
          Object.entries(sp.composition)
            .map(([el, n]) => `${el}:${n}`)
            .join(" "),
        render: (sp) =>
          Object.entries(sp.composition)
            .map(([el, n]) => `${el}:${n}`)
            .join(" ") || "—",
      },
    ],
    [],
  );

  const reactionColumns = useMemo<PanelDataGridColumn<IndexedCanteraReaction>[]>(
    () => [
      {
        key: "index",
        label: "#",
        align: "right",
        mono: true,
        sortable: true,
        sortValue: (r) => r.index,
        render: (r) => r.index,
      },
      {
        key: "equation",
        label: "Equation",
        mono: true,
        sortable: true,
        sortValue: (r) => r.reaction.equation,
        render: (r) => r.reaction.equation,
      },
      {
        key: "type",
        label: "Type",
        sortable: true,
        sortValue: (r) => r.reaction.type ?? "elementary",
        render: (r) => r.reaction.type ?? "elementary",
      },
    ],
    [],
  );

  const phaseColumns = useMemo<PanelDataGridColumn<CanteraPhase>[]>(
    () => [
      { key: "name", label: "Phase", mono: true, sortable: true, sortValue: (ph) => ph.name, render: (ph) => ph.name },
      { key: "thermo", label: "Thermo", sortable: true, sortValue: (ph) => ph.thermo, render: (ph) => ph.thermo },
      {
        key: "species",
        label: "Species",
        align: "right",
        mono: true,
        sortable: true,
        sortValue: (ph) => ph.species.length,
        render: (ph) => ph.species.length,
      },
    ],
    [],
  );

  return (
    <PanelShell mode={mode} colorMode={colorMode} isFullScreen={isFullScreen}>
      <PanelToolbar
        title={title}
        subtitle={`${phases.length} phases · ${species.length} species · ${reactions.length} reactions`}
        actions={
          (effectiveTab === "diagram" && host.exportFile) ||
          (mode === "artifact" && host.openInModelScriptEditor && code) ? (
            <>
              {effectiveTab === "diagram" && host.exportFile && (
                <PanelButton
                  onClick={() => host.exportFile?.("cantera-reaction-network.svg", svg, "image/svg+xml")}
                  disabled={!svg}
                >
                  Export SVG
                </PanelButton>
              )}
              {mode === "artifact" && host.openInModelScriptEditor && code && (
                <PanelButton
                  variant="primary"
                  onClick={() => host.openInModelScriptEditor?.(code, dialect || "cantera", title)}
                >
                  Open in ModelScript Editor
                </PanelButton>
              )}
            </>
          ) : undefined
        }
      />
      {error && <div style={{ color: "var(--ms-error, #f85149)", fontSize: 12, padding: 8 }}>Parse error: {error}</div>}
      <PanelKpiStrip
        items={[
          { label: "Phases", value: phases.length },
          { label: "Species", value: species.length },
          { label: "Reactions", value: reactions.length },
          { label: "Format", value: doc?.format?.toUpperCase() ?? "YAML" },
        ]}
      />
      <PanelTabBar
        activeTab={effectiveTab}
        onSelect={(id) => setTab(id as CanteraTab)}
        tabs={
          isInspectorMode
            ? [
                { id: "species", label: `Species (${species.length})` },
                { id: "reactions", label: `Reactions (${reactions.length})` },
                { id: "phases", label: `Phases (${phases.length})` },
              ]
            : [
                { id: "diagram", label: "Reaction Network" },
                { id: "species", label: `Species (${species.length})` },
                { id: "reactions", label: `Reactions (${reactions.length})` },
                { id: "phases", label: `Phases (${phases.length})` },
              ]
        }
      />
      {effectiveTab === "diagram" && (
        <PanelSvgStage
          svg={svg}
          canvasTheme={canvasTheme}
          onToggleCanvasTheme={() =>
            setCanvasThemeOverride((prev) => ((prev ?? colorMode) === "dark" ? "light" : "dark"))
          }
          onRevealLine={host.onRevealLine}
          emptyMessage={error ?? "No chemical species or reactions parsed."}
        />
      )}
      {effectiveTab === "species" && (
        <PanelDataGrid
          rows={species}
          columns={speciesColumns}
          rowKey={(sp) => sp.name}
          searchPlaceholder="Filter species by name or composition…"
          onRowClick={(sp) => sp.range?.startLine && host.onRevealLine?.(sp.range.startLine, sp.name)}
          emptyMessage="No chemical species parsed."
        />
      )}
      {effectiveTab === "reactions" && (
        <PanelDataGrid
          rows={indexedReactions}
          columns={reactionColumns}
          rowKey={(r) => `${r.reaction.equation}-${r.index}`}
          searchPlaceholder="Filter reactions by equation or type…"
          onRowClick={(r) =>
            r.reaction.range?.startLine &&
            host.onRevealLine?.(r.reaction.range.startLine, r.reaction.id || r.reaction.equation)
          }
          emptyMessage="No chemical reactions parsed."
        />
      )}
      {effectiveTab === "phases" && (
        <PanelDataGrid
          rows={phases}
          columns={phaseColumns}
          rowKey={(ph) => ph.name}
          searchPlaceholder="Filter phases by name or thermo model…"
          onRowClick={(ph) => ph.range?.startLine && host.onRevealLine?.(ph.range.startLine, ph.name)}
          emptyMessage="No thermodynamic phases parsed."
        />
      )}
    </PanelShell>
  );
};

export default CanteraPanel;
