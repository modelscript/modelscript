// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC PSS/E Dynamic Model Registry & Multi-Family Bank Dispatcher (62 Canonical Models + Aliases).

import { alloc } from "../../../mem/arena";
import {
  dyrConvGenInitKernel,
  dyrConvGenStepKernel,
  dyrExciterInitKernel,
  dyrExciterStepKernel,
  dyrSyncGenInitKernel,
  dyrSyncGenStepKernel,
  dyrWindIndInitKernel,
  dyrWindIndStepKernel,
} from "./machines-exciters";
import {
  dyrFactsHvdcRelayInitKernel,
  dyrFactsHvdcRelayStepKernel,
  dyrGovernorInitKernel,
  dyrGovernorStepKernel,
  dyrIbrInitKernel,
  dyrIbrStepKernel,
  dyrLoadInitKernel,
  dyrLoadStepKernel,
  dyrStabilizerInitKernel,
  dyrStabilizerStepKernel,
} from "./gov-pss-ibr-loads";

export const DYR_MAX_PARAMS: i32 = 48;
export const DYR_MAX_STATES: i32 = 16;

export enum DyrModelFamily {
  Unknown = 0,
  Generator = 1,
  Exciter = 2,
  Limiter = 3,
  Governor = 4,
  Stabilizer = 5,
  Ibr = 6,
  Load = 7,
  Facts = 8,
  Hvdc = 9,
  Relay = 10,
  Measurement = 11,
}

export enum DyrModelKind {
  UNKNOWN = 0,
  // Generators & Converter-Generators (1..10)
  GENCLS = 1,
  GENROU = 2,
  GENROE = 3,
  GENSAL = 4,
  GENSAE = 5,
  GENTPJ = 6,
  WT1G = 7,
  WT2G = 8,
  WT4G1 = 9,
  PVGU1 = 10,
  // Exciters & Limiters (11..25)
  IEEET1 = 11,
  IEEEX1 = 12,
  ESAC1A = 13,
  ESAC2A = 14,
  ESAC3A = 15,
  ESAC4A = 16,
  ESAC8B = 17,
  EXST1 = 18,
  ESST1A = 19,
  ESST4B = 20,
  SEXS = 21,
  SCRX = 22,
  MAXEX1 = 23,
  UEL1 = 24,
  VHZL1 = 25,
  // Governors (26..35)
  TGOV1 = 26,
  TGOV2 = 27,
  IEEEG1 = 28,
  IEESGO = 29,
  GAST = 30,
  HYGOV = 31,
  PIDGOV = 32,
  GGOV1 = 33,
  LCFB1 = 34,
  DEGOV1 = 35,
  // Stabilizers (36..40)
  IEEEST = 36,
  STAB1 = 37,
  PSS2A = 38,
  PSS2B = 39,
  PSS4B = 40,
  // IBRs (41..49)
  REGC_A = 41,
  REGC_B = 42,
  REEC_A = 43,
  REEC_C = 44,
  REEC_D = 45,
  REPC_A = 46,
  REPC_B = 47,
  DER_A = 48,
  REGFM_A1 = 49,
  // Dynamic Loads (50..53)
  CLOD = 50,
  CIM5 = 51,
  IEEEL = 52,
  LD1PAC = 53,
  // HVDC, FACTS, Relays, Measurement (54..62)
  CSVGN1 = 54,
  SVSMO1 = 55,
  SVSMO3 = 56,
  CDC4T = 57,
  VSC_DC = 58,
  FRQTPAT = 59,
  VTGTPAT = 60,
  DISTRL = 61,
  BUSFRQ = 62,
}

// SoA-backed multi-family dynamic model bank allocated in the global arena.
export class DyrModelBank {
  count: i32;
  capacity: i32;
  busNum: i32*;
  kind: i32*;
  family: i32*;
  paramCount: i32*;
  paramsPtr: usize*;
  statesPtr: usize*;
  outVal: f64*;
  active: i32*;
}

function eqUpper(namePtr: u8*, start: i32, len: i32, lit: u8*, litLen: i32): bool {
  if (len != litLen) return false;
  unsafe {
    for (let i: i32 = 0; i < litLen; i += 1) {
      let a: u8 = namePtr[start + i];
      let b: u8 = lit[i];
      if (a >= 97u8 && a <= 122u8) a -= 32u8;
      if (b >= 97u8 && b <= 122u8) b -= 32u8;
      if (a != b) return false;
    }
  }
  return true;
}

export function dyrModelKindFamily(kind: i32): i32 {
  if (kind >= 1 && kind <= 10) return DyrModelFamily.Generator as i32;
  if (kind >= 11 && kind <= 22) return DyrModelFamily.Exciter as i32;
  if (kind >= 23 && kind <= 25) return DyrModelFamily.Limiter as i32;
  if (kind >= 26 && kind <= 35) return DyrModelFamily.Governor as i32;
  if (kind >= 36 && kind <= 40) return DyrModelFamily.Stabilizer as i32;
  if (kind >= 41 && kind <= 49) return DyrModelFamily.Ibr as i32;
  if (kind >= 50 && kind <= 53) return DyrModelFamily.Load as i32;
  if (kind >= 54 && kind <= 56) return DyrModelFamily.Facts as i32;
  if (kind >= 57 && kind <= 58) return DyrModelFamily.Hvdc as i32;
  if (kind >= 59 && kind <= 61) return DyrModelFamily.Relay as i32;
  if (kind == 62) return DyrModelFamily.Measurement as i32;
  return DyrModelFamily.Unknown as i32;
}

export function dyrResolveModelKind(namePtr: u8*, nameLen: i32): i32 {
  if ((namePtr as usize) == 0 || nameLen <= 0) return DyrModelKind.UNKNOWN as i32;
  let s: i32 = 0;
  let e: i32 = nameLen;
  unsafe {
    while (s < e) {
      let c: u8 = namePtr[s];
      if (c == 32u8 || c == 9u8 || c == 39u8 || c == 34u8 || c == 13u8 || c == 10u8) s += 1;
      else break;
    }
    while (e > s) {
      let c: u8 = namePtr[e - 1];
      if (c == 32u8 || c == 9u8 || c == 39u8 || c == 34u8 || c == 13u8 || c == 10u8) e -= 1;
      else break;
    }
  }
  let n: i32 = e - s;
  if (n <= 0) return DyrModelKind.UNKNOWN as i32;

  // --- Generators & Converter-Generators (10) ---
  if (eqUpper(namePtr, s, n, "GENCLS" as u8*, 6)) return DyrModelKind.GENCLS as i32;
  if (eqUpper(namePtr, s, n, "GENROU" as u8*, 6) || eqUpper(namePtr, s, n, "GENROUU1" as u8*, 8)) return DyrModelKind.GENROU as i32;
  if (eqUpper(namePtr, s, n, "GENROE" as u8*, 6)) return DyrModelKind.GENROE as i32;
  if (eqUpper(namePtr, s, n, "GENSAL" as u8*, 6)) return DyrModelKind.GENSAL as i32;
  if (eqUpper(namePtr, s, n, "GENSAE" as u8*, 6)) return DyrModelKind.GENSAE as i32;
  if (eqUpper(namePtr, s, n, "GENTPJ" as u8*, 6) || eqUpper(namePtr, s, n, "GENTPJ1" as u8*, 7) || eqUpper(namePtr, s, n, "GENTPJU1" as u8*, 8)) return DyrModelKind.GENTPJ as i32;
  if (eqUpper(namePtr, s, n, "WT1G" as u8*, 4) || eqUpper(namePtr, s, n, "WT1G1" as u8*, 5)) return DyrModelKind.WT1G as i32;
  if (eqUpper(namePtr, s, n, "WT2G" as u8*, 4) || eqUpper(namePtr, s, n, "WT2G1" as u8*, 5)) return DyrModelKind.WT2G as i32;
  if (eqUpper(namePtr, s, n, "WT4G1" as u8*, 5) || eqUpper(namePtr, s, n, "WT4G2" as u8*, 5) || eqUpper(namePtr, s, n, "WT4GU1" as u8*, 6)) return DyrModelKind.WT4G1 as i32;
  if (eqUpper(namePtr, s, n, "PVGU1" as u8*, 5)) return DyrModelKind.PVGU1 as i32;

  // --- Exciters & Limiters (15) ---
  if (eqUpper(namePtr, s, n, "IEEET1" as u8*, 6) || eqUpper(namePtr, s, n, "DC1C" as u8*, 4) || eqUpper(namePtr, s, n, "EXDC1" as u8*, 5)) return DyrModelKind.IEEET1 as i32;
  if (eqUpper(namePtr, s, n, "IEEEX1" as u8*, 6) || eqUpper(namePtr, s, n, "ESDC1A" as u8*, 6) || eqUpper(namePtr, s, n, "ESDC2A" as u8*, 6) || eqUpper(namePtr, s, n, "EXDC2" as u8*, 5)) return DyrModelKind.IEEEX1 as i32;
  if (eqUpper(namePtr, s, n, "ESAC1A" as u8*, 6) || eqUpper(namePtr, s, n, "EXAC1" as u8*, 5) || eqUpper(namePtr, s, n, "EXAC1A" as u8*, 6) || eqUpper(namePtr, s, n, "AC1C" as u8*, 4)) return DyrModelKind.ESAC1A as i32;
  if (eqUpper(namePtr, s, n, "ESAC2A" as u8*, 6) || eqUpper(namePtr, s, n, "EXAC2" as u8*, 5) || eqUpper(namePtr, s, n, "AC2C" as u8*, 4)) return DyrModelKind.ESAC2A as i32;
  if (eqUpper(namePtr, s, n, "ESAC3A" as u8*, 6) || eqUpper(namePtr, s, n, "EXAC3" as u8*, 5) || eqUpper(namePtr, s, n, "AC3C" as u8*, 4) || eqUpper(namePtr, s, n, "ESAC5A" as u8*, 6) || eqUpper(namePtr, s, n, "ESAC6A" as u8*, 6)) return DyrModelKind.ESAC3A as i32;
  if (eqUpper(namePtr, s, n, "ESAC4A" as u8*, 6) || eqUpper(namePtr, s, n, "EXAC4" as u8*, 5) || eqUpper(namePtr, s, n, "AC4C" as u8*, 4)) return DyrModelKind.ESAC4A as i32;
  if (eqUpper(namePtr, s, n, "ESAC8B" as u8*, 6) || eqUpper(namePtr, s, n, "AC8B" as u8*, 4) || eqUpper(namePtr, s, n, "AC7B" as u8*, 4) || eqUpper(namePtr, s, n, "ESAC10A" as u8*, 7)) return DyrModelKind.ESAC8B as i32;
  if (eqUpper(namePtr, s, n, "EXST1" as u8*, 5) || eqUpper(namePtr, s, n, "IEEET4" as u8*, 6) || eqUpper(namePtr, s, n, "IEEET5" as u8*, 6)) return DyrModelKind.EXST1 as i32;
  if (eqUpper(namePtr, s, n, "ESST1A" as u8*, 6) || eqUpper(namePtr, s, n, "ST1C" as u8*, 4) || eqUpper(namePtr, s, n, "ESST2A" as u8*, 6) || eqUpper(namePtr, s, n, "ESST3A" as u8*, 6)) return DyrModelKind.ESST1A as i32;
  if (eqUpper(namePtr, s, n, "ESST4B" as u8*, 6) || eqUpper(namePtr, s, n, "ST4B" as u8*, 4) || eqUpper(namePtr, s, n, "ST4C" as u8*, 4) || eqUpper(namePtr, s, n, "ESST5B" as u8*, 6)) return DyrModelKind.ESST4B as i32;
  if (eqUpper(namePtr, s, n, "SEXS" as u8*, 4) || eqUpper(namePtr, s, n, "SEXSG" as u8*, 5)) return DyrModelKind.SEXS as i32;
  if (eqUpper(namePtr, s, n, "SCRX" as u8*, 4)) return DyrModelKind.SCRX as i32;
  if (eqUpper(namePtr, s, n, "MAXEX1" as u8*, 6) || eqUpper(namePtr, s, n, "MAXEX2" as u8*, 6) || eqUpper(namePtr, s, n, "OEL1" as u8*, 4)) return DyrModelKind.MAXEX1 as i32;
  if (eqUpper(namePtr, s, n, "UEL1" as u8*, 4) || eqUpper(namePtr, s, n, "UEL2" as u8*, 4) || eqUpper(namePtr, s, n, "MNLEX1" as u8*, 6)) return DyrModelKind.UEL1 as i32;
  if (eqUpper(namePtr, s, n, "VHZL1" as u8*, 5)) return DyrModelKind.VHZL1 as i32;

  // --- Governors (10) ---
  if (eqUpper(namePtr, s, n, "TGOV1" as u8*, 5) || eqUpper(namePtr, s, n, "TGOV1D" as u8*, 6) || eqUpper(namePtr, s, n, "TGOV1DU" as u8*, 7)) return DyrModelKind.TGOV1 as i32;
  if (eqUpper(namePtr, s, n, "TGOV2" as u8*, 5) || eqUpper(namePtr, s, n, "TGOV3" as u8*, 5) || eqUpper(namePtr, s, n, "TGOV5" as u8*, 5) || eqUpper(namePtr, s, n, "STEAM1" as u8*, 6)) return DyrModelKind.TGOV2 as i32;
  if (eqUpper(namePtr, s, n, "IEEEG1" as u8*, 6) || eqUpper(namePtr, s, n, "IEEEG2" as u8*, 6) || eqUpper(namePtr, s, n, "CRCMGV" as u8*, 6)) return DyrModelKind.IEEEG1 as i32;
  if (eqUpper(namePtr, s, n, "IEESGO" as u8*, 6) || eqUpper(namePtr, s, n, "WSIEG1" as u8*, 6) || eqUpper(namePtr, s, n, "WEHGOV" as u8*, 6)) return DyrModelKind.IEESGO as i32;
  if (eqUpper(namePtr, s, n, "GAST" as u8*, 4) || eqUpper(namePtr, s, n, "GAST2A" as u8*, 6) || eqUpper(namePtr, s, n, "GASTWD" as u8*, 6)) return DyrModelKind.GAST as i32;
  if (eqUpper(namePtr, s, n, "HYGOV" as u8*, 5) || eqUpper(namePtr, s, n, "HYGOV2" as u8*, 6) || eqUpper(namePtr, s, n, "IEEEG3" as u8*, 6) || eqUpper(namePtr, s, n, "WSHYGP" as u8*, 6)) return DyrModelKind.HYGOV as i32;
  if (eqUpper(namePtr, s, n, "PIDGOV" as u8*, 6) || eqUpper(namePtr, s, n, "WPID" as u8*, 4) || eqUpper(namePtr, s, n, "WPIDHY" as u8*, 6) || eqUpper(namePtr, s, n, "HYGOVR" as u8*, 6)) return DyrModelKind.PIDGOV as i32;
  if (eqUpper(namePtr, s, n, "GGOV1" as u8*, 5) || eqUpper(namePtr, s, n, "GGOV1DU" as u8*, 7) || eqUpper(namePtr, s, n, "GGOV3" as u8*, 5) || eqUpper(namePtr, s, n, "CCGOV1" as u8*, 6)) return DyrModelKind.GGOV1 as i32;
  if (eqUpper(namePtr, s, n, "LCFB1" as u8*, 5) || eqUpper(namePtr, s, n, "TMECH1" as u8*, 6) || eqUpper(namePtr, s, n, "CFB1" as u8*, 4)) return DyrModelKind.LCFB1 as i32;
  if (eqUpper(namePtr, s, n, "DEGOV1" as u8*, 6) || eqUpper(namePtr, s, n, "DEGOV" as u8*, 5) || eqUpper(namePtr, s, n, "DIESEL1" as u8*, 7)) return DyrModelKind.DEGOV1 as i32;

  // --- Stabilizers (5) ---
  if (eqUpper(namePtr, s, n, "IEEEST" as u8*, 6) || eqUpper(namePtr, s, n, "PSS1A" as u8*, 5) || eqUpper(namePtr, s, n, "PSS1C" as u8*, 5)) return DyrModelKind.IEEEST as i32;
  if (eqUpper(namePtr, s, n, "STAB1" as u8*, 5)) return DyrModelKind.STAB1 as i32;
  if (eqUpper(namePtr, s, n, "PSS2A" as u8*, 5) || eqUpper(namePtr, s, n, "PSS2AU1" as u8*, 7)) return DyrModelKind.PSS2A as i32;
  if (eqUpper(namePtr, s, n, "PSS2B" as u8*, 5) || eqUpper(namePtr, s, n, "PSS2BU1" as u8*, 7) || eqUpper(namePtr, s, n, "PSS2C" as u8*, 5)) return DyrModelKind.PSS2B as i32;
  if (eqUpper(namePtr, s, n, "PSS4B" as u8*, 5) || eqUpper(namePtr, s, n, "PSS4C" as u8*, 5)) return DyrModelKind.PSS4B as i32;

  // --- IBRs (9) ---
  if (eqUpper(namePtr, s, n, "REGC_A" as u8*, 6) || eqUpper(namePtr, s, n, "REGCA1" as u8*, 6) || eqUpper(namePtr, s, n, "REGCAU1" as u8*, 7)) return DyrModelKind.REGC_A as i32;
  if (eqUpper(namePtr, s, n, "REGC_B" as u8*, 6) || eqUpper(namePtr, s, n, "REGCB1" as u8*, 6) || eqUpper(namePtr, s, n, "REGCBU1" as u8*, 7)) return DyrModelKind.REGC_B as i32;
  if (eqUpper(namePtr, s, n, "REEC_A" as u8*, 6) || eqUpper(namePtr, s, n, "REECA1" as u8*, 6) || eqUpper(namePtr, s, n, "REECAU1" as u8*, 7)) return DyrModelKind.REEC_A as i32;
  if (eqUpper(namePtr, s, n, "REEC_C" as u8*, 6) || eqUpper(namePtr, s, n, "REECC1" as u8*, 6) || eqUpper(namePtr, s, n, "REECCU1" as u8*, 7)) return DyrModelKind.REEC_C as i32;
  if (eqUpper(namePtr, s, n, "REEC_D" as u8*, 6) || eqUpper(namePtr, s, n, "REECD1" as u8*, 6) || eqUpper(namePtr, s, n, "REECDU1" as u8*, 7)) return DyrModelKind.REEC_D as i32;
  if (eqUpper(namePtr, s, n, "REPC_A" as u8*, 6) || eqUpper(namePtr, s, n, "REPCA1" as u8*, 6) || eqUpper(namePtr, s, n, "REPCAU1" as u8*, 7)) return DyrModelKind.REPC_A as i32;
  if (eqUpper(namePtr, s, n, "REPC_B" as u8*, 6) || eqUpper(namePtr, s, n, "REPCB1" as u8*, 6) || eqUpper(namePtr, s, n, "REPC_C" as u8*, 6) || eqUpper(namePtr, s, n, "PLNTBU1" as u8*, 7)) return DyrModelKind.REPC_B as i32;
  if (eqUpper(namePtr, s, n, "DER_A" as u8*, 5) || eqUpper(namePtr, s, n, "DERA1" as u8*, 5) || eqUpper(namePtr, s, n, "DERAU1" as u8*, 6)) return DyrModelKind.DER_A as i32;
  if (eqUpper(namePtr, s, n, "REGFM_A1" as u8*, 8) || eqUpper(namePtr, s, n, "WECCGFM" as u8*, 7) || eqUpper(namePtr, s, n, "GFM_DROOP" as u8*, 9) || eqUpper(namePtr, s, n, "GFM_VSM" as u8*, 7)) return DyrModelKind.REGFM_A1 as i32;

  // --- Dynamic Loads (4) ---
  if (eqUpper(namePtr, s, n, "CLOD" as u8*, 4) || eqUpper(namePtr, s, n, "CLODBL" as u8*, 6) || eqUpper(namePtr, s, n, "CLODAL" as u8*, 6) || eqUpper(namePtr, s, n, "CLODZL" as u8*, 6) || eqUpper(namePtr, s, n, "CLODOW" as u8*, 6)) return DyrModelKind.CLOD as i32;
  if (eqUpper(namePtr, s, n, "CIM5" as u8*, 4) || eqUpper(namePtr, s, n, "CIM5BL" as u8*, 6) || eqUpper(namePtr, s, n, "CIM5AL" as u8*, 6) || eqUpper(namePtr, s, n, "CIM6BL" as u8*, 6)) return DyrModelKind.CIM5 as i32;
  if (eqUpper(namePtr, s, n, "IEEEL" as u8*, 5) || eqUpper(namePtr, s, n, "IEELBL" as u8*, 6) || eqUpper(namePtr, s, n, "IEELAL" as u8*, 6) || eqUpper(namePtr, s, n, "IEELZL" as u8*, 6)) return DyrModelKind.IEEEL as i32;
  if (eqUpper(namePtr, s, n, "LD1PAC" as u8*, 6) || eqUpper(namePtr, s, n, "LD1PACU1" as u8*, 8)) return DyrModelKind.LD1PAC as i32;

  // --- HVDC, FACTS, Relays, Measurement (9) ---
  if (eqUpper(namePtr, s, n, "CSVGN1" as u8*, 6) || eqUpper(namePtr, s, n, "CSVGN3" as u8*, 6) || eqUpper(namePtr, s, n, "CSVGN4" as u8*, 6) || eqUpper(namePtr, s, n, "CSVGN5" as u8*, 6) || eqUpper(namePtr, s, n, "CSVGN6" as u8*, 6)) return DyrModelKind.CSVGN1 as i32;
  if (eqUpper(namePtr, s, n, "SVSMO1" as u8*, 6) || eqUpper(namePtr, s, n, "SVSMO2" as u8*, 6) || eqUpper(namePtr, s, n, "SWSHNT" as u8*, 6)) return DyrModelKind.SVSMO1 as i32;
  if (eqUpper(namePtr, s, n, "SVSMO3" as u8*, 6) || eqUpper(namePtr, s, n, "STATCOM1" as u8*, 8)) return DyrModelKind.SVSMO3 as i32;
  if (eqUpper(namePtr, s, n, "CDC4T" as u8*, 5) || eqUpper(namePtr, s, n, "CDC6T" as u8*, 5) || eqUpper(namePtr, s, n, "CDC7T" as u8*, 5)) return DyrModelKind.CDC4T as i32;
  if (eqUpper(namePtr, s, n, "VSC_DC" as u8*, 6) || eqUpper(namePtr, s, n, "VSCDCT" as u8*, 6) || eqUpper(namePtr, s, n, "VSC2DC" as u8*, 6) || eqUpper(namePtr, s, n, "HVDC_VSC" as u8*, 8)) return DyrModelKind.VSC_DC as i32;
  if (eqUpper(namePtr, s, n, "FRQTPAT" as u8*, 7) || eqUpper(namePtr, s, n, "FRQTPAU" as u8*, 7) || eqUpper(namePtr, s, n, "GP1" as u8*, 3)) return DyrModelKind.FRQTPAT as i32;
  if (eqUpper(namePtr, s, n, "VTGTPAT" as u8*, 7) || eqUpper(namePtr, s, n, "VTGTPAU" as u8*, 7) || eqUpper(namePtr, s, n, "VTGDCAT" as u8*, 7) || eqUpper(namePtr, s, n, "GP2" as u8*, 3)) return DyrModelKind.VTGTPAT as i32;
  if (eqUpper(namePtr, s, n, "DISTRL" as u8*, 6) || eqUpper(namePtr, s, n, "DIST1" as u8*, 5) || eqUpper(namePtr, s, n, "TIOCR1" as u8*, 6)) return DyrModelKind.DISTRL as i32;
  if (eqUpper(namePtr, s, n, "BUSFRQ" as u8*, 6) || eqUpper(namePtr, s, n, "SBUS" as u8*, 4) || eqUpper(namePtr, s, n, "PMU_MEAS" as u8*, 8)) return DyrModelKind.BUSFRQ as i32;

  return DyrModelKind.UNKNOWN as i32;
}

export function dyrModelBankNew(capacity: i32): DyrModelBank {
  let cap: i32 = capacity if capacity > 0 else 64;
  let bank: DyrModelBank = 0 as DyrModelBank;
  unsafe {
    bank = alloc(sizeof(DyrModelBank)) as DyrModelBank;
    bank.count = 0;
    bank.capacity = cap;
    let cu: usize = cap as usize;
    bank.busNum = alloc(cu * 4usize) as i32*;
    bank.kind = alloc(cu * 4usize) as i32*;
    bank.family = alloc(cu * 4usize) as i32*;
    bank.paramCount = alloc(cu * 4usize) as i32*;
    bank.paramsPtr = alloc(cu * sizeof(usize)) as usize*;
    bank.statesPtr = alloc(cu * sizeof(usize)) as usize*;
    bank.outVal = alloc(cu * 8usize) as f64*;
    bank.active = alloc(cu * 4usize) as i32*;
  }
  return bank;
}

function growBank(bank: DyrModelBank): void {
  let oldCap: i32 = bank.capacity;
  let newCap: i32 = oldCap * 2 if oldCap > 0 else 64;
  let ncu: usize = newCap as usize;
  unsafe {
    let nBus = alloc(ncu * 4usize) as i32*;
    let nKind = alloc(ncu * 4usize) as i32*;
    let nFam = alloc(ncu * 4usize) as i32*;
    let nPc = alloc(ncu * 4usize) as i32*;
    let nPp = alloc(ncu * sizeof(usize)) as usize*;
    let nSp = alloc(ncu * sizeof(usize)) as usize*;
    let nOut = alloc(ncu * 8usize) as f64*;
    let nAct = alloc(ncu * 4usize) as i32*;
    for (let i: i32 = 0; i < bank.count; i += 1) {
      nBus[i] = bank.busNum[i];
      nKind[i] = bank.kind[i];
      nFam[i] = bank.family[i];
      nPc[i] = bank.paramCount[i];
      nPp[i] = bank.paramsPtr[i];
      nSp[i] = bank.statesPtr[i];
      nOut[i] = bank.outVal[i];
      nAct[i] = bank.active[i];
    }
    bank.busNum = nBus;
    bank.kind = nKind;
    bank.family = nFam;
    bank.paramCount = nPc;
    bank.paramsPtr = nPp;
    bank.statesPtr = nSp;
    bank.outVal = nOut;
    bank.active = nAct;
    bank.capacity = newCap;
  }
}

export function dyrBankAddRecord(
  bank: DyrModelBank,
  busNum: i32,
  kind: i32,
  paramCount: i32,
  paramsIn: f64*
): i32 {
  if ((bank as usize) == 0 || kind <= 0) return -1;
  if (bank.count >= bank.capacity) {
    growBank(bank);
  }
  let idx: i32 = bank.count;
  let pCap: i32 = paramCount if paramCount > DYR_MAX_PARAMS else DYR_MAX_PARAMS;
  unsafe {
    let pArr = alloc((pCap as usize) * 8usize) as f64*;
    let sArr = alloc((DYR_MAX_STATES as usize) * 8usize) as f64*;
    for (let i: i32 = 0; i < pCap; i += 1) {
      pArr[i] = paramsIn[i] if (i < paramCount && (paramsIn as usize) != 0) else 0.0;
    }
    for (let j: i32 = 0; j < DYR_MAX_STATES; j += 1) {
      sArr[j] = 0.0;
    }
    bank.busNum[idx] = busNum;
    bank.kind[idx] = kind;
    bank.family[idx] = dyrModelKindFamily(kind);
    bank.paramCount[idx] = paramCount;
    bank.paramsPtr[idx] = pArr as usize;
    bank.statesPtr[idx] = sArr as usize;
    bank.outVal[idx] = 0.0;
    bank.active[idx] = 1;
    bank.count = idx + 1;
  }
  return idx;
}

export function dyrBankCountByFamily(bank: DyrModelBank, family: i32): i32 {
  if ((bank as usize) == 0) return 0;
  let cnt: i32 = 0;
  unsafe {
    for (let i: i32 = 0; i < bank.count; i += 1) {
      if (bank.active[i] != 0 && bank.family[i] == family) cnt += 1;
    }
  }
  return cnt;
}

export function dyrBankInitAll(bank: DyrModelBank): void {
  if ((bank as usize) == 0) return;
  let v0: f64 = 1.0;
  let p0: f64 = 0.8;
  let q0: f64 = 0.1;

  unsafe {
    // Pass 1: Initialize Generators first so efd0 is available for Exciters
    for (let i: i32 = 0; i < bank.count; i += 1) {
      if (bank.active[i] == 0) continue;
      let k: i32 = bank.kind[i];
      let pc: i32 = bank.paramCount[i];
      let pArr = bank.paramsPtr[i] as f64*;
      let sArr = bank.statesPtr[i] as f64*;
      if (k >= 1 && k <= 6) {
        bank.outVal[i] = dyrSyncGenInitKernel(k, pc, pArr, sArr, v0, p0, q0);
      } else if (k == 7 || k == 8) {
        bank.outVal[i] = dyrWindIndInitKernel(k, pc, pArr, sArr, v0, p0);
      } else if (k == 9 || k == 10) {
        bank.outVal[i] = dyrConvGenInitKernel(pc, pArr, sArr, v0, p0, q0);
      }
    }

    // Pass 2: Initialize all remaining families
    for (let i: i32 = 0; i < bank.count; i += 1) {
      if (bank.active[i] == 0) continue;
      let k: i32 = bank.kind[i];
      let pc: i32 = bank.paramCount[i];
      let pArr = bank.paramsPtr[i] as f64*;
      let sArr = bank.statesPtr[i] as f64*;
      if (k >= 11 && k <= 25) {
        let efd0: f64 = 1.4;
        if (bank.count <= 256) {
          let bNum: i32 = bank.busNum[i];
          for (let g: i32 = 0; g < bank.count; g += 1) {
            if (bank.active[g] != 0 && bank.busNum[g] == bNum && bank.kind[g] >= 1 && bank.kind[g] <= 6) {
              let gStates = bank.statesPtr[g] as f64*;
              efd0 = gStates[7];
              break;
            }
          }
        }
        bank.outVal[i] = dyrExciterInitKernel(k, pc, pArr, sArr, v0, efd0);
      } else if (k >= 26 && k <= 35) {
        bank.outVal[i] = dyrGovernorInitKernel(k, pc, pArr, sArr, p0);
      } else if (k >= 36 && k <= 40) {
        bank.outVal[i] = dyrStabilizerInitKernel(sArr, p0);
      } else if (k >= 41 && k <= 49) {
        bank.outVal[i] = dyrIbrInitKernel(k, pc, pArr, sArr, v0, p0, q0);
      } else if (k >= 50 && k <= 53) {
        bank.outVal[i] = dyrLoadInitKernel(k, sArr, v0, 0.5, 0.15);
      } else if (k >= 54 && k <= 62) {
        bank.outVal[i] = dyrFactsHvdcRelayInitKernel(k, sArr, v0);
      }
    }
  }
}

function findBusOutVal(bank: DyrModelBank, busNum: i32, fam: i32, fallback: f64): f64 {
  if (bank.count > 256) return fallback;
  unsafe {
    for (let i: i32 = 0; i < bank.count; i += 1) {
      if (bank.active[i] != 0 && bank.busNum[i] == busNum && bank.family[i] == fam) {
        return bank.outVal[i];
      }
    }
  }
  return fallback;
}

function findBusGenOmega(bank: DyrModelBank, busNum: i32, fallback: f64): f64 {
  if (bank.count > 256) return fallback;
  unsafe {
    for (let i: i32 = 0; i < bank.count; i += 1) {
      if (bank.active[i] != 0 && bank.busNum[i] == busNum && bank.kind[i] >= 1 && bank.kind[i] <= 8) {
        let gStates = bank.statesPtr[i] as f64*;
        return gStates[1];
      }
    }
  }
  return fallback;
}

export function dyrBankStepAll(bank: DyrModelBank, dt: f64, vBusMag: f64, omegaBus: f64): void {
  if ((bank as usize) == 0 || dt <= 0.0) return;

  unsafe {
    // Step 1: Measurement (BUSFRQ) & Stabilizers & Limiters
    for (let i: i32 = 0; i < bank.count; i += 1) {
      if (bank.active[i] == 0) continue;
      let k: i32 = bank.kind[i];
      let bNum: i32 = bank.busNum[i];
      let pc: i32 = bank.paramCount[i];
      let pArr = bank.paramsPtr[i] as f64*;
      let sArr = bank.statesPtr[i] as f64*;
      if (k == 62) {
        bank.outVal[i] = dyrFactsHvdcRelayStepKernel(k, pc, pArr, sArr, dt, vBusMag, omegaBus);
      } else if (k >= 36 && k <= 40) {
        let wGen: f64 = findBusGenOmega(bank, bNum, omegaBus);
        let peGen: f64 = findBusOutVal(bank, bNum, DyrModelFamily.Generator as i32, 0.8);
        bank.outVal[i] = dyrStabilizerStepKernel(k, pc, pArr, sArr, dt, wGen, peGen);
      } else if (k >= 23 && k <= 25) {
        let efdCur: f64 = findBusOutVal(bank, bNum, DyrModelFamily.Exciter as i32, 1.4);
        bank.outVal[i] = dyrExciterStepKernel(k, pc, pArr, sArr, dt, vBusMag, omegaBus, 0.0, efdCur, 0.1);
      }
    }

    // Step 2: Exciters & Governors
    for (let i: i32 = 0; i < bank.count; i += 1) {
      if (bank.active[i] == 0) continue;
      let k: i32 = bank.kind[i];
      let bNum: i32 = bank.busNum[i];
      let pc: i32 = bank.paramCount[i];
      let pArr = bank.paramsPtr[i] as f64*;
      let sArr = bank.statesPtr[i] as f64*;
      if (k >= 11 && k <= 22) {
        let vsPss: f64 = findBusOutVal(bank, bNum, DyrModelFamily.Stabilizer as i32, 0.0);
        let limBias: f64 = findBusOutVal(bank, bNum, DyrModelFamily.Limiter as i32, 0.0);
        bank.outVal[i] = dyrExciterStepKernel(k, pc, pArr, sArr, dt, vBusMag, omegaBus, vsPss + limBias, sArr[4], 0.1);
      } else if (k >= 26 && k <= 35) {
        let wGen: f64 = findBusGenOmega(bank, bNum, omegaBus);
        bank.outVal[i] = dyrGovernorStepKernel(k, pc, pArr, sArr, dt, wGen);
      }
    }

    // Step 3: Generators, IBRs, Dynamic Loads, FACTS, HVDC, Relays
    for (let i: i32 = 0; i < bank.count; i += 1) {
      if (bank.active[i] == 0) continue;
      let k: i32 = bank.kind[i];
      let bNum: i32 = bank.busNum[i];
      let pc: i32 = bank.paramCount[i];
      let pArr = bank.paramsPtr[i] as f64*;
      let sArr = bank.statesPtr[i] as f64*;
      if (k >= 1 && k <= 6) {
        let pm: f64 = findBusOutVal(bank, bNum, DyrModelFamily.Governor as i32, 0.8);
        let efd: f64 = findBusOutVal(bank, bNum, DyrModelFamily.Exciter as i32, sArr[7]);
        bank.outVal[i] = dyrSyncGenStepKernel(k, pc, pArr, sArr, dt, vBusMag, pm, efd);
      } else if (k == 7 || k == 8) {
        let pm: f64 = findBusOutVal(bank, bNum, DyrModelFamily.Governor as i32, 0.8);
        bank.outVal[i] = dyrWindIndStepKernel(k, pc, pArr, sArr, dt, vBusMag, pm);
      } else if (k == 9 || k == 10) {
        bank.outVal[i] = dyrConvGenStepKernel(pc, pArr, sArr, dt, vBusMag);
      } else if (k >= 41 && k <= 49) {
        bank.outVal[i] = dyrIbrStepKernel(k, pc, pArr, sArr, dt, vBusMag, omegaBus);
      } else if (k >= 50 && k <= 53) {
        bank.outVal[i] = dyrLoadStepKernel(k, pc, pArr, sArr, dt, vBusMag, omegaBus);
      } else if (k >= 54 && k <= 61) {
        bank.outVal[i] = dyrFactsHvdcRelayStepKernel(k, pc, pArr, sArr, dt, vBusMag, omegaBus);
      }
    }
  }
}
