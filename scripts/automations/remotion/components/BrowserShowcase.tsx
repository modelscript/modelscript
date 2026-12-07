// SPDX-License-Identifier: AGPL-3.0-or-later

import { TransitionSeries, springTiming } from "@remotion/transitions";
import { fade } from "@remotion/transitions/fade";
import { slide } from "@remotion/transitions/slide";
import React from "react";
import { AbsoluteFill, OffthreadVideo, Sequence, interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";
import { evaluateSpringCamera } from "../lib/camera-physics.js";
import type { ShowcaseSceneSpec, ShowcaseSectionSpec } from "../types.js";
import { LinearMeshBackdrop, MONO_FONT_STACK, OBSIDIAN_BG, SANS_FONT_STACK, joinMediaUrl } from "./StudioBackdrop.js";

const BROWSER_WIDTH = 1640;
const BROWSER_HEIGHT = 908;
const CHROME_BAR_HEIGHT = 38;
const VIEWPORT_WIDTH = BROWSER_WIDTH;
const VIEWPORT_HEIGHT = BROWSER_HEIGHT - CHROME_BAR_HEIGHT; // 870px (~16:8.5 clean widescreen)

const SceneViewportCard: React.FC<{
  scene: ShowcaseSceneSpec;
  tailOverlapFrames: number;
  mediaBaseUrl: string;
}> = ({ scene, tailOverlapFrames, mediaBaseUrl }) => {
  const localFrame = useCurrentFrame();
  const { fps, width: compWidth, height: compHeight } = useVideoConfig();

  const cam = evaluateSpringCamera({
    keyframes: scene.cameraKeyframes,
    localFrame,
    fps,
    vpWidth: VIEWPORT_WIDTH,
    vpHeight: VIEWPORT_HEIGHT,
    sourceWidth: compWidth,
    sourceHeight: compHeight,
  });

  const parts = scene.browserUrl.split("·").map((s) => s.trim());
  const hostPath = parts[0] ?? "modelscript.org/studio";
  const docLabel = parts[1] ?? "";

  return (
    <AbsoluteFill
      style={{
        backgroundColor: "#0c0e14",
        fontFamily: SANS_FONT_STACK,
        overflow: "hidden",
      }}
    >
      {/* Sleek Arc / Linear Minimalist Browser Titlebar */}
      <div
        style={{
          height: CHROME_BAR_HEIGHT,
          width: "100%",
          background: "linear-gradient(180deg, rgba(24, 24, 29, 0.98) 0%, rgba(15, 16, 21, 0.98) 100%)",
          borderBottom: "1px solid rgba(255, 255, 255, 0.09)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "0 16px",
          boxSizing: "border-box",
          zIndex: 3,
        }}
      >
        {/* Left: Muted macOS / Arc Window Controls + Nav Chevrons */}
        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 220 }}>
          <span
            style={{
              width: 10.5,
              height: 10.5,
              borderRadius: 999,
              backgroundColor: "rgba(255, 95, 87, 0.72)",
              boxShadow: "inset 0 0 0 0.5px rgba(255, 255, 255, 0.2)",
            }}
          />
          <span
            style={{
              width: 10.5,
              height: 10.5,
              borderRadius: 999,
              backgroundColor: "rgba(254, 188, 46, 0.72)",
              boxShadow: "inset 0 0 0 0.5px rgba(255, 255, 255, 0.2)",
            }}
          />
          <span
            style={{
              width: 10.5,
              height: 10.5,
              borderRadius: 999,
              backgroundColor: "rgba(40, 200, 64, 0.72)",
              boxShadow: "inset 0 0 0 0.5px rgba(255, 255, 255, 0.2)",
            }}
          />
          <div style={{ display: "flex", gap: 6, marginLeft: 10, color: "rgba(148, 163, 184, 0.5)", fontSize: 12 }}>
            <span>‹</span>
            <span>›</span>
          </div>
        </div>

        {/* Center: Frosted Address / Active Artifact Pill */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "4px 16px",
            borderRadius: 8,
            background: "rgba(255, 255, 255, 0.045)",
            border: "1px solid rgba(255, 255, 255, 0.08)",
            fontSize: 12.5,
            fontFamily: MONO_FONT_STACK,
            color: "#e4e4e7",
            maxWidth: 740,
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
          }}
        >
          <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="#34d399" strokeWidth="1.7">
            <rect x="3" y="7" width="10" height="7" rx="2" />
            <path d="M5 7V5a3 3 0 0 1 6 0v2" />
          </svg>
          <span style={{ fontWeight: 600, color: "#f4f4f5" }}>{hostPath}</span>
          {docLabel ? (
            <>
              <span style={{ color: "rgba(148, 163, 184, 0.45)" }}>·</span>
              <span style={{ color: "#94a3b8" }}>{docLabel}</span>
            </>
          ) : null}
        </div>

        {/* Right: Live WASM / Formal Verification Status Pill */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "flex-end",
            minWidth: 220,
          }}
        >
          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              padding: "3px 10px",
              borderRadius: 999,
              background: "rgba(16, 185, 129, 0.1)",
              border: "1px solid rgba(52, 211, 153, 0.28)",
              fontSize: 11.5,
              fontWeight: 600,
              color: "#6ee7b7",
              letterSpacing: "0.01em",
            }}
          >
            <span
              style={{
                width: 6,
                height: 6,
                borderRadius: 999,
                backgroundColor: "#34d399",
                boxShadow: "0 0 8px rgba(52, 211, 153, 0.9)",
              }}
            />
            <span>{scene.statusBadge}</span>
          </div>
        </div>
      </div>

      {/* Damped-Spring 2D Camera Viewport */}
      <div
        style={{
          position: "relative",
          width: VIEWPORT_WIDTH,
          height: VIEWPORT_HEIGHT,
          overflow: "hidden",
          backgroundColor: "#0d1117",
        }}
      >
        <div
          style={{
            width: VIEWPORT_WIDTH,
            height: VIEWPORT_HEIGHT,
            transformOrigin: "0 0",
            transform: `translate3d(${cam.tx.toFixed(2)}px, ${cam.ty.toFixed(2)}px, 0) scale(${cam.scale.toFixed(4)})`,
            willChange: "transform",
          }}
        >
          {scene.clips.map((clip, idx) => {
            const isLastClip = idx === scene.clips.length - 1;
            const baseDur = Math.max(1, clip.localEndFrame - clip.localStartFrame);
            const seqDur = isLastClip ? baseDur + tailOverlapFrames : baseDur;
            const topCrop = Math.max(0, scene.topCropPx ?? 0);
            return (
              <Sequence key={clip.id} from={clip.localStartFrame} durationInFrames={seqDur}>
                <OffthreadVideo
                  src={joinMediaUrl(mediaBaseUrl, clip.src)}
                  trimBefore={clip.sourceInFrame}
                  trimAfter={clip.sourceOutFrame}
                  playbackRate={clip.playbackRate}
                  delayRenderTimeoutInMilliseconds={90_000}
                  muted
                  style={{
                    width: VIEWPORT_WIDTH,
                    height: VIEWPORT_HEIGHT + topCrop,
                    marginTop: -topCrop,
                    objectFit: "cover",
                    objectPosition: "center top",
                  }}
                />
              </Sequence>
            );
          })}
        </div>
      </div>
    </AbsoluteFill>
  );
};

const FloatingHudPill: React.FC<{
  scene: ShowcaseSceneSpec;
  sceneDurationFrames: number;
}> = ({ scene, sceneDurationFrames }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  if (!scene.calloutTitle && !scene.kicker) {
    return null;
  }

  const enter = spring({
    frame: Math.max(0, frame - 4),
    fps,
    config: { damping: 24, stiffness: 165, mass: 0.75 },
  });
  const exit = interpolate(frame, [Math.max(0, sceneDurationFrames - 12), sceneDurationFrames], [1, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  return (
    <div
      style={{
        position: "absolute",
        bottom: 24,
        left: 0,
        right: 0,
        display: "flex",
        justifyContent: "center",
        pointerEvents: "none",
        opacity: enter * exit,
        transform: `translateY(${(1 - enter) * 12}px)`,
        fontFamily: SANS_FONT_STACK,
      }}
    >
      <div
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 12,
          padding: "9px 20px",
          borderRadius: 999,
          background: "rgba(15, 16, 22, 0.86)",
          backdropFilter: "blur(16px)",
          border: "1px solid rgba(255, 255, 255, 0.14)",
          boxShadow: "0 18px 44px rgba(0, 0, 0, 0.58), inset 0 1px 0 rgba(255, 255, 255, 0.12)",
        }}
      >
        {scene.kicker ? (
          <span
            style={{
              fontFamily: MONO_FONT_STACK,
              fontSize: 11.5,
              fontWeight: 700,
              letterSpacing: "0.1em",
              textTransform: "uppercase",
              color: "#38bdf8",
              padding: "3px 9px",
              borderRadius: 999,
              background: "rgba(56, 189, 248, 0.12)",
              border: "1px solid rgba(56, 189, 248, 0.3)",
            }}
          >
            {scene.kicker}
          </span>
        ) : null}
        {scene.calloutTitle ? (
          <span style={{ fontSize: 16.5, fontWeight: 700, color: "#f8fafc", letterSpacing: "-0.015em" }}>
            {scene.calloutTitle}
          </span>
        ) : null}
        {scene.calloutSubtitle ? (
          <>
            <span style={{ color: "rgba(148, 163, 184, 0.45)" }}>·</span>
            <span style={{ fontSize: 14.5, fontWeight: 500, color: "#94a3b8" }}>{scene.calloutSubtitle}</span>
          </>
        ) : null}
      </div>
    </div>
  );
};

export const BrowserShowcase: React.FC<{
  showcase: ShowcaseSectionSpec;
  mediaBaseUrl: string;
}> = ({ showcase, mediaBaseUrl }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const totalDuration = Math.max(1, showcase.endFrame - showcase.startFrame);
  const transitionFrames = Math.max(8, showcase.transitionFrames || 18);

  const stageEnter = spring({
    frame,
    fps,
    config: { damping: 24, stiffness: 120, mass: 0.9 },
  });
  const stageExit = interpolate(frame, [Math.max(0, totalDuration - 14), totalDuration], [1, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  const browserScale = interpolate(stageEnter, [0, 1], [0.955, 1]);
  const browserY = interpolate(stageEnter, [0, 1], [22, 0]);

  return (
    <AbsoluteFill style={{ backgroundColor: OBSIDIAN_BG, opacity: stageExit }}>
      <LinearMeshBackdrop />

      {/* Centered Sleek Rounded Arc / Linear Browser Window */}
      <div
        style={{
          position: "absolute",
          left: (1920 - BROWSER_WIDTH) / 2,
          top: 42,
          width: BROWSER_WIDTH,
          height: BROWSER_HEIGHT,
          borderRadius: 18,
          overflow: "hidden",
          transform: `translateY(${browserY.toFixed(2)}px) scale(${browserScale.toFixed(4)})`,
          opacity: stageEnter,
          border: "1px solid rgba(255, 255, 255, 0.15)",
          boxShadow: [
            "0 44px 110px rgba(0, 0, 0, 0.78)",
            "0 14px 36px rgba(0, 0, 0, 0.56)",
            "0 0 0 1px rgba(56, 189, 248, 0.1)",
          ].join(", "),
          backgroundColor: "#0c0e14",
        }}
      >
        <TransitionSeries>
          {showcase.scenes.map((scene, idx) => {
            const isLast = idx === showcase.scenes.length - 1;
            const nominalDur = Math.max(1, scene.endFrame - scene.startFrame);
            const overlap = isLast ? 0 : transitionFrames;
            const seqDur = nominalDur + overlap;
            const nextScene = showcase.scenes[idx + 1];

            return (
              <React.Fragment key={scene.id}>
                <TransitionSeries.Sequence durationInFrames={seqDur}>
                  <SceneViewportCard scene={scene} tailOverlapFrames={overlap} mediaBaseUrl={mediaBaseUrl} />
                </TransitionSeries.Sequence>
                {!isLast && nextScene ? (
                  <TransitionSeries.Transition
                    presentation={nextScene.transition === "slide-right" ? slide({ direction: "from-right" }) : fade()}
                    timing={springTiming({
                      config: { damping: 200 },
                      durationInFrames: transitionFrames,
                    })}
                  />
                ) : null}
              </React.Fragment>
            );
          })}
        </TransitionSeries>

        {/* Top Specular Glass Rim */}
        <div
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            height: 1.5,
            background: "linear-gradient(90deg, transparent 4%, rgba(255, 255, 255, 0.42) 50%, transparent 96%)",
            pointerEvents: "none",
            zIndex: 5,
          }}
        />
      </div>

      {/* Minimal Scene-Synced Floating Glass HUD Pill */}
      {showcase.scenes.map((scene) => {
        const localFrom = Math.max(0, scene.startFrame - showcase.startFrame);
        const dur = Math.max(1, scene.endFrame - scene.startFrame);
        return (
          <Sequence key={`hud-${scene.id}`} from={localFrom} durationInFrames={dur}>
            <FloatingHudPill scene={scene} sceneDurationFrames={dur} />
          </Sequence>
        );
      })}
    </AbsoluteFill>
  );
};
