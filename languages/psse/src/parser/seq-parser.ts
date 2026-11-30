// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/psse — PSS/E Sequence Data (`.seq`) Parser & Serializer
 *
 * Parses and serializes standard PSS/E REV 33/34/35 `.seq` positive-, negative-,
 * and zero-sequence network data sections:
 * 1. Positive / Negative / Zero Sequence Generator Impedances (`ZRPOS`, `ZXPOS`, `ZRNEG`, `ZXNEG`, `ZR0`, `ZX0`, `ZRG`, `ZXG`)
 * 2. Non-Transformer Branch Zero-Sequence Data (`I`, `J`, `CKT`, `R0`, `X0`, `B0`, `GI0`, `BI0`, `GJ0`, `BJ0`)
 * 3. Zero-Sequence Mutual Impedance Data (`I1`, `J1`, `CKT1`, `I2`, `J2`, `CKT2`, `RM`, `XM`)
 * 4. Two-Winding Transformer Zero-Sequence & Grounding Data (`I`, `J`, `CKT`, `CC`, `RG1`, `XG1`, `R01`, `X01`, `RG2`, `XG2`, `R02`, `X02`)
 * 5. Zero-Sequence Switched/Fixed Shunt Admittance Data (`I`, `G0`, `B0`)
 */

import type {
  PsseSeqCase,
  SeqBranchRecord,
  SeqGeneratorRecord,
  SeqMutualRecord,
  SeqShuntRecord,
  SeqTransformerRecord,
} from "../types.js";

import {
  extractFieldsFromCstTokens,
  isPsseSectionTerminator,
  parsePsseCstDocument,
  type PsseCstDocument,
} from "./cst-tokens.js";

/**
 * Parses a PSS/E `.seq` sequence data file string into a structured `PsseSeqCase` via WASM CST.
 */
export function parseSeq(source: string, precomputedCst?: PsseCstDocument): PsseSeqCase {
  const cstDoc = precomputedCst ?? parsePsseCstDocument(source);
  const generators: SeqGeneratorRecord[] = [];
  const branches: SeqBranchRecord[] = [];
  const mutuals: SeqMutualRecord[] = [];
  const transformers: SeqTransformerRecord[] = [];
  const shunts: SeqShuntRecord[] = [];

  // Sections:
  // 0: Header / Machine sequence impedances
  // 1: Constant-admittance loads (neg/zero) — skipped or folded
  // 2: Zero-sequence non-transformer branches
  // 3: Zero-sequence mutual couplings
  // 4: Zero-sequence transformers
  // 5: Zero-sequence switched/fixed shunts
  let section = 0;
  let seenHeader = false;

  for (const entry of cstDoc.lines) {
    if (entry.isCommentOrBlank) continue;
    const fields = extractFieldsFromCstTokens(entry.tokens, source, "delimited");
    const term = isPsseSectionTerminator(fields);
    if (term === "end_file") break;
    if (term === "end_section") {
      const upperTerm = entry.line.toUpperCase();
      if (
        !seenHeader &&
        generators.length === 0 &&
        !upperTerm.includes("END OF") &&
        (upperTerm.includes("SEQ") || (fields.length >= 2 && Number(fields[1]?.value) >= 30))
      ) {
        seenHeader = true;
        continue;
      }
      if (upperTerm.includes("BEGIN ZERO-SEQUENCE BRANCH") || upperTerm.includes("BEGIN NEGATIVE/ZERO SEQUENCE LOAD")) {
        section = upperTerm.includes("BRANCH") ? 2 : 1;
      } else if (upperTerm.includes("END OF SEQUENCE GENERATOR") || upperTerm.includes("END OF MACHINE")) {
        section = 1;
      } else if (
        upperTerm.includes("BEGIN ZERO-SEQUENCE MUTUAL") ||
        upperTerm.includes("END OF SEQUENCE BRANCH") ||
        upperTerm.includes("END OF ZERO-SEQUENCE BRANCH")
      ) {
        section = 3;
      } else if (
        upperTerm.includes("BEGIN ZERO-SEQUENCE TRANSFORMER") ||
        upperTerm.includes("END OF SEQUENCE MUTUAL") ||
        upperTerm.includes("END OF ZERO-SEQUENCE MUTUAL")
      ) {
        section = 4;
      } else if (
        upperTerm.includes("BEGIN ZERO-SEQUENCE SHUNT") ||
        upperTerm.includes("END OF SEQUENCE TRANSFORMER") ||
        upperTerm.includes("END OF ZERO-SEQUENCE TRANSFORMER")
      ) {
        section = 5;
      } else if (upperTerm.includes("END OF SEQUENCE SHUNT") || upperTerm.includes("END OF ZERO-SEQUENCE SHUNT")) {
        section = 6;
      } else {
        section++;
      }
      continue;
    }

    const tokens = fields.map((f) => f.value);
    if (tokens.length === 0) continue;

    // Also allow explicit keyword headers to jump to specific section
    const upperLine = entry.line.toUpperCase();
    if (upperLine.includes("ZERO-SEQUENCE BRANCH") || upperLine.includes("NON-TRANSFORMER BRANCH")) {
      section = 2;
      continue;
    }
    if (upperLine.includes("MUTUAL")) {
      section = 3;
      continue;
    }
    if (upperLine.includes("TRANSFORMER")) {
      section = 4;
      continue;
    }
    if (upperLine.includes("SHUNT")) {
      section = 5;
      continue;
    }

    const firstInt = Number.parseInt(tokens[0] ?? "", 10);
    if (!Number.isFinite(firstInt) || firstInt <= 0) continue;

    const span = {
      startOffset: entry.startOffset,
      endOffset: entry.endOffset,
      line: entry.row + 1,
      column: 1,
    };

    if (section === 0) {
      // Machine sequence impedance record: I, ID, ZRPOS, ZXPOS, ZRNEG, ZXNEG, ZR0, ZX0, ZRG, ZXG
      const numOr = (idx: number, def: number): number => {
        const v = Number.parseFloat(tokens[idx] ?? "");
        return Number.isFinite(v) ? v : def;
      };
      const id = (tokens[1] ?? "1").trim() || "1";
      const zrpos = numOr(2, 0.0);
      const zxpos = numOr(3, 0.18);
      const zrneg = numOr(4, zrpos);
      const zxneg = numOr(5, zxpos);
      const zr0 = numOr(6, 0.0);
      const zx0 = numOr(7, 0.08);
      const zrg = numOr(8, 0.0);
      const zxg = numOr(9, 0.0);

      generators.push({
        i: firstInt,
        id,
        zrpos,
        zxpos,
        zrneg,
        zxneg,
        zr0,
        zx0,
        zrg,
        zxg,
        span,
      });
    } else if (section === 1 || section === 2) {
      // If tokens[1] is a positive integer bus J, it's a zero-sequence branch (I, J, CKT, R0, X0, B0, ...)
      const jBus = Number.parseInt(tokens[1] ?? "", 10);
      if (Number.isFinite(jBus) && jBus > 0 && tokens.length >= 5) {
        section = 2;
        const numOr = (idx: number, def: number): number => {
          const v = Number.parseFloat(tokens[idx] ?? "");
          return Number.isFinite(v) ? v : def;
        };
        const ckt = (tokens[2] ?? "1").trim() || "1";
        const r0 = numOr(3, 0.05);
        const x0 = numOr(4, 0.25);
        const b0 = numOr(5, 0.0);
        const gi0 = numOr(6, 0.0);
        const bi0 = numOr(7, 0.0);
        const gj0 = numOr(8, 0.0);
        const bj0 = numOr(9, 0.0);
        branches.push({ i: firstInt, j: jBus, ckt, r0, x0, b0, gi0, bi0, gj0, bj0, span });
      }
    } else if (section === 3) {
      // Mutual coupling: I1, J1, CKT1, I2, J2, CKT2, RM, XM
      if (tokens.length >= 8) {
        const j1 = Number.parseInt(tokens[1] ?? "0", 10);
        const ckt1 = (tokens[2] ?? "1").trim() || "1";
        const i2 = Number.parseInt(tokens[3] ?? "0", 10);
        const j2 = Number.parseInt(tokens[4] ?? "0", 10);
        const ckt2 = (tokens[5] ?? "1").trim() || "1";
        const rm = Number.parseFloat(tokens[6] ?? "0") || 0.0;
        const xm = Number.parseFloat(tokens[7] ?? "0") || 0.0;
        if (j1 > 0 && i2 > 0 && j2 > 0) {
          mutuals.push({ i1: firstInt, j1, ckt1, i2, j2, ckt2, rm, xm });
        }
      }
    } else if (section === 4) {
      // Transformer zero-sequence:
      // 2W: I, J, CKT, CC, RG1, XG1, R01, X01, RG2, XG2, R02, X02
      // 3W / K-present: I, J, K, CKT, CC, RG1, XG1, R01, X01, RG2, XG2, R02, X02[, RG3, XG3, R03, X03]
      const jBus = Number.parseInt(tokens[1] ?? "0", 10);
      if (jBus > 0 && tokens.length >= 8) {
        const rawK = (tokens[2] ?? "").trim();
        const hasKField =
          fields[2]?.tokenType !== "QuotedString" &&
          /^\d+$/.test(rawK) &&
          (tokens.length >= 13 || fields[3]?.tokenType === "QuotedString" || rawK === "0");
        const kBus = hasKField ? Number.parseInt(rawK, 10) || 0 : 0;
        const offset = hasKField ? 1 : 0;
        const ckt = (tokens[2 + offset] ?? "1").trim() || "1";
        const cc = Number.parseInt(tokens[3 + offset] ?? "1", 10) || 1;
        const rg1 = Number.parseFloat(tokens[4 + offset] ?? "0") || 0.0;
        const xg1 = Number.parseFloat(tokens[5 + offset] ?? "0") || 0.0;
        const r01 = Number.parseFloat(tokens[6 + offset] ?? "0") || 0.0;
        const x01 = Number.parseFloat(tokens[7 + offset] ?? "0.1") || 0.1;
        const rg2 = Number.parseFloat(tokens[8 + offset] ?? "0") || 0.0;
        const xg2 = Number.parseFloat(tokens[9 + offset] ?? "0") || 0.0;
        const r02 = Number.parseFloat(tokens[10 + offset] ?? "0") || 0.0;
        const x02 = Number.parseFloat(tokens[11 + offset] ?? "0") || 0.0;
        const hasWinding3 = hasKField && (kBus > 0 || tokens.length >= 17);
        const rg3 = hasWinding3 ? Number.parseFloat(tokens[12 + offset] ?? "0") || 0.0 : undefined;
        const xg3 = hasWinding3 ? Number.parseFloat(tokens[13 + offset] ?? "0") || 0.0 : undefined;
        const r03 = hasWinding3 ? Number.parseFloat(tokens[14 + offset] ?? "0") || 0.0 : undefined;
        const x03 = hasWinding3 ? Number.parseFloat(tokens[15 + offset] ?? "0") || 0.0 : undefined;
        transformers.push({
          i: firstInt,
          j: jBus,
          ...(hasKField ? { k: kBus } : {}),
          ckt,
          cc,
          rg1,
          xg1,
          r01,
          x01,
          rg2,
          xg2,
          r02,
          x02,
          ...(hasWinding3 ? { rg3, xg3, r03, x03 } : {}),
          span,
        });
      }
    } else if (section >= 5) {
      const g0 = Number.parseFloat(tokens[1] ?? "0") || 0.0;
      const b0 = Number.parseFloat(tokens[2] ?? "0") || 0.0;
      shunts.push({ i: firstInt, g0, b0 });
    }
  }

  return {
    generators,
    branches,
    mutuals,
    transformers,
    shunts,
  };
}

/**
 * Serializes a `PsseSeqCase` back to canonical PSS/E `.seq` format.
 */
export function writeSeq(seq: PsseSeqCase): string {
  const lines: string[] = [];
  lines.push("0, 33 / PSS/E SEQUENCE DATA FILE");
  for (const g of seq.generators) {
    lines.push(
      `${g.i}, '${g.id}', ${g.zrpos}, ${g.zxpos}, ${g.zrneg}, ${g.zxneg}, ${g.zr0}, ${g.zx0}, ${g.zrg}, ${g.zxg}`,
    );
  }
  lines.push("0 / END OF MACHINE IMPEDANCE DATA, BEGIN NEGATIVE/ZERO SEQUENCE LOAD DATA");
  lines.push("0 / END OF LOAD DATA, BEGIN ZERO-SEQUENCE NON-TRANSFORMER BRANCH DATA");
  for (const b of seq.branches) {
    lines.push(`${b.i}, ${b.j}, '${b.ckt}', ${b.r0}, ${b.x0}, ${b.b0}, ${b.gi0}, ${b.bi0}, ${b.gj0}, ${b.bj0}`);
  }
  lines.push("0 / END OF ZERO-SEQUENCE BRANCH DATA, BEGIN ZERO-SEQUENCE MUTUAL DATA");
  for (const m of seq.mutuals) {
    lines.push(`${m.i1}, ${m.j1}, '${m.ckt1}', ${m.i2}, ${m.j2}, '${m.ckt2}', ${m.rm}, ${m.xm}`);
  }
  lines.push("0 / END OF ZERO-SEQUENCE MUTUAL DATA, BEGIN ZERO-SEQUENCE TRANSFORMER DATA");
  for (const t of seq.transformers) {
    const w3 =
      (t.k !== undefined && t.k > 0) || t.r03 !== undefined || t.x03 !== undefined
        ? `, ${t.rg3 ?? 0}, ${t.xg3 ?? 0}, ${t.r03 ?? 0}, ${t.x03 ?? 0}`
        : "";
    lines.push(
      `${t.i}, ${t.j}, ${t.k ?? 0}, '${t.ckt}', ${t.cc}, ${t.rg1}, ${t.xg1}, ${t.r01}, ${t.x01}, ${t.rg2}, ${t.xg2}, ${t.r02}, ${t.x02}${w3}`,
    );
  }
  lines.push("0 / END OF ZERO-SEQUENCE TRANSFORMER DATA, BEGIN ZERO-SEQUENCE SHUNT DATA");
  for (const s of seq.shunts) {
    lines.push(`${s.i}, ${s.g0}, ${s.b0}`);
  }
  lines.push("0 / END OF ZERO-SEQUENCE SHUNT DATA");
  lines.push("Q");
  return lines.join("\n") + "\n";
}
