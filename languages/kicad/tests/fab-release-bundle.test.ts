// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { generateFabReleaseBundle } from "../src/fab-release-bundle.js";
import { parseKiCadBoard } from "../src/parser/kicad-parser.js";

function buildSensorNodeBoard(options?: {
  includeNarrowTrace?: boolean;
  includeObsoleteIc?: boolean;
  fourLayer?: boolean;
}): string {
  const narrowTraceWidth = options?.includeNarrowTrace ? 0.08 : 0.25;
  const u1Mpn = options?.includeObsoleteIc ? "MC34063ADR-OBS" : "STM32G431CBU6";
  const u1Value = options?.includeObsoleteIc ? "MC34063" : "STM32G431CBU6";
  const u1Footprint = options?.includeObsoleteIc ? "Package_SO:SOIC-8" : "Package_DFN_QFN:QFN-24";

  const layersBlock = options?.fourLayer
    ? `(layers
      (0 "F.Cu" signal)
      (1 "In1.Cu" signal)
      (2 "In2.Cu" signal)
      (31 "B.Cu" signal)
      (44 "Edge.Cuts" user)
    )`
    : `(layers
      (0 "F.Cu" signal)
      (31 "B.Cu" signal)
      (44 "Edge.Cuts" user)
    )`;

  return `(kicad_pcb
    (version 20240108)
    (generator "pcbnew")
    ${layersBlock}
    (net 0 "")
    (net 1 "VCC")
    (net 2 "GND")
    (net 3 "SIG")
    (gr_line (start 0 0) (end 60 0) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
    (gr_line (start 60 0) (end 60 40) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
    (gr_line (start 60 40) (end 0 40) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
    (gr_line (start 0 40) (end 0 0) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
    (footprint "Package_TO_SOT_SMD:SOT-23"
      (layer "F.Cu")
      (at 20 20 90)
      (property "Reference" "Q1")
      (property "Value" "2N7002")
      (property "MPN" "2N7002")
      (pad "1" smd rect (at -1.0 -0.95) (size 0.8 0.6) (layers "F.Cu" "F.Mask") (net 3 "SIG"))
      (pad "2" smd rect (at -1.0 0.95) (size 0.8 0.6) (layers "F.Cu" "F.Mask") (net 2 "GND"))
      (pad "3" smd rect (at 1.0 0) (size 0.8 0.6) (layers "F.Cu" "F.Mask") (net 1 "VCC"))
    )
    (footprint "${u1Footprint}"
      (layer "F.Cu")
      (at 35 20 0)
      (property "Reference" "U1")
      (property "Value" "${u1Value}")
      (property "MPN" "${u1Mpn}")
      (pad "1" smd rect (at -2.0 -1.5) (size 0.6 0.4) (layers "F.Cu" "F.Mask") (net 1 "VCC"))
      (pad "2" smd rect (at -2.0 1.5) (size 0.6 0.4) (layers "F.Cu" "F.Mask") (net 2 "GND"))
    )
    (footprint "Resistor_SMD:R_0603_1608Metric"
      (layer "F.Cu")
      (at 12 12 0)
      (property "Reference" "R1")
      (property "Value" "10k")
      (property "MPN" "RC0603FR-0710KL")
      (pad "1" smd rect (at -0.8 0) (size 0.8 0.9) (layers "F.Cu" "F.Mask") (net 1 "VCC"))
      (pad "2" smd rect (at 0.8 0) (size 0.8 0.9) (layers "F.Cu" "F.Mask") (net 3 "SIG"))
    )
    (segment (start 12.8 12) (end 19.0 19.05) (width ${narrowTraceWidth}) (layer "F.Cu") (net 3))
    (segment (start 21.0 20) (end 33.0 18.5) (width 0.4) (layer "F.Cu") (net 1))
    (via (at 28 28) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 2))
  )`;
}

describe("@modelscript/kicad — One-Click Fab Release Bundle", () => {
  it("repairs DFM defects and emits complete release bundle with Gerbers, CAM, BOM, CPL, drawings, signoff, and USTAR tar", async () => {
    const kicadPcb = buildSensorNodeBoard({ includeNarrowTrace: true });

    const bundle = await generateFabReleaseBundle({
      kicadPcb,
      boardName: "SensorNode",
      fabProfileId: "jlcpcb-standard-2l",
      autoRepairBeforeRelease: true,
    });

    assert.equal(bundle.boardName, "SensorNode");
    assert.equal(bundle.fabProfileId, "jlcpcb-standard-2l");
    assert.ok(bundle.repairedSource !== undefined, "Expected repairedSource when autoRepairBeforeRelease is true");

    const reparsed = parseKiCadBoard(bundle.repairedSource);
    assert.ok(reparsed.segments.length >= 2);
    assert.ok(
      reparsed.segments.every((seg) => seg.width >= 0.127 - 1e-6),
      "Expected auto-repair to widen narrow 0.08mm trace to >= 0.127mm",
    );

    const fileKeys = Object.keys(bundle.files);
    assert.ok(
      fileKeys.some((k) => k.startsWith("gerbers/") && k.endsWith(".gbr")),
      "Expected Gerber .gbr files under gerbers/",
    );
    assert.ok(
      fileKeys.some((k) => k.startsWith("gerbers/") && (k.endsWith(".drl") || k.endsWith(".xln"))),
      "Expected Excellon drill file (.drl or .xln) under gerbers/",
    );
    assert.ok(
      bundle.manifest.fileList.some((entry) => entry.category === "drill"),
      "Expected manifest fileList to include a drill category entry",
    );
    assert.ok("cam/SensorNode.ipc2581.xml" in bundle.files, "Expected IPC-2581 XML output");
    assert.ok(
      fileKeys.some((k) => k.startsWith("cam/odb/")),
      "Expected ODB++ files under cam/odb/",
    );
    assert.ok("bom/SensorNode-bom-jlcpcb.csv" in bundle.files, "Expected JLCPCB BOM CSV");
    assert.ok("bom/SensorNode-bom-digikey.csv" in bundle.files, "Expected DigiKey BOM CSV");
    assert.ok("assembly/SensorNode-cpl-corrected.csv" in bundle.files, "Expected corrected CPL CSV");
    assert.ok("drawing/SensorNode-fab-drawing.svg" in bundle.files, "Expected fab drawing SVG");
    assert.ok("drawing/SensorNode-assembly-drawing.svg" in bundle.files, "Expected assembly drawing SVG");
    assert.ok("signoff/tapeout-certificate.json" in bundle.files, "Expected JSON tapeout certificate");
    assert.ok("signoff/tapeout-certificate.md" in bundle.files, "Expected Markdown tapeout certificate");

    // USTAR archive verification
    assert.ok(bundle.tarArchive.byteLength > 0, "Expected non-empty USTAR tarArchive");
    const ustarMagic = new TextDecoder().decode(bundle.tarArchive.subarray(257, 262));
    assert.equal(ustarMagic, "ustar");

    // CPL rotation offset verification (SOT-23 receives 180 deg JLCPCB offset: 90 + 180 = 270; QFN-24 receives 270 deg)
    assert.ok(
      bundle.cplRowsCorrected.some((r) => r.appliedOffsetDeg !== 0),
      "Expected at least one component with non-zero CPL rotation offset",
    );
    const q1 = bundle.cplRowsCorrected.find((r) => r.ref === "Q1");
    assert.ok(q1 !== undefined, "Expected Q1 in cplRowsCorrected");
    assert.equal(q1.originalRotDeg, 90);
    assert.equal(q1.appliedOffsetDeg, 180);
    assert.equal(q1.rotDeg, 270);

    const cplCsv = bundle.files["assembly/SensorNode-cpl-corrected.csv"]!;
    assert.ok(cplCsv.startsWith("Designator,Mid X,Mid Y,Layer,Rotation\n"));
    assert.ok(cplCsv.includes("Q1,20.0000mm,20.0000mm,top,270"));

    // Manifest & Signoff Certificate consistency
    assert.equal(bundle.manifest.boardName, "SensorNode");
    assert.equal(bundle.manifest.fabProfileId, "jlcpcb-standard-2l");
    assert.equal(bundle.manifest.readyForFab, bundle.readyForFab);
    assert.equal(
      bundle.manifest.cplCorrectionsApplied,
      bundle.cplRowsCorrected.filter((r) => r.appliedOffsetDeg !== 0).length,
    );
    assert.equal(bundle.manifest.fileList.length, fileKeys.length);

    const certJson = JSON.parse(bundle.files["signoff/tapeout-certificate.json"]!) as {
      boardName: string;
      autoRepaired: boolean;
      cplCorrections: Array<{ refDes: string }>;
    };
    assert.equal(certJson.boardName, "SensorNode");
    assert.equal(certJson.autoRepaired, true);
    assert.ok(certJson.cplCorrections.some((c) => c.refDes === "Q1"));
  });

  it("applies DFSC MPN patches to JLCPCB and DigiKey BOM CSVs and respects toggle flags", async () => {
    const kicadPcb = buildSensorNodeBoard({ includeObsoleteIc: true });

    const patchedBundle = await generateFabReleaseBundle({
      kicadPcb,
      boardName: "SensorNode / Rev 2!",
      applyDfscMpnPatches: true,
      includeOdb: false,
      includeIpc2581: false,
      includeFabDrawing: false,
      verifyCamRoundTrip: false,
    });

    assert.equal(patchedBundle.boardName, "SensorNode-Rev-2");
    assert.equal(patchedBundle.repairedSource, undefined);
    assert.ok("U1" in patchedBundle.appliedMpnPatches, "Expected DFSC MPN patch for obsolete U1");
    const patchedU1Mpn = patchedBundle.appliedMpnPatches["U1"]!;
    assert.notEqual(patchedU1Mpn, "MC34063ADR-OBS");

    const jlcpcbBom = patchedBundle.files["bom/SensorNode-Rev-2-bom-jlcpcb.csv"]!;
    const digikeyBom = patchedBundle.files["bom/SensorNode-Rev-2-bom-digikey.csv"]!;
    assert.ok(jlcpcbBom.startsWith("Comment,Designator,Footprint,LCSC Part #\n"));
    assert.ok(digikeyBom.startsWith("Designator,Quantity,Value,Footprint,MPN\n"));
    assert.ok(digikeyBom.includes(patchedU1Mpn), "Expected DigiKey BOM to contain recommended MPN");

    assert.equal(patchedBundle.files["cam/SensorNode-Rev-2.ipc2581.xml"], undefined);
    assert.equal(
      Object.keys(patchedBundle.files).some((k) => k.startsWith("cam/odb/")),
      false,
    );
    assert.equal(patchedBundle.files["drawing/SensorNode-Rev-2-fab-drawing.svg"], undefined);

    const unpatchedBundle = await generateFabReleaseBundle({
      kicadPcb,
      boardName: "Unpatched",
      applyDfscMpnPatches: false,
      includeOdb: false,
      includeIpc2581: false,
      includeFabDrawing: false,
      verifyCamRoundTrip: false,
    });
    assert.deepEqual(unpatchedBundle.appliedMpnPatches, {});
    assert.ok(unpatchedBundle.files["bom/Unpatched-bom-digikey.csv"]!.includes("MC34063ADR-OBS"));
  });

  it("defaults fabProfileId to jlcpcb-standard-4l when 4+ copper layers are detected", async () => {
    const fourLayerPcb = buildSensorNodeBoard({ fourLayer: true });
    const bundle = await generateFabReleaseBundle({
      kicadPcb: fourLayerPcb,
      includeOdb: false,
      includeIpc2581: false,
      includeFabDrawing: false,
      verifyCamRoundTrip: false,
    });

    assert.equal(bundle.boardName, "modelscript-pcb");
    assert.equal(bundle.fabProfileId, "jlcpcb-standard-4l");
  });
});
