// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  extractSimulinkClosedLoopPlant,
  extractSimulinkKernelSpec,
  validateSimulink,
  verifySimulinkFormal,
} from "../src/index.js";

describe("Simulink Formal Verifier, Kernel & Closed-Loop Extractors (@modelscript/simulink)", () => {
  it("detects algebraic loops (SIMULINK_ALGEBRAIC_LOOP) and clears when broken by UnitDelay", () => {
    const algebraicLoopMdl = `Model {
  Name "AlgebraicLoop"
  System {
    Name "AlgebraicLoop"
    Block {
      BlockType Sum
      Name "Sum1"
      Inputs "+-"
    }
    Block {
      BlockType Gain
      Name "G1"
      Gain 2.0
    }
    Block {
      BlockType Constant
      Name "Ref"
      Value 1.0
    }
    Line {
      SrcBlock "Ref"
      SrcPort 1
      DstBlock "Sum1"
      DstPort 1
    }
    Line {
      SrcBlock "Sum1"
      SrcPort 1
      DstBlock "G1"
      DstPort 1
    }
    Line {
      SrcBlock "G1"
      SrcPort 1
      DstBlock "Sum1"
      DstPort 2
    }
  }
}`;

    const badRes = verifySimulinkFormal(algebraicLoopMdl);
    assert.equal(badRes.verified, false);
    const loopDiag = badRes.diagnostics.find((d) => d.code === "SIMULINK_ALGEBRAIC_LOOP");
    assert.ok(loopDiag, "Expected SIMULINK_ALGEBRAIC_LOOP diagnostic");
    assert.equal(loopDiag.severity, "error");
    assert.ok(loopDiag.line > 0);
    assert.ok(loopDiag.message.includes("Sum1") && loopDiag.message.includes("G1"));

    const unitDelayBrokenMdl = `Model {
  Name "DelayedLoop"
  System {
    Name "DelayedLoop"
    Block {
      BlockType Constant
      Name "Ref"
      Value 1.0
    }
    Block {
      BlockType Sum
      Name "Sum1"
      Inputs "+-"
    }
    Block {
      BlockType Gain
      Name "G1"
      Gain 0.5
    }
    Block {
      BlockType UnitDelay
      Name "UD1"
      InitialCondition 0.0
    }
    Line {
      SrcBlock "Ref"
      SrcPort 1
      DstBlock "Sum1"
      DstPort 1
    }
    Line {
      SrcBlock "Sum1"
      SrcPort 1
      DstBlock "G1"
      DstPort 1
    }
    Line {
      SrcBlock "G1"
      SrcPort 1
      DstBlock "UD1"
      DstPort 1
    }
    Line {
      SrcBlock "UD1"
      SrcPort 1
      DstBlock "Sum1"
      DstPort 2
    }
  }
}`;

    const goodRes = verifySimulinkFormal(unitDelayBrokenMdl);
    assert.equal(goodRes.verified, true);
    assert.equal(goodRes.diagnostics.length, 0);
  });

  it("detects division by zero (SIMULINK_DIV_BY_ZERO) on Divide and Product blocks", () => {
    const divZeroMdl = `Model {
  Name "DivZero"
  System {
    Name "DivZero"
    Block {
      BlockType Constant
      Name "Num"
      Value 10.0
    }
    Block {
      BlockType Constant
      Name "ZeroDen"
      Value 0.0
    }
    Block {
      BlockType Divide
      Name "Div1"
      Inputs "*/"
    }
    Block {
      BlockType Outport
      Name "Out1"
      Port 1
    }
    Line {
      SrcBlock "Num"
      SrcPort 1
      DstBlock "Div1"
      DstPort 1
    }
    Line {
      SrcBlock "ZeroDen"
      SrcPort 1
      DstBlock "Div1"
      DstPort 2
    }
    Line {
      SrcBlock "Div1"
      SrcPort 1
      DstBlock "Out1"
      DstPort 1
    }
  }
}`;

    const divRes = verifySimulinkFormal(divZeroMdl);
    assert.equal(divRes.verified, false);
    const divDiag = divRes.diagnostics.find((d) => d.code === "SIMULINK_DIV_BY_ZERO");
    assert.ok(divDiag, "Expected SIMULINK_DIV_BY_ZERO diagnostic for Divide");
    assert.equal(divDiag.blockName, "Div1");

    const reciprocalProductMdl = `Model {
  Name "ReciprocalZero"
  System {
    Name "ReciprocalZero"
    Block {
      BlockType Constant
      Name "ZeroSrc"
      Value 0
    }
    Block {
      BlockType Product
      Name "Inv1"
      Inputs "/"
    }
    Line {
      SrcBlock "ZeroSrc"
      SrcPort 1
      DstBlock "Inv1"
      DstPort 1
    }
  }
}`;
    const invRes = verifySimulinkFormal(reciprocalProductMdl);
    assert.equal(invRes.verified, false);
    assert.ok(invRes.diagnostics.some((d) => d.code === "SIMULINK_DIV_BY_ZERO" && d.blockName === "Inv1"));

    const safeDivMdl = divZeroMdl.replace("Value 0.0", "Value 2.0");
    const safeRes = verifySimulinkFormal(safeDivMdl);
    assert.equal(safeRes.verified, true);
    assert.equal(safeRes.diagnostics.length, 0);
  });

  it("detects invalid Saturation bounds (SIMULINK_SATURATION_INVALID)", () => {
    const invalidSatMdl = `Model {
  Name "InvalidSat"
  System {
    Name "InvalidSat"
    Block {
      BlockType Inport
      Name "x"
      Port 1
    }
    Block {
      BlockType Saturate
      Name "Sat1"
      LowerLimit 10.0
      UpperLimit -5.0
    }
    Block {
      BlockType Outport
      Name "y"
      Port 1
    }
    Line {
      SrcBlock "x"
      SrcPort 1
      DstBlock "Sat1"
      DstPort 1
    }
    Line {
      SrcBlock "Sat1"
      SrcPort 1
      DstBlock "y"
      DstPort 1
    }
  }
}`;

    const badRes = verifySimulinkFormal(invalidSatMdl);
    assert.equal(badRes.verified, false);
    const satDiag = badRes.diagnostics.find((d) => d.code === "SIMULINK_SATURATION_INVALID");
    assert.ok(satDiag, "Expected SIMULINK_SATURATION_INVALID diagnostic");
    assert.equal(satDiag.blockName, "Sat1");
    assert.ok(satDiag.message.includes("LowerLimit (10)"));

    const validSatMdl = invalidSatMdl
      .replace("LowerLimit 10.0", "LowerLimit -10.0")
      .replace("UpperLimit -5.0", "UpperLimit 5.0");
    const goodRes = verifySimulinkFormal(validSatMdl);
    assert.equal(goodRes.verified, true);
  });

  it("propagates Unit / OutUnit annotations along Lines and reports SIMULINK_DIM_MISMATCH", () => {
    const dimMismatchMdl = `Model {
  Name "UnitMismatch"
  System {
    Name "UnitMismatch"
    Block {
      BlockType Constant
      Name "Distance"
      Value 10.0
      OutUnit "m"
    }
    Block {
      BlockType Constant
      Name "Duration"
      Value 2.0
      Unit "s"
    }
    Block {
      BlockType Sum
      Name "BadAdd"
      Inputs "++"
    }
    Block {
      BlockType Outport
      Name "Result"
      Port 1
    }
    Line {
      SrcBlock "Distance"
      SrcPort 1
      DstBlock "BadAdd"
      DstPort 1
    }
    Line {
      SrcBlock "Duration"
      SrcPort 1
      DstBlock "BadAdd"
      DstPort 2
    }
    Line {
      SrcBlock "BadAdd"
      SrcPort 1
      DstBlock "Result"
      DstPort 1
    }
  }
}`;

    const badRes = verifySimulinkFormal(dimMismatchMdl);
    assert.equal(badRes.verified, false);
    const dimDiag = badRes.diagnostics.find((d) => d.code === "SIMULINK_DIM_MISMATCH");
    assert.ok(dimDiag, "Expected SIMULINK_DIM_MISMATCH diagnostic");
    assert.equal(badRes.blockUnits["Distance"], "m");
    assert.equal(badRes.blockUnits["Duration"], "s");

    const consistentUnitsMdl = `Model {
  Name "ConsistentVelocity"
  System {
    Name "ConsistentVelocity"
    Block {
      BlockType Constant
      Name "Distance"
      Value 10.0
      Unit "m"
    }
    Block {
      BlockType Constant
      Name "Duration"
      Value 2.0
      Unit "s"
    }
    Block {
      BlockType Divide
      Name "Velocity"
      Inputs "*/"
    }
    Block {
      BlockType Gain
      Name "Scale"
      Gain 1.5
    }
    Block {
      BlockType Outport
      Name "OutVel"
      Port 1
      OutUnit "m/s"
    }
    Line {
      SrcBlock "Distance"
      SrcPort 1
      DstBlock "Velocity"
      DstPort 1
    }
    Line {
      SrcBlock "Duration"
      SrcPort 1
      DstBlock "Velocity"
      DstPort 2
    }
    Line {
      SrcBlock "Velocity"
      SrcPort 1
      DstBlock "Scale"
      DstPort 1
    }
    Line {
      SrcBlock "Scale"
      SrcPort 1
      DstBlock "OutVel"
      DstPort 1
    }
  }
}`;

    const goodRes = verifySimulinkFormal(consistentUnitsMdl);
    assert.equal(goodRes.verified, true);
    assert.equal(goodRes.diagnostics.length, 0);
  });

  it("extracts algebraic kernel specs via extractSimulinkKernelSpec", () => {
    const kernelMdl = `Model {
  Name "AffineKernel"
  System {
    Name "AffineKernel"
    Block {
      BlockType Inport
      Name "x"
      Port 1
    }
    Block {
      BlockType Gain
      Name "G1"
      Gain 2
    }
    Block {
      BlockType Constant
      Name "Bias"
      Value 1
    }
    Block {
      BlockType Sum
      Name "Add1"
      Inputs "++"
    }
    Block {
      BlockType Saturate
      Name "Clamp"
      LowerLimit -10
      UpperLimit 10
    }
    Block {
      BlockType Outport
      Name "y"
      Port 1
    }
    Line {
      SrcBlock "x"
      SrcPort 1
      DstBlock "G1"
      DstPort 1
    }
    Line {
      SrcBlock "G1"
      SrcPort 1
      DstBlock "Add1"
      DstPort 1
    }
    Line {
      SrcBlock "Bias"
      SrcPort 1
      DstBlock "Add1"
      DstPort 2
    }
    Line {
      SrcBlock "Add1"
      SrcPort 1
      DstBlock "Clamp"
      DstPort 1
    }
    Line {
      SrcBlock "Clamp"
      SrcPort 1
      DstBlock "y"
      DstPort 1
    }
  }
}`;

    const spec = extractSimulinkKernelSpec(kernelMdl);
    assert.deepEqual(spec.inputs, ["x"]);
    assert.equal(spec.outputExpr, "2 * x + 1");
    assert.deepEqual(spec.saturation, { min: -10, max: 10 });
  });

  it("extracts closed-loop plant spec via extractSimulinkClosedLoopPlant", () => {
    const plantMdl = `Model {
  Name "DiscreteThermalPlant"
  System {
    Name "DiscreteThermalPlant"
    Block {
      BlockType Inport
      Name "u"
      Port 1
    }
    Block {
      BlockType UnitDelay
      Name "x"
      InitialCondition 20.0
      LowerSaturationLimit 0.0
      UpperSaturationLimit 100.0
    }
    Block {
      BlockType Gain
      Name "Decay"
      Gain 0.8
    }
    Block {
      BlockType Gain
      Name "InputGain"
      Gain 0.2
    }
    Block {
      BlockType Sum
      Name "NextStateSum"
      Inputs "++"
    }
    Block {
      BlockType Outport
      Name "y"
      Port 1
    }
    Line {
      SrcBlock "x"
      SrcPort 1
      DstBlock "Decay"
      DstPort 1
    }
    Line {
      SrcBlock "u"
      SrcPort 1
      DstBlock "InputGain"
      DstPort 1
    }
    Line {
      SrcBlock "Decay"
      SrcPort 1
      DstBlock "NextStateSum"
      DstPort 1
    }
    Line {
      SrcBlock "InputGain"
      SrcPort 1
      DstBlock "NextStateSum"
      DstPort 2
    }
    Line {
      SrcBlock "NextStateSum"
      SrcPort 1
      DstBlock "x"
      DstPort 1
    }
    Line {
      SrcBlock "x"
      SrcPort 1
      DstBlock "y"
      DstPort 1
    }
  }
}`;

    const plant = extractSimulinkClosedLoopPlant(plantMdl);
    assert.equal(plant.stateVar, "x");
    assert.equal(plant.ctrlVar, "u");
    assert.equal(plant.stateInit, 20);
    assert.equal(plant.nextExpr, "0.8 * x + 0.2 * u");
    assert.equal(plant.safeMin, 0);
    assert.equal(plant.safeMax, 100);
  });

  it("surfaces formal verifier diagnostics through validateSimulink LSP validation", () => {
    const invalidLspMdl = `Model {
  Name "LspFormalChecks"
  System {
    Name "LspFormalChecks"
    Block {
      BlockType Constant
      Name "Src"
      Value 5.0
      Unit "V"
    }
    Block {
      BlockType Saturate
      Name "BadSat"
      LowerLimit 5.0
      UpperLimit 1.0
      Unit "A"
    }
    Line {
      SrcBlock "Src"
      SrcPort 1
      DstBlock "BadSat"
      DstPort 1
    }
  }
}`;

    const lspDiags = validateSimulink(invalidLspMdl, "LspFormalChecks.mdl");
    const codes = lspDiags.map((d) => d.code);
    assert.ok(codes.includes("SIMULINK_SATURATION_INVALID"), "LSP must surface SIMULINK_SATURATION_INVALID");
    assert.ok(codes.includes("SIMULINK_DIM_MISMATCH"), "LSP must surface SIMULINK_DIM_MISMATCH");
  });
});
