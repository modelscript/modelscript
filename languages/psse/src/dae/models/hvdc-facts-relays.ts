// SPDX-License-Identifier: AGPL-3.0-or-later

import { BinOp, Causality, EqKind, Variability, VarType } from "@modelscript/runtime";
import type { DaeArchetypeId } from "../../schema/index.js";
import type { PsseDyrRecord } from "../../types.js";
import {
  add,
  addReal,
  div,
  emitClamp,
  emitFirstOrderLag,
  emitLeadLag,
  emitMax,
  emitNonWindupIntegrator,
  emitNonWindupLag,
  mul,
  sub,
  type DaeBlockContext,
} from "../blocks.js";

export interface LoweredBusInjection {
  irSysExpr: number;
  iiSysExpr: number;
  irInvSysExpr?: number;
  iiInvSysExpr?: number;
}

export interface HvdcLowerInit {
  p0Mw?: number;
  q0Mvar?: number;
  qInvMvar?: number;
  vrInvExpr?: number;
  viInvExpr?: number;
  vInv0?: number;
}

/**
 * Lowers SVC, STATCOM, TCSC, LCC/VSC HVDC, protection relays, and `BUSFRQ` measurement blocks into `DAEBuilder`.
 */
export function lowerFactsOrHvdcToDae(
  ctx: DaeBlockContext,
  rec: PsseDyrRecord,
  archetype: DaeArchetypeId,
  v0: number,
  sbase: number,
  vrBusExpr: number,
  viBusExpr: number,
  idx: number,
  dcInit?: HvdcLowerInit,
): LoweredBusInjection {
  const { dae } = ctx;
  const tag = `${rec.model}_${rec.ibus}_${idx}`;
  const np = rec.namedParams;

  const vt2 = add(dae, mul(dae, vrBusExpr, vrBusExpr), mul(dae, viBusExpr, viBusExpr));
  const vt2Safe = emitMax(ctx, addReal(dae, 0.01), vt2);
  const vtSafe = emitMax(ctx, addReal(dae, 0.05), dae.addCallExpr("sqrt", [emitMax(ctx, addReal(dae, 1e-4), vt2)]));
  const vtExpr = dae.addCallExpr("sqrt", [emitMax(ctx, addReal(dae, 1e-4), vt2)]);

  if (archetype === "facts_svc") {
    const tr = Math.max(0.0, np["Tr"] ?? np["T5"] ?? 0.01);
    const k = Math.max(0.1, np["K"] ?? 50.0);
    const t1 = Math.max(0.0, np["T1"] ?? 0.1);
    const t2 = Math.max(0.0, np["T2"] ?? 0.5);
    const t3 = Math.max(0.005, np["T3"] ?? 0.02);
    const bMax = np["Bmax"] ?? np["Vmax"] ?? 1.5;
    const bMin = np["Bmin"] ?? np["Rmin"] ?? -1.0;

    const vtF = emitFirstOrderLag(ctx, `Vt_svc_${tag}`, vtExpr, addReal(dae, 1.0), addReal(dae, tr), tr, v0);
    const vErr = sub(dae, addReal(dae, v0), vtF);
    const vLl = emitLeadLag(ctx, `xll_svc_${tag}`, vErr, addReal(dae, t1), addReal(dae, t2), t2, 0.0);
    const bSvc = emitNonWindupLag(
      ctx,
      `B_svc_${tag}`,
      vLl,
      addReal(dae, k),
      addReal(dae, t3),
      t3,
      addReal(dae, bMin),
      addReal(dae, bMax),
      0.0,
    );

    // Capacitive injection I_svc = -j * B_svc * V = (+B_svc * Vi, -B_svc * Vr) -> Q = B_svc * V^2 > 0
    return {
      irSysExpr: mul(dae, bSvc, viBusExpr),
      iiSysExpr: mul(dae, addReal(dae, -1.0), mul(dae, bSvc, vrBusExpr)),
    };
  }

  if (archetype === "facts_statcom") {
    const tr = Math.max(0.0, np["Tr"] ?? 0.01);
    const kp = Math.max(0.0, np["Kp"] ?? 10.0);
    const ki = Math.max(0.0, np["Ki"] ?? 40.0);
    const iMax = np["Imax"] ?? 1.1;
    const iMin = np["Imin"] ?? -1.1;

    const vtF = emitFirstOrderLag(ctx, `Vt_stat_${tag}`, vtExpr, addReal(dae, 1.0), addReal(dae, tr), tr, v0);
    const vErr = sub(dae, addReal(dae, v0), vtF);
    const iqInt =
      ki > 1e-6
        ? emitNonWindupIntegrator(
            ctx,
            `Iq_stat_${tag}`,
            mul(dae, addReal(dae, ki), vErr),
            addReal(dae, 1.0),
            1.0,
            addReal(dae, iMin),
            addReal(dae, iMax),
            0.0,
          )
        : addReal(dae, 0.0);
    const iqTot = emitClamp(
      ctx,
      add(dae, iqInt, mul(dae, addReal(dae, kp), vErr)),
      addReal(dae, iMin),
      addReal(dae, iMax),
    );

    // Capacitive reactive current quadrature to V: Ir = Iq * sin(theta), Ii = -Iq * cos(theta)
    const cosT = div(dae, vrBusExpr, vtSafe);
    const sinT = div(dae, viBusExpr, vtSafe);
    return {
      irSysExpr: mul(dae, iqTot, sinT),
      iiSysExpr: mul(dae, addReal(dae, -1.0), mul(dae, iqTot, cosT)),
    };
  }

  // HVDC / TCSC terminal modulation & steady-state initialized two-terminal HVDC links
  const tp = Math.max(0.005, np["Tp"] ?? np["Tidc"] ?? np["Tvdc"] ?? 0.02);
  const tq = Math.max(0.005, np["Tq"] ?? 0.02);
  const p0Pu = (dcInit?.p0Mw ?? np["Pset"] ?? np["P0"] ?? 0.0) / Math.max(1e-3, sbase);
  const q0Pu = (dcInit?.q0Mvar ?? np["Q0"] ?? 0.0) / Math.max(1e-3, sbase);
  const qInv0Pu = (dcInit?.qInvMvar ?? 0.0) / Math.max(1e-3, sbase);

  let pTargetExpr = addReal(dae, p0Pu);
  if (archetype === "hvdc_lcc_2t") {
    // VDCOL current-order roll-off on depressed AC terminal voltage (unit gain at steady-state v0)
    const vBlock = Math.max(0.1, np["Vblock"] ?? 0.35);
    const vKnee = Math.max(vBlock + 0.1, Math.min(0.85, v0 * 0.85));
    const vdcolScale = emitClamp(
      ctx,
      div(dae, sub(dae, vtExpr, addReal(dae, vBlock)), addReal(dae, Math.max(0.1, vKnee - vBlock))),
      addReal(dae, 0.0),
      addReal(dae, 1.0),
    );
    pTargetExpr = mul(dae, addReal(dae, p0Pu), vdcolScale);
  }

  const pDc = emitFirstOrderLag(ctx, `Pdc_${tag}`, pTargetExpr, addReal(dae, 1.0), addReal(dae, tp), tp, p0Pu);

  if (dcInit?.vrInvExpr !== undefined && dcInit?.viInvExpr !== undefined) {
    // Two-terminal link: rectifier draws pDc from from-bus (-pDc), inverter injects +pDc into to-bus
    const kVac = Math.max(0.0, np["Kvac"] ?? 0.0);
    const qRecExpr =
      archetype === "hvdc_vsc_2t" && kVac > 0.0
        ? emitFirstOrderLag(
            ctx,
            `Qrec_${tag}`,
            add(dae, addReal(dae, q0Pu), mul(dae, addReal(dae, kVac), sub(dae, addReal(dae, v0), vtExpr))),
            addReal(dae, 1.0),
            addReal(dae, tq),
            tq,
            q0Pu,
          )
        : addReal(dae, q0Pu);

    const vrInv = dcInit.vrInvExpr;
    const viInv = dcInit.viInvExpr;
    const vt2Inv = emitMax(ctx, addReal(dae, 0.01), add(dae, mul(dae, vrInv, vrInv), mul(dae, viInv, viInv)));
    const vtInv = dae.addCallExpr("sqrt", [vt2Inv]);
    const vInv0 = dcInit.vInv0 ?? v0;
    const qInvExpr =
      archetype === "hvdc_vsc_2t" && kVac > 0.0
        ? emitFirstOrderLag(
            ctx,
            `Qinv_${tag}`,
            add(dae, addReal(dae, qInv0Pu), mul(dae, addReal(dae, kVac), sub(dae, addReal(dae, vInv0), vtInv))),
            addReal(dae, 1.0),
            addReal(dae, tq),
            tq,
            qInv0Pu,
          )
        : addReal(dae, qInv0Pu);

    const pRecInj = mul(dae, addReal(dae, -1.0), pDc);
    return {
      irSysExpr: div(dae, add(dae, mul(dae, pRecInj, vrBusExpr), mul(dae, qRecExpr, viBusExpr)), vt2Safe),
      iiSysExpr: div(dae, sub(dae, mul(dae, pRecInj, viBusExpr), mul(dae, qRecExpr, vrBusExpr)), vt2Safe),
      irInvSysExpr: div(dae, add(dae, mul(dae, pDc, vrInv), mul(dae, qInvExpr, viInv)), vt2Inv),
      iiInvSysExpr: div(dae, sub(dae, mul(dae, pDc, viInv), mul(dae, qInvExpr, vrInv)), vt2Inv),
    };
  }

  return {
    irSysExpr: div(dae, add(dae, mul(dae, pDc, vrBusExpr), mul(dae, addReal(dae, q0Pu), viBusExpr)), vt2Safe),
    iiSysExpr: div(dae, sub(dae, mul(dae, pDc, viBusExpr), mul(dae, addReal(dae, q0Pu), vrBusExpr)), vt2Safe),
  };
}

/**
 * Lowers a `BUSFRQ` / `SBUS` bus-frequency estimator block into `DAEBuilder`, returning
 * the normalized per-unit frequency `freqPu = 1 + df` expression ID.
 * Uses unwrapped Cartesian `(Vr * dVif - Vi * dVrf) / max(0.01, Vr^2 + Vi^2)`
 * to avoid `atan2` +/-pi branch-cut spikes while keeping all derivatives index-1 ODE states.
 */
export function lowerBusFreqEstimatorToDae(
  ctx: DaeBlockContext,
  busNum: number,
  vrBusExpr: number,
  viBusExpr: number,
  vAngle0Rad: number,
  omega0: number,
  tf = 0.04,
  tw = 0.02,
  vm0 = 1.0,
): number {
  const { dae } = ctx;
  const tfSafe = Math.max(0.005, tf);
  const vr0 = vm0 * Math.cos(vAngle0Rad);
  const vi0 = vm0 * Math.sin(vAngle0Rad);

  const vrf = emitFirstOrderLag(
    ctx,
    `Vrf_bus_${busNum}`,
    vrBusExpr,
    addReal(dae, 1.0),
    addReal(dae, tfSafe),
    tfSafe,
    vr0,
  );
  const vif = emitFirstOrderLag(
    ctx,
    `Vif_bus_${busNum}`,
    viBusExpr,
    addReal(dae, 1.0),
    addReal(dae, tfSafe),
    tfSafe,
    vi0,
  );
  const dVrf = div(dae, sub(dae, vrBusExpr, vrf), addReal(dae, tfSafe));
  const dVif = div(dae, sub(dae, viBusExpr, vif), addReal(dae, tfSafe));

  const v2Safe = emitMax(
    ctx,
    addReal(dae, 0.01),
    add(dae, mul(dae, vrBusExpr, vrBusExpr), mul(dae, viBusExpr, viBusExpr)),
  );
  const dThetaDt = div(dae, sub(dae, mul(dae, vrBusExpr, dVif), mul(dae, viBusExpr, dVrf)), v2Safe);
  const dfPuRaw = div(dae, dThetaDt, addReal(dae, omega0));
  const dfFltr = emitFirstOrderLag(ctx, `df_bus_${busNum}`, dfPuRaw, addReal(dae, 1.0), addReal(dae, tw), tw, 0.0);
  return add(dae, addReal(dae, 1.0), dfFltr);
}

function emitTimedRelayLatch(
  ctx: DaeBlockContext,
  prefix: string,
  condExpr: number,
  pickupDelay: number,
  breakerDelay: number,
): number {
  const { dae } = ctx;
  const timerName = `tp_${prefix}`;
  const latchName = `latch_${prefix}`;
  dae.addVariable(timerName, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
  dae.addVariable(latchName, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
  const timerExpr = dae.addNameExpr(timerName);
  const latchExpr = dae.addNameExpr(latchName);

  const totalDelay = Math.max(0.005, pickupDelay + breakerDelay);
  const tDer = dae.addIfElseExpr(
    condExpr,
    dae.addIfElseExpr(
      dae.addBinaryExpr(BinOp.Lt, timerExpr, addReal(dae, totalDelay + 0.05)),
      addReal(dae, 1.0),
      addReal(dae, 0.0),
    ),
    dae.addIfElseExpr(
      dae.addBinaryExpr(BinOp.Gt, timerExpr, addReal(dae, 1e-6)),
      mul(dae, addReal(dae, -10.0), timerExpr),
      addReal(dae, 0.0),
    ),
  );
  dae.addEquation(EqKind.Simple, dae.addDerExpr(timerExpr), tDer);

  const tripCond = dae.addBinaryExpr(BinOp.Gte, timerExpr, addReal(dae, totalDelay));
  const lDer = dae.addIfElseExpr(
    dae.addBinaryExpr(BinOp.And, tripCond, dae.addBinaryExpr(BinOp.Lt, latchExpr, addReal(dae, 1.0))),
    addReal(dae, 200.0),
    addReal(dae, 0.0),
  );
  dae.addEquation(EqKind.Simple, dae.addDerExpr(latchExpr), lDer);
  return emitClamp(ctx, latchExpr, addReal(dae, 0.0), addReal(dae, 1.0));
}

/**
 * Lowers protection / load-shedding relay monitoring states into `DAEBuilder`
 * and returns a trip multiplier expression (`1.0` = closed/normal, `< 1.0` = shed/tripped).
 */
export function lowerRelayToDae(
  ctx: DaeBlockContext,
  rec: PsseDyrRecord,
  archetype: DaeArchetypeId,
  vtExpr: number,
  busFreqHzExpr: number,
  idx: number,
  zAppExpr?: number,
): number {
  const { dae } = ctx;
  const tag = `${rec.model}_${rec.ibus}_${idx}`;
  const np = rec.namedParams;
  dae.addVariable(`tripMult_${tag}`, VarType.Real, Variability.Continuous, Causality.Local, 1.0);
  const multExpr = dae.addNameExpr(`tripMult_${tag}`);

  if (ctx.smoothLimits) {
    dae.addEquation(EqKind.Simple, multExpr, addReal(dae, 1.0));
    return multExpr;
  }

  if (archetype === "relay_load_shed") {
    const isVolt = rec.model.startsWith("LVSH") || rec.model.startsWith("UVLS");
    const sig = isVolt ? vtExpr : busFreqHzExpr;
    const stages = [
      {
        thresh: np[isVolt ? "V1" : "F1"] ?? np["F1"] ?? np["V1"] ?? (isVolt ? 0.88 : 59.3),
        tp: Math.max(0.0, np["T1"] ?? (isVolt ? 1.5 : 0.15)),
        tb: Math.max(0.0, np["TB1"] ?? np["TB"] ?? 0.05),
        sh: Math.max(0.0, Math.min(1.0, np["SH1"] ?? 0.1)),
      },
      {
        thresh: np[isVolt ? "V2" : "F2"] ?? np["F2"] ?? np["V2"] ?? (isVolt ? 0.85 : 58.9),
        tp: Math.max(0.0, np["T2"] ?? (isVolt ? 0.8 : 0.15)),
        tb: Math.max(0.0, np["TB2"] ?? np["TB"] ?? 0.05),
        sh: Math.max(0.0, Math.min(1.0, np["SH2"] ?? 0.0)),
      },
      {
        thresh: np[isVolt ? "V3" : "F3"] ?? np["F3"] ?? np["V3"] ?? (isVolt ? 0.8 : 58.5),
        tp: Math.max(0.0, np["T3"] ?? (isVolt ? 0.3 : 0.15)),
        tb: Math.max(0.0, np["TB3"] ?? np["TB"] ?? 0.05),
        sh: Math.max(0.0, Math.min(1.0, np["SH3"] ?? 0.0)),
      },
    ];
    let shedFracExpr = addReal(dae, 0.0);
    for (let s = 0; s < stages.length; s++) {
      const st = stages[s]!;
      if (st.sh <= 0.0 || st.thresh <= 0.0) continue;
      const cond = dae.addBinaryExpr(BinOp.Lt, sig, addReal(dae, st.thresh));
      const latch = emitTimedRelayLatch(ctx, `${tag}_s${s + 1}`, cond, st.tp, st.tb);
      shedFracExpr = add(dae, shedFracExpr, mul(dae, addReal(dae, st.sh), latch));
    }
    const clampedShed = emitClamp(ctx, shedFracExpr, addReal(dae, 0.0), addReal(dae, 1.0));
    dae.addEquation(EqKind.Simple, multExpr, sub(dae, addReal(dae, 1.0), clampedShed));
    return multExpr;
  }

  if (archetype === "relay_branch_dist") {
    const zMeas = zAppExpr ?? vtExpr;
    const tb = Math.max(0.0, np["TB"] ?? 0.05);
    const zones = [
      { reach: np["Z1"] ?? 0.85, tp: Math.max(0.0, np["T1"] ?? 0.0) },
      { reach: np["Z2"] ?? 1.25, tp: Math.max(0.0, np["T2"] ?? 0.35) },
      { reach: np["Z3"] ?? 2.0, tp: Math.max(0.0, np["T3"] ?? 1.0) },
    ];
    let trippedExpr = addReal(dae, 0.0);
    for (let z = 0; z < zones.length; z++) {
      const zn = zones[z]!;
      if (zn.reach <= 0.0) continue;
      const cond = dae.addBinaryExpr(BinOp.Lt, zMeas, addReal(dae, zn.reach));
      const latch = emitTimedRelayLatch(ctx, `${tag}_z${z + 1}`, cond, zn.tp, tb);
      trippedExpr = emitMax(ctx, trippedExpr, latch);
    }
    dae.addEquation(
      EqKind.Simple,
      multExpr,
      sub(dae, addReal(dae, 1.0), emitClamp(ctx, trippedExpr, addReal(dae, 0.0), addReal(dae, 1.0))),
    );
    return multExpr;
  }

  // Generator trip relay (FRQTPAT / VTGTPAT / OOSR1)
  const fl = np["FL"] ?? 57.5;
  const fu = np["FU"] ?? 61.5;
  const vl = np["VL"] ?? 0.5;
  const vu = np["VU"] ?? 1.25;
  const tp = Math.max(0.0, np["TP"] ?? 0.1);
  const tb = Math.max(0.0, np["TB"] ?? 0.05);
  const isVolt = rec.model.startsWith("VTG");
  const cond = isVolt
    ? dae.addBinaryExpr(
        BinOp.Or,
        dae.addBinaryExpr(BinOp.Lt, vtExpr, addReal(dae, vl)),
        dae.addBinaryExpr(BinOp.Gt, vtExpr, addReal(dae, vu)),
      )
    : dae.addBinaryExpr(
        BinOp.Or,
        dae.addBinaryExpr(BinOp.Lt, busFreqHzExpr, addReal(dae, fl)),
        dae.addBinaryExpr(BinOp.Gt, busFreqHzExpr, addReal(dae, fu)),
      );
  const latch = emitTimedRelayLatch(ctx, tag, cond, tp, tb);
  dae.addEquation(EqKind.Simple, multExpr, sub(dae, addReal(dae, 1.0), latch));
  return multExpr;
}
