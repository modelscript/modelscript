// SPDX-License-Identifier: AGPL-3.0-or-later

import type { CadComponent } from "@modelscript/cad-viewer";
import {
  extractUsdCadComponentsFromStage,
  extractUsdTimelineInfo,
  parseUsdComposedStage,
  type UsdTimelineInfo,
} from "@modelscript/usd/cad";
import React, { useEffect, useMemo, useRef, useState } from "react";

export interface UsdTimelineOverlayProps {
  editorValue: string;
  colorMode: "dark" | "light";
  leftOffset?: number | undefined;
  topOffset?: number | undefined;
  onAnimatedComponentsChange: (components: CadComponent[] | null) => void;
}

export const UsdTimelineOverlay: React.FC<UsdTimelineOverlayProps> = ({
  editorValue,
  colorMode,
  leftOffset = 12,
  topOffset = 12,
  onAnimatedComponentsChange,
}) => {
  const parsed = useMemo(() => {
    if (!editorValue.trim()) {
      return { stage: null, timeline: null as UsdTimelineInfo | null };
    }
    const stage = parseUsdComposedStage(editorValue);
    if (!stage) return { stage: null, timeline: null as UsdTimelineInfo | null };
    const timeline = extractUsdTimelineInfo(stage);
    return { stage, timeline };
  }, [editorValue]);

  const stage = parsed.stage;
  const timeline = parsed.timeline;
  const hasAnimation = Boolean(stage && timeline?.hasTimeSamples && timeline.endTimeCode > timeline.startTimeCode);

  const [isPlaying, setIsPlaying] = useState(true);
  const [timeCode, setTimeCode] = useState(0);
  const lastTickRef = useRef<number | null>(null);

  // Reset timeline when USD source changes
  useEffect(() => {
    if (!hasAnimation || !timeline) {
      setIsPlaying(false);
      setTimeCode(0);
      onAnimatedComponentsChange(null);
      return;
    }
    setTimeCode(timeline.startTimeCode);
    setIsPlaying(true);
    lastTickRef.current = null;
  }, [hasAnimation, timeline, onAnimatedComponentsChange]);

  // Playback loop (~30 fps)
  useEffect(() => {
    if (!isPlaying || !hasAnimation || !timeline) {
      lastTickRef.current = null;
      return;
    }
    const span = timeline.endTimeCode - timeline.startTimeCode;
    if (span <= 0) return;

    lastTickRef.current = performance.now();
    const timer = window.setInterval(() => {
      const now = performance.now();
      const dtSec = Math.min(0.1, Math.max(0.005, (now - (lastTickRef.current ?? now)) / 1000));
      lastTickRef.current = now;
      setTimeCode((prev) => {
        const next = prev + dtSec * timeline.timeCodesPerSecond;
        if (next >= timeline.endTimeCode) {
          return timeline.startTimeCode + ((next - timeline.startTimeCode) % span);
        }
        return next;
      });
    }, 33);

    return () => window.clearInterval(timer);
  }, [isPlaying, hasAnimation, timeline]);

  // Evaluate USD scene graph at the active timeCode
  useEffect(() => {
    if (!stage || !hasAnimation) {
      onAnimatedComponentsChange(null);
      return;
    }
    const comps = extractUsdCadComponentsFromStage(stage, timeCode) as CadComponent[];
    onAnimatedComponentsChange(comps);
  }, [stage, hasAnimation, timeCode, onAnimatedComponentsChange]);

  // Clear animated override on unmount
  useEffect(() => {
    return () => {
      onAnimatedComponentsChange(null);
    };
  }, [onAnimatedComponentsChange]);

  if (!hasAnimation || !timeline) return null;

  const isDark = colorMode === "dark";
  const bg = isDark ? "rgba(15, 23, 42, 0.88)" : "rgba(255, 255, 255, 0.92)";
  const border = isDark ? "rgba(148, 163, 184, 0.25)" : "rgba(15, 23, 42, 0.14)";
  const textPrimary = isDark ? "#f1f5f9" : "#0f172a";
  const textMuted = isDark ? "#94a3b8" : "#64748b";
  const accentBg = "var(--ms-brand-soft, var(--bgColor-accent-muted, rgba(9, 105, 218, 0.14)))";
  const accentBorder = "var(--ms-focus-border, var(--ms-brand, var(--borderColor-default)))";

  const span = timeline.endTimeCode - timeline.startTimeCode;
  const step = span / 120 || 0.01;
  const unit = timeline.timeCodesPerSecond === 1 ? "s" : "";

  return (
    <div
      className="usd-timeline-overlay"
      data-testid="usd-timeline-overlay"
      style={{
        position: "absolute",
        left: leftOffset,
        top: topOffset,
        zIndex: 12,
        width: 280,
        display: "flex",
        flexDirection: "column",
        gap: 6,
        padding: "8px 10px",
        borderRadius: 12,
        border: `1px solid ${border}`,
        background: bg,
        backdropFilter: "blur(14px)",
        color: textPrimary,
        fontSize: 12,
        boxShadow: "0 8px 24px rgba(0, 0, 0, 0.28)",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <span style={{ fontWeight: 600, fontSize: 12 }}>USD Animation ({timeline.animatedPrimPaths.length} prims)</span>
        <span style={{ fontFamily: "monospace", fontSize: 11, color: textMuted }}>
          {timeCode.toFixed(2)}
          {unit} / {timeline.endTimeCode.toFixed(2)}
          {unit}
        </span>
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <button
          type="button"
          onClick={() => setIsPlaying((p) => !p)}
          style={{
            border: `1px solid ${isPlaying ? accentBorder : border}`,
            borderRadius: 6,
            background: isPlaying ? accentBg : "transparent",
            color: textPrimary,
            padding: "3px 9px",
            fontSize: 11,
            fontWeight: 600,
            cursor: "pointer",
          }}
        >
          {isPlaying ? "Pause" : "Play"}
        </button>
        <input
          type="range"
          min={timeline.startTimeCode}
          max={timeline.endTimeCode}
          step={step}
          value={timeCode}
          onChange={(e) => {
            setIsPlaying(false);
            setTimeCode(Number(e.target.value));
          }}
          aria-label="OpenUSD timeSamples timeline"
          style={{ flex: 1, minWidth: 0 }}
        />
        <button
          type="button"
          onClick={() => {
            setIsPlaying(false);
            setTimeCode(timeline.startTimeCode);
          }}
          style={{
            background: "transparent",
            border: `1px solid ${border}`,
            borderRadius: 6,
            padding: "3px 7px",
            color: textMuted,
            fontSize: 11,
            cursor: "pointer",
          }}
        >
          Reset
        </button>
      </div>
    </div>
  );
};
