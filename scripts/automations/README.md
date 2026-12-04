# `scripts/automations` — Multi-Track Product Video Pipeline

Extensible Playwright + Kdenlive + Remotion pipeline for capturing 1920×1080 60fps UI workflows and assembling them into both **editable multi-track Kdenlive projects** (`.kdenlive`) and **automated final product videos** (`out/final.mp4`).

## Architecture

Each video has a small, Git-tracked recipe folder under `scripts/automations/videos/<video-id>/` and compiles into a self-contained, gitignored project bundle under `reports/automations/<video-id>/`.

```text
scripts/automations/
├── run.mjs                        # CLI: --stage=capture|assemble|render|all, --new, --studio
├── lib/
│   ├── browser.mjs                # Hardware-GPU WebGL Chromium launcher, 1920x1080 context, static docs server
│   ├── recorder.mjs               # 60fps CDP Page.startScreencast -> ffmpeg recorder + ffprobe + t0 clock
│   ├── cursor-overlay.mjs         # 32px SVG cursor with rAF cubic-bezier smoothing & click glow pulse
│   ├── actions.mjs                # Choreographer (moveTo, clickLocator, drag, scene, waitSpan, event log)
│   ├── registry.mjs               # Auto-discovers videos/<id>/scenario.mjs & legacy scenarios/*.mjs
│   ├── sfx.mjs                    # Pure-Node 48kHz PCM WAV UI SFX (click, whoosh, chime) & ambient pad
│   ├── tts.mjs                    # Neural voiceover synthesis via edge-tts + ffmpeg loudness normalization
│   ├── timeline.mjs               # Canonical multi-track IR builder (timeline.json + captions.srt)
│   ├── exporters/
│   │   └── kdenlive.mjs           # Kdenlive 24.12 (MLT XML) multi-track project exporter
│   └── renderer/
│       └── remotion-render.mjs    # Range-capable HTTP server + @remotion/bundler/@remotion/renderer
├── remotion/
│   ├── index.ts                   # Remotion root registration
│   ├── Root.tsx                   # ProductVideo composition + dynamic calculateMetadata
│   ├── ProductVideo.tsx           # Multi-track React renderer (intro/outro, zoom camera, callouts, captions, audio)
│   └── types.ts                   # TypeScript schema for timeline.json
└── videos/
    └── launch-video/
        ├── scenario.mjs           # Playwright choreography with scene() & waitSpan() cues
        ├── storyboard.json        # Intro/outro cards, narration, callouts, captions, zoom targets, audio config
        └── assets/                # Optional per-video music.*, vo-<scene-id>.wav, sfx-click.wav
```

Generated project bundle layout (`reports/automations/<video-id>/`):

```text
reports/automations/<video-id>/
├── media/
│   ├── raw/capture.mp4            # 60fps raw UI capture
│   └── audio/                     # Synthesized/cached TTS voiceovers, SFX (click/whoosh/chime), ambient pad
├── capture-events.json            # Exact frame-synced scene, click, drag, and wait timestamps
├── timeline.json                  # Canonical multi-track IR shared by Kdenlive and Remotion
├── captions.srt                   # SubRip captions generated from storyboard & scenes
├── project.kdenlive               # Open directly in Kdenlive 24.12 (V1-V3, A1-A3, guides, kdenlivetitle)
└── out/final.mp4                  # Automated Remotion render (1920x1080 @ 60fps H.264 + AAC)
```

## Usage

```bash
# List all discovered video projects & scenarios
pnpm run automate -- --list

# Full 3-stage run: capture -> assemble -> render
pnpm run automate -- launch-video

# Scaffold a new per-video project folder
pnpm run automate -- --new=my-feature-demo

# Fast iteration: re-assemble Kdenlive + timeline from an existing raw MP4 without re-recording
pnpm run automate -- launch-video --stage=assemble --input-video=reports/automations/launch-video/media/raw/capture.mp4

# Open the assembled project in Kdenlive for manual polish
kdenlive reports/automations/launch-video/project.kdenlive

# Render final MP4 from an assembled timeline via Remotion
pnpm run automate -- launch-video --stage=render

# Preview / scrub interactively in Remotion Studio
pnpm run automate -- launch-video --studio
```

### CLI Options

| Flag                                     | Default                       | Description                                                                                      |
| :--------------------------------------- | :---------------------------- | :----------------------------------------------------------------------------------------------- |
| `--list`, `-l`                           | —                             | List all discovered video projects and scenarios                                                 |
| `--new=<video-id>`                       | —                             | Scaffold `scripts/automations/videos/<video-id>/` (`scenario.mjs`, `storyboard.json`, `assets/`) |
| `--stage=capture\|assemble\|render\|all` | `all`                         | Run a single stage or the full pipeline                                                          |
| `--input-video=<path>`                   | —                             | Use an existing `.mp4` for `assemble`/`render` without running Playwright                        |
| `--no-kdenlive`                          | `false`                       | Skip generating `project.kdenlive` during `assemble`                                             |
| `--no-remotion`                          | `false`                       | Skip rendering `out/final.mp4` during `render`/`all`                                             |
| `--no-tts`                               | `false`                       | Skip neural `edge-tts` voiceover synthesis during `assemble`                                     |
| `--studio`                               | `false`                       | Launch Remotion Studio with the assembled `timeline.json`                                        |
| `--url=<url>`                            | Scenario default / auto-serve | Target URL to record                                                                             |
| `--theme=light\|dark`                    | `light`                       | Sets browser `colorScheme` and VitePress appearance                                              |
| `--fps=<n>`                              | `60`                          | Target frame rate                                                                                |
| `--out-dir=<path>`                       | `reports/automations`         | Root directory for generated project bundles                                                     |
| `--steps=<n>`                            | `30`                          | Default Playwright mouse movement `steps`                                                        |
| `--headed`                               | `false`                       | Show the Chromium window during capture                                                          |
| `--no-auto-serve`                        | `false`                       | Disable automatic local static server fallback for `apps/docs`                                   |
