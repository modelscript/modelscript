/**
 * SysML v2 / KerML standard library foundation.
 * Expanded comprehensive OMG KerML / SysML v2 standard library snapshot:
 * - ScalarValues, Base, Objects, Occurrences, Performances, Collections, VectorValues
 * - CoreTypes, Control, Transfers
 * - ISO/IEC 80000 International System of Quantities (ISQ & domain packages:
 *   ISQBase, ISQSpaceTime, ISQMechanics, ISQThermodynamics, ISQElectromagnetism,
 *   ISQAcoustics, ISQOptics)
 * - SI Base Units, SI Derived Units, SI Prefixes and Unit Symbols
 * - US Customary & Imperial Units
 * - CauseAndEffect (Safety, Hazards, Faults, Mitigations)
 * - SpatialFrames (Coordinate Frames, Points, Transforms)
 * - StateMachines (States, Transitions, Guards, Actions)
 */

package ScalarValues {
    abstract attribute def DataValue;
    abstract attribute def ScalarValue :> DataValue;
    abstract attribute def NumericalValue :> ScalarValue;
    abstract attribute def Real :> NumericalValue;
    abstract attribute def Rational :> Real;
    abstract attribute def Integer :> Rational;
    abstract attribute def Boolean :> ScalarValue;
    abstract attribute def String :> ScalarValue;
    abstract attribute def Natural :> Integer;
    abstract attribute def Positive :> Integer;
    abstract attribute def UnlimitedNatural :> Natural;
    abstract attribute def Complex :> NumericalValue;
    abstract attribute def Octet :> Natural;
}

package Base {
    abstract item def Anything;
    abstract item def Element :> Anything;
    abstract item def AnnotatedElement :> Element;
    abstract item def Relationship :> Element;
    abstract item def Namespace :> Element;
    abstract item def Package :> Namespace;
    abstract item def Import :> Relationship;
    abstract item def Specialization :> Relationship;
    abstract item def Subclassification :> Specialization;
    abstract item def Subsetting :> Specialization;
    abstract item def Redefinition :> Subsetting;
    abstract item def FeatureTyping :> Specialization;
    abstract item def Conjugation :> Relationship;
    abstract item def Disjoining :> Relationship;
    abstract item def Feature :> Element;
    abstract item def Multiplicity :> Feature;
    abstract item def Type :> Element;
    abstract item def Classifier :> Type;
    abstract item def DataType :> Classifier;
    abstract item def Class :> Classifier;
    abstract item def Structure :> Class;
    abstract item def Behavior :> Class;
    abstract item def Step :> Feature;
    abstract item def Function :> Behavior;
    abstract item def Expression :> Step;
    abstract item def Occurrence :> Class;
    abstract item def Life :> Occurrence;
    abstract item def Snapshot :> Occurrence;
    abstract item def Link :> Relationship;
    abstract item def BinaryLink :> Link;
    abstract item def Association :> Classifier;
    abstract item def BinaryAssociation :> Association;
    abstract item def Interaction :> Association;
    abstract item def Connector :> Feature;
    abstract item def Interface :> Feature;
    abstract item def Metadata :> Feature;
    abstract item def Metaobject :> Structure;
}

package Objects {
    import Base::*;
    import ScalarValues::*;

    abstract item def Object :> Occurrence;
    abstract item def StructuredDataValue :> DataValue;
    abstract item def LinkObject :> Object;
    abstract item def BinaryLinkObject :> LinkObject;
    abstract item def SpatialObject :> Object;
    abstract item def PhysicalObject :> SpatialObject;
    abstract item def CompositeObject :> Object;
}

package Occurrences {
    import Base::*;

    abstract item def Occurrence :> Class;
    abstract item def Life :> Occurrence;
    abstract item def Portion :> Occurrence;
    abstract item def TimeSlice :> Portion;
    abstract item def Snapshot :> TimeSlice;
    abstract item def SpaceSlice :> Portion;
    abstract item def EventOccurrence :> Occurrence;
    abstract item def HappensBefore :> Relationship;
    abstract item def HappensDuring :> Relationship;
    abstract item def HappensWhile :> Relationship;
    abstract item def OccurrenceLink :> BinaryLink;
    abstract item def SelfSameLifeLink :> OccurrenceLink;
}

package CoreTypes {
    import Base::*;

    abstract part def Part :> Structure;
    abstract item def Item :> Structure;
    abstract port def Port :> Feature;
    abstract action def Action :> Behavior;
    abstract state def State :> Behavior;
    abstract constraint def Constraint :> Behavior;
    abstract calc def Calculation :> Behavior;
    abstract requirement def Requirement :> Constraint;
}

package Collections {
    import Base::*;

    abstract item def Collection;
    abstract item def OrderedCollection :> Collection;
    abstract item def UniqueCollection :> Collection;
    abstract item def List :> OrderedCollection;
    abstract item def Set :> UniqueCollection;
    abstract item def OrderedSet :> OrderedCollection;
    abstract item def Bag :> Collection;
    abstract item def Sequence :> OrderedCollection;
    abstract item def Array :> OrderedCollection;
    abstract item def Matrix :> Array;
    abstract item def Tuple :> OrderedCollection;
    abstract item def KeyValuePair :> Tuple;
    abstract item def Map :> Collection;
    abstract item def Table :> Collection;
}

package VectorValues {
    import ScalarValues::*;
    import Collections::*;

    abstract attribute def VectorValue :> DataValue;
    abstract attribute def NumericVectorValue :> VectorValue;
    abstract attribute def RealVectorValue :> NumericVectorValue;
    abstract attribute def IntegerVectorValue :> NumericVectorValue;
    abstract attribute def ComplexVectorValue :> NumericVectorValue;
    abstract attribute def ThreeVectorValue :> VectorValue;
    abstract attribute def CartesianVectorValue :> NumericVectorValue;
    abstract attribute def CartesianThreeVectorValue :> ThreeVectorValue;
    abstract attribute def PolarVectorValue :> NumericVectorValue;
    abstract attribute def CylindricalVectorValue :> ThreeVectorValue;
    abstract attribute def SphericalVectorValue :> ThreeVectorValue;
    abstract attribute def ZeroVector :> RealVectorValue;
}

package Control {
    abstract action def ControlNode;
    abstract action def MergeNode :> ControlNode;
    abstract action def DecisionNode :> ControlNode;
    abstract action def ForkNode :> ControlNode;
    abstract action def JoinNode :> ControlNode;
}

package Transfers {
    import Base::*;

    abstract item def Transfer;
    abstract item def Flow :> Transfer;
    abstract item def Message :> Transfer;
}

package Performances {
    abstract action def Performance;
    abstract action def Evaluation :> Performance;
    abstract action def BooleanEvaluation :> Evaluation;
    abstract action def LiteralEvaluation :> Evaluation;
    abstract action def NullEvaluation :> Evaluation;
    abstract action def FeatureReferenceEvaluation :> Evaluation;
    abstract action def Execution :> Performance;
    abstract action def InvocationPerformance :> Performance;
    abstract action def DecisionPerformance :> Performance;
    abstract action def MergePerformance :> Performance;
    abstract action def LoopPerformance :> Performance;
    abstract action def IfPerformance :> DecisionPerformance;
}

package ISQBase {
    import ScalarValues::*;

    abstract attribute def ScalarQuantityValue :> Real;
    abstract attribute def DimensionOneValue :> ScalarQuantityValue;
    abstract attribute def LengthValue :> ScalarQuantityValue;
    abstract attribute def MassValue :> ScalarQuantityValue;
    abstract attribute def TimeValue :> ScalarQuantityValue;
    abstract attribute def DurationValue :> TimeValue;
    abstract attribute def ElectricCurrentValue :> ScalarQuantityValue;
    abstract attribute def ThermodynamicTemperatureValue :> ScalarQuantityValue;
    abstract attribute def AmountOfSubstanceValue :> ScalarQuantityValue;
    abstract attribute def LuminousIntensityValue :> ScalarQuantityValue;

    abstract attribute def Length :> LengthValue;
    abstract attribute def Mass :> MassValue;
    abstract attribute def Time :> TimeValue;
    abstract attribute def Duration :> Time;
    abstract attribute def ElectricCurrent :> ElectricCurrentValue;
    abstract attribute def ThermodynamicTemperature :> ThermodynamicTemperatureValue;
    abstract attribute def AmountOfSubstance :> AmountOfSubstanceValue;
    abstract attribute def LuminousIntensity :> LuminousIntensityValue;
}

package ISQSpaceTime {
    import ScalarValues::*;
    import ISQBase::*;

    abstract attribute def Time :> TimeValue;
    abstract attribute def Duration :> Time;
    abstract attribute def Period :> Time;
    abstract attribute def Length :> LengthValue;
    abstract attribute def Width :> Length;
    abstract attribute def Height :> Length;
    abstract attribute def Depth :> Length;
    abstract attribute def Distance :> Length;
    abstract attribute def Position :> Length;
    abstract attribute def Displacement :> Length;
    abstract attribute def Radius :> Length;
    abstract attribute def Diameter :> Length;
    abstract attribute def Thickness :> Length;
    abstract attribute def Circumference :> Length;
    abstract attribute def Wavelength :> Length;
    abstract attribute def AreaValue :> ScalarQuantityValue;
    abstract attribute def Area :> AreaValue;
    abstract attribute def VolumeValue :> ScalarQuantityValue;
    abstract attribute def Volume :> VolumeValue;
    abstract attribute def AngleValue :> DimensionOneValue;
    abstract attribute def Angle :> AngleValue;
    abstract attribute def PlaneAngle :> Angle;
    abstract attribute def SolidAngleValue :> DimensionOneValue;
    abstract attribute def SolidAngle :> SolidAngleValue;
    abstract attribute def VelocityValue :> ScalarQuantityValue;
    abstract attribute def Velocity :> VelocityValue;
    abstract attribute def LinearVelocity :> Velocity;
    abstract attribute def SpeedValue :> VelocityValue;
    abstract attribute def Speed :> Velocity;
    abstract attribute def AngularVelocityValue :> ScalarQuantityValue;
    abstract attribute def AngularVelocity :> AngularVelocityValue;
    abstract attribute def AccelerationValue :> ScalarQuantityValue;
    abstract attribute def Acceleration :> AccelerationValue;
    abstract attribute def LinearAcceleration :> Acceleration;
    abstract attribute def AngularAccelerationValue :> ScalarQuantityValue;
    abstract attribute def AngularAcceleration :> AngularAccelerationValue;
    abstract attribute def GravitationalAcceleration :> Acceleration;
    abstract attribute def Jerk :> ScalarQuantityValue;
    abstract attribute def Curvature :> ScalarQuantityValue;
    abstract attribute def FrequencyValue :> ScalarQuantityValue;
    abstract attribute def Frequency :> FrequencyValue;
    abstract attribute def RotationalFrequency :> Frequency;
    abstract attribute def AngularFrequency :> Frequency;
}

package ISQMechanics {
    import ScalarValues::*;
    import ISQBase::*;

    abstract attribute def Mass :> MassValue;
    abstract attribute def MassDensityValue :> ScalarQuantityValue;
    abstract attribute def MassDensity :> MassDensityValue;
    abstract attribute def SpecificVolume :> ScalarQuantityValue;
    abstract attribute def LinearDensity :> ScalarQuantityValue;
    abstract attribute def SurfaceDensity :> ScalarQuantityValue;
    abstract attribute def MomentumValue :> ScalarQuantityValue;
    abstract attribute def Momentum :> MomentumValue;
    abstract attribute def AngularMomentum :> ScalarQuantityValue;
    abstract attribute def MomentOfInertia :> ScalarQuantityValue;
    abstract attribute def ForceValue :> ScalarQuantityValue;
    abstract attribute def Force :> ForceValue;
    abstract attribute def Weight :> Force;
    abstract attribute def Impulse :> MomentumValue;
    abstract attribute def TorqueValue :> ScalarQuantityValue;
    abstract attribute def Torque :> TorqueValue;
    abstract attribute def MomentOfForce :> Torque;
    abstract attribute def PressureValue :> ScalarQuantityValue;
    abstract attribute def Pressure :> PressureValue;
    abstract attribute def Stress :> Pressure;
    abstract attribute def NormalStress :> Stress;
    abstract attribute def ShearStress :> Stress;
    abstract attribute def Strain :> DimensionOneValue;
    abstract attribute def YoungsModulus :> Stress;
    abstract attribute def ShearModulus :> Stress;
    abstract attribute def BulkModulus :> Stress;
    abstract attribute def PoissonsRatio :> DimensionOneValue;
    abstract attribute def WorkValue :> ScalarQuantityValue;
    abstract attribute def Work :> WorkValue;
    abstract attribute def EnergyValue :> ScalarQuantityValue;
    abstract attribute def Energy :> EnergyValue;
    abstract attribute def KineticEnergy :> Energy;
    abstract attribute def PotentialEnergy :> Energy;
    abstract attribute def PowerValue :> ScalarQuantityValue;
    abstract attribute def Power :> PowerValue;
    abstract attribute def Efficiency :> DimensionOneValue;
    abstract attribute def Stiffness :> ScalarQuantityValue;
    abstract attribute def DampingCoefficient :> ScalarQuantityValue;
    abstract attribute def DynamicViscosity :> ScalarQuantityValue;
    abstract attribute def KinematicViscosity :> ScalarQuantityValue;
    abstract attribute def SurfaceTension :> ScalarQuantityValue;
    abstract attribute def VolumeFlowRate :> ScalarQuantityValue;
    abstract attribute def MassFlowRate :> ScalarQuantityValue;
    abstract attribute def ReynoldsNumber :> DimensionOneValue;
    abstract attribute def MachNumber :> DimensionOneValue;
}

package ISQThermodynamics {
    import ScalarValues::*;
    import ISQBase::*;
    import ISQMechanics::*;

    abstract attribute def ThermodynamicTemperature :> ThermodynamicTemperatureValue;
    abstract attribute def CelsiusTemperature :> ScalarQuantityValue;
    abstract attribute def TemperatureDifference :> ThermodynamicTemperatureValue;
    abstract attribute def HeatValue :> EnergyValue;
    abstract attribute def Heat :> Energy;
    abstract attribute def HeatFlowRate :> Power;
    abstract attribute def HeatFlux :> ScalarQuantityValue;
    abstract attribute def ThermalConductivity :> ScalarQuantityValue;
    abstract attribute def ThermalResistance :> ScalarQuantityValue;
    abstract attribute def ThermalCapacitance :> ScalarQuantityValue;
    abstract attribute def HeatTransferCoefficient :> ScalarQuantityValue;
    abstract attribute def HeatCapacity :> ScalarQuantityValue;
    abstract attribute def SpecificHeatCapacity :> ScalarQuantityValue;
    abstract attribute def Entropy :> ScalarQuantityValue;
    abstract attribute def SpecificEntropy :> ScalarQuantityValue;
    abstract attribute def Enthalpy :> Energy;
    abstract attribute def SpecificEnthalpy :> ScalarQuantityValue;
    abstract attribute def InternalEnergy :> Energy;
    abstract attribute def SpecificInternalEnergy :> ScalarQuantityValue;
    abstract attribute def HelmholtzEnergy :> Energy;
    abstract attribute def GibbsEnergy :> Energy;
    abstract attribute def ThermalExpansionCoefficient :> ScalarQuantityValue;
    abstract attribute def Compressibility :> ScalarQuantityValue;
    abstract attribute def LatentHeat :> ScalarQuantityValue;
}

package ISQElectromagnetism {
    import ScalarValues::*;
    import ISQBase::*;
    import ISQMechanics::*;

    abstract attribute def ElectricCurrent :> ElectricCurrentValue;
    abstract attribute def ElectricCurrentDensity :> ScalarQuantityValue;
    abstract attribute def ElectricChargeValue :> ScalarQuantityValue;
    abstract attribute def ElectricCharge :> ElectricChargeValue;
    abstract attribute def ElectricChargeDensity :> ScalarQuantityValue;
    abstract attribute def VoltageValue :> ScalarQuantityValue;
    abstract attribute def Voltage :> VoltageValue;
    abstract attribute def ElectricPotential :> Voltage;
    abstract attribute def ElectromotiveForce :> Voltage;
    abstract attribute def ElectricFieldStrength :> ScalarQuantityValue;
    abstract attribute def ElectricFlux :> ScalarQuantityValue;
    abstract attribute def ElectricFluxDensity :> ScalarQuantityValue;
    abstract attribute def ElectricDisplacement :> ElectricFluxDensity;
    abstract attribute def ElectricResistanceValue :> ScalarQuantityValue;
    abstract attribute def ElectricResistance :> ElectricResistanceValue;
    abstract attribute def Conductance :> ScalarQuantityValue;
    abstract attribute def Resistivity :> ScalarQuantityValue;
    abstract attribute def Conductivity :> ScalarQuantityValue;
    abstract attribute def CapacitanceValue :> ScalarQuantityValue;
    abstract attribute def Capacitance :> CapacitanceValue;
    abstract attribute def Permittivity :> ScalarQuantityValue;
    abstract attribute def MagneticFluxValue :> ScalarQuantityValue;
    abstract attribute def MagneticFlux :> MagneticFluxValue;
    abstract attribute def MagneticFluxDensity :> ScalarQuantityValue;
    abstract attribute def MagneticFieldStrength :> ScalarQuantityValue;
    abstract attribute def Permeability :> ScalarQuantityValue;
    abstract attribute def MagnetomotiveForce :> ElectricCurrentValue;
    abstract attribute def Reluctance :> ScalarQuantityValue;
    abstract attribute def InductanceValue :> ScalarQuantityValue;
    abstract attribute def Inductance :> InductanceValue;
    abstract attribute def MutualInductance :> Inductance;
    abstract attribute def Impedance :> ScalarQuantityValue;
    abstract attribute def Reactance :> ScalarQuantityValue;
    abstract attribute def Admittance :> ScalarQuantityValue;
    abstract attribute def Susceptance :> ScalarQuantityValue;
    abstract attribute def ActivePower :> Power;
    abstract attribute def ReactivePower :> ScalarQuantityValue;
    abstract attribute def ApparentPower :> ScalarQuantityValue;
    abstract attribute def PowerFactor :> DimensionOneValue;
}

package ISQAcoustics {
    import ScalarValues::*;
    import ISQBase::*;
    import ISQSpaceTime::*;
    import ISQMechanics::*;

    abstract attribute def SoundPressureValue :> PressureValue;
    abstract attribute def SoundPressure :> Pressure;
    abstract attribute def SoundPressureLevel :> DimensionOneValue;
    abstract attribute def SoundIntensity :> ScalarQuantityValue;
    abstract attribute def SoundIntensityLevel :> DimensionOneValue;
    abstract attribute def SoundPower :> Power;
    abstract attribute def SoundPowerLevel :> DimensionOneValue;
    abstract attribute def AcousticImpedance :> ScalarQuantityValue;
    abstract attribute def SpecificAcousticImpedance :> ScalarQuantityValue;
    abstract attribute def MechanicalImpedance :> ScalarQuantityValue;
    abstract attribute def SoundEnergyDensity :> ScalarQuantityValue;
    abstract attribute def SpeedOfSound :> Speed;
    abstract attribute def ReverberationTime :> Duration;
    abstract attribute def SoundAbsorptionCoefficient :> DimensionOneValue;
    abstract attribute def Loudness :> ScalarQuantityValue;
    abstract attribute def LoudnessLevel :> DimensionOneValue;
    abstract attribute def Pitch :> Frequency;
}

package ISQOptics {
    import ScalarValues::*;
    import ISQBase::*;
    import ISQSpaceTime::*;
    import ISQMechanics::*;

    abstract attribute def LuminousIntensity :> LuminousIntensityValue;
    abstract attribute def LuminousFluxValue :> ScalarQuantityValue;
    abstract attribute def LuminousFlux :> LuminousFluxValue;
    abstract attribute def IlluminanceValue :> ScalarQuantityValue;
    abstract attribute def Illuminance :> IlluminanceValue;
    abstract attribute def Luminance :> ScalarQuantityValue;
    abstract attribute def LuminousExitance :> ScalarQuantityValue;
    abstract attribute def LuminousEfficacy :> ScalarQuantityValue;
    abstract attribute def RadiantFlux :> Power;
    abstract attribute def RadiantIntensity :> ScalarQuantityValue;
    abstract attribute def Radiance :> ScalarQuantityValue;
    abstract attribute def Irradiance :> ScalarQuantityValue;
    abstract attribute def RadiantEnergy :> Energy;
    abstract attribute def OpticalPower :> ScalarQuantityValue;
    abstract attribute def RefractiveIndex :> DimensionOneValue;
    abstract attribute def FocalLength :> Length;
    abstract attribute def WaveNumber :> ScalarQuantityValue;
    abstract attribute def PhotonFlux :> ScalarQuantityValue;
    abstract attribute def Absorbance :> DimensionOneValue;
    abstract attribute def Transmittance :> DimensionOneValue;
    abstract attribute def Reflectance :> DimensionOneValue;
}

package ISQ {
    import ScalarValues::*;
    import ISQBase::*;
    import ISQSpaceTime::*;
    import ISQMechanics::*;
    import ISQThermodynamics::*;
    import ISQElectromagnetism::*;
    import ISQAcoustics::*;
    import ISQOptics::*;

    /* ── ISO/IEC 80000-1 Base Quantity Value Types ── */
    abstract attribute def ScalarQuantityValue :> Real;
    abstract attribute def DimensionOneValue :> ScalarQuantityValue;
    abstract attribute def LengthValue :> ScalarQuantityValue;
    abstract attribute def MassValue :> ScalarQuantityValue;
    abstract attribute def TimeValue :> ScalarQuantityValue;
    abstract attribute def DurationValue :> TimeValue;
    abstract attribute def ElectricCurrentValue :> ScalarQuantityValue;
    abstract attribute def ThermodynamicTemperatureValue :> ScalarQuantityValue;
    abstract attribute def AmountOfSubstanceValue :> ScalarQuantityValue;
    abstract attribute def LuminousIntensityValue :> ScalarQuantityValue;
    abstract attribute def ForceValue :> ScalarQuantityValue;
    abstract attribute def PressureValue :> ScalarQuantityValue;
    abstract attribute def EnergyValue :> ScalarQuantityValue;
    abstract attribute def PowerValue :> ScalarQuantityValue;
    abstract attribute def VelocityValue :> ScalarQuantityValue;
    abstract attribute def AccelerationValue :> ScalarQuantityValue;
    abstract attribute def VoltageValue :> ScalarQuantityValue;
    abstract attribute def ElectricResistanceValue :> ScalarQuantityValue;
    abstract attribute def FrequencyValue :> ScalarQuantityValue;

    /* ── ISO/IEC 80000-3 Space and Time ── */
    abstract attribute def Time :> Real;
    abstract attribute def Duration :> Time;
    abstract attribute def Period :> Time;
    abstract attribute def Length :> Real;
    abstract attribute def Width :> Length;
    abstract attribute def Height :> Length;
    abstract attribute def Depth :> Length;
    abstract attribute def Distance :> Length;
    abstract attribute def Position :> Length;
    abstract attribute def Displacement :> Length;
    abstract attribute def Radius :> Length;
    abstract attribute def Diameter :> Length;
    abstract attribute def Thickness :> Length;
    abstract attribute def Wavelength :> Length;
    abstract attribute def Area :> Real;
    abstract attribute def Volume :> Real;
    abstract attribute def Angle :> Real;
    abstract attribute def PlaneAngle :> Angle;
    abstract attribute def SolidAngle :> Real;
    abstract attribute def Velocity :> Real;
    abstract attribute def LinearVelocity :> Velocity;
    abstract attribute def Speed :> Velocity;
    abstract attribute def AngularVelocity :> Real;
    abstract attribute def Acceleration :> Real;
    abstract attribute def LinearAcceleration :> Acceleration;
    abstract attribute def AngularAcceleration :> Real;
    abstract attribute def GravitationalAcceleration :> Acceleration;
    abstract attribute def Frequency :> Real;
    abstract attribute def RotationalFrequency :> Frequency;
    abstract attribute def AngularFrequency :> Frequency;

    /* ── ISO/IEC 80000-4 Mechanics ── */
    abstract attribute def Mass :> Real;
    abstract attribute def MassDensity :> Real;
    abstract attribute def SpecificVolume :> Real;
    abstract attribute def Momentum :> Real;
    abstract attribute def AngularMomentum :> Real;
    abstract attribute def MomentOfInertia :> Real;
    abstract attribute def Force :> Real;
    abstract attribute def Weight :> Force;
    abstract attribute def Torque :> Real;
    abstract attribute def MomentOfForce :> Torque;
    abstract attribute def Pressure :> Real;
    abstract attribute def Stress :> Pressure;
    abstract attribute def NormalStress :> Stress;
    abstract attribute def ShearStress :> Stress;
    abstract attribute def Strain :> Real;
    abstract attribute def YoungsModulus :> Stress;
    abstract attribute def ShearModulus :> Stress;
    abstract attribute def BulkModulus :> Stress;
    abstract attribute def Work :> Real;
    abstract attribute def Energy :> Real;
    abstract attribute def KineticEnergy :> Energy;
    abstract attribute def PotentialEnergy :> Energy;
    abstract attribute def Power :> Real;
    abstract attribute def Efficiency :> Real;

    /* ── Fluid Dynamics ── */
    abstract attribute def DynamicViscosity :> Real;
    abstract attribute def KinematicViscosity :> Real;
    abstract attribute def SurfaceTension :> Real;
    abstract attribute def VolumeFlowRate :> Real;
    abstract attribute def MassFlowRate :> Real;
    abstract attribute def ReynoldsNumber :> Real;
    abstract attribute def MachNumber :> Real;

    /* ── ISO/IEC 80000-5 Thermodynamics ── */
    abstract attribute def ThermodynamicTemperature :> Real;
    abstract attribute def CelsiusTemperature :> Real;
    abstract attribute def TemperatureDifference :> ThermodynamicTemperature;
    abstract attribute def Heat :> Energy;
    abstract attribute def HeatFlowRate :> Power;
    abstract attribute def HeatFlux :> Real;
    abstract attribute def ThermalConductivity :> Real;
    abstract attribute def ThermalResistance :> Real;
    abstract attribute def HeatCapacity :> Real;
    abstract attribute def SpecificHeatCapacity :> Real;
    abstract attribute def Entropy :> Real;
    abstract attribute def Enthalpy :> Energy;
    abstract attribute def InternalEnergy :> Energy;

    /* ── ISO/IEC 80000-6 Electromagnetism ── */
    abstract attribute def ElectricCurrent :> Real;
    abstract attribute def ElectricCharge :> Real;
    abstract attribute def Voltage :> Real;
    abstract attribute def ElectricPotential :> Voltage;
    abstract attribute def ElectromotiveForce :> Voltage;
    abstract attribute def ElectricFieldStrength :> Real;
    abstract attribute def ElectricFlux :> Real;
    abstract attribute def ElectricResistance :> Real;
    abstract attribute def Conductance :> Real;
    abstract attribute def Resistivity :> Real;
    abstract attribute def Conductivity :> Real;
    abstract attribute def Capacitance :> Real;
    abstract attribute def Permittivity :> Real;
    abstract attribute def MagneticFlux :> Real;
    abstract attribute def MagneticFluxDensity :> Real;
    abstract attribute def MagneticFieldStrength :> Real;
    abstract attribute def Permeability :> Real;
    abstract attribute def Inductance :> Real;
    abstract attribute def Impedance :> Real;
    abstract attribute def Reactance :> Real;

    /* ── ISO/IEC 80000-7/8/9 Light, Acoustics, and Chemistry ── */
    abstract attribute def AmountOfSubstance :> Real;
    abstract attribute def MolarMass :> Real;
    abstract attribute def LuminousIntensity :> Real;
    abstract attribute def LuminousFlux :> Real;
    abstract attribute def Illuminance :> Real;
    abstract attribute def Luminance :> Real;
    abstract attribute def RadiantFlux :> Power;
    abstract attribute def RefractiveIndex :> Real;
    abstract attribute def FocalLength :> Length;
    abstract attribute def SoundPressure :> Pressure;
    abstract attribute def SoundPressureLevel :> Real;
    abstract attribute def SoundIntensity :> Real;
    abstract attribute def SoundPower :> Power;
    abstract attribute def SpeedOfSound :> Speed;
    abstract attribute def AcousticImpedance :> Real;
}

package SIBaseUnits {
    import ScalarValues::*;

    abstract attribute def Second :> Real;
    abstract attribute def Kilogram :> Real;
    abstract attribute def Metre :> Real;
    abstract attribute def Ampere :> Real;
    abstract attribute def Kelvin :> Real;
    abstract attribute def Mole :> Real;
    abstract attribute def Candela :> Real;
}

package SIDerivedUnits {
    import ScalarValues::*;

    abstract attribute def Newton :> Real;
    abstract attribute def Pascal :> Real;
    abstract attribute def Joule :> Real;
    abstract attribute def Watt :> Real;
    abstract attribute def Volt :> Real;
    abstract attribute def Coulomb :> Real;
    abstract attribute def Ohm :> Real;
    abstract attribute def Siemens :> Real;
    abstract attribute def Farad :> Real;
    abstract attribute def Henry :> Real;
    abstract attribute def Weber :> Real;
    abstract attribute def Tesla :> Real;
    abstract attribute def Hertz :> Real;
    abstract attribute def Radian :> Real;
    abstract attribute def Steradian :> Real;
    abstract attribute def Lumen :> Real;
    abstract attribute def Lux :> Real;
    abstract attribute def Becquerel :> Real;
    abstract attribute def Gray :> Real;
    abstract attribute def Sievert :> Real;
    abstract attribute def Katal :> Real;
    abstract attribute def DegreeCelsius :> Real;
}

package SI {
    import ScalarValues::*;
    import SIBaseUnits::*;
    import SIDerivedUnits::*;

    /* Base Unit Symbols */
    abstract attribute def s :> Second;
    abstract attribute def kg :> Kilogram;
    abstract attribute def m :> Metre;
    abstract attribute def A :> Ampere;
    abstract attribute def K :> Kelvin;
    abstract attribute def mol :> Mole;
    abstract attribute def cd :> Candela;

    /* Scaled and Derived Unit Symbols */
    abstract attribute def g :> Real;
    abstract attribute def mg :> Real;
    abstract attribute def mm :> Real;
    abstract attribute def cm :> Real;
    abstract attribute def um :> Real;
    abstract attribute def nm :> Real;
    abstract attribute def km :> Real;
    abstract attribute def us :> Real;
    abstract attribute def ns :> Real;
    abstract attribute def ps :> Real;
    abstract attribute def mA :> Real;
    abstract attribute def uA :> Real;
    abstract attribute def kA :> Real;
    abstract attribute def N :> Newton;
    abstract attribute def mN :> Real;
    abstract attribute def kN :> Real;
    abstract attribute def MN :> Real;
    abstract attribute def Pa :> Pascal;
    abstract attribute def kPa :> Real;
    abstract attribute def MPa :> Real;
    abstract attribute def GPa :> Real;
    abstract attribute def bar :> Real;
    abstract attribute def mbar :> Real;
    abstract attribute def J :> Joule;
    abstract attribute def kJ :> Real;
    abstract attribute def MJ :> Real;
    abstract attribute def Wh :> Real;
    abstract attribute def kWh :> Real;
    abstract attribute def MWh :> Real;
    abstract attribute def eV :> Real;
    abstract attribute def W :> Watt;
    abstract attribute def mW :> Real;
    abstract attribute def kW :> Real;
    abstract attribute def MW :> Real;
    abstract attribute def GW :> Real;
    abstract attribute def V :> Volt;
    abstract attribute def mV :> Real;
    abstract attribute def kV :> Real;
    abstract attribute def C :> Coulomb;
    abstract attribute def ohm :> Ohm;
    abstract attribute def mOhm :> Real;
    abstract attribute def kOhm :> Real;
    abstract attribute def MOhm :> Real;
    abstract attribute def GOhm :> Real;
    abstract attribute def S :> Siemens;
    abstract attribute def F :> Farad;
    abstract attribute def mF :> Real;
    abstract attribute def uF :> Real;
    abstract attribute def nF :> Real;
    abstract attribute def pF :> Real;
    abstract attribute def H :> Henry;
    abstract attribute def mH :> Real;
    abstract attribute def uH :> Real;
    abstract attribute def nH :> Real;
    abstract attribute def Wb :> Weber;
    abstract attribute def T :> Tesla;
    abstract attribute def mT :> Real;
    abstract attribute def uT :> Real;
    abstract attribute def Hz :> Hertz;
    abstract attribute def kHz :> Real;
    abstract attribute def MHz :> Real;
    abstract attribute def GHz :> Real;
    abstract attribute def rad :> Radian;
    abstract attribute def sr :> Steradian;
    abstract attribute def lm :> Lumen;
    abstract attribute def lx :> Lux;
    abstract attribute def Bq :> Becquerel;
    abstract attribute def Gy :> Gray;
    abstract attribute def Sv :> Sievert;
    abstract attribute def kat :> Katal;
    abstract attribute def deg :> Real;
    abstract attribute def degC :> DegreeCelsius;
    abstract attribute def rpm :> Real;
    abstract attribute def dB :> Real;
    abstract attribute def Np :> Real;
    abstract attribute def dioptre :> Real;

    /* Scaled & Compound Full Unit Names */
    abstract attribute def Millimetre :> Metre;
    abstract attribute def Centimetre :> Metre;
    abstract attribute def Micrometre :> Metre;
    abstract attribute def Nanometre :> Metre;
    abstract attribute def Kilometre :> Metre;
    abstract attribute def Gram :> Real;
    abstract attribute def Milligram :> Real;
    abstract attribute def Millisecond :> Second;
    abstract attribute def Microsecond :> Second;
    abstract attribute def Nanosecond :> Second;
    abstract attribute def Minute :> Real;
    abstract attribute def Hour :> Real;
    abstract attribute def Day :> Real;
    abstract attribute def Kilowatt :> Watt;
    abstract attribute def Megawatt :> Watt;
    abstract attribute def Gigawatt :> Watt;
    abstract attribute def Kilojoule :> Joule;
    abstract attribute def Megajoule :> Joule;
    abstract attribute def Kilopascal :> Pascal;
    abstract attribute def Megapascal :> Pascal;
    abstract attribute def Gigapascal :> Pascal;
    abstract attribute def Bar :> Real;
    abstract attribute def Litre :> Real;
    abstract attribute def Millilitre :> Real;
    abstract attribute def MetrePerSecond :> Real;
    abstract attribute def MetrePerSecondSquared :> Real;
    abstract attribute def KilogramPerCubicMetre :> Real;
    abstract attribute def NewtonMetre :> Real;
    abstract attribute def KilowattHour :> Real;

    /* Prefixes */
    abstract attribute def Quetta :> Real;
    abstract attribute def Ronna :> Real;
    abstract attribute def Yotta :> Real;
    abstract attribute def Zetta :> Real;
    abstract attribute def Exa :> Real;
    abstract attribute def Peta :> Real;
    abstract attribute def Tera :> Real;
    abstract attribute def Giga :> Real;
    abstract attribute def Mega :> Real;
    abstract attribute def Kilo :> Real;
    abstract attribute def Hecto :> Real;
    abstract attribute def Deca :> Real;
    abstract attribute def Deci :> Real;
    abstract attribute def Centi :> Real;
    abstract attribute def Milli :> Real;
    abstract attribute def Micro :> Real;
    abstract attribute def Nano :> Real;
    abstract attribute def Pico :> Real;
    abstract attribute def Femto :> Real;
    abstract attribute def Atto :> Real;
    abstract attribute def Zepto :> Real;
    abstract attribute def Yocto :> Real;

    abstract attribute def tera :> Tera;
    abstract attribute def giga :> Giga;
    abstract attribute def mega :> Mega;
    abstract attribute def kilo :> Kilo;
    abstract attribute def hecto :> Hecto;
    abstract attribute def deca :> Deca;
    abstract attribute def deci :> Deci;
    abstract attribute def centi :> Centi;
    abstract attribute def milli :> Milli;
    abstract attribute def micro :> Micro;
    abstract attribute def nano :> Nano;
    abstract attribute def pico :> Pico;
    abstract attribute def femto :> Femto;
}

package USCustomaryUnits {
    import ScalarValues::*;

    /* Length & Area */
    abstract attribute def Inch :> Real;
    abstract attribute def Foot :> Real;
    abstract attribute def Yard :> Real;
    abstract attribute def Mile :> Real;
    abstract attribute def NauticalMile :> Real;
    abstract attribute def SquareFoot :> Real;
    abstract attribute def Acre :> Real;

    abstract attribute def inch :> Inch;
    abstract attribute def ft :> Foot;
    abstract attribute def yd :> Yard;
    abstract attribute def mi :> Mile;

    /* Mass and Force */
    abstract attribute def Ounce :> Real;
    abstract attribute def Pound :> Real;
    abstract attribute def PoundMass :> Pound;
    abstract attribute def PoundForce :> Real;
    abstract attribute def Slug :> Real;
    abstract attribute def Ton :> Real;

    abstract attribute def oz :> Ounce;
    abstract attribute def lb :> Pound;
    abstract attribute def lbf :> PoundForce;

    /* Volume */
    abstract attribute def Gallon :> Real;
    abstract attribute def Quart :> Real;
    abstract attribute def Pint :> Real;
    abstract attribute def Cup :> Real;
    abstract attribute def FluidOunce :> Real;
    abstract attribute def gal :> Gallon;

    /* Pressure */
    abstract attribute def PoundPerSquareInch :> Real;
    abstract attribute def psi :> PoundPerSquareInch;
    abstract attribute def ksi :> Real;

    /* Energy, Power & Speed */
    abstract attribute def BritishThermalUnit :> Real;
    abstract attribute def Btu :> BritishThermalUnit;
    abstract attribute def FootPound :> Real;
    abstract attribute def Horsepower :> Real;
    abstract attribute def hp :> Horsepower;
    abstract attribute def MilePerHour :> Real;
    abstract attribute def mph :> MilePerHour;

    /* Temperature */
    abstract attribute def DegreeFahrenheit :> Real;
    abstract attribute def degF :> DegreeFahrenheit;
    abstract attribute def Rankine :> Real;
}

package CauseAndEffect {
    import Base::*;
    import CoreTypes::*;

    abstract item def Cause;
    abstract item def Effect;
    abstract item def Causation :> Relationship;
    abstract item def CausalConnection :> Relationship;
    abstract item def Hazard :> Classifier;
    abstract item def FailureMode :> Classifier;
    abstract item def Fault :> Classifier;
    abstract item def HazardousEvent;
    abstract item def Risk;
    abstract item def HazardousState;
    abstract item def Mitigation;
    abstract item def SafetyCase;
    abstract item def SafetyRequirement :> Requirement;
}

package SpatialFrames {
    import Base::*;
    import ScalarValues::*;

    abstract item def SpatialFrame;
    abstract item def WorldFrame :> SpatialFrame;
    abstract item def CoordinateFrame :> SpatialFrame;
    abstract item def CartesianFrame :> CoordinateFrame;
    abstract item def Cartesian3DFrame :> CartesianFrame;
    abstract item def Cartesian2DFrame :> CartesianFrame;
    abstract item def CylindricalFrame :> CoordinateFrame;
    abstract item def SphericalFrame :> CoordinateFrame;

    abstract attribute def PositionVector;
    abstract attribute def OrientationVector;
    abstract attribute def Orientation;
    abstract attribute def DisplacementVector;
    abstract attribute def RotationMatrix;
    abstract attribute def Quaternion;
    abstract attribute def Transform;
    abstract attribute def Transform3D :> Transform;
    abstract attribute def Point3D;
}

package StateMachines {
    import Base::*;
    import CoreTypes::*;

    abstract state def StateDefinition :> State;
    abstract item def Transition;
    abstract item def Trigger;
    abstract item def Guard;
    abstract action def EntryAction :> Action;
    abstract action def ExitAction :> Action;
    abstract action def DoAction :> Action;
}
