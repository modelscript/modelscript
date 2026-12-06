// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ontology — Ontology-Guided Component Discovery & Auto-Wiring.
 *
 * Indexes engineering components by `IOF.Function` and input/output `PHYSICAL_DOMAINS.*`
 * port signatures, and runs BFS path synthesis to suggest single- or multi-hop
 * transducer chains bridging incompatible physical port domains.
 */

import { IOF, PHYSICAL_DOMAINS } from "./bfo_vocabulary.js";

export interface SemanticComponentDescriptor {
  readonly id: string;
  readonly qualifiedName: string;
  readonly functionIri: string;
  readonly inputPortDomain: string;
  readonly outputPortDomain: string;
  readonly description: string;
  readonly modelicaTemplate: string;
  readonly sysmlTemplate: string;
}

export interface AdapterChainSuggestion {
  readonly hops: number;
  readonly components: readonly SemanticComponentDescriptor[];
  readonly modelicaSnippet: string;
  readonly sysmlSnippet: string;
}

export const BUILT_IN_SEMANTIC_COMPONENTS: readonly SemanticComponentDescriptor[] = [
  {
    id: "msl-emf",
    qualifiedName: "Modelica.Electrical.Analog.Basic.EMF",
    functionIri: IOF.ActuatorFunction,
    inputPortDomain: PHYSICAL_DOMAINS.ElectricalPort,
    outputPortDomain: PHYSICAL_DOMAINS.MechanicalRotationalPort,
    description: "Electro-motive force transducer converting electrical voltage/current to rotational torque/speed",
    modelicaTemplate: "Modelica.Electrical.Analog.Basic.EMF emf_adapter(k=1.0);",
    sysmlTemplate: "part emf_adapter : Modelica::Electrical::Analog::Basic::EMF;",
  },
  {
    id: "msl-translational-emf",
    qualifiedName: "Modelica.Electrical.Analog.Basic.TranslationalEMF",
    functionIri: IOF.ActuatorFunction,
    inputPortDomain: PHYSICAL_DOMAINS.ElectricalPort,
    outputPortDomain: PHYSICAL_DOMAINS.MechanicalTranslationalPort,
    description: "Linear electro-mechanical actuator converting electrical power to translational force/velocity",
    modelicaTemplate: "Modelica.Electrical.Analog.Basic.TranslationalEMF lin_emf(k=1.0);",
    sysmlTemplate: "part lin_emf : Modelica::Electrical::Analog::Basic::TranslationalEMF;",
  },
  {
    id: "msl-heating-resistor",
    qualifiedName: "Modelica.Electrical.Analog.Basic.HeatingResistor",
    functionIri: IOF.PowerSupplyFunction,
    inputPortDomain: PHYSICAL_DOMAINS.ElectricalPort,
    outputPortDomain: PHYSICAL_DOMAINS.ThermalPort,
    description: "Electro-thermal resistor dissipating electrical power into a thermal HeatPort",
    modelicaTemplate: "Modelica.Electrical.Analog.Basic.HeatingResistor heater(R_ref=10);",
    sysmlTemplate: "part heater : Modelica::Electrical::Analog::Basic::HeatingResistor;",
  },
  {
    id: "msl-ideal-gear",
    qualifiedName: "Modelica.Mechanics.Rotational.Components.IdealGear",
    functionIri: IOF.TransportFunction,
    inputPortDomain: PHYSICAL_DOMAINS.MechanicalRotationalPort,
    outputPortDomain: PHYSICAL_DOMAINS.MechanicalRotationalPort,
    description: "Ideal lossless rotational gearbox coupling two rotational flanges",
    modelicaTemplate: "Modelica.Mechanics.Rotational.Components.IdealGear gear(ratio=2.0);",
    sysmlTemplate: "part gear : Modelica::Mechanics::Rotational::Components::IdealGear;",
  },
  {
    id: "msl-rack-pinion",
    qualifiedName: "Modelica.Mechanics.Translational.Components.IdealGearR2T",
    functionIri: IOF.TransportFunction,
    inputPortDomain: PHYSICAL_DOMAINS.MechanicalRotationalPort,
    outputPortDomain: PHYSICAL_DOMAINS.MechanicalTranslationalPort,
    description: "Ideal rotational-to-translational rack-and-pinion gear",
    modelicaTemplate: "Modelica.Mechanics.Translational.Components.IdealGearR2T rackPinion(ratio=0.05);",
    sysmlTemplate: "part rackPinion : Modelica::Mechanics::Translational::Components::IdealGearR2T;",
  },
  {
    id: "msl-controlled-pump",
    qualifiedName: "Modelica.Fluid.Machines.ControlledPump",
    functionIri: IOF.ActuatorFunction,
    inputPortDomain: PHYSICAL_DOMAINS.MechanicalRotationalPort,
    outputPortDomain: PHYSICAL_DOMAINS.HydraulicPort,
    description: "Centrifugal hydraulic pump converting rotational shaft power to hydraulic fluid flow",
    modelicaTemplate: "Modelica.Fluid.Machines.ControlledPump pump;",
    sysmlTemplate: "part pump : Modelica::Fluid::Machines::ControlledPump;",
  },
  {
    id: "msl-hydraulic-motor",
    qualifiedName: "Modelica.Fluid.Machines.SweptVolume",
    functionIri: IOF.ActuatorFunction,
    inputPortDomain: PHYSICAL_DOMAINS.HydraulicPort,
    outputPortDomain: PHYSICAL_DOMAINS.MechanicalRotationalPort,
    description: "Hydraulic actuator converting fluid pressure/flow into rotational shaft motion",
    modelicaTemplate: "Modelica.Fluid.Machines.SweptVolume hydMotor;",
    sysmlTemplate: "part hydMotor : Modelica::Fluid::Machines::SweptVolume;",
  },
  {
    id: "msl-pressure-sensor",
    qualifiedName: "Modelica.Fluid.Sensors.Pressure",
    functionIri: IOF.SensorFunction,
    inputPortDomain: PHYSICAL_DOMAINS.HydraulicPort,
    outputPortDomain: PHYSICAL_DOMAINS.SignalPort,
    description: "Hydraulic pressure transducer emitting a real-valued control signal",
    modelicaTemplate: "Modelica.Fluid.Sensors.Pressure pSensor;",
    sysmlTemplate: "part pSensor : Modelica::Fluid::Sensors::Pressure;",
  },
  {
    id: "msl-voltage-sensor",
    qualifiedName: "Modelica.Electrical.Analog.Sensors.VoltageSensor",
    functionIri: IOF.SensorFunction,
    inputPortDomain: PHYSICAL_DOMAINS.ElectricalPort,
    outputPortDomain: PHYSICAL_DOMAINS.SignalPort,
    description: "Electrical voltage transducer emitting a real-valued measurement signal",
    modelicaTemplate: "Modelica.Electrical.Analog.Sensors.VoltageSensor vSensor;",
    sysmlTemplate: "part vSensor : Modelica::Electrical::Analog::Sensors::VoltageSensor;",
  },
];

export class SemanticComponentCatalog {
  private readonly components: SemanticComponentDescriptor[];

  constructor(initialComponents: readonly SemanticComponentDescriptor[] = BUILT_IN_SEMANTIC_COMPONENTS) {
    this.components = [...initialComponents];
  }

  public register(component: SemanticComponentDescriptor): void {
    this.components.push(component);
  }

  public findByFunction(functionIri: string): SemanticComponentDescriptor[] {
    return this.components.filter((c) => c.functionIri === functionIri);
  }

  /**
   * Finds shortest adapter/transducer chains (up to `maxHops`) converting `sourceDomain` to `targetDomain`.
   */
  public findAdapterChain(sourceDomain: string, targetDomain: string, maxHops = 2): AdapterChainSuggestion[] {
    if (sourceDomain === targetDomain) return [];

    const results: AdapterChainSuggestion[] = [];
    const queue: Array<{ currentDomain: string; path: SemanticComponentDescriptor[] }> = [
      { currentDomain: sourceDomain, path: [] },
    ];

    while (queue.length > 0) {
      const state = queue.shift();
      if (!state) continue;
      if (state.path.length >= maxHops) continue;

      for (const comp of this.components) {
        if (comp.inputPortDomain !== state.currentDomain) continue;
        if (state.path.some((p) => p.id === comp.id)) continue;

        const nextPath = [...state.path, comp];
        if (comp.outputPortDomain === targetDomain) {
          results.push({
            hops: nextPath.length,
            components: nextPath,
            modelicaSnippet: nextPath.map((c) => c.modelicaTemplate).join("\n"),
            sysmlSnippet: nextPath.map((c) => c.sysmlTemplate).join("\n"),
          });
        } else if (nextPath.length < maxHops) {
          queue.push({ currentDomain: comp.outputPortDomain, path: nextPath });
        }
      }
    }

    return results.sort((a, b) => a.hops - b.hops);
  }
}
