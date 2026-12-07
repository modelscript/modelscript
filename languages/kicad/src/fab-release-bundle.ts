// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — One-Click Fab Release Bundle Generator.
 *
 * Orchestrates optional closed-loop DFM auto-repair, the 6-gate First-Spin-Right
 * tapeout gate, and complete manufacturing artifact packaging into an in-memory
 * file map and POSIX USTAR archive:
 *   - RS-274X Gerbers & Excellon NC drill (`gerbers/...`)
 *   - IPC-2581C XML (`cam/<boardName>.ipc2581.xml`)
 *   - ODB++ v8.1 job directory (`cam/odb/...`)
 *   - DFSC-patched JLCPCB & DigiKey BOM CSVs (`bom/...`)
 *   - CM rotation-corrected JLCPCB CPL (`assembly/<boardName>-cpl-corrected.csv`)
 *   - Sheet 1/2 Fabrication & Assembly SVG drawings (`drawing/...`)
 *   - Machine- & human-readable Tapeout Signoff Certificates (`signoff/...`)
 */

import {
  compileToIPC2581,
  compileToODB,
  generateManufacturingFiles,
  packUstarArchive,
  type CplCorrectionEntry,
  type FabProfileId,
} from "@modelscript/eda/ecad";
import { kicadBoardToPcbLayout } from "./cad-bridge.js";
import type { DfscAlternateRecommendation } from "./dfsc-optimizer.js";
import { generateKiCadFabDrawing } from "./fab-drawing.js";
import { runClosedLoopDfmRepair } from "./formal/dfm-auto-repair.js";
import { extractKiCadPos, type KiCadPosRow } from "./manufacturing.js";
import { parseKiCadBoard } from "./parser/kicad-parser.js";
import type { SupplyChainBomLine } from "./supply-chain.js";
import { runFirstSpinTapeoutGate, type TapeoutGateReport } from "./tapeout-gate.js";
import type { KiCadBoard } from "./types.js";

// ── Public Types ──

export interface FabReleaseBundleInput {
  kicadPcb: string;
  kicadSch?: string | undefined;
  boardName?: string | undefined;
  fabProfileId?: FabProfileId | undefined;
  boardQuantity?: number | undefined;
  autoRepairBeforeRelease?: boolean | undefined;
  applyDfscMpnPatches?: boolean | undefined;
  includeFabDrawing?: boolean | undefined;
  includeOdb?: boolean | undefined;
  includeIpc2581?: boolean | undefined;
  verifyCamRoundTrip?: boolean | undefined;
  enclosureInnerHeightMm?: number | undefined;
  netCurrentsA?: Record<string, number> | undefined;
}

export interface CorrectedPosRow extends KiCadPosRow {
  appliedOffsetDeg: number;
  originalRotDeg: number;
  correctionReason?: string | undefined;
}

export interface FabReleaseFileEntry {
  path: string;
  category: "gerber" | "drill" | "odb" | "ipc2581" | "bom" | "cpl" | "drawing" | "signoff";
  byteLength: number;
}

export interface FabReleaseManifest {
  boardName: string;
  fabProfileId: FabProfileId;
  generatedAt: string;
  readyForFab: boolean;
  overallScore: number;
  fileList: FabReleaseFileEntry[];
  appliedMpnPatches: Record<string, string>;
  cplCorrectionsApplied: number;
}

export interface FabReleaseBundleResult {
  boardName: string;
  fabProfileId: FabProfileId;
  readyForFab: boolean;
  repairedSource?: string | undefined;
  manifest: FabReleaseManifest;
  files: Record<string, string>;
  tarArchive: Uint8Array;
  tapeoutGate: TapeoutGateReport;
  cplRowsCorrected: CorrectedPosRow[];
  appliedMpnPatches: Record<string, string>;
}

// ── Helpers ──

const DEFAULT_BOARD_NAME = "modelscript-pcb";
const textEncoder = new TextEncoder();

function normalizeBoardName(raw?: string): string {
  const trimmed = raw?.trim() ?? "";
  const sanitized = trimmed
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return sanitized.length > 0 ? sanitized : DEFAULT_BOARD_NAME;
}

function detectDefaultFabProfile(board: KiCadBoard): FabProfileId {
  const copperLayerNames = new Set<string>();
  for (const layer of board.layers) {
    if (layer.name.endsWith(".Cu") || layer.type === "signal" || layer.type === "power" || layer.type === "mixed") {
      copperLayerNames.add(layer.name);
    }
  }
  for (const sl of board.stackup) {
    if (sl.type.toLowerCase().includes("copper")) {
      copperLayerNames.add(sl.name);
    }
  }
  for (const seg of board.segments) {
    if (seg.layer.endsWith(".Cu")) copperLayerNames.add(seg.layer);
  }
  for (const arc of board.arcs) {
    if (arc.layer.endsWith(".Cu")) copperLayerNames.add(arc.layer);
  }
  return copperLayerNames.size >= 4 ? "jlcpcb-standard-4l" : "jlcpcb-standard-2l";
}

function csvQuote(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

function csvCell(value: string): string {
  return /[",\r\n]/.test(value) ? csvQuote(value) : value;
}

function findLcscSku(line: SupplyChainBomLine): string {
  if (
    line.selectedOffer &&
    (line.selectedOffer.distributor === "lcsc" || line.selectedOffer.distributor === "jlcpcb")
  ) {
    return line.selectedOffer.sku;
  }
  const match = line.matchedRecord?.offers.find((o) => o.distributor === "lcsc" || o.distributor === "jlcpcb");
  return match?.sku ?? "";
}

function buildPatchedBomCsvs(
  lines: readonly SupplyChainBomLine[],
  recommendations: readonly DfscAlternateRecommendation[],
): { jlcpcbBomCsv: string; digikeyBomCsv: string } {
  const recByLineNumber = new Map<number, DfscAlternateRecommendation>();
  for (const rec of recommendations) {
    recByLineNumber.set(rec.lineNumber, rec);
  }

  const jlcpcbRows: string[] = ["Comment,Designator,Footprint,LCSC Part #"];
  const digikeyRows: string[] = ["Designator,Quantity,Value,Footprint,MPN"];

  for (const line of lines) {
    const rec = recByLineNumber.get(line.lineNumber);
    const mpn = rec ? rec.recommendedMpn : line.mpn || line.matchedRecord?.mpn || "";
    const comment = line.value || mpn;
    const designator = line.refDesList.join(",");
    const lcscSku = rec ? rec.recommendedSku : findLcscSku(line);

    jlcpcbRows.push(`${csvQuote(comment)},${csvQuote(designator)},${csvQuote(line.footprint)},${csvQuote(lcscSku)}`);
    digikeyRows.push(
      `${csvQuote(designator)},${line.totalRequiredQty},${csvQuote(line.value)},${csvQuote(line.footprint)},${csvQuote(mpn)}`,
    );
  }

  return {
    jlcpcbBomCsv: jlcpcbRows.join("\n"),
    digikeyBomCsv: digikeyRows.join("\n"),
  };
}

function normalizeAngleDeg(deg: number): number {
  const norm = ((deg % 360) + 360) % 360;
  return Math.abs(norm - 360) < 1e-6 || Math.abs(norm) < 1e-6 ? 0 : Number(norm.toFixed(4));
}

function formatCorrectedCplCsv(rows: readonly CorrectedPosRow[]): string {
  const out: string[] = ["Designator,Mid X,Mid Y,Layer,Rotation"];
  for (const row of rows) {
    out.push(
      `${csvCell(row.ref)},${row.posXMm.toFixed(4)}mm,${row.posYMm.toFixed(4)}mm,${row.side},${normalizeAngleDeg(row.rotDeg)}`,
    );
  }
  return out.join("\n");
}

function buildTapeoutCertificateJson(params: {
  boardName: string;
  fabProfileId: FabProfileId;
  generatedAt: string;
  autoRepaired: boolean;
  tapeoutGate: TapeoutGateReport;
  appliedMpnPatches: Record<string, string>;
  cplRowsCorrected: readonly CorrectedPosRow[];
}): string {
  const { boardName, fabProfileId, generatedAt, autoRepaired, tapeoutGate, appliedMpnPatches, cplRowsCorrected } =
    params;
  const cplCorrections = cplRowsCorrected
    .filter((r) => r.appliedOffsetDeg !== 0)
    .map((r) => ({
      refDes: r.ref,
      package: r.package,
      originalRotDeg: r.originalRotDeg,
      appliedOffsetDeg: r.appliedOffsetDeg,
      correctedRotDeg: r.rotDeg,
      ...(r.correctionReason !== undefined ? { reason: r.correctionReason } : {}),
    }));

  return JSON.stringify(
    {
      boardName,
      fabProfileId,
      generatedAt,
      readyForFab: tapeoutGate.readyForTapeout,
      overallScore: tapeoutGate.overallScore,
      autoRepaired,
      gates: {
        dfm: {
          passed: tapeoutGate.gates.dfm.passed,
          score: tapeoutGate.gates.dfm.score,
          errorCount: tapeoutGate.gates.dfm.errorCount,
          warningCount: tapeoutGate.gates.dfm.warningCount,
          estimatedTier: tapeoutGate.gates.dfm.estimatedTier,
        },
        cam: {
          enabled: tapeoutGate.gates.cam.enabled,
          passed: tapeoutGate.gates.cam.passed,
        },
        dfsc: {
          score: tapeoutGate.gates.dfsc.score,
          totalSavingsPrimaryQtyUsd: tapeoutGate.gates.dfsc.totalSavingsPrimaryQtyUsd,
          unresolvedRiskCount: tapeoutGate.gates.dfsc.unresolvedRiskCount,
        },
        physicsThermal: tapeoutGate.gates.physicsThermal,
        enclosure3d: {
          passed: tapeoutGate.gates.enclosure3d.passed,
          maxComponentHeightMm: tapeoutGate.gates.enclosure3d.maxComponentHeightMm,
          requiredClearanceMm: tapeoutGate.gates.enclosure3d.requiredClearanceMm,
          collidingComponents: tapeoutGate.gates.enclosure3d.collidingComponents,
          ...(tapeoutGate.gates.enclosure3d.enclosureBoundsMm !== undefined
            ? { enclosureBoundsMm: tapeoutGate.gates.enclosure3d.enclosureBoundsMm }
            : {}),
        },
        designReview: {
          passed: tapeoutGate.gates.designReview.passed,
          criticalCount: tapeoutGate.gates.designReview.criticalCount,
          warningCount: tapeoutGate.gates.designReview.warningCount,
        },
      },
      blockers: tapeoutGate.blockers,
      appliedMpnPatches,
      cplCorrections,
    },
    null,
    2,
  );
}

function buildTapeoutCertificateMarkdown(params: {
  boardName: string;
  fabProfileId: FabProfileId;
  generatedAt: string;
  autoRepaired: boolean;
  tapeoutGate: TapeoutGateReport;
  appliedMpnPatches: Record<string, string>;
  cplRowsCorrected: readonly CorrectedPosRow[];
  fileList: readonly FabReleaseFileEntry[];
}): string {
  const {
    boardName,
    fabProfileId,
    generatedAt,
    autoRepaired,
    tapeoutGate,
    appliedMpnPatches,
    cplRowsCorrected,
    fileList,
  } = params;

  const lines: string[] = [];
  lines.push(`# Tapeout Signoff Certificate — ${boardName}`);
  lines.push("");
  lines.push(`- **Generated At:** ${generatedAt}`);
  lines.push(`- **Fab Profile:** \`${fabProfileId}\``);
  lines.push(`- **Ready For Fab:** ${tapeoutGate.readyForTapeout ? "PASS" : "FAIL"}`);
  lines.push(`- **Overall Score:** ${tapeoutGate.overallScore}/100`);
  lines.push(`- **DFM Auto-Repair Applied:** ${autoRepaired ? "Yes" : "No"}`);
  lines.push("");

  lines.push("## Verification Gates");
  lines.push("");
  lines.push("| Gate | Status | Summary |");
  lines.push("| --- | --- | --- |");
  lines.push(
    `| DFM / DFA | ${tapeoutGate.gates.dfm.passed ? "PASS" : "FAIL"} | Score ${tapeoutGate.gates.dfm.score}, ${tapeoutGate.gates.dfm.errorCount} error(s), ${tapeoutGate.gates.dfm.warningCount} warning(s), tier=${tapeoutGate.gates.dfm.estimatedTier} |`,
  );
  lines.push(
    `| CAM Round-Trip | ${!tapeoutGate.gates.cam.enabled ? "SKIPPED" : tapeoutGate.gates.cam.passed ? "PASS" : "FAIL"} | ${tapeoutGate.gates.cam.enabled ? "Gerber/Excellon verification" : "Disabled"} |`,
  );
  lines.push(
    `| DFSC Supply Chain | ${tapeoutGate.gates.dfsc.unresolvedRiskCount === 0 ? "PASS" : "WARN"} | Score ${tapeoutGate.gates.dfsc.score}, savings $${tapeoutGate.gates.dfsc.totalSavingsPrimaryQtyUsd.toFixed(2)}, ${tapeoutGate.gates.dfsc.unresolvedRiskCount} unresolved risk(s) |`,
  );
  lines.push(
    `| Physics / Thermal | ${tapeoutGate.gates.physicsThermal.passed ? "PASS" : "FAIL"} | Max rise ${tapeoutGate.gates.physicsThermal.maxPredictedTempRiseC.toFixed(1)} °C, ${tapeoutGate.gates.physicsThermal.overloadedNets.length} overloaded net(s), ${tapeoutGate.gates.physicsThermal.couplingViolationCount} coupling warning(s) |`,
  );
  lines.push(
    `| 3D Enclosure | ${tapeoutGate.gates.enclosure3d.passed ? "PASS" : "FAIL"} | Max height ${tapeoutGate.gates.enclosure3d.maxComponentHeightMm.toFixed(2)} mm, ${tapeoutGate.gates.enclosure3d.collidingComponents.length} collision(s) |`,
  );
  lines.push(
    `| Hardware Design Review | ${tapeoutGate.gates.designReview.passed ? "PASS" : "FAIL"} | ${tapeoutGate.gates.designReview.criticalCount} critical, ${tapeoutGate.gates.designReview.warningCount} warning(s) |`,
  );
  lines.push("");

  lines.push("## Blockers");
  lines.push("");
  if (tapeoutGate.blockers.length === 0) {
    lines.push("No blockers reported.");
  } else {
    for (const blocker of tapeoutGate.blockers) {
      const objs = blocker.affectedObjects.length > 0 ? ` [${blocker.affectedObjects.join(", ")}]` : "";
      lines.push(
        `- **${blocker.severity.toUpperCase()}** (${blocker.domain} / ${blocker.code}): ${blocker.message}${objs}`,
      );
    }
  }
  lines.push("");

  const patchEntries = Object.entries(appliedMpnPatches);
  lines.push("## Applied DFSC MPN Patches");
  lines.push("");
  if (patchEntries.length === 0) {
    lines.push("No MPN patches applied.");
  } else {
    lines.push("| RefDes | Recommended MPN |");
    lines.push("| --- | --- |");
    for (const [refDes, mpn] of patchEntries) {
      lines.push(`| ${refDes} | \`${mpn}\` |`);
    }
  }
  lines.push("");

  const corrected = cplRowsCorrected.filter((r) => r.appliedOffsetDeg !== 0);
  lines.push("## CPL Rotation Corrections");
  lines.push("");
  if (corrected.length === 0) {
    lines.push("No CM rotation offsets required.");
  } else {
    lines.push("| RefDes | Package | Original (°) | Offset (°) | Corrected (°) | Reason |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const row of corrected) {
      lines.push(
        `| ${row.ref} | ${row.package} | ${row.originalRotDeg} | ${row.appliedOffsetDeg} | ${row.rotDeg} | ${row.correctionReason ?? ""} |`,
      );
    }
  }
  lines.push("");

  lines.push("## Release Files");
  lines.push("");
  lines.push("| Path | Category | Bytes |");
  lines.push("| --- | --- | --- |");
  for (const entry of fileList) {
    lines.push(`| \`${entry.path}\` | ${entry.category} | ${entry.byteLength} |`);
  }
  lines.push("");

  return lines.join("\n");
}

// ── Public Entry Point ──

/**
 * Generates a complete, manufacturer-ready Fab Release Bundle (Gerbers, Excellon
 * drill, IPC-2581C, ODB++, DFSC-patched BOMs, CM-rotation-corrected CPL,
 * fabrication & assembly SVG drawings, tapeout signoff certificates, and POSIX
 * USTAR tarball) from a KiCad PCB source.
 */
export async function generateFabReleaseBundle(input: FabReleaseBundleInput): Promise<FabReleaseBundleResult> {
  const boardName = normalizeBoardName(input.boardName);
  const initialBoard = parseKiCadBoard(input.kicadPcb);
  const fabProfileId: FabProfileId = input.fabProfileId ?? detectDefaultFabProfile(initialBoard);

  let activePcb = input.kicadPcb;
  let repairedSource: string | undefined;

  if (input.autoRepairBeforeRelease === true) {
    const repairResult = runClosedLoopDfmRepair(input.kicadPcb, { fabProfileId });
    repairedSource = repairResult.repairedSource;
    activePcb = repairedSource;
  }

  const tapeoutGate = await runFirstSpinTapeoutGate({
    kicadPcb: activePcb,
    fabProfileId,
    ...(input.kicadSch !== undefined ? { kicadSch: input.kicadSch } : {}),
    ...(input.boardQuantity !== undefined ? { boardQuantity: input.boardQuantity } : {}),
    ...(input.verifyCamRoundTrip !== undefined ? { verifyCamRoundTrip: input.verifyCamRoundTrip } : {}),
    ...(input.enclosureInnerHeightMm !== undefined ? { enclosureInnerHeightMm: input.enclosureInnerHeightMm } : {}),
    ...(input.netCurrentsA !== undefined ? { netCurrentsA: input.netCurrentsA } : {}),
  });

  const board = parseKiCadBoard(activePcb);
  const layout = kicadBoardToPcbLayout(board);

  const files: Record<string, string> = {};
  const fileList: FabReleaseFileEntry[] = [];
  const addFile = (path: string, category: FabReleaseFileEntry["category"], content: string): void => {
    files[path] = content;
    fileList.push({
      path,
      category,
      byteLength: textEncoder.encode(content).byteLength,
    });
  };

  // 1. DFSC BOM & MPN patches
  const dfscReport = tapeoutGate.gates.dfsc.report;
  const shouldApplyMpnPatches = input.applyDfscMpnPatches !== false && Object.keys(dfscReport.mpnPatchMap).length > 0;
  const appliedMpnPatches: Record<string, string> = shouldApplyMpnPatches ? { ...dfscReport.mpnPatchMap } : {};

  // 2. Gerber & Excellon Drill
  const gerberFiles = generateManufacturingFiles(layout);
  for (const gf of gerberFiles) {
    const category: FabReleaseFileEntry["category"] =
      gf.filename.endsWith(".drl") || gf.filename.endsWith(".xln") || gf.layer.toLowerCase() === "drill"
        ? "drill"
        : "gerber";
    addFile(`gerbers/${gf.filename}`, category, gf.content);
  }

  // 3. IPC-2581C
  if (input.includeIpc2581 !== false) {
    const componentValues: Record<string, string> = {};
    const componentMPNs: Record<string, string> = {};
    for (const fp of board.footprints) {
      const ref = fp.refDes.trim();
      if (!ref || ref.startsWith("#PWR") || ref.startsWith("#FLG")) continue;
      if (fp.value) componentValues[ref] = fp.value;
      const mpn = appliedMpnPatches[ref] ?? fp.mpn;
      if (mpn) componentMPNs[ref] = mpn;
    }
    const ipcXml = compileToIPC2581(layout, {
      assemblyName: boardName,
      componentValues,
      componentMPNs,
    });
    addFile(`cam/${boardName}.ipc2581.xml`, "ipc2581", ipcXml);
  }

  // 4. ODB++
  if (input.includeOdb !== false) {
    const odbArchive = compileToODB(layout, { jobName: boardName });
    for (const [entryPath, content] of odbArchive.files) {
      addFile(`cam/odb/${entryPath}`, "odb", content);
    }
  }

  // 5. BOM CSVs
  if (shouldApplyMpnPatches) {
    const patchedBoms = buildPatchedBomCsvs(dfscReport.baselineReport.lines, dfscReport.recommendations);
    addFile(`bom/${boardName}-bom-jlcpcb.csv`, "bom", patchedBoms.jlcpcbBomCsv);
    addFile(`bom/${boardName}-bom-digikey.csv`, "bom", patchedBoms.digikeyBomCsv);
  } else {
    addFile(`bom/${boardName}-bom-jlcpcb.csv`, "bom", dfscReport.baselineReport.jlcpcbBomCsv);
    addFile(`bom/${boardName}-bom-digikey.csv`, "bom", dfscReport.baselineReport.digikeyBomCsv);
  }

  // 6. Rotation-Corrected CPL
  const posRows = extractKiCadPos(board);
  const correctionByRef = new Map<string, CplCorrectionEntry>();
  for (const entry of tapeoutGate.gates.dfm.report.cplCorrections) {
    correctionByRef.set(entry.refDes, entry);
  }

  const cplRowsCorrected: CorrectedPosRow[] = posRows.map((row) => {
    const correction = correctionByRef.get(row.ref);
    const appliedOffsetDeg = correction?.recommendedOffsetDeg ?? 0;
    const correctedRotDeg = normalizeAngleDeg(row.rotDeg + appliedOffsetDeg);
    return {
      ...row,
      originalRotDeg: row.rotDeg,
      rotDeg: correctedRotDeg,
      appliedOffsetDeg,
      ...(correction !== undefined ? { correctionReason: correction.reason } : {}),
    };
  });
  const cplCorrectionsApplied = cplRowsCorrected.filter((r) => r.appliedOffsetDeg !== 0).length;
  addFile(`assembly/${boardName}-cpl-corrected.csv`, "cpl", formatCorrectedCplCsv(cplRowsCorrected));

  // 7. Fabrication & Assembly Drawings
  if (input.includeFabDrawing !== false) {
    try {
      const drawing = generateKiCadFabDrawing(board, { title: boardName });
      addFile(`drawing/${boardName}-fab-drawing.svg`, "drawing", drawing.fabDrawingSvg);
      addFile(`drawing/${boardName}-assembly-drawing.svg`, "drawing", drawing.assemblyDrawingSvg);
    } catch {
      // Fab drawing generation is optional when board geometry is incomplete.
    }
  }

  // 8. Signoff Certificates (JSON & Markdown)
  const generatedAt = new Date().toISOString();
  const autoRepaired = input.autoRepairBeforeRelease === true;

  const certJson = buildTapeoutCertificateJson({
    boardName,
    fabProfileId,
    generatedAt,
    autoRepaired,
    tapeoutGate,
    appliedMpnPatches,
    cplRowsCorrected,
  });
  addFile("signoff/tapeout-certificate.json", "signoff", certJson);

  // Include both signoff files in the Markdown file inventory by pre-computing entry metadata
  const mdPath = "signoff/tapeout-certificate.md";
  const mdPlaceholderList: FabReleaseFileEntry[] = [...fileList, { path: mdPath, category: "signoff", byteLength: 0 }];
  const certMdDraft = buildTapeoutCertificateMarkdown({
    boardName,
    fabProfileId,
    generatedAt,
    autoRepaired,
    tapeoutGate,
    appliedMpnPatches,
    cplRowsCorrected,
    fileList: mdPlaceholderList,
  });
  const certMd = certMdDraft.replace(`| \`${mdPath}\` | signoff | 0 |`, () => {
    const approxBytes = textEncoder.encode(certMdDraft).byteLength;
    return `| \`${mdPath}\` | signoff | ${approxBytes} |`;
  });
  addFile(mdPath, "signoff", certMd);

  // 9. Pack USTAR Archive & Build Manifest
  const tarArchive = packUstarArchive(new Map(Object.entries(files)));

  const manifest: FabReleaseManifest = {
    boardName,
    fabProfileId,
    generatedAt,
    readyForFab: tapeoutGate.readyForTapeout,
    overallScore: tapeoutGate.overallScore,
    fileList,
    appliedMpnPatches,
    cplCorrectionsApplied,
  };

  return {
    boardName,
    fabProfileId,
    readyForFab: tapeoutGate.readyForTapeout,
    ...(repairedSource !== undefined ? { repairedSource } : {}),
    manifest,
    files,
    tarArchive,
    tapeoutGate,
    cplRowsCorrected,
    appliedMpnPatches,
  };
}
