package Regfma1Mod026Validation {
  verification def Mod026StepValidation {
    attribute modelFile = "models/REGFMA1Light.mo";
    attribute fmuPath = "";
    attribute comtradeFile = "data/mod026_field_step.cff";
    attribute maxVRmsePu = 0.01;
    attribute maxQRmsePu = 0.05;
    attribute maxVErrPu = 0.02;
    attribute implementation = "ts://./src/mod026-validation.ts#mod026StepValidation";
    require constraint { vRmsePu <= maxVRmsePu and qRmsePu <= maxQRmsePu and vMaxErrPu <= maxVErrPu and sampleCount >= 10 }
  }
}
