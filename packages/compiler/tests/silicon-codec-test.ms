// SPDX-License-Identifier: AGPL-3.0-or-later
// Stage 320 Verification Suite: Codec Core (Exp-Golomb, 4x4 IDCT, MC), xHCI HID Ring,
// DP-AUX I2C EDID + Display PLL Modeset, and SPIR-V -> Intel Xe EU Compiler Pass.

import { host_print, stdAlloc, stdArenaInit } from "../std/alloc/arena";
import { KERR_OK, memZero } from "../std/sys/core/types";
import {
  BitReader,
  bitReadBits,
  bitReadExpGolombSe,
  bitReadExpGolombUe,
  bitReaderInit,
  codecIdct4x4,
  codecMotionComp4x4,
} from "../std/media/codec_core";
import {
  HidPs2State,
  hidPs2Init,
  hidPs2PollPresentEvent,
  hidPs2QueueBytes,
} from "../std/sys/drv/hid_ps2";
import {
  XHCI_TRB_ENABLE_SLOT,
  XhciDev,
  XhciTrb,
  xhciBridgeHidTransferTrb,
  xhciEnqueueCmdTrb,
  xhciInitAt,
  xhciPollEventTrb,
  xhciRequiredBytes,
  xhciSimProcessCmdRing,
  xhciSimSetup,
} from "../std/sys/drv/xhci";
import {
  INPUT_EV_KEY_DOWN,
  INPUT_EV_POINTER_MOVE,
  PresentInputEvent,
} from "../std/present/input";
import {
  EdidInfo,
  INTEL_PIPE_A_CONF,
  IntelDispDev,
  intelDispBuildSimEdid,
  intelDispInitAt,
  intelDispSimSetup,
} from "../std/sys/drv/intel_disp";
import {
  DpAuxDev,
  PllConfig,
  dpApplyModeset,
  dpAuxI2cReadEdid,
  dpAuxInit,
  dpCalcPllForMode,
} from "../std/sys/drv/dp_aux_modeset";
import { SPIRV_MAGIC } from "../std/sys/drv/intel_xe_shader";
import {
  SPV_OP_CONSTANT,
  SPV_OP_FADD,
  SPV_OP_FMUL,
  SPV_OP_RETURN,
  SPV_OP_STORE,
  SpirvXeCompileStats,
  XE_EU_ADD,
  XE_EU_MOV,
  XE_EU_MUL,
  XE_EU_SEND,
  spirvCompileToXeEu,
} from "../std/sys/drv/spirv_to_xe";

function klog(msg: ptr<u8>, len: i32): void {
  host_print(msg as usize, len);
  let nl: usize = stdAlloc(4);
  store<u8>(nl, 10 as u8);
  host_print(nl, 1);
}

fn failStep(code: i32): i32 {
  let buf: usize = stdAlloc(32);
  store<u8>(buf + 0, 70 as u8);
  store<u8>(buf + 1, 65 as u8);
  store<u8>(buf + 2, 73 as u8);
  store<u8>(buf + 3, 76 as u8);
  store<u8>(buf + 4, 32 as u8);
  store<u8>(buf + 5, (48 + ((code / 100) % 10)) as u8);
  store<u8>(buf + 6, (48 + ((code / 10) % 10)) as u8);
  store<u8>(buf + 7, (48 + (code % 10)) as u8);
  store<u8>(buf + 8, 10 as u8);
  host_print(buf, 9);
  return code;
}

// 1) Exp-Golomb ue(v)/se(v), 4x4 Integer IDCT, Motion Compensation
function testCodecCore(): i32 {
  // Bitstream: ue(0)=1, ue(3)=00100, se(-2)=codeNum(4)=00101 -> bits: 1 00100 00101 00000 = 0x90 0xA0
  let bs: usize = stdAlloc(4);
  store<u8>(bs + (0 as usize), 0x90 as u8);
  store<u8>(bs + (1 as usize), 0xA0 as u8);

  let brPtr: usize = stdAlloc(sizeof(BitReader));
  if (bitReaderInit(brPtr, bs, 2) != KERR_OK) return failStep(101);
  if (bitReadExpGolombUe(brPtr) != 0) return failStep(102);
  if (bitReadExpGolombUe(brPtr) != 3) return failStep(103);
  if (bitReadExpGolombSe(brPtr) != -2) return failStep(104);

  // DC-only 4x4 coefficient block with c[0]=640 -> IDCT produces uniform +10 residual across all 16 samples
  let coeffPtr: usize = stdAlloc(64);
  let residPtr: usize = stdAlloc(64);
  memZero(coeffPtr, 64);
  store<i32>(coeffPtr, 640);
  if (codecIdct4x4(coeffPtr, residPtr) != KERR_OK) return failStep(105);
  for (let i: i32 = 0; i < 16; i++) {
    if (load<i32>(residPtr + ((i * 4) as usize)) != 10) return failStep(106);
  }

  // Motion-compensated prediction: 8x8 ref filled with 100 (and 250 near edge for clamp check)
  let refPlane: usize = stdAlloc(64);
  let dstPlane: usize = stdAlloc(64);
  for (let i: i32 = 0; i < 64; i++) store<u8>(refPlane + (i as usize), 100 as u8);
  store<u8>(refPlane + (9 as usize), 250 as u8); // (mvX=1, mvY=1) -> (x=0,y=0)

  if (codecMotionComp4x4(refPlane, 8, 1, 1, residPtr, dstPlane, 8) != KERR_OK) return failStep(107);
  if ((load<u8>(dstPlane + (0 as usize)) as i32) != 255) return failStep(108); // 250 + 10 clamped to 255
  if ((load<u8>(dstPlane + (1 as usize)) as i32) != 110) return failStep(109); // 100 + 10 = 110

  klog("CODEC-CORE OK" as ptr<u8>, 13);
  return 0;
}

// 2) xHCI USB 3.x Command/Event Ring + HID Transfer Bridge -> HidPs2State
function testXhciHid(): i32 {
  let xhciMmio: usize = stdAlloc(4096);
  xhciSimSetup(xhciMmio);
  let xDevPtr: usize = stdAlloc(sizeof(XhciDev));
  let xRing: usize = stdAlloc(xhciRequiredBytes(16));
  if (xhciInitAt(xDevPtr, xhciMmio, xRing, 16) != KERR_OK) return failStep(201);

  if (xhciEnqueueCmdTrb(xDevPtr, XHCI_TRB_ENABLE_SLOT, 1, 0) != KERR_OK) return failStep(202);
  if (xhciSimProcessCmdRing(xDevPtr) != 1) return failStep(203);

  let evTrbPtr: usize = stdAlloc(sizeof(XhciTrb));
  if (xhciPollEventTrb(xDevPtr, evTrbPtr) != 1) return failStep(204);
  let evTrb: XhciTrb = changetype<XhciTrb>(evTrbPtr);
  if (((evTrb.status >> 24) & 0xFF) != 1 || evTrb.paramHi != XHCI_TRB_ENABLE_SLOT) return failStep(205);

  // Bridge USB HID Keyboard & Mouse reports via xhciBridgeHidTransferTrb
  let hidPtr: usize = stdAlloc(sizeof(HidPs2State));
  hidPs2Init(hidPtr, stdAlloc(hidPs2QueueBytes()), 640, 480);

  let kbdRep: usize = stdAlloc(8);
  memZero(kbdRep, 8);
  store<u8>(kbdRep + (2 as usize), 4 as u8); // USB HID 'A' -> evdev 30
  if (xhciBridgeHidTransferTrb(xDevPtr, kbdRep, hidPtr, 0) != KERR_OK) return failStep(206);

  let mouseRep: usize = stdAlloc(4);
  store<u8>(mouseRep + (0 as usize), 0 as u8);
  store<u8>(mouseRep + (1 as usize), 15 as u8);
  store<u8>(mouseRep + (2 as usize), 246 as u8); // -10
  if (xhciBridgeHidTransferTrb(xDevPtr, mouseRep, hidPtr, 1) != KERR_OK) return failStep(207);

  let inEvPtr: usize = stdAlloc(sizeof(PresentInputEvent));
  let inEv: PresentInputEvent = changetype<PresentInputEvent>(inEvPtr);
  if (hidPs2PollPresentEvent(hidPtr, inEvPtr, 100 as i64) != 1 || inEv.kind != INPUT_EV_KEY_DOWN || inEv.keyOrBtn != 30) {
    return failStep(208);
  }
  if (hidPs2PollPresentEvent(hidPtr, inEvPtr, 200 as i64) != 1 || inEv.kind != INPUT_EV_POINTER_MOVE || inEv.x != 335 || inEv.y != 230) {
    return failStep(209);
  }

  klog("XHCI-HID OK" as ptr<u8>, 11);
  return 0;
}

// 3) DP-AUX I2C EDID 0x50 Reader + Integer Display PLL Modesetting
function testDpAuxModeset(): i32 {
  let simEdid: usize = stdAlloc(128);
  intelDispBuildSimEdid(simEdid, 3840, 2160);

  let auxPtr: usize = stdAlloc(sizeof(DpAuxDev));
  dpAuxInit(auxPtr, 0 as usize, simEdid, 1);

  let readEdid: usize = stdAlloc(128);
  let edInfoPtr: usize = stdAlloc(sizeof(EdidInfo));
  if (dpAuxI2cReadEdid(auxPtr, readEdid, edInfoPtr) != KERR_OK) return failStep(301);
  let edInfo: EdidInfo = changetype<EdidInfo>(edInfoPtr);
  if (edInfo.width != 3840 || edInfo.height != 2160 || edInfo.checksumOk != 1) return failStep(302);
  let aux: DpAuxDev = changetype<DpAuxDev>(auxPtr);
  if (aux.txCount != 8 || aux.rxCount != 8) return failStep(303);

  let pllPtr: usize = stdAlloc(sizeof(PllConfig));
  if (dpCalcPllForMode(1920, 1080, 60, 24000, pllPtr) != KERR_OK) return failStep(304);
  let pll: PllConfig = changetype<PllConfig>(pllPtr);
  if (pll.pixelClkKhz < 120000 || pll.mDiv <= 0 || pll.actualClkKhz <= 0) return failStep(305);

  let dispMmio: usize = stdAlloc(1024);
  intelDispSimSetup(dispMmio, 640, 480);
  let dispDevPtr: usize = stdAlloc(sizeof(IntelDispDev));
  intelDispInitAt(dispDevPtr, dispMmio, 640, 480, 2560, 0 as usize, 0 as usize, 0 as i64, 1);

  if (dpApplyModeset(dispDevPtr, edInfo.width, edInfo.height, pllPtr) != KERR_OK) return failStep(306);
  let dd: IntelDispDev = changetype<IntelDispDev>(dispDevPtr);
  if (dd.width != 3840 || dd.height != 2160 || dd.strideBytes != 3840 * 4) return failStep(307);

  klog("DP-AUX-PLL OK" as ptr<u8>, 13);
  return 0;
}

// 4) SPIR-V Binary Word-Stream -> Intel Xe-LPG 128-bit EU ISA Lowering
function testSpirvToXe(): i32 {
  let spv: usize = stdAlloc(128);
  // 5-word SPIR-V header
  store<i32>(spv + (0 as usize), SPIRV_MAGIC);
  store<i32>(spv + (4 as usize), 0x00010500);
  store<i32>(spv + (8 as usize), 0x00004D53);
  store<i32>(spv + (12 as usize), 16);
  store<i32>(spv + (16 as usize), 0);

  let idx: i32 = 5;
  // OpConstant (4 words): res=1, val=0x42
  store<i32>(spv + (((idx + 0) * 4) as usize), (4 << 16) | SPV_OP_CONSTANT);
  store<i32>(spv + (((idx + 1) * 4) as usize), 1);
  store<i32>(spv + (((idx + 2) * 4) as usize), 1);
  store<i32>(spv + (((idx + 3) * 4) as usize), 0x42);
  idx = idx + 4;

  // OpFAdd (5 words): res=2, opA=1, opB=1
  store<i32>(spv + (((idx + 0) * 4) as usize), (5 << 16) | SPV_OP_FADD);
  store<i32>(spv + (((idx + 1) * 4) as usize), 1);
  store<i32>(spv + (((idx + 2) * 4) as usize), 2);
  store<i32>(spv + (((idx + 3) * 4) as usize), 1);
  store<i32>(spv + (((idx + 4) * 4) as usize), 1);
  idx = idx + 5;

  // OpFMul (5 words): res=3, opA=2, opB=1
  store<i32>(spv + (((idx + 0) * 4) as usize), (5 << 16) | SPV_OP_FMUL);
  store<i32>(spv + (((idx + 1) * 4) as usize), 1);
  store<i32>(spv + (((idx + 2) * 4) as usize), 3);
  store<i32>(spv + (((idx + 3) * 4) as usize), 2);
  store<i32>(spv + (((idx + 4) * 4) as usize), 1);
  idx = idx + 5;

  // OpStore (3 words): ptr=4, obj=3
  store<i32>(spv + (((idx + 0) * 4) as usize), (3 << 16) | SPV_OP_STORE);
  store<i32>(spv + (((idx + 1) * 4) as usize), 4);
  store<i32>(spv + (((idx + 2) * 4) as usize), 3);
  idx = idx + 3;

  // OpReturn (1 word)
  store<i32>(spv + (((idx + 0) * 4) as usize), (1 << 16) | SPV_OP_RETURN);
  idx = idx + 1;

  let xeOut: usize = stdAlloc(256);
  let stPtr: usize = stdAlloc(sizeof(SpirvXeCompileStats));
  let bytes: i32 = spirvCompileToXeEu(spv, idx, xeOut, 256, stPtr);
  if (bytes != 80) return failStep(401); // 5 x 16-byte Xe EU instructions

  let st: SpirvXeCompileStats = changetype<SpirvXeCompileStats>(stPtr);
  if (st.validMagic != 1 || st.spvInstructions != 5 || st.xeInstCount != 5) return failStep(402);

  if (load<i32>(xeOut + (0 as usize)) != XE_EU_MOV) return failStep(403);
  if (load<i32>(xeOut + (16 as usize)) != XE_EU_ADD) return failStep(404);
  if (load<i32>(xeOut + (32 as usize)) != XE_EU_MUL) return failStep(405);
  if (load<i32>(xeOut + (48 as usize)) != XE_EU_SEND) return failStep(406);
  if (load<i32>(xeOut + (64 as usize)) != (-2147483648 | XE_EU_SEND)) return failStep(407);

  klog("SPIRV-TO-XE OK" as ptr<u8>, 14);
  return 0;
}

export fn main(): i32 {
  stdArenaInit(128);
  let rc: i32 = testCodecCore();
  if (rc != 0) return rc;
  rc = testXhciHid();
  if (rc != 0) return rc;
  rc = testDpAuxModeset();
  if (rc != 0) return rc;
  rc = testSpirvToXe();
  if (rc != 0) return rc;

  klog("SILICON-CODEC-TEST OK" as ptr<u8>, 21);
  return 0;
}
