// SPDX-License-Identifier: AGPL-3.0-or-later
// Hardware Video Codec Bitstream Parser & GPU Decode Submission (H.264 / HEVC / AV1 / VP9).
// Zero-allocation: parses Annex-B NAL / AV1 OBU headers and dispatches GPU jobs via GpuBackend.

import { KERR_INVAL, KERR_NOENT, KERR_OK, memZero } from "../sys/core/types";
import { gpuBackendEmitBatch, gpuBackendMapVmo } from "../sys/drv/backends";

export const CODEC_H264: i32 = 1;
export const CODEC_HEVC: i32 = 2;
export const CODEC_AV1: i32 = 3;
export const CODEC_VP9: i32 = 4;

export struct HwCodecFrameInfo {
  codecId: i32;
  width: i32;
  height: i32;
  isKeyframe: i32;
  nalOrObuType: i32;
  payloadOffset: i32;
}

@no_alloc
export function hwCodecParseBitstream(
  bufPtr: usize,
  byteLen: i32,
  codecId: i32,
  outInfoPtr: usize
): i32 {
  if (bufPtr == 0 || outInfoPtr == 0 || byteLen < 2) return KERR_INVAL;
  memZero(outInfoPtr, sizeof(HwCodecFrameInfo));
  let info: HwCodecFrameInfo = (outInfoPtr as HwCodecFrameInfo);
  info.codecId = codecId;

  if (codecId == CODEC_H264 || codecId == CODEC_HEVC) {
    // Scan for Annex-B start code: 00 00 00 01 or 00 00 01
    let off: i32 = 0;
    let found: i32 = -1;
    while (off + 3 < byteLen) {
      let b0: i32 = load<u8>(bufPtr + (off as usize)) as i32;
      let b1: i32 = load<u8>(bufPtr + ((off + 1) as usize)) as i32;
      let b2: i32 = load<u8>(bufPtr + ((off + 2) as usize)) as i32;
      if (b0 == 0 && b1 == 0 && b2 == 1) {
        found = off + 3;
        break;
      }
      if (off + 4 < byteLen) {
        let b3: i32 = load<u8>(bufPtr + ((off + 3) as usize)) as i32;
        if (b0 == 0 && b1 == 0 && b2 == 0 && b3 == 1) {
          found = off + 4;
          break;
        }
      }
      off += 1;
    }
    if (found < 0 || found >= byteLen) return KERR_NOENT;
    let hdrByte: i32 = load<u8>(bufPtr + (found as usize)) as i32;
    info.payloadOffset = found;
    if (codecId == CODEC_H264) {
      let nalType: i32 = hdrByte & 0x1F;
      info.nalOrObuType = nalType;
      info.isKeyframe = 1 if (nalType == 5 || nalType == 7) else 0;
    } else {
      let hevcType: i32 = (hdrByte >> 1) & 0x3F;
      info.nalOrObuType = hevcType;
      info.isKeyframe = 1 if (hevcType >= 19 && hevcType <= 21) || hevcType == 32 else 0;
    }
    return KERR_OK;
  }

  if (codecId == CODEC_AV1) {
    // AV1 OBU header byte: bit 7 forbidden=0, bits [6:3]=obu_type
    let obuHdr: i32 = load<u8>(bufPtr) as i32;
    if ((obuHdr & 0x80) != 0) return KERR_INVAL;
    let obuType: i32 = (obuHdr >> 3) & 0x0F;
    info.nalOrObuType = obuType;
    info.payloadOffset = 2 if (obuHdr & 0x04) != 0 else 1;
    // OBU_SEQUENCE_HEADER (1) or OBU_FRAME (6)
    info.isKeyframe = 1 if (obuType == 1 || obuType == 6) else 0;
    return KERR_OK;
  }

  if (codecId == CODEC_VP9) {
    // VP9 uncompressed header byte: frame_marker == 2 (bits 7:6 = 10)
    let hdr: i32 = load<u8>(bufPtr) as i32;
    if (((hdr >> 6) & 3) != 2) return KERR_INVAL;
    let frameType: i32 = (hdr >> 2) & 1; // 0 = keyframe
    info.nalOrObuType = frameType;
    info.isKeyframe = 1 if frameType == 0 else 0;
    info.payloadOffset = 1;
    return KERR_OK;
  }

  return KERR_INVAL;
}

@no_alloc
export function hwCodecSubmitDecode(
  gpuBackendPtr: usize,
  bitstreamPhys: usize,
  dstFramePhys: usize,
  fencePtr: usize,
  signalVal: i64
): i32 {
  if (gpuBackendPtr == 0 || bitstreamPhys == 0 || dstFramePhys == 0) return KERR_INVAL;
  let rc: i32 = gpuBackendMapVmo(gpuBackendPtr, 0, bitstreamPhys, 0);
  if (rc != KERR_OK) return rc;
  rc = gpuBackendMapVmo(gpuBackendPtr, 1, dstFramePhys, 1);
  if (rc != KERR_OK) return rc;
  return gpuBackendEmitBatch(gpuBackendPtr, bitstreamPhys, fencePtr, signalVal);
}
