// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DigitalFsm } from "../ir/types.js";
import type { EdaDiagramData, EdaDiagramEdge, EdaDiagramNode } from "./schematic.js";

export interface FsmDiagramOptions {
  /** Currently active simulation state name to highlight in green. */
  activeState?: string | undefined;
  /** IC3 counterexample state sequence to highlight in red. */
  counterexamplePath?: readonly string[] | undefined;
}

function escapeXml(str: string): string {
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/**
 * Projects a `DigitalFsm` into a `@modelscript/diagram` state-transition graph
 * with reset double-ring markers, unreachable-state warnings, and IC3 counterexample highlights.
 */
export function buildFsmDiagramData(fsm: DigitalFsm, options?: FsmDiagramOptions): EdaDiagramData {
  const nodes: EdaDiagramNode[] = [];
  const edges: EdaDiagramEdge[] = [];

  const n = Math.max(1, fsm.states.length);
  const cx = 420;
  const cy = 320;
  const rx = Math.max(180, n * 42);
  const ry = Math.max(150, n * 34);

  const cexSet = new Set(options?.counterexamplePath ?? []);
  const cexTransitions = new Set<string>();
  if (options?.counterexamplePath && options.counterexamplePath.length > 1) {
    for (let i = 0; i + 1 < options.counterexamplePath.length; i++) {
      cexTransitions.add(`${options.counterexamplePath[i]}->${options.counterexamplePath[i + 1]}`);
    }
  }

  // Place reset state first at left (-PI) so flow reads naturally
  const ordered = [...fsm.states].sort((a, b) => (a.isReset ? -1 : b.isReset ? 1 : 0));

  ordered.forEach((st, idx) => {
    const angle = Math.PI + (2 * Math.PI * idx) / n;
    const width = 166;
    const height = 74;
    const x = Math.round(cx + rx * Math.cos(angle) - width / 2);
    const y = Math.round(cy + ry * Math.sin(angle) - height / 2);

    const isActive = options?.activeState === st.name;
    const isCex = cexSet.has(st.name);
    const isUnreachable = st.isReachable === false;

    const fill = isActive ? "#052e16" : isCex ? "#450a0a" : st.isReset ? "#172554" : "#0f172a";
    const stroke = isActive ? "#22c55e" : isCex ? "#ef4444" : isUnreachable ? "#f59e0b" : "#60a5fa";
    const mooreSummary = Object.entries(st.mooreOutputs)
      .slice(0, 2)
      .map(([k, v]) => `${k}=${v}`)
      .join(", ");

    const innerRing = st.isReset
      ? [
          {
            tagName: "rect",
            attrs: {
              x: 4,
              y: 4,
              width: width - 8,
              height: height - 8,
              rx: 12,
              ry: 12,
              fill: "none",
              stroke,
              "stroke-width": 1,
            },
          },
        ]
      : [];

    nodes.push({
      id: `fsm_state_${st.name}`,
      x,
      y,
      width,
      height,
      zIndex: 2,
      markup: {
        tagName: "svg",
        attrs: { width, height, viewBox: `0 0 ${width} ${height}` },
        children: [
          {
            tagName: "rect",
            attrs: {
              x: 0,
              y: 0,
              width,
              height,
              rx: 14,
              ry: 14,
              fill,
              stroke,
              "stroke-width": st.isReset || isActive || isCex ? 2.2 : 1.5,
              ...(isUnreachable ? { "stroke-dasharray": "5 3" } : {}),
            },
          },
          ...innerRing,
          {
            tagName: "text",
            textContent: escapeXml(st.name.slice(0, 18)),
            attrs: {
              x: width / 2,
              y: 26,
              "text-anchor": "middle",
              fill: "#f8fafc",
              "font-size": 12.5,
              "font-weight": 700,
              "font-family": "Inter, system-ui, sans-serif",
            },
          },
          {
            tagName: "text",
            textContent: escapeXml(
              (st.encoding ? `[${st.encoding}] ` : "") + (mooreSummary || (isUnreachable ? "UNREACHABLE" : "state")),
            ).slice(0, 24),
            attrs: {
              x: width / 2,
              y: 48,
              "text-anchor": "middle",
              fill: isUnreachable ? "#fbbf24" : "#94a3b8",
              "font-size": 10,
              "font-family": "monospace",
            },
          },
        ],
      },
      data: {
        kind: "eda-fsm-state",
        state: st.name,
        isReset: st.isReset,
        isReachable: st.isReachable,
        mooreOutputs: st.mooreOutputs,
      },
    });
  });

  fsm.transitions.forEach((tr, idx) => {
    const isCexEdge = Boolean(tr.isCounterexample) || cexTransitions.has(`${tr.from}->${tr.to}`);
    edges.push({
      id: `fsm_tr_${idx}`,
      source: `fsm_state_${tr.from}`,
      target: `fsm_state_${tr.to}`,
      label: tr.condition.length > 26 ? `${tr.condition.slice(0, 24)}…` : tr.condition,
      attrs: isCexEdge ? { line: { stroke: "#ef4444", strokeWidth: 2.5 } } : undefined,
    });
  });

  return {
    nodes,
    edges,
    metadata: {
      readOnly: true,
      view: "fsm",
      fsmName: fsm.name,
      stateSignal: fsm.stateSignal,
      resetState: fsm.resetState,
      stateCount: fsm.states.length,
      transitionCount: fsm.transitions.length,
      unreachableStates: fsm.unreachableStates,
    },
  };
}
