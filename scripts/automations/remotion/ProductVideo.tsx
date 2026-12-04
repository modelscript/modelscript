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
import type { AudioClip, CameraKeyframe, ProductVideoProps, V1Clip, V2CalloutClip, V3CaptionClip } from "./types.js";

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

const LogoIntroCard: React.FC<{
  subheadline: string;
  basmalaArabic?: string | undefined;
  basmalaEnglish?: string | undefined;
  durationInFrames: number;
  logoUrl: string;
}> = ({ subheadline, basmalaArabic, basmalaEnglish, durationInFrames, logoUrl }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const dur = Math.max(60, durationInFrames);
  const p1End = Math.round(dur * 0.16);
  const p2Start = p1End;
  const p2End = Math.round(dur * 0.38);
  const p3End = Math.round(dur * 0.72);
  const p4RetractEnd = Math.round(dur * 0.9);

  // Basmala fade in & hold cleanly across the intro
  const basmalaOpacity = interpolate(frame, [0, 18, dur - 18, dur], [0, 1, 1, 0], {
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
  const wordmarkWidth = 510;
  const logoShiftX = -240 * expandFactor;
  const wordmarkTranslatePct = -102 * (1 - expandFactor);
  const wordmarkOpacity = interpolate(expandFactor, [0, 0.18, 1], [0, 1, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  // Specular metallic sheen sweeping across "modelscript" during hold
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

  // Phase 4 final exit zoom-through dissolve into dark landing page
  const exitZoom = interpolate(frame, [p4RetractEnd, dur], [1, 1.14], {
    easing: Easing.in(Easing.cubic),
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const exitOpacity = interpolate(frame, [p4RetractEnd + 2, dur], [1, 0], {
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
      {/* Subtle ambient radial aura */}
      <div
        style={{
          position: "absolute",
          inset: 0,
          background:
            "radial-gradient(circle at 46% 48%, rgba(34, 211, 238, 0.11) 0%, rgba(99, 102, 241, 0.08) 28%, rgba(24, 24, 27, 0) 64%)",
          opacity: glowBreath,
          pointerEvents: "none",
        }}
      />

      {/* Basmala at top center in crisp white text */}
      {basmalaArabic || basmalaEnglish ? (
        <div
          style={{
            position: "absolute",
            top: 56,
            left: 0,
            right: 0,
            textAlign: "center",
            opacity: basmalaOpacity,
            padding: "0 48px",
            pointerEvents: "none",
          }}
        >
          {basmalaArabic ? (
            <div
              dir="rtl"
              style={{
                fontSize: 34,
                fontWeight: 600,
                color: "#ffffff",
                lineHeight: 1.4,
                fontFamily: "'Amiri', 'Noto Naskh Arabic', 'Geeza Pro', 'DejaVu Sans', serif",
              }}
            >
              {basmalaArabic}
            </div>
          ) : null}
          {basmalaEnglish ? (
            <div
              style={{
                marginTop: 8,
                fontSize: 19,
                fontWeight: 400,
                letterSpacing: "0.02em",
                color: "rgba(255, 255, 255, 0.88)",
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
          transform: `scale(${logoEnterScale * exitZoom})`,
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
              <span>modelscript</span>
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
                modelscript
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
              color: "#a1a1aa",
              opacity: subOpacity,
              transform: `translateY(${subY}px)`,
              textAlign: "center",
            }}
          >
            {subheadline}
          </div>
        ) : null}
      </div>
    </AbsoluteFill>
  );
};

const ExplainerCard: React.FC<{
  template: string;
  headline: string;
  subheadline: string;
  durationInFrames: number;
}> = ({ template, headline, subheadline, durationInFrames }) => {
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
    { method: "Zonotopes", status: "✓ Proven safe", metric: "3.90 m/s", time: "1.89 ms", safe: true },
    { method: "Octagon DBM", status: "✓ Proven safe", metric: "3.92 m/s", time: "0.19 ms", safe: true },
    { method: "Affine forms", status: "✓ Proven safe", metric: "3.97 m/s", time: "4.66 ms", safe: true },
    { method: "Intervals", status: "✗ False alarm", metric: "diverges", time: "0.21 ms", safe: false },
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
            ? "AMC 2026 Formal Verification Engine"
            : template === "digital-thread"
              ? "Polyglot Digital Thread Architecture"
              : "AI Agents & Enterprise Scale"}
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
                Set-Based Reachability in WebAssembly (350 steps · Δt = 20 ms)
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

            <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
              <div
                style={{
                  background: "rgba(39, 39, 42, 0.65)",
                  border: "1px solid rgba(56, 189, 248, 0.32)",
                  borderRadius: 18,
                  padding: "24px 28px",
                  flex: 1,
                }}
              >
                <div style={{ fontSize: 22, fontWeight: 700, color: "#38bdf8", marginBottom: 10 }}>
                  Why Affine Forms &amp; Zonotopes?
                </div>
                <div style={{ fontSize: 20, color: "#d4d4d8", lineHeight: 1.48 }}>
                  Naive intervals lose correlation between coupled states and explode into false alarms. Shared noise
                  symbols (εᵢ) preserve linear correlations across every step.
                </div>
              </div>
              <div
                style={{
                  background: "rgba(39, 39, 42, 0.65)",
                  border: "1px solid rgba(129, 140, 248, 0.35)",
                  borderRadius: 18,
                  padding: "24px 28px",
                  flex: 1,
                }}
              >
                <div style={{ fontSize: 22, fontWeight: 700, color: "#a5b4fc", marginBottom: 10 }}>
                  Abstract Interpretation for C &amp; Fortran
                </div>
                <div style={{ fontSize: 20, color: "#d4d4d8", lineHeight: 1.48 }}>
                  Verifies not just acausal equations, but imperative algorithmic code—including embedded C and Fortran
                  routines—inside one polyglot proof pipeline.
                </div>
              </div>
            </div>
          </div>
        ) : null}

        {template === "digital-thread" ? (
          <div style={{ width: "100%", display: "flex", flexDirection: "column", alignItems: "center", gap: 28 }}>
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
            <div
              style={{
                padding: "22px 34px",
                borderRadius: 16,
                background: "rgba(34, 211, 238, 0.08)",
                border: "1px solid rgba(56, 189, 248, 0.36)",
                fontSize: 22,
                color: "#e2e8f0",
                textAlign: "center",
                maxWidth: 1180,
                lineHeight: 1.45,
              }}
            >
              <strong style={{ color: "#38bdf8" }}>Triple Graph Grammars (TGGs):</strong> Live bidirectional
              correspondence hyperedges in one shared WASM index—zero destructive one-shot translation scripts.
            </div>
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
              <div style={{ fontSize: 21, color: "#e4e4e7", lineHeight: 1.5 }}>
                Claude Code, Cursor, and Copilot parse, lint, simulate, and formally verify models through the exact
                same WASM engine—returning real diagnostics and SARIF reports before proposing edits.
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
              <div style={{ fontSize: 21, color: "#e4e4e7", lineHeight: 1.5 }}>
                AGPL-3.0 open-source core in the browser &amp; CLI, scaling to offline Docker/Kubernetes appliances with
                Ed25519 licenses, OSCAL/FDA evidence packs, and 100k-case Slurm sweeps.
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
  durationInFrames: number;
  logoUrl: string;
}> = ({ headline, cta, durationInFrames, logoUrl }) => {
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

  return (
    <AbsoluteFill
      style={{
        backgroundColor: DARK_BG,
        justifyContent: "center",
        alignItems: "center",
        fontFamily: "Inter, system-ui, -apple-system, Segoe UI, sans-serif",
        opacity: fadeOut,
      }}
    >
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
          maxWidth: 1200,
          padding: "0 64px",
          transform: `translateY(${(1 - enter) * 24}px) scale(${0.95 + 0.05 * enter})`,
          opacity: enter,
        }}
      >
        <div style={{ marginBottom: 30 }}>
          <ModelScriptLogo size={88} logoUrl={logoUrl} />
        </div>
        <div
          style={{
            fontSize: 74,
            fontWeight: 800,
            letterSpacing: "-0.03em",
            lineHeight: 1.08,
            color: "#f8fafc",
            marginBottom: 20,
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
    </AbsoluteFill>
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
        bottom: 34,
        left: 0,
        right: 0,
        display: "flex",
        justifyContent: "center",
        padding: "0 96px",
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
  cameraKeyframes: CameraKeyframe[];
  mediaBaseUrl: string;
  logoUrl: string;
}> = ({ v1Clips, cameraKeyframes, mediaBaseUrl, logoUrl }) => {
  const frame = useCurrentFrame();
  const { width, height } = useVideoConfig();
  const cam = evaluateCamera(cameraKeyframes, frame, width, height);

  const videoClips = v1Clips.filter((c) => c.kind === "video");
  const firstVideoStart = videoClips[0]?.timelineStartFrame ?? 0;
  const lastVideoEnd = videoClips[videoClips.length - 1]?.timelineEndFrame ?? 0;

  const frameBlend = interpolate(cam.scale, [1.0, 1.06], [1, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const frameRadius = Math.round(12 * frameBlend);

  return (
    <AbsoluteFill style={{ backgroundColor: DARK_BG, overflow: "hidden" }}>
      {v1Clips.map((clip) => {
        const duration = Math.max(1, clip.timelineEndFrame - clip.timelineStartFrame);
        if (clip.kind === "intro-card") {
          return (
            <Sequence key={clip.id} from={clip.timelineStartFrame} durationInFrames={duration}>
              <LogoIntroCard
                subheadline={clip.subheadline ?? ""}
                basmalaArabic={clip.basmalaArabic}
                basmalaEnglish={clip.basmalaEnglish}
                durationInFrames={duration}
                logoUrl={logoUrl}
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
                durationInFrames={duration}
                logoUrl={logoUrl}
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
      {/* V1: Basmala + Grey MS Logo Intro, Explainer Cards, 3-Example Dark UI, Outro */}
      <VideoLayer v1Clips={tracks.v1} cameraKeyframes={cameraKeyframes} mediaBaseUrl={mediaBaseUrl} logoUrl={logoUrl} />

      {/* V2: Non-Occluding Lower-Left Callout Badges */}
      {tracks.v2.map((clip) => {
        const duration = Math.max(1, clip.endFrame - clip.startFrame);
        return (
          <Sequence key={clip.id} from={clip.startFrame} durationInFrames={duration}>
            <CalloutOverlay clip={clip} />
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
