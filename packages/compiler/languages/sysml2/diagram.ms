// SPDX-License-Identifier: AGPL-3.0-or-later
// SysML v2 / KerML Textual Diagram Exporters: Mermaid, PlantUML, & Graphviz DOT.

import { stdAlloc, stdSliceEq } from "../../std/alloc/arena";
import { stdBufByte, stdBufI32, stdBufNew, stdBufSlice, stdBufStr } from "../../std/text/buf";
import {
  REL_ALLOCATES,
  REL_CONNECTS,
  REL_SATISFIES,
  REL_SPECIALIZES,
  REL_TRANSITIONS,
  REL_TYPED_BY,
  REL_VERIFIES,
  SYM_DEF,
  SYM_PACKAGE,
  SYM_USAGE,
  SysmlRelEdge,
  SysmlSymEntry,
  SysmlTable,
  sysmlRelPtr,
  sysmlStrLen,
  sysmlStrPtr,
  sysmlSymPtr,
} from "./indexer";
import { sysmlQueryResolve } from "./queries";

struct DiagEdge {
  srcNode: i32; // 0..symCount-1 for symbol, >= symCount for external node
  tgtNode: i32;
  kind: i32;
}

struct DiagGraph {
  tp: usize;
  symCount: i32;
  isNode: ptr<i32>;
  firstChild: ptr<i32>;
  lastChild: ptr<i32>;
  nextSib: ptr<i32>;
  rootHead: i32;
  isContainer: ptr<i32>;
  edgeReferenced: ptr<i32>;
  extNameIds: ptr<i32>;
  extCount: i32;
  extCap: i32;
  edges: ptr<DiagEdge>;
  edgeCount: i32;
}

function isDiagramSymKind(kind: i32): bool {
  return kind == SYM_PACKAGE || kind == SYM_DEF || kind == SYM_USAGE;
}

@unsafe
function getOrAddExtNode(g: DiagGraph, nameId: i32): i32 {
  if (nameId < 0) return -1;
  for (let i: i32 = 0; i < g.extCount; i += 1) {
    if (g.extNameIds[i] == nameId) return g.symCount + i;
  }
  if (g.extCount >= g.extCap) {
    let nc: i32 = g.extCap * 2;
    let nb: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    memory.copy(nb as usize, g.extNameIds as usize, g.extCount * 4);
    g.extNameIds = nb;
    g.extCap = nc;
  }
  let idx: i32 = g.extCount;
  g.extNameIds[idx] = nameId;
  g.extCount += 1;
  return g.symCount + idx;
}

@unsafe
function resolveEndpoint(g: DiagGraph, scopeSymId: i32, nameId: i32): i32 {
  if (nameId < 0) return -1;
  let sid: i32 = sysmlQueryResolve(g.tp, scopeSymId, nameId);
  if (sid >= 0 && sid < g.symCount && g.isNode[sid] != 0) return sid;
  return getOrAddExtNode(g, nameId);
}

@unsafe
function isRelDiagramEdge(kind: i32): bool {
  return (
    kind == REL_SPECIALIZES ||
    kind == REL_TYPED_BY ||
    kind == REL_CONNECTS ||
    kind == REL_SATISFIES ||
    kind == REL_VERIFIES ||
    kind == REL_ALLOCATES ||
    kind == REL_TRANSITIONS
  );
}

@unsafe
function buildDiagGraph(tp: usize): usize {
  let gp: usize = stdAlloc(sizeof(DiagGraph));
  let g: DiagGraph = changetype<DiagGraph>(gp);
  g.tp = tp;
  if (tp == 0) {
    g.symCount = 0;
    g.rootHead = -1;
    g.extCount = 0;
    g.edgeCount = 0;
    return gp;
  }

  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  let n: i32 = tbl.symCount;
  let rCnt: i32 = tbl.relCount;
  g.symCount = n;

  let nAlloc: i32 = n > 0 ? n : 1;
  g.isNode = stdAlloc(nAlloc * 4) as ptr<i32>;
  g.firstChild = stdAlloc(nAlloc * 4) as ptr<i32>;
  g.lastChild = stdAlloc(nAlloc * 4) as ptr<i32>;
  g.nextSib = stdAlloc(nAlloc * 4) as ptr<i32>;
  g.isContainer = stdAlloc(nAlloc * 4) as ptr<i32>;
  g.edgeReferenced = stdAlloc(nAlloc * 4) as ptr<i32>;
  g.rootHead = -1;
  let rootTail: i32 = -1;

  for (let i: i32 = 0; i < n; i += 1) {
    g.firstChild[i] = -1;
    g.lastChild[i] = -1;
    g.nextSib[i] = -1;
    g.isContainer[i] = 0;
    g.edgeReferenced[i] = 0;
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    g.isNode[i] = (isDiagramSymKind(se.kind) && se.nameId >= 0) ? 1 : 0;
  }

  for (let i: i32 = 0; i < n; i += 1) {
    if (g.isNode[i] == 0) continue;
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    let pid: i32 = se.parentId;
    while (pid >= 0 && pid < n && g.isNode[pid] == 0) {
      pid = changetype<SysmlSymEntry>(sysmlSymPtr(tp, pid)).parentId;
    }
    if (pid >= 0 && pid < n && pid != i) {
      let prevLast: i32 = g.lastChild[pid];
      if (g.firstChild[pid] < 0 || prevLast < 0) g.firstChild[pid] = i;
      else g.nextSib[prevLast] = i;
      g.lastChild[pid] = i;
      g.isContainer[pid] = 1;
    } else {
      if (g.rootHead < 0 || rootTail < 0) g.rootHead = i;
      else g.nextSib[rootTail] = i;
      rootTail = i;
    }
    if (se.kind == SYM_PACKAGE) g.isContainer[i] = 1;
  }

  g.extCap = 64;
  g.extCount = 0;
  g.extNameIds = stdAlloc(g.extCap * 4) as ptr<i32>;
  g.edges = stdAlloc((rCnt > 0 ? rCnt : 1) * sizeof(DiagEdge)) as ptr<DiagEdge>;
  g.edgeCount = 0;

  for (let ri: i32 = 0; ri < rCnt; ri += 1) {
    let r: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tp, ri));
    if (!isRelDiagramEdge(r.kind)) continue;

    let srcNode: i32 = -1;
    let tgtNode: i32 = -1;

    if (r.kind == REL_SPECIALIZES || r.kind == REL_TYPED_BY) {
      if (r.ownerSymId < 0 || r.ownerSymId >= n || g.isNode[r.ownerSymId] == 0) continue;
      let ownerSe: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, r.ownerSymId));
      srcNode = r.ownerSymId;
      tgtNode = resolveEndpoint(g, ownerSe.parentId, r.tgtNameId);
    } else if (r.kind == REL_SATISFIES || r.kind == REL_VERIFIES) {
      tgtNode = resolveEndpoint(g, r.ownerSymId, r.srcNameId);
      if (r.tgtNameId >= 0) {
        srcNode = resolveEndpoint(g, r.ownerSymId, r.tgtNameId);
      } else if (r.ownerSymId >= 0 && r.ownerSymId < n && g.isNode[r.ownerSymId] != 0) {
        srcNode = r.ownerSymId;
      }
    } else {
      if (r.srcNameId >= 0) srcNode = resolveEndpoint(g, r.ownerSymId, r.srcNameId);
      else if (r.ownerSymId >= 0 && r.ownerSymId < n && g.isNode[r.ownerSymId] != 0) srcNode = r.ownerSymId;
      tgtNode = resolveEndpoint(g, r.ownerSymId, r.tgtNameId);
    }

    if (srcNode < 0 || tgtNode < 0) continue;

    let de: DiagEdge = changetype<DiagEdge>((g.edges as usize) + ((g.edgeCount * sizeof(DiagEdge)) as usize));
    de.srcNode = srcNode;
    de.tgtNode = tgtNode;
    de.kind = r.kind;
    g.edgeCount += 1;

    if (srcNode < n) g.edgeReferenced[srcNode] = 1;
    if (tgtNode < n) g.edgeReferenced[tgtNode] = 1;
  }

  return gp;
}

function emitIndent(b: usize, level: i32): void {
  for (let i: i32 = 0; i < level; i += 1) {
    stdBufStr(b, "  " as ptr<u8>);
  }
}

function emitNl(b: usize): void {
  stdBufByte(b, 10);
}

function emitNodeId(b: usize, g: DiagGraph, nodeIdx: i32): void {
  if (nodeIdx < g.symCount) {
    stdBufStr(b, "n_" as ptr<u8>);
    stdBufI32(b, nodeIdx);
  } else {
    stdBufStr(b, "ext_" as ptr<u8>);
    stdBufI32(b, nodeIdx - g.symCount);
  }
}

function emitSanitizedText(b: usize, ptr: usize, len: i32, replaceQuotes: bool, escapeBackslash: bool): void {
  if (ptr == 0 || len <= 0) return;
  for (let i: i32 = 0; i < len; i += 1) {
    let c: i32 = load<u8>(ptr + (i as usize)) as i32;
    if (c == 10 || c == 13 || c == 9) {
      stdBufByte(b, 32);
    } else if (c == 34) {
      if (replaceQuotes) {
        stdBufByte(b, 39);
      } else {
        stdBufByte(b, 92);
        stdBufByte(b, 34);
      }
    } else if (c == 92 && escapeBackslash) {
      stdBufByte(b, 92);
      stdBufByte(b, 92);
    } else if (c >= 32) {
      stdBufByte(b, c);
    }
  }
}

function emitSymStereotype(b: usize, tp: usize, se: SysmlSymEntry): void {
  if (se.elemKwId >= 0) {
    stdBufSlice(b, sysmlStrPtr(tp, se.elemKwId), sysmlStrLen(tp, se.elemKwId));
  } else if (se.kind == SYM_PACKAGE) {
    stdBufStr(b, "package" as ptr<u8>);
  } else {
    stdBufStr(b, "element" as ptr<u8>);
  }
  if (se.kind == SYM_DEF) {
    stdBufStr(b, " def" as ptr<u8>);
  }
}

function edgeStereotypeLabel(kind: i32): ptr<u8> {
  if (kind == REL_SPECIALIZES) return "specializes" as ptr<u8>;
  if (kind == REL_TYPED_BY) return "typed by" as ptr<u8>;
  if (kind == REL_CONNECTS) return "connect" as ptr<u8>;
  if (kind == REL_SATISFIES) return "satisfy" as ptr<u8>;
  if (kind == REL_VERIFIES) return "verify" as ptr<u8>;
  if (kind == REL_ALLOCATES) return "allocate" as ptr<u8>;
  if (kind == REL_TRANSITIONS) return "transition" as ptr<u8>;
  return "rel" as ptr<u8>;
}

// ---------------------------------------------------------------------------
// Mermaid Exporter
// ---------------------------------------------------------------------------

function emitMermaidClassNode(b: usize, g: DiagGraph, symId: i32, indent: i32): void {
  let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(g.tp, symId));
  emitIndent(b, indent);
  stdBufStr(b, "class " as ptr<u8>);
  emitNodeId(b, g, symId);
  stdBufByte(b, 91);
  stdBufByte(b, 34);
  emitSanitizedText(b, sysmlStrPtr(g.tp, se.nameId), sysmlStrLen(g.tp, se.nameId), true, false);
  stdBufByte(b, 34);
  stdBufStr(b, "] {" as ptr<u8>);
  emitNl(b);
  emitIndent(b, indent + 1);
  stdBufStr(b, "<<" as ptr<u8>);
  emitSymStereotype(b, g.tp, se);
  stdBufStr(b, ">>" as ptr<u8>);
  emitNl(b);
  emitIndent(b, indent);
  stdBufByte(b, 125);
  emitNl(b);
}

@unsafe
function emitMermaidNsDescendants(b: usize, g: DiagGraph, pkgId: i32, emitted: ptr<i32>, depth: i32): void {
  if (depth > 32) return;
  let ch: i32 = g.firstChild[pkgId];
  while (ch >= 0) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(g.tp, ch));
    if (se.kind == SYM_PACKAGE && g.firstChild[ch] >= 0 && g.edgeReferenced[ch] == 0) {
      emitMermaidNsDescendants(b, g, ch, emitted, depth + 1);
    } else {
      if (emitted[ch] == 0) {
        emitted[ch] = 1;
        emitMermaidClassNode(b, g, ch, 2);
      }
      if (g.firstChild[ch] >= 0) {
        emitMermaidNsDescendants(b, g, ch, emitted, depth + 1);
      }
    }
    ch = g.nextSib[ch];
  }
}

@unsafe
function emitMermaidSubtree(b: usize, g: DiagGraph, symId: i32, emitted: ptr<i32>, depth: i32): void {
  if (depth > 32 || symId < 0 || emitted[symId] != 0) return;
  let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(g.tp, symId));
  if (se.kind == SYM_PACKAGE && g.firstChild[symId] >= 0 && g.edgeReferenced[symId] == 0) {
    emitted[symId] = 1;
    stdBufStr(b, "  namespace " as ptr<u8>);
    emitNodeId(b, g, symId);
    stdBufStr(b, " {" as ptr<u8>);
    emitNl(b);
    emitMermaidNsDescendants(b, g, symId, emitted, depth + 1);
    stdBufStr(b, "  }" as ptr<u8>);
    emitNl(b);
    return;
  }
  emitted[symId] = 1;
  emitMermaidClassNode(b, g, symId, 1);
  let ch: i32 = g.firstChild[symId];
  while (ch >= 0) {
    emitMermaidSubtree(b, g, ch, emitted, depth + 1);
    ch = g.nextSib[ch];
  }
}

@unsafe
export fn sysmlExportMermaid(tp: usize): usize {
  let b: usize = stdBufNew(2048);
  let gp: usize = buildDiagGraph(tp);
  let g: DiagGraph = changetype<DiagGraph>(gp);

  stdBufStr(b, "classDiagram" as ptr<u8>);
  emitNl(b);

  if (g.symCount > 0) {
    let emitted: ptr<i32> = stdAlloc(g.symCount * 4) as ptr<i32>;
    for (let i: i32 = 0; i < g.symCount; i += 1) emitted[i] = 0;
    let cur: i32 = g.rootHead;
    while (cur >= 0) {
      emitMermaidSubtree(b, g, cur, emitted, 0);
      cur = g.nextSib[cur];
    }
  }

  for (let ei: i32 = 0; ei < g.extCount; ei += 1) {
    let nid: i32 = g.extNameIds[ei];
    stdBufStr(b, "  class ext_" as ptr<u8>);
    stdBufI32(b, ei);
    stdBufByte(b, 91);
    stdBufByte(b, 34);
    emitSanitizedText(b, sysmlStrPtr(g.tp, nid), sysmlStrLen(g.tp, nid), true, false);
    stdBufByte(b, 34);
    stdBufByte(b, 93);
    emitNl(b);
  }

  for (let i: i32 = 0; i < g.edgeCount; i += 1) {
    let de: DiagEdge = changetype<DiagEdge>((g.edges as usize) + ((i * sizeof(DiagEdge)) as usize));
    stdBufStr(b, "  " as ptr<u8>);
    emitNodeId(b, g, de.srcNode);
    if (de.kind == REL_SPECIALIZES) {
      stdBufStr(b, " --|> " as ptr<u8>);
    } else if (de.kind == REL_CONNECTS || de.kind == REL_TRANSITIONS) {
      stdBufStr(b, " --> " as ptr<u8>);
    } else {
      stdBufStr(b, " ..> " as ptr<u8>);
    }
    emitNodeId(b, g, de.tgtNode);
    stdBufStr(b, " : «" as ptr<u8>);
    stdBufStr(b, edgeStereotypeLabel(de.kind));
    stdBufStr(b, "»" as ptr<u8>);
    emitNl(b);
  }

  return b;
}

// ---------------------------------------------------------------------------
// PlantUML Exporter
// ---------------------------------------------------------------------------

@unsafe
function emitPlantUmlNode(b: usize, g: DiagGraph, symId: i32, indent: i32, depth: i32): void {
  if (depth > 32 || symId < 0) return;
  let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(g.tp, symId));
  let hasChildren: bool = g.firstChild[symId] >= 0;
  emitIndent(b, indent);

  if (se.kind == SYM_PACKAGE) {
    stdBufStr(b, "package " as ptr<u8>);
    stdBufByte(b, 34);
    emitSanitizedText(b, sysmlStrPtr(g.tp, se.nameId), sysmlStrLen(g.tp, se.nameId), true, false);
    stdBufByte(b, 34);
    stdBufStr(b, " as " as ptr<u8>);
    emitNodeId(b, g, symId);
    if (!hasChildren) {
      emitNl(b);
      return;
    }
    stdBufStr(b, " {" as ptr<u8>);
    emitNl(b);
  } else if (hasChildren) {
    stdBufStr(b, "rectangle " as ptr<u8>);
    stdBufByte(b, 34);
    stdBufStr(b, "<<" as ptr<u8>);
    emitSymStereotype(b, g.tp, se);
    stdBufStr(b, ">> " as ptr<u8>);
    emitSanitizedText(b, sysmlStrPtr(g.tp, se.nameId), sysmlStrLen(g.tp, se.nameId), true, false);
    stdBufByte(b, 34);
    stdBufStr(b, " as " as ptr<u8>);
    emitNodeId(b, g, symId);
    stdBufStr(b, " {" as ptr<u8>);
    emitNl(b);
  } else {
    stdBufStr(b, "class " as ptr<u8>);
    stdBufByte(b, 34);
    emitSanitizedText(b, sysmlStrPtr(g.tp, se.nameId), sysmlStrLen(g.tp, se.nameId), true, false);
    stdBufByte(b, 34);
    stdBufStr(b, " as " as ptr<u8>);
    emitNodeId(b, g, symId);
    stdBufStr(b, " <<" as ptr<u8>);
    emitSymStereotype(b, g.tp, se);
    stdBufStr(b, ">>" as ptr<u8>);
    emitNl(b);
    return;
  }

  let ch: i32 = g.firstChild[symId];
  while (ch >= 0) {
    emitPlantUmlNode(b, g, ch, indent + 1, depth + 1);
    ch = g.nextSib[ch];
  }
  emitIndent(b, indent);
  stdBufByte(b, 125);
  emitNl(b);
}

@unsafe
export fn sysmlExportPlantUml(tp: usize): usize {
  let b: usize = stdBufNew(2048);
  let gp: usize = buildDiagGraph(tp);
  let g: DiagGraph = changetype<DiagGraph>(gp);

  stdBufStr(b, "@startuml" as ptr<u8>);
  emitNl(b);

  let cur: i32 = g.rootHead;
  while (cur >= 0) {
    emitPlantUmlNode(b, g, cur, 0, 0);
    cur = g.nextSib[cur];
  }

  for (let ei: i32 = 0; ei < g.extCount; ei += 1) {
    let nid: i32 = g.extNameIds[ei];
    stdBufStr(b, "class " as ptr<u8>);
    stdBufByte(b, 34);
    emitSanitizedText(b, sysmlStrPtr(g.tp, nid), sysmlStrLen(g.tp, nid), true, false);
    stdBufByte(b, 34);
    stdBufStr(b, " as ext_" as ptr<u8>);
    stdBufI32(b, ei);
    emitNl(b);
  }

  for (let i: i32 = 0; i < g.edgeCount; i += 1) {
    let de: DiagEdge = changetype<DiagEdge>((g.edges as usize) + ((i * sizeof(DiagEdge)) as usize));
    emitNodeId(b, g, de.srcNode);
    if (de.kind == REL_SPECIALIZES) {
      stdBufStr(b, " --|> " as ptr<u8>);
    } else if (de.kind == REL_CONNECTS || de.kind == REL_TRANSITIONS) {
      stdBufStr(b, " --> " as ptr<u8>);
    } else {
      stdBufStr(b, " ..> " as ptr<u8>);
    }
    emitNodeId(b, g, de.tgtNode);
    stdBufStr(b, " : <<" as ptr<u8>);
    stdBufStr(b, edgeStereotypeLabel(de.kind));
    stdBufStr(b, ">>" as ptr<u8>);
    emitNl(b);
  }

  stdBufStr(b, "@enduml" as ptr<u8>);
  emitNl(b);
  return b;
}

// ---------------------------------------------------------------------------
// Graphviz DOT Exporter
// ---------------------------------------------------------------------------

function emitDotBackslashN(b: usize): void {
  stdBufByte(b, 92);
  stdBufByte(b, 110);
}

@unsafe
function emitDotNode(b: usize, g: DiagGraph, symId: i32, indent: i32, depth: i32): void {
  if (depth > 32 || symId < 0) return;
  let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(g.tp, symId));
  emitIndent(b, indent);

  if (g.isContainer[symId] != 0) {
    stdBufStr(b, "subgraph cluster_n_" as ptr<u8>);
    stdBufI32(b, symId);
    stdBufStr(b, " {" as ptr<u8>);
    emitNl(b);
    emitIndent(b, indent + 1);
    stdBufStr(b, "label=" as ptr<u8>);
    stdBufByte(b, 34);
    stdBufStr(b, "«" as ptr<u8>);
    emitSymStereotype(b, g.tp, se);
    stdBufStr(b, "»" as ptr<u8>);
    emitDotBackslashN(b);
    emitSanitizedText(b, sysmlStrPtr(g.tp, se.nameId), sysmlStrLen(g.tp, se.nameId), false, true);
    stdBufByte(b, 34);
    stdBufByte(b, 59);
    emitNl(b);
    emitIndent(b, indent + 1);
    stdBufStr(b, "style=rounded;" as ptr<u8>);
    emitNl(b);
    if (g.edgeReferenced[symId] != 0 || g.firstChild[symId] < 0) {
      emitIndent(b, indent + 1);
      emitNodeId(b, g, symId);
      stdBufStr(b, " [shape=point, width=0.01, style=invis, label=" as ptr<u8>);
      stdBufByte(b, 34);
      stdBufByte(b, 34);
      stdBufStr(b, "];" as ptr<u8>);
      emitNl(b);
    }
    let ch: i32 = g.firstChild[symId];
    while (ch >= 0) {
      emitDotNode(b, g, ch, indent + 1, depth + 1);
      ch = g.nextSib[ch];
    }
    emitIndent(b, indent);
    stdBufByte(b, 125);
    emitNl(b);
    return;
  }

  emitNodeId(b, g, symId);
  stdBufStr(b, " [label=" as ptr<u8>);
  stdBufByte(b, 34);
  stdBufStr(b, "«" as ptr<u8>);
  emitSymStereotype(b, g.tp, se);
  stdBufStr(b, "»" as ptr<u8>);
  emitDotBackslashN(b);
  emitSanitizedText(b, sysmlStrPtr(g.tp, se.nameId), sysmlStrLen(g.tp, se.nameId), false, true);
  stdBufByte(b, 34);
  stdBufStr(b, "];" as ptr<u8>);
  emitNl(b);
}

@unsafe
export fn sysmlExportDot(tp: usize): usize {
  let b: usize = stdBufNew(2048);
  let gp: usize = buildDiagGraph(tp);
  let g: DiagGraph = changetype<DiagGraph>(gp);

  stdBufStr(b, "digraph SysML2Diagram {" as ptr<u8>);
  emitNl(b);
  stdBufStr(b, "  rankdir=LR;" as ptr<u8>);
  emitNl(b);
  stdBufStr(b, "  compound=true;" as ptr<u8>);
  emitNl(b);
  stdBufStr(b, "  node [shape=box, style=rounded, fontname=" as ptr<u8>);
  stdBufByte(b, 34);
  stdBufStr(b, "Helvetica" as ptr<u8>);
  stdBufByte(b, 34);
  stdBufStr(b, ", fontsize=11];" as ptr<u8>);
  emitNl(b);
  stdBufStr(b, "  edge [fontname=" as ptr<u8>);
  stdBufByte(b, 34);
  stdBufStr(b, "Helvetica" as ptr<u8>);
  stdBufByte(b, 34);
  stdBufStr(b, ", fontsize=10];" as ptr<u8>);
  emitNl(b);

  let cur: i32 = g.rootHead;
  while (cur >= 0) {
    emitDotNode(b, g, cur, 1, 0);
    cur = g.nextSib[cur];
  }

  for (let ei: i32 = 0; ei < g.extCount; ei += 1) {
    let nid: i32 = g.extNameIds[ei];
    stdBufStr(b, "  ext_" as ptr<u8>);
    stdBufI32(b, ei);
    stdBufStr(b, " [style=" as ptr<u8>);
    stdBufByte(b, 34);
    stdBufStr(b, "rounded,dashed" as ptr<u8>);
    stdBufByte(b, 34);
    stdBufStr(b, ", label=" as ptr<u8>);
    stdBufByte(b, 34);
    emitSanitizedText(b, sysmlStrPtr(g.tp, nid), sysmlStrLen(g.tp, nid), false, true);
    stdBufByte(b, 34);
    stdBufStr(b, "];" as ptr<u8>);
    emitNl(b);
  }

  for (let i: i32 = 0; i < g.edgeCount; i += 1) {
    let de: DiagEdge = changetype<DiagEdge>((g.edges as usize) + ((i * sizeof(DiagEdge)) as usize));
    stdBufStr(b, "  " as ptr<u8>);
    emitNodeId(b, g, de.srcNode);
    stdBufStr(b, " -> " as ptr<u8>);
    emitNodeId(b, g, de.tgtNode);
    stdBufStr(b, " [label=" as ptr<u8>);
    stdBufByte(b, 34);
    stdBufStr(b, "«" as ptr<u8>);
    stdBufStr(b, edgeStereotypeLabel(de.kind));
    stdBufStr(b, "»" as ptr<u8>);
    stdBufByte(b, 34);

    if (de.srcNode < g.symCount && g.isContainer[de.srcNode] != 0) {
      stdBufStr(b, ", ltail=cluster_n_" as ptr<u8>);
      stdBufI32(b, de.srcNode);
    }
    if (de.tgtNode < g.symCount && g.isContainer[de.tgtNode] != 0) {
      stdBufStr(b, ", lhead=cluster_n_" as ptr<u8>);
      stdBufI32(b, de.tgtNode);
    }

    if (de.kind == REL_SPECIALIZES) {
      stdBufStr(b, ", arrowhead=empty" as ptr<u8>);
    } else if (de.kind == REL_CONNECTS) {
      stdBufStr(b, ", arrowhead=none" as ptr<u8>);
    } else if (de.kind != REL_TRANSITIONS) {
      stdBufStr(b, ", style=dashed" as ptr<u8>);
    }
    stdBufStr(b, "];" as ptr<u8>);
    emitNl(b);
  }

  stdBufByte(b, 125);
  emitNl(b);
  return b;
}
