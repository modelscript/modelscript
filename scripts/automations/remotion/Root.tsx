// SPDX-License-Identifier: AGPL-3.0-or-later

import React from "react";
import { Composition, type CalculateMetadataFunction } from "remotion";
import { ProductVideo } from "./ProductVideo.js";
import type { ProductVideoProps } from "./types.js";

const DEFAULT_PROPS: ProductVideoProps = {
  mediaBaseUrl: "http://127.0.0.1:4190",
  timeline: {
    version: 1,
    meta: {
      id: "default",
      name: "ModelScript Product Demo",
      width: 1920,
      height: 1080,
      fps: 60,
      durationFrames: 180,
      durationMs: 3000,
    },
    media: {
      rawVideo: "media/raw/capture.mp4",
      clickSfx: null,
      music: null,
      voiceovers: [],
    },
    tracks: {
      v1: [
        {
          id: "intro-card",
          kind: "intro-card",
          timelineStartFrame: 0,
          timelineEndFrame: 180,
          headline: "ModelScript",
          subheadline: "Browser-Native Engineering & Simulation",
          theme: "dark",
        },
      ],
      v2: [],
      v3: [],
      a1: [],
      a2: [],
      a3: [],
    },
    cameraKeyframes: [{ frame: 0, scale: 1, focusX: 960, focusY: 540 }],
    markers: [],
  },
};

const calculateMetadata: CalculateMetadataFunction<ProductVideoProps> = ({ props }) => {
  const meta = props.timeline?.meta ?? DEFAULT_PROPS.timeline.meta;
  return {
    durationInFrames: Math.max(1, meta.durationFrames),
    fps: Math.max(1, meta.fps),
    width: Math.max(2, meta.width),
    height: Math.max(2, meta.height),
  };
};

export const RemotionRoot: React.FC = () => {
  return (
    <Composition
      id="ProductVideo"
      component={ProductVideo}
      durationInFrames={DEFAULT_PROPS.timeline.meta.durationFrames}
      fps={DEFAULT_PROPS.timeline.meta.fps}
      width={DEFAULT_PROPS.timeline.meta.width}
      height={DEFAULT_PROPS.timeline.meta.height}
      defaultProps={DEFAULT_PROPS}
      calculateMetadata={calculateMetadata}
    />
  );
};
