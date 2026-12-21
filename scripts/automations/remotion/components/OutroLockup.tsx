// SPDX-License-Identifier: AGPL-3.0-or-later

import React from "react";
import { AbsoluteFill, Easing, OffthreadVideo, interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";
import type { OutroSectionSpec } from "../types.js";
import {
  FilmGrainOverlay,
  LIGHT_BG,
  LinearMeshBackdrop,
  MONO_FONT_STACK,
  ModelScriptMark,
  OBSIDIAN_BG,
  SANS_FONT_STACK,
  joinMediaUrl,
} from "./StudioBackdrop.js";

export const OutroLockup: React.FC<{
  outro: OutroSectionSpec;
  mediaBaseUrl: string;
  logoUrl: string;
  theme?: "dark" | "light";
}> = ({ outro, mediaBaseUrl, logoUrl, theme = "dark" }) => {
  const isLight = theme === "light";
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const duration = Math.max(30, outro.endFrame - outro.startFrame);

  const lockupSpring = spring({
    frame,
    fps,
    config: { damping: 22, stiffness: 140, mass: 0.85 },
  });
  const taglineSpring = spring({
    frame: Math.max(0, frame - 8),
    fps,
    config: { damping: 24, stiffness: 150, mass: 0.8 },
  });
  const ctaSpring = spring({
    frame: Math.max(0, frame - 18),
    fps,
    config: { damping: 20, stiffness: 165, mass: 0.75 },
  });

  const wordmarkReveal = interpolate(frame, [4, 28], [100, 0], {
    easing: Easing.out(Easing.cubic),
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  const sheenPct = interpolate(frame, [24, Math.max(54, Math.round(duration * 0.7))], [-35, 135], {
    easing: Easing.inOut(Easing.quad),
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  const fadeOut = interpolate(frame, [Math.max(0, duration - 24), duration], [1, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  const bgScale = interpolate(frame, [0, duration], [1.0, 1.055], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  return (
    <AbsoluteFill
      style={{
        backgroundColor: isLight ? LIGHT_BG : OBSIDIAN_BG,
        fontFamily: SANS_FONT_STACK,
        overflow: "hidden",
        opacity: fadeOut,
      }}
    >
      <LinearMeshBackdrop theme={theme} />

      {outro.bgVideoSrc ? (
        <AbsoluteFill style={{ pointerEvents: "none", transform: `scale(${bgScale.toFixed(4)})` }}>
          <OffthreadVideo
            src={joinMediaUrl(mediaBaseUrl, outro.bgVideoSrc)}
            muted
            delayRenderTimeoutInMilliseconds={90_000}
            style={{
              width: "100%",
              height: "100%",
              objectFit: "cover",
              opacity: 0.16,
              filter: "brightness(0.5) contrast(1.2) saturate(0.8)",
            }}
          />
          <AbsoluteFill
            style={{
              background:
                "radial-gradient(circle at 50% 46%, rgba(9, 9, 11, 0.24) 0%, rgba(9, 9, 11, 0.84) 70%, rgba(9, 9, 11, 0.96) 100%)",
            }}
          />
        </AbsoluteFill>
      ) : null}

      <FilmGrainOverlay opacity={0.036} idPrefix="outro-grain" />

      <AbsoluteFill
        style={{
          justifyContent: "center",
          alignItems: "center",
          padding: "0 96px",
        }}
      >
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            textAlign: "center",
            maxWidth: 1380,
          }}
        >
          {/* Unclipped ModelScript Logo + Wordmark Lockup */}
          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 20,
              marginBottom: 34,
              opacity: lockupSpring,
              transform: `translateY(${(1 - lockupSpring) * 18}px) scale(${0.94 + 0.06 * lockupSpring})`,
            }}
          >
            <ModelScriptMark size={68} logoUrl={logoUrl} radius={13} />
            <div
              style={{
                fontSize: 52,
                fontWeight: 800,
                letterSpacing: "-0.038em",
                lineHeight: 1.08,
                color: isLight ? "#0f172a" : "#f8fafc",
                padding: "0 8px 2px 2px",
                clipPath: `inset(0 ${wordmarkReveal.toFixed(2)}% 0 0)`,
              }}
            >
              ModelScript
            </div>
          </div>

          {/* Punchy Visionary Tagline */}
          <div
            style={{
              fontSize: 64,
              fontWeight: 800,
              letterSpacing: "-0.042em",
              lineHeight: 1.08,
              color: isLight ? "#0f172a" : "#f8fafc",
              textWrap: "balance",
              marginBottom: 18,
              opacity: taglineSpring,
              transform: `translateY(${(1 - taglineSpring) * 20}px)`,
              textShadow: isLight ? "none" : "0 16px 44px rgba(0, 0, 0, 0.68)",
            }}
          >
            {outro.headline}
          </div>

          {outro.subheadline ? (
            <div
              style={{
                fontSize: 20.5,
                fontWeight: 500,
                letterSpacing: "-0.01em",
                color: isLight ? "#475569" : "#a1a1aa",
                maxWidth: 1060,
                lineHeight: 1.45,
                marginBottom: 38,
                opacity: taglineSpring,
                transform: `translateY(${(1 - taglineSpring) * 14}px)`,
              }}
            >
              {outro.subheadline}
            </div>
          ) : null}

          {/* High-Contrast CTA URL Pill */}
          <div
            style={{
              position: "relative",
              display: "inline-flex",
              alignItems: "center",
              gap: 14,
              padding: "15px 38px",
              borderRadius: 999,
              background: isLight
                ? "linear-gradient(135deg, rgba(14, 165, 233, 0.14) 0%, rgba(99, 102, 241, 0.16) 100%)"
                : "linear-gradient(135deg, rgba(14, 165, 233, 0.2) 0%, rgba(99, 102, 241, 0.24) 100%)",
              border: isLight ? "1px solid rgba(2, 132, 199, 0.42)" : "1px solid rgba(56, 189, 248, 0.52)",
              boxShadow: isLight
                ? "0 18px 40px rgba(15, 23, 42, 0.12), 0 0 28px rgba(14, 165, 233, 0.12)"
                : "0 20px 52px rgba(0, 0, 0, 0.6), 0 0 36px rgba(56, 189, 248, 0.18)",
              opacity: ctaSpring,
              transform: `translateY(${(1 - ctaSpring) * 16}px) scale(${0.95 + 0.05 * ctaSpring})`,
              overflow: "hidden",
            }}
          >
            {/* Specular sweep across CTA pill */}
            <div
              style={{
                position: "absolute",
                inset: 0,
                background: `linear-gradient(108deg, transparent ${sheenPct - 18}%, rgba(255, 255, 255, 0.22) ${sheenPct}%, transparent ${sheenPct + 18}%)`,
                pointerEvents: "none",
              }}
            />
            <span
              style={{
                fontFamily: MONO_FONT_STACK,
                fontSize: 28,
                fontWeight: 700,
                letterSpacing: "-0.02em",
                color: isLight ? "#0f172a" : "#f8fafc",
              }}
            >
              {outro.cta}
            </span>
            <span
              style={{
                fontSize: 24,
                fontWeight: 600,
                color: isLight ? "#0284c7" : "#38bdf8",
                lineHeight: 1,
              }}
            >
              →
            </span>
          </div>
        </div>
      </AbsoluteFill>
    </AbsoluteFill>
  );
};
