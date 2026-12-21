// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Kdenlive 24.12 (MLT 7.x XML) multi-track project exporter.
 *
 * Generates `<projectOutDir>/project.kdenlive` with relative media paths,
 * native editable `kdenlivetitle` cards/callouts/captions, click SFX on A2,
 * voiceover on A1, music on A3, and timeline guides for every scene beat.
 */

import fs from "node:fs";
import path from "node:path";

/**
 * Escapes XML text and attribute values.
 *
 * @param {string} value
 * @returns {string}
 */
function escapeXml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

/**
 * Sanitizes text for inclusion inside an XML CDATA block.
 *
 * @param {string} value
 * @returns {string}
 */
function escapeCdata(value) {
  return String(value).replaceAll("]]>", "]]]]><![CDATA[>");
}

/**
 * Converts a frame index at `fps` to an MLT timecode string `HH:MM:SS.mmm`.
 *
 * @param {number} frame
 * @param {number} fps
 * @returns {string}
 */
export function framesToTimecode(frame, fps) {
  const safeFps = fps > 0 ? fps : 60;
  const totalMs = Math.max(0, Math.round((frame * 1000) / safeFps));
  const hours = Math.floor(totalMs / 3_600_000);
  const minutes = Math.floor((totalMs % 3_600_000) / 60_000);
  const seconds = Math.floor((totalMs % 60_000) / 1000);
  const millis = totalMs % 1000;
  return (
    `${String(hours).padStart(2, "0")}:` +
    `${String(minutes).padStart(2, "0")}:` +
    `${String(seconds).padStart(2, "0")}.` +
    `${String(millis).padStart(3, "0")}`
  );
}

/**
 * Wraps `<kdenlivetitle>` XML into an MLT `kdenlivetitle` producer.
 *
 * @param {{
 *   id: string,
 *   clipName: string,
 *   durationFrames: number,
 *   fps: number,
 *   width: number,
 *   height: number,
 *   itemsXml: string,
 * }} opts
 * @returns {string}
 */
function buildTitleProducer(opts) {
  const dur = Math.max(1, opts.durationFrames);
  const outTc = framesToTimecode(Math.max(0, dur - 1), opts.fps);
  const titleDoc = `<kdenlivetitle duration="${dur}" LC_NUMERIC="C" width="${opts.width}" height="${opts.height}" out="${dur - 1}">${opts.itemsXml}<startviewport rect="0,0,${opts.width},${opts.height}"/><endviewport rect="0,0,${opts.width},${opts.height}"/><background color="0,0,0,0"/></kdenlivetitle>`;

  return [
    `  <producer id="${escapeXml(opts.id)}" in="00:00:00.000" out="${outTc}">`,
    `    <property name="length">${dur}</property>`,
    `    <property name="eof">pause</property>`,
    `    <property name="resource"/>`,
    `    <property name="progressive">1</property>`,
    `    <property name="aspect_ratio">1</property>`,
    `    <property name="seekable">1</property>`,
    `    <property name="mlt_service">kdenlivetitle</property>`,
    `    <property name="kdenlive:clipname">${escapeXml(opts.clipName)}</property>`,
    `    <property name="kdenlive:clip_type">2</property>`,
    `    <property name="xmldata"><![CDATA[${escapeCdata(titleDoc)}]]></property>`,
    `  </producer>`,
  ].join("\n");
}

/**
 * Builds `<kdenlivetitle>` items for an intro or outro full-screen title card.
 *
 * @param {{ headline: string, subline: string, width: number, height: number, theme?: string }} opts
 * @returns {string}
 */
function buildFullCardTitleItems(opts) {
  const isLight = opts.theme === "light";
  const bg = isLight ? "248,250,252,255" : "24,24,27,255";
  const fg = isLight ? "15,23,42,255" : "248,250,252,255";
  const subFg = isLight ? "71,85,105,255" : "148,163,184,255";
  const accent = "56,189,248,255";
  const cx = Math.round(opts.width / 2);
  const cy = Math.round(opts.height / 2);

  return [
    `<item type="QGraphicsRectItem" z-index="0">`,
    `<position x="0" y="0"><transform zoom="100">1,0,0,0,1,0,0,0,1</transform></position>`,
    `<content brushcolor="${bg}" pencolor="0,0,0,0" penwidth="0" rect="0,0,${opts.width},${opts.height}"/>`,
    `</item>`,
    `<item type="QGraphicsRectItem" z-index="1">`,
    `<position x="${cx - 60}" y="${cy - 110}"><transform zoom="100">1,0,0,0,1,0,0,0,1</transform></position>`,
    `<content brushcolor="${accent}" pencolor="0,0,0,0" penwidth="0" rect="0,0,120,6"/>`,
    `</item>`,
    `<item type="QGraphicsTextItem" z-index="2">`,
    `<position x="${cx - 650}" y="${cy - 75}"><transform zoom="100">1,0,0,0,1,0,0,0,1</transform></position>`,
    `<content font="Inter" font-size="72" font-weight="700" font-color="${fg}" alignment="4" box-width="1300">${escapeXml(opts.headline)}</content>`,
    `</item>`,
    `<item type="QGraphicsTextItem" z-index="3">`,
    `<position x="${cx - 650}" y="${cy + 30}"><transform zoom="100">1,0,0,0,1,0,0,0,1</transform></position>`,
    `<content font="Inter" font-size="32" font-weight="400" font-color="${subFg}" alignment="4" box-width="1300">${escapeXml(opts.subline)}</content>`,
    `</item>`,
  ].join("");
}

/**
 * Builds `<kdenlivetitle>` items for a translucent V2 callout badge.
 *
 * @param {{ title: string, subtitle: string, position: string, width: number }} opts
 * @returns {string}
 */
function buildCalloutTitleItems(opts) {
  const boxW = 460;
  const boxH = opts.subtitle ? 96 : 64;
  const x = 44;
  const y = 1080 - boxH - 110;

  return [
    `<item type="QGraphicsRectItem" z-index="0">`,
    `<position x="${x}" y="${y}"><transform zoom="100">1,0,0,0,1,0,0,0,1</transform></position>`,
    `<content brushcolor="24,24,27,225" pencolor="56,189,248,180" penwidth="2" rect="0,0,${boxW},${boxH}"/>`,
    `</item>`,
    `<item type="QGraphicsTextItem" z-index="1">`,
    `<position x="${x + 22}" y="${y + 14}"><transform zoom="100">1,0,0,0,1,0,0,0,1</transform></position>`,
    `<content font="Inter" font-size="22" font-weight="700" font-color="248,250,252,255">${escapeXml(opts.title)}</content>`,
    `</item>`,
    opts.subtitle
      ? `<item type="QGraphicsTextItem" z-index="2"><position x="${x + 22}" y="${y + 48}"><transform zoom="100">1,0,0,0,1,0,0,0,1</transform></position><content font="Inter" font-size="16" font-weight="400" font-color="161,161,170,255">${escapeXml(opts.subtitle)}</content></item>`
      : "",
  ].join("");
}

/**
 * Builds `<kdenlivetitle>` items for a V3 bottom subtitle caption bar.
 *
 * @param {{ text: string, width: number, height: number }} opts
 * @returns {string}
 */
function buildCaptionTitleItems(opts) {
  const barW = 1360;
  const barH = 74;
  const x = Math.round((opts.width - barW) / 2);
  const y = opts.height - barH - 48;

  return [
    `<item type="QGraphicsRectItem" z-index="0">`,
    `<position x="${x}" y="${y}"><transform zoom="100">1,0,0,0,1,0,0,0,1</transform></position>`,
    `<content brushcolor="10,14,23,215" pencolor="255,255,255,35" penwidth="1" rect="0,0,${barW},${barH}"/>`,
    `</item>`,
    `<item type="QGraphicsTextItem" z-index="1">`,
    `<position x="${x + 24}" y="${y + 18}"><transform zoom="100">1,0,0,0,1,0,0,0,1</transform></position>`,
    `<content font="Inter" font-size="25" font-weight="500" font-color="248,250,252,255" alignment="4" box-width="${barW - 48}">${escapeXml(opts.text)}</content>`,
    `</item>`,
  ].join("");
}

/**
 * Serializes a single Kdenlive track (two playlists + a track tractor).
 *
 * @param {{
 *   index: number,
 *   name: string,
 *   isAudio: boolean,
 *   fps: number,
 *   entries: Array<{ producerId: string, startFrame: number, endFrame: number, inFrame?: number, outFrame?: number }>,
 * }} track
 * @returns {string}
 */
function buildTrackXml(track) {
  const sorted = [...track.entries].sort((a, b) => a.startFrame - b.startFrame);
  const playlistAId = `playlist_${track.index * 2}`;
  const playlistBId = `playlist_${track.index * 2 + 1}`;
  const tractorId = `tractor_${track.index}`;

  /** @type {string[]} */
  const items = [];
  let cursor = 0;

  for (const entry of sorted) {
    if (entry.endFrame <= cursor) {
      continue;
    }
    const effectiveStart = Math.max(cursor, entry.startFrame);
    if (effectiveStart > cursor) {
      const gapDur = framesToTimecode(effectiveStart - cursor, track.fps);
      items.push(`    <blank length="${gapDur}"/>`);
    }
    const clipLen = Math.max(1, entry.endFrame - effectiveStart);
    const inTc = framesToTimecode(entry.inFrame ?? 0, track.fps);
    const outTc = framesToTimecode((entry.inFrame ?? 0) + clipLen - 1, track.fps);
    items.push(`    <entry producer="${escapeXml(entry.producerId)}" in="${inTc}" out="${outTc}"/>`);
    cursor = effectiveStart + clipLen;
  }

  const audioTrackProps = track.isAudio
    ? [
        `    <property name="kdenlive:audio_track">1</property>`,
        `    <property name="kdenlive:trackheight">62</property>`,
        `    <property name="kdenlive:timeline_active">1</property>`,
        `    <property name="kdenlive:collapsed">0</property>`,
      ].join("\n")
    : [
        `    <property name="kdenlive:trackheight">68</property>`,
        `    <property name="kdenlive:timeline_active">1</property>`,
        `    <property name="kdenlive:collapsed">0</property>`,
      ].join("\n");

  return [
    `  <playlist id="${playlistAId}">`,
    track.isAudio ? `    <property name="kdenlive:audio_track">1</property>` : "",
    ...items,
    `  </playlist>`,
    `  <playlist id="${playlistBId}">`,
    track.isAudio ? `    <property name="kdenlive:audio_track">1</property>` : "",
    `  </playlist>`,
    `  <tractor id="${tractorId}" in="00:00:00.000">`,
    audioTrackProps,
    `    <property name="kdenlive:track_name">${escapeXml(track.name)}</property>`,
    `    <track hide="${track.isAudio ? "video" : "audio"}" producer="${playlistAId}"/>`,
    `    <track hide="${track.isAudio ? "video" : "audio"}" producer="${playlistBId}"/>`,
    `  </tractor>`,
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Exports a canonical `timeline.json` object into `<projectOutDir>/project.kdenlive`.
 *
 * @param {Record<string, unknown>} timeline
 * @param {string} projectOutDir
 * @returns {string} Path to generated `project.kdenlive`
 */
export function exportKdenliveProject(timeline, projectOutDir) {
  const meta = /** @type {Record<string, unknown>} */ (timeline.meta ?? {});
  const tracks = /** @type {Record<string, Array<Record<string, unknown>>>} */ (timeline.tracks ?? {});
  const media = /** @type {Record<string, unknown>} */ (timeline.media ?? {});
  const markers = Array.isArray(timeline.markers) ? timeline.markers : [];

  const fps = typeof meta.fps === "number" && meta.fps > 0 ? meta.fps : 60;
  const width = typeof meta.width === "number" ? meta.width : 1920;
  const height = typeof meta.height === "number" ? meta.height : 1080;
  const durationFrames = Math.max(1, typeof meta.durationFrames === "number" ? meta.durationFrames : 60);
  const totalOutTc = framesToTimecode(Math.max(0, durationFrames - 1), fps);

  const isIntFps = Math.abs(fps - Math.round(fps)) < 1e-4;
  const fpsNum = isIntFps ? Math.round(fps) : Math.round(fps * 1000);
  const fpsDen = isIntFps ? 1 : 1000;

  /** @type {string[]} */
  const producersXml = [];
  /** @type {string[]} */
  const binProducers = [];

  // 0. Black track background
  producersXml.push(
    [
      `  <producer id="black_track" in="00:00:00.000" out="${totalOutTc}">`,
      `    <property name="length">${durationFrames}</property>`,
      `    <property name="eof">pause</property>`,
      `    <property name="resource">0</property>`,
      `    <property name="aspect_ratio">1</property>`,
      `    <property name="mlt_service">color</property>`,
      `    <property name="mlt_image_format">rgba</property>`,
      `    <property name="set.test_audio">0</property>`,
      `  </producer>`,
    ].join("\n"),
  );

  // 1. Raw UI capture chain (1x playback)
  const rawVideoRel = typeof media.rawVideo === "string" ? media.rawVideo : "media/raw/capture.mp4";
  producersXml.push(
    [
      `  <chain id="chain_capture" out="${totalOutTc}">`,
      `    <property name="resource">${escapeXml(rawVideoRel)}</property>`,
      `    <property name="mlt_service">avformat-novalidate</property>`,
      `    <property name="kdenlive:clipname">UI Capture (60fps)</property>`,
      `    <property name="kdenlive:clip_type">1</property>`,
      `  </chain>`,
    ].join("\n"),
  );
  binProducers.push("chain_capture");

  // Optional timewarp producers for speed-ramped segments
  /** @type {Map<string, string>} */
  const warpProducerIds = new Map();
  /** @type {Map<string, string>} */
  const brollChainIds = new Map();
  const v1Clips = Array.isArray(tracks.v1) ? tracks.v1 : [];
  for (const clip of v1Clips) {
    if (clip.kind === "broll" && typeof clip.src === "string" && clip.src) {
      if (!brollChainIds.has(clip.src)) {
        const bid = `chain_broll_${brollChainIds.size + 1}`;
        brollChainIds.set(clip.src, bid);
        producersXml.push(
          [
            `  <chain id="${bid}" out="${totalOutTc}">`,
            `    <property name="resource">${escapeXml(clip.src)}</property>`,
            `    <property name="mlt_service">avformat-novalidate</property>`,
            `    <property name="kdenlive:clipname">${escapeXml(String(clip.headline || clip.id || "B-Roll"))}</property>`,
            `    <property name="kdenlive:clip_type">1</property>`,
            `  </chain>`,
          ].join("\n"),
        );
        binProducers.push(bid);
      }
      continue;
    }
    if (clip.kind === "video") {
      const rate = typeof clip.playbackRate === "number" ? clip.playbackRate : 1;
      if (Math.abs(rate - 1) > 0.01) {
        const key = `${rate.toFixed(2)}:${String(clip.src ?? rawVideoRel)}`;
        if (!warpProducerIds.has(key)) {
          const warpId = `producer_warp_${warpProducerIds.size + 1}`;
          warpProducerIds.set(key, warpId);
          producersXml.push(
            [
              `  <producer id="${warpId}" in="00:00:00.000" out="${totalOutTc}">`,
              `    <property name="resource">${escapeXml(`${rate}:${String(clip.src ?? rawVideoRel)}`)}</property>`,
              `    <property name="warp_speed">${rate}</property>`,
              `    <property name="warp_resource">${escapeXml(String(clip.src ?? rawVideoRel))}</property>`,
              `    <property name="mlt_service">timewarp</property>`,
              `    <property name="kdenlive:clipname">UI Capture (${rate}x)</property>`,
              `  </producer>`,
            ].join("\n"),
          );
          binProducers.push(warpId);
        }
      }
    }
  }

  // 2. Audio chains
  /** @type {Map<string, string>} */
  const audioChainIds = new Map();
  const registerAudioChain = (relPath, clipName) => {
    if (!relPath || audioChainIds.has(relPath)) return audioChainIds.get(relPath);
    const id = `chain_audio_${audioChainIds.size + 1}`;
    audioChainIds.set(relPath, id);
    producersXml.push(
      [
        `  <chain id="${id}" out="${totalOutTc}">`,
        `    <property name="resource">${escapeXml(relPath)}</property>`,
        `    <property name="mlt_service">avformat-novalidate</property>`,
        `    <property name="kdenlive:clipname">${escapeXml(clipName)}</property>`,
        `    <property name="kdenlive:clip_type">1</property>`,
        `  </chain>`,
      ].join("\n"),
    );
    binProducers.push(id);
    return id;
  };

  if (typeof media.clickSfx === "string") {
    registerAudioChain(media.clickSfx, "UI Click SFX");
  }
  if (typeof media.whooshSfx === "string") {
    registerAudioChain(media.whooshSfx, "Transition Whoosh SFX");
  }
  if (typeof media.chimeSfx === "string") {
    registerAudioChain(media.chimeSfx, "Reveal Chime SFX");
  }
  if (typeof media.music === "string") {
    registerAudioChain(media.music, "Music Bed");
  }
  if (Array.isArray(media.voiceovers)) {
    for (const voRel of media.voiceovers) {
      if (typeof voRel === "string") {
        registerAudioChain(voRel, path.basename(voRel));
      }
    }
  }

  // 2b. Optional presenter portrait producer in main bin
  if (typeof media.presenterAvatar === "string" && media.presenterAvatar) {
    producersXml.push(
      [
        `  <producer id="image_presenter" in="00:00:00.000" out="${totalOutTc}">`,
        `    <property name="length">${durationFrames}</property>`,
        `    <property name="eof">pause</property>`,
        `    <property name="resource">${escapeXml(media.presenterAvatar)}</property>`,
        `    <property name="mlt_service">qimage</property>`,
        `    <property name="kdenlive:clipname">Presenter Avatar</property>`,
        `    <property name="kdenlive:clip_type">2</property>`,
        `  </producer>`,
      ].join("\n"),
    );
    binProducers.push("image_presenter");
  }

  // 3. Build V1 entries + intro/outro kdenlivetitle producers
  /** @type {Array<{ producerId: string, startFrame: number, endFrame: number, inFrame?: number }>} */
  const v1Entries = [];
  for (const clip of v1Clips) {
    const startFrame = Number(clip.timelineStartFrame) || 0;
    const endFrame = Math.max(startFrame + 1, Number(clip.timelineEndFrame) || startFrame + 1);
    const dur = endFrame - startFrame;

    if (clip.kind === "intro-card") {
      const pid = "title_intro";
      producersXml.push(
        buildTitleProducer({
          id: pid,
          clipName: "Intro Card",
          durationFrames: dur,
          fps,
          width,
          height,
          itemsXml: buildFullCardTitleItems({
            headline: String(clip.headline ?? meta.name ?? "ModelScript"),
            subline: String(clip.subheadline ?? ""),
            width,
            height,
            theme: String(clip.theme ?? "dark"),
          }),
        }),
      );
      binProducers.push(pid);
      v1Entries.push({ producerId: pid, startFrame, endFrame, inFrame: 0 });
    } else if (clip.kind === "explainer-card") {
      const pid = `title_explainer_${String(clip.id ?? startFrame).replace(/[^a-zA-Z0-9_]/g, "_")}`;
      producersXml.push(
        buildTitleProducer({
          id: pid,
          clipName: `Explainer: ${String(clip.headline ?? clip.template ?? "Card")}`,
          durationFrames: dur,
          fps,
          width,
          height,
          itemsXml: buildFullCardTitleItems({
            headline: String(clip.headline ?? "ModelScript"),
            subline: String(clip.subheadline ?? ""),
            width,
            height,
            theme: "dark",
          }),
        }),
      );
      binProducers.push(pid);
      v1Entries.push({ producerId: pid, startFrame, endFrame, inFrame: 0 });
    } else if (clip.kind === "outro-card") {
      const pid = "title_outro";
      producersXml.push(
        buildTitleProducer({
          id: pid,
          clipName: "Outro Card",
          durationFrames: dur,
          fps,
          width,
          height,
          itemsXml: buildFullCardTitleItems({
            headline: String(clip.headline ?? "Try ModelScript"),
            subline: String(clip.cta ?? "modelscript.org"),
            width,
            height,
            theme: String(clip.theme ?? "dark"),
          }),
        }),
      );
      binProducers.push(pid);
      v1Entries.push({ producerId: pid, startFrame, endFrame, inFrame: 0 });
    } else if (clip.kind === "broll" && typeof clip.src === "string" && clip.src) {
      const brollId = brollChainIds.get(clip.src);
      if (brollId) {
        v1Entries.push({
          producerId: brollId,
          startFrame,
          endFrame,
          inFrame: 0,
        });
      }
    } else if (clip.kind === "video") {
      const rate = typeof clip.playbackRate === "number" ? clip.playbackRate : 1;
      const src = String(clip.src ?? rawVideoRel);
      const sourceIn = Number(clip.sourceInFrame) || 0;
      if (Math.abs(rate - 1) > 0.01) {
        const key = `${rate.toFixed(2)}:${src}`;
        const warpId = warpProducerIds.get(key) ?? "chain_capture";
        v1Entries.push({
          producerId: warpId,
          startFrame,
          endFrame,
          inFrame: Math.round(sourceIn / rate),
        });
      } else {
        v1Entries.push({
          producerId: "chain_capture",
          startFrame,
          endFrame,
          inFrame: sourceIn,
        });
      }
    }
  }

  // 4. V2 Callout title producers
  /** @type {Array<{ producerId: string, startFrame: number, endFrame: number, inFrame?: number }>} */
  const v2Entries = [];
  const v2Clips = Array.isArray(tracks.v2) ? tracks.v2 : [];
  v2Clips.forEach((clip, idx) => {
    const startFrame = Number(clip.startFrame) || 0;
    const endFrame = Math.max(startFrame + 1, Number(clip.endFrame) || startFrame + 1);
    const pid = `title_callout_${idx + 1}`;
    producersXml.push(
      buildTitleProducer({
        id: pid,
        clipName: `Callout: ${String(clip.title ?? idx + 1)}`,
        durationFrames: endFrame - startFrame,
        fps,
        width,
        height,
        itemsXml: buildCalloutTitleItems({
          title: String(clip.title ?? ""),
          subtitle: String(clip.subtitle ?? ""),
          position: String(clip.position ?? "top-left"),
          width,
        }),
      }),
    );
    binProducers.push(pid);
    v2Entries.push({ producerId: pid, startFrame, endFrame, inFrame: 0 });
  });

  // 5. V3 Caption title producers
  /** @type {Array<{ producerId: string, startFrame: number, endFrame: number, inFrame?: number }>} */
  const v3Entries = [];
  const v3Clips = Array.isArray(tracks.v3) ? tracks.v3 : [];
  v3Clips.forEach((clip, idx) => {
    const startFrame = Number(clip.startFrame) || 0;
    const endFrame = Math.max(startFrame + 1, Number(clip.endFrame) || startFrame + 1);
    const pid = `title_caption_${idx + 1}`;
    producersXml.push(
      buildTitleProducer({
        id: pid,
        clipName: `Caption ${idx + 1}`,
        durationFrames: endFrame - startFrame,
        fps,
        width,
        height,
        itemsXml: buildCaptionTitleItems({
          text: String(clip.text ?? ""),
          width,
          height,
        }),
      }),
    );
    binProducers.push(pid);
    v3Entries.push({ producerId: pid, startFrame, endFrame, inFrame: 0 });
  });

  // 6. Audio track entries
  const mapAudioEntries = (clips) =>
    (Array.isArray(clips) ? clips : [])
      .map((clip) => {
        const pid = audioChainIds.get(String(clip.src ?? ""));
        if (!pid) return null;
        const startFrame = Number(clip.startFrame) || 0;
        const endFrame = Math.max(startFrame + 1, Number(clip.endFrame) || startFrame + 1);
        return { producerId: pid, startFrame, endFrame, inFrame: 0 };
      })
      .filter(Boolean);

  const a3Entries = mapAudioEntries(tracks.a3);
  const a2Entries = mapAudioEntries(tracks.a2);
  const a1Entries = mapAudioEntries(tracks.a1);

  const tracksXml = [
    buildTrackXml({ index: 1, name: "A3 - Music", isAudio: true, fps, entries: a3Entries }),
    buildTrackXml({ index: 2, name: "A2 - UI SFX", isAudio: true, fps, entries: a2Entries }),
    buildTrackXml({ index: 3, name: "A1 - Voiceover", isAudio: true, fps, entries: a1Entries }),
    buildTrackXml({ index: 4, name: "V1 - UI Capture", isAudio: false, fps, entries: v1Entries }),
    buildTrackXml({ index: 5, name: "V2 - Callouts", isAudio: false, fps, entries: v2Entries }),
    buildTrackXml({ index: 6, name: "V3 - Captions", isAudio: false, fps, entries: v3Entries }),
  ].join("\n");

  const guidesJson = JSON.stringify(
    markers.map((m) => ({
      comment: String(m.label ?? m.id ?? "Scene"),
      pos: Number(m.frame) || 0,
      type: 0,
    })),
  );

  const mainBinEntries = binProducers.map((pid) => `    <entry producer="${escapeXml(pid)}"/>`).join("\n");

  const kdenliveXml = `<?xml version='1.0' encoding='utf-8'?>
<mlt LC_NUMERIC="C" producer="main_bin" version="7.30.0" root="${escapeXml(path.resolve(projectOutDir))}">
  <profile description="HD 1080p ${fps} fps" width="${width}" height="${height}" progressive="1" sample_aspect_num="1" sample_aspect_den="1" display_aspect_num="16" display_aspect_den="9" frame_rate_num="${fpsNum}" frame_rate_den="${fpsDen}" colorspace="709"/>
${producersXml.join("\n")}
${tracksXml}
  <tractor id="tractor_main" in="00:00:00.000" out="${totalOutTc}">
    <property name="kdenlive:projectTractor">1</property>
    <track producer="black_track"/>
    <track hide="video" producer="tractor_1"/>
    <track hide="video" producer="tractor_2"/>
    <track hide="video" producer="tractor_3"/>
    <track hide="audio" producer="tractor_4"/>
    <track hide="audio" producer="tractor_5"/>
    <track hide="audio" producer="tractor_6"/>
    <transition id="transition_mix_1" out="${totalOutTc}">
      <property name="a_track">0</property>
      <property name="b_track">1</property>
      <property name="mlt_service">mix</property>
      <property name="kdenlive_id">mix</property>
      <property name="internal_added">237</property>
      <property name="always_active">1</property>
      <property name="accepts_blanks">1</property>
      <property name="sum">1</property>
    </transition>
    <transition id="transition_mix_2" out="${totalOutTc}">
      <property name="a_track">0</property>
      <property name="b_track">2</property>
      <property name="mlt_service">mix</property>
      <property name="kdenlive_id">mix</property>
      <property name="internal_added">237</property>
      <property name="always_active">1</property>
      <property name="accepts_blanks">1</property>
      <property name="sum">1</property>
    </transition>
    <transition id="transition_mix_3" out="${totalOutTc}">
      <property name="a_track">0</property>
      <property name="b_track">3</property>
      <property name="mlt_service">mix</property>
      <property name="kdenlive_id">mix</property>
      <property name="internal_added">237</property>
      <property name="always_active">1</property>
      <property name="accepts_blanks">1</property>
      <property name="sum">1</property>
    </transition>
    <transition id="transition_blend_4" out="${totalOutTc}">
      <property name="a_track">0</property>
      <property name="b_track">4</property>
      <property name="compositing">0</property>
      <property name="distort">0</property>
      <property name="rotate_center">1</property>
      <property name="mlt_service">qtblend</property>
      <property name="kdenlive_id">qtblend</property>
      <property name="internal_added">237</property>
      <property name="always_active">1</property>
    </transition>
    <transition id="transition_blend_5" out="${totalOutTc}">
      <property name="a_track">0</property>
      <property name="b_track">5</property>
      <property name="compositing">0</property>
      <property name="distort">0</property>
      <property name="rotate_center">1</property>
      <property name="mlt_service">qtblend</property>
      <property name="kdenlive_id">qtblend</property>
      <property name="internal_added">237</property>
      <property name="always_active">1</property>
    </transition>
    <transition id="transition_blend_6" out="${totalOutTc}">
      <property name="a_track">0</property>
      <property name="b_track">6</property>
      <property name="compositing">0</property>
      <property name="distort">0</property>
      <property name="rotate_center">1</property>
      <property name="mlt_service">qtblend</property>
      <property name="kdenlive_id">qtblend</property>
      <property name="internal_added">237</property>
      <property name="always_active">1</property>
    </transition>
  </tractor>
  <playlist id="main_bin">
    <property name="kdenlive:docproperties.version">1.1</property>
    <property name="kdenlive:docproperties.kdenliveversion">24.12.3</property>
    <property name="kdenlive:docproperties.documentid">${Date.now()}</property>
    <property name="kdenlive:docproperties.guides">${escapeXml(guidesJson)}</property>
    <property name="kdenlive:docproperties.uuid">{${escapeXml(String(meta.id ?? "project"))}}</property>
    <property name="xml_retain">1</property>
${mainBinEntries}
    <entry producer="tractor_main" in="00:00:00.000" out="${totalOutTc}"/>
  </playlist>
</mlt>
`;

  const outPath = path.join(projectOutDir, "project.kdenlive");
  fs.writeFileSync(outPath, kdenliveXml, "utf8");
  return outPath;
}
