// SPDX-License-Identifier: AGPL-3.0-or-later
// `msc fmt [--check] [--materialize-types] [--tab-size=<N>] [--tabs] <files...>` — CLI wrapper over
// `lspHandleFormatting` from `lsp/providers.ms` and `materializeInferredTypesInSource` from `passes/infer-params.ms`.
// Stage-0 safe: zero generics, no `Class*` pointer arrays.
import { alloc } from "@modelscript/std/mem/arena";
import { readFileToStringView, writeFile } from "@modelscript/std/sys/bootstrap/fs";
import { print, printError } from "@modelscript/std/sys/bootstrap/io";
import { getArgument } from "@modelscript/std/sys/bootstrap/sys";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { diagRegisterFile, diagRegisterFileSource } from "../diag";
import { lspHandleFormatting, lspHandleMsxFormatting } from "../lsp/providers";
import { LspDoc, lspDecodeJsonString } from "../lsp/workspace";
import { aotGlrLastArena, ensureAotTablesLoaded, parseWithAot } from "../parse/driver";
import { inferOmittedParams, materializeInferredTypesInSource } from "../passes/infer-params";
import { setLowerFileId } from "../syntax/helpers";
import { lowerGlrCstToAst } from "../syntax/lower";

function isMsxFilePath(path: String): bool {
  return path.endsWith(".msx");
}

function readFmtArg(idx: i32): String {
  let buf = alloc(512);
  let n = getArgument(idx, buf, 512);
  return String.new(buf, n);
}

function parseFmtPositiveI32(sv: String): i32 {
  if (sv.len <= 0) return -1;
  let acc: i32 = 0;
  let i: isize = 0;
  while (i < sv.len) {
    let c = 0;
    unsafe { c = sv.data[i] as i32; }
    if (c < 48 || c > 57) return -1;
    acc = acc * 10 + (c - 48);
    i += 1;
  }
  return acc;
}

function findNewTextInJsonEdits(json: String): String {
  let key: String = "\"newText\":";
  let n = json.len;
  let kn = key.len;
  let i: isize = 0;
  while (i + kn <= n) {
    let matched = true;
    for (let k: isize = 0; k < kn; k += 1) {
      let a = 0;
      let b = 0;
      unsafe {
        a = json.data[i + k] as i32;
        b = key.data[k] as i32;
      }
      if (a != b) {
        matched = false;
        break;
      }
    }
    if (matched) {
      let p = i + kn;
      while (p < n) {
        let ch = 0;
        unsafe { ch = json.data[p] as i32; }
        if (ch == 32 || ch == 9 || ch == 10 || ch == 13) p += 1;
        else break;
      }
      unsafe {
        let endSlot = alloc(4) as i32*;
        endSlot[0] = p as i32;
        return lspDecodeJsonString(json, p, n, endSlot);
      }
    }
    i += 1;
  }
  return String.new(0, -1);
}

function printFmtMsg(msg: String, toStderr: bool): void {
  if (msg.len <= 0) return;
  if (toStderr) printError(msg.data as usize, msg.len as usize);
  else print(msg.data as usize, msg.len as usize);
}

function tryMaterializeSourceTypes(filePath: String, src: String): String {
  if (!ensureAotTablesLoaded()) return src;
  let fid = diagRegisterFile(filePath);
  diagRegisterFileSource(fid, src.data as usize, src.len as i32);
  let rootId = parseWithAot(src);
  if (rootId < 0) return src;
  setLowerFileId(fid);
  let prog = lowerGlrCstToAst(aotGlrLastArena(), rootId, src.data as usize);
  inferOmittedParams(prog);
  return materializeInferredTypesInSource(src, fid);
}

// Formats all file paths found in CLI arguments `[argStartIdx..argc)`.
// When `checkOnly` is true (or `--check` is present), exits 1 if any file would change.
// When `--materialize-types` is present, stamps inferred concrete parameter types back into source.
export function runCliFmt(argStartIdx: i32, argc: i32, checkOnly: bool): i32 {
  let effectiveCheck = checkOnly;
  let materializeTypes = false;
  let tabSize = 2;
  let insertSpaces = true;
  let tabSizePrefix: String = "--tab-size=";
  let dashPrefix: String = "-";

  let fileCount = 0;
  let diffCount = 0;
  let ioErrors = 0;

  // First pass: parse flags.
  for (let i = argStartIdx; i < argc; i += 1) {
    let a = readFmtArg(i);
    if (a.equals("--check")) {
      effectiveCheck = true;
    } else if (a.equals("--materialize-types")) {
      materializeTypes = true;
    } else if (a.equals("--tabs")) {
      insertSpaces = false;
    } else if (a.startsWith(tabSizePrefix)) {
      let v = parseFmtPositiveI32(a.slice(tabSizePrefix.len, a.len));
      if (v > 0 && v <= 8) tabSize = v;
      else {
        printFmtMsg("error: invalid --tab-size value (expected 1..8)\n", true);
        return 1;
      }
    } else if (a.startsWith(dashPrefix)) {
      let eb = new ByteBuffer(128);
      eb.writeString("error: unknown flag '" as u8*);
      eb.writeView(a);
      eb.writeString("' for msc fmt\n" as u8*);
      printFmtMsg(eb.toView(), true);
      return 1;
    } else {
      fileCount += 1;
    }
  }

  if (fileCount == 0) {
    printFmtMsg("usage: msc fmt [--check] [--materialize-types] [--tab-size=<1..8>] [--tabs] <files...>\n", true);
    return 1;
  }

  // Second pass: optionally materialize inferred parameter types, then format each file.
  for (let i = argStartIdx; i < argc; i += 1) {
    let filePath = readFmtArg(i);
    if (filePath.startsWith(dashPrefix)) continue;

    let src = readFileToStringView(filePath);
    if (!src.isValid() || src.len < 0) {
      let eb = new ByteBuffer(256);
      eb.writeString("error: failed to read '" as u8*);
      eb.writeView(filePath);
      eb.writeString("'\n" as u8*);
      printFmtMsg(eb.toView(), true);
      ioErrors += 1;
      continue;
    }
    if (src.len == 0) continue;

    let workSrc = src;
    let materialized = false;
    if (materializeTypes && !isMsxFilePath(filePath)) {
      let mat = tryMaterializeSourceTypes(filePath, src);
      if (mat.isValid() && !mat.equals(src)) {
        workSrc = mat;
        materialized = true;
      }
    }

    let doc = new LspDoc(filePath, filePath, workSrc.data as usize, workSrc.len as i32, 1, 1);
    let editsJson = lspHandleMsxFormatting(doc, tabSize, insertSpaces) if isMsxFilePath(filePath) else lspHandleFormatting(doc, tabSize, insertSpaces);
    let finalText = workSrc;
    if (!editsJson.equals("[]")) {
      let formatted = findNewTextInJsonEdits(editsJson);
      if (!formatted.isValid() || formatted.len < 0) {
        let eb = new ByteBuffer(256);
        eb.writeString("error: formatter failed on '" as u8*);
        eb.writeView(filePath);
        eb.writeString("'\n" as u8*);
        printFmtMsg(eb.toView(), true);
        ioErrors += 1;
        continue;
      }
      finalText = formatted;
    } else if (!materialized) {
      continue;
    }

    diffCount += 1;
    if (effectiveCheck) {
      let mb = new ByteBuffer(256);
      mb.writeString("would format: " as u8*);
      mb.writeView(filePath);
      mb.writeByte(10);
      printFmtMsg(mb.toView(), true);
    } else {
      let wr = writeFile(filePath.data as usize, filePath.len, finalText.data as usize, finalText.len);
      if (wr < 0) {
        let eb = new ByteBuffer(256);
        eb.writeString("error: failed to write '" as u8*);
        eb.writeView(filePath);
        eb.writeString("'\n" as u8*);
        printFmtMsg(eb.toView(), true);
        ioErrors += 1;
      } else {
        let mb = new ByteBuffer(256);
        mb.writeString("formatted: " as u8*);
        mb.writeView(filePath);
        mb.writeByte(10);
        printFmtMsg(mb.toView(), false);
      }
    }
  }

  if (ioErrors > 0) return 2;
  if (effectiveCheck && diffCount > 0) return 1;
  return 0;
}
