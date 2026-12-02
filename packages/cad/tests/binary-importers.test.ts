// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import { deflateSync } from "node:zlib";
import { importAltiumBinaryPcb, importAltiumBinarySchematic } from "../src/ecad/importers/altium-binary.js";
import { buildOleCfb, getOleStream, listOleStreams, parseOleCfb } from "../src/ecad/importers/ole-cfb.js";
import { importAllegroBoard, importOrCadSchematic } from "../src/ecad/importers/orcad-allegro.js";
import { DEFAULT_DESIGN_RULES, generateManufacturingFiles, runDRC, type PCBLayout } from "../src/ecad/index.js";

const TEXT_ENCODER = new TextEncoder();

function toDrcResult(layout: PCBLayout) {
  return runDRC({
    traces: layout.traces.map((t) => ({
      points: [
        { x: t.start[0], y: t.start[1] },
        { x: t.end[0], y: t.end[1] },
      ],
      width: t.width,
      layer: t.layer,
      netId: t.net,
      selected: false,
    })),
    pads: layout.pads.map((p, idx) => ({
      center: { x: p.center[0], y: p.center[1] },
      width: p.width,
      height: p.height,
      shape: p.shape,
      layer: p.layer,
      ...(p.layers ? { layers: p.layers } : {}),
      ...(p.plated !== undefined ? { plated: p.plated } : {}),
      netId: p.net,
      component: p.component,
      pinName: `${p.component}.${idx + 1}`,
      selected: false,
    })),
    vias: layout.vias.map((v) => ({
      center: { x: v.center[0], y: v.center[1] },
      outerRadius: v.drill / 2 + v.annularRing,
      drillRadius: v.drill / 2,
      netId: v.net,
      selected: false,
    })),
    boardOutline: (layout.outline?.vertices ?? []).map(([x, y]) => ({ x, y })),
    rules: DEFAULT_DESIGN_RULES,
    expectedNets: new Map(),
  });
}

function mmToAltiumInternal(mm: number): number {
  return Math.round((mm * 10_000_000) / 25.4);
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((acc, c) => acc + c.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

function encodeU32PrefixedStrings(lines: string[]): Uint8Array {
  const chunks: Uint8Array[] = [];
  for (const line of lines) {
    const strBytes = TEXT_ENCODER.encode(line);
    const hdr = new Uint8Array(4);
    new DataView(hdr.buffer).setUint32(0, strBytes.length, true);
    chunks.push(hdr, strBytes);
  }
  return concatBytes(chunks);
}

function encodeAltiumBinaryPadMultiSub(opts: {
  name: string;
  layerId: number;
  netIdx: number;
  compIdx: number;
  xMm: number;
  yMm: number;
  wMm: number;
  hMm: number;
  holeMm: number;
  shapeCode: number;
  rotationDeg?: number;
  plated?: boolean;
}): Uint8Array {
  const nameBytes = TEXT_ENCODER.encode(opts.name);
  const sub0Len = 1 + nameBytes.length;
  const mainLen = 64;
  const buf = new Uint8Array(1 + 4 + sub0Len + 4 * 3 + 4 + mainLen);
  const view = new DataView(buf.buffer);
  let pos = 0;

  buf[pos++] = 2; // Pad record type
  view.setUint32(pos, sub0Len, true);
  pos += 4;
  buf[pos++] = nameBytes.length;
  buf.set(nameBytes, pos);
  pos += nameBytes.length;

  // Empty subrecords 1..3
  pos += 12;

  // Subrecord 4: main geometry block
  view.setUint32(pos, mainLen, true);
  pos += 4;
  buf[pos + 0] = opts.layerId;
  view.setUint16(pos + 3, opts.netIdx, true);
  view.setUint16(pos + 7, opts.compIdx, true);
  view.setInt32(pos + 13, mmToAltiumInternal(opts.xMm), true);
  view.setInt32(pos + 17, mmToAltiumInternal(opts.yMm), true);
  view.setInt32(pos + 21, mmToAltiumInternal(opts.wMm), true);
  view.setInt32(pos + 25, mmToAltiumInternal(opts.hMm), true);
  view.setInt32(pos + 45, mmToAltiumInternal(opts.holeMm), true);
  buf[pos + 49] = opts.shapeCode;
  view.setFloat64(pos + 52, opts.rotationDeg ?? 0, true);
  buf[pos + 60] = opts.plated === false ? 0 : 1;

  return buf;
}

function encodeAltiumBinaryTrack(opts: {
  layerId: number;
  netIdx: number;
  x1Mm: number;
  y1Mm: number;
  x2Mm: number;
  y2Mm: number;
  widthMm: number;
}): Uint8Array {
  const payloadLen = 36;
  const buf = new Uint8Array(1 + 4 + payloadLen);
  const view = new DataView(buf.buffer);
  buf[0] = 4; // Track record type
  view.setUint32(1, payloadLen, true);
  const pos = 5;
  buf[pos + 0] = opts.layerId;
  view.setUint16(pos + 3, opts.netIdx, true);
  view.setInt32(pos + 13, mmToAltiumInternal(opts.x1Mm), true);
  view.setInt32(pos + 17, mmToAltiumInternal(opts.y1Mm), true);
  view.setInt32(pos + 21, mmToAltiumInternal(opts.x2Mm), true);
  view.setInt32(pos + 25, mmToAltiumInternal(opts.y2Mm), true);
  view.setInt32(pos + 29, mmToAltiumInternal(opts.widthMm), true);
  return buf;
}

function encodeAltiumBinaryVia(opts: {
  netIdx: number;
  xMm: number;
  yMm: number;
  diameterMm: number;
  drillMm: number;
  fromLayerId: number;
  toLayerId: number;
}): Uint8Array {
  const payloadLen = 31;
  const buf = new Uint8Array(1 + 4 + payloadLen);
  const view = new DataView(buf.buffer);
  buf[0] = 3; // Via record type
  view.setUint32(1, payloadLen, true);
  const pos = 5;
  buf[pos + 0] = 74; // MultiLayer
  view.setUint16(pos + 3, opts.netIdx, true);
  view.setInt32(pos + 13, mmToAltiumInternal(opts.xMm), true);
  view.setInt32(pos + 17, mmToAltiumInternal(opts.yMm), true);
  view.setInt32(pos + 21, mmToAltiumInternal(opts.diameterMm), true);
  view.setInt32(pos + 25, mmToAltiumInternal(opts.drillMm), true);
  buf[pos + 29] = opts.fromLayerId;
  buf[pos + 30] = opts.toLayerId;
  return buf;
}

function encodeAltiumBinaryArc(opts: {
  layerId: number;
  netIdx: number;
  cxMm: number;
  cyMm: number;
  radiusMm: number;
  startDeg: number;
  endDeg: number;
  widthMm: number;
}): Uint8Array {
  const payloadLen = 45;
  const buf = new Uint8Array(1 + 4 + payloadLen);
  const view = new DataView(buf.buffer);
  buf[0] = 1; // Arc record type
  view.setUint32(1, payloadLen, true);
  const pos = 5;
  buf[pos + 0] = opts.layerId;
  view.setUint16(pos + 3, opts.netIdx, true);
  view.setInt32(pos + 13, mmToAltiumInternal(opts.cxMm), true);
  view.setInt32(pos + 17, mmToAltiumInternal(opts.cyMm), true);
  view.setInt32(pos + 21, mmToAltiumInternal(opts.radiusMm), true);
  view.setFloat64(pos + 25, opts.startDeg, true);
  view.setFloat64(pos + 33, opts.endDeg, true);
  view.setInt32(pos + 41, mmToAltiumInternal(opts.widthMm), true);
  return buf;
}

function encodeU16LenStr(str: string): Uint8Array {
  const b = TEXT_ENCODER.encode(str);
  const out = new Uint8Array(2 + b.length);
  new DataView(out.buffer).setUint16(0, b.length, true);
  out.set(b, 2);
  return out;
}

describe("OLE/CFB Container Parser & Builder", () => {
  it("round-trips nested small (<4KB MiniFAT), empty, and large (>8KB FAT) streams byte-for-byte", () => {
    const tiny = TEXT_ENCODER.encode("PCB 6.0 Binary File");
    const smallMini = new Uint8Array(3100);
    for (let i = 0; i < smallMini.length; i++) smallMini[i] = (i * 17 + 3) & 0xff;

    const largeFat1 = new Uint8Array(10_500);
    for (let i = 0; i < largeFat1.length; i++) largeFat1[i] = (i * 31 + 7) & 0xff;

    const largeFat2 = new Uint8Array(65_000);
    for (let i = 0; i < largeFat2.length; i++) largeFat2[i] = (i ^ (i >>> 8)) & 0xff;

    const container = buildOleCfb({
      FileHeader: tiny,
      "Board6/Data": smallMini,
      "Nets6/Data": new Uint8Array(0),
      "Tracks6/Data": largeFat1,
      "Views/SCHEMATIC1/Pages/PAGE1": largeFat2,
    });

    const parsed = parseOleCfb(container);
    assert.strictEqual(parsed.majorVersion, 3);
    assert.strictEqual(parsed.sectorSize, 512);

    const names = listOleStreams(parsed);
    assert.strictEqual(names.length, 5);
    assert.deepStrictEqual(getOleStream(parsed, "FileHeader"), tiny);
    assert.deepStrictEqual(getOleStream(parsed, "board6/data"), smallMini); // case-insensitive lookup
    assert.deepStrictEqual(getOleStream(parsed, "Nets6/Data"), new Uint8Array(0));
    assert.deepStrictEqual(getOleStream(parsed, "Tracks6/Data"), largeFat1);
    assert.deepStrictEqual(getOleStream(parsed, "Views/SCHEMATIC1/Pages/PAGE1"), largeFat2);
  });

  it("rejects corrupt headers and cyclic FAT sector chains without infinite looping", () => {
    assert.throws(() => parseOleCfb(new Uint8Array(100)), /Invalid OLE\/CFB file/);

    const valid = buildOleCfb({
      "Tracks6/Data": new Uint8Array(9000).fill(0xab),
    });
    // Corrupt FAT sector chain to create a self-loop on sector 0
    const parsed = parseOleCfb(valid);
    assert.ok(parsed.streams.has("Tracks6/Data"));

    const view = new DataView(valid.buffer, valid.byteOffset, valid.byteLength);
    const fatSec0 = view.getUint32(0x4c, true);
    const fatOff = (fatSec0 + 1) * 512;
    view.setUint32(fatOff, 0, true); // sector 0 points back to sector 0 -> cycle!
    assert.throws(() => parseOleCfb(valid), /Cyclic sector chain/);
  });
});

describe("Altium Binary Importer (.PcbDoc / .SchDoc)", () => {
  it("imports binary .PcbDoc OLE container (including zlib stream) and passes DRC + Gerber generation", () => {
    const fileHeader = encodeU32PrefixedStrings(["|HEADER=PCB 6.0 Binary File|"]);
    const boardData = encodeU32PrefixedStrings([
      "|VX0=0mm|VY0=0mm|VX1=50mm|VY1=0mm|VX2=50mm|VY2=40mm|VX3=0mm|VY3=40mm|",
    ]);
    const netsData = encodeU32PrefixedStrings(["|ID=0|NAME=VCC|", "|ID=1|NAME=GND|"]);
    const compsData = encodeU32PrefixedStrings([
      "|ID=0|SOURCEDESIGNATOR=R1|PATTERN=R0805|COMMENT=10k|LAYER=TOP|X=12mm|Y=20mm|ROTATION=0|",
      "|ID=1|SOURCEDESIGNATOR=J1|PATTERN=HDR1X2|COMMENT=PWR|LAYER=TOP|X=35mm|Y=20mm|ROTATION=0|",
    ]);

    const padsData = concatBytes([
      encodeAltiumBinaryPadMultiSub({
        name: "1",
        layerId: 1, // TopCopper
        netIdx: 0, // VCC
        compIdx: 0, // R1
        xMm: 11,
        yMm: 20,
        wMm: 1.2,
        hMm: 1.4,
        holeMm: 0,
        shapeCode: 2, // Rectangular
      }),
      encodeAltiumBinaryPadMultiSub({
        name: "2",
        layerId: 1,
        netIdx: 1, // GND
        compIdx: 0, // R1
        xMm: 14,
        yMm: 20,
        wMm: 1.2,
        hMm: 1.4,
        holeMm: 0,
        shapeCode: 2,
      }),
      encodeAltiumBinaryPadMultiSub({
        name: "1",
        layerId: 74, // MultiLayer PTH
        netIdx: 0, // VCC
        compIdx: 1, // J1
        xMm: 35,
        yMm: 18,
        wMm: 1.8,
        hMm: 1.8,
        holeMm: 0.9,
        shapeCode: 1, // Round
      }),
      encodeAltiumBinaryPadMultiSub({
        name: "2",
        layerId: 74,
        netIdx: 1, // GND
        compIdx: 1, // J1
        xMm: 35,
        yMm: 22,
        wMm: 1.8,
        hMm: 1.8,
        holeMm: 0.9,
        shapeCode: 1,
      }),
    ]);

    const tracksData = concatBytes([
      encodeAltiumBinaryTrack({
        layerId: 1, // TopCopper
        netIdx: 0, // VCC
        x1Mm: 11,
        y1Mm: 20,
        x2Mm: 11,
        y2Mm: 14,
        widthMm: 0.3,
      }),
      encodeAltiumBinaryTrack({
        layerId: 1,
        netIdx: 0,
        x1Mm: 11,
        y1Mm: 14,
        x2Mm: 25,
        y2Mm: 14,
        widthMm: 0.3,
      }),
      encodeAltiumBinaryTrack({
        layerId: 32, // BottomCopper
        netIdx: 0,
        x1Mm: 25,
        y1Mm: 14,
        x2Mm: 35,
        y2Mm: 18,
        widthMm: 0.3,
      }),
      encodeAltiumBinaryTrack({
        layerId: 1,
        netIdx: 1, // GND
        x1Mm: 14,
        y1Mm: 20,
        x2Mm: 35,
        y2Mm: 22,
        widthMm: 0.3,
      }),
    ]);

    const viasData = encodeAltiumBinaryVia({
      netIdx: 0,
      xMm: 25,
      yMm: 14,
      diameterMm: 0.8,
      drillMm: 0.4,
      fromLayerId: 1,
      toLayerId: 32,
    });

    const arcsData = encodeAltiumBinaryArc({
      layerId: 1,
      netIdx: 0,
      cxMm: 25,
      cyMm: 14,
      radiusMm: 1.0,
      startDeg: 0,
      endDeg: 90,
      widthMm: 0.25,
    });

    // Compress Polygons6/Data with zlib deflate to verify zlib stream inflation
    const polyData = deflateSync(
      encodeU32PrefixedStrings([
        "|NET=GND|LAYER=BOTTOM|VX0=2mm|VY0=2mm|VX1=48mm|VY1=2mm|VX2=48mm|VY2=38mm|VX3=2mm|VY3=38mm|",
      ]),
    );

    const pcbDocBytes = buildOleCfb({
      FileHeader: fileHeader,
      "Board6/Data": boardData,
      "Nets6/Data": netsData,
      "Components6/Data": compsData,
      "Pads6/Data": padsData,
      "Tracks6/Data": tracksData,
      "Vias6/Data": viasData,
      "Arcs6/Data": arcsData,
      "Polygons6/Data": polyData,
    });

    const res = importAltiumBinaryPcb(pcbDocBytes);
    assert.strictEqual(res.warnings.length, 0, `Unexpected warnings: ${JSON.stringify(res.warnings)}`);
    assert.deepStrictEqual(res.stats, {
      components: 2,
      pads: 4,
      tracks: 4,
      vias: 1,
      nets: 2,
    });

    const { layout } = res;
    assert.ok(layout.outline);
    assert.strictEqual(layout.outline.vertices.length, 4);
    assert.strictEqual(layout.arcs?.length, 1);
    assert.strictEqual(layout.zones?.length, 1);
    assert.strictEqual(layout.zones?.[0]?.layer, "BottomCopper");
    assert.strictEqual(layout.bom?.["R1"]?.value, "10k");

    // Verify coordinate conversion (11mm, 20mm) and PTH layers
    assert.ok(Math.abs(layout.pads[0]!.center[0] - 11) < 1e-4);
    assert.ok(Math.abs(layout.pads[0]!.center[1] - 20) < 1e-4);
    assert.deepStrictEqual(layout.pads[2]!.layers, ["TopCopper", "BottomCopper"]);

    // DRC check
    const drc = toDrcResult(layout);
    const errors = drc.violations.filter((v) => v.severity === "error");
    assert.strictEqual(errors.length, 0, `Unexpected DRC errors: ${JSON.stringify(errors)}`);

    // Gerber & Excellon export check
    const mfg = generateManufacturingFiles(layout);
    const names = new Set(mfg.map((f) => f.filename));
    assert.ok(names.has("TopCopper.gbr"));
    assert.ok(names.has("BottomCopper.gbr"));
    assert.ok(names.has("BoardOutline.gbr"));
    assert.ok(names.has("drill.xln"));
  });

  it("imports binary .SchDoc OLE container FileHeader records", () => {
    const fileHeader = encodeU32PrefixedStrings([
      "|HEADER=Protel for Windows - Schematic Capture Binary File Version 5.0|WEIGHT=6|",
      "|RECORD=1|LIBREFERENCE=RES|PARTCOUNT=2|DESIGNATOR=R?|INDEXINSHEET=0|",
      "|RECORD=34|OWNERINDEX=0|TEXT=R1|",
      "|RECORD=41|OWNERINDEX=0|NAME=Value|TEXT=4.7k|",
      "|RECORD=45|OWNERINDEX=0|MODELTYPE=PCBLIB|MODELNAME=R0805|",
      "|RECORD=1|LIBREFERENCE=ATMEGA328|DESIGNATOR=U1|COMMENT=ATmega328P|FOOTPRINT=TQFP-32|INDEXINSHEET=4|",
      "|RECORD=27|TEXT=SDA|",
      "|RECORD=25|TEXT=SCL|",
      "|RECORD=17|TEXT=VCC_3V3|",
    ]);

    const schDocBytes = buildOleCfb({ FileHeader: fileHeader });
    const sch = importAltiumBinarySchematic(schDocBytes);
    assert.strictEqual(sch.warnings.length, 0);
    assert.deepStrictEqual(sch.components, [
      { refDes: "R1", value: "4.7k", footprint: "R0805" },
      { refDes: "U1", value: "ATmega328P", footprint: "TQFP-32" },
    ]);
    assert.deepStrictEqual(sch.nets.sort(), ["SCL", "SDA", "VCC_3V3"]);
  });
});

describe("OrCAD & Allegro Importers", () => {
  it("imports ASCII OrCAD Capture (export ...) and PST ($PACKAGES/$NETS) schematics", () => {
    const exportSrc = `(export (version D)
      (components
        (comp (ref R1) (value 10k) (footprint R_0805))
        (comp (ref U1) (value LM358) (footprint SOIC-8))
      )
      (nets
        (net (code 1) (name VCC) (node (ref R1) (pin 1)) (node (ref U1) (pin 8)))
        (net (code 2) (name OUT) (node (ref R1) (pin 2)) (node (ref U1) (pin 1)))
      )
    )`;

    const res1 = importOrCadSchematic(exportSrc);
    assert.strictEqual(res1.warnings.length, 0);
    assert.strictEqual(res1.components.length, 2);
    assert.deepStrictEqual(res1.components[0], {
      refDes: "R1",
      value: "10k",
      footprint: "R_0805",
      pins: ["1", "2"],
    });
    assert.strictEqual(res1.nets.length, 2);
    assert.deepStrictEqual(res1.nets[0], {
      name: "VCC",
      pins: [
        { component: "R1", pin: "1" },
        { component: "U1", pin: "8" },
      ],
    });

    const pstSrc = `$PACKAGES
'C0603' '100nF' ; C1 C2
$NETS
VDD ; C1.1 ,
C2.1
GND ; C1.2 C2.2
$END`;
    const res2 = importOrCadSchematic(pstSrc);
    assert.strictEqual(res2.components.length, 2);
    assert.strictEqual(res2.components[0]?.footprint, "C0603");
    assert.strictEqual(res2.components[0]?.value, "100nF");
    assert.strictEqual(res2.nets.length, 2);
    assert.strictEqual(res2.nets[0]?.pins.length, 2);
  });

  it("imports binary OrCAD .dsn OLE/CFB container", () => {
    const pageStream = concatBytes([
      encodeU16LenStr("CPartInst"),
      encodeU16LenStr("Reference"),
      encodeU16LenStr("R1"),
      encodeU16LenStr("Value"),
      encodeU16LenStr("1k"),
      encodeU16LenStr("PCB Footprint"),
      encodeU16LenStr("R0603"),
      encodeU16LenStr("Pin"),
      encodeU16LenStr("1"),
      encodeU16LenStr("Pin"),
      encodeU16LenStr("2"),
      encodeU16LenStr("NetName"),
      encodeU16LenStr("CLK_IN"),
    ]);

    const dsnBytes = buildOleCfb({
      "Views/SCHEMATIC1/Pages/PAGE1": pageStream,
      "Packages/R0603": new Uint8Array([0x01, 0x00]),
    });

    const res = importOrCadSchematic(dsnBytes);
    assert.strictEqual(res.warnings.length, 0);
    assert.deepStrictEqual(res.components, [{ refDes: "R1", value: "1k", footprint: "R0603", pins: ["1", "2"] }]);
    assert.strictEqual(res.nets[0]?.name, "CLK_IN");
  });

  it("imports Allegro Extracta ASCII board report with MIL/MM conversion, layers, outline, and passes DRC", () => {
    const allegroExtract = [
      "J!demo_board.brd!2026-12-01!MM!",
      "A!CLASS!SUBCLASS!GRAPHIC_DATA_1!GRAPHIC_DATA_2!GRAPHIC_DATA_3!GRAPHIC_DATA_4!",
      "S!BOARD GEOMETRY!OUTLINE!0!0!60!0!",
      "S!BOARD GEOMETRY!OUTLINE!60!0!60!40!",
      "S!BOARD GEOMETRY!OUTLINE!60!40!0!40!",
      "S!BOARD GEOMETRY!OUTLINE!0!40!0!0!",
      "A!REFDES!COMP_DEVICE_TYPE!COMP_PACKAGE!SYM_X!SYM_Y!SYM_ROTATE!SYM_MIRROR!",
      "S!R1!RES_10K!R0805!12!20!0!NO!",
      "S!J1!HDR_1X2!HDR2!36!20!0!NO!",
      "A!REFDES!PIN_NUMBER!NET_NAME!PIN_X!PIN_Y!PAD_WIDTH!PAD_HEIGHT!PAD_SHAPE!DRILL_DIAMETER!START_LAYER!END_LAYER!",
      "S!R1!1!VCC!11!20!1.2!1.4!RECT!0!TOP!TOP!",
      "S!R1!2!GND!14!20!1.2!1.4!RECT!0!TOP!TOP!",
      "S!J1!1!VCC!36!18!1.8!1.8!CIRCLE!0.9!TOP!BOTTOM!",
      "S!J1!2!GND!36!22!1.8!1.8!CIRCLE!0.9!TOP!BOTTOM!",
      "A!CLASS!SUBCLASS!NET_NAME!SEG_START_X!SEG_START_Y!SEG_END_X!SEG_END_Y!SEG_WIDTH!",
      "S!ETCH!TOP!VCC!11!20!11!14!0.3!",
      "S!ETCH!TOP!VCC!11!14!24!14!0.3!",
      "S!ETCH!INNER1!VCC!24!14!36!18!0.3!",
      "S!ETCH!BOTTOM!GND!14!20!36!22!0.3!",
      "A!NET_NAME!VIA_X!VIA_Y!VIA_DRILL!VIA_PAD_DIAMETER!START_LAYER!END_LAYER!",
      "S!VCC!24!14!12mil!28mil!TOP!INNER1!",
    ].join("\n");

    const res = importAllegroBoard(allegroExtract);
    assert.strictEqual(res.warnings.length, 0, `Unexpected warnings: ${JSON.stringify(res.warnings)}`);
    assert.deepStrictEqual(res.stats, {
      components: 2,
      pads: 4,
      tracks: 4,
      vias: 1,
      nets: 2,
    });

    const { layout } = res;
    assert.ok(layout.outline);
    assert.strictEqual(layout.outline.vertices.length, 4);
    assert.strictEqual(layout.traces[2]?.layer, "InnerCopper1");
    assert.strictEqual(layout.traces[3]?.layer, "BottomCopper");
    // 12mil = 0.3048mm, 28mil = 0.7112mm -> annularRing = (0.7112 - 0.3048)/2 = 0.2032mm
    assert.ok(Math.abs(layout.vias[0]!.drill - 0.3048) < 1e-4);
    assert.ok(Math.abs(layout.vias[0]!.annularRing - 0.2032) < 1e-4);

    const drc = toDrcResult(layout);
    const errors = drc.violations.filter((v) => v.severity === "error");
    assert.strictEqual(errors.length, 0, `Unexpected DRC errors: ${JSON.stringify(errors)}`);

    const mfg = generateManufacturingFiles(layout);
    assert.ok(mfg.some((f) => f.filename === "InnerCopper1.gbr"));
    assert.ok(mfg.some((f) => f.filename === "BoardOutline.gbr"));
  });

  it("imports EDIF 2 0 0 OrCAD schematic and Allegro !NET_NAME / !COMP MIL format", () => {
    const edifSrc = `(edif DEMO
      (edifVersion 2 0 0)
      (contents
        (instance R1
          (viewRef symbol (cellRef R0805 (libraryRef discrete)))
          (property Value (string "4.7k"))
          (property PCB_Footprint (string "R_0805")))
        (instance C1
          (viewRef symbol (cellRef C0603 (libraryRef discrete)))
          (property Value (string "100nF")))
        (net VCC
          (joined
            (portRef 1 (instanceRef R1))
            (portRef 1 (instanceRef C1))))))`;
    const edifRes = importOrCadSchematic(edifSrc);
    assert.strictEqual(edifRes.components.length, 2);
    assert.strictEqual(edifRes.components[0]?.value, "4.7k");
    assert.strictEqual(edifRes.components[0]?.footprint, "R_0805");
    assert.strictEqual(edifRes.nets[0]?.name, "VCC");
    assert.strictEqual(edifRes.nets[0]?.pins.length, 2);

    const allegroKeyVal = [
      "U!MIL!",
      "!COMP REFDES=R1 COMP_DEVICE_TYPE=RES COMP_PACKAGE=R0805 SYM_X=500 SYM_Y=500 SYM_ROTATE=90 SYM_MIRROR=NO",
      "!NET_NAME=SIG_A",
      "CLASS=ETCH SUBCLASS=TOP SEG_START_X=400 SEG_START_Y=500 SEG_END_X=800 SEG_END_Y=500 SEG_WIDTH=10",
      '!BOARD_OUTLINE BOARD_OUTLINE="0,0;2000,0;2000,2000;0,2000"',
    ].join("\n");
    const milRes = importAllegroBoard(allegroKeyVal);
    assert.strictEqual(milRes.stats.components, 1);
    assert.strictEqual(milRes.stats.tracks, 1);
    assert.ok(Math.abs(milRes.layout.traces[0]!.start[0] - 10.16) < 1e-4);
    assert.ok(Math.abs(milRes.layout.traces[0]!.width - 0.254) < 1e-4);
    assert.strictEqual(milRes.layout.outline?.vertices.length, 4);
  });

  it("imports pipe-delimited fallback records inside Altium .PcbDoc OLE streams", () => {
    const pcbBytes = buildOleCfb({
      "Board6/Data": encodeU32PrefixedStrings(["|SHEETWIDTH=30mm|SHEETHEIGHT=20mm|ORIGINX=0mm|ORIGINY=0mm|"]),
      "Nets6/Data": encodeU32PrefixedStrings(["|NAME=NET1|"]),
      "Components6/Data": encodeU32PrefixedStrings([
        "|DESIGNATOR=U1|PATTERN=SOT23|COMMENT=LDO|LAYER=TOP|X=10mm|Y=10mm|",
      ]),
      "Pads6/Data": encodeU32PrefixedStrings([
        "|RECORD=Pad|COMPONENT=U1|NAME=1|NET=NET1|X=9mm|Y=10mm|XSIZE=0.8mm|YSIZE=1.0mm|SHAPE=RECTANGLE|LAYER=TOP|",
      ]),
      "Tracks6/Data": encodeU32PrefixedStrings([
        "|RECORD=Track|NET=NET1|X1=9mm|Y1=10mm|X2=15mm|Y2=10mm|WIDTH=0.25mm|LAYER=TOP|",
      ]),
    });
    const res = importAltiumBinaryPcb(pcbBytes);
    assert.strictEqual(res.stats.components, 1);
    assert.strictEqual(res.stats.pads, 1);
    assert.strictEqual(res.stats.tracks, 1);
    assert.strictEqual(res.layout.outline?.vertices.length, 4);
  });
});
