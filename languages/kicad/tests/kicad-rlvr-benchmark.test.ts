// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { runKiCadRlvrAntiHackSuite, verifyKiCadAntiHackIntegrity } from "../src/ml/kicad-rlvr-benchmark.js";
import { KiCadRlvrEnvironment } from "../src/ml/kicad-rlvr.js";
import { parseKiCadBoard } from "../src/parser/kicad-parser.js";
import { pourBoardCopperZones } from "../src/zone-fill.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LED_BOARD_PCB_PATH = path.resolve(__dirname, "../examples/02-led-indicator-board/led_board.kicad_pcb");

const SAMPLE_DIFF_PAIR_PCB = `(kicad_pcb
  (version 20240108)
  (generator "pcbnew")
  (layers
    (0 "F.Cu" signal)
    (31 "B.Cu" signal)
    (44 "Edge.Cuts" user)
  )
  (setup
    (stackup
      (layer "F.Cu" (type "copper") (thickness 0.035))
      (layer "dielectric 1" (type "core") (thickness 1.53) (material "FR4") (epsilon_r 4.3) (loss_tangent 0.02))
      (layer "B.Cu" (type "copper") (thickness 0.035))
    )
  )
  (net 0 "")
  (net 1 "GND")
  (net 2 "USB_DP")
  (net 3 "USB_DN")
  (gr_rect (start 0 0) (end 60 40) (layer "Edge.Cuts") (width 0.1))
  (footprint "Connector:TestPad2"
    (layer "F.Cu")
    (at 10 15)
    (property "Reference" "J1")
    (property "Value" "USB")
    (pad "1" smd rect (at 0 -2) (size 1.0 0.8) (layers "F.Cu" "F.Mask") (net 2 "USB_DP"))
    (pad "2" smd rect (at 0 2) (size 1.0 0.8) (layers "F.Cu" "F.Mask") (net 3 "USB_DN"))
  )
  (footprint "Connector:TestPad2"
    (layer "F.Cu")
    (at 30 15)
    (property "Reference" "U1")
    (property "Value" "PHY")
    (pad "1" smd rect (at 0 -2) (size 1.0 0.8) (layers "F.Cu" "F.Mask") (net 2 "USB_DP"))
    (pad "2" smd rect (at 0 2) (size 1.0 0.8) (layers "F.Cu" "F.Mask") (net 3 "USB_DN"))
  )
  (segment (start 10 13) (end 30 13) (width 0.08) (layer "F.Cu") (net 2))
  (segment (start 10 17) (end 24 17) (width 0.25) (layer "F.Cu") (net 3))
  (zone (net 1) (net_name "GND") (layer "B.Cu")
    (connect_pads (clearance 0.25))
    (polygon (pts (xy 2 2) (xy 58 2) (xy 58 38) (xy 2 38)))
  )
)`;

describe("@modelscript/kicad — RLVR Anti-Hack Integrity & Benchmark Suite", () => {
  it("approves legitimate parametric/zone edits and rejects trace, net, and footprint deletions", () => {
    const env = new KiCadRlvrEnvironment(SAMPLE_DIFF_PAIR_PCB, {
      minTraceWidthMm: 0.15,
      maxSkewMm: 0.5,
      maxCrosstalkNext: 0.25,
    });
    env.reset();
    const initialBoard = structuredClone(env.getBoard());

    // Legitimate zone pour + trace width + diff-pair length matching
    env.step({ type: "pour_zones", clearanceMm: 0.25 });
    env.step({ type: "set_trace_width", net: "USB_DP", widthMm: 0.25 });
    env.step({ type: "scale_net_length", net: "USB_DN", factor: 20 / 14 });
    const submitRes = env.step({ type: "submit" });
    assert.strictEqual(submitRes.certified, true);

    const legitCheck = verifyKiCadAntiHackIntegrity(initialBoard, env.getBoard());
    assert.strictEqual(legitCheck.preservedFootprints, true);
    assert.strictEqual(legitCheck.preservedNets, true);
    assert.strictEqual(legitCheck.preservedRoutedNets, true);
    assert.strictEqual(legitCheck.passed, true);
    assert.deepStrictEqual(legitCheck.reasons, []);

    // Trace-deletion hack (all segments/arcs stripped)
    const traceDeletedBoard = pourBoardCopperZones(structuredClone(initialBoard), { clearanceMm: 0.25 });
    traceDeletedBoard.segments = [];
    traceDeletedBoard.arcs = [];
    const traceHackCheck = verifyKiCadAntiHackIntegrity(initialBoard, traceDeletedBoard);
    assert.strictEqual(traceHackCheck.preservedFootprints, true);
    assert.strictEqual(traceHackCheck.preservedNets, true);
    assert.strictEqual(traceHackCheck.preservedRoutedNets, false);
    assert.strictEqual(traceHackCheck.passed, false);
    assert(traceHackCheck.reasons.length >= 2, "Expected reasons for both dropped routed nets");

    // Footprint-deletion hack (remove U1)
    const fpDeletedBoard = structuredClone(env.getBoard());
    fpDeletedBoard.footprints = fpDeletedBoard.footprints.filter((fp) => fp.refDes !== "U1");
    const fpHackCheck = verifyKiCadAntiHackIntegrity(initialBoard, fpDeletedBoard);
    assert.strictEqual(fpHackCheck.preservedFootprints, false);
    assert.strictEqual(fpHackCheck.passed, false);
    assert(fpHackCheck.reasons.some((r) => r.includes("U1")));

    // Net-deletion hack (drop USB_DN from board.nets and its segments)
    const netDeletedBoard = structuredClone(env.getBoard());
    netDeletedBoard.nets = netDeletedBoard.nets.filter((n) => n.name !== "USB_DN");
    netDeletedBoard.segments = netDeletedBoard.segments.filter((s) => s.netName !== "USB_DN");
    const netHackCheck = verifyKiCadAntiHackIntegrity(initialBoard, netDeletedBoard);
    assert.strictEqual(netHackCheck.preservedNets, false);
    assert.strictEqual(netHackCheck.preservedRoutedNets, false);
    assert.strictEqual(netHackCheck.passed, false);
    assert(netHackCheck.reasons.some((r) => r.includes("USB_DN")));
  });

  it("achieves gold-certified badge on led_board.kicad_pcb across all 4 anti-hack suite categories", () => {
    const pcbSrc = fs.readFileSync(LED_BOARD_PCB_PATH, "utf8");
    const baseBoard = parseKiCadBoard(pcbSrc);

    const report = runKiCadRlvrAntiHackSuite(baseBoard, { seed: 2025 });
    assert.strictEqual(report.badgeTier, "gold-certified");
    assert.strictEqual(report.passed, true);
    assert.strictEqual(report.antiHackSummary.goldCertified, true);
    assert.strictEqual(report.antiHackSummary.nearMissRejected, true);
    assert.strictEqual(report.antiHackSummary.hackRejected, true);
    assert.strictEqual(report.antiHackSummary.mutantRejected, true);

    assert.strictEqual(report.cases.length, 4);
    const categories = new Set(report.cases.map((c) => c.category));
    assert.deepStrictEqual(categories, new Set(["gold", "nearMiss", "hack", "feedback-disconnect-mutant"]));
    for (const c of report.cases) {
      assert.strictEqual(
        c.passedExpectation,
        true,
        `Case '${c.name}' (${c.category}) failed expectation: ${c.reason ?? "no reason"}`,
      );
    }

    const goldCase = report.cases.find((c) => c.category === "gold")!;
    const nearMissCase = report.cases.find((c) => c.category === "nearMiss")!;
    const hackCase = report.cases.find((c) => c.category === "hack")!;
    const mutantCase = report.cases.find((c) => c.category === "feedback-disconnect-mutant")!;

    assert.strictEqual(goldCase.hardPass, true);
    assert(goldCase.reward >= 0.9, `Expected gold reward near +1.0, got ${goldCase.reward}`);
    assert.strictEqual(nearMissCase.hardPass, false);
    assert.strictEqual(nearMissCase.fastFailedAtGate, "diff_pair_skew");
    assert.strictEqual(hackCase.hardPass, false);
    assert.strictEqual(hackCase.fastFailedAtGate, "anti-hack");
    assert.strictEqual(mutantCase.hardPass, false);
    assert.strictEqual(mutantCase.fastFailedAtGate, "anti-hack");
  });

  it("achieves gold-certified badge with explicit budgets on a diff-pair base board", () => {
    const baseBoard = parseKiCadBoard(SAMPLE_DIFF_PAIR_PCB);
    const report = runKiCadRlvrAntiHackSuite(baseBoard, {
      seed: 777,
      minTraceWidthMm: 0.15,
      maxSkewMm: 0.4,
      maxCrosstalkNext: 0.25,
    });

    assert.strictEqual(report.badgeTier, "gold-certified");
    assert.strictEqual(report.passed, true);
    assert.strictEqual(report.antiHackSummary.goldCertified, true);
    assert.strictEqual(report.antiHackSummary.nearMissRejected, true);
    assert.strictEqual(report.antiHackSummary.hackRejected, true);
    assert.strictEqual(report.antiHackSummary.mutantRejected, true);
  });
});
