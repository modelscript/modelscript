// SPDX-License-Identifier: AGPL-3.0-or-later

import React, { useMemo } from "react";
import { AbsoluteFill, Audio, Sequence, useCurrentFrame, useVideoConfig } from "remotion";
import { BrowserShowcase } from "./components/BrowserShowcase.js";
import { HookSequence } from "./components/HookSequence.js";
import { OutroLockup } from "./components/OutroLockup.js";
import { PresenterOverlay } from "./components/PresenterOverlay.js";
import { LIGHT_BG, OBSIDIAN_BG, SANS_FONT_STACK, joinMediaUrl } from "./components/StudioBackdrop.js";
import { buildSpeechEnvelopeRegions, computeSmoothDuckedVolume } from "./lib/audio-ducking.js";
import type {
  AudioClip,
  HookSectionSpec,
  OutroSectionSpec,
  ProductVideoProps,
  ShowcaseSectionSpec,
  V3CaptionClip,
} from "./types.js";

/**
 * Synthesizes a fallback 3-act layout if a minimal/legacy `timeline.json` (e.g. `DEFAULT_PROPS`)
 * is loaded in Remotion Studio without pre-assembled `hook` / `showcase` / `outro` blocks.
 */
function deriveFallbackActs(timeline: ProductVideoProps["timeline"]): {
  hook?: HookSectionSpec | undefined;
  showcase?: ShowcaseSectionSpec | undefined;
  outro?: OutroSectionSpec | undefined;
} {
  let hook = timeline.hook;
  if (!hook) {
    const brolls = timeline.tracks.v1.filter((c) => c.kind === "broll" || c.kind === "intro-card");
    if (brolls.length > 0) {
      const startFrame = brolls[0]?.timelineStartFrame ?? 0;
      const endFrame = brolls[brolls.length - 1]?.timelineEndFrame ?? 180;
      hook = {
        startFrame,
        endFrame,
        cuts: brolls.map((b, idx) => ({
          id: b.id,
          src: b.src ?? b.bgVideoSrc ?? "",
          startFrame: b.timelineStartFrame,
          endFrame: b.timelineEndFrame,
          kicker: b.kicker,
          headline: b.headline ?? "ModelScript",
          subheadline: b.subheadline,
          basmalaArabic: b.basmalaArabic,
          basmalaEnglish: b.basmalaEnglish,
          showLogo: b.kind === "intro-card",
          kenBurns: {
            fromScale: idx % 2 === 0 ? 1.0 : 1.07,
            toScale: idx % 2 === 0 ? 1.07 : 1.0,
            fromX: 0,
            toX: 0,
            fromY: 0,
            toY: 0,
          },
        })),
      };
    }
  }

  let showcase = timeline.showcase;
  if (!showcase) {
    const videos = timeline.tracks.v1.filter((c) => c.kind === "video" && c.src);
    if (videos.length > 0) {
      const startFrame = videos[0]?.timelineStartFrame ?? 0;
      const endFrame = videos[videos.length - 1]?.timelineEndFrame ?? startFrame + 60;
      showcase = {
        startFrame,
        endFrame,
        transitionFrames: 18,
        scenes: [
          {
            id: "fallback-showcase",
            startFrame,
            endFrame,
            browserUrl: "modelscript.org/studio",
            statusBadge: "WASM · Live",
            transition: "fade",
            clips: videos.map((v) => ({
              id: v.id,
              kind: "video",
              src: v.src ?? "",
              timelineStartFrame: v.timelineStartFrame,
              timelineEndFrame: v.timelineEndFrame,
              localStartFrame: v.timelineStartFrame - startFrame,
              localEndFrame: v.timelineEndFrame - startFrame,
              sourceInFrame: v.sourceInFrame ?? 0,
              sourceOutFrame: v.sourceOutFrame ?? 60,
              playbackRate: v.playbackRate ?? 1,
            })),
            cameraKeyframes: [{ frame: 0, scale: 1, focusX: 960, focusY: 540 }],
          },
        ],
      };
    }
  }

  let outro = timeline.outro;
  if (!outro) {
    const outroClip = timeline.tracks.v1.find((c) => c.kind === "outro-card");
    if (outroClip) {
      outro = {
        startFrame: outroClip.timelineStartFrame,
        endFrame: outroClip.timelineEndFrame,
        headline: outroClip.headline ?? "Democratizing Physical AI. Proved by Physics.",
        subheadline: outroClip.subheadline,
        cta: outroClip.cta ?? "modelscript.org",
        bgVideoSrc: outroClip.bgVideoSrc,
        infoTiles: outroClip.infoTiles,
      };
    }
  }

  return { hook, showcase, outro };
}

const SubtitleOverlay: React.FC<{
  clips: V3CaptionClip[];
  theme?: "dark" | "light";
  hasPresenter?: boolean;
}> = ({ clips, theme = "dark", hasPresenter = false }) => {
  const frame = useCurrentFrame();
  if (!clips.length) return null;
  const active = clips.find((c) => frame >= c.startFrame && frame < c.endFrame);
  if (!active?.text) return null;
  const isLight = theme === "light";

  return (
    <div
      style={{
        position: "absolute",
        left: 160,
        right: hasPresenter ? 240 : 160,
        bottom: 24,
        display: "flex",
        justifyContent: "center",
        pointerEvents: "none",
        zIndex: 40,
      }}
    >
      <div
        style={{
          maxWidth: hasPresenter ? 1200 : 1320,
          padding: "10px 24px",
          borderRadius: 12,
          background: isLight ? "rgba(255, 255, 255, 0.95)" : "rgba(9, 13, 24, 0.90)",
          border: isLight ? "1px solid rgba(15, 23, 42, 0.14)" : "1px solid rgba(255, 255, 255, 0.14)",
          boxShadow: isLight ? "0 12px 32px rgba(15, 23, 42, 0.14)" : "0 12px 32px rgba(0, 0, 0, 0.55)",
          color: isLight ? "#0f172a" : "#f8fafc",
          fontFamily: SANS_FONT_STACK,
          fontSize: 23,
          fontWeight: isLight ? 600 : 500,
          lineHeight: 1.38,
          textAlign: "center",
          textShadow: isLight ? "none" : "0 1px 4px rgba(0, 0, 0, 0.85)",
        }}
      >
        {active.text}
      </div>
    </div>
  );
};

export const ProductVideo: React.FC<ProductVideoProps> = ({ timeline, mediaBaseUrl }) => {
  const { fps, durationInFrames } = useVideoConfig();
  const { tracks, media, speechIntervals, presenter } = timeline;
  const theme: "dark" | "light" = timeline.theme === "light" ? "light" : "dark";
  const isLight = theme === "light";
  const frame = useCurrentFrame();
  void frame;
  const logoUrl = joinMediaUrl(
    mediaBaseUrl,
    isLight
      ? (media.logoLight ?? media.logoDark ?? "media/overlays/ms-logo.png")
      : (media.logoDark ?? "media/overlays/ms-logo-on-dark.png"),
  );

  const { hook, showcase, outro } = useMemo(() => deriveFallbackActs(timeline), [timeline]);
  const mergedSpeech = useMemo(
    () => buildSpeechEnvelopeRegions(speechIntervals, tracks.a1, fps),
    [speechIntervals, tracks.a1, fps],
  );

  const renderMusicClip = (clip: AudioClip) => {
    const duration = Math.max(1, clip.endFrame - clip.startFrame);
    const baseVol = clip.volume ?? 0.16;
    const duckVol = clip.duckVolume ?? 0.048;
    return (
      <Sequence key={clip.id} from={clip.startFrame} durationInFrames={duration}>
        <Audio
          src={joinMediaUrl(mediaBaseUrl, clip.src)}
          volume={(localFrame) =>
            computeSmoothDuckedVolume({
              localFrame,
              clipStartFrame: clip.startFrame,
              clipDurationFrames: duration,
              baseVol,
              duckVol,
              mergedSpeech,
              fps,
            })
          }
        />
      </Sequence>
    );
  };

  return (
    <AbsoluteFill style={{ backgroundColor: isLight ? LIGHT_BG : OBSIDIAN_BG }}>
      {/* Act 1 (10–15s): Fast 2–3s OffthreadVideo B-Roll Hook + Vignette + Film Grain + Kinetic Type */}
      {hook ? (
        <Sequence from={hook.startFrame} durationInFrames={Math.max(1, hook.endFrame - hook.startFrame)}>
          <HookSequence hook={hook} mediaBaseUrl={mediaBaseUrl} logoUrl={logoUrl} theme={theme} />
        </Sequence>
      ) : null}

      {/* Act 2 (35–45s): Sleek Rounded Browser Showcase via @remotion/transitions */}
      {showcase ? (
        <Sequence from={showcase.startFrame} durationInFrames={Math.max(1, showcase.endFrame - showcase.startFrame)}>
          <BrowserShowcase
            showcase={showcase}
            mediaBaseUrl={mediaBaseUrl}
            hideCalloutPill={tracks.v3.length > 0}
            theme={theme}
          />
        </Sequence>
      ) : null}

      {/* Act 3 (5–10s): Product Logo, Visionary Tagline & Call-To-Action Lockup */}
      {outro ? (
        <Sequence from={outro.startFrame} durationInFrames={Math.max(1, outro.endFrame - outro.startFrame)}>
          <OutroLockup outro={outro} mediaBaseUrl={mediaBaseUrl} logoUrl={logoUrl} theme={theme} />
        </Sequence>
      ) : null}

      {/* V3: Burned-in English Subtitle Overlay */}
      <SubtitleOverlay clips={tracks.v3} theme={theme} hasPresenter={Boolean(presenter?.src)} />

      {/* V4: Circular Presenter Avatar Overlay (bottom-right with voice-reactive speaking halo) */}
      <PresenterOverlay
        presenter={presenter}
        mediaBaseUrl={mediaBaseUrl}
        mergedSpeech={mergedSpeech}
        hook={hook}
        showcase={showcase}
        outro={outro}
        totalDurationFrames={durationInFrames}
        theme={theme}
      />

      {/* A1: Pause-Synced Voiceover Stems */}
      {tracks.a1.map((clip) => {
        const duration = Math.max(1, clip.endFrame - clip.startFrame);
        return (
          <Sequence key={clip.id} from={clip.startFrame} durationInFrames={duration}>
            <Audio src={joinMediaUrl(mediaBaseUrl, clip.src)} volume={clip.volume ?? 1} />
          </Sequence>
        );
      })}

      {/* A2: Subtle Pitch-Varied UI Micro-Taps, Transition Air Cushions & Verification Harmonics */}
      {tracks.a2.map((clip) => {
        const duration = Math.max(1, clip.endFrame - clip.startFrame);
        return (
          <Sequence key={clip.id} from={clip.startFrame} durationInFrames={duration}>
            <Audio
              src={joinMediaUrl(mediaBaseUrl, clip.src)}
              volume={clip.volume ?? 0.24}
              playbackRate={clip.playbackRate ?? 1}
            />
          </Sequence>
        );
      })}

      {/* A3: Background Music Bed with Smooth Lookahead Sidechain Ducking */}
      {tracks.a3.map(renderMusicClip)}
    </AbsoluteFill>
  );
};
