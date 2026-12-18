// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC PSS/E Dynamic Model Registry & Multi-Family Bank Dispatcher (62 Canonical Models + Aliases).

import { ScratchPool } from "../../../alloc/scratch-pool";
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
  Measurement = 11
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
  BUSFRQ = 62
}

export struct DyrModelRecord {
  busNum: i32;
  kind: i32;
  family: i32;
  paramCount: i32;
  params: ptr<f64>;
  states: ptr<f64>;
  outVal: f64;
  active: i32;
}

export struct DyrModelBank {
  count: i32;
  capacity: i32;
  records: ptr<DyrModelRecord>;
  pool: ptr<ScratchPool>;
}

@no_gc
function recPtr(records: ptr<DyrModelRecord>, idx: i32): ptr<DyrModelRecord> {
  return ((records as usize) + ((idx * (sizeof(DyrModelRecord) as i32)) as usize)) as ptr<DyrModelRecord>;
}

@no_gc
function eqUpper(namePtr: usize, start: i32, len: i32, lit: ptr<u8>, litLen: i32): bool {
  if (len != litLen) return false;
  for (let i: i32 = 0; i < litLen; i += 1) {
    let a: u8 = load<u8>(namePtr + ((start + i) as usize));
    let b: u8 = load<u8>((lit as usize) + (i as usize));
    if (a >= 97 && a <= 122) a -= 32;
    if (b >= 97 && b <= 122) b -= 32;
    if (a != b) return false;
  }
  return true;
}

@no_gc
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

@no_gc
export function dyrResolveModelKind(namePtr: usize, nameLen: i32): i32 {
  if (namePtr == 0 || nameLen <= 0) return DyrModelKind.UNKNOWN as i32;
  let s: i32 = 0;
  let e: i32 = nameLen;
  while (s < e) {
    let c: u8 = load<u8>(namePtr + (s as usize));
    if (c == 32 || c == 9 || c == 39 || c == 34 || c == 13 || c == 10) s += 1;
    else break;
  }
  while (e > s) {
    let c: u8 = load<u8>(namePtr + ((e - 1) as usize));
    if (c == 32 || c == 9 || c == 39 || c == 34 || c == 13 || c == 10) e -= 1;
    else break;
  }
  let n: i32 = e - s;
  if (n <= 0) return DyrModelKind.UNKNOWN as i32;

  // --- Generators & Converter-Generators (10) ---
  if (eqUpper(namePtr, s, n, "GENCLS" as ptr<u8>, 6)) return DyrModelKind.GENCLS as i32;
  if (eqUpper(namePtr, s, n, "GENROU" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "GENROUU1" as ptr<u8>, 8)) return DyrModelKind.GENROU as i32;
  if (eqUpper(namePtr, s, n, "GENROE" as ptr<u8>, 6)) return DyrModelKind.GENROE as i32;
  if (eqUpper(namePtr, s, n, "GENSAL" as ptr<u8>, 6)) return DyrModelKind.GENSAL as i32;
  if (eqUpper(namePtr, s, n, "GENSAE" as ptr<u8>, 6)) return DyrModelKind.GENSAE as i32;
  if (eqUpper(namePtr, s, n, "GENTPJ" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "GENTPJ1" as ptr<u8>, 7) || eqUpper(namePtr, s, n, "GENTPJU1" as ptr<u8>, 8)) return DyrModelKind.GENTPJ as i32;
  if (eqUpper(namePtr, s, n, "WT1G" as ptr<u8>, 4) || eqUpper(namePtr, s, n, "WT1G1" as ptr<u8>, 5)) return DyrModelKind.WT1G as i32;
  if (eqUpper(namePtr, s, n, "WT2G" as ptr<u8>, 4) || eqUpper(namePtr, s, n, "WT2G1" as ptr<u8>, 5)) return DyrModelKind.WT2G as i32;
  if (eqUpper(namePtr, s, n, "WT4G1" as ptr<u8>, 5) || eqUpper(namePtr, s, n, "WT4G2" as ptr<u8>, 5) || eqUpper(namePtr, s, n, "WT4GU1" as ptr<u8>, 6)) return DyrModelKind.WT4G1 as i32;
  if (eqUpper(namePtr, s, n, "PVGU1" as ptr<u8>, 5)) return DyrModelKind.PVGU1 as i32;

  // --- Exciters & Limiters (15) ---
  if (eqUpper(namePtr, s, n, "IEEET1" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "DC1C" as ptr<u8>, 4) || eqUpper(namePtr, s, n, "EXDC1" as ptr<u8>, 5)) return DyrModelKind.IEEET1 as i32;
  if (eqUpper(namePtr, s, n, "IEEEX1" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "ESDC1A" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "ESDC2A" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "EXDC2" as ptr<u8>, 5)) return DyrModelKind.IEEEX1 as i32;
  if (eqUpper(namePtr, s, n, "ESAC1A" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "EXAC1" as ptr<u8>, 5) || eqUpper(namePtr, s, n, "EXAC1A" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "AC1C" as ptr<u8>, 4)) return DyrModelKind.ESAC1A as i32;
  if (eqUpper(namePtr, s, n, "ESAC2A" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "EXAC2" as ptr<u8>, 5) || eqUpper(namePtr, s, n, "AC2C" as ptr<u8>, 4)) return DyrModelKind.ESAC2A as i32;
  if (eqUpper(namePtr, s, n, "ESAC3A" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "EXAC3" as ptr<u8>, 5) || eqUpper(namePtr, s, n, "AC3C" as ptr<u8>, 4) || eqUpper(namePtr, s, n, "ESAC5A" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "ESAC6A" as ptr<u8>, 6)) return DyrModelKind.ESAC3A as i32;
  if (eqUpper(namePtr, s, n, "ESAC4A" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "EXAC4" as ptr<u8>, 5) || eqUpper(namePtr, s, n, "AC4C" as ptr<u8>, 4)) return DyrModelKind.ESAC4A as i32;
  if (eqUpper(namePtr, s, n, "ESAC8B" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "AC8B" as ptr<u8>, 4) || eqUpper(namePtr, s, n, "AC7B" as ptr<u8>, 4) || eqUpper(namePtr, s, n, "ESAC10A" as ptr<u8>, 7)) return DyrModelKind.ESAC8B as i32;
  if (eqUpper(namePtr, s, n, "EXST1" as ptr<u8>, 5) || eqUpper(namePtr, s, n, "IEEET4" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "IEEET5" as ptr<u8>, 6)) return DyrModelKind.EXST1 as i32;
  if (eqUpper(namePtr, s, n, "ESST1A" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "ST1C" as ptr<u8>, 4) || eqUpper(namePtr, s, n, "ESST2A" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "ESST3A" as ptr<u8>, 6)) return DyrModelKind.ESST1A as i32;
  if (eqUpper(namePtr, s, n, "ESST4B" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "ST4B" as ptr<u8>, 4) || eqUpper(namePtr, s, n, "ST4C" as ptr<u8>, 4) || eqUpper(namePtr, s, n, "ESST5B" as ptr<u8>, 6)) return DyrModelKind.ESST4B as i32;
  if (eqUpper(namePtr, s, n, "SEXS" as ptr<u8>, 4) || eqUpper(namePtr, s, n, "SEXSG" as ptr<u8>, 5)) return DyrModelKind.SEXS as i32;
  if (eqUpper(namePtr, s, n, "SCRX" as ptr<u8>, 4)) return DyrModelKind.SCRX as i32;
  if (eqUpper(namePtr, s, n, "MAXEX1" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "MAXEX2" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "OEL1" as ptr<u8>, 4)) return DyrModelKind.MAXEX1 as i32;
  if (eqUpper(namePtr, s, n, "UEL1" as ptr<u8>, 4) || eqUpper(namePtr, s, n, "UEL2" as ptr<u8>, 4) || eqUpper(namePtr, s, n, "MNLEX1" as ptr<u8>, 6)) return DyrModelKind.UEL1 as i32;
  if (eqUpper(namePtr, s, n, "VHZL1" as ptr<u8>, 5)) return DyrModelKind.VHZL1 as i32;

  // --- Governors (10) ---
  if (eqUpper(namePtr, s, n, "TGOV1" as ptr<u8>, 5) || eqUpper(namePtr, s, n, "TGOV1D" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "TGOV1DU" as ptr<u8>, 7)) return DyrModelKind.TGOV1 as i32;
  if (eqUpper(namePtr, s, n, "TGOV2" as ptr<u8>, 5) || eqUpper(namePtr, s, n, "TGOV3" as ptr<u8>, 5) || eqUpper(namePtr, s, n, "TGOV5" as ptr<u8>, 5) || eqUpper(namePtr, s, n, "STEAM1" as ptr<u8>, 6)) return DyrModelKind.TGOV2 as i32;
  if (eqUpper(namePtr, s, n, "IEEEG1" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "IEEEG2" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "CRCMGV" as ptr<u8>, 6)) return DyrModelKind.IEEEG1 as i32;
  if (eqUpper(namePtr, s, n, "IEESGO" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "WSIEG1" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "WEHGOV" as ptr<u8>, 6)) return DyrModelKind.IEESGO as i32;
  if (eqUpper(namePtr, s, n, "GAST" as ptr<u8>, 4) || eqUpper(namePtr, s, n, "GAST2A" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "GASTWD" as ptr<u8>, 6)) return DyrModelKind.GAST as i32;
  if (eqUpper(namePtr, s, n, "HYGOV" as ptr<u8>, 5) || eqUpper(namePtr, s, n, "HYGOV2" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "IEEEG3" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "WSHYGP" as ptr<u8>, 6)) return DyrModelKind.HYGOV as i32;
  if (eqUpper(namePtr, s, n, "PIDGOV" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "WPID" as ptr<u8>, 4) || eqUpper(namePtr, s, n, "WPIDHY" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "HYGOVR" as ptr<u8>, 6)) return DyrModelKind.PIDGOV as i32;
  if (eqUpper(namePtr, s, n, "GGOV1" as ptr<u8>, 5) || eqUpper(namePtr, s, n, "GGOV1DU" as ptr<u8>, 7) || eqUpper(namePtr, s, n, "GGOV3" as ptr<u8>, 5) || eqUpper(namePtr, s, n, "CCGOV1" as ptr<u8>, 6)) return DyrModelKind.GGOV1 as i32;
  if (eqUpper(namePtr, s, n, "LCFB1" as ptr<u8>, 5) || eqUpper(namePtr, s, n, "TMECH1" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "CFB1" as ptr<u8>, 4)) return DyrModelKind.LCFB1 as i32;
  if (eqUpper(namePtr, s, n, "DEGOV1" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "DEGOV" as ptr<u8>, 5) || eqUpper(namePtr, s, n, "DIESEL1" as ptr<u8>, 7)) return DyrModelKind.DEGOV1 as i32;

  // --- Stabilizers (5) ---
  if (eqUpper(namePtr, s, n, "IEEEST" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "PSS1A" as ptr<u8>, 5) || eqUpper(namePtr, s, n, "PSS1C" as ptr<u8>, 5)) return DyrModelKind.IEEEST as i32;
  if (eqUpper(namePtr, s, n, "STAB1" as ptr<u8>, 5)) return DyrModelKind.STAB1 as i32;
  if (eqUpper(namePtr, s, n, "PSS2A" as ptr<u8>, 5) || eqUpper(namePtr, s, n, "PSS2AU1" as ptr<u8>, 7)) return DyrModelKind.PSS2A as i32;
  if (eqUpper(namePtr, s, n, "PSS2B" as ptr<u8>, 5) || eqUpper(namePtr, s, n, "PSS2BU1" as ptr<u8>, 7) || eqUpper(namePtr, s, n, "PSS2C" as ptr<u8>, 5)) return DyrModelKind.PSS2B as i32;
  if (eqUpper(namePtr, s, n, "PSS4B" as ptr<u8>, 5) || eqUpper(namePtr, s, n, "PSS4C" as ptr<u8>, 5)) return DyrModelKind.PSS4B as i32;

  // --- IBRs (9) ---
  if (eqUpper(namePtr, s, n, "REGC_A" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "REGCA1" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "REGCAU1" as ptr<u8>, 7)) return DyrModelKind.REGC_A as i32;
  if (eqUpper(namePtr, s, n, "REGC_B" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "REGCB1" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "REGCBU1" as ptr<u8>, 7)) return DyrModelKind.REGC_B as i32;
  if (eqUpper(namePtr, s, n, "REEC_A" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "REECA1" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "REECAU1" as ptr<u8>, 7)) return DyrModelKind.REEC_A as i32;
  if (eqUpper(namePtr, s, n, "REEC_C" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "REECC1" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "REECCU1" as ptr<u8>, 7)) return DyrModelKind.REEC_C as i32;
  if (eqUpper(namePtr, s, n, "REEC_D" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "REECD1" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "REECDU1" as ptr<u8>, 7)) return DyrModelKind.REEC_D as i32;
  if (eqUpper(namePtr, s, n, "REPC_A" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "REPCA1" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "REPCAU1" as ptr<u8>, 7)) return DyrModelKind.REPC_A as i32;
  if (eqUpper(namePtr, s, n, "REPC_B" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "REPCB1" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "REPC_C" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "PLNTBU1" as ptr<u8>, 7)) return DyrModelKind.REPC_B as i32;
  if (eqUpper(namePtr, s, n, "DER_A" as ptr<u8>, 5) || eqUpper(namePtr, s, n, "DERA1" as ptr<u8>, 5) || eqUpper(namePtr, s, n, "DERAU1" as ptr<u8>, 6)) return DyrModelKind.DER_A as i32;
  if (eqUpper(namePtr, s, n, "REGFM_A1" as ptr<u8>, 8) || eqUpper(namePtr, s, n, "WECCGFM" as ptr<u8>, 7) || eqUpper(namePtr, s, n, "GFM_DROOP" as ptr<u8>, 9) || eqUpper(namePtr, s, n, "GFM_VSM" as ptr<u8>, 7)) return DyrModelKind.REGFM_A1 as i32;

  // --- Dynamic Loads (4) ---
  if (eqUpper(namePtr, s, n, "CLOD" as ptr<u8>, 4) || eqUpper(namePtr, s, n, "CLODBL" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "CLODAL" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "CLODZL" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "CLODOW" as ptr<u8>, 6)) return DyrModelKind.CLOD as i32;
  if (eqUpper(namePtr, s, n, "CIM5" as ptr<u8>, 4) || eqUpper(namePtr, s, n, "CIM5BL" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "CIM5AL" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "CIM6BL" as ptr<u8>, 6)) return DyrModelKind.CIM5 as i32;
  if (eqUpper(namePtr, s, n, "IEEEL" as ptr<u8>, 5) || eqUpper(namePtr, s, n, "IEELBL" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "IEELAL" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "IEELZL" as ptr<u8>, 6)) return DyrModelKind.IEEEL as i32;
  if (eqUpper(namePtr, s, n, "LD1PAC" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "LD1PACU1" as ptr<u8>, 8)) return DyrModelKind.LD1PAC as i32;

  // --- HVDC, FACTS, Relays, Measurement (9) ---
  if (eqUpper(namePtr, s, n, "CSVGN1" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "CSVGN3" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "CSVGN4" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "CSVGN5" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "CSVGN6" as ptr<u8>, 6)) return DyrModelKind.CSVGN1 as i32;
  if (eqUpper(namePtr, s, n, "SVSMO1" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "SVSMO2" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "SWSHNT" as ptr<u8>, 6)) return DyrModelKind.SVSMO1 as i32;
  if (eqUpper(namePtr, s, n, "SVSMO3" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "STATCOM1" as ptr<u8>, 8)) return DyrModelKind.SVSMO3 as i32;
  if (eqUpper(namePtr, s, n, "CDC4T" as ptr<u8>, 5) || eqUpper(namePtr, s, n, "CDC6T" as ptr<u8>, 5) || eqUpper(namePtr, s, n, "CDC7T" as ptr<u8>, 5)) return DyrModelKind.CDC4T as i32;
  if (eqUpper(namePtr, s, n, "VSC_DC" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "VSCDCT" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "VSC2DC" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "HVDC_VSC" as ptr<u8>, 8)) return DyrModelKind.VSC_DC as i32;
  if (eqUpper(namePtr, s, n, "FRQTPAT" as ptr<u8>, 7) || eqUpper(namePtr, s, n, "FRQTPAU" as ptr<u8>, 7) || eqUpper(namePtr, s, n, "GP1" as ptr<u8>, 3)) return DyrModelKind.FRQTPAT as i32;
  if (eqUpper(namePtr, s, n, "VTGTPAT" as ptr<u8>, 7) || eqUpper(namePtr, s, n, "VTGTPAU" as ptr<u8>, 7) || eqUpper(namePtr, s, n, "VTGDCAT" as ptr<u8>, 7) || eqUpper(namePtr, s, n, "GP2" as ptr<u8>, 3)) return DyrModelKind.VTGTPAT as i32;
  if (eqUpper(namePtr, s, n, "DISTRL" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "DIST1" as ptr<u8>, 5) || eqUpper(namePtr, s, n, "TIOCR1" as ptr<u8>, 6)) return DyrModelKind.DISTRL as i32;
  if (eqUpper(namePtr, s, n, "BUSFRQ" as ptr<u8>, 6) || eqUpper(namePtr, s, n, "SBUS" as ptr<u8>, 4) || eqUpper(namePtr, s, n, "PMU_MEAS" as ptr<u8>, 8)) return DyrModelKind.BUSFRQ as i32;

  return DyrModelKind.UNKNOWN as i32;
}

export function dyrModelBankNew(pool: ptr<ScratchPool>, capacity: i32): ptr<DyrModelBank> {
  let cap: i32 = capacity if capacity > 0 else 64;
  let bank: ptr<DyrModelBank> = pool.allocBytes(sizeof(DyrModelBank) as i32) as ptr<DyrModelBank>;
  bank.count = 0;
  bank.capacity = cap;
  bank.records = pool.allocBytes(cap * (sizeof(DyrModelRecord) as i32)) as ptr<DyrModelRecord>;
  bank.pool = pool;
  return bank;
}

export function dyrBankAddRecord(
  bank: ptr<DyrModelBank>,
  busNum: i32,
  kind: i32,
  paramCount: i32,
  paramsIn: ptr<f64>
): i32 {
  if ((bank as usize) == 0 || kind <= 0) return -1;
  if (bank.count >= bank.capacity) {
    let newCap: i32 = bank.capacity * 2 if bank.capacity > 0 else 64;
    let newRecs: ptr<DyrModelRecord> = bank.pool.allocBytes(newCap * (sizeof(DyrModelRecord) as i32)) as ptr<DyrModelRecord>;
    for (let i: i32 = 0; i < bank.count; i += 1) {
      let srcR: ptr<DyrModelRecord> = recPtr(bank.records, i);
      let dstR: ptr<DyrModelRecord> = recPtr(newRecs, i);
      dstR.busNum = srcR.busNum;
      dstR.kind = srcR.kind;
      dstR.family = srcR.family;
      dstR.paramCount = srcR.paramCount;
      dstR.params = srcR.params;
      dstR.states = srcR.states;
      dstR.outVal = srcR.outVal;
      dstR.active = srcR.active;
    }
    bank.records = newRecs;
    bank.capacity = newCap;
  }

  let idx: i32 = bank.count;
  let rec: ptr<DyrModelRecord> = recPtr(bank.records, idx);
  let pCap: i32 = paramCount if paramCount > DYR_MAX_PARAMS else DYR_MAX_PARAMS;
  let pArr: ptr<f64> = bank.pool.allocF64(pCap);
  let sArr: ptr<f64> = bank.pool.allocF64(DYR_MAX_STATES);
  for (let i: i32 = 0; i < pCap; i += 1) {
    pArr[i] = paramsIn[i] if (i < paramCount && (paramsIn as usize) != 0) else 0.0;
  }
  for (let j: i32 = 0; j < DYR_MAX_STATES; j += 1) {
    sArr[j] = 0.0;
  }

  rec.busNum = busNum;
  rec.kind = kind;
  rec.family = dyrModelKindFamily(kind);
  rec.paramCount = paramCount;
  rec.params = pArr;
  rec.states = sArr;
  rec.outVal = 0.0;
  rec.active = 1;
  bank.count = idx + 1;
  return idx;
}

@no_gc
export function dyrBankCountByFamily(bank: ptr<DyrModelBank>, family: i32): i32 {
  if ((bank as usize) == 0) return 0;
  let cnt: i32 = 0;
  for (let i: i32 = 0; i < bank.count; i += 1) {
    let r: ptr<DyrModelRecord> = recPtr(bank.records, i);
    if (r.active != 0 && r.family == family) cnt += 1;
  }
  return cnt;
}

@no_gc
export function dyrBankInitAll(bank: ptr<DyrModelBank>): void {
  if ((bank as usize) == 0) return;
  let v0: f64 = 1.0;
  let p0: f64 = 0.8;
  let q0: f64 = 0.1;

  // Pass 1: Initialize Generators first so efd0 is available for Exciters
  for (let i: i32 = 0; i < bank.count; i += 1) {
    let r: ptr<DyrModelRecord> = recPtr(bank.records, i);
    if (r.active == 0) continue;
    let k: i32 = r.kind;
    if (k >= 1 && k <= 6) {
      r.outVal = dyrSyncGenInitKernel(k, r.paramCount, r.params, r.states, v0, p0, q0);
    } else if (k == 7 || k == 8) {
      r.outVal = dyrWindIndInitKernel(k, r.paramCount, r.params, r.states, v0, p0);
    } else if (k == 9 || k == 10) {
      r.outVal = dyrConvGenInitKernel(r.paramCount, r.params, r.states, v0, p0, q0);
    }
  }

  // Pass 2: Initialize all remaining families
  for (let i: i32 = 0; i < bank.count; i += 1) {
    let r: ptr<DyrModelRecord> = recPtr(bank.records, i);
    if (r.active == 0) continue;
    let k: i32 = r.kind;
    if (k >= 11 && k <= 25) {
      let efd0: f64 = 1.4;
      if (bank.count <= 256) {
        for (let g: i32 = 0; g < bank.count; g += 1) {
          let rg: ptr<DyrModelRecord> = recPtr(bank.records, g);
          if (rg.active != 0 && rg.busNum == r.busNum && rg.kind >= 1 && rg.kind <= 6) {
            efd0 = rg.states[7];
            break;
          }
        }
      }
      r.outVal = dyrExciterInitKernel(k, r.paramCount, r.params, r.states, v0, efd0);
    } else if (k >= 26 && k <= 35) {
      r.outVal = dyrGovernorInitKernel(k, r.paramCount, r.params, r.states, p0);
    } else if (k >= 36 && k <= 40) {
      r.outVal = dyrStabilizerInitKernel(r.states, p0);
    } else if (k >= 41 && k <= 49) {
      r.outVal = dyrIbrInitKernel(k, r.paramCount, r.params, r.states, v0, p0, q0);
    } else if (k >= 50 && k <= 53) {
      r.outVal = dyrLoadInitKernel(k, r.states, v0, 0.5, 0.15);
    } else if (k >= 54 && k <= 62) {
      r.outVal = dyrFactsHvdcRelayInitKernel(k, r.states, v0);
    }
  }
}

@no_gc
function findBusOutVal(bank: ptr<DyrModelBank>, busNum: i32, fam: i32, fallback: f64): f64 {
  if (bank.count > 256) return fallback;
  for (let i: i32 = 0; i < bank.count; i += 1) {
    let r: ptr<DyrModelRecord> = recPtr(bank.records, i);
    if (r.active != 0 && r.busNum == busNum && r.family == fam) return r.outVal;
  }
  return fallback;
}

@no_gc
function findBusGenOmega(bank: ptr<DyrModelBank>, busNum: i32, fallback: f64): f64 {
  if (bank.count > 256) return fallback;
  for (let i: i32 = 0; i < bank.count; i += 1) {
    let r: ptr<DyrModelRecord> = recPtr(bank.records, i);
    if (r.active != 0 && r.busNum == busNum && r.kind >= 1 && r.kind <= 8) return r.states[1];
  }
  return fallback;
}

@no_gc
export function dyrBankStepAll(bank: ptr<DyrModelBank>, dt: f64, vBusMag: f64, omegaBus: f64): void {
  if ((bank as usize) == 0 || dt <= 0.0) return;

  // Step 1: Measurement (BUSFRQ) & Stabilizers & Limiters
  for (let i: i32 = 0; i < bank.count; i += 1) {
    let r: ptr<DyrModelRecord> = recPtr(bank.records, i);
    if (r.active == 0) continue;
    let k: i32 = r.kind;
    if (k == 62) {
      r.outVal = dyrFactsHvdcRelayStepKernel(k, r.paramCount, r.params, r.states, dt, vBusMag, omegaBus);
    } else if (k >= 36 && k <= 40) {
      let wGen: f64 = findBusGenOmega(bank, r.busNum, omegaBus);
      let peGen: f64 = findBusOutVal(bank, r.busNum, DyrModelFamily.Generator as i32, 0.8);
      r.outVal = dyrStabilizerStepKernel(k, r.paramCount, r.params, r.states, dt, wGen, peGen);
    } else if (k >= 23 && k <= 25) {
      let efdCur: f64 = findBusOutVal(bank, r.busNum, DyrModelFamily.Exciter as i32, 1.4);
      r.outVal = dyrExciterStepKernel(k, r.paramCount, r.params, r.states, dt, vBusMag, omegaBus, 0.0, efdCur, 0.1);
    }
  }

  // Step 2: Exciters & Governors
  for (let i: i32 = 0; i < bank.count; i += 1) {
    let r: ptr<DyrModelRecord> = recPtr(bank.records, i);
    if (r.active == 0) continue;
    let k: i32 = r.kind;
    if (k >= 11 && k <= 22) {
      let vsPss: f64 = findBusOutVal(bank, r.busNum, DyrModelFamily.Stabilizer as i32, 0.0);
      let limBias: f64 = findBusOutVal(bank, r.busNum, DyrModelFamily.Limiter as i32, 0.0);
      r.outVal = dyrExciterStepKernel(k, r.paramCount, r.params, r.states, dt, vBusMag, omegaBus, vsPss + limBias, r.states[4], 0.1);
    } else if (k >= 26 && k <= 35) {
      let wGen: f64 = findBusGenOmega(bank, r.busNum, omegaBus);
      r.outVal = dyrGovernorStepKernel(k, r.paramCount, r.params, r.states, dt, wGen);
    }
  }

  // Step 3: Generators, IBRs, Dynamic Loads, FACTS, HVDC, Relays
  for (let i: i32 = 0; i < bank.count; i += 1) {
    let r: ptr<DyrModelRecord> = recPtr(bank.records, i);
    if (r.active == 0) continue;
    let k: i32 = r.kind;
    if (k >= 1 && k <= 6) {
      let pm: f64 = findBusOutVal(bank, r.busNum, DyrModelFamily.Governor as i32, 0.8);
      let efd: f64 = findBusOutVal(bank, r.busNum, DyrModelFamily.Exciter as i32, r.states[7]);
      r.outVal = dyrSyncGenStepKernel(k, r.paramCount, r.params, r.states, dt, vBusMag, pm, efd);
    } else if (k == 7 || k == 8) {
      let pm: f64 = findBusOutVal(bank, r.busNum, DyrModelFamily.Governor as i32, 0.8);
      r.outVal = dyrWindIndStepKernel(k, r.paramCount, r.params, r.states, dt, vBusMag, pm);
    } else if (k == 9 || k == 10) {
      r.outVal = dyrConvGenStepKernel(r.paramCount, r.params, r.states, dt, vBusMag);
    } else if (k >= 41 && k <= 49) {
      r.outVal = dyrIbrStepKernel(k, r.paramCount, r.params, r.states, dt, vBusMag, omegaBus);
    } else if (k >= 50 && k <= 53) {
      r.outVal = dyrLoadStepKernel(k, r.paramCount, r.params, r.states, dt, vBusMag, omegaBus);
    } else if (k >= 54 && k <= 61) {
      r.outVal = dyrFactsHvdcRelayStepKernel(k, r.paramCount, r.params, r.states, dt, vBusMag, omegaBus);
    }
  }
}
