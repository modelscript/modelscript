// SPDX-License-Identifier: AGPL-3.0-or-later
// Unified Bidirectional Projection & Inverse-Edit Protocol for @modelscript/compiler LSPs.
// Serves 2D (schematic, floorplan, sketch, ECAD), 3D (B-Rep + TNP, assemblies), VR (gestures, poses),
// Tabular/Graph/Custom UI widget bindings, and simulation/FEA/CFD/MuJoCo stream manifests.

export function offsetToPos(text, offset) {
  const clamped = Math.max(0, Math.min(offset, text.length));
  let line = 0;
  let col = 0;
  for (let i = 0; i < clamped; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      col = 0;
    } else {
      col++;
    }
  }
  return { line, character: col };
}

export function posToOffset(text, pos) {
  if (!pos) return 0;
  const targetLine = Math.max(0, pos.line | 0);
  const targetCol = Math.max(0, pos.character | 0);
  let line = 0;
  let i = 0;
  while (i < text.length && line < targetLine) {
    if (text.charCodeAt(i) === 10) line++;
    i++;
  }
  let col = 0;
  while (i < text.length && col < targetCol && text.charCodeAt(i) !== 10) {
    i++;
    col++;
  }
  return i;
}

export function spanToRange(text, start, end) {
  return {
    start: offsetToPos(text, start),
    end: offsetToPos(text, Math.max(start, end)),
  };
}

function skipWsAndComments(text, i) {
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < n && text[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < n && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i = Math.min(n, i + 2);
      continue;
    }
    break;
  }
  return i;
}

function findMatchingDelim(text, openIdx, openCh, closeCh) {
  let depth = 0;
  let i = openIdx;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      while (i < n) {
        if (text[i] === "\\") {
          i += 2;
          continue;
        }
        if (text[i] === q) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < n && text[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < n && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i = Math.min(n, i + 2);
      continue;
    }
    if (ch === openCh) depth++;
    else if (ch === closeCh) {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

function splitTopLevelArgs(argStr, baseOffset) {
  const args = [];
  let depth = 0;
  let start = 0;
  let i = 0;
  const n = argStr.length;
  while (i < n) {
    const ch = argStr[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      while (i < n) {
        if (argStr[i] === "\\") {
          i += 2;
          continue;
        }
        if (argStr[i] === q) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      const raw = argStr.slice(start, i);
      const trimmed = raw.trim();
      if (trimmed.length > 0) {
        const lead = raw.indexOf(trimmed);
        args.push({
          text: trimmed,
          start: baseOffset + start + lead,
          end: baseOffset + start + lead + trimmed.length,
        });
      }
      start = i + 1;
    }
    i++;
  }
  const tail = argStr.slice(start);
  const trimmedTail = tail.trim();
  if (trimmedTail.length > 0) {
    const lead = tail.indexOf(trimmedTail);
    args.push({
      text: trimmedTail,
      start: baseOffset + start + lead,
      end: baseOffset + start + lead + trimmedTail.length,
    });
  }
  return args;
}

function parseLiteralValue(raw) {
  const t = raw.trim();
  if (t === "true") return { value: true, literal: true };
  if (t === "false") return { value: false, literal: true };
  if (/^0[xX][0-9a-fA-F]+$/.test(t)) {
    return { value: Number(t), literal: true };
  }
  if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(t)) {
    return { value: Number(t), literal: true };
  }
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return { value: t.slice(1, -1), literal: true };
  }
  if (t.startsWith("[") && t.endsWith("]")) {
    const inner = t.slice(1, -1).trim();
    if (!inner) return { value: [], literal: true };
    const items = splitTopLevelArgs(inner, 0).map((a) => parseLiteralValue(a.text));
    return {
      value: items.map((x) => x.value),
      literal: items.every((x) => x.literal),
    };
  }
  if (t.startsWith("{") && t.endsWith("}")) {
    const inner = t.slice(1, -1).trim();
    if (!inner) return { value: {}, literal: true };
    const obj = {};
    let allLit = true;
    for (const part of splitTopLevelArgs(inner, 0)) {
      const colon = part.text.indexOf(":");
      if (colon > 0) {
        const k = part.text
          .slice(0, colon)
          .trim()
          .replace(/^["']|["']$/g, "");
        const v = parseLiteralValue(part.text.slice(colon + 1));
        obj[k] = v.value;
        if (!v.literal) allLit = false;
      } else {
        allLit = false;
      }
    }
    return { value: obj, literal: allLit };
  }
  return { value: t, literal: false };
}

function parseRecordKeySpans(text, openBraceIdx, closeBraceIdx) {
  const spans = {};
  if (openBraceIdx < 0 || closeBraceIdx <= openBraceIdx) return spans;
  const inner = text.slice(openBraceIdx + 1, closeBraceIdx);
  const parts = splitTopLevelArgs(inner, openBraceIdx + 1);
  for (const part of parts) {
    let colon = -1;
    let depth = 0;
    for (let i = 0; i < part.text.length; i++) {
      const ch = part.text[i];
      if (ch === '"' || ch === "'") {
        const q = ch;
        i++;
        while (i < part.text.length) {
          if (part.text[i] === "\\") {
            i += 2;
            continue;
          }
          if (part.text[i] === q) break;
          i++;
        }
        continue;
      }
      if (ch === "{" || ch === "[" || ch === "(") depth++;
      else if (ch === "}" || ch === "]" || ch === ")") depth = Math.max(0, depth - 1);
      else if (ch === ":" && depth === 0) {
        colon = i;
        break;
      }
    }
    if (colon <= 0) continue;
    const key = part.text
      .slice(0, colon)
      .trim()
      .replace(/^["']|["']$/g, "");
    const rawVal = part.text.slice(colon + 1);
    const trimmedVal = rawVal.trim();
    const lead = rawVal.indexOf(trimmedVal);
    const valStart = part.start + colon + 1 + (lead >= 0 ? lead : 0);
    const valEnd = valStart + trimmedVal.length;
    const entry = {
      start: part.start,
      end: part.end,
      valStart,
      valEnd,
      raw: trimmedVal,
    };
    if (trimmedVal.startsWith("{") && trimmedVal.endsWith("}")) {
      entry.openBraceIdx = valStart;
      entry.closeBraceIdx = valEnd - 1;
    }
    spans[key] = entry;
  }
  return spans;
}

function formatMsValue(val) {
  if (typeof val === "number") {
    return Number.isFinite(val) ? String(Number(val.toFixed(6))) : "0";
  }
  if (typeof val === "boolean") return val ? "true" : "false";
  if (typeof val === "string") return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map(formatMsValue).join(", ")}]`;
  if (val && typeof val === "object") {
    const entries = Object.entries(val).map(([k, v]) => `${k}: ${formatMsValue(v)}`);
    return `{ ${entries.join(", ")} }`;
  }
  return String(val);
}

function parseAnnotationsBefore(text, limitOffset) {
  const annotations = [];
  const annRe = /@([A-Za-z_][A-Za-z0-9_]*)\s*(?:\(([^)]*)\))?/g;
  // Scan all @annotations in text, then keep contiguous ones right before limitOffset or inside declarations
  return { annRe };
}

function parseAnnotationProps(argStr, baseOffset) {
  const props = {};
  const propSpans = {};
  for (const arg of splitTopLevelArgs(argStr, baseOffset)) {
    const eqIdx = arg.text.indexOf("=");
    if (eqIdx > 0) {
      const key = arg.text.slice(0, eqIdx).trim();
      const valRaw = arg.text.slice(eqIdx + 1);
      const valTrim = valRaw.trim();
      const lead = valRaw.indexOf(valTrim);
      const valStart = arg.start + eqIdx + 1 + lead;
      const valEnd = valStart + valTrim.length;
      const parsed = parseLiteralValue(valTrim);
      props[key] = parsed.value;
      propSpans[key] = { start: valStart, end: valEnd, editable: parsed.literal };
    } else if (Object.keys(props).length === 0) {
      const parsed = parseLiteralValue(arg.text);
      props._default = parsed.value;
      propSpans._default = { start: arg.start, end: arg.end, editable: parsed.literal };
    }
  }
  return { props, propSpans };
}

function scanModelScriptDocument(uri, text) {
  const entities = [];
  const connections = [];
  const params = [];
  const layers = [];
  const primitives = [];
  const streamBindings = [];
  const uiApps = [];
  const sheets = [];
  const tours = [];
  const seenSheetStarts = new Set();
  const seenTourStarts = new Set();

  // Collect all @annotation(...) occurrences with spans
  const allAnns = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '"' || text[i] === "'") {
      const q = text[i];
      i++;
      while (i < text.length) {
        if (text[i] === "\\") {
          i += 2;
          continue;
        }
        if (text[i] === q) break;
        i++;
      }
      continue;
    }
    if (text[i] === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (text[i] === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
      continue;
    }
    if (text[i] === "@") {
      const m = text.slice(i + 1).match(/^([A-Za-z_][A-Za-z0-9_]*)/);
      if (m) {
        const name = m[1];
        let end = i + 1 + name.length;
        let argsText = "";
        let argsStart = end;
        let argsEnd = end;
        const afterName = skipWsAndComments(text, end);
        if (text[afterName] === "(") {
          const closeIdx = findMatchingDelim(text, afterName, "(", ")");
          if (closeIdx > afterName) {
            argsStart = afterName + 1;
            argsEnd = closeIdx;
            argsText = text.slice(argsStart, argsEnd);
            end = closeIdx + 1;
          }
        }
        const parsed = parseAnnotationProps(argsText, argsStart);
        allAnns.push({
          name,
          start: i,
          end,
          argsStart,
          argsEnd,
          props: parsed.props,
          propSpans: parsed.propSpans,
        });
        i = end - 1;
      }
    }
  }

  function takeLeadingAnnotations(declStart) {
    // Gather annotations immediately preceding declStart (with only whitespace/comments between)
    const matched = [];
    let cursor = declStart;
    for (let idx = allAnns.length - 1; idx >= 0; idx--) {
      const ann = allAnns[idx];
      if (ann.end <= cursor) {
        const between = text.slice(ann.end, cursor);
        if (/^(?:\s|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*$/.test(between)) {
          matched.unshift(ann);
          cursor = ann.start;
        }
      }
    }
    return matched;
  }

  function recordSheetAnn(a, entityId = null) {
    if (seenSheetStarts.has(a.start)) return;
    seenSheetStarts.add(a.start);
    const raw =
      a.props._default && typeof a.props._default === "object" && !Array.isArray(a.props._default)
        ? a.props._default
        : a.props;
    const id =
      raw.id ?? raw.sheet ?? (typeof a.props._default === "string" ? a.props._default : `sheet_${sheets.length}`);
    const sheetObj = {
      ...raw,
      id,
      title: raw.title ?? raw.name ?? id,
      ...(entityId ? { entityId } : {}),
      annSpan: spanToRange(text, a.start, a.end),
    };
    delete sheetObj._default;
    sheets.push(sheetObj);
  }

  function recordTourAnn(a, entityId = null) {
    if (seenTourStarts.has(a.start)) return;
    seenTourStarts.add(a.start);
    const raw =
      a.props._default && typeof a.props._default === "object" && !Array.isArray(a.props._default)
        ? a.props._default
        : a.props;
    const id = raw.id ?? raw.name ?? (typeof a.props._default === "string" ? a.props._default : `tour_${tours.length}`);
    const stops = Array.isArray(raw.stops) ? raw.stops : Array.isArray(raw.camStops) ? raw.camStops : [];
    const tourObj = {
      ...raw,
      id,
      title: raw.title ?? raw.name ?? id,
      stops,
      ...(entityId ? { entityId } : {}),
      annSpan: spanToRange(text, a.start, a.end),
    };
    delete tourObj._default;
    tours.push(tourObj);
  }

  function buildFacetsFromAnns(anns, ownerEntityId = null) {
    const facets = {};
    let origin = null;
    let viewAnn = null;
    for (const a of anns) {
      if (a.name === "view") {
        viewAnn = a;
        const v =
          a.props._default && typeof a.props._default === "object" && !Array.isArray(a.props._default)
            ? a.props._default
            : a.props;
        if (v.tag !== undefined) facets.tag = v.tag;
        if (v.d2 && typeof v.d2 === "object") {
          const d2 = v.d2;
          facets.d2 = {
            ...(facets.d2 || {}),
            ...(d2.sheet !== undefined ? { sheet: d2.sheet } : {}),
            ...(d2.coordSys !== undefined ? { coordSys: d2.coordSys } : {}),
            ...(d2.layer !== undefined ? { layer: d2.layer } : {}),
            ...(d2.group !== undefined ? { group: d2.group } : {}),
            x: Array.isArray(d2.pos) ? (d2.pos[0] ?? 0) : (d2.x ?? 0),
            y: Array.isArray(d2.pos) ? (d2.pos[1] ?? 0) : (d2.y ?? 0),
            w: Array.isArray(d2.size) ? (d2.size[0] ?? 80) : (d2.w ?? 80),
            h: Array.isArray(d2.size) ? (d2.size[1] ?? 60) : (d2.h ?? 60),
            rot: d2.rot ?? 0,
            ...(d2.flipX !== undefined ? { flipX: d2.flipX } : {}),
            ...(d2.flipY !== undefined ? { flipY: d2.flipY } : {}),
            ...(d2.icon !== undefined ? { icon: d2.icon } : {}),
            ...(d2.graphics !== undefined ? { graphics: d2.graphics } : {}),
            ...(d2.jump3d !== undefined ? { jump3d: d2.jump3d } : {}),
            ...(d2.edge !== undefined ? { edge: d2.edge } : {}),
            ...(d2.widget !== undefined ? { widget: d2.widget } : {}),
            annSpan: spanToRange(text, a.start, a.end),
            _ann: a,
          };
        }
        if (v.d3 && typeof v.d3 === "object") {
          const d3 = v.d3;
          facets.d3 = {
            ...(facets.d3 || {}),
            pos: d3.pos ?? [0, 0, 0],
            rot: d3.rot ?? [0, 0, 0],
            scale: d3.scale ?? [1, 1, 1],
            ...(d3.geom !== undefined ? { geom: d3.geom } : {}),
            ...(d3.mesh !== undefined ? { mesh: d3.mesh } : {}),
            ...(d3.mat !== undefined ? { mat: d3.mat } : {}),
            ...(d3.cam !== undefined ? { cam: d3.cam } : {}),
            ...(d3.pipe !== undefined ? { pipe: d3.pipe } : {}),
            ...(d3.flowSpeed !== undefined ? { flowSpeed: d3.flowSpeed } : {}),
            annSpan: spanToRange(text, a.start, a.end),
            _ann: a,
          };
        }
        if (v.vr && typeof v.vr === "object") {
          const vr = v.vr;
          facets.vr = {
            grab: vr.grab ?? "free-3d",
            ...(vr.axis !== undefined ? { axis: vr.axis } : {}),
            ...(vr.limits !== undefined ? { limits: vr.limits } : {}),
            snap: vr.snap ?? 0,
            bounds: vr.bounds ?? null,
            ...(vr.bind !== undefined ? { bind: vr.bind } : {}),
            annSpan: spanToRange(text, a.start, a.end),
            _ann: a,
          };
        }
        if (v.provenance && typeof v.provenance === "object") {
          origin = {
            uri: v.provenance.uri ?? v.provenance.originUri ?? null,
            line: v.provenance.line ?? v.provenance.originLine ?? null,
            col: v.provenance.col ?? v.provenance.originCol ?? null,
          };
        }
        if (Array.isArray(v.anim)) {
          for (const animItem of v.anim) {
            if (!animItem || typeof animItem !== "object") continue;
            streamBindings.push({
              bufferId: animItem.bufferId ?? `${uri}#anim_${streamBindings.length}`,
              kind: "animation",
              stride: animItem.stride ?? 1,
              layout: Array.isArray(animItem.layout) ? animItem.layout : [animItem.var ?? "state"],
              targets: Array.isArray(animItem.targets)
                ? animItem.targets
                : animItem.target !== undefined
                  ? [animItem.target]
                  : [],
              ...(animItem.gain !== undefined ? { gain: animItem.gain } : {}),
              annSpan: spanToRange(text, a.start, a.end),
            });
          }
        }
      } else if (a.name === "diagram") {
        facets.d2 = {
          ...(facets.d2 || {}),
          x: a.props.x ?? 0,
          y: a.props.y ?? 0,
          w: a.props.w ?? 80,
          h: a.props.h ?? 60,
          rot: a.props.rot ?? 0,
          annSpan: spanToRange(text, a.start, a.end),
          _ann: a,
        };
      } else if (a.name === "icon") {
        facets.d2 = {
          ...(facets.d2 || {}),
          icon: {
            viewBox: a.props.viewBox ?? [-100, -100, 100, 100],
            shapes: a.props.shapes ?? [],
            ref: a.props.ref ?? a.props._default ?? null,
          },
        };
      } else if (a.name === "pose3d") {
        facets.d3 = {
          ...(facets.d3 || {}),
          pos: a.props.pos ?? [0, 0, 0],
          rot: a.props.rot ?? [0, 0, 0],
          scale: a.props.scale ?? [1, 1, 1],
          annSpan: spanToRange(text, a.start, a.end),
          _ann: a,
        };
      } else if (a.name === "vr") {
        facets.vr = {
          grab: a.props.grab ?? "free-3d",
          snap: a.props.snap ?? 0,
          bounds: a.props.bounds ?? null,
          annSpan: spanToRange(text, a.start, a.end),
          _ann: a,
        };
      } else if (a.name === "ui" || a.name === "ui_table" || a.name === "ui_graph" || a.name === "ui_app") {
        facets.ui = {
          ...(facets.ui || {}),
          [a.name]: a.props,
        };
      } else if (a.name === "provenance") {
        origin = {
          uri: a.props.originUri ?? null,
          line: a.props.originLine ?? null,
          col: a.props.originCol ?? null,
        };
      } else if (a.name === "stream" || a.name === "physics" || a.name === "field") {
        streamBindings.push({
          bufferId: a.props.bufferId ?? `${uri}#${a.name}_${streamBindings.length}`,
          kind: a.name === "physics" ? "physics" : a.name === "field" ? "field" : "animation",
          stride: a.props.stride ?? 3,
          layout: Array.isArray(a.props.layout) ? a.props.layout : [a.props.var ?? "state"],
          targets: Array.isArray(a.props.targets) ? a.props.targets : [],
          annSpan: spanToRange(text, a.start, a.end),
        });
      } else if (a.name === "sheet") {
        recordSheetAnn(a, ownerEntityId);
      } else if (a.name === "tour") {
        recordTourAnn(a, ownerEntityId);
      }
    }
    return { facets, origin, viewAnn };
  }

  // Scan top-level and nested entity / struct / component declarations
  const entityRe =
    /(?:^|\n)[ \t]*(?:export[ \t]+)?(?:(entity|struct|meta)|([A-Za-z_][A-Za-z0-9_]*))[ \t]+([A-Za-z_][A-Za-z0-9_]*)(?:[ \t]*:[ \t]*([A-Za-z_][A-Za-z0-9_<>.]*))?[ \t]*\{/g;
  let em;
  while ((em = entityRe.exec(text)) !== null) {
    const keywordOrMeta = em[1] || em[2];
    if (
      keywordOrMeta === "fn" ||
      keywordOrMeta === "if" ||
      keywordOrMeta === "for" ||
      keywordOrMeta === "while" ||
      keywordOrMeta === "else"
    ) {
      continue;
    }
    const name = em[3];
    const superType = em[4] || null;
    const lineLead = em[0].startsWith("\n") ? 1 : 0;
    const declStart = em.index + lineLead + em[0].slice(lineLead).search(/\S/);
    const braceStart = em.index + em[0].length - 1;
    const braceEnd = findMatchingDelim(text, braceStart, "{", "}");
    if (braceEnd < 0) continue;

    const anns = takeLeadingAnnotations(declStart);
    const { facets, origin, viewAnn } = buildFacetsFromAnns(anns, name);
    const bodyText = text.slice(braceStart + 1, braceEnd);
    const bodyBase = braceStart + 1;

    const entityObj = {
      id: name,
      kind: keywordOrMeta,
      superType,
      label: name,
      declSpan: spanToRange(text, declStart, braceEnd + 1),
      insertHeadOffset: declStart,
      bodyInsertOffset: braceEnd,
      originUri: origin?.uri ?? undefined,
      originSpan:
        origin?.line != null
          ? {
              start: { line: origin.line, character: origin.col ?? 0 },
              end: { line: origin.line, character: origin.col ?? 0 },
            }
          : undefined,
      facets,
      _anns: anns,
      _viewAnn: viewAnn,
      _startOffset: declStart,
      _endOffset: braceEnd + 1,
    };
    entities.push(entityObj);

    if (facets.ui?.ui_app) {
      uiApps.push({
        appId: `${name}.app`,
        entityId: name,
        entry: facets.ui.ui_app.entry ?? null,
        bind: facets.ui.ui_app.bind ?? {},
      });
    }

    // Scan fields/parameters inside entity body
    const fieldRe =
      /(?:^|\n)[ \t]*(?:(param|let|var|field)[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*(?::[ \t]*([A-Za-z_][A-Za-z0-9_<>.]*))?[ \t]*=[ \t]*([^;\n]+)[ \t]*;/g;
    let fm;
    while ((fm = fieldRe.exec(bodyText)) !== null) {
      const fName = fm[2];
      const fType = fm[3] || "number";
      const valRaw = fm[4].trim();
      const leadWs = fm[0].startsWith("\n") ? 1 : 0;
      const fDeclStart = bodyBase + fm.index + leadWs + fm[0].slice(leadWs).search(/\S/);
      const eqPos = fm[0].indexOf("=");
      const afterEq = fm[0].slice(eqPos + 1);
      const valLead = afterEq.indexOf(valRaw);
      const valStart = bodyBase + fm.index + eqPos + 1 + valLead;
      const valEnd = valStart + valRaw.length;
      const fAnns = takeLeadingAnnotations(fDeclStart);
      const uiAnn = fAnns.find((a) => a.name === "ui");
      const parsedVal = parseLiteralValue(valRaw);

      params.push({
        path: `${name}.${fName}`,
        entityId: name,
        name: fName,
        type: fType,
        unit: uiAnn?.props?.unit ?? undefined,
        value: parsedVal.value,
        editable: parsedVal.literal,
        exprText: parsedVal.literal ? undefined : valRaw,
        valueSpan: spanToRange(text, valStart, valEnd),
        _startOffset: valStart,
        _endOffset: valEnd,
        uiMeta: uiAnn ? uiAnn.props : undefined,
      });

      // Detect parametric B-Rep feature calls in field/binding initializers
      const brepRe = /\b(box|cylinder|sphere|extrude|fillet|chamfer|offsetFace)\s*\(/g;
      let bm;
      let featIdx = 0;
      while ((bm = brepRe.exec(valRaw)) !== null) {
        const featKind = bm[1];
        const parenOpen = valStart + bm.index + bm[0].length - 1;
        const parenClose = findMatchingDelim(text, parenOpen, "(", ")");
        if (parenClose > parenOpen) {
          const fArgs = splitTopLevelArgs(text.slice(parenOpen + 1, parenClose), parenOpen + 1).map((a) => ({
            ...a,
            ...parseLiteralValue(a.text),
          }));
          const provenanceId = `${name}.${fName}.${featKind}#${featIdx++}`;
          primitives.push({
            id: provenanceId,
            provenanceId,
            entityId: name,
            kind: "brep-feature",
            featureKind: featKind,
            sourceSpan: spanToRange(text, valStart + bm.index, parenClose + 1),
            _featureStart: valStart + bm.index,
            _featureEnd: parenClose + 1,
            _argSpans: fArgs,
          });
        }
      }
    }
  }

  // Scan top-level `let` / `global let` / `param` declarations
  const topParamRe =
    /(?:^|\n)[ \t]*(?:export[ \t]+)?(?:global[ \t]+)?(let|const|param)[ \t]+([A-Za-z_][A-Za-z0-9_]*)[ \t]*(?::[ \t]*([A-Za-z_][A-Za-z0-9_<>.]*))?[ \t]*=[ \t]*([^;\n]+)[ \t]*;/g;
  let pm;
  while ((pm = topParamRe.exec(text)) !== null) {
    const pName = pm[2];
    const pType = pm[3] || "number";
    const valRaw = pm[4].trim();
    const leadWs = pm[0].startsWith("\n") ? 1 : 0;
    const pDeclStart = pm.index + leadWs + pm[0].slice(leadWs).search(/\S/);
    const eqPos = pm[0].indexOf("=");
    const afterEq = pm[0].slice(eqPos + 1);
    const valLead = afterEq.indexOf(valRaw);
    const valStart = pm.index + eqPos + 1 + valLead;
    const valEnd = valStart + valRaw.length;
    const pAnns = takeLeadingAnnotations(pDeclStart);
    const uiAnn = pAnns.find((a) => a.name === "ui");
    const parsedVal = parseLiteralValue(valRaw);

    if (!params.some((p) => p.path === pName)) {
      params.push({
        path: pName,
        entityId: null,
        name: pName,
        type: pType,
        unit: uiAnn?.props?.unit ?? undefined,
        value: parsedVal.value,
        editable: parsedVal.literal,
        exprText: parsedVal.literal ? undefined : valRaw,
        valueSpan: spanToRange(text, valStart, valEnd),
        _startOffset: valStart,
        _endOffset: valEnd,
        uiMeta: uiAnn ? uiAnn.props : undefined,
      });
    }
  }

  // Scan `connect(a, b)` statements
  const connRe = /\bconnect\s*\(/g;
  let cm;
  while ((cm = connRe.exec(text)) !== null) {
    const parenOpen = cm.index + cm[0].length - 1;
    const parenClose = findMatchingDelim(text, parenOpen, "(", ")");
    if (parenClose < 0) continue;
    let stmtEnd = parenClose + 1;
    const afterParen = skipWsAndComments(text, stmtEnd);
    if (text[afterParen] === ";") stmtEnd = afterParen + 1;
    const args = splitTopLevelArgs(text.slice(parenOpen + 1, parenClose), parenOpen + 1);
    if (args.length >= 2) {
      const from = args[0].text;
      const to = args[1].text;
      const lineStart = text.lastIndexOf("\n", cm.index) + 1;
      const cAnns = takeLeadingAnnotations(cm.index);
      const routeAnn = cAnns.find((a) => a.name === "route");
      const viewAnn = cAnns.find((a) => a.name === "view");
      const viewVal =
        viewAnn?.props?._default && typeof viewAnn.props._default === "object"
          ? viewAnn.props._default
          : viewAnn?.props || null;
      const d2Edge = viewVal?.d2 && typeof viewVal.d2 === "object" ? viewVal.d2 : null;
      const d3Pipe = viewVal?.d3 && typeof viewVal.d3 === "object" ? viewVal.d3 : null;
      connections.push({
        id: `${from}->${to}`,
        from,
        to,
        route: d2Edge?.points ?? d2Edge?.route ?? routeAnn?.props?.points ?? [],
        ...(d2Edge ? { d2: d2Edge } : {}),
        ...(d3Pipe ? { d3: d3Pipe } : {}),
        ...(Array.isArray(viewVal?.anim) ? { anim: viewVal.anim } : {}),
        edgeSpan: spanToRange(text, cAnns[0]?.start ?? lineStart, stmtEnd),
        _startOffset: cAnns[0]?.start ?? cm.index,
        _endOffset: stmtEnd,
        _routeAnn: routeAnn ?? null,
        _viewAnn: viewAnn ?? null,
      });
    }
  }

  for (const a of allAnns) {
    if (a.name === "sheet") recordSheetAnn(a, null);
    else if (a.name === "tour") recordTourAnn(a, null);
  }
  sheets.sort(
    (a, b) => a.annSpan.start.line - b.annSpan.start.line || a.annSpan.start.character - b.annSpan.start.character,
  );
  tours.sort(
    (a, b) => a.annSpan.start.line - b.annSpan.start.line || a.annSpan.start.character - b.annSpan.start.character,
  );

  return { entities, connections, params, layers, primitives, streamBindings, uiApps, sheets, tours };
}

function stripInternalFields(proj) {
  return {
    version: proj.version,
    languageId: proj.languageId,
    entities: proj.entities.map(
      ({ _anns, _viewAnn, _startOffset, _endOffset, insertHeadOffset, bodyInsertOffset, ...rest }) => ({
        ...rest,
        facets: Object.fromEntries(
          Object.entries(rest.facets || {}).map(([k, v]) => {
            if (!v || typeof v !== "object") return [k, v];
            const { _ann, ...cleanFacet } = v;
            return [k, cleanFacet];
          }),
        ),
      }),
    ),
    connections: proj.connections.map(({ _startOffset, _endOffset, _routeAnn, _viewAnn, ...rest }) => rest),
    layers: proj.layers,
    primitives: proj.primitives.map(({ _featureStart, _featureEnd, _argSpans, ...rest }) => rest),
    params: proj.params.map(({ _startOffset, _endOffset, ...rest }) => rest),
    streamBindings: proj.streamBindings,
    uiApps: proj.uiApps,
    sheets: proj.sheets || [],
    tours: proj.tours || [],
    diagnostics: proj.diagnostics || [],
  };
}

// ── Pluggable Language Projection Adapters ───────────────────────────────────

const adapters = new Map();

export function registerLanguageProjectionAdapter(languageId, adapter) {
  adapters.set(String(languageId).toLowerCase(), adapter);
}

export function detectLanguageId(uri, explicitLang) {
  if (explicitLang) return String(explicitLang).toLowerCase();
  const lower = String(uri || "").toLowerCase();
  if (lower.endsWith(".mo")) return "modelica";
  if (lower.endsWith(".urdf")) return "urdf";
  if (lower.endsWith(".kicad_pcb")) return "kicad";
  if (lower.endsWith(".sysml") || lower.endsWith(".owl") || lower.endsWith(".sp")) return "sidecar";
  return "modelscript";
}

// 1. Modelica (.mo) adapter
registerLanguageProjectionAdapter("modelica", {
  project(uri, text, version) {
    const entities = [];
    const connections = [];
    const params = [];
    const compRe =
      /(?:^|\n)[ \t]*(?:parameter[ \t]+)?([A-Za-z_][A-Za-z0-9_.]*)[ \t]+([A-Za-z_][A-Za-z0-9_]*)(?:[ \t]*\([^)]*\))?((?:[ \t]+annotation[ \t]*\([^;]*\))?)[ \t]*;/g;
    let m;
    while ((m = compRe.exec(text)) !== null) {
      const typeName = m[1];
      const name = m[2];
      if (
        [
          "model",
          "class",
          "block",
          "connector",
          "package",
          "record",
          "function",
          "equation",
          "algorithm",
          "end",
          "import",
          "extends",
        ].includes(typeName)
      ) {
        continue;
      }
      const fullStart = m.index + (m[0].startsWith("\n") ? 1 : 0);
      const fullEnd = m.index + m[0].length;
      const tail = m[3] || "";
      const originMatch = tail.match(/origin\s*=\s*\{\s*([+-]?\d+(?:\.\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?)\s*\}/);
      entities.push({
        id: name,
        kind: typeName,
        label: name,
        declSpan: spanToRange(text, fullStart, fullEnd),
        facets: {
          d2: {
            x: originMatch ? Number(originMatch[1]) : 0,
            y: originMatch ? Number(originMatch[2]) : 0,
          },
        },
        _startOffset: fullStart,
        _endOffset: fullEnd,
      });
    }
    const connRe = /connect\s*\(\s*([^,]+)\s*,\s*([^)]+)\s*\)\s*;/g;
    while ((m = connRe.exec(text)) !== null) {
      connections.push({
        id: `${m[1].trim()}->${m[2].trim()}`,
        from: m[1].trim(),
        to: m[2].trim(),
        route: [],
        edgeSpan: spanToRange(text, m.index, m.index + m[0].length),
      });
    }
    return {
      version,
      languageId: "modelica",
      entities,
      connections,
      layers: [],
      primitives: [],
      params,
      streamBindings: [],
      uiApps: [],
      sheets: [],
      tours: [],
      diagnostics: [],
    };
  },
  applyEdits(uri, text, ops) {
    const edits = [];
    const rejected = [];
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      if (op.op === "setPlacement2D") {
        const re = new RegExp(`(\\b${op.id}\\b[^;]*?origin\\s*=\\s*\\{)([^}]+)(\\})`);
        const m = re.exec(text);
        if (m) {
          const valStart = m.index + m[1].length;
          const valEnd = valStart + m[2].length;
          edits.push({ range: spanToRange(text, valStart, valEnd), newText: `${op.x}, ${op.y}` });
        } else {
          const declRe = new RegExp(`(\\b${op.id}\\b[^;]*)(;)`);
          const dm = declRe.exec(text);
          if (dm) {
            const ins = dm.index + dm[1].length;
            edits.push({
              range: spanToRange(text, ins, ins),
              newText: ` annotation(Placement(transformation(origin={${op.x}, ${op.y}})))`,
            });
          } else {
            rejected.push({ opIndex: i, code: "NOT_FOUND", id: op.id });
          }
        }
      } else if (op.op === "connect") {
        const eqIdx = text.search(/\bequation\b/);
        const ins = eqIdx >= 0 ? eqIdx + "equation".length : text.length;
        edits.push({ range: spanToRange(text, ins, ins), newText: `\n  connect(${op.from}, ${op.to});` });
      } else {
        rejected.push({ opIndex: i, code: "UNSUPPORTED_OP", op: op.op });
      }
    }
    return { changes: edits.length ? { [uri]: edits } : {}, rejected };
  },
});

// 2. URDF (.urdf) adapter
registerLanguageProjectionAdapter("urdf", {
  project(uri, text, version) {
    const entities = [];
    const tagRe =
      /<(link|joint)\s+[^>]*name\s*=\s*"([^"]+)"[^>]*>([\s\S]*?)<\/\1>|<(link|joint)\s+[^>]*name\s*=\s*"([^"]+)"[^>]*\/>/g;
    let m;
    while ((m = tagRe.exec(text)) !== null) {
      const kind = m[1] || m[4];
      const name = m[2] || m[5];
      const body = m[3] || "";
      const xyzMatch = body.match(/xyz\s*=\s*"([^"]+)"/);
      const rpyMatch = body.match(/rpy\s*=\s*"([^"]+)"/);
      const pos = xyzMatch ? xyzMatch[1].trim().split(/\s+/).map(Number) : [0, 0, 0];
      const rot = rpyMatch ? rpyMatch[1].trim().split(/\s+/).map(Number) : [0, 0, 0];
      entities.push({
        id: name,
        kind,
        label: name,
        declSpan: spanToRange(text, m.index, m.index + m[0].length),
        facets: { d3: { pos, rot, scale: [1, 1, 1] }, vr: { grab: kind === "joint" ? "joint-axis" : "free-3d" } },
      });
    }
    return {
      version,
      languageId: "urdf",
      entities,
      connections: [],
      layers: [],
      primitives: [],
      params: [],
      streamBindings: [],
      uiApps: [],
      sheets: [],
      tours: [],
      diagnostics: [],
    };
  },
  applyEdits(uri, text, ops) {
    const edits = [];
    const rejected = [];
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      if (op.op === "setTransform3D") {
        const blkRe = new RegExp(
          `(<(?:link|joint)\\s+[^>]*name\\s*=\\s*"${op.id}"[^>]*>[\\s\\S]*?<origin\\s+[^>]*xyz\\s*=\\s*")([^"]+)(")`,
        );
        const m = blkRe.exec(text);
        if (m && Array.isArray(op.pos)) {
          const s = m.index + m[1].length;
          const e = s + m[2].length;
          edits.push({ range: spanToRange(text, s, e), newText: op.pos.join(" ") });
        } else {
          rejected.push({ opIndex: i, code: "NOT_FOUND", id: op.id });
        }
      } else {
        rejected.push({ opIndex: i, code: "UNSUPPORTED_OP", op: op.op });
      }
    }
    return { changes: edits.length ? { [uri]: edits } : {}, rejected };
  },
});

// 3. KiCad PCB (.kicad_pcb) adapter
registerLanguageProjectionAdapter("kicad", {
  project(uri, text, version) {
    const entities = [];
    const fpRe =
      /\(footprint\s+"([^"]+)"[\s\S]*?\(at\s+([+-]?\d+(?:\.\d+)?)\s+([+-]?\d+(?:\.\d+)?)(?:\s+([+-]?\d+(?:\.\d+)?))?\)/g;
    let m;
    let idx = 0;
    while ((m = fpRe.exec(text)) !== null) {
      entities.push({
        id: `${m[1]}#${idx++}`,
        kind: "footprint",
        label: m[1],
        declSpan: spanToRange(text, m.index, m.index + m[0].length),
        facets: { d2: { x: Number(m[2]), y: Number(m[3]), rot: m[4] ? Number(m[4]) : 0 } },
      });
    }
    return {
      version,
      languageId: "kicad",
      entities,
      connections: [],
      layers: [],
      primitives: [],
      params: [],
      streamBindings: [],
      uiApps: [],
      sheets: [],
      tours: [],
      diagnostics: [],
    };
  },
  applyEdits(uri, text, ops) {
    const edits = [];
    const rejected = [];
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      if (op.op === "setPlacement2D") {
        const stem = String(op.id).split("#")[0];
        const re = new RegExp(`(\\(footprint\\s+"${stem}"[\\s\\S]*?\\(at\\s+)([^)]+)(\\))`);
        const m = re.exec(text);
        if (m) {
          const s = m.index + m[1].length;
          const e = s + m[2].length;
          const rotStr = op.rot !== undefined ? ` ${op.rot}` : "";
          edits.push({ range: spanToRange(text, s, e), newText: `${op.x} ${op.y}${rotStr}` });
        } else {
          rejected.push({ opIndex: i, code: "NOT_FOUND", id: op.id });
        }
      } else {
        rejected.push({ opIndex: i, code: "UNSUPPORTED_OP", op: op.op });
      }
    }
    return { changes: edits.length ? { [uri]: edits } : {}, rejected };
  },
});

// 4. Sidecar layout fallback adapter (SysML v2, OWL2, SPICE, etc.)
registerLanguageProjectionAdapter("sidecar", {
  project(uri, text, version, options) {
    const sidecar = options?.sidecarLayout || {};
    const entities = [];
    const declRe = /(?:^|\n)[ \t]*(?:part|block|def|class|subckt)[ \t]+([A-Za-z_][A-Za-z0-9_]*)/g;
    let m;
    while ((m = declRe.exec(text)) !== null) {
      const id = m[1];
      const layout = sidecar[id] || { x: 0, y: 0 };
      entities.push({
        id,
        kind: "component",
        label: id,
        declSpan: spanToRange(text, m.index, m.index + m[0].length),
        facets: { d2: layout },
      });
    }
    return {
      version,
      languageId: "sidecar",
      entities,
      connections: [],
      layers: [],
      primitives: [],
      params: [],
      streamBindings: [],
      uiApps: [],
      sheets: [],
      tours: [],
      diagnostics: [],
    };
  },
  applyEdits(uri, _text, ops, options) {
    const nextSidecar = { ...(options?.sidecarLayout || {}) };
    const rejected = [];
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      if (op.op === "setPlacement2D") {
        nextSidecar[op.id] = { x: op.x, y: op.y, w: op.w ?? 80, h: op.h ?? 60, rot: op.rot ?? 0 };
      } else if (op.op === "setTransform3D") {
        nextSidecar[op.id] = { ...(nextSidecar[op.id] || {}), pos: op.pos, rot: op.rot, scale: op.scale };
      } else {
        rejected.push({ opIndex: i, code: "UNSUPPORTED_OP", op: op.op });
      }
    }
    return {
      changes: {},
      sidecar: { uri: `${uri}.mslayout.json`, content: JSON.stringify(nextSidecar, null, 2) },
      rejected,
    };
  },
});

// ── Derived View Providers (e.g. IFC Floorplan Slicer) ───────────────────────

const derivedViewProviders = new Map();

export function registerDerivedViewProvider(viewKind, providerFn) {
  derivedViewProviders.set(viewKind, providerFn);
}

// Built-in IFC / AEC 2D Floorplan Derived View Provider
registerDerivedViewProvider("2d-floorplan", ({ proj, params }) => {
  const cutHeight = Number(params?.cutHeight ?? 1.2);
  const segs = [];
  for (const ent of proj.entities) {
    const pos = ent.facets?.d3?.pos;
    if (!pos) continue;
    const isBuildingElem =
      /wall|door|window|column|slab/i.test(ent.id) || /wall|door|window|column|slab/i.test(ent.kind);
    if (!isBuildingElem) continue;
    const lenParam = proj.params.find((p) => p.entityId === ent.id && /len|length|width/i.test(p.name));
    const len = typeof lenParam?.value === "number" ? lenParam.value : 2.0;
    const x1 = pos[0] - len * 0.5;
    const x2 = pos[0] + len * 0.5;
    const y = pos[1];
    segs.push({
      id: `${ent.id}#floorplan`,
      entityId: ent.id,
      kind: "floorplan-segment",
      x1,
      y1: y,
      x2,
      y2: y,
      cutHeight,
      sourceSpan: ent.declSpan,
    });
  }
  return {
    layers: segs.length > 0 ? [{ id: "floorplan", kind: "2d-floorplan", cutHeight, visible: true }] : [],
    primitives: segs,
  };
});

// ── Public Projection & Inverse-Edit Entry Points ────────────────────────────

export function buildProjection({
  uri,
  text,
  version = 0,
  languageId,
  views,
  params: viewParams,
  analysis,
  sidecarLayout,
}) {
  const lang = detectLanguageId(uri, languageId);
  let proj;
  if (lang !== "modelscript" && adapters.has(lang)) {
    proj = adapters.get(lang).project(uri, text, version, { views, viewParams, analysis, sidecarLayout });
  } else {
    const scanned = scanModelScriptDocument(uri, text);
    proj = {
      version,
      languageId: lang,
      ...scanned,
      diagnostics: analysis?.diagnostics || [],
    };
  }

  // Run any requested derived view providers (e.g., 2d-floorplan)
  if (Array.isArray(views)) {
    for (const v of views) {
      const provider = derivedViewProviders.get(v);
      if (typeof provider === "function") {
        const extra = provider({ uri, text, proj, params: viewParams });
        if (extra?.layers) proj.layers.push(...extra.layers);
        if (extra?.primitives) proj.primitives.push(...extra.primitives);
      }
    }
  }

  return stripInternalFields(proj);
}

function insertIntoRecordLiteral(text, openBraceIdx, closeBraceIdx, existingSpans, entriesText) {
  const keys = Object.keys(existingSpans);
  const innerBeforeClose = text.slice(openBraceIdx + 1, closeBraceIdx);
  const trimmedInner = innerBeforeClose.trimEnd();
  const hasTrailingComma = trimmedInner.endsWith(",");
  const sep = keys.length > 0 && !hasTrailingComma ? ", " : "";
  const needsLeadingSpace = keys.length === 0 && innerBeforeClose.length === 0 ? " " : "";
  const needsTrailingSpace = keys.length === 0 && innerBeforeClose.length === 0 ? " " : "";
  // Insert right after the last non-whitespace char inside { ... } so trailing whitespace before } is preserved
  const insOffset = openBraceIdx + 1 + trimmedInner.length;
  return {
    range: spanToRange(text, insOffset, insOffset),
    newText: `${needsLeadingSpace}${sep}${entriesText}${needsTrailingSpace}`,
  };
}

function upsertCompositeViewAnnotation(text, entity, sectionName, updates) {
  const viewAnn = entity._viewAnn;
  const rootSpan = viewAnn?.propSpans?._default;
  if (!rootSpan || text[rootSpan.start] !== "{" || text[rootSpan.end - 1] !== "}") {
    return null;
  }
  const rootOpen = rootSpan.start;
  const rootClose = rootSpan.end - 1;
  const rootSpans = parseRecordKeySpans(text, rootOpen, rootClose);
  const sectionSpan = rootSpans[sectionName];
  if (sectionSpan && sectionSpan.openBraceIdx !== undefined && sectionSpan.closeBraceIdx !== undefined) {
    const subSpans = parseRecordKeySpans(text, sectionSpan.openBraceIdx, sectionSpan.closeBraceIdx);
    const edits = [];
    const missing = [];
    for (const [k, v] of Object.entries(updates)) {
      if (v === undefined) continue;
      const formatted = formatMsValue(v);
      if (subSpans[k]) {
        edits.push({
          range: spanToRange(text, subSpans[k].valStart, subSpans[k].valEnd),
          newText: formatted,
        });
      } else {
        missing.push(`${k}: ${formatted}`);
      }
    }
    if (missing.length > 0) {
      edits.push(
        insertIntoRecordLiteral(
          text,
          sectionSpan.openBraceIdx,
          sectionSpan.closeBraceIdx,
          subSpans,
          missing.join(", "),
        ),
      );
    }
    return edits;
  }
  const kvs = Object.entries(updates)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}: ${formatMsValue(v)}`)
    .join(", ");
  if (!kvs) return [];
  return [insertIntoRecordLiteral(text, rootOpen, rootClose, rootSpans, `${sectionName}: { ${kvs} }`)];
}

function upsertModelScriptAnnotation(text, entity, annName, updates) {
  const existing = entity._anns.find((a) => a.name === annName);
  if (existing) {
    const edits = [];
    const missing = [];
    for (const [k, v] of Object.entries(updates)) {
      if (v === undefined) continue;
      const formatted = formatMsValue(v);
      if (existing.propSpans[k]) {
        edits.push({
          range: spanToRange(text, existing.propSpans[k].start, existing.propSpans[k].end),
          newText: formatted,
        });
      } else {
        missing.push(`${k}=${formatted}`);
      }
    }
    if (missing.length > 0) {
      const hasExistingArgs = Object.keys(existing.propSpans).length > 0;
      const insOffset = existing.argsEnd;
      edits.push({
        range: spanToRange(text, insOffset, insOffset),
        newText: (hasExistingArgs ? ", " : "") + missing.join(", "),
      });
    }
    return edits;
  }

  // Insert new @annName(...) right before entity declaration, preserving indentation
  const lineStart = text.lastIndexOf("\n", entity.insertHeadOffset) + 1;
  const indent = text.slice(lineStart, entity.insertHeadOffset).match(/^[ \t]*/)?.[0] || "";
  const kv = Object.entries(updates)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}=${formatMsValue(v)}`)
    .join(", ");
  return [
    {
      range: spanToRange(text, entity.insertHeadOffset, entity.insertHeadOffset),
      newText: `@${annName}(${kv})\n${indent}`,
    },
  ];
}

export function applyProjectionEdits({
  uri,
  text,
  version,
  seq = 0,
  ops = [],
  languageId,
  targetMode = "auto",
  sidecarLayout,
  getDocText,
}) {
  if (version !== undefined && arguments[0].expectedVersion !== undefined && version !== arguments[0].expectedVersion) {
    return {
      seq,
      changes: {},
      rejected: ops.map((_, i) => ({ opIndex: i, code: "STALE_VERSION" })),
    };
  }

  const lang = detectLanguageId(uri, languageId);
  if (lang !== "modelscript" && adapters.has(lang)) {
    const res = adapters.get(lang).applyEdits(uri, text, ops, { sidecarLayout });
    return { seq, ...res };
  }

  const scanned = scanModelScriptDocument(uri, text);
  const changes = {};
  const rejected = [];

  function pushEdit(targetUri, edit) {
    if (!changes[targetUri]) changes[targetUri] = [];
    changes[targetUri].push(edit);
  }

  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (op.op === "setParam") {
      const param = scanned.params.find((p) => p.path === op.path);
      if (!param) {
        rejected.push({ opIndex: i, code: "NOT_FOUND", path: op.path });
        continue;
      }
      if (!param.editable && !op.forceReplace) {
        rejected.push({ opIndex: i, code: "READ_ONLY_EXPR", path: op.path, span: param.valueSpan });
        continue;
      }
      const targetEntity = param.entityId ? scanned.entities.find((e) => e.id === param.entityId) : null;
      const targetUri = targetMode === "origin" && targetEntity?.originUri ? targetEntity.originUri : uri;
      pushEdit(targetUri, { range: param.valueSpan, newText: formatMsValue(op.value) });
    } else if (op.op === "setPlacement2D" || op.op === "moveWall2D") {
      const entity = scanned.entities.find((e) => e.id === op.id);
      if (!entity) {
        rejected.push({ opIndex: i, code: "NOT_FOUND", id: op.id });
        continue;
      }
      if (targetMode === "origin" && entity.originUri && typeof getDocText === "function") {
        const originText = getDocText(entity.originUri);
        const originLang = detectLanguageId(entity.originUri);
        if (originText !== undefined && adapters.has(originLang)) {
          const delegated = adapters.get(originLang).applyEdits(entity.originUri, originText, [op], { sidecarLayout });
          for (const [u, eds] of Object.entries(delegated.changes || {})) {
            for (const ed of eds) pushEdit(u, ed);
          }
          if (delegated.rejected?.length) rejected.push(...delegated.rejected.map((r) => ({ ...r, opIndex: i })));
          continue;
        }
      }
      if (op.op === "moveWall2D" && entity.facets?.d3) {
        const curPos = entity.facets.d3.pos || [0, 0, 0];
        const nextPos = [curPos[0] + (op.deltaX ?? 0), curPos[1] + (op.deltaY ?? 0), curPos[2]];
        const edits =
          (entity._viewAnn && upsertCompositeViewAnnotation(text, entity, "d3", { pos: nextPos })) ||
          upsertModelScriptAnnotation(text, entity, "pose3d", { pos: nextPos });
        for (const ed of edits) pushEdit(uri, ed);
      } else if (entity._viewAnn) {
        const d2Updates = {};
        if (op.x !== undefined || op.y !== undefined) {
          d2Updates.pos = [op.x ?? entity.facets?.d2?.x ?? 0, op.y ?? entity.facets?.d2?.y ?? 0];
        }
        if (op.w !== undefined || op.h !== undefined) {
          d2Updates.size = [op.w ?? entity.facets?.d2?.w ?? 80, op.h ?? entity.facets?.d2?.h ?? 60];
        }
        if (op.rot !== undefined) d2Updates.rot = op.rot;
        const edits =
          upsertCompositeViewAnnotation(text, entity, "d2", d2Updates) ||
          upsertModelScriptAnnotation(text, entity, "diagram", {
            x: op.x,
            y: op.y,
            w: op.w,
            h: op.h,
            rot: op.rot,
          });
        for (const ed of edits) pushEdit(uri, ed);
      } else {
        const edits = upsertModelScriptAnnotation(text, entity, "diagram", {
          x: op.x,
          y: op.y,
          w: op.w,
          h: op.h,
          rot: op.rot,
        });
        for (const ed of edits) pushEdit(uri, ed);
      }
    } else if (op.op === "setTransform3D") {
      const entity = scanned.entities.find((e) => e.id === op.id);
      if (!entity) {
        rejected.push({ opIndex: i, code: "NOT_FOUND", id: op.id });
        continue;
      }
      const edits =
        (entity._viewAnn &&
          upsertCompositeViewAnnotation(text, entity, "d3", {
            pos: op.pos,
            rot: op.rot,
            scale: op.scale,
          })) ||
        upsertModelScriptAnnotation(text, entity, "pose3d", {
          pos: op.pos,
          rot: op.rot,
          scale: op.scale,
        });
      for (const ed of edits) pushEdit(uri, ed);
    } else if (op.op === "setRoute2D") {
      const conn = scanned.connections.find((c) => c.id === op.edgeId);
      if (!conn) {
        rejected.push({ opIndex: i, code: "NOT_FOUND", edgeId: op.edgeId });
        continue;
      }
      if (conn._viewAnn) {
        const useRouteKey = conn.d2 && conn.d2.route !== undefined && conn.d2.points === undefined;
        const d2Updates = useRouteKey ? { route: op.points || [] } : { points: op.points || [] };
        const edits = upsertCompositeViewAnnotation(text, conn, "d2", d2Updates);
        if (edits) {
          for (const ed of edits) pushEdit(uri, ed);
          continue;
        }
      }
      if (conn._routeAnn?.propSpans?.points) {
        const ps = conn._routeAnn.propSpans.points;
        pushEdit(uri, { range: spanToRange(text, ps.start, ps.end), newText: formatMsValue(op.points || []) });
      } else {
        const lineStart = text.lastIndexOf("\n", conn._startOffset) + 1;
        const indent = text.slice(lineStart, conn._startOffset).match(/^[ \t]*/)?.[0] || "";
        pushEdit(uri, {
          range: spanToRange(text, conn._startOffset, conn._startOffset),
          newText: `@route(points=${formatMsValue(op.points || [])})\n${indent}`,
        });
      }
    } else if (op.op === "connect") {
      const parent = op.parentId ? scanned.entities.find((e) => e.id === op.parentId) : null;
      const insOffset = parent ? parent.bodyInsertOffset : text.length;
      const prefix = parent ? "  " : "";
      const nlBefore = insOffset > 0 && text[insOffset - 1] !== "\n" ? "\n" : "";
      pushEdit(uri, {
        range: spanToRange(text, insOffset, insOffset),
        newText: `${nlBefore}${prefix}connect(${op.from}, ${op.to});\n`,
      });
    } else if (op.op === "disconnect") {
      const conn = scanned.connections.find((c) => c.id === op.edgeId);
      if (!conn) {
        rejected.push({ opIndex: i, code: "NOT_FOUND", edgeId: op.edgeId });
        continue;
      }
      pushEdit(uri, { range: conn.edgeSpan, newText: "" });
    } else if (op.op === "spawnEntity") {
      const posAnn = op.pos ? `@pose3d(pos=${formatMsValue(op.pos)})\n` : "";
      const diagAnn = op.x !== undefined ? `@diagram(x=${op.x}, y=${op.y ?? 0})\n` : "";
      const kw = op.kind || "entity";
      const sup = op.superType ? `: ${op.superType}` : "";
      const nl = text.length > 0 && !text.endsWith("\n") ? "\n" : "";
      pushEdit(uri, {
        range: spanToRange(text, text.length, text.length),
        newText: `${nl}${diagAnn}${posAnn}${kw} ${op.name}${sup} {\n}\n`,
      });
    } else if (op.op === "deleteEntity") {
      const entity = scanned.entities.find((e) => e.id === op.id);
      if (!entity) {
        rejected.push({ opIndex: i, code: "NOT_FOUND", id: op.id });
        continue;
      }
      const startOff = entity._anns.length > 0 ? entity._anns[0].start : entity._startOffset;
      pushEdit(uri, { range: spanToRange(text, startOff, entity._endOffset), newText: "" });
    } else if (op.op === "pushPullFace" || op.op === "filletEdge") {
      const feat = scanned.primitives.find((p) => p.provenanceId === op.provenanceId);
      if (!feat) {
        rejected.push({ opIndex: i, code: "NOT_FOUND", provenanceId: op.provenanceId });
        continue;
      }
      const primaryArg = feat._argSpans[feat._argSpans.length - 1];
      if (op.op === "pushPullFace" && primaryArg && primaryArg.literal && typeof primaryArg.value === "number") {
        const nextVal = primaryArg.value + (op.delta ?? 0);
        pushEdit(uri, { range: spanToRange(text, primaryArg.start, primaryArg.end), newText: formatMsValue(nextVal) });
      } else if (op.op === "pushPullFace") {
        pushEdit(uri, {
          range: spanToRange(text, feat._featureEnd, feat._featureEnd),
          newText: `.offsetFace(face(${JSON.stringify(op.provenanceId)}), ${formatMsValue(op.delta ?? 0)})`,
        });
      } else {
        pushEdit(uri, {
          range: spanToRange(text, feat._featureEnd, feat._featureEnd),
          newText: `.fillet(edge(${JSON.stringify(op.provenanceId)}), ${formatMsValue(op.radius ?? 1)})`,
        });
      }
    } else if (op.op === "setConstraint" || op.op === "setMate") {
      const entity = scanned.entities.find((e) => e.id === op.targetId);
      if (!entity) {
        rejected.push({ opIndex: i, code: "NOT_FOUND", targetId: op.targetId });
        continue;
      }
      const annName = op.op === "setMate" ? "mate" : "constraint";
      const edits = upsertModelScriptAnnotation(text, entity, annName, { kind: op.kind, ...(op.params || {}) });
      for (const ed of edits) pushEdit(uri, ed);
    } else if (op.op === "invokeUiAction") {
      if (op.payload && op.payload.path !== undefined && op.payload.value !== undefined) {
        const param = scanned.params.find((p) => p.path === op.payload.path);
        if (param && param.editable) {
          pushEdit(uri, { range: param.valueSpan, newText: formatMsValue(op.payload.value) });
        } else {
          rejected.push({ opIndex: i, code: param ? "READ_ONLY_EXPR" : "NOT_FOUND", path: op.payload.path });
        }
      } else {
        rejected.push({ opIndex: i, code: "UNHANDLED_UI_ACTION", action: op.action });
      }
    } else {
      rejected.push({ opIndex: i, code: "UNKNOWN_OP", op: op.op });
    }
  }

  return { seq, changes, rejected };
}

// ── Ephemeral Runtime Control Plane (Animation / MuJoCo / VR Forces) ─────────

const runtimeStateByUri = new Map();

export function handleRuntimeCommand({ uri, command, payload = {} }) {
  const state = runtimeStateByUri.get(uri) || {
    time: 0,
    playing: false,
    externalForces: [],
    paramOverrides: {},
    selectedTag: null,
  };
  state.paramOverrides = state.paramOverrides || {};
  if (state.selectedTag === undefined) state.selectedTag = null;
  if (command === "scrubTime") {
    state.time = Number(payload.time ?? 0);
  } else if (command === "playPause") {
    state.playing = payload.playing !== undefined ? Boolean(payload.playing) : !state.playing;
  } else if (command === "applyExternalForce") {
    state.externalForces.push({
      entityId: payload.entityId,
      force: payload.force || [0, 0, 0],
      torque: payload.torque || [0, 0, 0],
    });
  } else if (command === "clearExternalForces") {
    state.externalForces = [];
  } else if (command === "setParam") {
    if (payload.path !== undefined) {
      state.paramOverrides[payload.path] = payload.value;
    }
  } else if (command === "selectTag") {
    state.selectedTag = payload.tag ?? null;
  }
  runtimeStateByUri.set(uri, state);
  return { ok: true, uri, state };
}
