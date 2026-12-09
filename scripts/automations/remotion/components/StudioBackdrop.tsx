// SPDX-License-Identifier: AGPL-3.0-or-later

import React from "react";
import { AbsoluteFill, Img, useCurrentFrame, useVideoConfig } from "remotion";

export const OBSIDIAN_BG = "#09090b";
export const SANS_FONT_STACK = "'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
export const MONO_FONT_STACK = "'JetBrains Mono', 'SFMono-Regular', Consolas, monospace";

export function joinMediaUrl(baseUrl: string, relPath: string): string {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const cleanPath = relPath.replace(/^\/+/, "");
  return `${cleanBase}/${cleanPath}`;
}

export const ModelScriptMark: React.FC<{ size?: number; logoUrl: string; radius?: number }> = ({
  size = 76,
  logoUrl,
  radius = 12,
}) => (
  <Img
    src={logoUrl}
    style={{
      width: size,
      height: size,
      display: "block",
      borderRadius: radius,
      boxShadow: "0 20px 52px rgba(0, 0, 0, 0.65), 0 0 0 1px rgba(255, 255, 255, 0.14)",
    }}
  />
);

// Deterministic 96x96 monochrome film-grain tile generated once per worker (avoids per-frame 1080p SVG feTurbulence raster bottleneck)
const GRAIN_TILE_DATA_URL: string = (() => {
  if (typeof document === "undefined") {
    return "";
  }
  const size = 96;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) return "";
  const img = ctx.createImageData(size, size);
  let seed = 0x6d2b79f5;
  for (let i = 0; i < img.data.length; i += 4) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const v = (seed >>> 24) & 0xff;
    img.data[i] = v;
    img.data[i + 1] = v;
    img.data[i + 2] = v;
    img.data[i + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return canvas.toDataURL("image/png");
})();

/**
 * Lightweight tiled monochrome film grain (`96x96` jittered canvas texture) that
 * prevents 8-bit H.264 gradient banding and imparts subtle cinema texture at zero CPU cost.
 */
export const FilmGrainOverlay: React.FC<{ opacity?: number; idPrefix?: string }> = ({ opacity = 0.04 }) => {
  const frame = useCurrentFrame();
  const step = Math.floor(frame / 2);
  const offsetX = (step * 37) % 96;
  const offsetY = (step * 53) % 96;

  if (!GRAIN_TILE_DATA_URL) {
    return null;
  }

  return (
    <AbsoluteFill
      style={{
        pointerEvents: "none",
        opacity,
        mixBlendMode: "overlay",
        backgroundImage: `url(${GRAIN_TILE_DATA_URL})`,
        backgroundRepeat: "repeat",
        backgroundSize: "96px 96px",
        backgroundPosition: `${offsetX}px ${offsetY}px`,
      }}
    />
  );
};

export const LIGHT_BG = "#f1f5f9";

/**
 * Subtle Linear & Arc Browser-inspired aurora mesh gradient backdrop
 * with gentle breathing light pools and fine architectural dot matrix.
 */
export const LinearMeshBackdrop: React.FC<{ theme?: "dark" | "light" }> = ({ theme = "dark" }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const t = frame / Math.max(1, fps);
  const isLight = theme === "light";

  const cyanX = 26 + Math.sin(t * 0.35) * 6;
  const cyanY = 22 + Math.cos(t * 0.28) * 5;
  const indigoX = 76 + Math.cos(t * 0.31) * 6;
  const indigoY = 74 + Math.sin(t * 0.26) * 5;

  return (
    <AbsoluteFill
      style={{ backgroundColor: isLight ? LIGHT_BG : OBSIDIAN_BG, overflow: "hidden", pointerEvents: "none" }}
    >
      <AbsoluteFill
        style={{
          background: isLight
            ? [
                `radial-gradient(58% 54% at ${cyanX.toFixed(2)}% ${cyanY.toFixed(2)}%, rgba(56, 189, 248, 0.16) 0%, rgba(14, 165, 233, 0.05) 48%, transparent 78%)`,
                `radial-gradient(56% 54% at ${indigoX.toFixed(2)}% ${indigoY.toFixed(2)}%, rgba(99, 102, 241, 0.12) 0%, rgba(16, 185, 129, 0.04) 46%, transparent 78%)`,
                "radial-gradient(90% 90% at 50% 50%, rgba(255, 255, 255, 0.45) 0%, rgba(226, 232, 240, 0.85) 100%)",
              ].join(", ")
            : [
                `radial-gradient(58% 54% at ${cyanX.toFixed(2)}% ${cyanY.toFixed(2)}%, rgba(56, 189, 248, 0.13) 0%, rgba(14, 165, 233, 0.04) 48%, transparent 78%)`,
                `radial-gradient(56% 54% at ${indigoX.toFixed(2)}% ${indigoY.toFixed(2)}%, rgba(99, 102, 241, 0.14) 0%, rgba(16, 185, 129, 0.05) 46%, transparent 78%)`,
                "radial-gradient(85% 85% at 50% 50%, rgba(24, 24, 27, 0.1) 0%, rgba(9, 9, 11, 0.88) 100%)",
              ].join(", "),
        }}
      />
      {/* Subtle 28px architectural grid hairline */}
      <AbsoluteFill
        style={{
          opacity: isLight ? 0.24 : 0.16,
          backgroundImage: isLight
            ? "radial-gradient(circle at 1px 1px, rgba(15, 23, 42, 0.16) 1px, transparent 0)"
            : "radial-gradient(circle at 1px 1px, rgba(255, 255, 255, 0.18) 1px, transparent 0)",
          backgroundSize: "28px 28px",
          maskImage: "radial-gradient(ellipse 75% 70% at 50% 48%, #000 25%, transparent 92%)",
          WebkitMaskImage: "radial-gradient(ellipse 75% 70% at 50% 48%, #000 25%, transparent 92%)",
        }}
      />
      <FilmGrainOverlay opacity={isLight ? 0.015 : 0.028} idPrefix="studio-bg-grain" />
    </AbsoluteFill>
  );
};
