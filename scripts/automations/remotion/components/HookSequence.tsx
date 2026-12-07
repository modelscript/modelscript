// SPDX-License-Identifier: AGPL-3.0-or-later

import React from "react";
import {
  AbsoluteFill,
  Easing,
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
}> = ({ cut, cutIndex, totalCuts, mediaBaseUrl, logoUrl }) => {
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

  return (
    <AbsoluteFill
      style={{
        backgroundColor: OBSIDIAN_BG,
        overflow: "hidden",
        opacity: enterFade * exitFade,
        fontFamily: SANS_FONT_STACK,
      }}
    >
      {/* Slow Ken Burns B-Roll via OffthreadVideo */}
      {cut.src ? (
        <AbsoluteFill
          style={{
            transform: `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale(${scale.toFixed(4)})`,
            filter: "brightness(0.46) contrast(1.18) saturate(0.78)",
          }}
        >
          <OffthreadVideo
            src={joinMediaUrl(mediaBaseUrl, cut.src)}
            muted
            delayRenderTimeoutInMilliseconds={90_000}
            style={{ width: "100%", height: "100%", objectFit: "cover" }}
          />
        </AbsoluteFill>
      ) : null}

      {/* Subtle dark studio vignette + ambient cyan/indigo rim */}
      <AbsoluteFill
        style={{
          background: [
            "radial-gradient(circle at 50% 48%, rgba(9, 9, 11, 0.14) 0%, rgba(9, 9, 11, 0.72) 70%, rgba(9, 9, 11, 0.94) 100%)",
            "linear-gradient(180deg, rgba(9, 9, 11, 0.62) 0%, rgba(9, 9, 11, 0.08) 38%, rgba(9, 9, 11, 0.82) 100%)",
          ].join(", "),
          pointerEvents: "none",
        }}
      />

      {/* Slight cinema film grain */}
      <FilmGrainOverlay opacity={0.044} idPrefix={`hook-grain-${cutIndex}`} />

      {/* Preserved Golden Arabic + English Basmala at top center of Cut 1 */}
      {cut.basmalaArabic || cut.basmalaEnglish ? (
        <div
          style={{
            position: "absolute",
            top: 46,
            left: 0,
            right: 0,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            opacity: basmalaOpacity,
            pointerEvents: "none",
          }}
        >
          {cut.basmalaArabic ? (
            <div
              dir="rtl"
              style={{
                fontSize: 34,
                fontWeight: 700,
                color: "#fef3c7",
                lineHeight: 1.4,
                fontFamily: "'Noto Naskh Arabic', 'Amiri', 'DejaVu Sans', serif",
                textShadow: "0 0 20px rgba(251, 191, 36, 0.45), 0 2px 10px rgba(0, 0, 0, 0.8)",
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
                marginTop: 4,
                fontSize: 15.5,
                fontWeight: 500,
                letterSpacing: "0.03em",
                color: "rgba(253, 230, 138, 0.9)",
                textShadow: "0 2px 10px rgba(0, 0, 0, 0.8)",
              }}
            >
              {cut.basmalaEnglish}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Minimal Linear-inspired Kinetic Typography */}
      <AbsoluteFill
        style={{
          justifyContent: "center",
          alignItems: "center",
          padding: "0 120px",
          pointerEvents: "none",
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
          {cut.showLogo ? (
            <div
              style={{
                marginBottom: 24,
                opacity: kickerSpring,
                transform: `translateY(${(1 - kickerSpring) * 14}px) scale(${0.92 + 0.08 * kickerSpring})`,
              }}
            >
              <ModelScriptMark size={74} logoUrl={logoUrl} radius={14} />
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
                color: "#38bdf8",
                padding: "6px 14px",
                borderRadius: 999,
                background: "rgba(14, 165, 233, 0.1)",
                border: "1px solid rgba(56, 189, 248, 0.28)",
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
              fontSize: cut.showLogo ? 82 : 74,
              fontWeight: 800,
              letterSpacing: "-0.042em",
              lineHeight: 1.06,
              color: "#f8fafc",
              textShadow: "0 16px 44px rgba(0, 0, 0, 0.72)",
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
        </div>
      </AbsoluteFill>
    </AbsoluteFill>
  );
};

export const HookSequence: React.FC<{
  hook: HookSectionSpec;
  mediaBaseUrl: string;
  logoUrl: string;
}> = ({ hook, mediaBaseUrl, logoUrl }) => {
  return (
    <AbsoluteFill style={{ backgroundColor: OBSIDIAN_BG }}>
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
            />
          </Sequence>
        );
      })}
    </AbsoluteFill>
  );
};
