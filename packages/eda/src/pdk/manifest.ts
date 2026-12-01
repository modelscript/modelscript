// SPDX-License-Identifier: AGPL-3.0-or-later

import type { StdCellKind } from "../synth/synthesize.js";

export interface PdkMirrorEndpoint {
  kind: "s3" | "github-release" | "http";
  baseUrl: string;
  priority?: number | undefined;
}

export interface PdkByteRange {
  offset: number;
  length: number;
  sha256?: string | undefined;
}

export interface PdkLayerStackEntry {
  name: string;
  gdsLayer: number;
  gdsDatatype: number;
  thicknessUm: number;
  zMinUm: number;
  sheetResOhmSq?: number | undefined;
  capFfPerUm?: number | undefined;
  colorHex?: string | undefined;
}

export interface PdkCornerManifest {
  id: string;
  process: "tt" | "ss" | "ff" | "sf" | "fs";
  voltageV: number;
  tempC: number;
  mslibFile: string;
  totalBytes: number;
  sha256: string;
  cellRanges: Record<string, PdkByteRange>;
}

export interface PdkStdCellMapping {
  foundryCell: string;
  pinMap?: Record<string, string> | undefined;
}

export interface PdkTrackManifest {
  id: string;
  label: string;
  siteWidthDb: number;
  rowHeightDb: number;
  dbUnitToUm: number;
  mslefFile: string;
  mslefBytes: number;
  mslefSha256: string;
  msgdsFile: string;
  msgdsBytes: number;
  msgdsSha256: string;
  cellGdsRanges: Record<string, PdkByteRange>;
  stdCellMap: Partial<Record<StdCellKind | "FILL_X1" | "IO_PAD", PdkStdCellMapping>>;
  corners: PdkCornerManifest[];
}

export interface PdkManifest {
  schemaVersion: 1;
  id: string;
  name: string;
  foundry: string;
  nodeNm: number;
  license: string;
  version: string;
  mirrors: PdkMirrorEndpoint[];
  layers: PdkLayerStackEntry[];
  tracks: PdkTrackManifest[];
  totalRemoteBytes: number;
}

const IDENTITY_STDCELL_MAP: Partial<Record<StdCellKind | "FILL_X1" | "IO_PAD", PdkStdCellMapping>> = {
  TIELO: { foundryCell: "TIELO" },
  TIEHI: { foundryCell: "TIEHI" },
  INV_X1: { foundryCell: "INV_X1" },
  INV_X2: { foundryCell: "INV_X2" },
  BUF_X1: { foundryCell: "BUF_X1" },
  BUF_X2: { foundryCell: "BUF_X2" },
  BUF_X4: { foundryCell: "BUF_X4" },
  AND2_X1: { foundryCell: "AND2_X1" },
  NAND2_X1: { foundryCell: "NAND2_X1" },
  OR2_X1: { foundryCell: "OR2_X1" },
  NOR2_X1: { foundryCell: "NOR2_X1" },
  AND3_X1: { foundryCell: "AND3_X1" },
  NAND3_X1: { foundryCell: "NAND3_X1" },
  OR3_X1: { foundryCell: "OR3_X1" },
  NOR3_X1: { foundryCell: "NOR3_X1" },
  XOR2_X1: { foundryCell: "XOR2_X1" },
  XNOR2_X1: { foundryCell: "XNOR2_X1" },
  MUX2_X1: { foundryCell: "MUX2_X1" },
  AOI21_X1: { foundryCell: "AOI21_X1" },
  OAI21_X1: { foundryCell: "OAI21_X1" },
  DFF_X1: { foundryCell: "DFF_X1" },
  DFFR_X1: { foundryCell: "DFFR_X1" },
  SRAM_1RW: { foundryCell: "SRAM_1RW" },
  PLA_ROM: { foundryCell: "PLA_ROM" },
  FILL_X1: { foundryCell: "FILL_X1" },
  IO_PAD: { foundryCell: "IO_PAD" },
};

export const CLEANROOM_180_MANIFEST: PdkManifest = {
  schemaVersion: 1,
  id: "cleanroom-180",
  name: "ModelScript Cleanroom 180nm",
  foundry: "Built-in",
  nodeNm: 180,
  license: "AGPL-3.0-or-later",
  version: "1.0.0",
  mirrors: [],
  layers: [
    { name: "nwell", gdsLayer: 1, gdsDatatype: 0, thicknessUm: 0.35, zMinUm: 0.0, colorHex: "#22c55e" },
    { name: "diff", gdsLayer: 2, gdsDatatype: 0, thicknessUm: 0.12, zMinUm: 0.05, colorHex: "#16a34a" },
    { name: "poly", gdsLayer: 3, gdsDatatype: 0, thicknessUm: 0.18, zMinUm: 0.22, colorHex: "#ef4444" },
    { name: "licon", gdsLayer: 4, gdsDatatype: 0, thicknessUm: 0.28, zMinUm: 0.4, colorHex: "#eab308" },
    {
      name: "met1",
      gdsLayer: 5,
      gdsDatatype: 0,
      thicknessUm: 0.36,
      zMinUm: 0.68,
      sheetResOhmSq: 0.08,
      capFfPerUm: 0.18,
      colorHex: "#3b82f6",
    },
    { name: "via1", gdsLayer: 6, gdsDatatype: 0, thicknessUm: 0.28, zMinUm: 1.04, colorHex: "#f59e0b" },
    {
      name: "met2",
      gdsLayer: 7,
      gdsDatatype: 0,
      thicknessUm: 0.4,
      zMinUm: 1.32,
      sheetResOhmSq: 0.07,
      capFfPerUm: 0.16,
      colorHex: "#a855f7",
    },
    { name: "via2", gdsLayer: 8, gdsDatatype: 0, thicknessUm: 0.3, zMinUm: 1.72, colorHex: "#f59e0b" },
    {
      name: "met3",
      gdsLayer: 9,
      gdsDatatype: 0,
      thicknessUm: 0.55,
      zMinUm: 2.02,
      sheetResOhmSq: 0.05,
      capFfPerUm: 0.14,
      colorHex: "#06b6d4",
    },
    { name: "via3", gdsLayer: 10, gdsDatatype: 0, thicknessUm: 0.35, zMinUm: 2.57, colorHex: "#f59e0b" },
    {
      name: "met4",
      gdsLayer: 11,
      gdsDatatype: 0,
      thicknessUm: 0.85,
      zMinUm: 2.92,
      sheetResOhmSq: 0.03,
      capFfPerUm: 0.12,
      colorHex: "#f97316",
    },
  ],
  tracks: [
    {
      id: "cleanroom_sc_180",
      label: "Cleanroom 7T (180nm)",
      siteWidthDb: 400,
      rowHeightDb: 2800,
      dbUnitToUm: 1e-3,
      mslefFile: "builtin://cleanroom_sc_180.mslef",
      mslefBytes: 0,
      mslefSha256: "builtin",
      msgdsFile: "builtin://cleanroom_sc_180.msgds",
      msgdsBytes: 0,
      msgdsSha256: "builtin",
      cellGdsRanges: {},
      stdCellMap: IDENTITY_STDCELL_MAP,
      corners: [
        {
          id: "tt_1p80v_25c",
          process: "tt",
          voltageV: 1.8,
          tempC: 25,
          mslibFile: "builtin://cleanroom_tt.mslib",
          totalBytes: 0,
          sha256: "builtin",
          cellRanges: {},
        },
        {
          id: "ss_1p62v_125c",
          process: "ss",
          voltageV: 1.62,
          tempC: 125,
          mslibFile: "builtin://cleanroom_ss.mslib",
          totalBytes: 0,
          sha256: "builtin",
          cellRanges: {},
        },
        {
          id: "ff_1p98v_m40c",
          process: "ff",
          voltageV: 1.98,
          tempC: -40,
          mslibFile: "builtin://cleanroom_ff.mslib",
          totalBytes: 0,
          sha256: "builtin",
          cellRanges: {},
        },
      ],
    },
  ],
  totalRemoteBytes: 0,
};

export const SKY130A_STDCELL_MAP: Partial<Record<StdCellKind | "FILL_X1" | "IO_PAD", PdkStdCellMapping>> = {
  TIELO: { foundryCell: "sky130_fd_sc_hd__conb_1", pinMap: { Y: "LO" } },
  TIEHI: { foundryCell: "sky130_fd_sc_hd__conb_1", pinMap: { Y: "HI" } },
  INV_X1: { foundryCell: "sky130_fd_sc_hd__inv_1", pinMap: { A: "A", Y: "Y" } },
  INV_X2: { foundryCell: "sky130_fd_sc_hd__inv_2", pinMap: { A: "A", Y: "Y" } },
  BUF_X1: { foundryCell: "sky130_fd_sc_hd__buf_1", pinMap: { A: "A", Y: "X" } },
  BUF_X2: { foundryCell: "sky130_fd_sc_hd__buf_2", pinMap: { A: "A", Y: "X" } },
  BUF_X4: { foundryCell: "sky130_fd_sc_hd__buf_4", pinMap: { A: "A", Y: "X" } },
  AND2_X1: { foundryCell: "sky130_fd_sc_hd__and2_1", pinMap: { A: "A", B: "B", Y: "X" } },
  NAND2_X1: { foundryCell: "sky130_fd_sc_hd__nand2_1", pinMap: { A: "A", B: "B", Y: "Y" } },
  OR2_X1: { foundryCell: "sky130_fd_sc_hd__or2_1", pinMap: { A: "A", B: "B", Y: "X" } },
  NOR2_X1: { foundryCell: "sky130_fd_sc_hd__nor2_1", pinMap: { A: "A", B: "B", Y: "Y" } },
  AND3_X1: { foundryCell: "sky130_fd_sc_hd__and3_1", pinMap: { A: "A", B: "B", C: "C", Y: "X" } },
  NAND3_X1: { foundryCell: "sky130_fd_sc_hd__nand3_1", pinMap: { A: "A", B: "B", C: "C", Y: "Y" } },
  OR3_X1: { foundryCell: "sky130_fd_sc_hd__or3_1", pinMap: { A: "A", B: "B", C: "C", Y: "X" } },
  NOR3_X1: { foundryCell: "sky130_fd_sc_hd__nor3_1", pinMap: { A: "A", B: "B", C: "C", Y: "Y" } },
  XOR2_X1: { foundryCell: "sky130_fd_sc_hd__xor2_1", pinMap: { A: "A", B: "B", Y: "X" } },
  XNOR2_X1: { foundryCell: "sky130_fd_sc_hd__xnor2_1", pinMap: { A: "A", B: "B", Y: "Y" } },
  MUX2_X1: { foundryCell: "sky130_fd_sc_hd__mux2_1", pinMap: { S: "S", A: "A0", B: "A1", Y: "X" } },
  AOI21_X1: { foundryCell: "sky130_fd_sc_hd__a21oi_1", pinMap: { A1: "A1", A2: "A2", B: "B1", Y: "Y" } },
  OAI21_X1: { foundryCell: "sky130_fd_sc_hd__o21ai_1", pinMap: { A1: "A1", A2: "A2", B: "B1", Y: "Y" } },
  DFF_X1: { foundryCell: "sky130_fd_sc_hd__dfxtp_1", pinMap: { D: "D", CLK: "CLK", Q: "Q" } },
  DFFR_X1: { foundryCell: "sky130_fd_sc_hd__dfrtp_1", pinMap: { D: "D", CLK: "CLK", RST: "RESET_B", Q: "Q" } },
  SRAM_1RW: { foundryCell: "sky130_sram_1kbyte_1rw1r_32x256_8" },
  PLA_ROM: { foundryCell: "PLA_ROM" },
  FILL_X1: { foundryCell: "sky130_fd_sc_hd__fill_1" },
  IO_PAD: { foundryCell: "sky130_ef_io__gpiov2_pad_wrapped" },
};

export const SKY130A_MANIFEST: PdkManifest = {
  schemaVersion: 1,
  id: "sky130A",
  name: "SkyWater SKY130A",
  foundry: "SkyWater Technology",
  nodeNm: 130,
  license: "Apache-2.0",
  version: "0.0.0-volare-2025",
  mirrors: [
    { kind: "s3", baseUrl: "https://pdk-cdn.modelscript.org/sky130A", priority: 1 },
    {
      kind: "github-release",
      baseUrl: "https://github.com/modelscript/modelscript-pdks/releases/download/sky130A-v1",
      priority: 2,
    },
  ],
  layers: [
    { name: "nwell", gdsLayer: 64, gdsDatatype: 20, thicknessUm: 0.4, zMinUm: 0.0, colorHex: "#22c55e" },
    { name: "diff", gdsLayer: 65, gdsDatatype: 20, thicknessUm: 0.14, zMinUm: 0.05, colorHex: "#16a34a" },
    { name: "poly", gdsLayer: 66, gdsDatatype: 20, thicknessUm: 0.18, zMinUm: 0.25, colorHex: "#ef4444" },
    {
      name: "li1",
      gdsLayer: 67,
      gdsDatatype: 20,
      thicknessUm: 0.1,
      zMinUm: 0.65,
      sheetResOhmSq: 12.8,
      capFfPerUm: 0.22,
      colorHex: "#eab308",
    },
    {
      name: "met1",
      gdsLayer: 68,
      gdsDatatype: 20,
      thicknessUm: 0.36,
      zMinUm: 1.0,
      sheetResOhmSq: 0.125,
      capFfPerUm: 0.2,
      colorHex: "#3b82f6",
    },
    {
      name: "met2",
      gdsLayer: 69,
      gdsDatatype: 20,
      thicknessUm: 0.36,
      zMinUm: 1.65,
      sheetResOhmSq: 0.125,
      capFfPerUm: 0.18,
      colorHex: "#a855f7",
    },
    {
      name: "met3",
      gdsLayer: 70,
      gdsDatatype: 20,
      thicknessUm: 0.845,
      zMinUm: 2.35,
      sheetResOhmSq: 0.047,
      capFfPerUm: 0.15,
      colorHex: "#06b6d4",
    },
    {
      name: "met4",
      gdsLayer: 71,
      gdsDatatype: 20,
      thicknessUm: 0.845,
      zMinUm: 3.55,
      sheetResOhmSq: 0.047,
      capFfPerUm: 0.13,
      colorHex: "#f97316",
    },
    {
      name: "met5",
      gdsLayer: 72,
      gdsDatatype: 20,
      thicknessUm: 1.26,
      zMinUm: 4.9,
      sheetResOhmSq: 0.029,
      capFfPerUm: 0.11,
      colorHex: "#ec4899",
    },
  ],
  tracks: [
    {
      id: "sky130_fd_sc_hd",
      label: "High Density (2.72 um, 7T)",
      siteWidthDb: 460,
      rowHeightDb: 2720,
      dbUnitToUm: 1e-3,
      mslefFile: "sky130_fd_sc_hd.mslef",
      mslefBytes: 98_304,
      mslefSha256: "pending-publish",
      msgdsFile: "sky130_fd_sc_hd.msgds",
      msgdsBytes: 6_291_456,
      msgdsSha256: "pending-publish",
      cellGdsRanges: {},
      stdCellMap: SKY130A_STDCELL_MAP,
      corners: [
        {
          id: "tt_025C_1v80",
          process: "tt",
          voltageV: 1.8,
          tempC: 25,
          mslibFile: "sky130_fd_sc_hd__tt_025C_1v80.mslib",
          totalBytes: 3_145_728,
          sha256: "pending-publish",
          cellRanges: {},
        },
        {
          id: "ss_100C_1v60",
          process: "ss",
          voltageV: 1.6,
          tempC: 100,
          mslibFile: "sky130_fd_sc_hd__ss_100C_1v60.mslib",
          totalBytes: 3_145_728,
          sha256: "pending-publish",
          cellRanges: {},
        },
        {
          id: "ff_n40C_1v95",
          process: "ff",
          voltageV: 1.95,
          tempC: -40,
          mslibFile: "sky130_fd_sc_hd__ff_n40C_1v95.mslib",
          totalBytes: 3_145_728,
          sha256: "pending-publish",
          cellRanges: {},
        },
      ],
    },
    {
      id: "sky130_fd_sc_hs",
      label: "High Speed (3.33 um, 9T)",
      siteWidthDb: 480,
      rowHeightDb: 3330,
      dbUnitToUm: 1e-3,
      mslefFile: "sky130_fd_sc_hs.mslef",
      mslefBytes: 86_016,
      mslefSha256: "pending-publish",
      msgdsFile: "sky130_fd_sc_hs.msgds",
      msgdsBytes: 5_767_168,
      msgdsSha256: "pending-publish",
      cellGdsRanges: {},
      stdCellMap: SKY130A_STDCELL_MAP,
      corners: [
        {
          id: "tt_025C_1v80",
          process: "tt",
          voltageV: 1.8,
          tempC: 25,
          mslibFile: "sky130_fd_sc_hs__tt_025C_1v80.mslib",
          totalBytes: 2_883_584,
          sha256: "pending-publish",
          cellRanges: {},
        },
      ],
    },
  ],
  totalRemoteBytes: 24_555_520,
};

export const GF180MCU_MANIFEST: PdkManifest = {
  schemaVersion: 1,
  id: "gf180mcuD",
  name: "GlobalFoundries GF180MCU D",
  foundry: "GlobalFoundries",
  nodeNm: 180,
  license: "Apache-2.0",
  version: "0.0.0-volare-2025",
  mirrors: [
    { kind: "s3", baseUrl: "https://pdk-cdn.modelscript.org/gf180mcuD", priority: 1 },
    {
      kind: "github-release",
      baseUrl: "https://github.com/modelscript/modelscript-pdks/releases/download/gf180mcuD-v1",
      priority: 2,
    },
  ],
  layers: CLEANROOM_180_MANIFEST.layers,
  tracks: [
    {
      id: "gf180mcu_fd_sc_mcu7t5v0",
      label: "7-Track 5.0V (3.92 um)",
      siteWidthDb: 560,
      rowHeightDb: 3920,
      dbUnitToUm: 1e-3,
      mslefFile: "gf180mcu_fd_sc_mcu7t5v0.mslef",
      mslefBytes: 90_112,
      mslefSha256: "pending-publish",
      msgdsFile: "gf180mcu_fd_sc_mcu7t5v0.msgds",
      msgdsBytes: 4_718_592,
      msgdsSha256: "pending-publish",
      cellGdsRanges: {},
      stdCellMap: IDENTITY_STDCELL_MAP,
      corners: [
        {
          id: "tt_025C_5v00",
          process: "tt",
          voltageV: 5.0,
          tempC: 25,
          mslibFile: "gf180mcu_fd_sc_mcu7t5v0__tt_025C_5v00.mslib",
          totalBytes: 2_359_296,
          sha256: "pending-publish",
          cellRanges: {},
        },
      ],
    },
  ],
  totalRemoteBytes: 7_168_000,
};

export const IHP_SG13G2_MANIFEST: PdkManifest = {
  schemaVersion: 1,
  id: "ihp-sg13g2",
  name: "IHP SG13G2 BiCMOS 130nm",
  foundry: "IHP Microelectronics",
  nodeNm: 130,
  license: "Apache-2.0",
  version: "0.0.0-ihp-2025",
  mirrors: [
    { kind: "s3", baseUrl: "https://pdk-cdn.modelscript.org/ihp-sg13g2", priority: 1 },
    {
      kind: "github-release",
      baseUrl: "https://github.com/modelscript/modelscript-pdks/releases/download/ihp-sg13g2-v1",
      priority: 2,
    },
  ],
  layers: SKY130A_MANIFEST.layers,
  tracks: [
    {
      id: "sg13g2_stdcell",
      label: "SG13G2 Standard Cell (3.78 um)",
      siteWidthDb: 480,
      rowHeightDb: 3780,
      dbUnitToUm: 1e-3,
      mslefFile: "sg13g2_stdcell.mslef",
      mslefBytes: 81_920,
      mslefSha256: "pending-publish",
      msgdsFile: "sg13g2_stdcell.msgds",
      msgdsBytes: 4_194_304,
      msgdsSha256: "pending-publish",
      cellGdsRanges: {},
      stdCellMap: IDENTITY_STDCELL_MAP,
      corners: [
        {
          id: "typ_1p20V_25C",
          process: "tt",
          voltageV: 1.2,
          tempC: 25,
          mslibFile: "sg13g2_stdcell_typ_1p20V_25C.mslib",
          totalBytes: 2_097_152,
          sha256: "pending-publish",
          cellRanges: {},
        },
      ],
    },
  ],
  totalRemoteBytes: 6_373_376,
};

export const BUILTIN_PDK_MANIFESTS: Record<string, PdkManifest> = {
  "cleanroom-180": CLEANROOM_180_MANIFEST,
  sky130A: SKY130A_MANIFEST,
  gf180mcuD: GF180MCU_MANIFEST,
  "ihp-sg13g2": IHP_SG13G2_MANIFEST,
};
