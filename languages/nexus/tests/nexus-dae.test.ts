// SPDX-License-Identifier: AGPL-3.0-or-later

import { DAEBuilder, EqKind, ExprKind } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lowerNexusToDae, nexusToModelica, parseNexus } from "../src/index.js";

const ENGLISH_DECK = `TITLE Offshore Coupled Field
ENGLISH

GRID 8 8 3
DX CON 140.0
DY CON 140.0
DZ CON 25.0
PORO CON 0.21
KX CON 160.0
KY CON 160.0
KZ CON 25.0
PRESSURE CON 4100.0
SW CON 0.20

WELLSPEC PROD1
  IW JW L RADW SKIN WI
  2  3  1 0.25 0.0  14.0
ENDWELLSPEC

WELLSPEC PROD2
  IW JW L RADW SKIN WI
  6  6  2 0.25 0.5  11.0
ENDWELLSPEC

NODES
  NAME   TYPE      DEPTH PFIXED
  WH1    WELLHEAD  0.0   NA
  WH2    WELLHEAD  0.0   NA
  MAN1   MANIFOLD  0.0   NA
  SEP1   SEPARATOR 0.0   240.0
ENDNODES

CONNS
  NAME   NODEIN NODEOUT DIAM LENGTH ROUGH   CHOKE
  FL1    WH1    MAN1    6.0  1200.0 0.00015 2.0
  FL2    WH2    MAN1    6.0  1500.0 0.00015 2.0
  TRUNK  MAN1   SEP1    10.0 3800.0 0.00015 NA
ENDCONNS

WELLHEAD
  WELL  NODE
  PROD1 WH1
  PROD2 WH2
ENDWELLHEAD

TIME 30 90 180 365
END
`;

const METRIC_DECK = `TITLE Metric Onshore Network
METRIC

GRID 5 5 2
DX CON 50.0
DY CON 50.0
DZ CON 10.0
PORO CON 0.24
PERMX CON 200.0
PERMY CON 200.0
PERMZ CON 30.0
PINIT CON 260.0
SWINIT CON 0.18

WELLSPEC W_ONSHORE
  IW JW L RADW SKIN WI
  3  3  1 0.10 0.0  8.0
ENDWELLSPEC

WELLSPEC W_UNLINKED
  IW JW L RADW SKIN WI
  4  4  1 0.10 0.0  6.0
ENDWELLSPEC

NODES
  NAME  TYPE      DEPTH PFIXED
  WH_O  WELLHEAD  0.0   NA
  SEP_O SEPARATOR 0.0   25.0
ENDNODES

CONNS
  NAME  NODEIN NODEOUT DIAM LENGTH ROUGH
  LINE1 WH_O   SEP_O   0.15 900.0  0.00015
ENDCONNS

WELLHEAD
  WELL      NODE
  W_ONSHORE WH_O
ENDWELLHEAD

TIME 30 60
END
`;

describe("@modelscript/nexus — DAE Arena Lowering & Modelica Projection", () => {
  it("lowers reservoir states, well IPR/tubing coupling, and surface nodal equations into DAEBuilder", () => {
    const deck = parseNexus(ENGLISH_DECK);
    const dae = lowerNexusToDae(deck, { modelName: "OffshoreFieldDae" });

    // Reservoir state variables
    assert.notEqual(dae.lookupVariable("P_avg"), -1);
    assert.notEqual(dae.lookupVariable("S_w"), -1);
    assert.notEqual(dae.lookupVariable("Np"), -1);
    assert.notEqual(dae.lookupVariable("Q_oil_total"), -1);

    // Well BHP and oil rate variables
    assert.notEqual(dae.lookupVariable("P_wf_PROD1"), -1);
    assert.notEqual(dae.lookupVariable("q_oil_PROD1"), -1);
    assert.notEqual(dae.lookupVariable("P_wf_PROD2"), -1);
    assert.notEqual(dae.lookupVariable("q_oil_PROD2"), -1);

    // Surface node pressure & pipeline flow variables
    assert.notEqual(dae.lookupVariable("P_node_WH1"), -1);
    assert.notEqual(dae.lookupVariable("P_node_WH2"), -1);
    assert.notEqual(dae.lookupVariable("P_node_MAN1"), -1);
    assert.notEqual(dae.lookupVariable("P_node_SEP1"), -1);
    assert.notEqual(dae.lookupVariable("q_conn_FL1"), -1);
    assert.notEqual(dae.lookupVariable("q_conn_FL2"), -1);
    assert.notEqual(dae.lookupVariable("q_conn_TRUNK"), -1);

    // Balanced DAE: 4 reservoir + 4 well + 4 node + 3 connection = 15 variables and 15 equations
    assert.equal(dae.getVarCount(), 15);
    assert.equal(dae.getEqCount(), 15);
    assert.equal(dae.variables().length, dae.equations().length);

    // Inspect emitted equations: 3 material balance ODEs (der(Np), der(P_avg), der(S_w)) + algebraic nodal/IPR equations
    const eqs = dae.equations();
    const derEqs = eqs.filter((eq) => dae.getExprKind(eq.lhs.id) === ExprKind.Der);
    assert.equal(derEqs.length, 3);
    assert.ok(eqs.every((eq) => eq.kind === EqKind.Simple));
  });

  it("supports custom DAEBuilder target, METRIC units, and unlinked well BHP fallback", () => {
    const deck = parseNexus(METRIC_DECK);
    const customBuilder = new DAEBuilder(undefined, "MetricCustomDae");
    const dae = lowerNexusToDae(deck, { builder: customBuilder, modelName: "MetricCustomDae" });

    assert.equal(dae, customBuilder);
    assert.notEqual(dae.lookupVariable("P_wf_W_UNLINKED"), -1);
    assert.notEqual(dae.lookupVariable("P_node_WH_O"), -1);
    assert.notEqual(dae.lookupVariable("q_conn_LINE1"), -1);
    assert.equal(dae.getVarCount(), dae.getEqCount());

    // Unlinked well fallback sets P_wf_W_UNLINKED = 140.0 in METRIC units
    const has140Fallback = dae
      .equations()
      .some(
        (eq) =>
          dae.getExprKind(eq.rhs.id) === ExprKind.RealLiteral &&
          Math.abs(dae.getExprRealValue(eq.rhs.id) - 140.0) < 1e-6,
      );
    assert.ok(has140Fallback, "Expected 140.0 bar fallback BHP equation for unlinked METRIC well");
  });

  it("projects coupled reservoir, well, and surface network into valid Modelica 3.x", () => {
    const englishDeck = parseNexus(ENGLISH_DECK);
    const moEn = nexusToModelica(englishDeck, "OffshoreFieldMo");

    assert.ok(moEn.includes("model OffshoreFieldMo"));
    assert.ok(moEn.includes("parameter Integer nx = 8;"));
    assert.ok(moEn.includes("parameter Real poro = 0.2100;"));
    assert.ok(moEn.includes("Real P_avg(start = 4100.00)"));
    assert.ok(moEn.includes("Real S_w(start = 0.2000)"));
    assert.ok(moEn.includes("q_oil_PROD1 = PI_PROD1 * (P_avg - P_wf_PROD1);"));
    assert.ok(moEn.includes("P_wf_PROD1 = P_node_WH1 + R_tubing * q_oil_PROD1;"));
    assert.ok(moEn.includes("P_node_WH1 - P_node_MAN1 = R_conn_FL1 * q_conn_FL1;"));
    assert.ok(moEn.includes("q_conn_FL1 + q_conn_FL2 = q_conn_TRUNK;"));
    assert.ok(moEn.includes("P_node_SEP1 = 240.00;"));
    assert.ok(moEn.includes("Q_oil_total = q_oil_PROD1 + q_oil_PROD2;"));
    assert.ok(moEn.includes("der(Np) = Q_oil_total;"));
    assert.ok(moEn.includes("der(P_avg) = -(Q_oil_total * Bo) / (V_pore * ct);"));
    assert.ok(moEn.includes("der(S_w) = (0.1 * Bo * Q_oil_total) / V_pore;"));
    assert.ok(moEn.includes("end OffshoreFieldMo;"));

    const metricDeck = parseNexus(METRIC_DECK);
    const moMetric = nexusToModelica(metricDeck, "MetricField-01");
    assert.ok(moMetric.includes("model MetricField_01"));
    assert.ok(moMetric.includes("[bar]"));
    assert.ok(moMetric.includes("[sm3/d]"));
    assert.ok(moMetric.includes("P_wf_W_UNLINKED = 140.00;"));
    assert.ok(moMetric.includes("end MetricField_01;"));
  });
});
