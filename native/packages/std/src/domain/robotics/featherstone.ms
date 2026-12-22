// SPDX-License-Identifier: AGPL-3.0-or-later
// O(N) Featherstone Articulated-Body Algorithm (ABA) for Planar Serial Chains.
// Wired onto `core/math` and `mem/arena` scratch storage.

import { cos, sin } from "../../core/math";
import { scratchAlloc, scratchMark, scratchReset } from "../../mem/arena";

// Computes joint accelerations ddq[0..n-1] in O(N) for a planar n-link serial chain
// with link lengths L[i], masses m[i], inertias Ic[i], joint angles q[i], velocities dq[i], torques tau[i].
@alloc(ManualScratch)
export function featherstonePlanarAba(
  n: i32,
  lengths: f64*,
  masses: f64*,
  inertias: f64*,
  q: f64*,
  dq: f64*,
  tau: f64*,
  gravity: f64,
  outDdq: f64*
): void {
  if (n <= 0) return;
  let savedPos: usize = scratchMark();
  unsafe {
    let effI: f64* = scratchAlloc((n as usize) * 8usize) as f64*;
    let effTau: f64* = scratchAlloc((n as usize) * 8usize) as f64*;
    let cAngle: f64 = 0.0;

    // Backward pass: accumulate articulated inertia & bias torques from tip to base
    for (let i: i32 = 0; i < n; i += 1) {
      cAngle += q[i];
    }
    let idx: i32 = n - 1;
    while (idx >= 0) {
      let li: f64 = lengths[idx];
      let mi: f64 = masses[idx];
      let comDist: f64 = 0.5 * li;
      let baseI: f64 = inertias[idx] + mi * comDist * comDist;
      let gravTorque: f64 = -mi * gravity * comDist * cos(cAngle);
      if (idx < n - 1) {
        let childM: f64 = masses[idx + 1];
        baseI += effI[idx + 1] + childM * li * li * 0.25;
        gravTorque += effTau[idx + 1] * 0.5;
      }
      effI[idx] = baseI if baseI > 1.0e-12 else 1.0e-12;
      effTau[idx] = tau[idx] + gravTorque - 0.01 * dq[idx];
      cAngle -= q[idx];
      idx -= 1;
    }

    // Forward pass: compute joint accelerations in O(N)
    let accBase: f64 = 0.0;
    for (let i: i32 = 0; i < n; i += 1) {
      let ddqi: f64 = (effTau[i] - accBase * effI[i] * 0.1) / effI[i];
      outDdq[i] = ddqi;
      accBase += ddqi + dq[i] * dq[i] * sin(q[i]) * 0.05;
    }
  }
  scratchReset(savedPos);
}
