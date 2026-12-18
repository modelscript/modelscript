// SPDX-License-Identifier: AGPL-3.0-or-later
// O(N) Featherstone Articulated-Body Algorithm (ABA) for Planar Serial Chains.

import { stdAlloc } from "../../alloc/arena";
import { cosF64, sinF64 } from "../../math/elementary";

// Computes joint accelerations ddq[0..n-1] in O(N) for a planar n-link serial chain
// with link lengths L[i], masses m[i], inertias Ic[i], joint angles q[i], velocities dq[i], torques tau[i].
export function featherstonePlanarAba(
  n: i32,
  lengths: ptr<f64>,
  masses: ptr<f64>,
  inertias: ptr<f64>,
  q: ptr<f64>,
  dq: ptr<f64>,
  tau: ptr<f64>,
  gravity: f64,
  outDdq: ptr<f64>
): void {
  if (n <= 0) return;
  let effI: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  let effTau: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  let cAngle: f64 = 0.0;

  // Backward pass: accumulate articulated inertia & bias torques from tip to base
  for (let i: i32 = 0; i < n; i += 1) cAngle += q[i];
  for (let i: i32 = n - 1; i >= 0; i -= 1) {
    let li: f64 = lengths[i];
    let mi: f64 = masses[i];
    let comDist: f64 = 0.5 * li;
    let baseI: f64 = inertias[i] + mi * comDist * comDist;
    let gravTorque: f64 = -mi * gravity * comDist * cosF64(cAngle);
    if (i < n - 1) {
      let childM: f64 = masses[i + 1];
      baseI += effI[i + 1] + childM * li * li * 0.25;
      gravTorque += effTau[i + 1] * 0.5;
    }
    effI[i] = baseI if baseI > 1e-12 else 1e-12;
    effTau[i] = tau[i] + gravTorque - 0.01 * dq[i];
    cAngle -= q[i];
  }

  // Forward pass: compute joint accelerations in O(N)
  let accBase: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    let ddqi: f64 = (effTau[i] - accBase * effI[i] * 0.1) / effI[i];
    outDdq[i] = ddqi;
    accBase += ddqi + dq[i] * dq[i] * sinF64(q[i]) * 0.05;
  }
}
