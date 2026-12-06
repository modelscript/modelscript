// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ontology — Universal Semantic Axiom Projector.
 *
 * Declaratively projects language-agnostic SymbolIndex entries and topologies
 * into BFO 2020 (ISO/IEC 21838-2) and IOF Core-aligned OWL2 DL axioms
 * for incremental consumption by the in-WASM Tableau Reasoner.
 */

import { BFO, IOF, PHYSICAL_DOMAINS, RELATIONS } from "./bfo_vocabulary.js";
import type { OntologySymbolEntry, OntologySymbolIndex as SymbolIndex } from "./symbol-types.js";
import type { OWL2Axiom } from "./wasm_ontology.js";

export interface SemanticClassificationResult {
  readonly superClassIri?: string | undefined;
  readonly isIndividual?: boolean | undefined;
  readonly physicalDomainPortIri?: string | undefined;
  readonly extraAxioms?: readonly OWL2Axiom[] | undefined;
}

export interface SemanticProjectionAdapter {
  readonly langId: string;
  readonly classifySymbol?: ((entry: OntologySymbolEntry) => SemanticClassificationResult | undefined) | undefined;
}

export interface ProjectorOptions {
  sourceLang?: string | undefined;
  sourceUri?: string | undefined;
  basePrefix?: string | undefined;
  adapter?: SemanticProjectionAdapter | undefined;
}

const DOMAIN_PORT_ALIASES: Record<string, string> = {
  electrical: PHYSICAL_DOMAINS.ElectricalPort,
  electric: PHYSICAL_DOMAINS.ElectricalPort,
  pin: PHYSICAL_DOMAINS.ElectricalPort,
  voltage: PHYSICAL_DOMAINS.ElectricalPort,
  current: PHYSICAL_DOMAINS.ElectricalPort,
  terminal: PHYSICAL_DOMAINS.ElectricalPort,
  thermal: PHYSICAL_DOMAINS.ThermalPort,
  heat: PHYSICAL_DOMAINS.ThermalPort,
  heatport: PHYSICAL_DOMAINS.ThermalPort,
  rotational: PHYSICAL_DOMAINS.MechanicalRotationalPort,
  torque: PHYSICAL_DOMAINS.MechanicalRotationalPort,
  flange: PHYSICAL_DOMAINS.MechanicalRotationalPort,
  translational: PHYSICAL_DOMAINS.MechanicalTranslationalPort,
  force: PHYSICAL_DOMAINS.MechanicalTranslationalPort,
  hydraulic: PHYSICAL_DOMAINS.HydraulicPort,
  fluid: PHYSICAL_DOMAINS.HydraulicPort,
  pneumatic: PHYSICAL_DOMAINS.PneumaticPort,
  signal: PHYSICAL_DOMAINS.SignalPort,
  realinput: PHYSICAL_DOMAINS.SignalPort,
  realoutput: PHYSICAL_DOMAINS.SignalPort,
  booleaninput: PHYSICAL_DOMAINS.SignalPort,
  booleanoutput: PHYSICAL_DOMAINS.SignalPort,
};

function inferPhysicalDomainPort(entry: OntologySymbolEntry, adapterClass?: string): string | undefined {
  if (adapterClass) return adapterClass;
  const meta = entry.metadata || {};
  const explicit =
    meta["physicalDomain"] ?? meta["portDomain"] ?? meta["portKind"] ?? meta["domain"] ?? meta["typeName"];
  if (typeof explicit === "string") {
    const norm = explicit.toLowerCase().replace(/[^a-z]/g, "");
    for (const [key, iri] of Object.entries(DOMAIN_PORT_ALIASES)) {
      if (norm.includes(key)) return iri;
    }
  }
  const combined = `${entry.kind ?? ""} ${entry.ruleName ?? ""} ${entry.name ?? ""}`.toLowerCase();
  for (const [key, iri] of Object.entries(DOMAIN_PORT_ALIASES)) {
    if (combined.includes(key)) return iri;
  }
  return undefined;
}

function resolveRefIri(ref: string, prefix: string): string {
  return ref.includes(":") ? ref : `${prefix}${ref}`;
}

function isProcessEntry(entry: OntologySymbolEntry): boolean {
  const kindStr = String(entry.kind || "").toLowerCase();
  const ruleStr = String(entry.ruleName || "").toLowerCase();
  const meta = entry.metadata || {};
  return (
    kindStr.includes("action") ||
    kindStr.includes("process") ||
    kindStr.includes("event") ||
    kindStr.includes("transition") ||
    ruleStr.includes("action") ||
    ruleStr.includes("process") ||
    ruleStr.includes("state_transition") ||
    meta["defKind"] === "action"
  );
}

function isRequirementEntry(entry: OntologySymbolEntry): boolean {
  const kindStr = String(entry.kind || "").toLowerCase();
  const ruleStr = String(entry.ruleName || "").toLowerCase();
  const meta = entry.metadata || {};
  return (
    kindStr.includes("requirement") ||
    kindStr.includes("concern") ||
    kindStr.includes("constraint") ||
    ruleStr.includes("requirement") ||
    ruleStr.includes("constraint") ||
    meta["defKind"] === "requirement"
  );
}

export class SemanticAxiomProjector {
  private static adapters = new Map<string, SemanticProjectionAdapter>();

  public static registerAdapter(adapter: SemanticProjectionAdapter): void {
    this.adapters.set(adapter.langId.toLowerCase(), adapter);
  }

  public static getAdapter(langId: string): SemanticProjectionAdapter | undefined {
    return this.adapters.get(langId.toLowerCase());
  }

  public static clearAdapters(): void {
    this.adapters.clear();
  }

  /**
   * Projects a flat SymbolIndex into a set of BFO/IOF-aligned OWL2 axioms.
   */
  public static projectSymbolIndex(symbolIndex: SymbolIndex, options?: ProjectorOptions): OWL2Axiom[] {
    const axioms: OWL2Axiom[] = [];
    const lang = options?.sourceLang ?? "polyglot";
    const prefix = options?.basePrefix ?? `${lang}:`;
    const adapter = options?.adapter ?? this.getAdapter(lang);

    for (const [, entry] of symbolIndex.symbols.entries()) {
      if (!entry || !entry.name) continue;

      let qualifiedName = entry.name;
      const parent = entry.parentId !== null ? symbolIndex.symbols.get(entry.parentId) : undefined;
      if (parent && parent.name && !entry.name.startsWith(parent.name)) {
        qualifiedName = `${parent.name}.${entry.name}`;
      }
      const parentIri = parent?.name ? `${prefix}${parent.name}` : undefined;
      const entityIri = `${prefix}${qualifiedName}`;
      const kindStr = String(entry.kind || "").toLowerCase();
      const ruleStr = String(entry.ruleName || "").toLowerCase();
      const meta = entry.metadata || {};

      const isClassOrDef =
        kindStr === "class" ||
        kindStr === "def" ||
        ruleStr.includes("definition") ||
        ruleStr.includes("declaration") ||
        meta["classKind"] !== undefined;

      // 0. Declarative Language Adapter Classification (if registered)
      const adapterResult = adapter?.classifySymbol?.(entry);
      if (adapterResult?.superClassIri) {
        const useIndividual = adapterResult.isIndividual ?? !isClassOrDef;
        if (useIndividual) {
          axioms.push(
            { type: "IndividualDeclaration", iri: entityIri, sourceLang: lang },
            {
              type: "ClassAssertion",
              classIri: adapterResult.superClassIri,
              individualIri: entityIri,
              sourceLang: lang,
            },
          );
        } else {
          axioms.push(
            { type: "ClassDeclaration", iri: entityIri, sourceLang: lang, sourceQualifiedName: entry.name },
            {
              type: "SubClassOf",
              subClassIri: entityIri,
              superClassIri: adapterResult.superClassIri,
              sourceLang: lang,
            },
          );
        }
        const resolvedDomainPortIri =
          adapterResult.physicalDomainPortIri ??
          (adapterResult.superClassIri === IOF.Port ? inferPhysicalDomainPort(entry) : undefined);
        if (resolvedDomainPortIri) {
          axioms.push(
            useIndividual
              ? {
                  type: "ClassAssertion",
                  classIri: resolvedDomainPortIri,
                  individualIri: entityIri,
                  sourceLang: lang,
                }
              : {
                  type: "SubClassOf",
                  subClassIri: entityIri,
                  superClassIri: resolvedDomainPortIri,
                  sourceLang: lang,
                },
          );
        }
        if (adapterResult.extraAxioms) {
          axioms.push(...adapterResult.extraAxioms);
        }
      } else {
        // 1. Heuristic BFO/IOF Classification
        const isTimesliceOrSnapshot =
          kindStr.includes("timeslice") ||
          kindStr.includes("snapshot") ||
          ruleStr.includes("timeslice") ||
          ruleStr.includes("snapshot") ||
          meta["occurrenceKind"] === "timeslice" ||
          meta["occurrenceKind"] === "snapshot";

        const isProcessOrAction = isProcessEntry(entry);

        const isPortOrInterface =
          kindStr.includes("port") ||
          kindStr.includes("pin") ||
          kindStr.includes("flange") ||
          kindStr.includes("terminal") ||
          kindStr.includes("connector") ||
          ruleStr.includes("port") ||
          ruleStr.includes("pin") ||
          ruleStr.includes("connector") ||
          meta["defKind"] === "port" ||
          meta["isPort"] === true;

        const isRequirementOrSpec = isRequirementEntry(entry);

        const isParameterOrQuality =
          kindStr.includes("parameter") ||
          kindStr.includes("variable") ||
          kindStr.includes("attribute") ||
          meta["variability"] === "parameter" ||
          meta["defKind"] === "attribute";

        // 2. Emit BFO Classification Axioms
        if (isTimesliceOrSnapshot) {
          const isSnapshot =
            kindStr.includes("snapshot") || ruleStr.includes("snapshot") || meta["occurrenceKind"] === "snapshot";
          const temporalSuper = isSnapshot ? BFO.ProcessBoundary : BFO.TemporalRegion;
          if (isClassOrDef) {
            axioms.push(
              { type: "ClassDeclaration", iri: entityIri, sourceLang: lang, sourceQualifiedName: entry.name },
              { type: "SubClassOf", subClassIri: entityIri, superClassIri: temporalSuper, sourceLang: lang },
            );
          } else {
            axioms.push(
              { type: "IndividualDeclaration", iri: entityIri, sourceLang: lang },
              { type: "ClassAssertion", classIri: temporalSuper, individualIri: entityIri, sourceLang: lang },
            );
            if (parentIri && parent && isProcessEntry(parent)) {
              axioms.push({
                type: "ObjectPropertyAssertion",
                propertyIri: RELATIONS.occupies_temporal_region,
                subjectIri: parentIri,
                objectIri: entityIri,
                sourceLang: lang,
              });
            }
          }
        } else if (isProcessOrAction) {
          axioms.push(
            {
              type: "ClassDeclaration",
              iri: entityIri,
              sourceLang: lang,
              sourceQualifiedName: entry.name,
            },
            {
              type: "SubClassOf",
              subClassIri: entityIri,
              superClassIri: BFO.Process,
              sourceLang: lang,
            },
          );
        } else if (isPortOrInterface) {
          const domainPortIri = inferPhysicalDomainPort(entry, adapterResult?.physicalDomainPortIri);
          const portSuper = domainPortIri ?? IOF.Port;
          if (isClassOrDef) {
            axioms.push(
              {
                type: "ClassDeclaration",
                iri: entityIri,
                sourceLang: lang,
                sourceQualifiedName: entry.name,
              },
              {
                type: "SubClassOf",
                subClassIri: entityIri,
                superClassIri: portSuper,
                sourceLang: lang,
              },
            );
          } else {
            axioms.push(
              {
                type: "IndividualDeclaration",
                iri: entityIri,
                sourceLang: lang,
              },
              {
                type: "ClassAssertion",
                classIri: portSuper,
                individualIri: entityIri,
                sourceLang: lang,
              },
            );
          }

          if (parentIri) {
            axioms.push({
              type: "ObjectPropertyAssertion",
              propertyIri: RELATIONS.has_part,
              subjectIri: parentIri,
              objectIri: entityIri,
              sourceLang: lang,
            });
          }
        } else if (isRequirementOrSpec) {
          if (isClassOrDef) {
            axioms.push(
              {
                type: "ClassDeclaration",
                iri: entityIri,
                sourceLang: lang,
                sourceQualifiedName: entry.name,
              },
              {
                type: "SubClassOf",
                subClassIri: entityIri,
                superClassIri: IOF.RequirementSpecification,
                sourceLang: lang,
              },
            );
          } else {
            axioms.push(
              {
                type: "IndividualDeclaration",
                iri: entityIri,
                sourceLang: lang,
              },
              {
                type: "ClassAssertion",
                classIri: IOF.RequirementSpecification,
                individualIri: entityIri,
                sourceLang: lang,
              },
            );
          }
        } else if (isParameterOrQuality) {
          axioms.push({
            type: "ClassDeclaration",
            iri: entityIri,
            sourceLang: lang,
            sourceQualifiedName: entry.name,
          });

          const hasExplicitInherits = Array.isArray(entry.inherits) && entry.inherits.length > 0;
          if (!hasExplicitInherits && !kindStr.includes("component")) {
            axioms.push({
              type: "SubClassOf",
              subClassIri: entityIri,
              superClassIri: BFO.Quality,
              sourceLang: lang,
            });
            if (parentIri && parent && !isProcessEntry(parent) && !isRequirementEntry(parent)) {
              axioms.push({
                type: "ObjectPropertyAssertion",
                propertyIri: RELATIONS.inheres_in,
                subjectIri: entityIri,
                objectIri: parentIri,
                sourceLang: lang,
              });
            }
          }

          // Numeric bounds / value projection if known
          const rawVal = meta["value"] ?? meta["default"] ?? meta["start"];
          const numVal = typeof rawVal === "number" ? rawVal : parseFloat(String(rawVal));
          if (!Number.isNaN(numVal)) {
            axioms.push({
              type: "DataPropertyAssertion",
              propertyIri: "qudt:numericValue",
              subjectIri: entityIri,
              value: String(numVal),
              datatype: "xsd:double",
              minVal: meta["min"] !== undefined ? Number(meta["min"]) : undefined,
              maxVal: meta["max"] !== undefined ? Number(meta["max"]) : undefined,
              sourceLang: lang,
            });
          }
        } else {
          // Standard Material Artifact / Component
          if (isClassOrDef) {
            axioms.push(
              {
                type: "ClassDeclaration",
                iri: entityIri,
                sourceLang: lang,
                sourceQualifiedName: entry.name,
              },
              {
                type: "SubClassOf",
                subClassIri: entityIri,
                superClassIri: IOF.Component,
                sourceLang: lang,
              },
            );
          } else {
            axioms.push(
              {
                type: "IndividualDeclaration",
                iri: entityIri,
                sourceLang: lang,
              },
              {
                type: "ClassAssertion",
                classIri: IOF.Component,
                individualIri: entityIri,
                sourceLang: lang,
              },
            );
          }
        }
      }

      // 2b. Unit, Topology, Traceability & Behavioral Participation Links
      if (meta["unit"] !== undefined && meta["unit"] !== null && String(meta["unit"]).trim().length > 0) {
        axioms.push({
          type: "DataPropertyAssertion",
          propertyIri: RELATIONS.has_unit,
          subjectIri: entityIri,
          value: String(meta["unit"]),
          datatype: "xsd:string",
          sourceLang: lang,
        });
      }

      const connectedTo = meta["connectedTo"];
      if (connectedTo) {
        const targets = Array.isArray(connectedTo) ? connectedTo : [connectedTo];
        for (const t of targets) {
          if (typeof t === "string" && t.length > 0) {
            axioms.push({
              type: "ObjectPropertyAssertion",
              propertyIri: RELATIONS.connected_to,
              subjectIri: entityIri,
              objectIri: resolveRefIri(t, prefix),
              sourceLang: lang,
            });
          }
        }
      }

      if (typeof meta["from"] === "string" && typeof meta["to"] === "string") {
        axioms.push({
          type: "ObjectPropertyAssertion",
          propertyIri: RELATIONS.connected_to,
          subjectIri: resolveRefIri(meta["from"], prefix),
          objectIri: resolveRefIri(meta["to"], prefix),
          sourceLang: lang,
        });
      }

      if (meta["satisfies"]) {
        const reqs = Array.isArray(meta["satisfies"]) ? meta["satisfies"] : [meta["satisfies"]];
        for (const req of reqs) {
          if (typeof req === "string" && req.length > 0) {
            axioms.push({
              type: "ObjectPropertyAssertion",
              propertyIri: RELATIONS.satisfies,
              subjectIri: entityIri,
              objectIri: resolveRefIri(req, prefix),
              sourceLang: lang,
            });
          }
        }
      }

      if (meta["verifies"]) {
        const reqs = Array.isArray(meta["verifies"]) ? meta["verifies"] : [meta["verifies"]];
        for (const req of reqs) {
          if (typeof req === "string" && req.length > 0) {
            axioms.push({
              type: "ObjectPropertyAssertion",
              propertyIri: RELATIONS.verifies,
              subjectIri: entityIri,
              objectIri: resolveRefIri(req, prefix),
              sourceLang: lang,
            });
          }
        }
      }

      if (typeof meta["performs"] === "string" && meta["performs"].length > 0) {
        axioms.push({
          type: "ObjectPropertyAssertion",
          propertyIri: RELATIONS.has_participant,
          subjectIri: resolveRefIri(meta["performs"], prefix),
          objectIri: entityIri,
          sourceLang: lang,
        });
      }

      if (typeof meta["realizes"] === "string" && meta["realizes"].length > 0) {
        axioms.push({
          type: "ObjectPropertyAssertion",
          propertyIri: RELATIONS.realizes,
          subjectIri: entityIri,
          objectIri: resolveRefIri(meta["realizes"], prefix),
          sourceLang: lang,
        });
      }

      // 3. Subclassing / Type Hierarchy
      if (entry.inherits && Array.isArray(entry.inherits)) {
        for (const sup of entry.inherits) {
          if (sup && typeof sup === "string") {
            const superIri = sup.includes(":") ? sup : `${prefix}${sup}`;
            axioms.push({
              type: "SubClassOf",
              subClassIri: entityIri,
              superClassIri: superIri,
              sourceLang: lang,
            });
          }
        }
      }

      // 4. Scope Disjointness Annotations
      if (meta["isDisjoint"] === true || meta["disjointWith"]) {
        const others = Array.isArray(meta["disjointWith"]) ? meta["disjointWith"] : [meta["disjointWith"]];
        const disjointIris = [
          entityIri,
          ...others.filter(Boolean).map((o: string) => (o.includes(":") ? o : `${prefix}${o}`)),
        ];
        if (disjointIris.length >= 2) {
          axioms.push({
            type: "DisjointClasses",
            classIris: disjointIris,
            sourceLang: lang,
          });
        }
      }

      // 5. Domain-Specific Physics & Integrity Axioms (sound TBox disjointness)
      // 5a. Electrical (SPICE / Verilog-A / PSCAD): Safe Operating Area (SOA)
      const vMax = meta["vmax"] ?? meta["vrated"] ?? meta["breakdown"];
      const vAct = meta["voltage"] ?? meta["v"];
      if (vMax !== undefined && vAct !== undefined) {
        const numVMax = Number(vMax);
        const numVAct = Number(vAct);
        if (!Number.isNaN(numVMax) && !Number.isNaN(numVAct) && numVAct > numVMax) {
          axioms.push(
            {
              type: "DisjointClasses",
              classIris: [`${prefix}CompliantOperatingCondition`, `${prefix}OvervoltageViolation`],
              sourceLang: lang,
            },
            {
              type: "SubClassOf",
              subClassIri: entityIri,
              superClassIri: `${prefix}CompliantOperatingCondition`,
              sourceLang: lang,
            },
            {
              type: "SubClassOf",
              subClassIri: entityIri,
              superClassIri: `${prefix}OvervoltageViolation`,
              sourceLang: lang,
            },
          );
        }
      }

      // 5b. Robotics (URDF / Multibody): Joint Limits & Inertia
      if (meta["lower"] !== undefined && meta["upper"] !== undefined) {
        const lower = Number(meta["lower"]);
        const upper = Number(meta["upper"]);
        if (!Number.isNaN(lower) && !Number.isNaN(upper) && lower > upper) {
          axioms.push(
            {
              type: "DisjointClasses",
              classIris: [`${prefix}ConsistentKinematicJoint`, `${prefix}InvertedLimitViolation`],
              sourceLang: lang,
            },
            {
              type: "SubClassOf",
              subClassIri: entityIri,
              superClassIri: `${prefix}ConsistentKinematicJoint`,
              sourceLang: lang,
            },
            {
              type: "SubClassOf",
              subClassIri: entityIri,
              superClassIri: `${prefix}InvertedLimitViolation`,
              sourceLang: lang,
            },
          );
        }
      }
      if (meta["ixx"] !== undefined && Number(meta["ixx"]) <= 0) {
        axioms.push(
          {
            type: "DisjointClasses",
            classIris: [`${prefix}PositiveDefiniteInertia`, `${prefix}NonPhysicalInertiaViolation`],
            sourceLang: lang,
          },
          {
            type: "SubClassOf",
            subClassIri: entityIri,
            superClassIri: `${prefix}PositiveDefiniteInertia`,
            sourceLang: lang,
          },
          {
            type: "SubClassOf",
            subClassIri: entityIri,
            superClassIri: `${prefix}NonPhysicalInertiaViolation`,
            sourceLang: lang,
          },
        );
      }

      // 5c. Biochemical (SBML / Reaction Networks): Empty Reactants Mass Imbalance
      if (ruleStr.includes("reaction") || meta["defKind"] === "reaction") {
        const reactants = meta["reactants"] as { length?: number } | undefined;
        const products = meta["products"] as { length?: number } | undefined;
        const reactantsCount = (meta["reactantsCount"] as number | undefined) ?? reactants?.length;
        const productsCount = (meta["productsCount"] as number | undefined) ?? products?.length;
        const isBoundary = meta["boundary"] === true || meta["isBoundary"] === true;
        if (reactantsCount === 0 && typeof productsCount === "number" && productsCount > 0 && !isBoundary) {
          axioms.push(
            {
              type: "DisjointClasses",
              classIris: [`${prefix}MassConservingReaction`, `${prefix}EmptyReactantImbalanceViolation`],
              sourceLang: lang,
            },
            {
              type: "SubClassOf",
              subClassIri: entityIri,
              superClassIri: `${prefix}MassConservingReaction`,
              sourceLang: lang,
            },
            {
              type: "SubClassOf",
              subClassIri: entityIri,
              superClassIri: `${prefix}EmptyReactantImbalanceViolation`,
              sourceLang: lang,
            },
          );
        }
      }

      // 5d. 3D CAD (STEP / OpenSCAD): Degenerate Bounding Box
      const dx = meta["dx"] ?? meta["width"];
      const dy = meta["dy"] ?? meta["depth"];
      const dz = meta["dz"] ?? meta["height"];
      if (dx !== undefined && dy !== undefined && dz !== undefined) {
        if (Number(dx) <= 0 || Number(dy) <= 0 || Number(dz) <= 0) {
          axioms.push(
            {
              type: "DisjointClasses",
              classIris: [`${prefix}ValidSolidEnvelope`, `${prefix}DegenerateVolumeViolation`],
              sourceLang: lang,
            },
            {
              type: "SubClassOf",
              subClassIri: entityIri,
              superClassIri: `${prefix}ValidSolidEnvelope`,
              sourceLang: lang,
            },
            {
              type: "SubClassOf",
              subClassIri: entityIri,
              superClassIri: `${prefix}DegenerateVolumeViolation`,
              sourceLang: lang,
            },
          );
        }
      }
    }

    return axioms;
  }
}
