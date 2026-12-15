// SPDX-License-Identifier: AGPL-3.0-or-later
// Windows x86-64 PE32+ executable target (zero libc, direct KERNEL32.dll IAT imports).
import {
  alloc,
  arenaInit,
  host_arg_count,
  host_arg_get,
  host_write_file,
  sliceEq,
} from "../../stage0/arena";
import { Buf } from "../../src/buf";
import { alignUp, emitPeDosAndCoff } from "../common/pe";
import {
  ABI_WIN64,
  addFixup,
  createX64State,
  emitX64Functions,
  Fixup,
  newXBuf,
  patchX64CallsAndStrings,
  prepareX64ProgramMode,
  xByte,
  xLen,
  xPatch32,
  XState,
  xU16,
  xU32,
  xU64,
} from "./codegen";

function xStrZ(b: usize, s: ptr<u8>): void {
  let i: i32 = 0;
  while (s[i] != 0) {
    xByte(b, s[i] as i32);
    i += 1;
  }
  xByte(b, 0);
}

export fn main(): i32 {
  arenaInit(32);
  let argc: i32 = host_arg_count();
  if (argc < 1) return 1;

  let inPath: usize = alloc(512);
  let inLen: i32 = host_arg_get(0, inPath, 512);
  if (inLen <= 0) return 1;

  let outPath: usize = alloc(512);
  store<u8>(outPath, 111); store<u8>(outPath + 1, 117); store<u8>(outPath + 2, 116);
  store<u8>(outPath + 3, 46); store<u8>(outPath + 4, 101); store<u8>(outPath + 5, 120); store<u8>(outPath + 6, 101);
  let outLen: i32 = 7;
  let strictMem: bool = false;
  let safeMem: bool = false;
  let argBuf: usize = alloc(512);
  let ai: i32 = 1;
  while (ai < argc) {
    let al: i32 = host_arg_get(ai, argBuf, 512);
    if (al == 2 && load<u8>(argBuf) == 45 && load<u8>(argBuf + 1) == 111 && ai + 1 < argc) {
      outLen = host_arg_get(ai + 1, outPath, 512);
      ai += 2;
      continue;
    }
    if (al == 15 && sliceEq(argBuf, al, "--strict-memory" as usize, 15)) {
      strictMem = true;
    } else if (al == 13 && sliceEq(argBuf, al, "--safe-memory" as usize, 13)) {
      safeMem = true;
      strictMem = true;
    } else if (al == 21 && sliceEq(argBuf, al, "--strict-memory=sound" as usize, 21)) {
      safeMem = true;
      strictMem = true;
    }
    ai += 1;
  }

  let progPtr: usize = prepareX64ProgramMode(inPath, inLen, strictMem, safeMem);
  if (progPtr == 0) return 2;

  // Build .text section into a separate buffer first so we know exact .text size & RVAs
  let textBuf: usize = newXBuf(65536);

  // Win64 _start at .text RVA 0x1000:
  // sub rsp, 40 (32-byte shadow space + 16-byte stack alignment)
  xByte(textBuf, 0x48); xByte(textBuf, 0x83); xByte(textBuf, 0xec); xByte(textBuf, 0x28);
  // VirtualAlloc(rcx=0, rdx=64MB, r8=0x3000, r9=0x04)
  xByte(textBuf, 0x31); xByte(textBuf, 0xc9); // xor ecx, ecx
  xByte(textBuf, 0xba); xU32(textBuf, 67108864); // mov edx, 64MB
  xByte(textBuf, 0x41); xByte(textBuf, 0xb8); xU32(textBuf, 0x3000); // mov r8d, MEM_COMMIT|MEM_RESERVE
  xByte(textBuf, 0x41); xByte(textBuf, 0xb9); xU32(textBuf, 0x04); // mov r9d, PAGE_READWRITE
  xByte(textBuf, 0xff); xByte(textBuf, 0x15); // call qword ptr [rip + rel32(IAT_VirtualAlloc)]
  let vaCallPatch: i32 = xLen(textBuf); xU32(textBuf, 0);
  xByte(textBuf, 0x48); xByte(textBuf, 0x89); xByte(textBuf, 0x05); // mov [rip + rel32(__pe_bump)], rax
  let startBumpPatch: i32 = xLen(textBuf); xU32(textBuf, 0);
  // call main
  xByte(textBuf, 0xe8);
  let startCallPatch: i32 = xLen(textBuf); xU32(textBuf, 0);
  // ExitProcess(ecx = eax)
  xByte(textBuf, 0x89); xByte(textBuf, 0xc1); // mov ecx, eax
  xByte(textBuf, 0xff); xByte(textBuf, 0x15); // call qword ptr [rip + rel32(IAT_ExitProcess)]
  let epCallPatch: i32 = xLen(textBuf); xU32(textBuf, 0);

  let stPtr: usize = createX64State(progPtr, textBuf);
  let st: XState = changetype<XState>(stPtr);
  st.abi = ABI_WIN64;
  st.bumpFixups = addFixup(st.bumpFixups, startBumpPatch, 0);

  let mainWasmIdx: i32 = emitX64Functions(progPtr, st);
  patchX64CallsAndStrings(textBuf, st, startCallPatch, mainWasmIdx);

  while ((xLen(textBuf) & 7) != 0) xByte(textBuf, 0);
  let bumpOff: i32 = xLen(textBuf); xU64(textBuf, 0, 0);
  let bf: usize = st.bumpFixups;
  while (bf != 0) {
    let fx: Fixup = changetype<Fixup>(bf);
    xPatch32(textBuf, fx.patchOffset, bumpOff - (fx.patchOffset + 4));
    bf = fx.next;
  }

  let textRawSize: i32 = alignUp(xLen(textBuf), 0x200);
  let textVirtSize: i32 = xLen(textBuf);
  let textRva: i32 = 0x1000;
  let idataRva: i32 = textRva + alignUp(textVirtSize, 0x1000);

  // Build .idata section (Import Directory for KERNEL32.dll: ExitProcess, VirtualAlloc)
  // Layout inside .idata (relative to idataRva):
  //   0x00: IMAGE_IMPORT_DESCRIPTOR (20B) + null descriptor (20B) = 40B (0x28)
  //   0x28: ILT (3 x 8B = 24B): [rva_hn_ExitProcess, rva_hn_VirtualAlloc, 0]
  //   0x40: IAT (3 x 8B = 24B): [rva_hn_ExitProcess, rva_hn_VirtualAlloc, 0]
  //   0x58: "KERNEL32.dll\0" (13B, pad to 0x68)
  //   0x68: Hint(0) + "ExitProcess\0" (14B, pad to 0x78)
  //   0x78: Hint(0) + "VirtualAlloc\0" (15B, pad to 0x88)
  let iltRva: i32 = idataRva + 0x28;
  let iatRva: i32 = idataRva + 0x40;
  let dllNameRva: i32 = idataRva + 0x58;
  let hnExitRva: i32 = idataRva + 0x68;
  let hnVaRva: i32 = idataRva + 0x78;

  // Patch RIP-relative IAT calls in .text (RVA of instruction end = textRva + patch + 4)
  xPatch32(textBuf, epCallPatch, (iatRva + 0) - (textRva + epCallPatch + 4));
  xPatch32(textBuf, vaCallPatch, (iatRva + 8) - (textRva + vaCallPatch + 4));

  let idataBuf: usize = newXBuf(512);
  // IMAGE_IMPORT_DESCRIPTOR[0]
  xU32(idataBuf, iltRva);     // OriginalFirstThunk
  xU32(idataBuf, 0);          // TimeDateStamp
  xU32(idataBuf, 0);          // ForwarderChain
  xU32(idataBuf, dllNameRva); // Name RVA
  xU32(idataBuf, iatRva);     // FirstThunk (IAT)
  // Null terminator descriptor (20 bytes)
  for (let zi: i32 = 0; zi < 5; zi++) xU32(idataBuf, 0);
  // ILT at 0x28
  xU64(idataBuf, hnExitRva, 0);
  xU64(idataBuf, hnVaRva, 0);
  xU64(idataBuf, 0, 0);
  // IAT at 0x40
  xU64(idataBuf, hnExitRva, 0);
  xU64(idataBuf, hnVaRva, 0);
  xU64(idataBuf, 0, 0);
  // DLL Name at 0x58
  xStrZ(idataBuf, "KERNEL32.dll");
  while (xLen(idataBuf) < 0x68) xByte(idataBuf, 0);
  // Hint/Name ExitProcess at 0x68
  xU16(idataBuf, 0);
  xStrZ(idataBuf, "ExitProcess");
  while (xLen(idataBuf) < 0x78) xByte(idataBuf, 0);
  // Hint/Name VirtualAlloc at 0x78
  xU16(idataBuf, 0);
  xStrZ(idataBuf, "VirtualAlloc");
  while (xLen(idataBuf) < 0x88) xByte(idataBuf, 0);

  let idataVirtSize: i32 = xLen(idataBuf);
  let idataRawSize: i32 = alignUp(idataVirtSize, 0x200);
  let sizeOfImage: i32 = idataRva + alignUp(idataVirtSize, 0x1000);
  let textFileOff: i32 = 0x200;
  let idataFileOff: i32 = textFileOff + textRawSize;

  // Assemble full PE32+ file
  let pe: usize = newXBuf(idataFileOff + idataRawSize + 64);

  // 1-2. DOS Header + PE Signature + COFF File Header (via shared PE helper)
  emitPeDosAndCoff(pe, 0x8664, 2, 0x0022);

  // 3. PE32+ Optional Header (240 bytes)
  xU16(pe, 0x020b);        // Magic = PE32+
  xByte(pe, 1); xByte(pe, 0);
  xU32(pe, textRawSize);   // SizeOfCode
  xU32(pe, idataRawSize);  // SizeOfInitializedData
  xU32(pe, 0);             // SizeOfUninitializedData
  xU32(pe, textRva);       // AddressOfEntryPoint
  xU32(pe, textRva);       // BaseOfCode
  xU64(pe, 0x40000000, 1); // ImageBase = 0x0000000140000000
  xU32(pe, 0x1000);        // SectionAlignment
  xU32(pe, 0x200);         // FileAlignment
  xU16(pe, 6); xU16(pe, 0);// Major/MinorOperatingSystemVersion
  xU16(pe, 0); xU16(pe, 0);// Major/MinorImageVersion
  xU16(pe, 6); xU16(pe, 0);// Major/MinorSubsystemVersion
  xU32(pe, 0);             // Win32VersionValue
  xU32(pe, sizeOfImage);   // SizeOfImage
  xU32(pe, 0x200);         // SizeOfHeaders
  xU32(pe, 0);             // CheckSum
  xU16(pe, 3);             // Subsystem = WINDOWS_CUI (Console)
  xU16(pe, 0x8160);        // DllCharacteristics (DYNAMIC_BASE | NX_COMPAT | HIGH_ENTROPY_VA | TERMINAL_SERVER_AWARE)
  xU64(pe, 0x100000, 0);   // SizeOfStackReserve
  xU64(pe, 0x1000, 0);     // SizeOfStackCommit
  xU64(pe, 0x100000, 0);   // SizeOfHeapReserve
  xU64(pe, 0x1000, 0);     // SizeOfHeapCommit
  xU32(pe, 0);             // LoaderFlags
  xU32(pe, 16);            // NumberOfRvaAndSizes
  // 16 Data Directories (128 bytes): [1]=Import Table, [12]=IAT
  for (let ddi: i32 = 0; ddi < 16; ddi++) {
    if (ddi == 1) { xU32(pe, idataRva); xU32(pe, 40); }
    else if (ddi == 12) { xU32(pe, iatRva); xU32(pe, 24); }
    else { xU32(pe, 0); xU32(pe, 0); }
  }

  // 4. Section Header 1: ".text" (40 bytes)
  xByte(pe, 46); xByte(pe, 116); xByte(pe, 101); xByte(pe, 120); xByte(pe, 116);
  xByte(pe, 0); xByte(pe, 0); xByte(pe, 0);
  xU32(pe, textVirtSize);
  xU32(pe, textRva);
  xU32(pe, textRawSize);
  xU32(pe, textFileOff);
  xU32(pe, 0); xU32(pe, 0); xU16(pe, 0); xU16(pe, 0);
  xU32(pe, 0xe0000020); // CODE | EXECUTE | READ | WRITE

  // 5. Section Header 2: ".idata" (40 bytes)
  xByte(pe, 46); xByte(pe, 105); xByte(pe, 100); xByte(pe, 97); xByte(pe, 116); xByte(pe, 97);
  xByte(pe, 0); xByte(pe, 0);
  xU32(pe, idataVirtSize);
  xU32(pe, idataRva);
  xU32(pe, idataRawSize);
  xU32(pe, idataFileOff);
  xU32(pe, 0); xU32(pe, 0); xU16(pe, 0); xU16(pe, 0);
  xU32(pe, 0xc0000040); // INITIALIZED_DATA | READ | WRITE

  // Pad headers to 0x200
  while (xLen(pe) < textFileOff) xByte(pe, 0);
  // Copy .text + pad
  let tb: Buf = changetype<Buf>(textBuf);
  for (let ti: i32 = 0; ti < tb.len; ti++) xByte(pe, tb.data[ti] as i32);
  while (xLen(pe) < idataFileOff) xByte(pe, 0);
  // Copy .idata + pad
  let ib: Buf = changetype<Buf>(idataBuf);
  for (let ii: i32 = 0; ii < ib.len; ii++) xByte(pe, ib.data[ii] as i32);
  while (xLen(pe) < idataFileOff + idataRawSize) xByte(pe, 0);

  host_write_file(outPath, outLen, changetype<Buf>(pe).data as usize, xLen(pe));
  return 0;
}
