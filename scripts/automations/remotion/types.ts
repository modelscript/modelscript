// SPDX-License-Identifier: AGPL-3.0-or-later

export interface TimelineMeta {
  id: string;
  name: string;
  subtitle?: string;
  width: number;
  height: number;
  fps: number;
  durationFrames: number;
  durationMs: number;
}

export interface TimelineMedia {
  rawVideo: string;
  clickSfx: string | null;
  whooshSfx?: string | null;
  chimeSfx?: string | null;
  music: string | null;
  voiceovers: string[];
  logoDark?: string | null;
  logoLight?: string | null;
}

export interface InfoTile {
  title: string;
  subtitle: string;
}

export interface V1Clip {
  id: string;
  kind: "intro-card" | "video" | "explainer-card" | "broll" | "outro-card";
  timelineStartFrame: number;
  timelineEndFrame: number;
  src?: string;
  sourceInFrame?: number;
  sourceOutFrame?: number;
  playbackRate?: number;
  kicker?: string;
  headline?: string;
  subheadline?: string;
  bgVideoSrc?: string;
  bullets?: string[];
  catalogGrid?: boolean;
  infoTiles?: InfoTile[];
  cta?: string;
  theme?: "light" | "dark" | string;
  template?: "zonotope" | "digital-thread" | "ai-mcp" | string;
  basmalaArabic?: string;
  basmalaEnglish?: string;
}

export interface V2CalloutClip {
  id: string;
  startFrame: number;
  endFrame: number;
  title: string;
  subtitle: string;
  position: string;
  kicker?: string;
  bullets?: string[];
  bgVideoSrc?: string;
  catalogGrid?: boolean;
}

export interface V3CaptionClip {
  id: string;
  startFrame: number;
  endFrame: number;
  text: string;
}

export interface AudioClip {
  id: string;
  src: string;
  startFrame: number;
  endFrame: number;
  volume: number;
  duckVolume?: number;
}

export interface CameraKeyframe {
  frame: number;
  scale: number;
  focusX: number;
  focusY: number;
}

export interface TimelineMarker {
  id: string;
  label: string;
  frame: number;
  tMs: number;
}

export interface TimelineProject {
  version: number;
  meta: TimelineMeta;
  media: TimelineMedia;
  tracks: {
    v1: V1Clip[];
    v2: V2CalloutClip[];
    v3: V3CaptionClip[];
    a1: AudioClip[];
    a2: AudioClip[];
    a3: AudioClip[];
  };
  cameraKeyframes: CameraKeyframe[];
  markers: TimelineMarker[];
}

export type ProductVideoProps = {
  timeline: TimelineProject;
  mediaBaseUrl: string;
};
