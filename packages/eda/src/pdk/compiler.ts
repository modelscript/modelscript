// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseGdsii, type GdsiiStructure } from "@modelscript/gdsii";
import { parseLef } from "../formats/lef-def.js";
import { parseLiberty } from "../formats/liberty.js";
import {
  encodeMsgdsArchive,
  encodeMslef,
  encodeMslibArchive,
  sha256HexSync,
  type PdkFootprintCell,
  type PdkTrackFootprints,
} from "./binary-codecs.js";
import {
  BUILTIN_PDK_MANIFESTS,
  SKY130A_STDCELL_MAP,
  type PdkCornerManifest,
  type PdkManifest,
  type PdkTrackManifest,
} from "./manifest.js";
import { encodeMspdkContainer } from "./mspdk-container.js";
import { MemoryPdkProvider } from "./provider.js";
import { runRtlToGdsiiTapeoutWithPdk } from "./tapeout-pdk.js";

export interface CompilePdkOptions {
  inputDir: string;
  outputDir: string;
  pdkId: string;
  version?: string | undefined;
  s3Url?: string | undefined;
  githubUrl?: string | undefined;
  selfCheck?: boolean | undefined;
  /** Also emit a self-contained single-file `<pdkId>.mspdk` archive (default: false). */
  singleFile?: boolean | undefined;
}

interface CompilerFsLike {
  existsSync(p: string): boolean;
  mkdirSync(p: string, opts?: { recursive?: boolean }): void;
  readFileSync(p: string, encoding?: string): string | Uint8Array;
  writeFileSync(p: string, data: string | Uint8Array): void;
  readdirSync(p: string, opts?: { withFileTypes?: boolean }): Array<{ name: string; isDirectory(): boolean }>;
}

interface CompilerPathLike {
  join(...parts: string[]): string;
  resolve(...parts: string[]): string;
  basename(p: string, ext?: string): string;
}

function getBuiltin<T>(specifier: string): T | undefined {
  const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
  return proc?.getBuiltinModule?.(specifier) as T | undefined;
}

function collectFilesRecursive(fs: CompilerFsLike, path: CompilerPathLike, dir: string, ext: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...collectFilesRecursive(fs, path, full, ext));
    else if (ent.name.toLowerCase().endsWith(ext)) out.push(full);
  }
  return out.sort();
}

/**
 * Compiles an upstream open-source PDK tree (LEF, Liberty, GDSII) into compact,
 * byte-range-indexed `.mslef`, `.mslib`, and `.msgds` blobs plus `pdk-manifest.json`
 * configured with S3-compatible and GitHub Releases mirrors.
 */
export async function compilePdkDirectory(opts: CompilePdkOptions): Promise<PdkManifest> {
  const fs = getBuiltin<CompilerFsLike>("node:fs");
  const path = getBuiltin<CompilerPathLike>("node:path");
  if (!fs || !path) {
    throw new Error("compilePdkDirectory requires a Node.js host environment.");
  }

  const inDir = path.resolve(opts.inputDir);
  const outDir = path.resolve(opts.outputDir);
  fs.mkdirSync(outDir, { recursive: true });

  const basePreset = BUILTIN_PDK_MANIFESTS[opts.pdkId] ?? BUILTIN_PDK_MANIFESTS["sky130A"]!;
  const tracksDir = fs.existsSync(path.join(inDir, "tracks")) ? path.join(inDir, "tracks") : inDir;
  const candidateTrackDirs = fs
    .readdirSync(tracksDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => ({ id: d.name, dir: path.join(tracksDir, d.name) }));

  const trackEntries =
    candidateTrackDirs.length > 0 ? candidateTrackDirs : [{ id: basePreset.tracks[0]?.id ?? opts.pdkId, dir: inDir }];

  const compiledTracks: PdkTrackManifest[] = [];
  const memMslef: Record<string, Uint8Array> = {};
  const memMslib: Record<string, Uint8Array> = {};
  const memMsgds: Record<string, Uint8Array> = {};
  let totalRemoteBytes = 0;

  for (const tr of trackEntries) {
    const lefFiles = collectFilesRecursive(fs, path, tr.dir, ".lef");
    const libFiles = collectFilesRecursive(fs, path, tr.dir, ".lib");
    const gdsFiles = [
      ...collectFilesRecursive(fs, path, tr.dir, ".gds"),
      ...collectFilesRecursive(fs, path, tr.dir, ".gds2"),
    ];

    if (lefFiles.length === 0 && libFiles.length === 0 && gdsFiles.length === 0) continue;

    // 1. Compile Tier-1 Footprints (.mslef)
    const presetTrack = basePreset.tracks.find((t) => t.id === tr.id) ?? basePreset.tracks[0]!;
    const fpCells: Record<string, PdkFootprintCell> = {};
    let siteWidthDb = presetTrack.siteWidthDb;
    let rowHeightDb = presetTrack.rowHeightDb;
    let dbUnitToUm = presetTrack.dbUnitToUm;

    for (const lf of lefFiles) {
      const parsedLef = parseLef(fs.readFileSync(lf, "utf-8") as string);
      dbUnitToUm = 1 / Math.max(1, parsedLef.databaseMicrons);
      for (const macro of Object.values(parsedLef.macros)) {
        const wDb = Math.round(macro.widthUm / dbUnitToUm);
        const hDb = Math.round(macro.heightUm / dbUnitToUm);
        rowHeightDb = Math.max(rowHeightDb, hDb);
        const pins: PdkFootprintCell["pins"] = {};
        macro.pins.forEach((pName, idx) => {
          const px = Math.round(((idx + 1) / (macro.pins.length + 1)) * wDb);
          pins[pName] = { xDb: px, yDb: Math.round(hDb * 0.5), layer: 5 };
        });
        fpCells[macro.name] = {
          name: macro.name,
          widthDb: wDb,
          heightDb: hDb,
          areaUm2: Number((macro.widthUm * macro.heightUm).toFixed(4)),
          pins,
        };
      }
    }

    const footprints: PdkTrackFootprints = { siteWidthDb, rowHeightDb, dbUnitToUm, cells: fpCells };
    const mslefBytes = encodeMslef(footprints);
    const mslefFile = `${tr.id}.mslef`;
    const mslefSha256 = sha256HexSync(mslefBytes);
    fs.writeFileSync(path.join(outDir, mslefFile), mslefBytes);
    memMslef[tr.id] = mslefBytes;
    totalRemoteBytes += mslefBytes.byteLength;

    // 2. Compile Tier-2 GDSII cell structures (.msgds)
    const allStructures: GdsiiStructure[] = [];
    for (const gf of gdsFiles) {
      const raw = fs.readFileSync(gf) as Uint8Array;
      const lib = parseGdsii(new Uint8Array(raw));
      allStructures.push(...lib.structures);
    }
    const msgdsCompiled = encodeMsgdsArchive(allStructures, dbUnitToUm * 1e-6);
    const msgdsFile = `${tr.id}.msgds`;
    fs.writeFileSync(path.join(outDir, msgdsFile), msgdsCompiled.bytes);
    memMsgds[tr.id] = msgdsCompiled.bytes;
    totalRemoteBytes += msgdsCompiled.bytes.byteLength;

    // 3. Compile Tier-2 Liberty timing corners (.mslib)
    const compiledCorners: PdkCornerManifest[] = [];
    for (const libPath of libFiles) {
      const liberty = parseLiberty(fs.readFileSync(libPath, "utf-8") as string);
      const cornerId = path.basename(libPath, ".lib");
      const procLower = cornerId.toLowerCase();
      const processCorner: PdkCornerManifest["process"] = procLower.includes("ss")
        ? "ss"
        : procLower.includes("ff")
          ? "ff"
          : "tt";
      const mslibCompiled = encodeMslibArchive(liberty);
      const mslibFile = `${tr.id}__${cornerId}.mslib`;
      fs.writeFileSync(path.join(outDir, mslibFile), mslibCompiled.bytes);
      memMslib[`${tr.id}:${cornerId}`] = mslibCompiled.bytes;
      totalRemoteBytes += mslibCompiled.bytes.byteLength;
      compiledCorners.push({
        id: cornerId,
        process: processCorner,
        voltageV: liberty.nominalVoltageV,
        tempC: liberty.nominalTempC,
        mslibFile,
        totalBytes: mslibCompiled.bytes.byteLength,
        sha256: mslibCompiled.sha256,
        cellRanges: mslibCompiled.cellRanges,
      });
    }

    compiledTracks.push({
      id: tr.id,
      label: presetTrack.label,
      siteWidthDb,
      rowHeightDb,
      dbUnitToUm,
      mslefFile,
      mslefBytes: mslefBytes.byteLength,
      mslefSha256,
      msgdsFile,
      msgdsBytes: msgdsCompiled.bytes.byteLength,
      msgdsSha256: msgdsCompiled.sha256,
      cellGdsRanges: msgdsCompiled.cellRanges,
      stdCellMap: presetTrack.stdCellMap ?? SKY130A_STDCELL_MAP,
      corners: compiledCorners,
    });
  }

  const mirrors: PdkManifest["mirrors"] = [];
  if (opts.s3Url) mirrors.push({ kind: "s3", baseUrl: opts.s3Url, priority: 1 });
  if (opts.githubUrl) mirrors.push({ kind: "github-release", baseUrl: opts.githubUrl, priority: 2 });
  if (mirrors.length === 0) mirrors.push(...basePreset.mirrors);

  const manifest: PdkManifest = {
    schemaVersion: 1,
    id: opts.pdkId,
    name: basePreset.name,
    foundry: basePreset.foundry,
    nodeNm: basePreset.nodeNm,
    license: basePreset.license,
    version: opts.version ?? basePreset.version,
    mirrors,
    layers: basePreset.layers,
    tracks: compiledTracks,
    totalRemoteBytes,
  };

  fs.writeFileSync(path.join(outDir, "pdk-manifest.json"), JSON.stringify(manifest, null, 2) + "\n");

  if (opts.singleFile) {
    const containerBlobs: Record<string, Uint8Array> = {};
    for (const track of compiledTracks) {
      if (memMslef[track.id]) containerBlobs[track.mslefFile] = memMslef[track.id]!;
      if (memMsgds[track.id]) containerBlobs[track.msgdsFile] = memMsgds[track.id]!;
      for (const corner of track.corners) {
        const key = `${track.id}:${corner.id}`;
        if (memMslib[key]) containerBlobs[corner.mslibFile] = memMslib[key]!;
      }
    }
    const mspdkBytes = encodeMspdkContainer(manifest, containerBlobs);
    fs.writeFileSync(path.join(outDir, `${manifest.id}.mspdk`), mspdkBytes);
  }

  if (opts.selfCheck) {
    const provider = new MemoryPdkProvider({
      manifest,
      mslefByTrack: memMslef,
      mslibByTrackCorner: memMslib,
      msgdsByTrack: memMsgds,
    });
    const refVerilog =
      "module ref_alu(input clk, input rst, input a, input b, output reg y); always @(posedge clk) if (rst) y <= 0; else y <= a ^ b; endmodule\n";
    const checkRes = await runRtlToGdsiiTapeoutWithPdk(refVerilog, provider, { verifyLec: true });
    if (checkRes.tapeout.lec?.equivalent === false) {
      throw new Error("PDK compiler self-check failed SAT LEC equivalence.");
    }
  }

  return manifest;
}
