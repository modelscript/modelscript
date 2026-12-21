// SPDX-License-Identifier: AGPL-3.0-or-later

import React from "react";
import { Img, interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";
import type {
  HookSectionSpec,
  OutroSectionSpec,
  PresenterOverlaySpec,
  ShowcaseSectionSpec,
  SpeechInterval,
} from "../types.js";
import { SANS_FONT_STACK, joinMediaUrl } from "./StudioBackdrop.js";

function computeSpeechActivity(frame: number, mergedSpeech: SpeechInterval[], fps: number): number {
  const ramp = Math.max(3, Math.round(fps * 0.12));
  let active = 0;
  for (const seg of mergedSpeech) {
    if (frame >= seg.startFrame && frame <= seg.endFrame) {
      return 1;
    }
    if (frame >= seg.startFrame - ramp && frame < seg.startFrame) {
      active = Math.max(active, (frame - (seg.startFrame - ramp)) / ramp);
    } else if (frame > seg.endFrame && frame <= seg.endFrame + ramp) {
      active = Math.max(active, 1 - (frame - seg.endFrame) / ramp);
    }
  }
  return active;
}

export const PresenterOverlay: React.FC<{
  presenter?: PresenterOverlaySpec | undefined;
  mediaBaseUrl: string;
  mergedSpeech: SpeechInterval[];
  hook?: HookSectionSpec | undefined;
  showcase?: ShowcaseSectionSpec | undefined;
  outro?: OutroSectionSpec | undefined;
  totalDurationFrames: number;
  theme?: "dark" | "light";
}> = ({ presenter, mediaBaseUrl, mergedSpeech, hook, showcase, outro, totalDurationFrames, theme = "dark" }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  if (!presenter?.src) {
    return null;
  }

  const showHook = presenter.showDuringHook !== false;
  const showShowcase = presenter.showDuringShowcase !== false;
  const showOutro = presenter.showDuringOutro !== false;

  const firstVisibleFrame = showHook ? 0 : showcase ? showcase.startFrame : outro ? outro.startFrame : 0;

  const lastVisibleFrame = showOutro
    ? totalDurationFrames
    : showcase
      ? showcase.endFrame
      : hook
        ? hook.endFrame
        : totalDurationFrames;

  if (frame < firstVisibleFrame || frame > lastVisibleFrame) {
    return null;
  }

  const inHook = Boolean(hook && frame >= hook.startFrame && frame < hook.endFrame);
  const inShowcase = Boolean(showcase && frame >= showcase.startFrame && frame < showcase.endFrame);
  const inOutro = Boolean(outro && frame >= outro.startFrame && frame < outro.endFrame);

  if ((inHook && !showHook) || (inShowcase && !showShowcase) || (inOutro && !showOutro)) {
    return null;
  }

  const isLight = theme === "light";
  const size = Math.max(96, Math.min(280, presenter.size ?? 168));
  const marginX = presenter.marginX ?? 34;
  const marginY = presenter.marginY ?? 28;
  const position = presenter.position ?? "bottom-right";
  const objectPosition = presenter.objectPosition ?? "50% 45%";
  const imageScale = presenter.imageScale ?? 1;
  const imageOffsetX = presenter.imageOffsetX ?? 0;
  const imageOffsetY = presenter.imageOffsetY ?? 0;

  const localFrame = Math.max(0, frame - firstVisibleFrame);
  const enterDelay = firstVisibleFrame === 0 ? Math.round(fps * 0.25) : 4;
  const enter = spring({
    frame: Math.max(0, localFrame - enterDelay),
    fps,
    config: { damping: 20, stiffness: 155, mass: 0.78 },
  });

  const fadeOutWindow = Math.max(10, Math.round(fps * 0.55));
  const exit = interpolate(
    frame,
    [Math.max(firstVisibleFrame, lastVisibleFrame - fadeOutWindow), lastVisibleFrame],
    [1, 0],
    {
      extrapolateLeft: "clamp",
      extrapolateRight: "clamp",
    },
  );

  const opacity = enter * exit;
  if (opacity <= 0.005) {
    return null;
  }

  const speechLevel = computeSpeechActivity(frame, mergedSpeech, fps);
  const pulse = 0.5 + 0.5 * Math.sin((frame / Math.max(1, fps)) * Math.PI * 3.4);
  const speakGlow = speechLevel * (0.55 + 0.45 * pulse);

  const posStyle: React.CSSProperties = {
    position: "absolute",
    zIndex: 45,
    pointerEvents: "none",
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    fontFamily: SANS_FONT_STACK,
    opacity,
    transform: `translateY(${((1 - enter) * 22).toFixed(2)}px) scale(${(0.86 + 0.14 * enter).toFixed(4)})`,
  };

  if (position === "bottom-left") {
    posStyle.left = marginX;
    posStyle.bottom = marginY;
  } else if (position === "top-right") {
    posStyle.right = marginX;
    posStyle.top = marginY;
  } else if (position === "top-left") {
    posStyle.left = marginX;
    posStyle.top = marginY;
  } else {
    posStyle.right = marginX;
    posStyle.bottom = marginY;
  }

  const ringPad = 4;
  const outerSize = size + ringPad * 2;
  const haloExpand = 6 + speakGlow * 8;

  return (
    <div style={posStyle}>
      <div
        style={{
          position: "relative",
          width: outerSize,
          height: outerSize,
          borderRadius: "50%",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {/* Soft voice-reactive speaking aura */}
        <div
          style={{
            position: "absolute",
            inset: -haloExpand,
            borderRadius: "50%",
            background: isLight
              ? "radial-gradient(circle, rgba(14, 165, 233, 0.34) 48%, rgba(20, 184, 166, 0.14) 70%, transparent 100%)"
              : "radial-gradient(circle, rgba(56, 189, 248, 0.42) 48%, rgba(20, 184, 166, 0.16) 72%, transparent 100%)",
            opacity: 0.18 + speakGlow * 0.72,
            transform: `scale(${(1 + speakGlow * 0.045).toFixed(4)})`,
          }}
        />

        {/* Circular gradient bezel ring */}
        <div
          style={{
            position: "relative",
            width: outerSize,
            height: outerSize,
            borderRadius: "50%",
            padding: ringPad,
            boxSizing: "border-box",
            background:
              speechLevel > 0.08
                ? "linear-gradient(135deg, #2dd4bf 0%, #38bdf8 52%, #818cf8 100%)"
                : isLight
                  ? "linear-gradient(135deg, rgba(255, 255, 255, 0.96) 0%, rgba(203, 213, 225, 0.95) 100%)"
                  : "linear-gradient(135deg, rgba(148, 163, 184, 0.45) 0%, rgba(56, 189, 248, 0.36) 100%)",
            boxShadow: isLight
              ? "0 18px 42px rgba(15, 23, 42, 0.24), 0 4px 14px rgba(15, 23, 42, 0.12)"
              : "0 20px 48px rgba(0, 0, 0, 0.72), 0 4px 16px rgba(0, 0, 0, 0.5)",
          }}
        >
          <div
            style={{
              width: size,
              height: size,
              borderRadius: "50%",
              overflow: "hidden",
              backgroundColor: isLight ? "#e2e8f0" : "#0f172a",
              boxShadow: isLight
                ? "inset 0 0 0 1.5px rgba(255, 255, 255, 0.7)"
                : "inset 0 0 0 1.5px rgba(255, 255, 255, 0.18)",
            }}
          >
            <Img
              src={joinMediaUrl(mediaBaseUrl, presenter.src)}
              style={{
                width: "100%",
                height: "100%",
                objectFit: "cover",
                objectPosition,
                transform: `translate(${imageOffsetX}%, ${imageOffsetY}%) scale(${imageScale})`,
                display: "block",
              }}
            />
          </div>
        </div>
      </div>

      {presenter.name ? (
        <div
          style={{
            marginTop: 8,
            padding: "3px 11px",
            borderRadius: 999,
            background: isLight ? "rgba(255, 255, 255, 0.92)" : "rgba(9, 13, 24, 0.84)",
            border: isLight ? "1px solid rgba(15, 23, 42, 0.14)" : "1px solid rgba(255, 255, 255, 0.16)",
            boxShadow: isLight ? "0 6px 18px rgba(15, 23, 42, 0.14)" : "0 8px 20px rgba(0, 0, 0, 0.5)",
            color: isLight ? "#0f172a" : "#f1f5f9",
            fontSize: 12.5,
            fontWeight: 600,
            letterSpacing: "0.01em",
            lineHeight: 1.25,
            whiteSpace: "nowrap",
          }}
        >
          {presenter.name}
        </div>
      ) : null}
    </div>
  );
};
