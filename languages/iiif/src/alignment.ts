// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseMediaFragmentUri, parseXywhSpec, type ParsedXywhBox } from "./ast.js";

export interface IiifAnnotatedZone {
  readonly annotationId?: string | undefined;
  readonly motivation?: string | undefined;
  readonly targetCanvasId: string;
  readonly xywh: ParsedXywhBox;
  readonly bodyText?: string | undefined;
  readonly bodyId?: string | undefined;
}

export interface IiifCanvasZone {
  readonly canvasId: string;
  readonly label?: string | undefined;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly zones: readonly IiifAnnotatedZone[];
}

function extractLabelText(labelObj: unknown): string | undefined {
  if (typeof labelObj === "string") return labelObj;
  if (labelObj && typeof labelObj === "object") {
    for (const val of Object.values(labelObj as Record<string, unknown>)) {
      if (Array.isArray(val) && typeof val[0] === "string") {
        return val[0];
      }
    }
  }
  return undefined;
}

function extractBodyInfo(body: unknown): { bodyText?: string | undefined; bodyId?: string | undefined } {
  if (typeof body === "string") {
    return { bodyId: body };
  }
  if (Array.isArray(body) && body.length > 0) {
    return extractBodyInfo(body[0]);
  }
  if (body && typeof body === "object") {
    const rec = body as Record<string, unknown>;
    const bodyId = typeof rec["id"] === "string" ? rec["id"] : undefined;
    const bodyText = typeof rec["value"] === "string" ? rec["value"] : undefined;
    return { bodyText, bodyId };
  }
  return {};
}

function extractTargetRegions(target: unknown): Array<{ canvasId: string; xywh: ParsedXywhBox }> {
  const results: Array<{ canvasId: string; xywh: ParsedXywhBox }> = [];
  if (typeof target === "string") {
    const parsed = parseMediaFragmentUri(target);
    if (parsed.xywh) {
      results.push({ canvasId: parsed.baseId, xywh: parsed.xywh });
    }
    return results;
  }
  if (Array.isArray(target)) {
    for (const item of target) {
      results.push(...extractTargetRegions(item));
    }
    return results;
  }
  if (target && typeof target === "object") {
    const rec = target as Record<string, unknown>;
    if (rec["type"] === "SpecificResource") {
      let canvasId: string | undefined;
      if (typeof rec["source"] === "string") {
        canvasId = parseMediaFragmentUri(rec["source"]).baseId;
      } else if (rec["source"] && typeof rec["source"] === "object") {
        const srcId = (rec["source"] as Record<string, unknown>)["id"];
        if (typeof srcId === "string") {
          canvasId = parseMediaFragmentUri(srcId).baseId;
        }
      }
      const selector = rec["selector"];
      if (canvasId && selector && typeof selector === "object") {
        const selRec = selector as Record<string, unknown>;
        if (selRec["type"] === "FragmentSelector" && typeof selRec["value"] === "string") {
          const parsed = parseXywhSpec(selRec["value"]);
          if (parsed.box) {
            results.push({ canvasId, xywh: parsed.box });
          }
        }
      }
      return results;
    }
    if (typeof rec["id"] === "string") {
      const parsed = parseMediaFragmentUri(rec["id"]);
      if (parsed.xywh) {
        results.push({ canvasId: parsed.baseId, xywh: parsed.xywh });
      }
    }
  }
  return results;
}

/**
 * Extracts canvas IDs, dimensions (`width`/`height`), and annotated `xywh` zones
 * from a IIIF Presentation 3.0 manifest (JSON string or parsed object) for
 * TEI `<surface>` / `<zone>` <-> IIIF alignment.
 */
export function extractIiifCanvasZones(source: string | Record<string, unknown>): IiifCanvasZone[] {
  let manifest: Record<string, unknown>;
  if (typeof source === "string") {
    const parsed: unknown = JSON.parse(source);
    if (!parsed || typeof parsed !== "object") return [];
    manifest = parsed as Record<string, unknown>;
  } else {
    manifest = source;
  }

  const items = Array.isArray(manifest["items"]) ? manifest["items"] : [];
  const zonesByCanvas = new Map<string, IiifAnnotatedZone[]>();
  const canvases: Array<{
    canvasId: string;
    label?: string | undefined;
    width?: number | undefined;
    height?: number | undefined;
  }> = [];

  const collectFromPages = (pages: unknown): void => {
    if (!Array.isArray(pages)) return;
    for (const page of pages) {
      if (!page || typeof page !== "object") continue;
      const pageItems = (page as Record<string, unknown>)["items"];
      if (!Array.isArray(pageItems)) continue;
      for (const ann of pageItems) {
        if (!ann || typeof ann !== "object") continue;
        const annRec = ann as Record<string, unknown>;
        const annotationId = typeof annRec["id"] === "string" ? annRec["id"] : undefined;
        const motivation =
          typeof annRec["motivation"] === "string"
            ? annRec["motivation"]
            : Array.isArray(annRec["motivation"]) && typeof annRec["motivation"][0] === "string"
              ? annRec["motivation"][0]
              : undefined;
        const { bodyText, bodyId } = extractBodyInfo(annRec["body"]);
        const regions = extractTargetRegions(annRec["target"]);
        for (const reg of regions) {
          let list = zonesByCanvas.get(reg.canvasId);
          if (!list) {
            list = [];
            zonesByCanvas.set(reg.canvasId, list);
          }
          list.push({
            annotationId,
            motivation,
            targetCanvasId: reg.canvasId,
            xywh: reg.xywh,
            bodyText,
            bodyId,
          });
        }
      }
    }
  };

  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const cRec = item as Record<string, unknown>;
    const canvasId = typeof cRec["id"] === "string" ? cRec["id"] : undefined;
    if (!canvasId) continue;

    canvases.push({
      canvasId,
      label: extractLabelText(cRec["label"]),
      width: typeof cRec["width"] === "number" ? cRec["width"] : undefined,
      height: typeof cRec["height"] === "number" ? cRec["height"] : undefined,
    });
    if (!zonesByCanvas.has(canvasId)) {
      zonesByCanvas.set(canvasId, []);
    }

    collectFromPages(cRec["items"]);
    collectFromPages(cRec["annotations"]);
  }

  collectFromPages(manifest["annotations"]);

  return canvases.map((c) => ({
    canvasId: c.canvasId,
    label: c.label,
    width: c.width,
    height: c.height,
    zones: zonesByCanvas.get(c.canvasId) ?? [],
  }));
}
