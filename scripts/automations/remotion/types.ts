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
  brollFiles?: string[];
  clickSfx: string | null;
  whooshSfx?: string | null;
  passSfx?: string | null;
  chimeSfx?: string | null;
  music: string | null;
  voiceovers: string[];
  logoDark?: string | null;
  logoLight?: string | null;
  presenterAvatar?: string | null;
}

export interface PresenterOverlaySpec {
  src: string;
  name?: string | undefined;
  position?: "bottom-right" | "bottom-left" | "top-right" | "top-left" | undefined;
  size?: number | undefined;
  marginX?: number | undefined;
  marginY?: number | undefined;
  objectPosition?: string | undefined;
  imageScale?: number | undefined;
  imageOffsetX?: number | undefined;
  imageOffsetY?: number | undefined;
  showDuringHook?: boolean | undefined;
  showDuringShowcase?: boolean | undefined;
  showDuringOutro?: boolean | undefined;
}

export interface InfoTile {
  title: string;
  subtitle: string;
}

export interface KenBurnsSpec {
  fromScale: number;
  toScale: number;
  fromX: number;
  toX: number;
  fromY: number;
  toY: number;
}

export interface HookCutSpec {
  id: string;
  src: string;
  startFrame: number;
  endFrame: number;
  kicker?: string | undefined;
  headline: string;
  subheadline?: string | undefined;
  basmalaArabic?: string | undefined;
  basmalaEnglish?: string | undefined;
  showLogo?: boolean | undefined;
  glassPanel?: boolean | undefined;
  kenBurns: KenBurnsSpec;
}

export interface HookSectionSpec {
  startFrame: number;
  endFrame: number;
  cuts: HookCutSpec[];
}

export interface CameraKeyframe {
  frame: number;
  scale: number;
  focusX: number;
  focusY: number;
}

export interface ShowcaseClipSpec {
  id: string;
  kind: "video";
  src: string;
  timelineStartFrame: number;
  timelineEndFrame: number;
  localStartFrame: number;
  localEndFrame: number;
  sourceInFrame: number;
  sourceOutFrame: number;
  playbackRate: number;
}

export interface ShowcaseSceneSpec {
  id: string;
  startFrame: number;
  endFrame: number;
  browserUrl: string;
  statusBadge: string;
  transition: "fade" | "slide-right";
  topCropPx?: number | undefined;
  kicker?: string | undefined;
  calloutTitle?: string | undefined;
  calloutSubtitle?: string | undefined;
  clips: ShowcaseClipSpec[];
  cameraKeyframes: CameraKeyframe[];
}

export interface ShowcaseSectionSpec {
  startFrame: number;
  endFrame: number;
  transitionFrames: number;
  scenes: ShowcaseSceneSpec[];
}

export interface OutroSectionSpec {
  startFrame: number;
  endFrame: number;
  headline: string;
  subheadline?: string | undefined;
  cta: string;
  bgVideoSrc?: string | undefined;
  infoTiles?: InfoTile[] | undefined;
}

export interface SpeechInterval {
  startFrame: number;
  endFrame: number;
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
  playbackRate?: number;
}

export interface TimelineMarker {
  id: string;
  label: string;
  frame: number;
  tMs: number;
}

export interface TimelineProject {
  version: number;
  theme?: "dark" | "light" | undefined;
  meta: TimelineMeta;
  media: TimelineMedia;
  hook?: HookSectionSpec | undefined;
  showcase?: ShowcaseSectionSpec | undefined;
  outro?: OutroSectionSpec | undefined;
  presenter?: PresenterOverlaySpec | undefined;
  speechIntervals?: SpeechInterval[] | undefined;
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
