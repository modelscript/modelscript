// SPDX-License-Identifier: AGPL-3.0-or-later

import React from "react";
import {
  AbsoluteFill,
  Easing,
  Img,
  OffthreadVideo,
  Sequence,
  interpolate,
  spring,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";
import type { HookCutSpec, HookSectionSpec } from "../types.js";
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

const HookCutItem: React.FC<{
  cut: HookCutSpec;
  cutIndex: number;
  totalCuts: number;
  mediaBaseUrl: string;
  logoUrl: string;
  theme?: "dark" | "light";
}> = ({ cut, cutIndex, totalCuts, mediaBaseUrl, logoUrl, theme = "dark" }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const duration = Math.max(12, cut.endFrame - cut.startFrame);

  const enterFade = cutIndex === 0 ? interpolate(frame, [0, 10], [0, 1], { extrapolateRight: "clamp" }) : 1;
  const exitFade =
    cutIndex === totalCuts - 1
      ? interpolate(frame, [Math.max(0, duration - 12), duration], [1, 0], {
          extrapolateLeft: "clamp",
          extrapolateRight: "clamp",
        })
      : interpolate(frame, [Math.max(0, duration - 5), duration], [1, 0], {
          extrapolateLeft: "clamp",
          extrapolateRight: "clamp",
        });

  const kbProgress = interpolate(frame, [0, duration], [0, 1], {
    easing: Easing.out(Easing.quad),
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const scale = cut.kenBurns.fromScale + (cut.kenBurns.toScale - cut.kenBurns.fromScale) * kbProgress;
  const tx = cut.kenBurns.fromX + (cut.kenBurns.toX - cut.kenBurns.fromX) * kbProgress;
  const ty = cut.kenBurns.fromY + (cut.kenBurns.toY - cut.kenBurns.fromY) * kbProgress;

  const kickerSpring = spring({
    frame,
    fps,
    config: { damping: 24, stiffness: 185, mass: 0.7 },
  });

  // Golden calligraphic RTL reveal for the opening Basmala on Cut 1
  const basmalaOpacity = interpolate(frame, [0, 10, Math.max(12, duration - 12), duration], [0, 1, 1, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const basmalaWrite = interpolate(frame, [2, Math.min(48, Math.round(duration * 0.45))], [0, 1], {
    easing: Easing.out(Easing.cubic),
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const basmalaClipLeft = (1 - basmalaWrite) * 100;

  const words = cut.headline.trim().split(/\s+/).filter(Boolean);
  const isImageAsset = /\.(jpe?g|png|webp|avif|svg)(\?.*)?$/i.test(cut.src || "");
  const isGlass = Boolean(cut.glassPanel);
  const isLight = theme === "light";
  const effectiveScale = isGlass ? 1 : scale;
  const effectiveTx = isGlass ? 0 : tx;
  const effectiveTy = isGlass ? 0 : ty;

  return (
    <AbsoluteFill
      style={{
        backgroundColor: isLight ? LIGHT_BG : OBSIDIAN_BG,
        overflow: "hidden",
        opacity: enterFade * exitFade,
        fontFamily: SANS_FONT_STACK,
      }}
    >
      {/* Background Photo / B-Roll (or Studio Aurora Backdrop when no image/video src is set) */}
      {cut.src ? (
        <AbsoluteFill
          style={{
            transform: `translate3d(${effectiveTx.toFixed(2)}px, ${effectiveTy.toFixed(2)}px, 0) scale(${effectiveScale.toFixed(4)})`,
            filter: isGlass
              ? isLight
                ? "brightness(0.95) contrast(1.04)"
                : "brightness(0.84) contrast(1.06)"
              : "brightness(0.46) contrast(1.18) saturate(0.78)",
          }}
        >
          {isImageAsset ? (
            <Img
              src={joinMediaUrl(mediaBaseUrl, cut.src)}
              style={{ width: "100%", height: "100%", objectFit: "cover" }}
            />
          ) : (
            <OffthreadVideo
              src={joinMediaUrl(mediaBaseUrl, cut.src)}
              muted
              delayRenderTimeoutInMilliseconds={90_000}
              style={{ width: "100%", height: "100%", objectFit: "cover" }}
            />
          )}
        </AbsoluteFill>
      ) : (
        <LinearMeshBackdrop theme={theme} />
      )}

      {/* Vignette over photo/video */}
      <AbsoluteFill
        style={{
          background: isGlass
            ? isLight
              ? "radial-gradient(circle at 50% 50%, rgba(15, 23, 42, 0.08) 0%, rgba(15, 23, 42, 0.22) 72%, rgba(15, 23, 42, 0.44) 100%)"
              : "radial-gradient(circle at 50% 50%, rgba(4, 7, 17, 0.24) 0%, rgba(4, 7, 17, 0.56) 72%, rgba(4, 7, 17, 0.84) 100%)"
            : [
                "radial-gradient(circle at 50% 48%, rgba(9, 9, 11, 0.14) 0%, rgba(9, 9, 11, 0.72) 70%, rgba(9, 9, 11, 0.94) 100%)",
                "linear-gradient(180deg, rgba(9, 9, 11, 0.62) 0%, rgba(9, 9, 11, 0.08) 38%, rgba(9, 9, 11, 0.82) 100%)",
              ].join(", "),
          pointerEvents: "none",
        }}
      />

      {/* Slight cinema film grain */}
      <FilmGrainOverlay opacity={isGlass ? 0.02 : 0.044} idPrefix={`hook-grain-${cutIndex}`} />

      {/* Preserved Golden Arabic + English Basmala at top center of Cut 1 */}
      {cut.basmalaArabic || cut.basmalaEnglish ? (
        <div
          style={{
            position: "absolute",
            top: isGlass ? 22 : 46,
            left: 0,
            right: 0,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            opacity: basmalaOpacity,
            pointerEvents: "none",
            zIndex: 4,
          }}
        >
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              padding: isGlass && isLight ? "5px 24px 7px" : 0,
              borderRadius: isGlass && isLight ? 18 : 0,
              background: isGlass && isLight ? "rgba(15, 23, 42, 0.58)" : "transparent",
              backdropFilter: isGlass && isLight ? "blur(10px)" : undefined,
              WebkitBackdropFilter: isGlass && isLight ? "blur(10px)" : undefined,
              border: isGlass && isLight ? "1px solid rgba(255, 255, 255, 0.18)" : "none",
            }}
          >
            {cut.basmalaArabic ? (
              <div
                dir="rtl"
                style={{
                  fontSize: isGlass ? 28 : 34,
                  fontWeight: 700,
                  color: "#fef3c7",
                  lineHeight: 1.35,
                  fontFamily: "'Noto Naskh Arabic', 'Amiri', 'DejaVu Sans', serif",
                  textShadow: "0 0 20px rgba(251, 191, 36, 0.45), 0 2px 10px rgba(0, 0, 0, 0.85)",
                  clipPath: `inset(0 0 0 ${basmalaClipLeft.toFixed(2)}%)`,
                  padding: "0 12px",
                }}
              >
                {cut.basmalaArabic}
              </div>
            ) : null}
            {cut.basmalaEnglish ? (
              <div
                style={{
                  marginTop: 2,
                  fontSize: isGlass ? 13.5 : 15.5,
                  fontWeight: 500,
                  letterSpacing: "0.03em",
                  color: "rgba(253, 230, 138, 0.94)",
                  textShadow: "0 2px 10px rgba(0, 0, 0, 0.85)",
                }}
              >
                {cut.basmalaEnglish}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Minimal Linear-inspired Kinetic Typography (or Centered Frosted Glass Card) */}
      <AbsoluteFill
        style={{
          justifyContent: "center",
          alignItems: "center",
          padding: isGlass ? "52px 96px 0" : "0 120px",
          pointerEvents: "none",
        }}
      >
        <div
          style={{
            position: "relative",
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            textAlign: "center",
            maxWidth: isGlass ? 1320 : 1380,
            width: isGlass ? "100%" : undefined,
            padding: isGlass ? "52px 68px 46px" : 0,
            borderRadius: isGlass ? 28 : 0,
            background: isGlass
              ? isLight
                ? "linear-gradient(180deg, rgba(255, 255, 255, 0.86) 0%, rgba(248, 250, 252, 0.92) 100%)"
                : "linear-gradient(180deg, rgba(11, 18, 34, 0.82) 0%, rgba(7, 11, 22, 0.88) 100%)"
              : "transparent",
            border: isGlass
              ? isLight
                ? "1px solid rgba(255, 255, 255, 0.9)"
                : "1px solid rgba(255, 255, 255, 0.2)"
              : "none",
            boxShadow: isGlass
              ? isLight
                ? "0 36px 90px rgba(15, 23, 42, 0.28), inset 0 1px 0 rgba(255, 255, 255, 0.95)"
                : "0 36px 90px rgba(0, 0, 0, 0.65), inset 0 1px 0 rgba(255, 255, 255, 0.14)"
              : "none",
            backdropFilter: isGlass ? "blur(22px) saturate(135%)" : undefined,
            WebkitBackdropFilter: isGlass ? "blur(22px) saturate(135%)" : undefined,
            overflow: "hidden",
          }}
        >
          {isGlass ? (
            <div
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                right: 0,
                height: 4,
                background: "linear-gradient(90deg, #14b8a6 0%, #38bdf8 50%, #818cf8 100%)",
              }}
            />
          ) : null}
          {cut.showLogo ? (
            <div
              style={{
                marginBottom: 20,
                opacity: kickerSpring,
                transform: `translateY(${(1 - kickerSpring) * 14}px) scale(${0.92 + 0.08 * kickerSpring})`,
              }}
            >
              <ModelScriptMark size={isGlass ? 66 : 74} logoUrl={logoUrl} radius={14} />
            </div>
          ) : null}

          {cut.kicker ? (
            <div
              style={{
                fontFamily: MONO_FONT_STACK,
                fontSize: 14,
                fontWeight: 600,
                letterSpacing: "0.18em",
                textTransform: "uppercase",
                color: isGlass && isLight ? "#0284c7" : "#38bdf8",
                padding: "6px 14px",
                borderRadius: 999,
                background: isGlass && isLight ? "rgba(2, 132, 199, 0.1)" : "rgba(14, 165, 233, 0.14)",
                border: isGlass && isLight ? "1px solid rgba(2, 132, 199, 0.28)" : "1px solid rgba(56, 189, 248, 0.34)",
                marginBottom: 20,
                opacity: kickerSpring,
                transform: `translateY(${(1 - kickerSpring) * 10}px)`,
              }}
            >
              {cut.kicker}
            </div>
          ) : null}

          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              justifyContent: "center",
              columnGap: "0.26em",
              rowGap: "0.08em",
              fontSize: isGlass ? 60 : cut.showLogo ? 82 : 74,
              fontWeight: 800,
              letterSpacing: "-0.036em",
              lineHeight: 1.12,
              color: isGlass && isLight ? "#0f172a" : "#f8fafc",
              textShadow: isGlass && isLight ? "none" : "0 12px 34px rgba(0, 0, 0, 0.72)",
            }}
          >
            {words.map((word, wIdx) => {
              const wSpring = spring({
                frame: Math.max(0, frame - (2 + wIdx * 3)),
                fps,
                config: { damping: 24, stiffness: 195, mass: 0.72 },
              });
              return (
                <span
                  key={`${cut.id}-w-${wIdx}`}
                  style={{
                    display: "inline-block",
                    overflow: "hidden",
                    paddingBottom: "0.08em",
                  }}
                >
                  <span
                    style={{
                      display: "inline-block",
                      opacity: wSpring,
                      transform: `translateY(${(1 - wSpring) * 38}px)`,
                    }}
                  >
                    {word}
                  </span>
                </span>
              );
            })}
          </div>
          {cut.subheadline ? (
            <div
              style={{
                marginTop: 22,
                maxWidth: 1040,
                fontSize: isGlass ? 26 : 24,
                fontWeight: 450,
                lineHeight: 1.45,
                color: isGlass && isLight ? "#334155" : "#cbd5e1",
                opacity: kickerSpring,
                transform: `translateY(${(1 - kickerSpring) * 10}px)`,
              }}
            >
              {cut.subheadline}
            </div>
          ) : null}
        </div>
      </AbsoluteFill>
    </AbsoluteFill>
  );
};

export const HookSequence: React.FC<{
  hook: HookSectionSpec;
  mediaBaseUrl: string;
  logoUrl: string;
  theme?: "dark" | "light";
}> = ({ hook, mediaBaseUrl, logoUrl, theme = "dark" }) => {
  return (
    <AbsoluteFill style={{ backgroundColor: theme === "light" ? LIGHT_BG : OBSIDIAN_BG }}>
      {hook.cuts.map((cut, idx) => {
        const localFrom = Math.max(0, cut.startFrame - hook.startFrame);
        const duration = Math.max(1, cut.endFrame - cut.startFrame);
        return (
          <Sequence key={cut.id} from={localFrom} durationInFrames={duration}>
            <HookCutItem
              cut={cut}
              cutIndex={idx}
              totalCuts={hook.cuts.length}
              mediaBaseUrl={mediaBaseUrl}
              logoUrl={logoUrl}
              theme={theme}
            />
          </Sequence>
        );
      })}
    </AbsoluteFill>
  );
};
