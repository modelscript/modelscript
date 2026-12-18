// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 2 Verification Suite: Full 62-Model PSS/E Dynamic Library + dyr-parser.ms Integration.

import { stdArenaInit } from "../std/alloc/arena";
import { ScratchPool, scratchPoolNew } from "../std/alloc/scratch-pool";
import { fabs, isFiniteF64 } from "../std/math/elementary";
import {
  DyrModelBank,
  DyrModelFamily,
  DyrModelKind,
  DyrModelRecord,
  dyrBankAddRecord,
  dyrBankCountByFamily,
  dyrBankInitAll,
  dyrBankStepAll,
  dyrModelBankNew,
  dyrResolveModelKind,
} from "../std/domain/power/models/registry";
import { PsseDyrCase, psseParseDyr } from "../languages/psse/dyr-parser";

function checkName(lit: ptr<u8>, len: i32, expectedKind: DyrModelKind): bool {
  return dyrResolveModelKind(lit as usize, len) == (expectedKind as i32);
}

function unescapeLit(pool: ptr<ScratchPool>, p: ptr<u8>, outLen: ptr<i32>): usize {
  let buf: usize = pool.allocBytes(8192);
  let i: i32 = 0;
  let o: i32 = 0;
  while (load<u8>((p as usize) + (i as usize)) != (0u8) && o < 8180) {
    let c: u8 = load<u8>((p as usize) + (i as usize));
    if (c == 92) {
      let nxt: u8 = load<u8>((p as usize) + ((i + 1) as usize));
      if (nxt == 110) { store<u8>(buf + (o as usize), 10u8); o += 1; i += 2; continue; }
      if (nxt == 34) { store<u8>(buf + (o as usize), 34u8); o += 1; i += 2; continue; }
    }
    store<u8>(buf + (o as usize), c);
    o += 1;
    i += 1;
  }
  outLen[0] = o;
  return buf;
}

export function main(): i32 {
  stdArenaInit(32);
  let pool: ptr<ScratchPool> = scratchPoolNew(4 * 1024 * 1024);

  // 1. Verify dyrResolveModelKind across all 62 canonical models + key aliases
  if (!checkName("GENCLS" as ptr<u8>, 6, DyrModelKind.GENCLS)) return 1;
  if (!checkName("GENROU" as ptr<u8>, 6, DyrModelKind.GENROU)) return 2;
  if (!checkName("GENROE" as ptr<u8>, 6, DyrModelKind.GENROE)) return 3;
  if (!checkName("GENSAL" as ptr<u8>, 6, DyrModelKind.GENSAL)) return 4;
  if (!checkName("GENSAE" as ptr<u8>, 6, DyrModelKind.GENSAE)) return 5;
  if (!checkName("GENTPJ" as ptr<u8>, 6, DyrModelKind.GENTPJ)) return 6;
  if (!checkName("WT1G" as ptr<u8>, 4, DyrModelKind.WT1G)) return 7;
  if (!checkName("WT2G" as ptr<u8>, 4, DyrModelKind.WT2G)) return 8;
  if (!checkName("WT4G1" as ptr<u8>, 5, DyrModelKind.WT4G1)) return 9;
  if (!checkName("PVGU1" as ptr<u8>, 5, DyrModelKind.PVGU1)) return 10;

  if (!checkName("IEEET1" as ptr<u8>, 6, DyrModelKind.IEEET1)) return 11;
  if (!checkName("IEEEX1" as ptr<u8>, 6, DyrModelKind.IEEEX1)) return 12;
  if (!checkName("ESAC1A" as ptr<u8>, 6, DyrModelKind.ESAC1A)) return 13;
  if (!checkName("ESAC2A" as ptr<u8>, 6, DyrModelKind.ESAC2A)) return 14;
  if (!checkName("ESAC3A" as ptr<u8>, 6, DyrModelKind.ESAC3A)) return 15;
  if (!checkName("ESAC4A" as ptr<u8>, 6, DyrModelKind.ESAC4A)) return 16;
  if (!checkName("ESAC8B" as ptr<u8>, 6, DyrModelKind.ESAC8B)) return 17;
  if (!checkName("EXST1" as ptr<u8>, 5, DyrModelKind.EXST1)) return 18;
  if (!checkName("ESST1A" as ptr<u8>, 6, DyrModelKind.ESST1A)) return 19;
  if (!checkName("ESST4B" as ptr<u8>, 6, DyrModelKind.ESST4B)) return 20;
  if (!checkName("SEXS" as ptr<u8>, 4, DyrModelKind.SEXS)) return 21;
  if (!checkName("SCRX" as ptr<u8>, 4, DyrModelKind.SCRX)) return 22;
  if (!checkName("MAXEX1" as ptr<u8>, 6, DyrModelKind.MAXEX1)) return 23;
  if (!checkName("UEL1" as ptr<u8>, 4, DyrModelKind.UEL1)) return 24;
  if (!checkName("VHZL1" as ptr<u8>, 5, DyrModelKind.VHZL1)) return 25;

  if (!checkName("TGOV1" as ptr<u8>, 5, DyrModelKind.TGOV1)) return 26;
  if (!checkName("TGOV2" as ptr<u8>, 5, DyrModelKind.TGOV2)) return 27;
  if (!checkName("IEEEG1" as ptr<u8>, 6, DyrModelKind.IEEEG1)) return 28;
  if (!checkName("IEESGO" as ptr<u8>, 6, DyrModelKind.IEESGO)) return 29;
  if (!checkName("GAST" as ptr<u8>, 4, DyrModelKind.GAST)) return 30;
  if (!checkName("HYGOV" as ptr<u8>, 5, DyrModelKind.HYGOV)) return 31;
  if (!checkName("PIDGOV" as ptr<u8>, 6, DyrModelKind.PIDGOV)) return 32;
  if (!checkName("GGOV1" as ptr<u8>, 5, DyrModelKind.GGOV1)) return 33;
  if (!checkName("LCFB1" as ptr<u8>, 5, DyrModelKind.LCFB1)) return 34;
  if (!checkName("DEGOV1" as ptr<u8>, 6, DyrModelKind.DEGOV1)) return 35;

  if (!checkName("IEEEST" as ptr<u8>, 6, DyrModelKind.IEEEST)) return 36;
  if (!checkName("STAB1" as ptr<u8>, 5, DyrModelKind.STAB1)) return 37;
  if (!checkName("PSS2A" as ptr<u8>, 5, DyrModelKind.PSS2A)) return 38;
  if (!checkName("PSS2B" as ptr<u8>, 5, DyrModelKind.PSS2B)) return 39;
  if (!checkName("PSS4B" as ptr<u8>, 5, DyrModelKind.PSS4B)) return 40;

  if (!checkName("REGC_A" as ptr<u8>, 6, DyrModelKind.REGC_A)) return 41;
  if (!checkName("REGC_B" as ptr<u8>, 6, DyrModelKind.REGC_B)) return 42;
  if (!checkName("REEC_A" as ptr<u8>, 6, DyrModelKind.REEC_A)) return 43;
  if (!checkName("REEC_C" as ptr<u8>, 6, DyrModelKind.REEC_C)) return 44;
  if (!checkName("REEC_D" as ptr<u8>, 6, DyrModelKind.REEC_D)) return 45;
  if (!checkName("REPC_A" as ptr<u8>, 6, DyrModelKind.REPC_A)) return 46;
  if (!checkName("REPC_B" as ptr<u8>, 6, DyrModelKind.REPC_B)) return 47;
  if (!checkName("DER_A" as ptr<u8>, 5, DyrModelKind.DER_A)) return 48;
  if (!checkName("REGFM_A1" as ptr<u8>, 8, DyrModelKind.REGFM_A1)) return 49;

  if (!checkName("CLOD" as ptr<u8>, 4, DyrModelKind.CLOD)) return 50;
  if (!checkName("CIM5" as ptr<u8>, 4, DyrModelKind.CIM5)) return 51;
  if (!checkName("IEEEL" as ptr<u8>, 5, DyrModelKind.IEEEL)) return 52;
  if (!checkName("LD1PAC" as ptr<u8>, 6, DyrModelKind.LD1PAC)) return 53;

  if (!checkName("CSVGN1" as ptr<u8>, 6, DyrModelKind.CSVGN1)) return 54;
  if (!checkName("SVSMO1" as ptr<u8>, 6, DyrModelKind.SVSMO1)) return 55;
  if (!checkName("SVSMO3" as ptr<u8>, 6, DyrModelKind.SVSMO3)) return 56;
  if (!checkName("CDC4T" as ptr<u8>, 5, DyrModelKind.CDC4T)) return 57;
  if (!checkName("VSC_DC" as ptr<u8>, 6, DyrModelKind.VSC_DC)) return 58;
  if (!checkName("FRQTPAT" as ptr<u8>, 7, DyrModelKind.FRQTPAT)) return 59;
  if (!checkName("VTGTPAT" as ptr<u8>, 7, DyrModelKind.VTGTPAT)) return 60;
  if (!checkName("DISTRL" as ptr<u8>, 6, DyrModelKind.DISTRL)) return 61;
  if (!checkName("BUSFRQ" as ptr<u8>, 6, DyrModelKind.BUSFRQ)) return 62;

  // Aliases & case-insensitivity with quotes
  if (!checkName("'regca1'" as ptr<u8>, 8, DyrModelKind.REGC_A)) return 63;
  if (!checkName("REECA1" as ptr<u8>, 6, DyrModelKind.REEC_A)) return 64;
  if (!checkName("REPCA1" as ptr<u8>, 6, DyrModelKind.REPC_A)) return 65;

  // 2. Parse a multi-family .dyr snippet covering all families via psseParseDyr
  let dyrLit: ptr<u8> = "1 'GENROU' 1 6.5 0.035 1.0 0.05 4.0 2.0 1.8 1.7 0.3 0.55 0.2 0.14 0.09 0.38 /\n1 'ESST1A' 1 0.02 0.2 -0.2 1.0 1.0 0.0 0.0 200.0 0.02 5.0 -5.0 5.0 -5.0 0.05 0.0 1.0 /\n1 'TGOV1' 1 0.05 0.5 1.05 0.0 2.1 7.0 0.0 /\n1 'PSS2A' 1 5.0 5.0 0.0 5.0 0.0 5.0 0.5 1.0 0.5 0.1 10.0 0.25 0.04 0.15 0.03 0.1 -0.1 /\n2 'GGOV1' 1 0.04 1.0 0.05 -0.05 10.0 2.0 0.0 1.0 1.0 0.15 0.5 1.5 0.2 0.1 0.0 0.0 3.0 2.0 0.67 1.0 0.0 0.1 -0.1 /\n3 'REGC_A' 1 0.02 10.0 0.9 0.4 1.22 1.2 0.8 0.4 -1.3 0.02 0.7 999.0 -999.0 0.7 /\n3 'REEC_A' 1 0.85 1.15 0.01 -0.05 0.05 2.0 1.05 -1.05 1.0 0.0 0.0 0.0 0.05 0.436 -0.436 1.1 0.9 0.0 0.1 0.0 40.0 0.0 0.02 99.0 -99.0 1.0 0.0 1.3 0.02 /\n3 'REPC_A' 1 0.02 18.0 5.0 0.0 0.05 0.7 0.0 0.0 0.0 0.1 -0.1 -0.002 0.002 0.436 -0.436 1.0 0.5 0.25 -0.0006 0.0006 99.0 -99.0 1.0 0.0 0.1 20.0 0.0 /\n4 'REGFM_A1' 1 0.05 0.05 0.02 0.02 0.01 0.15 1.2 2.0 /\n5 'CLOD' 1 25.0 25.0 5.0 10.0 20.0 1.5 0.01 0.05 /\n5 'CIM5' 1 0.01 0.1 3.0 0.015 0.12 0.05 0.1 1.2 2.0 /\n6 'CDC4T' 1 5.0 15.0 0.02 0.02 0.35 100.0 0.3 350.0 1.0 /\n6 'VSC_DC' 1 0.02 0.02 5.0 1.1 /\n6 'CSVGN1' 1 100.0 0.0 0.05 0.02 0.0 0.01 -1.0 1.5 100.0 /\n6 'FRQTPAT' 1 57.5 61.5 0.1 0.05 /\n6 'VTGTPAT' 1 0.7 1.2 0.2 0.05 /\n6 'DISTRL' 1 0.85 0.0 1.25 0.35 2.0 1.0 0.05 /\n6 'BUSFRQ' 0.04 0.02 /\n" as ptr<u8>;
  let lenBox: ptr<i32> = pool.allocI32(1);
  let dyrBuf: usize = unescapeLit(pool, dyrLit, lenBox);
  let dyr: ptr<PsseDyrCase> = psseParseDyr(pool, dyrBuf, lenBox[0]);

  if (dyr.nGenrou != 1 || dyr.nEsst1a != 1 || dyr.nTgov1 != 1 || dyr.nPss2a != 1) return 66;
  if (dyr.nTotalModels != 18) return 67;
  if (dyrBankCountByFamily(dyr.bank, DyrModelFamily.Generator as i32) != 1) return 68;
  if (dyrBankCountByFamily(dyr.bank, DyrModelFamily.Exciter as i32) != 1) return 69;
  if (dyrBankCountByFamily(dyr.bank, DyrModelFamily.Governor as i32) != 2) return 70;
  if (dyrBankCountByFamily(dyr.bank, DyrModelFamily.Stabilizer as i32) != 1) return 71;
  if (dyrBankCountByFamily(dyr.bank, DyrModelFamily.Ibr as i32) != 4) return 72;
  if (dyrBankCountByFamily(dyr.bank, DyrModelFamily.Load as i32) != 2) return 73;
  if (dyrBankCountByFamily(dyr.bank, DyrModelFamily.Hvdc as i32) != 2) return 74;
  if (dyrBankCountByFamily(dyr.bank, DyrModelFamily.Facts as i32) != 1) return 75;
  if (dyrBankCountByFamily(dyr.bank, DyrModelFamily.Relay as i32) != 3) return 76;
  if (dyrBankCountByFamily(dyr.bank, DyrModelFamily.Measurement as i32) != 1) return 77;

  // Initialize and step the parsed bank for 50 steps
  dyrBankInitAll(dyr.bank);
  for (let s: i32 = 0; s < 50; s += 1) {
    let vm: f64 = 0.94 if s < 25 else 1.0;
    let wm: f64 = 1.004 if s < 25 else 1.0;
    dyrBankStepAll(dyr.bank, 0.01, vm, wm);
  }
  for (let i: i32 = 0; i < dyr.bank.count; i += 1) {
    let rec: ptr<DyrModelRecord> = ((dyr.bank.records as usize) + ((i * (sizeof(DyrModelRecord) as i32)) as usize)) as ptr<DyrModelRecord>;
    if (!isFiniteF64(rec.outVal)) return 78;
    for (let st: i32 = 0; st < 8; st += 1) {
      if (!isFiniteF64(rec.states[st])) return 79;
    }
  }

  // 3. Instantiate ALL 62 canonical models in a DyrModelBank, init, and run 50 steps
  let fullBank: ptr<DyrModelBank> = dyrModelBankNew(pool, 64);
  for (let k: i32 = 1; k <= 62; k += 1) {
    dyrBankAddRecord(fullBank, 10 + (k % 5), k, 0, 0 as ptr<f64>);
  }
  if (fullBank.count != 62) return 80;
  dyrBankInitAll(fullBank);
  for (let step: i32 = 0; step < 50; step += 1) {
    let v: f64 = 0.92 if step < 20 else 1.0;
    let w: f64 = 0.996 if step < 20 else 1.0;
    dyrBankStepAll(fullBank, 0.01, v, w);
  }
  for (let i: i32 = 0; i < fullBank.count; i += 1) {
    let rec: ptr<DyrModelRecord> = ((fullBank.records as usize) + ((i * (sizeof(DyrModelRecord) as i32)) as usize)) as ptr<DyrModelRecord>;
    if (!isFiniteF64(rec.outVal)) return 81;
    if (fabs(rec.outVal) > 1.0e6) return 82;
    for (let st: i32 = 0; st < 8; st += 1) {
      if (!isFiniteF64(rec.states[st])) return 83;
    }
  }

  return 0;
}
