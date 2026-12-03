// SPDX-License-Identifier: AGPL-3.0-or-later

import { XIcon } from "@primer/octicons-react";
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

export type TourPlacement = "top" | "bottom" | "left" | "right";

export interface EditorTourStep {
  id: string;
  selector: string;
  title: string;
  description: string;
  placement?: TourPlacement | undefined;
}

export const DEFAULT_SANDBOX_TOUR_STEPS: EditorTourStep[] = [
  {
    id: "sandbox-languages",
    selector: "#polyglot-sandbox .sb-primer-trigger",
    title: "173+ Engineering Languages",
    description:
      "Switch between Modelica, SysML v2, KiCad, SPICE, STEP, URDF, Verilog, PSCAD, and 165+ other engineering formats with live WASM compilation.",
    placement: "bottom",
  },
  {
    id: "sandbox-views",
    selector: "#polyglot-sandbox .sb-view-switch",
    title: "Live Multi-View Workbench",
    description:
      "Inspect interactive schematic diagrams, Monaco code with LSP diagnostics, 3D CAD/MultiBody viewports, and real-time simulations.",
    placement: "bottom",
  },
  {
    id: "sandbox-tabs",
    selector: "#polyglot-sandbox .sb-tabs",
    title: "Multi-File Projects",
    description:
      "Open companion models, add new format tabs with +, or load the project README to explore multi-domain workflows.",
    placement: "bottom",
  },
  {
    id: "sandbox-faults",
    selector: "#polyglot-sandbox .sb-fault-trigger",
    title: "Fault Injection",
    description:
      "Inject realistic syntax, type, or structural faults to watch the WebAssembly language server catch errors and suggest quick-fixes.",
    placement: "bottom",
  },
  {
    id: "sandbox-verifier",
    selector: '#polyglot-sandbox [data-testid="sandbox-verifier-toggle"]',
    title: "Live Verifier & Diagnostics",
    description:
      "Toggle the diagnostics drawer to inspect compiler messages, formal checks, and structured verifier telemetry.",
    placement: "bottom",
  },
];

export const DEFAULT_EDITOR_TOUR_STEPS: EditorTourStep[] = [
  {
    id: "editor-new-model",
    selector: '[data-testid="modelscript-new-model-btn"]',
    title: "Templates & New Models",
    description: "Browse starter engineering templates or create a fresh workspace across supported languages.",
    placement: "bottom",
  },
  {
    id: "editor-views",
    selector: '[aria-label="Workbench View"]',
    title: "Multi-View & Split Mode",
    description: "Switch between Diagram, Code, Split, Simulation, 3D, and Inspector views for the active model.",
    placement: "bottom",
  },
  {
    id: "editor-sidebar",
    selector: '[aria-label="Show Libraries sidebar"], [aria-label="Hide Libraries sidebar"]',
    title: "Project & Component Explorer",
    description: "Toggle the left explorer to browse project files, standard libraries, and place components.",
    placement: "bottom",
  },
  {
    id: "editor-share",
    selector: '[aria-label="Share and export"]',
    title: "Share, Embed & Export",
    description: "Generate shareable permalinks, embeddable iframes, or export FMU/STEP/SVG artifacts.",
    placement: "bottom",
  },
];

export const DEFAULT_EMBED_TOUR_STEPS: EditorTourStep[] = [
  {
    id: "embed-params",
    selector: ".ms-param-ribbon-container",
    title: "Interactive Parameters",
    description: "Adjust parameter values inline and re-run simulation to explore model sensitivity.",
    placement: "top",
  },
  {
    id: "embed-zoom",
    selector: 'button[aria-label="Zoom to Fit"]',
    title: "Canvas Navigation",
    description: "Recenter and fit the diagram or 3D viewport inside the embedded frame.",
    placement: "left",
  },
];

function getTargetElement(selector: string, doc: Document): HTMLElement | null {
  try {
    const el = doc.querySelector<HTMLElement>(selector);
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return el;
  } catch {
    return null;
  }
}

/**
 * Filters tour steps to those whose CSS selector matches a currently visible DOM element.
 */
export function resolveVisibleTourSteps(
  steps: EditorTourStep[],
  doc: Document | undefined = typeof document !== "undefined" ? document : undefined,
): EditorTourStep[] {
  if (!doc) return [];
  return steps.filter((step) => getTargetElement(step.selector, doc) !== null);
}

/**
 * Selects the appropriate default tour step catalog for the active workbench host context.
 */
export function detectDefaultTourSteps(
  embed: boolean,
  doc: Document | undefined = typeof document !== "undefined" ? document : undefined,
): EditorTourStep[] {
  if (doc) {
    try {
      if (doc.querySelector("#polyglot-sandbox")) {
        return DEFAULT_SANDBOX_TOUR_STEPS;
      }
    } catch {
      // Ignore querySelector failures in synthetic environments
    }
  }
  return embed ? DEFAULT_EMBED_TOUR_STEPS : DEFAULT_EDITOR_TOUR_STEPS;
}

export interface TourRect {
  top: number;
  left: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
}

export interface TourPopoverSize {
  width: number;
  height: number;
}

export interface TourViewport {
  width: number;
  height: number;
}

/**
 * Computes a clamped viewport position for the tour popover near the target element,
 * flipping placement if the preferred side lacks space.
 */
export function computeTourPopoverPosition(
  targetRect: TourRect,
  viewport: TourViewport,
  popoverSize: TourPopoverSize,
  preferred: TourPlacement = "bottom",
): { top: number; left: number; placement: TourPlacement } {
  const margin = 12;
  const gap = 12;
  const popW = Math.min(popoverSize.width, Math.max(200, viewport.width - margin * 2));
  const popH = Math.min(popoverSize.height, Math.max(120, viewport.height - margin * 2));

  const spaceTop = targetRect.top - margin;
  const spaceBottom = viewport.height - targetRect.bottom - margin;
  const spaceLeft = targetRect.left - margin;
  const spaceRight = viewport.width - targetRect.right - margin;

  let placement: TourPlacement = preferred;
  if (preferred === "bottom" && spaceBottom < popH + gap && spaceTop > spaceBottom) {
    placement = "top";
  } else if (preferred === "top" && spaceTop < popH + gap && spaceBottom > spaceTop) {
    placement = "bottom";
  } else if (preferred === "right" && spaceRight < popW + gap && spaceLeft > spaceRight) {
    placement = "left";
  } else if (preferred === "left" && spaceLeft < popW + gap && spaceRight > spaceLeft) {
    placement = "right";
  }

  let top = targetRect.bottom + gap;
  let left = targetRect.left + targetRect.width / 2 - popW / 2;

  if (placement === "top") {
    top = targetRect.top - popH - gap;
  } else if (placement === "left") {
    top = targetRect.top + targetRect.height / 2 - popH / 2;
    left = targetRect.left - popW - gap;
  } else if (placement === "right") {
    top = targetRect.top + targetRect.height / 2 - popH / 2;
    left = targetRect.right + gap;
  }

  const maxLeft = Math.max(margin, viewport.width - popW - margin);
  const maxTop = Math.max(margin, viewport.height - popH - margin);
  left = Math.max(margin, Math.min(left, maxLeft));
  top = Math.max(margin, Math.min(top, maxTop));

  return { top, left, placement };
}

export interface EditorFeatureTourProps {
  isOpen: boolean;
  steps: EditorTourStep[];
  colorMode: "dark" | "light";
  onClose: () => void;
}

/**
 * Lightweight interactive spotlight tour anchored to live workbench UI elements.
 */
export const EditorFeatureTour: React.FC<EditorFeatureTourProps> = ({ isOpen, steps, colorMode, onClose }) => {
  const [stepIndex, setStepIndex] = useState(0);
  const [targetRect, setTargetRect] = useState<TourRect | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [popoverSize, setPopoverSize] = useState<TourPopoverSize>({ width: 320, height: 185 });

  useEffect(() => {
    if (isOpen) {
      setStepIndex(0);
    }
  }, [isOpen, steps]);

  const clampedIndex = Math.max(0, Math.min(stepIndex, Math.max(0, steps.length - 1)));
  const currentStep = isOpen ? steps[clampedIndex] : undefined;

  useEffect(() => {
    if (!isOpen || !currentStep || typeof document === "undefined") {
      setTargetRect(null);
      return;
    }

    const measure = (scroll: boolean) => {
      const el = getTargetElement(currentStep.selector, document);
      if (!el) {
        setTargetRect(null);
        return;
      }
      if (scroll) {
        try {
          el.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" });
        } catch {
          // Ignore scrollIntoView errors in synthetic environments
        }
      }
      const r = el.getBoundingClientRect();
      setTargetRect({
        top: r.top,
        left: r.left,
        width: r.width,
        height: r.height,
        right: r.right,
        bottom: r.bottom,
      });
    };

    measure(true);
    const onReflow = () => measure(false);
    window.addEventListener("resize", onReflow);
    window.addEventListener("scroll", onReflow, true);
    const raf = window.requestAnimationFrame(() => measure(false));
    return () => {
      window.removeEventListener("resize", onReflow);
      window.removeEventListener("scroll", onReflow, true);
      window.cancelAnimationFrame(raf);
    };
  }, [isOpen, currentStep]);

  useLayoutEffect(() => {
    if (!isOpen || !popoverRef.current) return;
    const rect = popoverRef.current.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      setPopoverSize((prev) =>
        Math.abs(prev.width - rect.width) > 2 || Math.abs(prev.height - rect.height) > 2
          ? { width: rect.width, height: rect.height }
          : prev,
      );
    }
  }, [isOpen, clampedIndex, currentStep?.title, currentStep?.description]);

  useEffect(() => {
    if (!isOpen || typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        if (clampedIndex >= steps.length - 1) {
          onClose();
        } else {
          setStepIndex(clampedIndex + 1);
        }
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        if (clampedIndex > 0) {
          setStepIndex(clampedIndex - 1);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, clampedIndex, steps.length, onClose]);

  if (!isOpen || !currentStep || typeof document === "undefined" || steps.length === 0) {
    return null;
  }

  const isDark = colorMode === "dark";
  const bg = isDark ? "#161b22" : "#ffffff";
  const fg = isDark ? "#e6edf3" : "#0f172a";
  const mutedFg = isDark ? "#8b949e" : "#475569";
  const accent = isDark ? "#38bdf8" : "#0891b2";
  const border = isDark ? "rgba(56, 189, 248, 0.42)" : "rgba(8, 145, 178, 0.35)";
  const shadow = isDark
    ? "0 18px 48px rgba(0, 0, 0, 0.62), 0 0 0 1px rgba(255, 255, 255, 0.05) inset"
    : "0 16px 40px rgba(15, 23, 42, 0.18), 0 2px 8px rgba(15, 23, 42, 0.08)";

  const viewportW = typeof window !== "undefined" ? window.innerWidth : 1280;
  const viewportH = typeof window !== "undefined" ? window.innerHeight : 800;

  const fallbackRect: TourRect = {
    top: viewportH / 2 - 20,
    left: viewportW / 2 - 20,
    width: 40,
    height: 40,
    right: viewportW / 2 + 20,
    bottom: viewportH / 2 + 20,
  };

  const pos = computeTourPopoverPosition(
    targetRect ?? fallbackRect,
    { width: viewportW, height: viewportH },
    popoverSize,
    currentStep.placement ?? "bottom",
  );

  const isLast = clampedIndex >= steps.length - 1;
  const pad = 5;

  return createPortal(
    <div
      data-testid="editor-feature-tour"
      role="dialog"
      aria-modal="true"
      aria-label={`Feature tour: ${currentStep.title}`}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 10050,
        pointerEvents: "none",
      }}
    >
      {/* Clickable backdrop scrim */}
      <div
        data-testid="editor-feature-tour-backdrop"
        onClick={onClose}
        style={{
          position: "fixed",
          inset: 0,
          backgroundColor: targetRect ? "transparent" : "rgba(0, 0, 0, 0.52)",
          pointerEvents: "auto",
        }}
      />

      {/* Spotlight highlight ring */}
      {targetRect && (
        <div
          aria-hidden="true"
          data-testid="editor-feature-tour-spotlight"
          style={{
            position: "fixed",
            top: Math.max(0, targetRect.top - pad),
            left: Math.max(0, targetRect.left - pad),
            width: targetRect.width + pad * 2,
            height: targetRect.height + pad * 2,
            borderRadius: 10,
            border: `2px solid ${accent}`,
            boxShadow: "0 0 0 9999px rgba(0, 0, 0, 0.52), 0 0 18px rgba(56, 189, 248, 0.45)",
            pointerEvents: "none",
            transition: "all 180ms cubic-bezier(0.22, 1, 0.36, 1)",
          }}
        />
      )}

      {/* Popover card */}
      <div
        ref={popoverRef}
        className="ms-feature-tour-popover"
        data-placement={pos.placement}
        style={{
          position: "fixed",
          top: pos.top,
          left: pos.left,
          width: "min(336px, calc(100vw - 24px))",
          borderRadius: 12,
          backgroundColor: bg,
          border: `1px solid ${border}`,
          color: fg,
          boxShadow: shadow,
          padding: "14px 16px 12px",
          pointerEvents: "auto",
          display: "flex",
          flexDirection: "column",
          gap: 10,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <span
            style={{
              fontSize: 11,
              fontWeight: 600,
              letterSpacing: "0.03em",
              textTransform: "uppercase",
              color: accent,
            }}
          >
            Step {clampedIndex + 1} of {steps.length}
          </span>
          <button
            type="button"
            data-testid="editor-feature-tour-close"
            aria-label="Close feature tour"
            onClick={onClose}
            className="ms-readme-bubble-icon-btn"
            style={{
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              width: 24,
              height: 24,
              borderRadius: 6,
              border: "none",
              background: "transparent",
              color: mutedFg,
              cursor: "pointer",
            }}
          >
            <XIcon size={14} />
          </button>
        </div>

        <div style={{ fontSize: 14, fontWeight: 600, lineHeight: 1.35, color: fg }}>{currentStep.title}</div>
        <div style={{ fontSize: 12.5, lineHeight: 1.5, color: mutedFg }}>{currentStep.description}</div>

        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            paddingTop: 4,
          }}
        >
          <button
            type="button"
            data-testid="editor-feature-tour-skip"
            onClick={onClose}
            className="ms-feature-tour-btn-ghost"
            style={{
              padding: "5px 8px",
              borderRadius: 6,
              border: "none",
              background: "transparent",
              color: mutedFg,
              fontSize: 12,
              cursor: "pointer",
            }}
          >
            Skip
          </button>

          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            {clampedIndex > 0 && (
              <button
                type="button"
                data-testid="editor-feature-tour-back"
                onClick={() => setStepIndex(clampedIndex - 1)}
                className="ms-feature-tour-btn-outline"
                style={{
                  padding: "5px 10px",
                  borderRadius: 6,
                  border: `1px solid ${isDark ? "rgba(139,148,158,0.35)" : "rgba(15,23,42,0.18)"}`,
                  background: "transparent",
                  color: fg,
                  fontSize: 12,
                  fontWeight: 500,
                  cursor: "pointer",
                }}
              >
                Back
              </button>
            )}
            <button
              type="button"
              data-testid="editor-feature-tour-next"
              onClick={() => {
                if (isLast) {
                  onClose();
                } else {
                  setStepIndex(clampedIndex + 1);
                }
              }}
              className="ms-feature-tour-btn-primary"
              style={{
                padding: "5px 12px",
                borderRadius: 6,
                border: `1px solid ${border}`,
                backgroundColor: isDark ? "rgba(56, 189, 248, 0.2)" : "rgba(8, 145, 178, 0.12)",
                color: accent,
                fontSize: 12,
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              {isLast ? "Done" : "Next"}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
};
