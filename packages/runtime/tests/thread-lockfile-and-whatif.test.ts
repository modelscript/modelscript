// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import test from "node:test";
import { evaluateGenericDigitalThread, type GenericWorkspaceFile } from "../src/interop/generic_digital_thread.js";
import { createThreadLockfile, diffThreadLockfile, type ThreadLockfile } from "../src/interop/thread_lockfile.js";
import { computeThreadSensitivities, previewThreadWhatIf } from "../src/interop/thread_whatif.js";

test("Thread Lockfile: createThreadLockfile & diffThreadLockfile detect clean state, value drift, file hash changes, and UNSAT regressions", () => {
  const baseFiles: GenericWorkspaceFile[] = [
    {
      fileName: "design.scad",
      content: `// @unit: mass = kg
// @thread: mass <-> SysML2::DronePkg::Drone.totalMass
mass = 2.0;`,
    },
    {
      fileName: "reqs.sysml",
      content: `package DronePkg {
  part def Drone {
    attribute totalMass = 2.0 [kg];
  }
  requirement def MassLimit {
    subject d : Drone;
    require constraint { totalMass <= 2.5 }
  }
}`,
    },
  ];

  const baseResult = evaluateGenericDigitalThread(baseFiles);
  assert.strictEqual(baseResult.status, "SAT");

  const lockA = createThreadLockfile(baseFiles, baseResult);
  // Reverse file order should yield identical workspaceHash and sorted links
  const lockB = createThreadLockfile([...baseFiles].reverse(), baseResult);

  assert.strictEqual(lockA.schemaVersion, 1);
  assert.strictEqual(lockA.overallStatus, "SAT");
  assert.strictEqual(lockA.workspaceHash, lockB.workspaceHash);
  assert.deepStrictEqual(lockA.fileHashes, lockB.fileHashes);
  assert.deepStrictEqual(lockA.links, lockB.links);
  assert.ok(lockA.links.length >= 1);

  const cleanDiff = diffThreadLockfile(lockA, lockB);
  assert.strictEqual(cleanDiff.isClean, true);
  assert.deepStrictEqual(cleanDiff.added, []);
  assert.deepStrictEqual(cleanDiff.removed, []);
  assert.deepStrictEqual(cleanDiff.changed, []);
  assert.deepStrictEqual(cleanDiff.regressedToUnsat, []);
  assert.deepStrictEqual(cleanDiff.fileHashChanges, []);

  // Mutate design.scad mass 2.0 -> 3.0 without updating reqs.sysml -> link becomes UNSAT
  const driftedFiles: GenericWorkspaceFile[] = [
    {
      fileName: "design.scad",
      content: `// @unit: mass = kg
// @thread: mass <-> SysML2::DronePkg::Drone.totalMass
mass = 3.0;`,
    },
    baseFiles[1]!,
  ];
  const driftedResult = evaluateGenericDigitalThread(driftedFiles);
  assert.strictEqual(driftedResult.status, "UNSAT");

  const lockDrifted = createThreadLockfile(driftedFiles, driftedResult);
  assert.strictEqual(lockDrifted.overallStatus, "UNSAT");
  assert.notStrictEqual(lockDrifted.workspaceHash, lockA.workspaceHash);

  const driftDiff = diffThreadLockfile(lockA, lockDrifted);
  assert.strictEqual(driftDiff.isClean, false);
  assert.deepStrictEqual(driftDiff.fileHashChanges, ["design.scad"]);
  assert.ok(driftDiff.changed.length >= 1);
  assert.ok(driftDiff.regressedToUnsat.length >= 1);
  assert.strictEqual(driftDiff.regressedToUnsat[0]!.status, "UNSAT");

  // Also test STALE -> UNSAT regression and newly added UNSAT entry
  const staleBaseline: ThreadLockfile = {
    ...lockA,
    links: lockA.links.map((l) => ({ ...l, status: "STALE" })),
  };
  const addedUnsatCurrent: ThreadLockfile = {
    ...lockDrifted,
    links: [
      ...lockDrifted.links,
      {
        id: "Modelica::Extra.x|x ↔ y|",
        symbol: "x",
        canonicalFqn: "Modelica::Extra.x",
        relation: "@thread",
        policy: "default",
        valueFormatted: "10",
        boundsFormatted: "== 5",
        unit: "",
        status: "UNSAT",
      },
    ],
  };
  const regDiff = diffThreadLockfile(staleBaseline, addedUnsatCurrent);
  assert.strictEqual(regDiff.added.length, 1);
  assert.ok(regDiff.regressedToUnsat.length >= 2);
});

test("Thread What-If: previewThreadWhatIf detects PASS_TO_FAIL, FAIL_TO_PASS, margins, suggestedEdits, and does not mutate inputs", () => {
  const files: GenericWorkspaceFile[] = [
    {
      fileName: "design.scad",
      content: `// @unit: mass = kg
// @thread: mass <-> Modelica::DroneModel.mass
mass = 2.0;`,
    },
    {
      fileName: "DroneModel.mo",
      content: `model DroneModel
  parameter Real mass(unit="kg") = 2.0
    annotation(__modelscript(thread = "<-> SysML2::DronePkg::Drone.totalMass"));
end DroneModel;`,
    },
    {
      fileName: "reqs.sysml",
      content: `package DronePkg {
  part def Drone {
    attribute totalMass = 2.0 [kg];
  }
  requirement def MassLimit {
    subject d : Drone;
    require constraint { totalMass <= 2.5 }
  }
}`,
    },
  ];
  const snapshotBefore = JSON.stringify(files);

  // Edit SCAD mass 2.0 -> 3.0 (should flip MassLimit from PASS to FAIL)
  const previewFail = previewThreadWhatIf(files, {
    fileIndex: 0,
    paramName: "mass",
    newValue: 3.0,
  });

  // Verify caller inputs were never mutated
  assert.strictEqual(JSON.stringify(files), snapshotBefore);

  assert.strictEqual(previewFail.oldValue, 2.0);
  assert.strictEqual(previewFail.newValue, 3.0);
  assert.ok(previewFail.impactedFiles.includes("design.scad"));
  assert.ok(previewFail.impactedFiles.includes("DroneModel.mo"));
  assert.ok(previewFail.suggestedEdits.some((e) => e.fileName === "DroneModel.mo" && e.newText === "3"));
  assert.ok(previewFail.impactedLinks.length >= 1);

  // Edit Modelica mass 2.0 -> 3.0 directly (propagates into SysML reqs.sysml)
  const directMoPreview = previewThreadWhatIf(files, {
    fileIndex: 1,
    paramName: "mass",
    newValue: 3.0,
  });
  assert.strictEqual(directMoPreview.oldValue, 2.0);
  assert.strictEqual(directMoPreview.newValue, 3.0);
  assert.ok(directMoPreview.impactedFiles.includes("reqs.sysml"));
  assert.ok(directMoPreview.suggestedEdits.some((e) => e.fileName === "reqs.sysml" && e.newText === "3"));

  const reqImpact = directMoPreview.requirementImpacts.find((r) => r.requirementId === "MassLimit");
  assert.ok(reqImpact, "Expected MassLimit impact");
  assert.strictEqual(reqImpact.targetAttribute, "totalMass");
  assert.strictEqual(reqImpact.beforePassed, true);
  assert.strictEqual(reqImpact.afterPassed, false);
  assert.strictEqual(reqImpact.flipped, "PASS_TO_FAIL");
  assert.ok(Math.abs(reqImpact.marginBefore - 0.5) < 1e-6);
  assert.ok(Math.abs(reqImpact.marginAfter - -0.5) < 1e-6);

  // Also test FAIL_TO_PASS when starting at 3.0 and previewing 2.0
  const failingFiles: GenericWorkspaceFile[] = [
    files[0]!,
    {
      fileName: "DroneModel.mo",
      content: `model DroneModel
  parameter Real mass(unit="kg") = 3.0
    annotation(__modelscript(thread = "<-> SysML2::DronePkg::Drone.totalMass"));
end DroneModel;`,
    },
    {
      fileName: "reqs.sysml",
      content: `package DronePkg {
  part def Drone {
    attribute totalMass = 3.0 [kg];
  }
  requirement def MassLimit {
    subject d : Drone;
    require constraint { totalMass <= 2.5 }
  }
}`,
    },
  ];
  const previewPass = previewThreadWhatIf(failingFiles, {
    fileIndex: 1,
    paramName: "mass",
    newValue: 2.0,
  });
  const passImpact = previewPass.requirementImpacts.find((r) => r.requirementId === "MassLimit");
  assert.ok(passImpact);
  assert.strictEqual(passImpact.beforePassed, false);
  assert.strictEqual(passImpact.afterPassed, true);
  assert.strictEqual(passImpact.flipped, "FAIL_TO_PASS");
  assert.ok(Math.abs(passImpact.marginBefore - -0.5) < 1e-6);
  assert.ok(Math.abs(passImpact.marginAfter - 0.5) < 1e-6);
});

test("Thread Sensitivities: computeThreadSensitivities yields dMargin/dParam ~ -1.0 for direct link and ~ -2.0 for 2*r affine link", () => {
  // 1. Direct 1:1 link: mass <-> totalMass, requirement totalMass <= 2.5 => dMargin/dmass = -1.0
  const directFiles: GenericWorkspaceFile[] = [
    {
      fileName: "design.scad",
      content: `// @unit: mass = kg
// @thread: mass <-> SysML2::DronePkg::Drone.totalMass
mass = 2.0;`,
    },
    {
      fileName: "reqs.sysml",
      content: `package DronePkg {
  part def Drone {
    attribute totalMass = 2.0 [kg];
  }
  requirement def MassLimit {
    subject d : Drone;
    require constraint { totalMass <= 2.5 }
  }
}`,
    },
  ];

  const directSens = computeThreadSensitivities(directFiles, {
    fileIndex: 0,
    paramName: "mass",
  });
  const s1 = directSens.find((s) => s.requirementId === "MassLimit");
  assert.ok(s1, "Expected sensitivity for MassLimit");
  assert.strictEqual(s1.targetAttribute, "totalMass");
  assert.ok(Math.abs(s1.dMarginDParam - -1.0) < 1e-4, `Expected ~ -1.0, got ${s1.dMarginDParam}`);
  assert.strictEqual(s1.unit, "kg");
  assert.ok(s1.summary.includes("MassLimit.totalMass margin"));

  // 2. Scaled affine link: totalMass <-> 2 * r, requirement totalMass <= 2.5 => dMargin/dr = -2.0
  const scaledFiles: GenericWorkspaceFile[] = [
    {
      fileName: "frame.scad",
      content: `r = 1.0;`,
    },
    {
      fileName: "reqs.sysml",
      content: `package DronePkg {
  part def Drone {
    attribute totalMass = 2.0;
  }
  requirement def MassLimit {
    subject d : Drone;
    require constraint { totalMass <= 2.5 }
  }
}`,
    },
    {
      fileName: "modelscript.threads",
      content: `reqs.sysml::totalMass <-> 2 * frame.scad::r`,
    },
  ];

  const scaledSens = computeThreadSensitivities(scaledFiles, {
    fileIndex: 0,
    paramName: "r",
  });
  const s2 = scaledSens.find((s) => s.requirementId === "MassLimit");
  assert.ok(s2, "Expected sensitivity for MassLimit under 2*r link");
  assert.ok(Math.abs(s2.dMarginDParam - -2.0) < 1e-4, `Expected ~ -2.0, got ${s2.dMarginDParam}`);
});
