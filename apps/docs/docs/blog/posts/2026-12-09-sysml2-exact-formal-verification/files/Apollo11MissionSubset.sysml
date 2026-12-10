// Copyright (c) 2026 AIRBUS and its affiliates.
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.
//
// Self-contained formal-verification subset extracted and adapted from:
//   https://github.com/airbus/apollo-11-sysml-v2
//   (CalculationsPackage, TechnicalComponentsPackage, AnalysisPackage,
//    MissionRequirementsPackage) with explicit mission-rule, staging, and
//    dimensional constraints for browser WASM verification in ModelScript.

package Apollo11MissionSubset {
  doc /*
   * Apollo 11 (AS-506 / CSM-107 / LM-5) Mass, Power & Trajectory Budget
   *
   * Grounded in Airbus's Apollo 11 SysML v2 model and Apollo 11 flight rules:
   *   1. 4-parameter Tsiolkovsky rocket equation (`calculateDeltaV`), power
   *      margin rollup, hierarchical spacecraft BOM, and `satisfy` links.
   *   2. Mixed ISQ/SI units ([g], [kg], [W], [kW], [kN], [m/s], [min], [h])
   *      normalized with exact BigInt Rational scale factors.
   *   3. Apollo Mission Rules over Enum + Boolean + Integer variability
   *      (3 SM fuel cells for TLI commit, 600 W CM Ag-Zn battery contingency,
   *      free-return vs. hybrid abort-guidance coupling) solved via Lazy CDCL(T).
   *   4. Nominal SAT baseline (46 t illustrative separated CSM+LM ceiling)
   *      vs. Airbus's `SaturnV.payloadToLunarTransferOrbit = 43500 [kg]`
   *      figure, isolating the 3-element Minimal UNSAT Core:
   *        { spacecraftMassFloors, tliPayloadRollup, maxTliPayloadMass }.
   */

  private import ScalarValues::*;
  private import ISQ::*;
  private import SI::*;
  private import NumericalFunctions::*;

  enum def TliTrajectoryMode {
    enum FreeReturn;
    enum HybridNonFreeReturn;
  }

  enum def PowerBusMode {
    enum FuelCellNominal;
    enum BatteryContingency;
  }

  // Matches Airbus Analysis/CalculationsPackage.sysml line 104 (4 required `in` params:
  // Isp in seconds * standard gravity g0, rather than 3-param effective exhaust velocity ve).
  // Airbus's repo calls calculateDeltaV(isp, initialMass, finalMass) at lines 123 & 134,
  // omitting `g0`—caught statically by ModelScript's S3015 arity/signature check.
  calc def calculateDeltaV {
    in isp : DurationValue;
    in g0 :> ISQ::acceleration;
    in m0 :> ISQ::mass;
    in mf :> ISQ::mass;
    return deltaV :> ISQ::speed = isp * g0 * ln(m0 / mf);
  }

  calc def calculatePowerMargin {
    in sourcePower :> ISQ::power;
    in totalLoadPower :> ISQ::power;
    return powerMargin :> ISQ::power = sourcePower - totalLoadPower;
  }

  // --- Symbolic Trade-Space & Formal Budget Scope (19 Asserted Constraints) ---
  part def Apollo11MissionBudget {
    // Discrete mission & redundancy configuration choices
    attribute trajectoryMode : TliTrajectoryMode;
    attribute powerMode : PowerBusMode;
    attribute dualGuidanceRedundant : Boolean;
    attribute activeFuelCells : Integer;

    // Spacecraft & adapter mass attributes (ISQ::mass)
    attribute cmMass : MassValue;
    attribute smDryMass : MassValue;
    attribute smPropellantMass : MassValue;
    attribute csmMass : MassValue;
    attribute lmDescentMass : MassValue;
    attribute lmAscentMass : MassValue;
    attribute lmMass : MassValue;
    attribute adapterMass : MassValue;
    attribute tliPayloadMass : MassValue;
    attribute totalTliStackMass : MassValue;
    attribute lunarSampleMass : MassValue;

    // Electrical power & propulsion attributes (ISQ::power / force)
    attribute csmPowerGenerated : PowerValue;
    attribute csmPowerLoad : PowerValue;
    attribute lmPowerGenerated : PowerValue;
    attribute lmPowerLoad : PowerValue;
    attribute csmPowerMargin : PowerValue;
    attribute lmPowerMargin : PowerValue;
    attribute smMaxThrust : ForceValue;

    // Trajectory, landing & orbital occultation bounds
    attribute verticalLandingVelocity : SpeedValue;
    attribute horizontalLandingVelocity : SpeedValue;
    attribute tliDeltaVAccuracy : SpeedValue;
    attribute tliTransitTime : DurationValue;
    attribute maxBlackoutDuration : DurationValue;

    // 1. Apollo Mission Rules: SM H2/O2 fuel cells, CM Ag-Zn entry batteries & abort guidance
    assert constraint fuelCellCountBounds {
      activeFuelCells >= 1 and activeFuelCells <= 3
    }
    assert constraint tliCommitFuelCellRule {
      (powerMode == PowerBusMode::FuelCellNominal) implies (activeFuelCells == 3)
    }
    assert constraint contingencyBatteryCap {
      (powerMode == PowerBusMode::BatteryContingency) implies (csmPowerGenerated <= 600 [W])
    }
    assert constraint freeReturnTransitWindow {
      (trajectoryMode == TliTrajectoryMode::FreeReturn) implies (tliTransitTime >= 70 [h] and tliTransitTime <= 76 [h])
    }
    assert constraint hybridAbortGuidanceRule {
      (trajectoryMode == TliTrajectoryMode::HybridNonFreeReturn) implies (dualGuidanceRedundant and tliTransitTime <= 68 [h])
    }

    // 2. CSM-107 & LM-5 hardware mass bounds (Airbus TechnicalComponentsPackage)
    assert constraint cmAndSmComponentBounds {
      cmMass >= 5840 [kg] and cmMass <= 6000 [kg] and
      smDryMass >= 6160 [kg] and smPropellantMass >= 18440 [kg]
    }
    assert constraint lmStageComponentBounds {
      lmDescentMass >= 10350 [kg] and lmDescentMass <= 10600 [kg] and
      lmAscentMass >= 4590 [kg] and lmAscentMass <= 4800 [kg]
    }
    assert constraint spacecraftMassFloors {
      csmMass >= 30440 [kg] and lmMass >= 14940 [kg]
    }
    assert constraint slaAndSampleMasses {
      adapterMass >= 1840 [kg] and adapterMass <= 1900 [kg] and
      lunarSampleMass >= 20000 [g] and lunarSampleMass <= 25000 [g]
    }

    // 3. Electrical power margins (3 SM PC3A-2 fuel cells; 6 LM Ag-Zn lunar-ops batteries)
    assert constraint csmPowerBudget {
      csmPowerGenerated >= 3 [kW] and csmPowerGenerated <= 3200 [W] and
      csmPowerLoad >= 2500 [W] and csmPowerMargin <= csmPowerGenerated - csmPowerLoad
    }
    assert constraint lmBatteryPowerBudget {
      lmPowerGenerated >= 2800 [W] and lmPowerGenerated <= 3000 [W] and
      lmPowerLoad >= 2200 [W] and lmPowerMargin <= lmPowerGenerated - lmPowerLoad
    }
    assert constraint positivePowerMargins {
      csmPowerMargin >= 400 [W] and lmPowerMargin >= 500 [W]
    }
    assert constraint serviceModulePropulsion {
      smMaxThrust >= 91 [kN] and smMaxThrust <= 95 [kN]
    }

    // 4. Touchdown, TLI accuracy & 110 km Low Lunar Orbit farside LOS occultation (~46.1 min)
    //    (Note: Airbus HLR-R004 wrote `<= 10 [min]`, which violates LLO Keplerian geometry without a relay)
    assert constraint lunarLandingEnvelope {
      verticalLandingVelocity >= 0 [m/s] and verticalLandingVelocity <= 2 [m/s] and
      horizontalLandingVelocity >= 0 [m/s] and horizontalLandingVelocity <= 0.5 [m/s]
    }
    assert constraint tliAccuracyAndTransit {
      tliDeltaVAccuracy >= 0 [m/s] and tliDeltaVAccuracy <= 0.5 [m/s] and
      tliTransitTime >= 70 [h] and tliTransitTime <= 76 [h]
    }
    assert constraint lunarFarsideOccultation {
      maxBlackoutDuration >= 42 [min] and maxBlackoutDuration <= 48 [min]
    }

    // 5. Separated CSM+LM payload (45,380 kg) + SLA carried through S-IVB TLI burn (47,220 kg)
    assert constraint tliPayloadRollup {
      tliPayloadMass >= csmMass + lmMass
    }
    assert constraint fullTliStackWithAdapter {
      totalTliStackMass >= tliPayloadMass + adapterMass and totalTliStackMass <= 48500 [kg]
    }

    // 1-CLICK EXPERIMENT: Lower 46000 [kg] (illustrative separated spacecraft allowance)
    // to Airbus's `SaturnV.payloadToLunarTransferOrbit` figure (`43500 [kg]`)
    // to isolate the irreducible 3-element Minimal UNSAT Core:
    //   { spacecraftMassFloors, tliPayloadRollup, maxTliPayloadMass }
    assert constraint maxTliPayloadMass {
      tliPayloadMass <= 46000 [kg]
    }
  }

  // --- Concrete Apollo 11 Hardware BOM & Requirement Traceability ---
  requirement <'HLR-R002'> LunarLanderSoftLandingReq {
    doc /* LM-5 Eagle vertical touchdown velocity at Tranquility Base shall not exceed 2 m/s. */
    require constraint {
      touchdownVerticalSpeed <= 2 [m/s]
    }
  }

  requirement <'HLR-R003'> TransLunarInjectionPayloadReq {
    doc /* Separated CSM-107 + LM-5 spacecraft mass shall stay within Saturn V SA-506 TLI allocation. */
    require constraint {
      injectedCsmLmMass <= 46000 [kg]
    }
  }

  requirement <'HLR-R006'> LunarSampleReturnReq {
    doc /* Crew shall return at least 20,000 g (20 kg) of documented lunar surface samples. */
    require constraint {
      returnedSamples >= 20000 [g]
    }
  }

  requirement <'SYS-PWR-01'> CsmFuelCellBusReq {
    doc /* Service Module three-fuel-cell bus shall supply at least 3 kW continuous capability. */
    require constraint {
      csmFuelCellBus >= 3 [kW]
    }
  }

  part apollo11FlightStack {
    part csm {
      part commandModule {
        attribute mass : MassValue = 5840 [kg];
        attribute power : PowerValue = 2000 [W];
      }
      part serviceModule {
        attribute mass : MassValue = 24600 [kg];
        attribute power : PowerValue = 500 [W];
      }
    }
    part lunarModule {
      part descentStage {
        attribute mass : MassValue = 10350 [kg];
        attribute power : PowerValue = 1000 [W];
      }
      part ascentStage {
        attribute mass : MassValue = 4590 [kg];
        attribute power : PowerValue = 1200 [W];
      }
    }
    part spacecraftLmAdapter {
      attribute mass : MassValue = 1840 [kg];
      attribute power : PowerValue = 0 [W];
    }

    attribute injectedCsmLmMass : MassValue = 45380 [kg];
    attribute fullTliStackMass : MassValue = 47220 [kg];
    attribute csmFuelCellBus : PowerValue = 3 [kW];
    attribute returnedSamples : MassValue = 21550 [g];
    attribute touchdownVerticalSpeed : SpeedValue = 0.45 [m/s];
    // Live 4-parameter Tsiolkovsky & power margin calls (try removing `9.80665 [m/s^2]` to see S3015)
    attribute spsTliBurnDeltaV : SpeedValue = calculateDeltaV(314 [s], 9.80665 [m/s^2], 45380 [kg], 26940 [kg]);
    attribute csmNominalPowerMargin : PowerValue = calculatePowerMargin(3 [kW], 2500 [W]);

    satisfy LunarLanderSoftLandingReq by apollo11FlightStack;
    satisfy TransLunarInjectionPayloadReq by apollo11FlightStack;
    satisfy LunarSampleReturnReq by apollo11FlightStack;
    satisfy CsmFuelCellBusReq by apollo11FlightStack;
  }

  // --- Apollo 11 Mission Flight-Phase State Machine (State Replay) ---
  item def TliGo;
  item def LoiBurn;
  item def PdiCommit;
  item def ContactLight;
  item def FuelCellFault;

  state def Apollo11FlightPhases {
    attribute activeFuelCells : Integer = 3;
    attribute touchdownVerticalSpeed : Real = 0.45;

    state PreLaunch;
    state TranslunarInjection;
    state LunarOrbitInsertion;
    state PoweredDescent;
    state LunarSurface;
    state BatteryContingency;

    first start then PreLaunch;
    transition tliCommit first PreLaunch accept TliGo if activeFuelCells == 3 then TranslunarInjection;
    transition loiCapture first TranslunarInjection accept LoiBurn then LunarOrbitInsertion;
    transition pdiDescent first LunarOrbitInsertion accept PdiCommit then PoweredDescent;
    transition eagleTouchdown first PoweredDescent accept ContactLight if touchdownVerticalSpeed <= 2 then LunarSurface;
    transition abortBattery first TranslunarInjection accept FuelCellFault then BatteryContingency;
  }

  // --- Architecture Trade Space & Variants (Exact SMT Pre-Pruning) ---
  variation part def Apollo11Architecture {
    variant part fuelCellNominal {
      attribute activeFuelCells : Integer = 3;
      attribute csmFuelCellBus : PowerValue = 3 [kW];
      attribute tliPayloadMass : MassValue = 45380 [kg];
    }
    variant part batteryContingency {
      attribute activeFuelCells : Integer = 1;
      attribute csmFuelCellBus : PowerValue = 0.6 [kW];
      attribute tliPayloadMass : MassValue = 45380 [kg];
    }
    variant part hybridAbortMode {
      attribute activeFuelCells : Integer = 3;
      attribute csmFuelCellBus : PowerValue = 3 [kW];
      attribute tliPayloadMass : MassValue = 45800 [kg];
    }
  }

  verification def Apollo11BudgetVerification {
    subject stack :> apollo11FlightStack;
    objective Apollo11BudgetObjective {
      doc /* Verify Apollo 11 mass, power, sample, and landing requirements. */
    }
    verify LunarLanderSoftLandingReq;
    verify TransLunarInjectionPayloadReq;
    verify LunarSampleReturnReq;
    verify CsmFuelCellBusReq;
  }
}
