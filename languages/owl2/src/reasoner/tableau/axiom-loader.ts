// SPDX-License-Identifier: AGPL-3.0-or-later

import type { OWL2Axiom } from "@modelscript/ontology";
import { addNamedClassToSet, type TableauAxiomInput, type TableauKB } from "./types.js";

export function addAxiomToKB(kb: TableauKB, ax: OWL2Axiom | Record<string, unknown>): void {
  const t = String((ax as { type?: string }).type ?? "");
  const a = ax as TableauAxiomInput;
  switch (t) {
    case "ClassDeclaration": {
      const iri = String(a.iri);
      addNamedClassToSet(kb.classes, iri);
      if (Array.isArray(a.intersectionOf) && a.intersectionOf.length >= 1) {
        const opIris: string[] = a.intersectionOf.map(String);
        for (const op of opIris) addNamedClassToSet(kb.classes, op);
        kb.subClassAxioms.push({
          sub: {
            kind: "ObjectIntersectionOf",
            operands: opIris.map((op) => ({ kind: "NamedClass", iri: op })),
          },
          sup: { kind: "NamedClass", iri },
        });
      }
      if (Array.isArray(a.unionOf) && a.unionOf.length >= 1) {
        const opIris: string[] = a.unionOf.map(String);
        for (const op of opIris) addNamedClassToSet(kb.classes, op);
        kb.subClassAxioms.push({
          sub: { kind: "NamedClass", iri },
          sup: {
            kind: "ObjectUnionOf",
            operands: opIris.map((op) => ({ kind: "NamedClass", iri: op })),
          },
        });
      }
      if (typeof a.complementOf === "string" && a.complementOf) {
        const opIri = String(a.complementOf);
        addNamedClassToSet(kb.classes, opIri);
        kb.subClassAxioms.push({
          sub: { kind: "NamedClass", iri },
          sup: { kind: "ObjectComplementOf", operand: { kind: "NamedClass", iri: opIri } },
        });
        kb.subClassAxioms.push({
          sub: { kind: "ObjectComplementOf", operand: { kind: "NamedClass", iri: opIri } },
          sup: { kind: "NamedClass", iri },
        });
      }
      if (a.someValuesFrom && typeof a.someValuesFrom === "object") {
        const svf = a.someValuesFrom;
        const propIri = String(svf.propertyIri);
        const fillerIri = String(svf.fillerClassIri ?? "owl:Thing");
        kb.objectProperties.add(propIri);
        addNamedClassToSet(kb.classes, fillerIri);
        kb.subClassAxioms.push({
          sub: {
            kind: "ObjectSomeValuesFrom",
            property: propIri,
            filler: { kind: "NamedClass", iri: fillerIri },
          },
          sup: { kind: "NamedClass", iri },
        });
      }
      if (a.allValuesFrom && typeof a.allValuesFrom === "object") {
        const avf = a.allValuesFrom;
        const propIri = String(avf.propertyIri);
        const fillerIri = String(avf.targetClassIri ?? "owl:Thing");
        kb.objectProperties.add(propIri);
        addNamedClassToSet(kb.classes, fillerIri);
        kb.subClassAxioms.push({
          sub: {
            kind: "ObjectAllValuesFrom",
            property: propIri,
            filler: { kind: "NamedClass", iri: fillerIri },
          },
          sup: { kind: "NamedClass", iri },
        });
      }
      break;
    }
    case "ObjectPropertyDeclaration":
      kb.objectProperties.add(String(a.iri));
      break;
    case "DataPropertyDeclaration":
      kb.dataProperties.add(String(a.iri));
      break;
    case "IndividualDeclaration":
      kb.namedIndividuals.add(String(a.iri));
      break;
    case "SubClassOf": {
      const subIri = String(a.subClassIri);
      const supIri = String(a.superClassIri);
      addNamedClassToSet(kb.classes, subIri);
      addNamedClassToSet(kb.classes, supIri);
      kb.subClassAxioms.push({
        sub: { kind: "NamedClass", iri: subIri },
        sup: { kind: "NamedClass", iri: supIri },
      });
      break;
    }
    case "EquivalentClasses": {
      const iris: string[] = Array.isArray(a.classIris) ? a.classIris.map(String) : [];
      for (const iri of iris) addNamedClassToSet(kb.classes, iri);
      for (let i = 0; i < iris.length; i++) {
        for (let j = 0; j < iris.length; j++) {
          if (i !== j) {
            kb.subClassAxioms.push({
              sub: { kind: "NamedClass", iri: iris[i]! },
              sup: { kind: "NamedClass", iri: iris[j]! },
            });
          }
        }
      }
      break;
    }
    case "DisjointClasses": {
      const iris: string[] = Array.isArray(a.classIris) ? a.classIris.map(String) : [];
      for (const iri of iris) addNamedClassToSet(kb.classes, iri);
      kb.disjointClassSets.push(iris.map((iri) => ({ kind: "NamedClass", iri })));
      break;
    }
    case "DisjunctiveClass": {
      const supIri = String(a.superClassIri);
      const iris: string[] = Array.isArray(a.classIris) ? a.classIris.map(String) : [];
      addNamedClassToSet(kb.classes, supIri);
      for (const iri of iris) {
        addNamedClassToSet(kb.classes, iri);
        kb.subClassAxioms.push({
          sub: { kind: "NamedClass", iri },
          sup: { kind: "NamedClass", iri: supIri },
        });
      }
      if (a.unionEquiv || supIri.startsWith("__aux_")) {
        kb.subClassAxioms.push({
          sub: { kind: "NamedClass", iri: supIri },
          sup: {
            kind: "ObjectUnionOf",
            operands: iris.map((iri) => ({ kind: "NamedClass", iri })),
          },
        });
      }
      break;
    }
    case "ObjectSomeValuesFrom": {
      const subIri = String(a.subClassIri ?? "owl:Thing");
      const propIri = String(a.propertyIri);
      const fillerIri = String(a.fillerClassIri ?? "owl:Thing");
      addNamedClassToSet(kb.classes, subIri);
      kb.objectProperties.add(propIri);
      if (a.isNominal || kb.namedIndividuals.has(fillerIri)) {
        kb.namedIndividuals.add(fillerIri);
        kb.subClassAxioms.push({
          sub: { kind: "NamedClass", iri: subIri },
          sup: { kind: "ObjectHasValue", property: propIri, individual: fillerIri },
        });
      } else {
        addNamedClassToSet(kb.classes, fillerIri);
        kb.subClassAxioms.push({
          sub: { kind: "NamedClass", iri: subIri },
          sup: {
            kind: "ObjectSomeValuesFrom",
            property: propIri,
            filler: { kind: "NamedClass", iri: fillerIri },
          },
        });
      }
      break;
    }
    case "ObjectHasValue": {
      const subIri = String(a.classIri ?? a.subClassIri ?? "owl:Thing");
      const propIri = String(a.propertyIri);
      const indIri = String(a.individualIri ?? a.fillerClassIri);
      addNamedClassToSet(kb.classes, subIri);
      kb.objectProperties.add(propIri);
      kb.namedIndividuals.add(indIri);
      kb.subClassAxioms.push({
        sub: { kind: "NamedClass", iri: subIri },
        sup: { kind: "ObjectHasValue", property: propIri, individual: indIri },
      });
      break;
    }
    case "UniversalRestriction": {
      const subIri = String(a.classIri);
      const propIri = String(a.propertyIri);
      const targetIri = String(a.targetClassIri);
      addNamedClassToSet(kb.classes, subIri);
      addNamedClassToSet(kb.classes, targetIri);
      kb.objectProperties.add(propIri);
      kb.subClassAxioms.push({
        sub: { kind: "NamedClass", iri: subIri },
        sup: {
          kind: "ObjectAllValuesFrom",
          property: propIri,
          filler: { kind: "NamedClass", iri: targetIri },
        },
      });
      break;
    }
    case "DataSomeValuesFrom": {
      const subIri = String(a.subClassIri ?? a.classIri ?? "owl:Thing");
      const propIri = String(a.propertyIri);
      const rangeIri = String(a.fillerDatatypeIri ?? a.datatypeIri ?? "xsd:double");
      addNamedClassToSet(kb.classes, subIri);
      kb.dataProperties.add(propIri);
      kb.subClassAxioms.push({
        sub: { kind: "NamedClass", iri: subIri },
        sup: {
          kind: "DataSomeValuesFrom",
          property: propIri,
          range: {
            datatypeIri: rangeIri,
            facets: Array.isArray(a.facets) ? a.facets : [],
            ...(a.negated ? { negated: true } : {}),
          },
        },
      });
      break;
    }
    case "DataAllValuesFrom": {
      const subIri = String(a.subClassIri ?? a.classIri ?? "owl:Thing");
      const propIri = String(a.propertyIri);
      const rangeIri = String(a.fillerDatatypeIri ?? a.datatypeIri ?? "xsd:double");
      addNamedClassToSet(kb.classes, subIri);
      kb.dataProperties.add(propIri);
      kb.subClassAxioms.push({
        sub: { kind: "NamedClass", iri: subIri },
        sup: {
          kind: "DataAllValuesFrom",
          property: propIri,
          range: {
            datatypeIri: rangeIri,
            facets: Array.isArray(a.facets) ? a.facets : [],
            ...(a.negated ? { negated: true } : {}),
          },
        },
      });
      break;
    }
    case "DataHasValue": {
      const subIri = String(a.classIri ?? a.subClassIri ?? "owl:Thing");
      const propIri = String(a.propertyIri);
      const val = String(a.value ?? "");
      addNamedClassToSet(kb.classes, subIri);
      kb.dataProperties.add(propIri);
      kb.subClassAxioms.push({
        sub: { kind: "NamedClass", iri: subIri },
        sup: { kind: "DataHasValue", property: propIri, value: val },
      });
      break;
    }
    case "SelfRestriction": {
      const subIri = String(a.classIri);
      const propIri = String(a.propertyIri);
      addNamedClassToSet(kb.classes, subIri);
      kb.objectProperties.add(propIri);
      kb.subClassAxioms.push({
        sub: { kind: "NamedClass", iri: subIri },
        sup: { kind: "ObjectHasSelf", property: propIri },
      });
      break;
    }
    case "ObjectOneOf": {
      const clsIri = String(a.classIri);
      const inds: string[] = Array.isArray(a.individualIris) ? a.individualIris.map(String) : [];
      addNamedClassToSet(kb.classes, clsIri);
      for (const ind of inds) kb.namedIndividuals.add(ind);
      kb.subClassAxioms.push({
        sub: { kind: "NamedClass", iri: clsIri },
        sup: { kind: "ObjectOneOf", individuals: inds },
      });
      break;
    }
    case "QualifiedCardinality": {
      const clsIri = String(a.classIri);
      const propIri = String(a.propertyIri);
      const cardType: "min" | "max" | "exact" =
        a.cardinalityType === "max" ? "max" : a.cardinalityType === "exact" ? "exact" : "min";
      const count = Number(a.count ?? 1);
      addNamedClassToSet(kb.classes, clsIri);
      if (a.isDataCardinality || a.fillerDatatypeIri !== undefined || kb.dataProperties.has(propIri)) {
        const dtIri = String(a.fillerDatatypeIri ?? a.fillerClassIri ?? "rdfs:Literal");
        kb.dataProperties.add(propIri);
        kb.subClassAxioms.push({
          sub: { kind: "NamedClass", iri: clsIri },
          sup: {
            kind: "DataCardinality",
            cardType,
            count,
            property: propIri,
            range: { datatypeIri: dtIri, facets: Array.isArray(a.facets) ? a.facets : [] },
          },
        });
      } else {
        const fillerIri = String(a.fillerClassIri ?? "owl:Thing");
        addNamedClassToSet(kb.classes, fillerIri);
        kb.objectProperties.add(propIri);
        kb.subClassAxioms.push({
          sub: { kind: "NamedClass", iri: clsIri },
          sup: {
            kind: "ObjectCardinality",
            cardType,
            count,
            property: propIri,
            filler: { kind: "NamedClass", iri: fillerIri },
          },
        });
      }
      break;
    }
    case "SubObjectPropertyOf": {
      const sub = String(a.subPropertyIri);
      const sup = String(a.superPropertyIri);
      kb.objectProperties.add(sub);
      kb.objectProperties.add(sup);
      kb.subObjectProperties.push({ sub, sup });
      break;
    }
    case "SubPropertyChainOf":
    case "SubObjectPropertyChainOf": {
      const rawChain = Array.isArray(a.subPropertyChain)
        ? a.subPropertyChain
        : Array.isArray(a.propertyChainIris)
          ? a.propertyChainIris
          : [];
      const chain: string[] = rawChain.map(String);
      const sup = String(a.superPropertyIri);
      for (const p of chain) kb.objectProperties.add(p);
      kb.objectProperties.add(sup);
      if (chain.length >= 2) {
        kb.propertyChains.push({ chain, superProperty: sup });
      }
      break;
    }
    case "TransitiveObjectProperty":
      kb.objectProperties.add(String(a.propertyIri));
      kb.transitiveProperties.add(String(a.propertyIri));
      break;
    case "SymmetricObjectProperty":
      kb.objectProperties.add(String(a.propertyIri));
      kb.symmetricProperties.add(String(a.propertyIri));
      break;
    case "AsymmetricObjectProperty":
      kb.objectProperties.add(String(a.propertyIri));
      kb.asymmetricProperties.add(String(a.propertyIri));
      break;
    case "ReflexiveObjectProperty":
      kb.objectProperties.add(String(a.propertyIri));
      kb.reflexiveProperties.add(String(a.propertyIri));
      break;
    case "IrreflexiveObjectProperty":
      kb.objectProperties.add(String(a.propertyIri));
      kb.irreflexiveProperties.add(String(a.propertyIri));
      break;
    case "FunctionalObjectProperty":
      kb.objectProperties.add(String(a.propertyIri));
      kb.functionalObjectProperties.add(String(a.propertyIri));
      break;
    case "InverseFunctionalObjectProperty":
      kb.objectProperties.add(String(a.propertyIri));
      kb.inverseFunctionalObjectProperties.add(String(a.propertyIri));
      break;
    case "FunctionalDataProperty":
      kb.dataProperties.add(String(a.propertyIri));
      kb.functionalDataProperties.add(String(a.propertyIri));
      break;
    case "InverseObjectProperty": {
      const p1 = String(a.propertyIri);
      const p2 = String(a.inversePropertyIri);
      kb.objectProperties.add(p1);
      kb.objectProperties.add(p2);
      kb.inverseProperties.push({ p1, p2 });
      break;
    }
    case "DisjointObjectProperties": {
      const props: string[] = Array.isArray(a.propertyIris) ? a.propertyIris.map(String) : [];
      for (const p of props) kb.objectProperties.add(p);
      kb.disjointObjectPropertySets.push(props);
      break;
    }
    case "ObjectPropertyDomain": {
      const p = String(a.propertyIri);
      const dom = String(a.domainIri);
      kb.objectProperties.add(p);
      addNamedClassToSet(kb.classes, dom);
      const list = kb.objectPropertyDomains.get(p) ?? [];
      list.push({ kind: "NamedClass", iri: dom });
      kb.objectPropertyDomains.set(p, list);
      break;
    }
    case "ObjectPropertyRange": {
      const p = String(a.propertyIri);
      const rng = String(a.rangeIri);
      kb.objectProperties.add(p);
      addNamedClassToSet(kb.classes, rng);
      const list = kb.objectPropertyRanges.get(p) ?? [];
      list.push({ kind: "NamedClass", iri: rng });
      kb.objectPropertyRanges.set(p, list);
      break;
    }
    case "DataPropertyDomain": {
      const p = String(a.propertyIri);
      const dom = String(a.domainIri);
      kb.dataProperties.add(p);
      addNamedClassToSet(kb.classes, dom);
      const list = kb.dataPropertyDomains.get(p) ?? [];
      list.push({ kind: "NamedClass", iri: dom });
      kb.dataPropertyDomains.set(p, list);
      break;
    }
    case "DataPropertyRange": {
      const p = String(a.propertyIri);
      const rng = String(a.rangeIri);
      kb.dataProperties.add(p);
      const list = kb.dataPropertyRanges.get(p) ?? [];
      list.push({
        datatypeIri: rng,
        facets: Array.isArray(a.facets) ? a.facets : [],
        ...(a.negated ? { negated: true } : {}),
      });
      kb.dataPropertyRanges.set(p, list);
      break;
    }
    case "HasKey": {
      const clsIri = String(a.classIri ?? "");
      const objectProperties = Array.isArray(a.objectPropertyIris) ? a.objectPropertyIris.map(String) : [];
      const dataProperties = Array.isArray(a.dataPropertyIris) ? a.dataPropertyIris.map(String) : [];
      if (clsIri && (objectProperties.length > 0 || dataProperties.length > 0)) {
        addNamedClassToSet(kb.classes, clsIri);
        for (const p of objectProperties) kb.objectProperties.add(p);
        for (const p of dataProperties) kb.dataProperties.add(p);
        kb.hasKeyAxioms.push({
          classExpr: { kind: "NamedClass", iri: clsIri },
          objectProperties,
          dataProperties,
        });
      }
      break;
    }
    case "ClassAssertion": {
      const clsIri = String(a.classIri);
      const indIri = String(a.individualIri);
      addNamedClassToSet(kb.classes, clsIri);
      kb.namedIndividuals.add(indIri);
      kb.classAssertions.push({
        individual: indIri,
        concept: { kind: "NamedClass", iri: clsIri },
      });
      break;
    }
    case "ObjectPropertyAssertion": {
      const prop = String(a.propertyIri);
      const subj = String(a.subjectIri);
      const obj = String(a.objectIri);
      kb.objectProperties.add(prop);
      kb.namedIndividuals.add(subj);
      kb.namedIndividuals.add(obj);
      kb.roleAssertions.push({ property: prop, subject: subj, object: obj });
      break;
    }
    case "NegativeObjectPropertyAssertion": {
      const prop = String(a.propertyIri);
      const subj = String(a.subjectIri);
      const obj = String(a.objectIri);
      kb.objectProperties.add(prop);
      kb.namedIndividuals.add(subj);
      kb.namedIndividuals.add(obj);
      kb.negRoleAssertions.push({ property: prop, subject: subj, object: obj });
      break;
    }
    case "DataPropertyAssertion": {
      const prop = String(a.propertyIri);
      const subj = String(a.subjectIri);
      const val = String(a.value ?? "");
      kb.dataProperties.add(prop);
      kb.namedIndividuals.add(subj);
      kb.dataAssertions.push({ property: prop, subject: subj, value: val });
      break;
    }
    case "NegativeDataPropertyAssertion": {
      const prop = String(a.propertyIri);
      const subj = String(a.subjectIri);
      const val = String(a.value ?? "");
      kb.dataProperties.add(prop);
      kb.namedIndividuals.add(subj);
      kb.negDataAssertions.push({ property: prop, subject: subj, value: val });
      break;
    }
    case "SameIndividual": {
      const inds: string[] = Array.isArray(a.individualIris) ? a.individualIris.map(String) : [];
      for (const i of inds) kb.namedIndividuals.add(i);
      kb.sameIndividualSets.push(inds);
      break;
    }
    case "DifferentIndividuals": {
      const inds: string[] = Array.isArray(a.individualIris) ? a.individualIris.map(String) : [];
      for (const i of inds) kb.namedIndividuals.add(i);
      kb.differentIndividualSets.push(inds);
      break;
    }
  }
}
