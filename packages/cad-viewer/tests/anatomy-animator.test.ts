// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildAnatomyAnimationBindings,
  evaluateAnatomyAnimationFrame,
  simulatePulsatileCardioRespiratory,
} from "../src/anatomy-animator";

describe("anatomy-animator", () => {
  it("simulates realistic human Suga-Sagawa cardiac and tidal respiratory hemodynamics", () => {
    const samples = simulatePulsatileCardioRespiratory({
      durationSec: 4.0,
      dtSec: 0.002,
      heartRateBpm: 72,
      respiratoryRateBpm: 14,
    });

    assert.ok(samples.length > 1000);

    // Inspect steady-state final cardiac cycle (t in [3.0, 4.0] s)
    const lastCycle = samples.filter((s) => s.timeSec >= 3.0);
    let minP = Infinity;
    let maxP = -Infinity;
    let minV = Infinity;
    let maxV = -Infinity;
    let maxQ = -Infinity;
    let minQ = Infinity;

    for (const s of lastCycle) {
      if (s.pAortaMmhg < minP) minP = s.pAortaMmhg;
      if (s.pAortaMmhg > maxP) maxP = s.pAortaMmhg;
      if (s.vLvMl < minV) minV = s.vLvMl;
      if (s.vLvMl > maxV) maxV = s.vLvMl;
      if (s.qAortaMlPerSec > maxQ) maxQ = s.qAortaMlPerSec;
      if (s.qAortaMlPerSec < minQ) minQ = s.qAortaMlPerSec;
    }

    const pulsePressure = maxP - minP;
    const ejectionFraction = (maxV - minV) / maxV;

    assert.ok(maxP >= 100 && maxP <= 145, `Expected systolic P_aorta in [100, 145], got ${maxP}`);
    assert.ok(minP >= 65 && minP <= 95, `Expected diastolic P_aorta in [65, 95], got ${minP}`);
    assert.ok(pulsePressure > 25, `Expected pulse pressure > 25 mmHg, got ${pulsePressure}`);
    assert.ok(
      ejectionFraction >= 0.42 && ejectionFraction <= 0.72,
      `Expected EF in [0.42, 0.72], got ${ejectionFraction}`,
    );
    assert.ok(maxQ > 200, `Expected systolic peak Q_aorta > 200 mL/s, got ${maxQ}`);
    assert.ok(minQ < 1.0, `Expected diastolic Q_aorta ~ 0 mL/s, got ${minQ}`);
  });

  it("drives anisotropic heart contraction/torsion, aortic pulse, diaphragm excursion, and blood particles", () => {
    const samples = simulatePulsatileCardioRespiratory({ durationSec: 3.5, dtSec: 0.002 });
    const lastCycle = samples.filter((s) => s.timeSec >= 2.5);

    // Find peak systole (max E_LV) and end diastole (max V_LV)
    const peakSystoleSample = lastCycle.reduce((best, s) => (s.eLv > best.eLv ? s : best), lastCycle[0]!);
    const endDiastoleSample = lastCycle.reduce((best, s) => (s.vLvMl > best.vLvMl ? s : best), lastCycle[0]!);

    const sysFrame = evaluateAnatomyAnimationFrame(samples, peakSystoleSample.timeSec, { particleCount: 20 });
    const diaFrame = evaluateAnatomyAnimationFrame(samples, endDiastoleSample.timeSec, { particleCount: 20 });

    const heartSys = sysFrame.organs["FMA:7088"]!;
    const heartDia = diaFrame.organs["FMA:7088"]!;
    assert.ok(heartSys.scale[0] < heartDia.scale[0], "Heart radial scale must contract during systole");
    assert.ok(heartSys.rotationDeg[1] > heartDia.rotationDeg[1], "Heart apical twist must increase in systole");

    // Peak aortic pressure dilates aorta radially relative to diastolic nadir
    const peakBpSample = lastCycle.reduce((best, s) => (s.pAortaMmhg > best.pAortaMmhg ? s : best), lastCycle[0]!);
    const lowBpSample = lastCycle.reduce((best, s) => (s.pAortaMmhg < best.pAortaMmhg ? s : best), lastCycle[0]!);
    const aortaHigh = evaluateAnatomyAnimationFrame(samples, peakBpSample.timeSec).organs["FMA:3734"]!;
    const aortaLow = evaluateAnatomyAnimationFrame(samples, lowBpSample.timeSec).organs["FMA:3734"]!;
    assert.ok(aortaHigh.scale[0] > aortaLow.scale[0], "Aorta must distend at peak systolic pressure");

    // Peak lung inflation drops diaphragm (-Y)
    const peakLungSample = samples.reduce((best, s) => (s.vLungL > best.vLungL ? s : best), samples[0]!);
    const inspFrame = evaluateAnatomyAnimationFrame(samples, peakLungSample.timeSec, { particleCount: 20 });
    assert.ok(inspFrame.organs["FMA:13295"]!.positionOffsetM[1] < 0, "Diaphragm must descend during inspiration");
    assert.ok(inspFrame.organs["FMA:7195"]!.scale[0] > 1.0, "Lungs must expand above FRC at peak inspiration");

    // Verify blood particles advance and differentiate arterial vs venous colors
    assert.equal(sysFrame.particles.length, 20);
    const arterialParticles = sysFrame.particles.filter((p) => p.isArterial);
    const venousParticles = sysFrame.particles.filter((p) => !p.isArterial);
    assert.ok(arterialParticles.length > 0 && venousParticles.length > 0);
    assert.notEqual(arterialParticles[0]!.colorHex, venousParticles[0]!.colorHex);

    const fEarly = evaluateAnatomyAnimationFrame(samples, 0.2, { particleCount: 8, loop: false });
    const fLate = evaluateAnatomyAnimationFrame(samples, 2.2, { particleCount: 8, loop: false });
    assert.notDeepEqual(fEarly.particles[0]!.positionThreeM, fLate.particles[0]!.positionThreeM);

    const bindings = buildAnatomyAnimationBindings(samples);
    assert.equal(bindings.length, 4);
    assert.deepEqual(
      bindings.map((b) => b.componentName),
      ["Heart_FMA7088", "Aorta_FMA3734", "Lung_FMA7195", "Diaphragm_FMA13295"],
    );
  });
});
