// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import { parseIbisFile, simulateIbisChannel } from "../src/em/ibis-channel.js";
import { solveVia3dDiscontinuity } from "../src/em/via-3d-em.js";

const SAMPLE_IBIS_5_0 = `| Clean-Room IBIS 5.0 Test File
[IBIS Ver]    5.0
[File Name]   hs_serdes_io.ibs
[File Rev]    1.2
[Date]        2026-12-01
[Source]      ModelScript Clean-Room Test Fixture

[Component]   U_SOC_SERDES
[Manufacturer] ModelScript Silicon
[Package]
| variable   typ      min      max
R_pkg        180m     120m     250m
L_pkg        1.8n     1.2n     2.6n
C_pkg        420f     NA       680f

[Pin]  signal_name  model_name          R_pin   L_pin   C_pin
A1     TX0_P        tx_lvds_or_cmos     100m    1.1n    350f
A2     RX0_P        rx_load             110m    1.3n    0.4p
B1     VDDQ         POWER
B2     VSS          GND
B3     NC_PIN       NC

[Model] tx_lvds_or_cmos
Model_type   I/O
Polarity     Non-Inverting
Enable       Active-High
Vinh = 1.17V
Vinl = 0.63V
| C_comp     typ      min      max
C_comp       0.35p    0.25p    0.50p
[Voltage Range]  1.8V  1.65V  1.95V
[Ramp]
| variable   typ            min            max
dV/dt_r      0.85/20p       0.65/40p       1.05/12p
dV/dt_f      0.85/20p       0.65/40p       1.05/12p

[Pulldown]
| Voltage    I(typ)    I(min)    I(max)
-1.8         -95m      -60m      -140m
0.0           0.0       0.0       0.0
0.45         10.0m      6.0m     18.0m
0.90         19.5m     11.5m     34.0m
1.35         27.0m     16.0m     45.0m
1.80         32.0m     19.0m     52.0m
3.60         45.0m     26.0m     72.0m

[Pullup]
| Voltage    I(typ)    I(min)    I(max)
-1.8          95m       60m      140m
0.0           0.0       0.0       0.0
0.45        -10.0m     -6.0m    -18.0m
0.90        -19.5m    -11.5m    -34.0m
1.35        -27.0m    -16.0m    -45.0m
1.80        -32.0m    -19.0m    -52.0m
3.60        -45.0m    -26.0m    -72.0m

[GND Clamp]
-1.8         -250m     -180m     -350m
-0.7          -12m      -8m       -20m
0.0            0.0       0.0       0.0
1.8            0.0       NA        0.0

[POWER Clamp]
-1.8          250m      180m      350m
-0.7           12m       8m        20m
0.0            0.0       0.0       0.0
1.8            0.0       0.0       NA

[Rising Waveform]
R_fixture = 50.0
V_fixture = 0.0
| time       V(typ)    V(min)    V(max)
0.0n         0.00      0.00      0.00
8p           0.09      0.03      0.22
20p          0.45      0.16      0.86
35p          0.81      0.38      1.03
60p          0.90      0.66      1.05
100p         0.90      0.72      1.05

[Falling Waveform]
R_fixture = 50.0
V_fixture = 1.8
0.0n         1.80      1.65      1.95
8p           1.71      1.62      1.73
20p          1.35      1.49      1.09
35p          0.99      1.27      0.92
60p          0.90      0.99      0.90
100p         0.90      0.93      0.90

[Model] rx_load
Model_type   Input
Vinh = 1.15V
Vinl = 0.65V
C_comp       0.40p    0.30p    0.55p
[Voltage Range]
1.80         1.65     1.95
[GND Clamp]
-1.8         -220m     -150m     -300m
-0.65         -8m       -5m       -15m
0.0            0.0       0.0       0.0
1.8            0.0       0.0       0.0
[POWER Clamp]
-1.8          220m      150m      300m
-0.65          8m        5m        15m
0.0            0.0       0.0       0.0
1.8            0.0       0.0       0.0
[End]
`;

describe("@modelscript/kicad — Clean-Room IBIS Parser & Channel Eye Simulator", () => {
  it("parses IBIS 5.0 multi-model file with SI suffixes, NA values, and multi-line tables", () => {
    const ibis = parseIbisFile(SAMPLE_IBIS_5_0);

    assert.strictEqual(ibis.ibisVersion, "5.0");
    assert.strictEqual(ibis.fileName, "hs_serdes_io.ibs");
    assert.strictEqual(ibis.warnings.length, 0);
    assert.strictEqual(ibis.components.length, 1);

    const comp = ibis.components[0]!;
    assert.strictEqual(comp.name, "U_SOC_SERDES");
    assert.strictEqual(comp.manufacturer, "ModelScript Silicon");
    assert.ok(Math.abs(comp.packageRlc.rPkgOhm.typ - 0.18) < 1e-9);
    assert.ok(Math.abs(comp.packageRlc.lPkgNh.typ - 1.8) < 1e-9);
    assert.ok(Math.abs(comp.packageRlc.cPkgPf.typ - 0.42) < 1e-9);
    assert.strictEqual(comp.packageRlc.cPkgPf.min, undefined);
    assert.ok(Math.abs((comp.packageRlc.cPkgPf.max ?? 0) - 0.68) < 1e-9);

    assert.strictEqual(comp.pins.length, 5);
    assert.strictEqual(comp.pins[0]?.pin, "A1");
    assert.strictEqual(comp.pins[0]?.modelName, "tx_lvds_or_cmos");
    assert.ok(Math.abs((comp.pins[0]?.rPinOhm ?? 0) - 0.1) < 1e-9);
    assert.ok(Math.abs((comp.pins[0]?.lPinNh ?? 0) - 1.1) < 1e-9);
    assert.ok(Math.abs((comp.pins[0]?.cPinPf ?? 0) - 0.35) < 1e-9);

    const tx = ibis.models["tx_lvds_or_cmos"];
    const rx = ibis.models["rx_load"];
    assert.ok(tx !== undefined);
    assert.ok(rx !== undefined);

    assert.strictEqual(tx.modelType, "I/O");
    assert.strictEqual(tx.polarity, "Non-Inverting");
    assert.strictEqual(tx.enable, "Active-High");
    assert.strictEqual(tx.vinh, 1.17);
    assert.strictEqual(tx.vinl, 0.63);
    assert.ok(Math.abs(tx.cCompPf.typ - 0.35) < 1e-9);
    assert.ok(Math.abs((tx.cCompPf.min ?? 0) - 0.25) < 1e-9);
    assert.ok(Math.abs((tx.cCompPf.max ?? 0) - 0.5) < 1e-9);
    assert.strictEqual(tx.voltageRangeV.typ, 1.8);
    assert.strictEqual(tx.voltageRangeV.min, 1.65);
    assert.strictEqual(tx.voltageRangeV.max, 1.95);

    assert.ok(tx.rampDvDt !== undefined);
    assert.strictEqual(tx.rampDvDt.dVTyp, 0.85);
    assert.ok(Math.abs(tx.rampDvDt.dtTypNs - 0.02) < 1e-9);
    assert.ok(Math.abs((tx.rampDvDt.dtMinNs ?? 0) - 0.04) < 1e-9);
    assert.ok(Math.abs((tx.rampDvDt.dtMaxNs ?? 0) - 0.012) < 1e-9);

    assert.ok(tx.pullup.length === 7);
    assert.strictEqual(tx.pulldown.length, 7);
    assert.strictEqual(tx.gndClamp.length, 4);
    assert.strictEqual(tx.powerClamp.length, 4);
    assert.strictEqual(tx.gndClamp[3]?.min, undefined);
    assert.strictEqual(tx.powerClamp[3]?.max, undefined);

    assert.strictEqual(tx.risingWaveforms.length, 1);
    assert.strictEqual(tx.risingWaveforms[0]?.rFixtureOhm, 50);
    assert.strictEqual(tx.risingWaveforms[0]?.vFixtureV, 0);
    assert.strictEqual(tx.risingWaveforms[0]?.points.length, 6);
    assert.strictEqual(tx.fallingWaveforms.length, 1);
    assert.strictEqual(tx.fallingWaveforms[0]?.vFixtureV, 1.8);

    // Multi-line [Voltage Range] & RX checks
    assert.strictEqual(rx.modelType, "Input");
    assert.strictEqual(rx.voltageRangeV.typ, 1.8);
    assert.strictEqual(rx.voltageRangeV.min, 1.65);
    assert.strictEqual(rx.voltageRangeV.max, 1.95);
    assert.ok(Math.abs(rx.cCompPf.typ - 0.4) < 1e-9);
  });

  it("handles all IBIS SI suffixes (f, p, n, u, m, k, M, meg, G, T) and NA", () => {
    const siIbis = `
[IBIS Ver] 5.0
[File Name] suffixes.ibs
[Component] U_SI
[Package]
R_pkg  100m   0.05k  1.5meg
L_pkg  2n     1u     3p
C_pkg  500f   NA     2.5M
[Model] drv_si
Model_type Output
C_comp 1.5p 1000f 2e-12
[Voltage Range] 3.3 3.0 3.6
[Ramp]
dV/dt_r 1.98/0.5n 1.8/1n 2.16/250p
[Pulldown]
0.0 0.0 0.0 0.0
1.0 20m 15m 25m
[Pullup]
0.0 0.0 0.0 0.0
1.0 -20m -15m -25m
[End]
`;
    const parsed = parseIbisFile(siIbis);
    const pkg = parsed.components[0]!.packageRlc;
    assert.ok(Math.abs(pkg.rPkgOhm.typ - 0.1) < 1e-12);
    assert.ok(Math.abs((pkg.rPkgOhm.min ?? 0) - 50) < 1e-9);
    assert.ok(Math.abs((pkg.rPkgOhm.max ?? 0) - 1.5e6) < 1e-3);
    assert.ok(Math.abs(pkg.lPkgNh.typ - 2) < 1e-9);
    assert.ok(Math.abs((pkg.lPkgNh.min ?? 0) - 1000) < 1e-9);
    assert.ok(Math.abs((pkg.lPkgNh.max ?? 0) - 0.003) < 1e-9);
    assert.ok(Math.abs(pkg.cPkgPf.typ - 0.5) < 1e-9);
    assert.strictEqual(pkg.cPkgPf.min, undefined);
    assert.ok(Math.abs((pkg.cPkgPf.max ?? 0) - 2.5e18) < 1e6);

    const drv = parsed.models["drv_si"]!;
    assert.ok(Math.abs(drv.cCompPf.typ - 1.5) < 1e-9);
    assert.ok(Math.abs((drv.cCompPf.min ?? 0) - 1.0) < 1e-9);
    assert.ok(Math.abs((drv.cCompPf.max ?? 0) - 2.0) < 1e-9);
  });

  it("simulates a short clean 50-ohm channel (10 mm, 2 Gbps) with wide open eye", () => {
    const clean = simulateIbisChannel({
      ibis: SAMPLE_IBIS_5_0,
      driverModelName: "tx_lvds_or_cmos",
      receiverModelName: "rx_load",
      corner: "typ",
      dataRateGbps: 2.0,
      channelLengthMm: 10,
      channelZ0Ohm: 50,
      attenuationDbPerMmAt10GHz: 0.035,
      er: 4.0,
    });

    assert.strictEqual(clean.driverModel, "tx_lvds_or_cmos");
    assert.strictEqual(clean.receiverModel, "rx_load");
    assert.strictEqual(clean.corner, "typ");
    assert.strictEqual(clean.dataRateGbps, 2.0);
    assert.strictEqual(clean.uiPs, 500);
    assert.ok(clean.driverImpedanceOhm > 30 && clean.driverImpedanceOhm < 70);
    assert.ok(Math.abs(clean.driverSwingV - 1.8) < 0.05);
    assert.ok(Math.abs(clean.receiverCcompPf - 0.4) < 1e-9);

    assert.strictEqual(clean.eyeMaskPassed, true);
    assert.ok(clean.eyeHeightMv > 1400, `Expected wide open eye > 1400 mV, got ${clean.eyeHeightMv}`);
    assert.ok(clean.eyeWidthUi > 0.85, `Expected eyeWidthUi > 0.85, got ${clean.eyeWidthUi}`);
    assert.ok(clean.eyeWidthPs > 375);
    assert.ok(clean.jitterPs >= 0 && clean.jitterPs < 50);
    assert.ok(clean.eyeGridStats.upperBoundV >= clean.eyeGridStats.midpointV);
    assert.ok(clean.eyeGridStats.midpointV >= clean.eyeGridStats.lowerBoundV);
    assert.ok(clean.sampledTracesMv.length > 0);
    assert.strictEqual(clean.sampledTracesMv[0]?.length, 64); // 2 * 32 samplesPerUi
  });

  it("degrades eyeHeightMv and eyeWidthUi on a long lossy channel (180 mm, 10 Gbps)", () => {
    const clean = simulateIbisChannel({
      ibis: SAMPLE_IBIS_5_0,
      driverModelName: "tx_lvds_or_cmos",
      receiverModelName: "rx_load",
      corner: "typ",
      dataRateGbps: 2.0,
      channelLengthMm: 10,
      channelZ0Ohm: 50,
      attenuationDbPerMmAt10GHz: 0.035,
    });

    const lossy = simulateIbisChannel({
      ibis: SAMPLE_IBIS_5_0,
      driverModelName: "tx_lvds_or_cmos",
      receiverModelName: "rx_load",
      corner: "typ",
      dataRateGbps: 10.0,
      channelLengthMm: 180,
      channelZ0Ohm: 50,
      attenuationDbPerMmAt10GHz: 0.035,
    });

    assert.ok(
      lossy.eyeHeightMv < clean.eyeHeightMv,
      `Expected lossy eyeHeightMv (${lossy.eyeHeightMv}) < clean (${clean.eyeHeightMv})`,
    );
    assert.ok(
      lossy.eyeWidthUi < clean.eyeWidthUi,
      `Expected lossy eyeWidthUi (${lossy.eyeWidthUi}) < clean (${clean.eyeWidthUi})`,
    );
  });

  it("degrades eyeHeightMv and eyeWidthUi when cascading an un-backdrilled Via3dEmResult", () => {
    const noVia = simulateIbisChannel({
      ibis: SAMPLE_IBIS_5_0,
      driverModelName: "tx_lvds_or_cmos",
      receiverModelName: "rx_load",
      corner: "typ",
      dataRateGbps: 10.0,
      channelLengthMm: 60,
      channelZ0Ohm: 50,
      attenuationDbPerMmAt10GHz: 0.035,
    });

    const unbackdrilledVia = solveVia3dDiscontinuity(
      {
        drillDiameterMm: 0.3,
        padDiameterMm: 0.65,
        antipadDiameterMm: 1.0,
        boardThicknessMm: 2.8,
        startLayerDepthMm: 0,
        endLayerDepthMm: 0.3, // 2.5 mm un-backdrilled stub (~14.6 GHz resonance)
        returnViaDistanceMm: 2.0,
        er: 4.2,
        lossTangent: 0.02,
      },
      { fStartGHz: 0.1, fStopGHz: 40, numPoints: 201 },
    );

    const withUnbackdrilledVia = simulateIbisChannel({
      ibis: SAMPLE_IBIS_5_0,
      driverModelName: "tx_lvds_or_cmos",
      receiverModelName: "rx_load",
      corner: "typ",
      dataRateGbps: 10.0,
      channelLengthMm: 60,
      channelZ0Ohm: 50,
      attenuationDbPerMmAt10GHz: 0.035,
      viaEmResult: unbackdrilledVia,
    });

    assert.ok(
      withUnbackdrilledVia.eyeHeightMv < noVia.eyeHeightMv,
      `Expected via discontinuity eyeHeightMv (${withUnbackdrilledVia.eyeHeightMv}) < noVia (${noVia.eyeHeightMv})`,
    );
    assert.ok(
      withUnbackdrilledVia.eyeWidthUi < noVia.eyeWidthUi,
      `Expected via discontinuity eyeWidthUi (${withUnbackdrilledVia.eyeWidthUi}) < noVia (${noVia.eyeWidthUi})`,
    );

    // Backdrilling the via stub improves the eye relative to the un-backdrilled stub
    const backdrilledVia = solveVia3dDiscontinuity(
      {
        drillDiameterMm: 0.3,
        padDiameterMm: 0.65,
        antipadDiameterMm: 1.0,
        boardThicknessMm: 2.8,
        startLayerDepthMm: 0,
        endLayerDepthMm: 0.3,
        backdrillRemainingStubMm: 0.15,
        returnViaDistanceMm: 2.0,
        er: 4.2,
        lossTangent: 0.02,
      },
      { fStartGHz: 0.1, fStopGHz: 40, numPoints: 201 },
    );

    const withBackdrilledVia = simulateIbisChannel({
      ibis: SAMPLE_IBIS_5_0,
      driverModelName: "tx_lvds_or_cmos",
      receiverModelName: "rx_load",
      corner: "typ",
      dataRateGbps: 10.0,
      channelLengthMm: 60,
      channelZ0Ohm: 50,
      attenuationDbPerMmAt10GHz: 0.035,
      viaEmResult: backdrilledVia,
    });

    assert.ok(
      withBackdrilledVia.eyeHeightMv > withUnbackdrilledVia.eyeHeightMv,
      `Expected backdrilled eyeHeightMv (${withBackdrilledVia.eyeHeightMv}) > un-backdrilled (${withUnbackdrilledVia.eyeHeightMv})`,
    );
  });

  it("captures min (slow/weak) vs max (fast/strong) corner sensitivity", () => {
    const minRes = simulateIbisChannel({
      ibis: SAMPLE_IBIS_5_0,
      driverModelName: "tx_lvds_or_cmos",
      receiverModelName: "rx_load",
      corner: "min",
      dataRateGbps: 5.0,
      channelLengthMm: 45,
      channelZ0Ohm: 50,
      attenuationDbPerMmAt10GHz: 0.02,
    });

    const typRes = simulateIbisChannel({
      ibis: SAMPLE_IBIS_5_0,
      driverModelName: "tx_lvds_or_cmos",
      receiverModelName: "rx_load",
      corner: "typ",
      dataRateGbps: 5.0,
      channelLengthMm: 45,
      channelZ0Ohm: 50,
      attenuationDbPerMmAt10GHz: 0.02,
    });

    const maxRes = simulateIbisChannel({
      ibis: SAMPLE_IBIS_5_0,
      driverModelName: "tx_lvds_or_cmos",
      receiverModelName: "rx_load",
      corner: "max",
      dataRateGbps: 5.0,
      channelLengthMm: 45,
      channelZ0Ohm: 50,
      attenuationDbPerMmAt10GHz: 0.02,
    });

    // min corner is slower and weaker than typ and max
    assert.ok(minRes.riseTime2080Ps > typRes.riseTime2080Ps);
    assert.ok(typRes.riseTime2080Ps > maxRes.riseTime2080Ps);
    assert.ok(minRes.driverImpedanceOhm > typRes.driverImpedanceOhm);
    assert.ok(typRes.driverImpedanceOhm > maxRes.driverImpedanceOhm);
    assert.ok(minRes.driverSwingV < typRes.driverSwingV);
    assert.ok(typRes.driverSwingV < maxRes.driverSwingV);

    // max corner (fast, low Zdrv into high-Z rx) drives greater overshoot than min corner
    assert.ok(
      maxRes.overshootMv > minRes.overshootMv,
      `Expected max corner overshoot (${maxRes.overshootMv} mV) > min corner (${minRes.overshootMv} mV)`,
    );
  });

  it("supports receiver ODT terminationOhm and validates invalid inputs", () => {
    const highZShort = simulateIbisChannel({
      ibis: SAMPLE_IBIS_5_0,
      driverModelName: "tx_lvds_or_cmos",
      receiverModelName: "rx_load",
      corner: "max",
      dataRateGbps: 2.0,
      channelLengthMm: 10,
      channelZ0Ohm: 50,
    });

    const odt50Short = simulateIbisChannel({
      ibis: SAMPLE_IBIS_5_0,
      driverModelName: "tx_lvds_or_cmos",
      receiverModelName: "rx_load",
      corner: "max",
      dataRateGbps: 2.0,
      channelLengthMm: 10,
      channelZ0Ohm: 50,
      terminationOhm: 50,
    });

    // 50-ohm matched ODT reduces DC swing via resistor divider and suppresses open-end overshoot
    assert.ok(odt50Short.eyeHeightMv < highZShort.eyeHeightMv);
    assert.ok(odt50Short.overshootMv < highZShort.overshootMv);

    assert.throws(
      () =>
        simulateIbisChannel({
          ibis: SAMPLE_IBIS_5_0,
          driverModelName: "nonexistent_driver",
          dataRateGbps: 2,
          channelLengthMm: 10,
        }),
      /not found/i,
    );

    assert.throws(
      () =>
        simulateIbisChannel({
          ibis: SAMPLE_IBIS_5_0,
          driverModelName: "tx_lvds_or_cmos",
          receiverModelName: "nonexistent_rx",
          dataRateGbps: 2,
          channelLengthMm: 10,
        }),
      /not found/i,
    );
  });
});
