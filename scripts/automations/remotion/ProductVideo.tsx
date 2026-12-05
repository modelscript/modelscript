// SPDX-License-Identifier: AGPL-3.0-or-later

import React from "react";
import {
  AbsoluteFill,
  Audio,
  Easing,
  Img,
  OffthreadVideo,
  Sequence,
  interpolate,
  spring,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";
import type {
  AudioClip,
  CameraKeyframe,
  InfoTile,
  ProductVideoProps,
  V1Clip,
  V2CalloutClip,
  V3CaptionClip,
} from "./types.js";

const DARK_BG = "#18181b";

function joinMediaUrl(baseUrl: string, relPath: string): string {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const cleanPath = relPath.replace(/^\/+/, "");
  return `${cleanBase}/${cleanPath}`;
}

function clampTransform(
  scale: number,
  focusX: number,
  focusY: number,
  width: number,
  height: number,
): { scale: number; tx: number; ty: number } {
  const safeScale = Math.max(1, scale);
  const idealTx = width / 2 - focusX * safeScale;
  const idealTy = height / 2 - focusY * safeScale;
  const tx = Math.min(0, Math.max(width * (1 - safeScale), idealTx));
  const ty = Math.min(0, Math.max(height * (1 - safeScale), idealTy));
  return { scale: safeScale, tx, ty };
}

function evaluateCamera(
  keyframes: CameraKeyframe[],
  frame: number,
  width: number,
  height: number,
): { scale: number; tx: number; ty: number } {
  const first = keyframes[0];
  const last = keyframes[keyframes.length - 1];
  if (!first || !last) {
    return { scale: 1, tx: 0, ty: 0 };
  }
  if (frame <= first.frame || keyframes.length === 1) {
    return clampTransform(first.scale, first.focusX, first.focusY, width, height);
  }
  if (frame >= last.frame) {
    return clampTransform(last.scale, last.focusX, last.focusY, width, height);
  }

  let prev = first;
  let next = last;
  for (let i = 0; i < keyframes.length - 1; i++) {
    const cur = keyframes[i];
    const nxt = keyframes[i + 1];
    if (cur && nxt && frame >= cur.frame && frame <= nxt.frame) {
      prev = cur;
      next = nxt;
      break;
    }
  }

  const span = Math.max(1, next.frame - prev.frame);
  const transitionFrames = Math.min(54, span);
  const transitionStart = prev.frame;
  const transitionEnd = prev.frame + transitionFrames;

  const progress =
    frame >= transitionEnd
      ? 1
      : interpolate(frame, [transitionStart, transitionEnd], [0, 1], {
          easing: Easing.inOut(Easing.cubic),
          extrapolateLeft: "clamp",
          extrapolateRight: "clamp",
        });

  const scale = prev.scale + (next.scale - prev.scale) * progress;
  const focusX = prev.focusX + (next.focusX - prev.focusX) * progress;
  const focusY = prev.focusY + (next.focusY - prev.focusY) * progress;
  return clampTransform(scale, focusX, focusY, width, height);
}

const ModelScriptLogo: React.FC<{ size?: number; logoUrl: string }> = ({ size = 132, logoUrl }) => (
  <Img
    src={logoUrl}
    style={{
      width: size,
      height: size,
      display: "block",
      borderRadius: 4,
      boxShadow: "0 24px 60px rgba(0, 0, 0, 0.65), 0 0 0 1px rgba(255, 255, 255, 0.08)",
    }}
  />
);

const InfoTilesRow: React.FC<{ tiles?: InfoTile[] | undefined; frame: number; fps: number; baseDelay?: number }> = ({
  tiles,
  frame,
  fps,
  baseDelay = 18,
}) => {
  if (!tiles || tiles.length === 0) return null;
  return (
    <div
      style={{
        position: "absolute",
        bottom: 40,
        left: 72,
        right: 72,
        display: "grid",
        gridTemplateColumns: `repeat(${Math.min(4, tiles.length)}, minmax(0, 1fr))`,
        gap: 18,
        pointerEvents: "none",
      }}
    >
      {tiles.slice(0, 4).map((tile, idx) => {
        const s = spring({
          frame: Math.max(0, frame - (baseDelay + idx * 5)),
          fps,
          config: { damping: 18, stiffness: 135, mass: 0.75 },
        });
        return (
          <div
            key={tile.title}
            style={{
              background: "rgba(24, 24, 27, 0.78)",
              backdropFilter: "blur(14px)",
              border: "1px solid rgba(255, 255, 255, 0.14)",
              borderTop: "2px solid rgba(56, 189, 248, 0.65)",
              borderRadius: 12,
              padding: "13px 18px",
              opacity: s,
              transform: `translateY(${(1 - s) * 14}px)`,
              boxShadow: "0 14px 36px rgba(0, 0, 0, 0.45)",
            }}
          >
            <div style={{ fontSize: 16.5, fontWeight: 700, color: "#f8fafc", letterSpacing: "-0.01em" }}>
              {tile.title}
            </div>
            {tile.subtitle ? (
              <div style={{ marginTop: 4, fontSize: 13.5, color: "#94a3b8", lineHeight: 1.3 }}>{tile.subtitle}</div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
};

const LogoIntroCard: React.FC<{
  subheadline: string;
  basmalaArabic?: string | undefined;
  basmalaEnglish?: string | undefined;
  bgVideoSrc?: string | undefined;
  infoTiles?: InfoTile[] | undefined;
  durationInFrames: number;
  logoUrl: string;
  mediaBaseUrl: string;
}> = ({
  subheadline,
  basmalaArabic,
  basmalaEnglish,
  bgVideoSrc,
  infoTiles,
  durationInFrames,
  logoUrl,
  mediaBaseUrl,
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const dur = Math.max(60, durationInFrames);
  const p1End = Math.round(dur * 0.16);
  const p2Start = p1End;
  const p2End = Math.round(dur * 0.38);
  const p3End = Math.round(dur * 0.72);
  const p4RetractEnd = Math.round(dur * 0.9);

  // Golden calligraphic write-on (RTL from 100% -> 0% clip-left) + pen tip tracking
  const basmalaOpacity = interpolate(frame, [0, 12, dur - 18, dur], [0, 1, 1, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const writeProgress = interpolate(frame, [6, 66], [0, 1], {
    easing: Easing.inOut(Easing.cubic),
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const clipLeftPct = (1 - writeProgress) * 100;
  const penOpacity = interpolate(frame, [4, 10, 62, 72], [0, 1, 1, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const englishOpacity = interpolate(frame, [26, 48], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  // Phase 1: square logo springs into center + expanding pulse ring
  const logoSpring = spring({
    frame,
    fps,
    config: { damping: 14, stiffness: 120, mass: 0.8 },
  });
  const logoEnterScale = interpolate(logoSpring, [0, 1], [0.68, 1]);
  const logoEnterOpacity = interpolate(frame, [0, Math.max(8, Math.round(p1End * 0.5))], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const ringScale = interpolate(frame, [2, p2Start + 12], [0.75, 2.15], {
    easing: Easing.out(Easing.cubic),
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const ringOpacity = interpolate(frame, [2, Math.round(p2Start * 0.6), p2Start + 12], [0, 0.55, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  // Phase 2 & 4: logo X glide left -> hold -> glide back to center
  const slideOut = interpolate(frame, [p2Start, p2End], [0, 1], {
    easing: Easing.out(Easing.cubic),
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const slideBack = interpolate(frame, [p3End, p4RetractEnd], [0, 1], {
    easing: Easing.inOut(Easing.cubic),
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const expandFactor = Math.max(0, slideOut - slideBack);

  const logoSize = 132;
  const wordmarkWidth = 530;
  const logoShiftX = -255 * expandFactor;
  const wordmarkTranslatePct = -102 * (1 - expandFactor);
  const wordmarkOpacity = interpolate(expandFactor, [0, 0.18, 1], [0, 1, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  // Specular metallic sheen sweeping across "ModelScript" during hold
  const sheenPos = interpolate(frame, [p2End - 6, p3End - 10], [-30, 130], {
    easing: Easing.inOut(Easing.quad),
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  // Subtitle fade in/out during hold
  const subOpacity = interpolate(frame, [p2End - 4, p2End + 14, p3End - 12, p3End], [0, 1, 1, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const subY = interpolate(frame, [p2End - 4, p2End + 14], [14, 0], {
    easing: Easing.out(Easing.cubic),
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  // Phase 4 final exit zoom-through dissolve
  const exitZoom = interpolate(frame, [p4RetractEnd, dur], [1, 1.14], {
    easing: Easing.in(Easing.cubic),
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const exitOpacity = interpolate(frame, [p4RetractEnd + 2, dur], [1, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  const bgScale = interpolate(frame, [0, dur], [1.0, 1.06], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const glowBreath = 0.85 + 0.15 * Math.sin((frame / fps) * 2.2);

  return (
    <AbsoluteFill
      style={{
        backgroundColor: DARK_BG,
        justifyContent: "center",
        alignItems: "center",
        fontFamily: "Inter, system-ui, -apple-system, Segoe UI, sans-serif",
        overflow: "hidden",
        opacity: exitOpacity,
      }}
    >
      {bgVideoSrc ? (
        <AbsoluteFill style={{ pointerEvents: "none", transform: `scale(${bgScale})` }}>
          <OffthreadVideo
            src={joinMediaUrl(mediaBaseUrl, bgVideoSrc)}
            muted
            style={{
              width: "100%",
              height: "100%",
              objectFit: "cover",
              opacity: 0.24,
              filter: "brightness(0.55) contrast(1.18) saturate(0.85)",
            }}
          />
          <div
            style={{
              position: "absolute",
              inset: 0,
              background:
                "radial-gradient(circle at 50% 48%, rgba(24, 24, 27, 0.25) 0%, rgba(24, 24, 27, 0.82) 72%, rgba(24, 24, 27, 0.96) 100%)",
            }}
          />
        </AbsoluteFill>
      ) : null}

      {/* Subtle ambient radial aura */}
      <div
        style={{
          position: "absolute",
          inset: 0,
          background:
            "radial-gradient(circle at 46% 48%, rgba(34, 211, 238, 0.12) 0%, rgba(99, 102, 241, 0.08) 28%, rgba(24, 24, 27, 0) 64%)",
          opacity: glowBreath,
          pointerEvents: "none",
        }}
      />

      {/* Basmala at top center: golden pen write-on Arabic + width-matched English */}
      {basmalaArabic || basmalaEnglish ? (
        <div
          style={{
            position: "absolute",
            top: 48,
            left: 0,
            right: 0,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            opacity: basmalaOpacity,
            pointerEvents: "none",
          }}
        >
          {basmalaArabic ? (
            <div style={{ position: "relative", width: 640, textAlign: "center" }}>
              <div
                dir="rtl"
                style={{
                  fontSize: 40,
                  fontWeight: 700,
                  color: "#fef3c7",
                  lineHeight: 1.45,
                  fontFamily: "'Noto Naskh Arabic', 'Amiri', 'DejaVu Sans', serif",
                  textShadow:
                    "0 0 18px rgba(251, 191, 36, 0.62), 0 0 36px rgba(245, 158, 11, 0.35), 0 2px 10px rgba(0, 0, 0, 0.7)",
                  clipPath: `inset(0 0 0 ${clipLeftPct.toFixed(2)}%)`,
                }}
              >
                {basmalaArabic}
              </div>
              {/* Glowing golden calligraphic pen tip */}
              <div
                style={{
                  position: "absolute",
                  top: "50%",
                  left: `${clipLeftPct.toFixed(2)}%`,
                  width: 18,
                  height: 18,
                  marginLeft: -9,
                  marginTop: -9,
                  borderRadius: 999,
                  opacity: penOpacity,
                  background:
                    "radial-gradient(circle, #ffffff 0%, #fde047 38%, rgba(245, 158, 11, 0.55) 70%, transparent 100%)",
                  boxShadow: "0 0 22px 6px rgba(251, 191, 36, 0.85), 0 0 42px 12px rgba(245, 158, 11, 0.4)",
                }}
              />
            </div>
          ) : null}
          {basmalaEnglish ? (
            <div
              style={{
                marginTop: 6,
                width: 640,
                textAlign: "center",
                fontSize: 19,
                fontWeight: 500,
                letterSpacing: "0.025em",
                color: "#fde68a",
                opacity: englishOpacity,
                textShadow: "0 0 14px rgba(245, 158, 11, 0.28), 0 2px 8px rgba(0, 0, 0, 0.65)",
              }}
            >
              {basmalaEnglish}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Main centered lockup container */}
      <div
        style={{
          position: "relative",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          transform: `scale(${logoEnterScale * exitZoom}) translateY(-18px)`,
          opacity: logoEnterOpacity,
        }}
      >
        <div
          style={{
            position: "relative",
            width: logoSize,
            height: logoSize,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          {/* Expanding pulse ring on initial logo reveal */}
          <div
            style={{
              position: "absolute",
              width: logoSize,
              height: logoSize,
              borderRadius: 6,
              border: "2px solid rgba(226, 232, 240, 0.55)",
              transform: `translateX(${logoShiftX}px) scale(${ringScale})`,
              opacity: ringOpacity,
              pointerEvents: "none",
            }}
          />

          {/* Wordmark clip mask anchored right at the right edge of the moving square logo */}
          <div
            style={{
              position: "absolute",
              left: logoSize + logoShiftX + 26,
              top: 0,
              height: logoSize,
              width: wordmarkWidth,
              overflow: "hidden",
              display: "flex",
              alignItems: "center",
              pointerEvents: "none",
            }}
          >
            <div
              style={{
                position: "relative",
                transform: `translateX(${wordmarkTranslatePct}%)`,
                opacity: wordmarkOpacity,
                fontSize: 82,
                fontWeight: 800,
                letterSpacing: "-0.035em",
                lineHeight: 1,
                color: "#f8fafc",
                whiteSpace: "nowrap",
                paddingRight: 16,
              }}
            >
              <span>ModelScript</span>
              {/* Specular light-sweep sheen */}
              <span
                aria-hidden="true"
                style={{
                  position: "absolute",
                  inset: 0,
                  backgroundImage: `linear-gradient(108deg, transparent ${sheenPos - 18}%, rgba(56, 189, 248, 0.85) ${sheenPos}%, rgba(255, 255, 255, 0.95) ${sheenPos + 4}%, transparent ${sheenPos + 20}%)`,
                  WebkitBackgroundClip: "text",
                  backgroundClip: "text",
                  color: "transparent",
                  pointerEvents: "none",
                }}
              >
                ModelScript
              </span>
            </div>
          </div>

          {/* Square ModelScript Logo (sits above mask edge so text slides cleanly out from under it) */}
          <div
            style={{
              position: "relative",
              zIndex: 2,
              transform: `translateX(${logoShiftX}px)`,
            }}
          >
            <ModelScriptLogo size={logoSize} logoUrl={logoUrl} />
          </div>
        </div>

        {subheadline ? (
          <div
            style={{
              marginTop: 34,
              fontSize: 27,
              fontWeight: 500,
              letterSpacing: "0.02em",
              color: "#d4d4d8",
              opacity: subOpacity,
              transform: `translateY(${subY}px)`,
              textAlign: "center",
              textShadow: "0 4px 16px rgba(0, 0, 0, 0.65)",
            }}
          >
            {subheadline}
          </div>
        ) : null}
      </div>

      {/* Bottom feature highlight tiles */}
      <InfoTilesRow tiles={infoTiles} frame={frame} fps={fps} baseDelay={18} />
    </AbsoluteFill>
  );
};

const BrollCut: React.FC<{
  src: string;
  kicker?: string | undefined;
  headline: string;
  subheadline?: string | undefined;
  durationInFrames: number;
  mediaBaseUrl: string;
}> = ({ src, kicker, headline, subheadline, durationInFrames, mediaBaseUrl }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const dur = Math.max(12, durationInFrames);
  const fade = interpolate(frame, [0, 8, Math.max(9, dur - 8), dur], [0, 1, 1, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const kenBurnsScale = interpolate(frame, [0, dur], [1.0, 1.07], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const textSpring = spring({
    frame,
    fps,
    config: { damping: 18, stiffness: 150, mass: 0.75 },
  });

  return (
    <AbsoluteFill style={{ backgroundColor: DARK_BG, overflow: "hidden", opacity: fade }}>
      <AbsoluteFill
        style={{
          transform: `scale(${kenBurnsScale})`,
          filter: "brightness(0.54) contrast(1.16) saturate(0.84)",
        }}
      >
        <OffthreadVideo
          src={joinMediaUrl(mediaBaseUrl, src)}
          muted
          style={{ width: "100%", height: "100%", objectFit: "cover" }}
        />
      </AbsoluteFill>
      {/* Radial + bottom studio vignette */}
      <AbsoluteFill
        style={{
          background:
            "radial-gradient(circle at 50% 48%, rgba(24, 24, 27, 0.16) 0%, rgba(24, 24, 27, 0.72) 72%, rgba(24, 24, 27, 0.92) 100%)",
          pointerEvents: "none",
        }}
      />
      <AbsoluteFill
        style={{
          justifyContent: "center",
          alignItems: "center",
          padding: "0 120px",
          fontFamily: "Inter, system-ui, -apple-system, Segoe UI, sans-serif",
          transform: `translateY(${(1 - textSpring) * 18}px)`,
          opacity: textSpring,
        }}
      >
        <div style={{ textAlign: "center", maxWidth: 1280 }}>
          {kicker ? (
            <div
              style={{
                fontSize: 18,
                fontWeight: 700,
                letterSpacing: "0.18em",
                textTransform: "uppercase",
                color: "#38bdf8",
                marginBottom: 14,
                textShadow: "0 4px 18px rgba(0, 0, 0, 0.75)",
              }}
            >
              {kicker}
            </div>
          ) : null}
          <div
            style={{
              fontSize: 64,
              fontWeight: 800,
              letterSpacing: "-0.03em",
              lineHeight: 1.1,
              color: "#f8fafc",
              textShadow: "0 10px 32px rgba(0, 0, 0, 0.75)",
            }}
          >
            {headline}
          </div>
          {subheadline ? (
            <div
              style={{
                marginTop: 14,
                fontSize: 25,
                fontWeight: 500,
                color: "#cbd5e1",
                textShadow: "0 4px 18px rgba(0, 0, 0, 0.75)",
              }}
            >
              {subheadline}
            </div>
          ) : null}
        </div>
      </AbsoluteFill>
    </AbsoluteFill>
  );
};

const ExplainerCard: React.FC<{
  template: string;
  headline: string;
  subheadline: string;
  durationInFrames: number;
  bgVideoSrc?: string | undefined;
  mediaBaseUrl: string;
}> = ({ template, headline, subheadline, durationInFrames, bgVideoSrc, mediaBaseUrl }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const enter = spring({
    frame,
    fps,
    config: { damping: 18, stiffness: 120, mass: 0.85 },
  });
  const fadeOut = interpolate(frame, [Math.max(0, durationInFrames - 14), durationInFrames], [1, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  const zonotopeRows = [
    { method: "Zonotopes", status: "✓ Proven safe", metric: "min 0.294 m", time: "4.02 ms", safe: true },
    { method: "Octagon DBM", status: "✓ Proven safe", metric: "±Δφ₁±Δφ₂ ≤ c", time: "1.12 ms", safe: true },
    { method: "Zonotope-DAE", status: "✓ Proven safe", metric: "x(t) ≤ 1.05", time: "4.98 ms", safe: true },
    { method: "Intervals", status: "✗ False alarm", metric: "-1.295 m (0.36s)", time: "0.21 ms", safe: false },
  ];

  const pipelineStages = [
    { step: "1. WASM GLR Parser", sub: "SoA CST in shared linear memory · no Tree-sitter", color: "#38bdf8" },
    { step: "2. Pantelides Index-3 → 1", sub: "Dummy derivatives recover λ for MultiBody loops", color: "#22d3ee" },
    { step: "3. BLT + Tearing + Sparse LU", sub: "Tarjan SCC blocks & Gilbert–Peierls CSC LU", color: "#818cf8" },
    { step: "4. Dual & Adjoint Autodiff", sub: "Forward dual Newton + graph-colored BDF", color: "#34d399" },
  ];

  const tggNodes = [
    { label: "SysML v2", sub: "Requirements", color: "#38bdf8" },
    { label: "Modelica", sub: "MultiBody DAE", color: "#22d3ee" },
    { label: "PSS/E & PSCAD", sub: "Grid & EMT", color: "#818cf8" },
    { label: "C / Fortran", sub: "Abstract Interp.", color: "#a78bfa" },
    { label: "KiCad / STEP", sub: "ECAD & Geometry", color: "#34d399" },
  ];

  return (
    <AbsoluteFill
      style={{
        backgroundColor: DARK_BG,
        justifyContent: "center",
        alignItems: "center",
        fontFamily: "Inter, system-ui, -apple-system, Segoe UI, sans-serif",
        opacity: enter * fadeOut,
        padding: "0 110px",
      }}
    >
      {bgVideoSrc ? (
        <AbsoluteFill style={{ pointerEvents: "none" }}>
          <OffthreadVideo
            src={joinMediaUrl(mediaBaseUrl, bgVideoSrc)}
            muted
            style={{
              width: "100%",
              height: "100%",
              objectFit: "cover",
              opacity: 0.11,
              filter: "grayscale(0.55) contrast(1.15) brightness(0.65)",
            }}
          />
        </AbsoluteFill>
      ) : null}
      <div
        style={{
          position: "absolute",
          inset: 0,
          background:
            "radial-gradient(circle at 22% 24%, rgba(34, 211, 238, 0.09) 0%, rgba(99, 102, 241, 0.07) 35%, rgba(24, 24, 27, 0) 70%)",
          pointerEvents: "none",
        }}
      />

      <div
        style={{
          position: "relative",
          width: "100%",
          maxWidth: 1460,
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          transform: `translateY(${(1 - enter) * 24}px)`,
        }}
      >
        <div
          style={{
            fontSize: 18,
            fontWeight: 700,
            letterSpacing: "0.14em",
            textTransform: "uppercase",
            color: "#38bdf8",
            marginBottom: 14,
          }}
        >
          {template === "zonotope"
            ? "Robot Arm Reachability & Abstract Interpretation"
            : template === "digital-thread"
              ? "Code-Native Digital Thread Architecture"
              : template === "compiler-pipeline"
                ? "WASM Systems Compiler Pipeline"
                : "Physical AI & RLVR Across Hundreds of Formats"}
        </div>

        <div
          style={{
            fontSize: 58,
            fontWeight: 800,
            letterSpacing: "-0.03em",
            color: "#f8fafc",
            textAlign: "center",
            lineHeight: 1.12,
            marginBottom: 14,
          }}
        >
          {headline}
        </div>

        <div
          style={{
            fontSize: 26,
            color: "#a1a1aa",
            textAlign: "center",
            maxWidth: 1120,
            lineHeight: 1.38,
            marginBottom: 42,
          }}
        >
          {subheadline}
        </div>

        {template === "zonotope" ? (
          <div style={{ display: "grid", gridTemplateColumns: "1.25fr 1fr", gap: 32, width: "100%" }}>
            <div
              style={{
                background: "rgba(39, 39, 42, 0.65)",
                border: "1px solid rgba(255, 255, 255, 0.12)",
                borderRadius: 18,
                padding: "24px 28px",
              }}
            >
              <div style={{ fontSize: 18, fontWeight: 700, color: "#e4e4e7", marginBottom: 16 }}>
                RoboticArmMultiBody.mo Reachability (101 steps · ±10% J/τ · Δt = 20 ms)
              </div>
              {zonotopeRows.map((row, idx) => {
                const rowFade = interpolate(frame, [10 + idx * 9, 22 + idx * 9], [0, 1], {
                  extrapolateLeft: "clamp",
                  extrapolateRight: "clamp",
                });
                return (
                  <div
                    key={row.method}
                    style={{
                      display: "grid",
                      gridTemplateColumns: "1.3fr 1.2fr 0.9fr 0.8fr",
                      alignItems: "center",
                      padding: "13px 16px",
                      marginBottom: 10,
                      borderRadius: 10,
                      opacity: rowFade,
                      background: row.safe ? "rgba(16, 185, 129, 0.1)" : "rgba(239, 68, 68, 0.12)",
                      border: `1px solid ${row.safe ? "rgba(52, 211, 153, 0.35)" : "rgba(248, 113, 113, 0.4)"}`,
                      fontSize: 20,
                    }}
                  >
                    <span style={{ fontWeight: 700, color: "#f8fafc" }}>{row.method}</span>
                    <span style={{ fontWeight: 600, color: row.safe ? "#34d399" : "#f87171" }}>{row.status}</span>
                    <span style={{ color: "#d4d4d8", fontFamily: "monospace" }}>{row.metric}</span>
                    <span style={{ color: "#94a3b8", textAlign: "right", fontFamily: "monospace" }}>{row.time}</span>
                  </div>
                );
              })}
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
              <div
                style={{
                  background: "rgba(39, 39, 42, 0.72)",
                  border: "1px solid rgba(56, 189, 248, 0.34)",
                  borderRadius: 18,
                  padding: "18px 22px",
                }}
              >
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    marginBottom: 10,
                  }}
                >
                  <span style={{ fontSize: 18, fontWeight: 700, color: "#38bdf8" }}>
                    Phase-Plane Reachability (εᵢ Correlation)
                  </span>
                  <span style={{ fontSize: 13, fontFamily: "monospace", color: "#94a3b8" }}>t = 0..7.0 s</span>
                </div>
                {(() => {
                  const prog = interpolate(frame, [10, Math.max(30, durationInFrames - 24)], [0, 1], {
                    extrapolateLeft: "clamp",
                    extrapolateRight: "clamp",
                  });
                  const intervalHalfW = 46 + prog * 116;
                  const intervalHalfH = 26 + prog * 54;
                  const cx = 195 + prog * 70;
                  const cy = 96 - Math.sin(prog * Math.PI * 0.85) * 14;
                  const theta = -0.48 + prog * 0.36;
                  const hw = 48 + prog * 18;
                  const hh = 18 + prog * 6;
                  const cosT = Math.cos(theta);
                  const sinT = Math.sin(theta);
                  const cornerPairs: readonly [number, number][] = [
                    [-hw, -hh * 0.55],
                    [0, -hh],
                    [hw, -hh * 0.45],
                    [hw * 0.92, hh * 0.55],
                    [0, hh],
                    [-hw * 0.92, hh * 0.45],
                  ];
                  const corners = cornerPairs
                    .map(
                      ([x, y]) => `${(cx + x * cosT - y * sinT).toFixed(1)},${(cy + x * sinT + y * cosT).toFixed(1)}`,
                    )
                    .join(" ");
                  const boxLeft = Math.max(12, cx - intervalHalfW);
                  const boxRight = Math.min(488, cx + intervalHalfW);
                  const boxTop = Math.max(8, cy - intervalHalfH);
                  const boxBottom = Math.min(168, cy + intervalHalfH);
                  return (
                    <svg viewBox="0 0 500 176" style={{ width: "100%", height: 158, display: "block" }}>
                      <defs>
                        <pattern id="zono-grid" width="25" height="25" patternUnits="userSpaceOnUse">
                          <path d="M 25 0 L 0 0 0 25" fill="none" stroke="rgba(255,255,255,0.06)" strokeWidth="1" />
                        </pattern>
                      </defs>
                      <rect x="0" y="0" width="500" height="176" rx="10" fill="rgba(24,24,27,0.75)" />
                      <rect x="0" y="0" width="500" height="176" rx="10" fill="url(#zono-grid)" />
                      <rect
                        x={boxLeft}
                        y={boxTop}
                        width={Math.max(4, boxRight - boxLeft)}
                        height={Math.max(4, boxBottom - boxTop)}
                        rx="4"
                        fill="rgba(239, 68, 68, 0.14)"
                        stroke="#f87171"
                        strokeWidth="2"
                        strokeDasharray="6 4"
                      />
                      <polygon points={corners} fill="rgba(52, 211, 153, 0.25)" stroke="#34d399" strokeWidth="2.5" />
                      <circle cx={cx} cy={cy} r="4.5" fill="#e2e8f0" />
                      <text x="16" y="24" fill="#fca5a5" fontSize="13" fontWeight="600">
                        Intervals: wrapping error blows up
                      </text>
                      <text x="16" y="164" fill="#6ee7b7" fontSize="13" fontWeight="600">
                        Zonotopes: εᵢ links keep set tight
                      </text>
                    </svg>
                  );
                })()}
              </div>
              <div
                style={{
                  background: "rgba(39, 39, 42, 0.65)",
                  border: "1px solid rgba(129, 140, 248, 0.35)",
                  borderRadius: 18,
                  padding: "20px 24px",
                }}
              >
                <div style={{ fontSize: 20, fontWeight: 700, color: "#a5b4fc", marginBottom: 8 }}>
                  Abstract Interpretation for Modelica &amp; C
                </div>
                <div style={{ fontSize: 18, color: "#d4d4d8", lineHeight: 1.44 }}>
                  Verifies not just acausal MultiBody equations, but imperative Modelica algorithms (M7801/M7804) and
                  embedded C firmware with Interval + Octagon DBM proofs.
                </div>
              </div>
            </div>
          </div>
        ) : null}

        {template === "digital-thread" ? (
          <div style={{ width: "100%", display: "flex", flexDirection: "column", alignItems: "center", gap: 18 }}>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                gap: 20,
                flexWrap: "wrap",
              }}
            >
              {tggNodes.map((node, idx) => {
                const nodeEnter = interpolate(frame, [8 + idx * 7, 22 + idx * 7], [0, 1], {
                  extrapolateLeft: "clamp",
                  extrapolateRight: "clamp",
                });
                return (
                  <div
                    key={node.label}
                    style={{
                      width: 245,
                      padding: "22px 20px",
                      borderRadius: 16,
                      background: "rgba(39, 39, 42, 0.72)",
                      border: `1.5px solid ${node.color}`,
                      textAlign: "center",
                      opacity: nodeEnter,
                      transform: `translateY(${(1 - nodeEnter) * 16}px)`,
                      boxShadow: "0 16px 36px rgba(0, 0, 0, 0.35)",
                    }}
                  >
                    <div style={{ fontSize: 24, fontWeight: 800, color: "#f8fafc" }}>{node.label}</div>
                    <div style={{ fontSize: 17, color: node.color, marginTop: 6, fontWeight: 600 }}>{node.sub}</div>
                  </div>
                );
              })}
            </div>
            {/* Animated bidirectional TGG correspondence rail */}
            {(() => {
              const tNorm = ((frame * 1.1) % 120) / 120;
              const fwdX = 110 + tNorm * 1080;
              const revX = 1190 - tNorm * 1080;
              const xs = [120, 385, 650, 915, 1180];
              return (
                <svg viewBox="0 0 1300 68" style={{ width: "100%", maxWidth: 1300, height: 64, display: "block" }}>
                  <defs>
                    <linearGradient id="tgg-rail-grad" x1="0%" y1="0%" x2="100%" y2="0%">
                      <stop offset="0%" stopColor="#38bdf8" stopOpacity="1" />
                      <stop offset="50%" stopColor="#818cf8" stopOpacity="1" />
                      <stop offset="100%" stopColor="#34d399" stopOpacity="1" />
                    </linearGradient>
                    <filter id="tgg-rail-glow" filterUnits="userSpaceOnUse" x="0" y="0" width="1300" height="68">
                      <feDropShadow dx="0" dy="0" stdDeviation="3.5" floodColor="#38bdf8" floodOpacity="0.65" />
                    </filter>
                  </defs>
                  {xs.map((x) => (
                    <line key={x} x1={x} y1={0} x2={x} y2={38} stroke="rgba(186,230,253,0.62)" strokeWidth="2.5" />
                  ))}
                  <rect
                    x="120"
                    y="36"
                    width="1060"
                    height="4"
                    rx="2"
                    fill="url(#tgg-rail-grad)"
                    filter="url(#tgg-rail-glow)"
                  />
                  {xs.map((x, idx) => (
                    <circle key={`node-${idx}`} cx={x} cy="38" r="6" fill={tggNodes[idx]?.color ?? "#38bdf8"} />
                  ))}
                  <circle cx={fwdX} cy="38" r="8" fill="#38bdf8" opacity="0.95" />
                  <circle cx={revX} cy="38" r="7" fill="#a78bfa" opacity="0.9" />
                  <text x="650" y="60" textAnchor="middle" fill="#94a3b8" fontSize="13" fontWeight="600">
                    ↔ Real-Time Bidirectional Correspondence Hyperedges ↔
                  </text>
                </svg>
              );
            })()}
            <div
              style={{
                padding: "20px 34px",
                borderRadius: 16,
                background: "rgba(34, 211, 238, 0.08)",
                border: "1px solid rgba(56, 189, 248, 0.36)",
                fontSize: 21,
                color: "#e2e8f0",
                textAlign: "center",
                maxWidth: 1180,
                lineHeight: 1.45,
              }}
            >
              <strong style={{ color: "#38bdf8" }}>Merkle Trees → TGGs → Nelson-Oppen:</strong> 64-bit CST hashes
              invalidate only edited subtrees, synchronizing cross-domain oracles live in Git—no passive PLM databases.
            </div>
          </div>
        ) : null}

        {template === "compiler-pipeline" ? (
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 22, width: "100%" }}>
            {pipelineStages.map((st, idx) => {
              const cardFade = interpolate(frame, [6 + idx * 9, 20 + idx * 9], [0, 1], {
                extrapolateLeft: "clamp",
                extrapolateRight: "clamp",
              });
              return (
                <div
                  key={st.step}
                  style={{
                    background: "rgba(39, 39, 42, 0.72)",
                    border: `1.5px solid ${st.color}`,
                    borderRadius: 16,
                    padding: "24px 28px",
                    opacity: cardFade,
                    transform: `translateY(${(1 - cardFade) * 14}px)`,
                  }}
                >
                  <div style={{ fontSize: 24, fontWeight: 800, color: st.color, marginBottom: 8 }}>{st.step}</div>
                  <div style={{ fontSize: 19, color: "#e4e4e7", lineHeight: 1.45 }}>{st.sub}</div>
                </div>
              );
            })}
          </div>
        ) : null}

        {template === "ai-mcp" ? (
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 28, width: "100%" }}>
            <div
              style={{
                background: "rgba(39, 39, 42, 0.72)",
                border: "1px solid rgba(56, 189, 248, 0.38)",
                borderRadius: 18,
                padding: "30px 32px",
              }}
            >
              <div style={{ fontSize: 26, fontWeight: 800, color: "#38bdf8", marginBottom: 14 }}>
                191 MCP Compiler Tools
              </div>
              <div style={{ fontSize: 20, color: "#e4e4e7", lineHeight: 1.5, marginBottom: 20 }}>
                Claude Code, Cursor, and Copilot parse, lint, simulate, and formally verify models through the exact
                same WASM engine—returning real diagnostics and SARIF reports before proposing edits.
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>
                {["Deterministic RLVR Rewards", "SARIF Counterexamples", "Hundreds of Formats"].map((badge, idx) => {
                  const pop = interpolate(frame, [12 + idx * 8, 24 + idx * 8], [0, 1], {
                    extrapolateLeft: "clamp",
                    extrapolateRight: "clamp",
                  });
                  return (
                    <span
                      key={badge}
                      style={{
                        opacity: pop,
                        transform: `translateY(${(1 - pop) * 8}px)`,
                        padding: "6px 14px",
                        borderRadius: 999,
                        fontSize: 15,
                        fontWeight: 600,
                        color: "#7dd3fc",
                        background: "rgba(56, 189, 248, 0.12)",
                        border: "1px solid rgba(56, 189, 248, 0.35)",
                      }}
                    >
                      {badge}
                    </span>
                  );
                })}
              </div>
            </div>
            <div
              style={{
                background: "rgba(39, 39, 42, 0.72)",
                border: "1px solid rgba(52, 211, 153, 0.38)",
                borderRadius: 18,
                padding: "30px 32px",
              }}
            >
              <div style={{ fontSize: 26, fontWeight: 800, color: "#34d399", marginBottom: 14 }}>
                Open Source + Air-Gapped Enterprise
              </div>
              <div style={{ fontSize: 20, color: "#e4e4e7", lineHeight: 1.5, marginBottom: 20 }}>
                AGPL-3.0 open-source core in the browser &amp; CLI, scaling to offline Docker/Kubernetes appliances with
                Ed25519 licenses, OSCAL/FDA evidence packs, and 100k-case Slurm sweeps.
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>
                {["AGPL-3.0 Core", "Ed25519 Air-Gapped", "100k Slurm Sweeps"].map((badge, idx) => {
                  const pop = interpolate(frame, [20 + idx * 8, 32 + idx * 8], [0, 1], {
                    extrapolateLeft: "clamp",
                    extrapolateRight: "clamp",
                  });
                  return (
                    <span
                      key={badge}
                      style={{
                        opacity: pop,
                        transform: `translateY(${(1 - pop) * 8}px)`,
                        padding: "6px 14px",
                        borderRadius: 999,
                        fontSize: 15,
                        fontWeight: 600,
                        color: "#6ee7b7",
                        background: "rgba(52, 211, 153, 0.12)",
                        border: "1px solid rgba(52, 211, 153, 0.35)",
                      }}
                    >
                      {badge}
                    </span>
                  );
                })}
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </AbsoluteFill>
  );
};

const OutroCard: React.FC<{
  headline: string;
  cta: string;
  bgVideoSrc?: string | undefined;
  infoTiles?: InfoTile[] | undefined;
  durationInFrames: number;
  logoUrl: string;
  mediaBaseUrl: string;
}> = ({ headline, cta, bgVideoSrc, infoTiles, durationInFrames, logoUrl, mediaBaseUrl }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const enter = spring({
    frame,
    fps,
    config: { damping: 16, stiffness: 110, mass: 0.85 },
  });
  const fadeOut = interpolate(frame, [Math.max(0, durationInFrames - 18), durationInFrames], [1, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const bgScale = interpolate(frame, [0, Math.max(30, durationInFrames)], [1.0, 1.06], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  return (
    <AbsoluteFill
      style={{
        backgroundColor: DARK_BG,
        justifyContent: "center",
        alignItems: "center",
        fontFamily: "Inter, system-ui, -apple-system, Segoe UI, sans-serif",
        opacity: fadeOut,
        overflow: "hidden",
      }}
    >
      {bgVideoSrc ? (
        <AbsoluteFill style={{ pointerEvents: "none", transform: `scale(${bgScale})` }}>
          <OffthreadVideo
            src={joinMediaUrl(mediaBaseUrl, bgVideoSrc)}
            muted
            style={{
              width: "100%",
              height: "100%",
              objectFit: "cover",
              opacity: 0.24,
              filter: "brightness(0.55) contrast(1.18) saturate(0.85)",
            }}
          />
          <div
            style={{
              position: "absolute",
              inset: 0,
              background:
                "radial-gradient(circle at 50% 42%, rgba(24, 24, 27, 0.25) 0%, rgba(24, 24, 27, 0.82) 72%, rgba(24, 24, 27, 0.96) 100%)",
            }}
          />
        </AbsoluteFill>
      ) : null}
      <div
        style={{
          position: "absolute",
          inset: 0,
          background:
            "radial-gradient(circle at 50% 42%, rgba(34, 211, 238, 0.1) 0%, rgba(99, 102, 241, 0.08) 30%, rgba(24, 24, 27, 0) 65%)",
          pointerEvents: "none",
        }}
      />
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          textAlign: "center",
          maxWidth: 1360,
          padding: "0 64px",
          transform: `translateY(${(1 - enter) * 24 - 28}px) scale(${0.95 + 0.05 * enter})`,
          opacity: enter,
        }}
      >
        <div style={{ marginBottom: 30 }}>
          <ModelScriptLogo size={88} logoUrl={logoUrl} />
        </div>
        <div
          style={{
            fontSize: 66,
            fontWeight: 800,
            letterSpacing: "-0.03em",
            lineHeight: 1.12,
            color: "#f8fafc",
            textWrap: "balance",
            marginBottom: 24,
          }}
        >
          {headline}
        </div>
        <div
          style={{
            fontSize: 34,
            fontWeight: 600,
            padding: "12px 34px",
            borderRadius: 999,
            background: "linear-gradient(135deg, rgba(34, 211, 238, 0.16) 0%, rgba(99, 102, 241, 0.2) 100%)",
            border: "1px solid rgba(56, 189, 248, 0.45)",
            color: "#e0f2fe",
            boxShadow: "0 14px 36px rgba(0, 0, 0, 0.4)",
          }}
        >
          {cta}
        </div>
      </div>

      {/* Bottom feature highlight tiles */}
      <InfoTilesRow tiles={infoTiles} frame={frame} fps={fps} baseDelay={10} />
    </AbsoluteFill>
  );
};

const CATALOG_PARTS = [
  { name: "ServoDrive3DOF", tag: "Modelica · MSL", color: "#38bdf8" },
  { name: "Retro64_PCB", tag: "KiCad · ECAD", color: "#34d399" },
  { name: "GridBESS_400kV", tag: "PSS/E · EMT", color: "#818cf8" },
  { name: "PidCascadeLoop", tag: "Control · Block", color: "#22d3ee" },
  { name: "SiC_MOSFET_1200V", tag: "SPICE · Power", color: "#a78bfa" },
  { name: "ZonotopeGuard", tag: "Verify · Formal", color: "#38bdf8" },
  { name: "SysML_Contract", tag: "SysML v2 · KerML", color: "#60a5fa" },
  { name: "PlanetaryGear", tag: "MultiBody · 3D", color: "#34d399" },
  { name: "MovSurgeArrester", tag: "PSCAD · IEEE", color: "#818cf8" },
  { name: "IdealOpAmp", tag: "Analog · Pkg", color: "#22d3ee" },
  { name: "PropValveCtrl", tag: "Hydraulics · Pkg", color: "#a78bfa" },
  { name: "StepperAxis", tag: "Actuator · CAD", color: "#38bdf8" },
];

const CatalogGridBackdrop: React.FC<{ frame: number }> = ({ frame }) => {
  const scrollY = (frame * 2.4) % 420;
  return (
    <AbsoluteFill style={{ overflow: "hidden", pointerEvents: "none", opacity: 0.42 }}>
      <div
        style={{
          position: "absolute",
          inset: -260,
          transform: `perspective(1100px) rotateX(22deg) rotateZ(-7deg) translateY(-${scrollY}px)`,
          display: "grid",
          gridTemplateColumns: "repeat(4, 1fr)",
          gap: 18,
          padding: 40,
        }}
      >
        {[...CATALOG_PARTS, ...CATALOG_PARTS, ...CATALOG_PARTS].map((part, idx) => (
          <div
            key={`${part.name}-${idx}`}
            style={{
              background: "rgba(24, 24, 27, 0.84)",
              border: `1px solid ${part.color}44`,
              borderRadius: 12,
              padding: "16px 18px",
              boxShadow: "0 10px 28px rgba(0, 0, 0, 0.4)",
            }}
          >
            <div style={{ fontSize: 12, fontWeight: 700, color: part.color, letterSpacing: "0.08em" }}>{part.tag}</div>
            <div style={{ marginTop: 6, fontSize: 18, fontWeight: 700, color: "#e4e4e7" }}>{part.name}</div>
            <div style={{ marginTop: 4, fontSize: 12, color: "#71717a" }}>Ed25519 Signed · @modelscript</div>
          </div>
        ))}
      </div>
      <div
        style={{
          position: "absolute",
          inset: 0,
          background:
            "radial-gradient(circle at 50% 50%, rgba(24, 24, 27, 0.15) 0%, rgba(24, 24, 27, 0.85) 75%, rgba(24, 24, 27, 0.96) 100%)",
        }}
      />
    </AbsoluteFill>
  );
};

const StudioSidebar: React.FC<{ clip: V2CalloutClip }> = ({ clip }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const duration = Math.max(1, clip.endFrame - clip.startFrame);

  const enter = spring({
    frame,
    fps,
    config: { damping: 18, stiffness: 135, mass: 0.78 },
  });
  const exit = interpolate(frame, [Math.max(0, duration - 10), duration], [1, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  const bullets = clip.bullets ?? [];

  return (
    <div
      style={{
        position: "absolute",
        right: 44,
        top: 110,
        width: 500,
        height: 729,
        display: "flex",
        flexDirection: "column",
        justifyContent: "center",
        padding: "36px 34px",
        borderRadius: 18,
        background: "linear-gradient(160deg, rgba(30, 30, 36, 0.88) 0%, rgba(20, 20, 24, 0.92) 100%)",
        backdropFilter: "blur(18px)",
        border: "1px solid rgba(255, 255, 255, 0.14)",
        boxShadow: "0 28px 72px rgba(0, 0, 0, 0.56), inset 0 1px 0 rgba(255, 255, 255, 0.18)",
        fontFamily: "Inter, system-ui, -apple-system, Segoe UI, sans-serif",
        opacity: enter * exit,
        transform: `translateX(${(1 - enter) * 28}px)`,
      }}
    >
      {clip.kicker ? (
        <div
          style={{
            alignSelf: "flex-start",
            padding: "5px 12px",
            borderRadius: 999,
            background: "rgba(56, 189, 248, 0.14)",
            border: "1px solid rgba(56, 189, 248, 0.42)",
            fontSize: 13,
            fontWeight: 700,
            letterSpacing: "0.12em",
            textTransform: "uppercase",
            color: "#38bdf8",
            marginBottom: 18,
          }}
        >
          {clip.kicker}
        </div>
      ) : null}

      <div
        style={{
          fontSize: 34,
          fontWeight: 800,
          letterSpacing: "-0.025em",
          lineHeight: 1.18,
          color: "#f8fafc",
          marginBottom: 10,
        }}
      >
        {clip.title}
      </div>

      {clip.subtitle ? (
        <div style={{ fontSize: 17, fontWeight: 500, color: "#94a3b8", lineHeight: 1.4, marginBottom: 24 }}>
          {clip.subtitle}
        </div>
      ) : null}

      <div
        style={{
          height: 1,
          width: "100%",
          background: "linear-gradient(90deg, rgba(56, 189, 248, 0.5), rgba(255, 255, 255, 0.08))",
          marginBottom: 26,
        }}
      />

      <div style={{ display: "flex", flexDirection: "column", gap: 22 }}>
        {bullets.map((line, idx) => {
          const bEnter = spring({
            frame: Math.max(0, frame - (8 + idx * 8)),
            fps,
            config: { damping: 19, stiffness: 140, mass: 0.72 },
          });
          return (
            <div
              key={`${clip.id}-b-${idx}`}
              style={{
                display: "flex",
                alignItems: "flex-start",
                gap: 14,
                opacity: bEnter,
                transform: `translateY(${(1 - bEnter) * 12}px)`,
              }}
            >
              <div
                style={{
                  marginTop: 7,
                  width: 9,
                  height: 9,
                  borderRadius: 999,
                  flexShrink: 0,
                  backgroundColor: idx === 0 ? "#38bdf8" : idx === 1 ? "#22d3ee" : "#34d399",
                  boxShadow: "0 0 12px rgba(56, 189, 248, 0.8)",
                }}
              />
              <div style={{ fontSize: 20, fontWeight: 500, color: "#e4e4e7", lineHeight: 1.45 }}>{line}</div>
            </div>
          );
        })}
      </div>
    </div>
  );
};

const CalloutOverlay: React.FC<{ clip: V2CalloutClip }> = ({ clip }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const duration = Math.max(1, clip.endFrame - clip.startFrame);

  const enter = spring({
    frame,
    fps,
    config: { damping: 20, stiffness: 150, mass: 0.7 },
  });
  const exit = interpolate(frame, [Math.max(0, duration - 12), duration], [1, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  // Positioned cleanly in lower-left safe zone above captions so the top toolbar is never occluded.
  const slideX = (1 - enter) * -32;

  return (
    <div
      style={{
        position: "absolute",
        bottom: 108,
        left: 44,
        opacity: enter * exit,
        transform: `translateX(${slideX}px)`,
        background: "rgba(24, 24, 27, 0.88)",
        backdropFilter: "blur(14px)",
        border: "1px solid rgba(56, 189, 248, 0.4)",
        borderRadius: 12,
        padding: "12px 20px",
        boxShadow: "0 16px 36px rgba(0, 0, 0, 0.48)",
        fontFamily: "Inter, system-ui, -apple-system, Segoe UI, sans-serif",
        minWidth: 260,
        maxWidth: 460,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 9 }}>
        <div
          style={{
            width: 8,
            height: 8,
            borderRadius: 999,
            backgroundColor: "#22d3ee",
            boxShadow: "0 0 10px rgba(34, 211, 238, 0.85)",
            flexShrink: 0,
          }}
        />
        <div
          style={{
            fontSize: 20,
            fontWeight: 700,
            color: "#f8fafc",
            lineHeight: 1.2,
          }}
        >
          {clip.title}
        </div>
      </div>
      {clip.subtitle ? (
        <div
          style={{
            marginTop: 4,
            paddingLeft: 17,
            fontSize: 15,
            fontWeight: 400,
            color: "#a1a1aa",
            lineHeight: 1.3,
          }}
        >
          {clip.subtitle}
        </div>
      ) : null}
    </div>
  );
};

const CaptionBar: React.FC<{ clip: V3CaptionClip }> = ({ clip }) => {
  const frame = useCurrentFrame();
  const duration = Math.max(1, clip.endFrame - clip.startFrame);
  const opacity = interpolate(frame, [0, 8, Math.max(9, duration - 10), duration], [0, 1, 1, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  return (
    <div
      style={{
        position: "absolute",
        bottom: 0,
        left: 0,
        right: 0,
        height: 112,
        background: "linear-gradient(to top, rgba(24, 24, 27, 0.92) 0%, rgba(24, 24, 27, 0.45) 60%, transparent 100%)",
        display: "flex",
        alignItems: "flex-end",
        justifyContent: "center",
        padding: "0 96px 24px",
        opacity,
        pointerEvents: "none",
      }}
    >
      <div
        style={{
          background: "rgba(24, 24, 27, 0.88)",
          backdropFilter: "blur(12px)",
          border: "1px solid rgba(255, 255, 255, 0.14)",
          borderRadius: 12,
          padding: "11px 24px",
          fontFamily: "Inter, system-ui, -apple-system, Segoe UI, sans-serif",
          fontSize: 22,
          fontWeight: 500,
          color: "#f8fafc",
          textAlign: "center",
          lineHeight: 1.35,
          maxWidth: 1320,
          boxShadow: "0 14px 36px rgba(0, 0, 0, 0.46)",
        }}
      >
        {clip.text}
      </div>
    </div>
  );
};

const VideoLayer: React.FC<{
  v1Clips: V1Clip[];
  v2Clips: V2CalloutClip[];
  cameraKeyframes: CameraKeyframe[];
  mediaBaseUrl: string;
  logoUrl: string;
}> = ({ v1Clips, v2Clips, cameraKeyframes, mediaBaseUrl, logoUrl }) => {
  const frame = useCurrentFrame();
  const { width, height } = useVideoConfig();
  const cam = evaluateCamera(cameraKeyframes, frame, width, height);

  const videoClips = v1Clips.filter((c) => c.kind === "video");
  const firstVideoStart = videoClips[0]?.timelineStartFrame ?? 0;
  const lastVideoEnd = videoClips[videoClips.length - 1]?.timelineEndFrame ?? 0;

  const studioScenes = v2Clips.filter((v) => v.bullets && v.bullets.length > 0);
  const useStudioWindow = studioScenes.length > 0;
  const winW = 1296;
  const winH = 729;
  const winLeft = 44;
  const winTop = 110;

  const frameBlend = interpolate(cam.scale, [1.0, 1.06], [1, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const frameRadius = Math.round(12 * frameBlend);

  return (
    <AbsoluteFill style={{ backgroundColor: DARK_BG, overflow: "hidden" }}>
      {/* Ambient studio B-roll & 3D parts grid rendered per studio scene behind the 70% rounded window */}
      {useStudioWindow
        ? studioScenes.map((sc) => {
            const nextV2 = v2Clips.find((n) => n.startFrame > sc.startFrame);
            const spanEnd = Math.min(lastVideoEnd, nextV2 ? nextV2.startFrame : sc.endFrame + 24);
            const spanDur = Math.max(1, spanEnd - sc.startFrame);
            const activeHere = frame >= sc.startFrame && frame < spanEnd;
            return (
              <Sequence key={`bg-${sc.id}`} from={sc.startFrame} durationInFrames={spanDur}>
                <AbsoluteFill style={{ pointerEvents: "none" }}>
                  {sc.bgVideoSrc ? (
                    <OffthreadVideo
                      src={joinMediaUrl(mediaBaseUrl, sc.bgVideoSrc)}
                      muted
                      style={{
                        width: "100%",
                        height: "100%",
                        objectFit: "cover",
                        opacity: 0.28,
                        filter: "brightness(0.45) contrast(1.15) saturate(0.85)",
                      }}
                    />
                  ) : null}
                  {sc.catalogGrid ? <CatalogGridBackdrop frame={activeHere ? frame - sc.startFrame : 0} /> : null}
                  <div
                    style={{
                      position: "absolute",
                      inset: 0,
                      background:
                        "radial-gradient(circle at 38% 45%, rgba(24, 24, 27, 0.28) 0%, rgba(24, 24, 27, 0.8) 78%, rgba(24, 24, 27, 0.94) 100%)",
                    }}
                  />
                </AbsoluteFill>
              </Sequence>
            );
          })
        : null}

      {v1Clips.map((clip) => {
        const duration = Math.max(1, clip.timelineEndFrame - clip.timelineStartFrame);
        if (clip.kind === "intro-card") {
          return (
            <Sequence key={clip.id} from={clip.timelineStartFrame} durationInFrames={duration}>
              <LogoIntroCard
                subheadline={clip.subheadline ?? ""}
                basmalaArabic={clip.basmalaArabic}
                basmalaEnglish={clip.basmalaEnglish}
                bgVideoSrc={clip.bgVideoSrc}
                infoTiles={clip.infoTiles}
                durationInFrames={duration}
                logoUrl={logoUrl}
                mediaBaseUrl={mediaBaseUrl}
              />
            </Sequence>
          );
        }
        if (clip.kind === "broll" && clip.src) {
          return (
            <Sequence key={clip.id} from={clip.timelineStartFrame} durationInFrames={duration}>
              <BrollCut
                src={clip.src}
                kicker={clip.kicker}
                headline={clip.headline ?? ""}
                subheadline={clip.subheadline}
                durationInFrames={duration}
                mediaBaseUrl={mediaBaseUrl}
              />
            </Sequence>
          );
        }
        if (clip.kind === "explainer-card") {
          return (
            <Sequence key={clip.id} from={clip.timelineStartFrame} durationInFrames={duration}>
              <ExplainerCard
                template={clip.template ?? "zonotope"}
                headline={clip.headline ?? ""}
                subheadline={clip.subheadline ?? ""}
                durationInFrames={duration}
                bgVideoSrc={clip.bgVideoSrc}
                mediaBaseUrl={mediaBaseUrl}
              />
            </Sequence>
          );
        }
        if (clip.kind === "outro-card") {
          return (
            <Sequence key={clip.id} from={clip.timelineStartFrame} durationInFrames={duration}>
              <OutroCard
                headline={clip.headline ?? "Try ModelScript Today"}
                cta={clip.cta ?? "modelscript.org"}
                bgVideoSrc={clip.bgVideoSrc}
                infoTiles={clip.infoTiles}
                durationInFrames={duration}
                logoUrl={logoUrl}
                mediaBaseUrl={mediaBaseUrl}
              />
            </Sequence>
          );
        }
        if (clip.kind === "video" && clip.src) {
          const isFirstVideo = clip.timelineStartFrame === firstVideoStart;
          const isLastVideo = clip.timelineEndFrame === lastVideoEnd;
          const fadeIn = isFirstVideo
            ? interpolate(frame, [clip.timelineStartFrame, clip.timelineStartFrame + 16], [0, 1], {
                extrapolateLeft: "clamp",
                extrapolateRight: "clamp",
              })
            : 1;
          const fadeOut = isLastVideo
            ? interpolate(
                frame,
                [Math.max(clip.timelineStartFrame, clip.timelineEndFrame - 16), clip.timelineEndFrame],
                [1, 0],
                { extrapolateLeft: "clamp", extrapolateRight: "clamp" },
              )
            : 1;
          if (useStudioWindow) {
            const winTx = cam.tx * (winW / width);
            const winTy = cam.ty * (winH / height);
            return (
              <Sequence key={clip.id} from={clip.timelineStartFrame} durationInFrames={duration}>
                <AbsoluteFill style={{ pointerEvents: "none", opacity: Math.min(fadeIn, fadeOut) }}>
                  <div
                    style={{
                      position: "absolute",
                      left: winLeft,
                      top: winTop,
                      width: winW,
                      height: winH,
                      borderRadius: 18,
                      overflow: "hidden",
                      border: "1px solid rgba(255, 255, 255, 0.2)",
                      boxShadow:
                        "0 28px 84px rgba(0, 0, 0, 0.72), 0 0 0 1px rgba(56, 189, 248, 0.16), inset 0 1px 0 rgba(255, 255, 255, 0.24)",
                      backgroundColor: DARK_BG,
                    }}
                  >
                    <div
                      style={{
                        width: winW,
                        height: winH,
                        transformOrigin: "0 0",
                        transform: `translate(${winTx}px, ${winTy}px) scale(${cam.scale})`,
                      }}
                    >
                      <OffthreadVideo
                        src={joinMediaUrl(mediaBaseUrl, clip.src)}
                        trimBefore={clip.sourceInFrame ?? 0}
                        trimAfter={clip.sourceOutFrame}
                        playbackRate={clip.playbackRate ?? 1}
                        delayRenderTimeoutInMilliseconds={90_000}
                        muted
                        style={{ width: winW, height: winH, objectFit: "cover" }}
                      />
                    </div>
                    {/* Top specular rim highlight */}
                    <div
                      style={{
                        position: "absolute",
                        top: 0,
                        left: 0,
                        right: 0,
                        height: 2,
                        background:
                          "linear-gradient(90deg, transparent 5%, rgba(255, 255, 255, 0.45) 50%, transparent 95%)",
                        pointerEvents: "none",
                      }}
                    />
                  </div>
                </AbsoluteFill>
              </Sequence>
            );
          }
          return (
            <Sequence key={clip.id} from={clip.timelineStartFrame} durationInFrames={duration}>
              <AbsoluteFill style={{ overflow: "hidden", opacity: Math.min(fadeIn, fadeOut) }}>
                <div
                  style={{
                    width,
                    height,
                    transformOrigin: "0 0",
                    transform: `translate(${cam.tx}px, ${cam.ty}px) scale(${cam.scale})`,
                    borderRadius: frameRadius,
                    overflow: "hidden",
                    boxShadow: frameBlend > 0.05 ? `0 20px 60px rgba(0, 0, 0, ${0.45 * frameBlend})` : undefined,
                  }}
                >
                  <OffthreadVideo
                    src={joinMediaUrl(mediaBaseUrl, clip.src)}
                    trimBefore={clip.sourceInFrame ?? 0}
                    trimAfter={clip.sourceOutFrame}
                    playbackRate={clip.playbackRate ?? 1}
                    delayRenderTimeoutInMilliseconds={90_000}
                    muted
                    style={{ width, height, objectFit: "cover" }}
                  />
                </div>
              </AbsoluteFill>
            </Sequence>
          );
        }
        return null;
      })}
    </AbsoluteFill>
  );
};

export const ProductVideo: React.FC<ProductVideoProps> = ({ timeline, mediaBaseUrl }) => {
  const { tracks, cameraKeyframes, media } = timeline;
  const logoUrl = joinMediaUrl(mediaBaseUrl, media.logoDark ?? "media/overlays/ms-logo-light.png");

  const isVoActiveAt = (absFrame: number): boolean =>
    tracks.a1.some((vo) => absFrame >= vo.startFrame && absFrame <= vo.endFrame);

  const renderMusicClip = (clip: AudioClip) => {
    const duration = Math.max(1, clip.endFrame - clip.startFrame);
    const baseVol = clip.volume ?? 0.14;
    const duckVol = clip.duckVolume ?? 0.045;
    return (
      <Sequence key={clip.id} from={clip.startFrame} durationInFrames={duration}>
        <Audio
          src={joinMediaUrl(mediaBaseUrl, clip.src)}
          volume={(localFrame) => {
            const absFrame = clip.startFrame + localFrame;
            const fadeIn = interpolate(localFrame, [0, 24], [0, 1], {
              extrapolateLeft: "clamp",
              extrapolateRight: "clamp",
            });
            const fadeOut = interpolate(localFrame, [Math.max(0, duration - 30), duration], [1, 0], {
              extrapolateLeft: "clamp",
              extrapolateRight: "clamp",
            });
            const target = isVoActiveAt(absFrame) ? duckVol : baseVol;
            return target * fadeIn * fadeOut;
          }}
        />
      </Sequence>
    );
  };

  return (
    <AbsoluteFill>
      {/* V1: Basmala + Grey MS Logo Intro, B-Roll Cuts, Explainers, 70% Studio UI Frame, Outro */}
      <VideoLayer
        v1Clips={tracks.v1}
        v2Clips={tracks.v2}
        cameraKeyframes={cameraKeyframes}
        mediaBaseUrl={mediaBaseUrl}
        logoUrl={logoUrl}
      />

      {/* V2: Right-Side Studio Fact Panels (or lower-left CalloutOverlay for legacy clips) */}
      {tracks.v2.map((clip) => {
        const duration = Math.max(1, clip.endFrame - clip.startFrame);
        const hasBullets = Boolean(clip.bullets && clip.bullets.length > 0);
        return (
          <Sequence key={clip.id} from={clip.startFrame} durationInFrames={duration}>
            {hasBullets ? <StudioSidebar clip={clip} /> : <CalloutOverlay clip={clip} />}
          </Sequence>
        );
      })}

      {/* V3: Subtitle Captions */}
      {tracks.v3.map((clip) => {
        const duration = Math.max(1, clip.endFrame - clip.startFrame);
        return (
          <Sequence key={clip.id} from={clip.startFrame} durationInFrames={duration}>
            <CaptionBar clip={clip} />
          </Sequence>
        );
      })}

      {/* A1: Voiceover Stems */}
      {tracks.a1.map((clip) => {
        const duration = Math.max(1, clip.endFrame - clip.startFrame);
        return (
          <Sequence key={clip.id} from={clip.startFrame} durationInFrames={duration}>
            <Audio src={joinMediaUrl(mediaBaseUrl, clip.src)} volume={clip.volume ?? 1} />
          </Sequence>
        );
      })}

      {/* A2: UI Click, Whoosh & Chime SFX */}
      {tracks.a2.map((clip) => {
        const duration = Math.max(1, clip.endFrame - clip.startFrame);
        return (
          <Sequence key={clip.id} from={clip.startFrame} durationInFrames={duration}>
            <Audio src={joinMediaUrl(mediaBaseUrl, clip.src)} volume={clip.volume ?? 0.45} />
          </Sequence>
        );
      })}

      {/* A3: Music Bed (Auto-Ducked under A1) */}
      {tracks.a3.map(renderMusicClip)}
    </AbsoluteFill>
  );
};
