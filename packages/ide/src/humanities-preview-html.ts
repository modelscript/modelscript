// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  buildMusicScoreSvg,
  parseHumdrumToScoreInput,
  parseMeiToScoreInput,
  renderChronologyTimelineDiagramSvg,
  renderDependencyTreeDiagramSvg,
  renderHarrisMatrixDiagramSvg,
  renderStemmaDiagramSvg,
  type ChronologyTimelineDiagramInput,
  type DependencyTreeDiagramInput,
  type HarrisContextNode,
  type HarrisMatrixDiagramInput,
  type HarrisStratigraphicEdge,
  type HumanitiesSvgOptions,
  type HumanitiesTheme,
  type MusicScoreInput,
  type StemmaDiagramInput,
} from "@modelscript/diagram";

export type HumanitiesPreviewMode =
  "stemma" | "harris" | "conllu" | "chronology" | "tei-iiif" | "music-score" | "sparql-cidoc";

export interface TeiIiifZoneBox {
  readonly id: string;
  /** Bounding box as `[x, y, width, height]` or `"x,y,w,h"` / `"xywh=x,y,w,h"`. */
  readonly xywh: readonly [number, number, number, number] | string;
  readonly label?: string | undefined;
  readonly surfaceId?: string | undefined;
  readonly spanId?: string | undefined;
  readonly witnessSiglum?: string | undefined;
  readonly uncertain?: boolean | undefined;
}

export interface TeiIiifTranscriptionSpan {
  readonly id: string;
  readonly text: string;
  readonly lineNumber?: number | string | undefined;
  readonly folio?: string | undefined;
  readonly zoneId?: string | undefined;
  readonly hand?: string | undefined;
  readonly uncertain?: boolean | undefined;
  readonly lacuna?: boolean | undefined;
  readonly apparatusIds?: readonly string[] | undefined;
}

export interface TeiIiifApparatusEntry {
  readonly id: string;
  readonly lemma: string;
  readonly reading?: string | undefined;
  readonly witnesses?: readonly string[] | undefined;
  readonly spanId?: string | undefined;
  readonly zoneId?: string | undefined;
  readonly note?: string | undefined;
  readonly type?: "variant" | "emendation" | "lacuna" | "orthographic" | undefined;
}

export interface TeiIiifPreviewData {
  readonly title?: string | undefined;
  readonly canvasId?: string | undefined;
  readonly canvasLabel?: string | undefined;
  readonly manifestId?: string | undefined;
  readonly imageUrl?: string | undefined;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly zones: readonly TeiIiifZoneBox[];
  readonly transcription: readonly TeiIiifTranscriptionSpan[];
  readonly apparatus?: readonly TeiIiifApparatusEntry[] | undefined;
}

export interface SparqlCidocEntity {
  readonly id: string;
  readonly type: string;
  readonly label?: string | undefined;
  readonly edtf?: string | undefined;
}

export interface SparqlCidocTriple {
  readonly subject: string;
  readonly predicate: string;
  readonly object: string;
}

export interface SparqlCidocPreviewData {
  readonly title?: string | undefined;
  readonly entities: readonly SparqlCidocEntity[];
  readonly triples: readonly SparqlCidocTriple[];
  readonly query?: string | undefined;
  readonly rows?: readonly Record<string, string>[] | undefined;
}

export type HumanitiesPreviewInput =
  | {
      readonly mode: "stemma";
      readonly data: StemmaDiagramInput;
      readonly title?: string | undefined;
      readonly theme?: HumanitiesTheme | undefined;
      readonly svgOptions?: HumanitiesSvgOptions | undefined;
    }
  | {
      readonly mode: "harris";
      readonly data: HarrisMatrixDiagramInput;
      readonly title?: string | undefined;
      readonly theme?: HumanitiesTheme | undefined;
      readonly svgOptions?: HumanitiesSvgOptions | undefined;
    }
  | {
      readonly mode: "conllu";
      readonly data: DependencyTreeDiagramInput;
      readonly title?: string | undefined;
      readonly theme?: HumanitiesTheme | undefined;
      readonly svgOptions?: HumanitiesSvgOptions | undefined;
    }
  | {
      readonly mode: "chronology";
      readonly data: ChronologyTimelineDiagramInput;
      readonly title?: string | undefined;
      readonly theme?: HumanitiesTheme | undefined;
      readonly svgOptions?: HumanitiesSvgOptions | undefined;
    }
  | {
      readonly mode: "tei-iiif";
      readonly data: TeiIiifPreviewData;
      readonly title?: string | undefined;
      readonly theme?: HumanitiesTheme | undefined;
    }
  | {
      readonly mode: "music-score";
      readonly data: MusicScoreInput;
      readonly title?: string | undefined;
      readonly theme?: HumanitiesTheme | undefined;
    }
  | {
      readonly mode: "sparql-cidoc";
      readonly data: SparqlCidocPreviewData;
      readonly title?: string | undefined;
      readonly theme?: HumanitiesTheme | undefined;
    };

interface ResolvedZoneBox {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  label: string;
  surfaceId?: string | undefined;
  spanId?: string | undefined;
  witnessSiglum?: string | undefined;
  uncertain: boolean;
}

interface PreviewPalette {
  bg: string;
  surface: string;
  surfaceAlt: string;
  border: string;
  fg: string;
  muted: string;
  accent: string;
  accentSoft: string;
  amber: string;
  amberSoft: string;
  rose: string;
  roseSoft: string;
  emerald: string;
  emeraldSoft: string;
  violet: string;
}

function getPreviewPalette(theme: HumanitiesTheme): PreviewPalette {
  if (theme === "dark") {
    return {
      bg: "#0f172a",
      surface: "#1e293b",
      surfaceAlt: "#162032",
      border: "#334155",
      fg: "#f8fafc",
      muted: "#94a3b8",
      accent: "#38bdf8",
      accentSoft: "rgba(56, 189, 248, 0.16)",
      amber: "#f59e0b",
      amberSoft: "rgba(245, 158, 11, 0.18)",
      rose: "#fb7185",
      roseSoft: "rgba(251, 113, 133, 0.18)",
      emerald: "#34d399",
      emeraldSoft: "rgba(52, 211, 153, 0.16)",
      violet: "#a78bfa",
    };
  }
  return {
    bg: "#ffffff",
    surface: "#f8fafc",
    surfaceAlt: "#f1f5f9",
    border: "#cbd5e1",
    fg: "#0f172a",
    muted: "#475569",
    accent: "#0284c7",
    accentSoft: "rgba(2, 132, 199, 0.12)",
    amber: "#d97706",
    amberSoft: "rgba(217, 119, 6, 0.14)",
    rose: "#e11d48",
    roseSoft: "rgba(225, 29, 72, 0.12)",
    emerald: "#059669",
    emeraldSoft: "rgba(5, 150, 105, 0.12)",
    violet: "#7c3aed",
  };
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sanitizeImageUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const trimmed = url.trim();
  if (/^(https?:|data:image\/|blob:|vscode-webview-resource:)/i.test(trimmed)) {
    return trimmed;
  }
  return undefined;
}

function generateNonce(): string {
  if (typeof globalThis.crypto !== "undefined" && typeof globalThis.crypto.randomUUID === "function") {
    return globalThis.crypto.randomUUID().replace(/-/g, "");
  }
  return "humanitiespreviewnonce000000000000";
}

function parseXywh(raw: readonly [number, number, number, number] | string): [number, number, number, number] {
  if (typeof raw !== "string") {
    return [
      Number.isFinite(raw[0]) ? raw[0] : 0,
      Number.isFinite(raw[1]) ? raw[1] : 0,
      Number.isFinite(raw[2]) && raw[2] > 0 ? raw[2] : 1,
      Number.isFinite(raw[3]) && raw[3] > 0 ? raw[3] : 1,
    ];
  }
  const cleaned = raw.replace(/^xywh=/i, "").trim();
  const nums = cleaned.split(/[,\s]+/).map((part) => Number.parseFloat(part));
  const x = Number.isFinite(nums[0]) ? nums[0]! : 0;
  const y = Number.isFinite(nums[1]) ? nums[1]! : 0;
  const w = Number.isFinite(nums[2]) && nums[2]! > 0 ? nums[2]! : 1;
  const h = Number.isFinite(nums[3]) && nums[3]! > 0 ? nums[3]! : 1;
  return [x, y, w, h];
}

function getModeDisplayLabel(mode: HumanitiesPreviewMode): string {
  switch (mode) {
    case "stemma":
      return "Stemma Codicum";
    case "harris":
      return "Harris Matrix";
    case "conllu":
      return "CoNLL-U Dependency Tree";
    case "chronology":
      return "EDTF Chronology Timeline";
    case "tei-iiif":
      return "TEI / IIIF Diplomatic Split-Pane";
    case "music-score":
      return "Music Score Engraving";
    case "sparql-cidoc":
      return "SPARQL / CIDOC-CRM Explorer";
  }
}

function renderTeiIiifSplitPane(data: TeiIiifPreviewData, palette: PreviewPalette): string {
  const resolvedZones: ResolvedZoneBox[] = data.zones.map((z) => {
    const [x, y, w, h] = parseXywh(z.xywh);
    return {
      id: z.id,
      x,
      y,
      w,
      h,
      label: z.label ?? z.id,
      surfaceId: z.surfaceId,
      spanId: z.spanId,
      witnessSiglum: z.witnessSiglum,
      uncertain: z.uncertain === true,
    };
  });

  let maxRight = 800;
  let maxBottom = 600;
  for (const z of resolvedZones) {
    maxRight = Math.max(maxRight, z.x + z.w + 32);
    maxBottom = Math.max(maxBottom, z.y + z.h + 32);
  }
  const canvasWidth = data.width && data.width > 0 ? data.width : Math.ceil(maxRight);
  const canvasHeight = data.height && data.height > 0 ? data.height : Math.ceil(maxBottom);
  const safeImageUrl = sanitizeImageUrl(data.imageUrl);

  const svgParts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" class="iiif-canvas-svg" viewBox="0 0 ${canvasWidth} ${canvasHeight}" data-diagram="iiif-facsimile" role="img" aria-label="${escapeHtml(data.canvasLabel ?? data.canvasId ?? "IIIF Facsimile Canvas")}">`,
    `<rect x="0" y="0" width="${canvasWidth}" height="${canvasHeight}" fill="${palette.surfaceAlt}" stroke="${palette.border}" stroke-width="1"/>`,
  ];

  if (safeImageUrl) {
    svgParts.push(
      `<image href="${escapeHtml(safeImageUrl)}" x="0" y="0" width="${canvasWidth}" height="${canvasHeight}" preserveAspectRatio="xMidYMid meet"/>`,
    );
  } else {
    svgParts.push(
      `<g data-layer="iiif-placeholder-grid" opacity="0.45">` +
        `<line x1="0" y1="${(canvasHeight * 0.25).toFixed(1)}" x2="${canvasWidth}" y2="${(canvasHeight * 0.25).toFixed(1)}" stroke="${palette.border}" stroke-dasharray="6 6"/>` +
        `<line x1="0" y1="${(canvasHeight * 0.5).toFixed(1)}" x2="${canvasWidth}" y2="${(canvasHeight * 0.5).toFixed(1)}" stroke="${palette.border}" stroke-dasharray="6 6"/>` +
        `<line x1="0" y1="${(canvasHeight * 0.75).toFixed(1)}" x2="${canvasWidth}" y2="${(canvasHeight * 0.75).toFixed(1)}" stroke="${palette.border}" stroke-dasharray="6 6"/>` +
        `</g>`,
    );
  }

  svgParts.push(`<g data-layer="iiif-zones">`);
  for (const z of resolvedZones) {
    const stroke = z.uncertain ? palette.amber : palette.accent;
    const fill = z.uncertain ? palette.amberSoft : palette.accentSoft;
    const dash = z.uncertain ? ` stroke-dasharray="6 4"` : "";
    const spanAttr = z.spanId ? ` data-span-id="${escapeHtml(z.spanId)}"` : "";
    const xywhLabel = `${Math.round(z.x)},${Math.round(z.y)},${Math.round(z.w)},${Math.round(z.h)}`;
    const badgeW = Math.min(Math.max(44, z.label.length * 7.5 + 14), Math.max(80, z.w));
    const badgeY = Math.max(4, z.y - 22);
    svgParts.push(
      `<g class="iiif-zone" data-zone-id="${escapeHtml(z.id)}" data-xywh="${escapeHtml(xywhLabel)}"${spanAttr}>` +
        `<rect x="${z.x.toFixed(1)}" y="${z.y.toFixed(1)}" width="${z.w.toFixed(1)}" height="${z.h.toFixed(1)}" rx="4" fill="${fill}" stroke="${stroke}" stroke-width="2"${dash}/>` +
        `<rect x="${z.x.toFixed(1)}" y="${badgeY.toFixed(1)}" width="${badgeW.toFixed(1)}" height="18" rx="4" fill="${stroke}"/>` +
        `<text x="${(z.x + 7).toFixed(1)}" y="${(badgeY + 12.5).toFixed(1)}" font-family="ui-monospace, SFMono-Regular, monospace" font-size="10.5" font-weight="700" fill="#ffffff">${escapeHtml(z.label)}</text>` +
        `</g>`,
    );
  }
  svgParts.push(`</g></svg>`);

  const spansHtml =
    data.transcription.length > 0
      ? data.transcription
          .map((span) => {
            const lineLabel =
              span.lineNumber !== undefined
                ? `<span class="meta-pill">L${escapeHtml(String(span.lineNumber))}</span>`
                : "";
            const folioLabel = span.folio ? `<span class="meta-pill">${escapeHtml(span.folio)}</span>` : "";
            const handLabel = span.hand ? `<span class="meta-pill">${escapeHtml(span.hand)}</span>` : "";
            const statusFlags: string[] = [];
            if (span.uncertain) statusFlags.push(`<span class="tag tag-uncertain">uncertain</span>`);
            if (span.lacuna) statusFlags.push(`<span class="tag tag-lacuna">lacuna</span>`);
            const zoneBadge = span.zoneId ? `<span class="zone-ref">${escapeHtml(span.zoneId)}</span>` : "";
            const zoneAttr = span.zoneId ? ` data-zone-id="${escapeHtml(span.zoneId)}"` : "";
            const appAttr =
              span.apparatusIds && span.apparatusIds.length > 0
                ? ` data-apparatus-ids="${escapeHtml(span.apparatusIds.join(","))}"`
                : "";
            return (
              `<div class="tei-span" data-span-id="${escapeHtml(span.id)}"${zoneAttr}${appAttr}>` +
              `<div class="tei-span-meta">${folioLabel}${lineLabel}${handLabel}${zoneBadge}${statusFlags.join("")}</div>` +
              `<div class="tei-span-text">${escapeHtml(span.text)}</div>` +
              `</div>`
            );
          })
          .join("")
      : `<div class="empty-note">No TEI diplomatic transcription spans provided.</div>`;

  const apparatusList = data.apparatus ?? [];
  const apparatusHtml =
    apparatusList.length > 0
      ? apparatusList
          .map((entry) => {
            const witnesses =
              entry.witnesses && entry.witnesses.length > 0
                ? `<span class="witness-list">${escapeHtml(entry.witnesses.join(" "))}</span>`
                : "";
            const reading = entry.reading ? `<span class="app-reading">${escapeHtml(entry.reading)}</span>` : "";
            const note = entry.note ? `<div class="app-note">${escapeHtml(entry.note)}</div>` : "";
            const typeBadge = entry.type ? `<span class="meta-pill">${escapeHtml(entry.type)}</span>` : "";
            const spanAttr = entry.spanId ? ` data-span-id="${escapeHtml(entry.spanId)}"` : "";
            const zoneAttr = entry.zoneId ? ` data-zone-id="${escapeHtml(entry.zoneId)}"` : "";
            return (
              `<li class="apparatus-entry" data-apparatus-id="${escapeHtml(entry.id)}"${spanAttr}${zoneAttr}>` +
              `<div class="app-head">` +
              `<strong class="app-lemma">${escapeHtml(entry.lemma)}</strong>` +
              (reading ? ` <span class="app-sep">]</span> ${reading}` : "") +
              (witnesses ? ` ${witnesses}` : "") +
              (typeBadge ? ` ${typeBadge}` : "") +
              `</div>` +
              note +
              `</li>`
            );
          })
          .join("")
      : `<li class="empty-note">No critical apparatus entries recorded.</li>`;

  const canvasMetaParts: string[] = [];
  if (data.canvasLabel) canvasMetaParts.push(data.canvasLabel);
  if (data.canvasId) canvasMetaParts.push(data.canvasId);
  if (data.manifestId) canvasMetaParts.push(`Manifest: ${data.manifestId}`);

  return (
    `<div class="tei-iiif-split" data-view="tei-iiif-split">` +
    `<section class="pane iiif-pane" aria-label="IIIF Canvas Facsimile">` +
    `<div class="pane-header">` +
    `<span class="pane-title">IIIF Facsimile &amp; Zone Overlay</span>` +
    `<span class="pane-meta">${escapeHtml(canvasMetaParts.join(" · ") || `${resolvedZones.length} zones`)}</span>` +
    `</div>` +
    `<div class="iiif-canvas-frame">${svgParts.join("")}</div>` +
    `</section>` +
    `<section class="pane tei-pane" aria-label="TEI Diplomatic Transcription & Critical Apparatus">` +
    `<div class="pane-header">` +
    `<span class="pane-title">TEI Diplomatic Transcription</span>` +
    `<span class="pane-meta">${data.transcription.length} spans · ${apparatusList.length} apparatus notes</span>` +
    `</div>` +
    `<div class="tei-transcription-list">${spansHtml}</div>` +
    `<section class="apparatus-panel" aria-label="Critical Apparatus">` +
    `<div class="apparatus-title">Critical Apparatus</div>` +
    `<ul class="apparatus-list">${apparatusHtml}</ul>` +
    `</section>` +
    `</section>` +
    `</div>`
  );
}

function renderMusicScoreSection(data: MusicScoreInput, theme: HumanitiesTheme, titleOverride?: string): string {
  const svg = buildMusicScoreSvg(data, {
    theme,
    title: titleOverride ?? data.title,
  });

  const measureCount = data.measures.length;
  let staffCount = 1;
  let noteCount = 0;
  for (const m of data.measures) {
    if (m.staves && m.staves.length > 0) {
      staffCount = Math.max(staffCount, m.staves.length);
      for (const s of m.staves) noteCount += s.notes.length;
    } else {
      noteCount += m.notes.length;
    }
  }
  const violationCount = data.violations?.length ?? 0;
  const meter = data.timeSignature ?? data.measures[0]?.timeSignature ?? "4/4";
  const clef = data.clef ?? data.measures[0]?.clef ?? "treble";

  return (
    `<div class="music-score-panel" data-view="music-score">` +
    `<div class="summary-bar">` +
    `<span class="meta-pill">${measureCount} measures</span>` +
    `<span class="meta-pill">${staffCount} ${staffCount === 1 ? "staff" : "staves"}</span>` +
    `<span class="meta-pill">${noteCount} events</span>` +
    `<span class="meta-pill">Meter ${escapeHtml(meter)}</span>` +
    `<span class="meta-pill">Clef ${escapeHtml(clef)}</span>` +
    (violationCount > 0
      ? `<span class="tag tag-lacuna">${violationCount} counterpoint alerts</span>`
      : `<span class="tag tag-ok">0 counterpoint alerts</span>`) +
    `</div>` +
    `<div class="diagram-stage">${svg}</div>` +
    `</div>`
  );
}

function renderSparqlCidocExplorer(data: SparqlCidocPreviewData, palette: PreviewPalette): string {
  const entities = data.entities;
  const triples = data.triples;
  const entityMap = new Map<string, SparqlCidocEntity>();
  for (const ent of entities) {
    entityMap.set(ent.id, ent);
  }
  // Ensure triple subjects/objects that aren't explicitly declared still appear in graph
  const graphEntities: SparqlCidocEntity[] = [...entities];
  for (const tr of triples) {
    if (!entityMap.has(tr.subject)) {
      const synthetic: SparqlCidocEntity = { id: tr.subject, type: "E1_CRM_Entity", label: tr.subject };
      entityMap.set(tr.subject, synthetic);
      graphEntities.push(synthetic);
    }
    if (!entityMap.has(tr.object) && !tr.object.startsWith('"')) {
      const synthetic: SparqlCidocEntity = { id: tr.object, type: "E1_CRM_Entity", label: tr.object };
      entityMap.set(tr.object, synthetic);
      graphEntities.push(synthetic);
    }
  }

  // Layout entity nodes in a clean multi-column grid
  const cols = Math.max(1, Math.min(3, Math.ceil(Math.sqrt(Math.max(1, graphEntities.length)))));
  const nodeW = 200;
  const nodeH = 72;
  const gapX = 92;
  const gapY = 64;
  const padX = 36;
  const padY = 36;
  const positions = new Map<string, { x: number; y: number }>();

  graphEntities.forEach((ent, idx) => {
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    positions.set(ent.id, {
      x: padX + col * (nodeW + gapX),
      y: padY + row * (nodeH + gapY),
    });
  });

  const rowsCount = Math.max(1, Math.ceil(graphEntities.length / cols));
  const svgW = Math.max(480, padX * 2 + cols * nodeW + Math.max(0, cols - 1) * gapX);
  const svgH = Math.max(200, padY * 2 + rowsCount * nodeH + Math.max(0, rowsCount - 1) * gapY);

  const svgParts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${svgW} ${svgH}" width="${svgW}" height="${svgH}" data-diagram="cidoc-crm-graph" role="img" aria-label="${escapeHtml(data.title ?? "CIDOC-CRM Knowledge Graph")}">`,
    `<defs><marker id="cidoc-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="${palette.accent}"/></marker></defs>`,
    `<rect x="0" y="0" width="${svgW}" height="${svgH}" rx="8" fill="${palette.surfaceAlt}" stroke="${palette.border}" stroke-width="1"/>`,
  ];

  // Render triple edges
  svgParts.push(`<g data-layer="cidoc-triples">`);
  triples.forEach((tr, idx) => {
    const src = positions.get(tr.subject);
    const tgt = positions.get(tr.object);
    if (!src || !tgt) return;
    const x1 = src.x + nodeW * 0.5;
    const y1 = src.y + nodeH * 0.5;
    const x2 = tgt.x + nodeW * 0.5;
    const y2 = tgt.y + nodeH * 0.5;
    const mx = (x1 + x2) * 0.5;
    const my = (y1 + y2) * 0.5 - 12;
    const pathD =
      tr.subject === tr.object
        ? `M ${x1} ${src.y} C ${x1 - 40} ${src.y - 45}, ${x1 + 40} ${src.y - 45}, ${x1 + 10} ${src.y}`
        : `M ${x1.toFixed(1)} ${y1.toFixed(1)} Q ${mx.toFixed(1)} ${my.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`;
    const lblX = mx;
    const lblY = tr.subject === tr.object ? src.y - 32 : my;
    svgParts.push(
      `<g class="cidoc-edge" data-triple-index="${idx}" data-subject="${escapeHtml(tr.subject)}" data-object="${escapeHtml(tr.object)}">` +
        `<path d="${pathD}" fill="none" stroke="${palette.accent}" stroke-width="1.6" marker-end="url(#cidoc-arrow)" opacity="0.85"/>` +
        `<rect x="${(lblX - Math.min(90, tr.predicate.length * 3.3 + 8)).toFixed(1)}" y="${(lblY - 9).toFixed(1)}" width="${Math.min(180, tr.predicate.length * 6.6 + 16).toFixed(1)}" height="16" rx="4" fill="${palette.surface}" stroke="${palette.border}" stroke-width="0.8"/>` +
        `<text x="${lblX.toFixed(1)}" y="${(lblY + 2).toFixed(1)}" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, monospace" font-size="9.5" font-weight="600" fill="${palette.fg}">${escapeHtml(tr.predicate)}</text>` +
        `</g>`,
    );
  });
  svgParts.push(`</g>`);

  // Render entity nodes
  svgParts.push(`<g data-layer="cidoc-entities">`);
  for (const ent of graphEntities) {
    const pos = positions.get(ent.id);
    if (!pos) continue;
    const displayLabel = ent.label ?? ent.id;
    const badgeColor =
      ent.type.startsWith("E21") || ent.type.startsWith("E39")
        ? palette.emerald
        : ent.type.startsWith("E53")
          ? palette.amber
          : ent.type.startsWith("E12") || ent.type.startsWith("E6") || ent.type.startsWith("E7")
            ? palette.violet
            : palette.accent;

    svgParts.push(
      `<g class="cidoc-node" data-entity-id="${escapeHtml(ent.id)}">` +
        `<rect x="${pos.x.toFixed(1)}" y="${pos.y.toFixed(1)}" width="${nodeW}" height="${nodeH}" rx="8" fill="${palette.surface}" stroke="${badgeColor}" stroke-width="1.8"/>` +
        `<rect x="${(pos.x + 8).toFixed(1)}" y="${(pos.y + 8).toFixed(1)}" width="${Math.min(nodeW - 16, Math.max(54, ent.type.length * 6.4 + 12)).toFixed(1)}" height="18" rx="4" fill="${badgeColor}"/>` +
        `<text x="${(pos.x + 14).toFixed(1)}" y="${(pos.y + 20.5).toFixed(1)}" font-family="ui-monospace, SFMono-Regular, monospace" font-size="10" font-weight="700" fill="#ffffff">${escapeHtml(ent.type)}</text>` +
        `<text x="${(pos.x + 10).toFixed(1)}" y="${(pos.y + 43).toFixed(1)}" font-family="system-ui, sans-serif" font-size="12.5" font-weight="700" fill="${palette.fg}">${escapeHtml(displayLabel)}</text>` +
        `<text x="${(pos.x + 10).toFixed(1)}" y="${(pos.y + 60).toFixed(1)}" font-family="ui-monospace, SFMono-Regular, monospace" font-size="10" fill="${palette.muted}">${escapeHtml(ent.edtf ? `EDTF: ${ent.edtf}` : ent.id)}</text>` +
        `</g>`,
    );
  }
  svgParts.push(`</g></svg>`);

  const rows: readonly Record<string, string>[] =
    data.rows && data.rows.length > 0
      ? data.rows
      : triples.map((t) => ({
          subject: t.subject,
          predicate: t.predicate,
          object: t.object,
        }));

  const columns: string[] = [];
  const colSeen = new Set<string>();
  for (const row of rows) {
    for (const k of Object.keys(row)) {
      if (!colSeen.has(k)) {
        colSeen.add(k);
        columns.push(k);
      }
    }
  }

  const tableHtml =
    rows.length > 0 && columns.length > 0
      ? `<table class="sparql-results-table" data-sparql-table="true">` +
        `<thead><tr>${columns.map((c) => `<th>${escapeHtml(c)}</th>`).join("")}</tr></thead>` +
        `<tbody>${rows
          .map((row) => {
            const rowText = columns
              .map((c) => row[c] ?? "")
              .join(" ")
              .toLowerCase();
            return (
              `<tr class="sparql-row" data-filter-text="${escapeHtml(rowText)}">` +
              columns.map((c) => `<td>${escapeHtml(row[c] ?? "")}</td>`).join("") +
              `</tr>`
            );
          })
          .join("")}</tbody></table>`
      : `<div class="empty-note">No SPARQL result rows or triples available.</div>`;

  const queryHtml = data.query
    ? `<section class="sparql-query-panel" aria-label="SPARQL Query">` +
      `<div class="apparatus-title">SPARQL Query</div>` +
      `<pre class="sparql-query-box"><code>${escapeHtml(data.query)}</code></pre>` +
      `</section>`
    : "";

  return (
    `<div class="sparql-cidoc-explorer" data-view="sparql-cidoc-explorer">` +
    `<div class="summary-bar">` +
    `<span class="meta-pill">${graphEntities.length} CRM entities</span>` +
    `<span class="meta-pill">${triples.length} triples</span>` +
    `<span class="meta-pill">${rows.length} result rows</span>` +
    `</div>` +
    `<section class="pane">` +
    `<div class="pane-header">` +
    `<span class="pane-title">CIDOC-CRM Knowledge Graph</span>` +
    `<span class="pane-meta">Click entity nodes to highlight connected triples</span>` +
    `</div>` +
    `<div class="diagram-stage cidoc-graph-frame">${svgParts.join("")}</div>` +
    `</section>` +
    queryHtml +
    `<section class="pane sparql-results-panel" aria-label="SPARQL Query Results">` +
    `<div class="pane-header">` +
    `<span class="pane-title">SPARQL Result Explorer</span>` +
    `<input type="search" class="sparql-filter-input" placeholder="Filter rows, entities, predicates..." aria-label="Filter SPARQL results" />` +
    `</div>` +
    `<div class="sparql-table-wrap">${tableHtml}</div>` +
    `</section>` +
    `</div>`
  );
}

function renderDiagramBody(input: HumanitiesPreviewInput, theme: HumanitiesTheme, palette: PreviewPalette): string {
  switch (input.mode) {
    case "stemma":
      return `<div class="diagram-stage">${renderStemmaDiagramSvg(input.data, {
        ...input.svgOptions,
        theme,
        title: input.title ?? input.svgOptions?.title ?? input.data.title,
      })}</div>`;
    case "harris":
      return `<div class="diagram-stage">${renderHarrisMatrixDiagramSvg(input.data, {
        ...input.svgOptions,
        theme,
        title: input.title ?? input.svgOptions?.title ?? input.data.title,
      })}</div>`;
    case "conllu":
      return `<div class="diagram-stage">${renderDependencyTreeDiagramSvg(input.data, {
        ...input.svgOptions,
        theme,
        title: input.title ?? input.svgOptions?.title ?? input.data.title,
      })}</div>`;
    case "chronology":
      return `<div class="diagram-stage">${renderChronologyTimelineDiagramSvg(input.data, {
        ...input.svgOptions,
        theme,
        title: input.title ?? input.svgOptions?.title ?? input.data.title,
      })}</div>`;
    case "tei-iiif":
      return renderTeiIiifSplitPane(input.data, palette);
    case "music-score":
      return renderMusicScoreSection(input.data, theme, input.title);
    case "sparql-cidoc":
      return renderSparqlCidocExplorer(input.data, palette);
  }
}

function resolveDocumentTitle(input: HumanitiesPreviewInput): string {
  if (input.title) return input.title;
  if (input.data.title) return input.data.title;
  return getModeDisplayLabel(input.mode);
}

// ============================================================================
// Document Auto-Dispatch Parsers (`parseHumanitiesDocumentToPreview`)
// ============================================================================

function baseFileName(languageIdOrFilename: string): string {
  const parts = languageIdOrFilename.split(/[\\/]/);
  return parts[parts.length - 1] || languageIdOrFilename || "Untitled";
}

function parseXmlAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    attrs[m[1]!] = m[2] ?? m[3] ?? "";
  }
  return attrs;
}

function stripXmlTags(raw: string): string {
  return raw
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function parseConlluDocument(text: string, title: string): HumanitiesPreviewInput {
  const lines = text.split(/\r?\n/);
  let sentId: string | undefined;
  let sentenceText: string | undefined;
  const tokens: {
    id: number;
    form: string;
    lemma?: string | undefined;
    upos: string;
    head: number;
    deprel: string;
  }[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (tokens.length > 0) break;
      continue;
    }
    if (trimmed.startsWith("# sent_id")) {
      sentId = trimmed.split("=").slice(1).join("=").trim() || undefined;
      continue;
    }
    if (trimmed.startsWith("# text")) {
      sentenceText = trimmed.split("=").slice(1).join("=").trim() || undefined;
      continue;
    }
    if (trimmed.startsWith("#")) continue;

    const cols = trimmed.split("\t");
    if (cols.length < 8) continue;
    const id = Number.parseInt(cols[0] ?? "", 10);
    const head = Number.parseInt(cols[6] ?? "", 10);
    if (!Number.isFinite(id) || id <= 0 || !Number.isFinite(head)) continue;
    tokens.push({
      id,
      form: cols[1] ?? "_",
      lemma: cols[2] && cols[2] !== "_" ? cols[2] : undefined,
      upos: cols[3] ?? "X",
      head,
      deprel: cols[7] ?? "dep",
    });
  }

  return {
    mode: "conllu",
    title,
    data: {
      title,
      sentId,
      text: sentenceText,
      tokens,
    },
  };
}

function parseHarrisDocument(text: string, title: string): HumanitiesPreviewInput {
  const matrixMatch = /matrix\s+(?:"([^"]*)"|([a-zA-Z0-9_-]+))/i.exec(text);
  const siteName = matrixMatch?.[1] ?? matrixMatch?.[2] ?? title;

  const contexts: HarrisContextNode[] = [];
  const relations: HarrisStratigraphicEdge[] = [];
  const periodMap = new Map<string, number>();

  const unitRegex = /unit\s+([a-zA-Z0-9_-]+)\s*\{([^}]*)\}/gi;
  let um: RegExpExecArray | null;
  while ((um = unitRegex.exec(text)) !== null) {
    const unitId = um[1]!;
    const body = um[2] ?? "";
    const typeMatch = /\btype\s*:\s*([a-zA-Z_-]+)\s*;/i.exec(body);
    const periodMatch = /\bperiod\s*:\s*"([^"]*)"\s*;/i.exec(body);
    const edtfMatch = /\bedtf\s*:\s*"([^"]*)"\s*;/i.exec(body);

    const rawType = (typeMatch?.[1] ?? "deposit").toLowerCase();
    const unitType: HarrisContextNode["type"] =
      rawType === "cut" || rawType === "fill" || rawType === "structure" || rawType === "interface"
        ? rawType
        : "deposit";
    const period = periodMatch?.[1];
    if (period && !periodMap.has(period)) {
      periodMap.set(period, periodMap.size + 1);
    }

    contexts.push({
      id: unitId,
      unitNumber: unitId,
      label: `Unit ${unitId}`,
      type: unitType,
      ...(period ? { period } : {}),
      ...(edtfMatch?.[1] ? { dateRange: edtfMatch[1] } : {}),
    });

    const addTargets = (propName: string, relKind: HarrisStratigraphicEdge["relation"], reverse = false) => {
      const propRegex = new RegExp(`\\b${propName}\\s*:\\s*([^;]+);`, "gi");
      let pm: RegExpExecArray | null;
      while ((pm = propRegex.exec(body)) !== null) {
        const targets = (pm[1] ?? "")
          .split(/[,\s]+/)
          .map((t) => t.trim())
          .filter(Boolean);
        for (const target of targets) {
          relations.push(
            reverse ? { from: target, to: unitId, relation: relKind } : { from: unitId, to: target, relation: relKind },
          );
        }
      }
    };

    addTargets("above", "above");
    addTargets("cuts", "cuts");
    addTargets("below", "above", true);
    addTargets("equal", "contemporary");
  }

  if (contexts.length === 0) {
    contexts.push({ id: "100", unitNumber: "100", label: title, type: "deposit" });
  }

  const periods = Array.from(periodMap.entries()).map(([name, order]) => ({
    id: `period-${order}`,
    name,
    order,
  }));

  return {
    mode: "harris",
    title,
    data: {
      title,
      siteName,
      groupByPeriod: periods.length > 0,
      transitiveReduction: true,
      ...(periods.length > 0 ? { periods } : {}),
      contexts,
      relations,
    },
  };
}

function parseEdtfDocument(text: string, title: string): HumanitiesPreviewInput {
  const events: { id: string; label: string; edtf: string }[] = [];
  const lines = text.split(/\r?\n/);
  let idx = 1;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const hashPos = trimmed.indexOf("#");
    const expr = (hashPos >= 0 ? trimmed.slice(0, hashPos) : trimmed).trim();
    const comment = hashPos >= 0 ? trimmed.slice(hashPos + 1).trim() : "";
    if (!expr) continue;
    events.push({
      id: `e${idx}`,
      label: comment || expr,
      edtf: expr,
    });
    idx++;
  }

  if (events.length === 0) {
    events.push({ id: "e1", label: title, edtf: "2000" });
  }

  return {
    mode: "chronology",
    title,
    data: {
      title,
      events,
    },
  };
}

function parseTeiDocument(text: string, title: string): HumanitiesPreviewInput {
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(text);
  const docTitle = titleMatch ? stripXmlTags(titleMatch[1]!) || title : title;

  const zones: TeiIiifZoneBox[] = [];
  const zoneRegex = /<zone\b([^>]*?)(?:\/>|>[\s\S]*?<\/zone>)/gi;
  let zm: RegExpExecArray | null;
  let zIdx = 1;
  while ((zm = zoneRegex.exec(text)) !== null) {
    const attrs = parseXmlAttrs(zm[1] ?? "");
    const id = attrs["xml:id"] ?? attrs["id"] ?? `z${zIdx}`;
    const ulx = Number.parseFloat(attrs["ulx"] ?? "40");
    const uly = Number.parseFloat(attrs["uly"] ?? String(40 + (zIdx - 1) * 70));
    const lrx = Number.parseFloat(attrs["lrx"] ?? String(ulx + 480));
    const lry = Number.parseFloat(attrs["lry"] ?? String(uly + 50));
    const xywh: [number, number, number, number] =
      attrs["points"] || !Number.isFinite(lrx)
        ? [40, 40 + (zIdx - 1) * 70, 500, 48]
        : [
            Number.isFinite(ulx) ? ulx : 40,
            Number.isFinite(uly) ? uly : 40,
            Math.max(20, lrx - (Number.isFinite(ulx) ? ulx : 40)),
            Math.max(20, lry - (Number.isFinite(uly) ? uly : 40)),
          ];
    zones.push({
      id,
      xywh,
      label: id,
      spanId: `s${zIdx}`,
    });
    zIdx++;
  }

  const transcription: TeiIiifTranscriptionSpan[] = [];
  const lineBlockRegex = /<(?:l|ab|p)\b([^>]*)>([\s\S]*?)<\/(?:l|ab|p)>/gi;
  let lm: RegExpExecArray | null;
  let sIdx = 1;
  while ((lm = lineBlockRegex.exec(text)) !== null) {
    const attrs = parseXmlAttrs(lm[1] ?? "");
    const rawBody = lm[2] ?? "";
    const content = stripXmlTags(rawBody);
    if (!content) continue;
    const facs = attrs["facs"]?.replace(/^#/, "");
    const zoneId = facs ?? zones[sIdx - 1]?.id;
    transcription.push({
      id: attrs["xml:id"] ?? `s${sIdx}`,
      lineNumber: attrs["n"] ?? sIdx,
      ...(zoneId ? { zoneId } : {}),
      uncertain: /<unclear\b/i.test(rawBody),
      lacuna: /<gap\b|<supplied\b/i.test(rawBody),
      text: content,
    });
    sIdx++;
  }

  const apparatus: TeiIiifApparatusEntry[] = [];
  const appRegex = /<app\b([^>]*)>([\s\S]*?)<\/app>/gi;
  let am: RegExpExecArray | null;
  let aIdx = 1;
  while ((am = appRegex.exec(text)) !== null) {
    const body = am[2] ?? "";
    const lemMatch = /<lem\b([^>]*)>([\s\S]*?)<\/lem>/i.exec(body);
    const rdgMatch = /<rdg\b([^>]*)>([\s\S]*?)<\/rdg>/i.exec(body);
    const rdgAttrs = rdgMatch ? parseXmlAttrs(rdgMatch[1] ?? "") : {};
    const witnesses = rdgAttrs["wit"]
      ? rdgAttrs["wit"]
          .split(/\s+/)
          .map((w) => w.replace(/^#/, ""))
          .filter(Boolean)
      : undefined;
    apparatus.push({
      id: `app-${aIdx}`,
      lemma: lemMatch ? stripXmlTags(lemMatch[2] ?? "") || "lemma" : "lemma",
      ...(rdgMatch ? { reading: stripXmlTags(rdgMatch[2] ?? "") } : {}),
      ...(witnesses && witnesses.length > 0 ? { witnesses } : {}),
      type: "variant",
    });
    aIdx++;
  }

  if (transcription.length === 0) {
    const snippet = stripXmlTags(text).slice(0, 400) || text.trim().slice(0, 400) || docTitle;
    transcription.push({ id: "s1", lineNumber: 1, zoneId: zones[0]?.id ?? "z1", text: snippet });
  }
  if (zones.length === 0) {
    zones.push({ id: "z1", xywh: [40, 40, 520, 120], label: "z1", spanId: transcription[0]!.id });
  }

  return {
    mode: "tei-iiif",
    title: docTitle,
    data: {
      title: docTitle,
      canvasLabel: docTitle,
      zones,
      transcription,
      apparatus,
    },
  };
}

function parseCidocCrmDocument(text: string, title: string): HumanitiesPreviewInput {
  const timespans = new Map<string, string>();
  const tsRegex = /timespan\s+([^\s;]+)\s+edtf\s+"([^"]*)"\s*;/gi;
  let tm: RegExpExecArray | null;
  while ((tm = tsRegex.exec(text)) !== null) {
    timespans.set(tm[1]!, tm[2]!);
  }

  const entities: SparqlCidocEntity[] = [];
  const entityRegex = /entity\s+([^\s:]+)\s*:\s*([^\s{;]+)\s*(?:\{([^}]*)\}|;)/gi;
  let em: RegExpExecArray | null;
  while ((em = entityRegex.exec(text)) !== null) {
    const id = em[1]!;
    const type = em[2]!;
    const body = em[3] ?? "";
    const labelMatch = /\blabel\s*:\s*"([^"]*)"\s*;/i.exec(body);
    const tsPropMatch = /\btimespan\s*:\s*(?:"([^"]*)"|([^\s;]+))\s*;/i.exec(body);
    const edtfRef =
      tsPropMatch?.[1] ?? (tsPropMatch?.[2] ? (timespans.get(tsPropMatch[2]) ?? tsPropMatch[2]) : undefined);
    entities.push({
      id,
      type,
      ...(labelMatch?.[1] ? { label: labelMatch[1] } : {}),
      ...(edtfRef ? { edtf: edtfRef } : {}),
    });
  }

  const triples: SparqlCidocTriple[] = [];
  const tripleRegex = /triple\s+([^\s]+)\s+([^\s]+)\s+([^;]+?)\s*;/gi;
  let trm: RegExpExecArray | null;
  while ((trm = tripleRegex.exec(text)) !== null) {
    triples.push({
      subject: trm[1]!,
      predicate: trm[2]!,
      object: trm[3]!.trim(),
    });
  }

  const rows = triples.map((tr) => ({
    subject: tr.subject,
    predicate: tr.predicate,
    object: tr.object,
  }));

  return {
    mode: "sparql-cidoc",
    title,
    data: {
      title,
      entities,
      triples,
      query: "SELECT ?subject ?predicate ?object WHERE { ?subject ?predicate ?object . }",
      rows,
    },
  };
}

function parseSparqlDocument(text: string, title: string): HumanitiesPreviewInput {
  const triples: SparqlCidocTriple[] = [];
  const entityIds = new Set<string>();
  const entities: SparqlCidocEntity[] = [];

  const whereMatch = /WHERE\s*\{([\s\S]*)\}/i.exec(text);
  const body = whereMatch?.[1] ?? text;
  const stmtLines = body
    .split(/[.\n]/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#") && !l.startsWith("FILTER") && !l.startsWith("OPTIONAL"));

  for (const stmt of stmtLines) {
    const parts = stmt.split(/\s+/);
    if (parts.length >= 3) {
      const s = parts[0]!;
      const p = parts[1]!;
      const o = parts
        .slice(2)
        .join(" ")
        .replace(/[;{}]$/, "")
        .trim();
      if (!s || !p || !o) continue;
      triples.push({ subject: s, predicate: p, object: o });
      for (const term of [s, o]) {
        if (!entityIds.has(term) && !term.startsWith('"')) {
          entityIds.add(term);
          entities.push({
            id: term,
            type: term.startsWith("?") ? "Variable" : "CRM_Resource",
            label: term,
          });
        }
      }
    }
  }

  return {
    mode: "sparql-cidoc",
    title,
    data: {
      title,
      entities,
      triples,
      query: text.trim(),
      rows: triples.map((t) => ({ subject: t.subject, predicate: t.predicate, object: t.object })),
    },
  };
}

function extractIiifLabel(raw: unknown): string | undefined {
  if (typeof raw === "string") return raw;
  if (raw && typeof raw === "object") {
    const rec = raw as Record<string, unknown>;
    for (const val of Object.values(rec)) {
      if (Array.isArray(val) && typeof val[0] === "string") return val[0];
      if (typeof val === "string") return val;
    }
  }
  return undefined;
}

function parseIiifManifestJson(parsed: Record<string, unknown>, title: string): HumanitiesPreviewInput {
  const manifestLabel = extractIiifLabel(parsed["label"]) ?? title;
  const manifestId = typeof parsed["id"] === "string" ? parsed["id"] : undefined;
  const items = Array.isArray(parsed["items"]) ? parsed["items"] : [];
  const canvas = (parsed["type"] === "Canvas" ? parsed : items[0]) as Record<string, unknown> | undefined;

  const canvasId = typeof canvas?.["id"] === "string" ? canvas["id"] : undefined;
  const canvasLabel = extractIiifLabel(canvas?.["label"]) ?? manifestLabel;
  const width = typeof canvas?.["width"] === "number" ? canvas["width"] : undefined;
  const height = typeof canvas?.["height"] === "number" ? canvas["height"] : undefined;

  let imageUrl: string | undefined;
  const paintingPages = Array.isArray(canvas?.["items"]) ? canvas["items"] : [];
  for (const page of paintingPages) {
    const pageItems = Array.isArray((page as Record<string, unknown>)?.["items"])
      ? ((page as Record<string, unknown>)["items"] as Record<string, unknown>[])
      : [];
    for (const ann of pageItems) {
      const body = ann?.["body"] as Record<string, unknown> | undefined;
      if (body && typeof body["id"] === "string") {
        imageUrl = body["id"];
        break;
      }
    }
    if (imageUrl) break;
  }

  const zones: TeiIiifZoneBox[] = [];
  const transcription: TeiIiifTranscriptionSpan[] = [];
  const annPages = Array.isArray(canvas?.["annotations"]) ? canvas["annotations"] : [];
  let idx = 1;
  for (const page of annPages) {
    const pageItems = Array.isArray((page as Record<string, unknown>)?.["items"])
      ? ((page as Record<string, unknown>)["items"] as Record<string, unknown>[])
      : [];
    for (const ann of pageItems) {
      const target = ann?.["target"];
      let xywhRaw: string | undefined;
      if (typeof target === "string" && target.includes("xywh=")) {
        xywhRaw = target.slice(target.indexOf("xywh="));
      } else if (target && typeof target === "object") {
        const selector = (target as Record<string, unknown>)["selector"] as Record<string, unknown> | undefined;
        if (selector && typeof selector["value"] === "string") {
          xywhRaw = selector["value"];
        }
      }

      const body = ann?.["body"] as Record<string, unknown> | undefined;
      const bodyText = typeof body?.["value"] === "string" ? body["value"] : undefined;
      const zoneId = `zone-${idx}`;
      const spanId = `span-${idx}`;
      if (xywhRaw) {
        zones.push({
          id: zoneId,
          xywh: xywhRaw,
          label: bodyText ? bodyText.slice(0, 20) : `Z${idx}`,
          spanId,
        });
      }
      if (bodyText) {
        transcription.push({
          id: spanId,
          lineNumber: idx,
          ...(xywhRaw ? { zoneId } : {}),
          text: bodyText,
        });
      }
      idx++;
    }
  }

  return {
    mode: "tei-iiif",
    title: manifestLabel,
    data: {
      title: manifestLabel,
      manifestId,
      canvasId,
      canvasLabel,
      imageUrl,
      width,
      height,
      zones,
      transcription,
      apparatus: [],
    },
  };
}

/**
 * Automatically parses a Humanities/Heritage document into a typed `HumanitiesPreviewInput`
 * based on languageId or filename extension (`.tei`, `.epidoc.xml`, `.hm`, `.harris`,
 * `.conllu`, `.edtf`, `.mei`, `.krn`, `.crm`, `.cidoc`, `.rq`, `.sparql`, `.iiif.json`).
 */
export function parseHumanitiesDocumentToPreview(languageIdOrFilename: string, text: string): HumanitiesPreviewInput {
  const hint = languageIdOrFilename.trim().toLowerCase();
  const title = baseFileName(languageIdOrFilename);

  if (hint === "mei" || hint.endsWith(".mei")) {
    return {
      mode: "music-score",
      title,
      data: parseMeiToScoreInput(text, title),
    };
  }

  if (hint === "humdrum" || hint === "kern" || hint.endsWith(".krn")) {
    return {
      mode: "music-score",
      title,
      data: parseHumdrumToScoreInput(text, title),
    };
  }

  if (hint === "cidoc-crm" || hint === "cidoc" || hint.endsWith(".crm") || hint.endsWith(".cidoc")) {
    return parseCidocCrmDocument(text, title);
  }

  if (hint === "sparql" || hint.endsWith(".rq") || hint.endsWith(".sparql")) {
    return parseSparqlDocument(text, title);
  }

  if (hint === "conllu" || hint.endsWith(".conllu")) {
    return parseConlluDocument(text, title);
  }

  if (hint === "harris" || hint === "harris-matrix" || hint.endsWith(".hm") || hint.endsWith(".harris")) {
    return parseHarrisDocument(text, title);
  }

  if (hint === "edtf" || hint === "chronology" || hint.endsWith(".edtf")) {
    return parseEdtfDocument(text, title);
  }

  if (hint === "iiif" || hint.endsWith(".iiif.json") || hint.endsWith(".json")) {
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      if (
        parsed &&
        typeof parsed === "object" &&
        "mode" in parsed &&
        "data" in parsed &&
        parsed["data"] &&
        (parsed["mode"] === "stemma" ||
          parsed["mode"] === "harris" ||
          parsed["mode"] === "conllu" ||
          parsed["mode"] === "chronology" ||
          parsed["mode"] === "tei-iiif" ||
          parsed["mode"] === "music-score" ||
          parsed["mode"] === "sparql-cidoc")
      ) {
        return {
          ...(parsed as unknown as HumanitiesPreviewInput),
          title: typeof parsed["title"] === "string" ? parsed["title"] : title,
        };
      }
      if (
        parsed &&
        typeof parsed === "object" &&
        (hint.endsWith(".iiif.json") ||
          hint === "iiif" ||
          parsed["type"] === "Manifest" ||
          parsed["type"] === "Canvas" ||
          String(parsed["@context"] ?? "").includes("iiif"))
      ) {
        return parseIiifManifestJson(parsed, title);
      }
    } catch {
      // Fall through to default IIIF/TEI snippet
    }
  }

  if (
    hint === "tei" ||
    hint === "epidoc" ||
    hint === "xml" ||
    hint.endsWith(".tei") ||
    hint.endsWith(".epidoc.xml") ||
    hint.endsWith(".xml")
  ) {
    if (/<mei\b/i.test(text)) {
      return {
        mode: "music-score",
        title,
        data: parseMeiToScoreInput(text, title),
      };
    }
    return parseTeiDocument(text, title);
  }

  return {
    mode: "stemma",
    title,
    data: {
      title,
      nodes: [{ id: "omega", siglum: "Ω", label: title, kind: "archetype" }],
      edges: [],
    },
  };
}

/**
 * Pure headless HTML/SVG builder for the Humanities IDE Viewer Panel.
 * Supports all 7 digital humanities modes (`stemma`, `harris`, `conllu`,
 * `chronology`, `tei-iiif`, `music-score`, and `sparql-cidoc`).
 */
export function buildHumanitiesPreviewHtml(input: HumanitiesPreviewInput): string {
  const dataTheme = "theme" in input.data ? input.data.theme : undefined;
  const theme: HumanitiesTheme = input.theme ?? dataTheme ?? "dark";
  const palette = getPreviewPalette(theme);
  const title = resolveDocumentTitle(input);
  const modeLabel = getModeDisplayLabel(input.mode);
  const bodyHtml = renderDiagramBody(input, theme, palette);
  const nonce = generateNonce();

  let interactiveScript = "";
  if (input.mode === "tei-iiif") {
    interactiveScript = `<script nonce="${nonce}">
(function () {
  function clearActive() {
    document.querySelectorAll(".is-active").forEach(function (el) {
      el.classList.remove("is-active");
    });
  }
  function activatePair(zoneId, spanId) {
    clearActive();
    if (zoneId) {
      document.querySelectorAll('[data-zone-id="' + CSS.escape(zoneId) + '"]').forEach(function (el) {
        el.classList.add("is-active");
      });
    }
    if (spanId) {
      document.querySelectorAll('[data-span-id="' + CSS.escape(spanId) + '"]').forEach(function (el) {
        el.classList.add("is-active");
      });
    }
  }
  document.addEventListener("click", function (ev) {
    var target = ev.target && ev.target.closest ? ev.target.closest("[data-zone-id], [data-span-id]") : null;
    if (!target) return;
    activatePair(target.getAttribute("data-zone-id"), target.getAttribute("data-span-id"));
  });
})();
</script>`;
  } else if (input.mode === "sparql-cidoc") {
    interactiveScript = `<script nonce="${nonce}">
(function () {
  var filterInput = document.querySelector(".sparql-filter-input");
  if (filterInput) {
    filterInput.addEventListener("input", function () {
      var q = String(filterInput.value || "").trim().toLowerCase();
      document.querySelectorAll(".sparql-row").forEach(function (row) {
        var text = (row.getAttribute("data-filter-text") || "").toLowerCase();
        row.style.display = !q || text.indexOf(q) !== -1 ? "" : "none";
      });
    });
  }
  document.addEventListener("click", function (ev) {
    var node = ev.target && ev.target.closest ? ev.target.closest("[data-entity-id]") : null;
    if (!node) return;
    var entityId = node.getAttribute("data-entity-id");
    document.querySelectorAll(".is-active").forEach(function (el) { el.classList.remove("is-active"); });
    node.classList.add("is-active");
    document.querySelectorAll(".cidoc-edge").forEach(function (edge) {
      if (edge.getAttribute("data-subject") === entityId || edge.getAttribute("data-object") === entityId) {
        edge.classList.add("is-active");
      }
    });
  });
})();
</script>`;
  }

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src https: http: data: blob: vscode-webview-resource:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(title)}</title>
  <style>
    :root { color-scheme: ${theme}; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 16px;
      background: ${palette.bg};
      color: ${palette.fg};
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      line-height: 1.45;
    }
    .viewer-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 10px 14px;
      margin-bottom: 14px;
      background: ${palette.surface};
      border: 1px solid ${palette.border};
      border-radius: 8px;
    }
    .viewer-title {
      margin: 0;
      font-size: 15px;
      font-weight: 700;
    }
    .mode-badge {
      padding: 3px 9px;
      border-radius: 999px;
      background: ${palette.accentSoft};
      color: ${palette.accent};
      border: 1px solid ${palette.accent};
      font-size: 11px;
      font-weight: 600;
      white-space: nowrap;
    }
    .summary-bar {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-bottom: 12px;
    }
    .diagram-stage {
      background: ${palette.surface};
      border: 1px solid ${palette.border};
      border-radius: 8px;
      padding: 12px;
      overflow: auto;
    }
    .diagram-stage svg,
    .iiif-canvas-svg {
      display: block;
      max-width: 100%;
      height: auto;
    }
    .tei-iiif-split {
      display: grid;
      grid-template-columns: minmax(280px, 1fr) minmax(280px, 1fr);
      gap: 14px;
      align-items: start;
    }
    @media (max-width: 820px) {
      .tei-iiif-split { grid-template-columns: 1fr; }
    }
    .pane {
      background: ${palette.surface};
      border: 1px solid ${palette.border};
      border-radius: 8px;
      overflow: hidden;
    }
    .pane-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      padding: 10px 12px;
      background: ${palette.surfaceAlt};
      border-bottom: 1px solid ${palette.border};
    }
    .pane-title {
      font-size: 13px;
      font-weight: 700;
    }
    .pane-meta {
      font-size: 11px;
      color: ${palette.muted};
      font-family: ui-monospace, SFMono-Regular, monospace;
    }
    .iiif-canvas-frame {
      padding: 10px;
      overflow: auto;
    }
    .iiif-zone, .cidoc-node { cursor: pointer; }
    .iiif-zone.is-active rect:first-child,
    .cidoc-node.is-active rect:first-child {
      stroke-width: 3.5;
      filter: drop-shadow(0 0 4px ${palette.accent});
    }
    .cidoc-edge.is-active path {
      stroke-width: 2.8;
      opacity: 1;
    }
    .tei-transcription-list {
      padding: 10px 12px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .tei-span {
      padding: 8px 10px;
      border: 1px solid ${palette.border};
      border-radius: 6px;
      background: ${palette.surfaceAlt};
      cursor: pointer;
    }
    .tei-span.is-active,
    .apparatus-entry.is-active {
      border-color: ${palette.accent};
      background: ${palette.accentSoft};
    }
    .tei-span-meta {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-bottom: 4px;
      font-size: 11px;
    }
    .tei-span-text {
      font-family: Georgia, "Times New Roman", serif;
      font-size: 14px;
    }
    .meta-pill,
    .zone-ref,
    .tag {
      padding: 1px 6px;
      border-radius: 4px;
      font-family: ui-monospace, SFMono-Regular, monospace;
      font-size: 10.5px;
      border: 1px solid ${palette.border};
      color: ${palette.muted};
    }
    .zone-ref {
      color: ${palette.accent};
      border-color: ${palette.accent};
    }
    .tag-uncertain {
      color: ${palette.amber};
      background: ${palette.amberSoft};
      border-color: ${palette.amber};
    }
    .tag-lacuna {
      color: ${palette.rose};
      background: ${palette.roseSoft};
      border-color: ${palette.rose};
    }
    .tag-ok {
      color: ${palette.emerald};
      background: ${palette.emeraldSoft};
      border-color: ${palette.emerald};
    }
    .apparatus-panel {
      border-top: 1px solid ${palette.border};
      padding: 10px 12px 12px;
    }
    .apparatus-title {
      font-size: 12px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: ${palette.muted};
      margin-bottom: 8px;
    }
    .apparatus-list {
      list-style: none;
      margin: 0;
      padding: 0;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .apparatus-entry {
      padding: 7px 9px;
      border: 1px solid ${palette.border};
      border-radius: 6px;
      font-size: 12.5px;
    }
    .app-lemma { font-family: Georgia, "Times New Roman", serif; }
    .app-reading { font-style: italic; }
    .witness-list {
      font-family: ui-monospace, SFMono-Regular, monospace;
      font-size: 11px;
      color: ${palette.accent};
    }
    .app-note {
      margin-top: 3px;
      font-size: 11.5px;
      color: ${palette.muted};
    }
    .sparql-cidoc-explorer {
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .cidoc-graph-frame {
      border: none;
      border-radius: 0;
    }
    .sparql-query-panel {
      background: ${palette.surface};
      border: 1px solid ${palette.border};
      border-radius: 8px;
      padding: 10px 12px;
    }
    .sparql-query-box {
      margin: 0;
      padding: 10px 12px;
      border-radius: 6px;
      background: ${palette.surfaceAlt};
      border: 1px solid ${palette.border};
      font-family: ui-monospace, SFMono-Regular, monospace;
      font-size: 12px;
      overflow-x: auto;
    }
    .sparql-filter-input {
      width: 240px;
      max-width: 100%;
      padding: 4px 8px;
      border-radius: 6px;
      border: 1px solid ${palette.border};
      background: ${palette.bg};
      color: ${palette.fg};
      font-size: 12px;
    }
    .sparql-table-wrap {
      overflow-x: auto;
      padding: 8px 12px 12px;
    }
    .sparql-results-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12px;
      font-family: ui-monospace, SFMono-Regular, monospace;
    }
    .sparql-results-table th,
    .sparql-results-table td {
      text-align: left;
      padding: 6px 10px;
      border-bottom: 1px solid ${palette.border};
    }
    .sparql-results-table th {
      color: ${palette.muted};
      font-weight: 700;
      background: ${palette.surfaceAlt};
    }
    .empty-note {
      font-size: 12px;
      color: ${palette.muted};
      font-style: italic;
    }
  </style>
</head>
<body class="humanities-viewer theme-${theme}" data-mode="${escapeHtml(input.mode)}">
  <header class="viewer-header">
    <h1 class="viewer-title">${escapeHtml(title)}</h1>
    <span class="mode-badge">${escapeHtml(modeLabel)}</span>
  </header>
  <main class="viewer-content">${bodyHtml}</main>
  ${interactiveScript}
</body>
</html>`;
}
