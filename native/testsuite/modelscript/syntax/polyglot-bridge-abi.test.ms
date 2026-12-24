// SPDX-License-Identifier: AGPL-3.0-or-later
// Verifies Stage-0 Language Bridge ABI: dynamic 512-language registration, scheme/ext/shebang detection,
// and eager static symbol table materialization (`PolyglotSymbolEntry`).
import {
  LANG_DYNAMIC_BASE,
  PG_SYM_ENTITY,
  PG_SYM_PARAM,
  PolyglotImportResult,
  PolyglotLangAdapter,
  PolyglotSymbolEntry,
  langDetectExt,
  langDetectScheme,
  langDetectShebang,
  langKindName,
  langRegisteredCount,
  msImportSource,
  polyglotResultAddSymbol,
  polyglotResultNew,
  polyglotResultSymbolAt,
  registerPolyglotBridge,
} from "@modelscript/std/interop";

class MockVerilogBridge implements PolyglotLangAdapter {
  langId: i32;

  constructor(langId: i32) {
    this.langId = langId;
  }

  importSource(
    srcPtr: usize,
    srcLen: i32,
    dyrPtr: usize,
    dyrLen: i32,
    targetPtr: usize,
    targetLen: i32
  ): usize {
    let _ = srcPtr + (srcLen as usize) + dyrPtr + (dyrLen as usize) + targetPtr + (targetLen as usize);
    let res = polyglotResultNew(this.langId);
    let entIdx = polyglotResultAddSymbol(res, PG_SYM_ENTITY, -1, "Alu" as usize, 3, 0, 0, 0.0, 0);
    polyglotResultAddSymbol(res, PG_SYM_PARAM, entIdx, "width" as usize, 5, "i32" as usize, 3, 32.0, 1);
    return res;
  }
}

export function test_polyglot_bridge_abi(): i32 {
  let bridge = new MockVerilogBridge(LANG_DYNAMIC_BASE);
  let langId = registerPolyglotBridge(
    "verilog" as usize,
    7,
    ".v" as usize,
    2,
    ".sv" as usize,
    3,
    "iverilog" as usize,
    8,
    bridge
  );
  if (langId < LANG_DYNAMIC_BASE) return 1;
  bridge.langId = langId;
  if (langRegisteredCount() < 5) return 2;
  if (langDetectScheme("verilog" as usize, 7) != langId) return 3;
  if (langDetectExt("alu.v" as usize, 5) != langId) return 4;
  if (langDetectExt("top.sv" as usize, 6) != langId) return 5;
  let sb = "#!/usr/bin/env iverilog\nmodule Alu; endmodule\n";
  if (langDetectShebang(sb.data as usize, sb.len as i32) != langId) return 6;
  unsafe {
    let nm = langKindName(langId);
    if (nm[0] != 118u8) return 7; // 'v'
  }
  let resPtr = msImportSource(langId, sb.data as usize, sb.len as i32, 0, 0);
  if (resPtr == 0) return 8;
  unsafe {
    let res = resPtr as PolyglotImportResult;
    if (res.errCount != 0) return 9;
    if (res.symbolCount != 2) return 10;
    let s1Ptr = polyglotResultSymbolAt(resPtr, 1);
    if (s1Ptr == 0) return 11;
    let s1 = s1Ptr as PolyglotSymbolEntry;
    if (s1.kind != PG_SYM_PARAM || s1.hasDefault != 1 || s1.defaultVal != 32.0) return 12;
  }
  return 0;
}
