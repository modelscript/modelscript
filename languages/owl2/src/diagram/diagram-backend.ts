// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  deduplicateAndSort,
  type ComponentPropertyData,
  type DiagramApplyEditsParams,
  type DiagramApplyEditsResult,
  type DiagramBackend,
  type DiagramData,
  type DiagramDrillDownParams,
  type DiagramDrillDownResult,
  type DiagramGetComponentPropertiesParams,
  type DiagramGetDataParams,
  type DiagramGetPaletteParams,
  type DiagramPalette,
  type PropertyFieldConfig,
  type PropertyGroupConfig,
  type PropertyTabConfig,
  type DiagramTextEdit as TextEdit,
} from "@modelscript/diagram/protocol";
import { buildOWL2DiagramData, type OWL2DiagramAxiom } from "./data.js";
import {
  computeOWL2ConnectionDelete,
  computeOWL2ConnectionInsert,
  computeOWL2ElementDelete,
  computeOWL2ElementInsert,
  computeOWL2NameEdit,
} from "./edits.js";

export interface Owl2LayoutLike {
  elements?:
    Record<string, { x: number; y: number; width?: number | undefined; height?: number | undefined }> | undefined;
}

export interface Owl2BackendDeps<
  TAxiom extends OWL2DiagramAxiom = OWL2DiagramAxiom,
  TLayout extends Owl2LayoutLike = Owl2LayoutLike,
> {
  getDocumentText: (uri: string) => string | undefined;
  getAxioms: (uri: string) => TAxiom[];
  getInferredSubClassOf?:
    ((uri: string, axioms: TAxiom[]) => { subClassIri: string; superClassIri: string }[]) | undefined;
  getLayout?: ((uri: string) => TLayout | undefined) | undefined;
  setLayout?: ((uri: string, layout: TLayout) => void) | undefined;
  createEmptyLayout?: (() => TLayout) | undefined;
  updateElementPositions?:
    | ((
        layout: TLayout,
        items: { name: string; x: number; y: number; width: number; height: number; rotation?: number | undefined }[],
      ) => TLayout)
    | undefined;
  updateConnectionVertices?:
    ((layout: TLayout, updates: { id: string; vertices: { x: number; y: number }[] }[]) => TLayout) | undefined;
  removeElements?: ((layout: TLayout, names: string[]) => TLayout) | undefined;
  serializeLayout?: ((layout: TLayout) => string) | undefined;
  getSidecarUri?: ((uri: string) => string) | undefined;
  computeConnectionInsert?:
    ((text: string, source: string, target: string, edgeType?: string) => TextEdit[]) | undefined;
  computeConnectionDelete?: ((text: string, source: string, target: string) => TextEdit[]) | undefined;
  computeElementInsert?: ((text: string, elementType: string, name: string) => TextEdit[]) | undefined;
  computeElementDelete?: ((text: string, names: string[]) => TextEdit[]) | undefined;
  computeNameEdit?: ((text: string, oldIri: string, newIri: string) => TextEdit[]) | undefined;
  buildDiagramData?:
    | ((
        axioms: TAxiom[],
        layout?: TLayout,
        diagramType?: string,
        options?: { inferredSubClassOf?: { subClassIri: string; superClassIri: string }[] },
      ) => DiagramData)
    | undefined;
  getEntityData?:
    | ((
        uri: string,
        entityIri: string,
      ) => {
        iri: string;
        type: string;
        axioms?: string[] | undefined;
        annotations?: Record<string, string> | undefined;
      } | null)
    | undefined;
}

export class Owl2DiagramBackend<
  TAxiom extends OWL2DiagramAxiom = OWL2DiagramAxiom,
  TLayout extends Owl2LayoutLike = Owl2LayoutLike,
> implements DiagramBackend {
  constructor(private readonly deps: Owl2BackendDeps<TAxiom, TLayout>) {}

  getData(params: DiagramGetDataParams): DiagramData | null {
    const axioms = this.deps.getAxioms(params.uri);
    const layout = this.deps.getLayout ? this.deps.getLayout(params.uri) : undefined;
    const inferredSubClassOf = this.deps.getInferredSubClassOf
      ? this.deps.getInferredSubClassOf(params.uri, axioms)
      : undefined;
    const builder = this.deps.buildDiagramData ?? buildOWL2DiagramData;
    return builder(axioms, layout, params.diagramType, inferredSubClassOf ? { inferredSubClassOf } : undefined);
  }

  getComponentProperties(params: DiagramGetComponentPropertiesParams): ComponentPropertyData | null {
    const name = params.componentName;
    const uri = params.uri;
    const axioms = this.deps.getAxioms(uri);

    const relatedAxioms: string[] = [];
    let entityType = "Class";
    const shortTarget = name.replace(/^.*[#/:]/, "");
    const matchesIri = (iri?: string): boolean => {
      if (!iri) return false;
      return iri === name || iri.replace(/^.*[#/:]/, "") === shortTarget;
    };

    for (const ax of axioms) {
      if (ax.type === "ClassDeclaration" && matchesIri(ax.iri)) {
        entityType = "Class";
      } else if (ax.type === "ObjectPropertyDeclaration" && matchesIri(ax.iri)) {
        entityType = "ObjectProperty";
      } else if (ax.type === "DataPropertyDeclaration" && matchesIri(ax.iri)) {
        entityType = "DataProperty";
      } else if (ax.type === "IndividualDeclaration" && matchesIri(ax.iri)) {
        entityType = "Individual";
      } else if (ax.type === "SubClassOf" && (matchesIri(ax.subClassIri) || matchesIri(ax.superClassIri))) {
        relatedAxioms.push(`SubClassOf(${ax.subClassIri} ${ax.superClassIri})`);
      } else if (ax.type === "EquivalentClasses" && ax.classIris?.some((c) => matchesIri(c))) {
        relatedAxioms.push(`EquivalentClasses(${ax.classIris.join(" ")})`);
      } else if (ax.type === "DisjointClasses" && ax.classIris?.some((c) => matchesIri(c))) {
        relatedAxioms.push(`DisjointClasses(${ax.classIris.join(" ")})`);
      } else if (
        ax.type === "ObjectPropertyAssertion" &&
        (matchesIri(ax.propertyIri) || matchesIri(ax.subjectIri) || matchesIri(ax.objectIri))
      ) {
        relatedAxioms.push(`ObjectPropertyAssertion(${ax.propertyIri} ${ax.subjectIri} ${ax.objectIri})`);
      }
    }

    const generalFields: PropertyFieldConfig[] = [
      { key: "iri", label: "IRI", kind: "string", defaultValue: name, readOnly: true },
      { key: "name", label: "Short Name", kind: "string", defaultValue: name.replace(/^.*[#/:]/, "") },
      { key: "type", label: "Entity Type", kind: "string", defaultValue: entityType, readOnly: true },
    ];

    const generalGroups: PropertyGroupConfig[] = [
      {
        id: "identification",
        label: "Identification",
        fields: generalFields,
      },
    ];

    const axiomFields: PropertyFieldConfig[] = relatedAxioms.map((ax, idx) => ({
      key: `axiom_${idx}`,
      label: `Axiom ${idx + 1}`,
      kind: "expression",
      defaultValue: ax,
      readOnly: true,
    }));

    const axiomGroups: PropertyGroupConfig[] =
      axiomFields.length > 0
        ? [
            {
              id: "axioms",
              label: "Axioms",
              fields: axiomFields,
            },
          ]
        : [];

    const tabs: PropertyTabConfig[] = [
      { id: "general", label: "General", groups: generalGroups },
      { id: "axioms", label: "Axioms", groups: axiomGroups },
      { id: "annotations", label: "Annotations", groups: [] },
    ];

    const values: Record<string, unknown> = {
      iri: name,
      name: name.replace(/^.*[#/:]/, ""),
      type: entityType,
    };
    relatedAxioms.forEach((ax, idx) => {
      values[`axiom_${idx}`] = ax;
    });

    return {
      name,
      className: entityType,
      description: name,
      schema: { tabs },
      values,
      parameters: [],
    };
  }

  applyEdits(params: DiagramApplyEditsParams): DiagramApplyEditsResult {
    const docText = this.deps.getDocumentText(params.uri) ?? "";
    const allEdits: TextEdit[] = [];
    let needsRender: "none" | "immediate" | "debounced" = "none";
    let layout = this.deps.getLayout ? this.deps.getLayout(params.uri) : undefined;
    if (!layout && this.deps.createEmptyLayout) {
      layout = this.deps.createEmptyLayout();
    }

    for (const action of params.actions) {
      switch (action.type) {
        case "move":
          if (this.deps.updateElementPositions && layout) {
            layout = this.deps.updateElementPositions(layout, action.items);
          }
          if (needsRender === "none") needsRender = "none";
          break;
        case "resize":
          if (this.deps.updateElementPositions && layout) {
            layout = this.deps.updateElementPositions(layout, [action.item]);
          }
          if (needsRender === "none") needsRender = "none";
          break;
        case "moveEdge":
          if (this.deps.updateConnectionVertices && layout) {
            layout = this.deps.updateConnectionVertices(
              layout,
              action.edges.map((e) => ({ id: `${e.source}→${e.target}`, vertices: e.points })),
            );
          }
          if (needsRender === "none") needsRender = "none";
          break;
        case "connect": {
          const insertFn = this.deps.computeConnectionInsert ?? computeOWL2ConnectionInsert;
          const edgeType = (action as { edgeType?: string }).edgeType ?? "subClassOf";
          allEdits.push(...insertFn(docText, action.source, action.target, edgeType));
          if (action.points && action.points.length > 0 && this.deps.updateConnectionVertices && layout) {
            layout = this.deps.updateConnectionVertices(layout, [
              { id: `${action.source}→${action.target}`, vertices: action.points },
            ]);
          }
          needsRender = "immediate";
          break;
        }
        case "disconnect": {
          const delFn = this.deps.computeConnectionDelete ?? computeOWL2ConnectionDelete;
          allEdits.push(...delFn(docText, action.source, action.target));
          needsRender = "immediate";
          break;
        }
        case "reconnect": {
          const delFn = this.deps.computeConnectionDelete ?? computeOWL2ConnectionDelete;
          const insertFn = this.deps.computeConnectionInsert ?? computeOWL2ConnectionInsert;
          allEdits.push(...delFn(docText, action.oldSource, action.oldTarget));
          allEdits.push(...insertFn(docText, action.newSource, action.newTarget));
          needsRender = "immediate";
          break;
        }
        case "deleteComponents": {
          const delFn = this.deps.computeElementDelete ?? computeOWL2ElementDelete;
          allEdits.push(...delFn(docText, action.names));
          if (this.deps.removeElements && layout) {
            layout = this.deps.removeElements(layout, action.names);
          }
          needsRender = "immediate";
          break;
        }
        case "updateName": {
          const nameFn = this.deps.computeNameEdit ?? computeOWL2NameEdit;
          allEdits.push(...nameFn(docText, action.oldName, action.newName));
          needsRender = "debounced";
          break;
        }
        case "addComponent": {
          const insertFn = this.deps.computeElementInsert ?? computeOWL2ElementInsert;
          const elementType = action.className || "Class";
          const explicitName = (action as { name?: string }).name;
          let uniqueName = explicitName ?? "";
          if (!uniqueName) {
            const base = action.className || "Entity";
            const existingNames = new Set<string>();
            for (const ax of this.deps.getAxioms(params.uri)) {
              if ("iri" in ax && typeof ax.iri === "string") {
                existingNames.add(ax.iri.replace(/^.*[#/:]/, ""));
              }
            }
            let seq = 1;
            while (existingNames.has(`${base}_${seq}`) || docText.includes(`:${base}_${seq}`)) {
              seq++;
            }
            uniqueName = `${base}_${seq}`;
          }
          allEdits.push(...insertFn(docText, elementType, uniqueName));
          if (this.deps.updateElementPositions && layout) {
            layout = this.deps.updateElementPositions(layout, [
              { name: uniqueName, x: action.x, y: action.y, width: 140, height: 50 },
            ]);
          }
          needsRender = "immediate";
          break;
        }
      }
    }

    if (layout && this.deps.setLayout) {
      this.deps.setLayout(params.uri, layout);
    }

    let sidecarUri: string | undefined;
    let sidecarContent: string | undefined;
    if (layout) {
      const serialize = this.deps.serializeLayout ?? ((l: TLayout) => JSON.stringify(l, null, 2) + "\n");
      try {
        sidecarContent = serialize(layout);
        sidecarUri = this.deps.getSidecarUri ? this.deps.getSidecarUri(params.uri) : `${params.uri}.layout`;
      } catch {
        // ignore
      }
    }

    return {
      seq: params.seq,
      edits: deduplicateAndSort(allEdits),
      renderHint: needsRender,
      sidecarUri,
      sidecarContent,
    };
  }

  getPalette(_params: DiagramGetPaletteParams): DiagramPalette | null {
    return {
      categories: [
        {
          name: "Classes & Concepts",
          items: [
            { label: "Class", className: "Class" },
            { label: "Defined Class", className: "DefinedClass" },
            { label: "Individual", className: "Individual" },
          ],
        },
        {
          name: "Properties",
          items: [
            { label: "Object Property", className: "ObjectProperty" },
            { label: "Data Property", className: "DataProperty" },
          ],
        },
      ],
    };
  }

  drillDown(params: DiagramDrillDownParams): DiagramDrillDownResult | null {
    const rawTarget = params.componentName || params.className || params.componentId || params.nodeId;
    if (!rawTarget) return null;

    const axioms = this.deps.getAxioms(params.uri);
    const shortTarget = rawTarget.replace(/^.*[#/:]/, "");
    const matchesIri = (iri?: string): boolean => {
      if (!iri) return false;
      return iri === rawTarget || iri.replace(/^.*[#/:]/, "") === shortTarget;
    };

    // Resolve canonical IRI from ontology axioms or optional entity resolver
    let resolvedIri = rawTarget;
    const entityInfo = this.deps.getEntityData?.(params.uri, rawTarget);
    if (entityInfo?.iri) {
      resolvedIri = entityInfo.iri;
    } else {
      for (const ax of axioms) {
        if ("iri" in ax && typeof ax.iri === "string" && matchesIri(ax.iri)) {
          resolvedIri = ax.iri;
          break;
        }
        if (ax.type === "SubClassOf") {
          if (ax.subClassIri && matchesIri(ax.subClassIri)) {
            resolvedIri = ax.subClassIri;
            break;
          }
          if (ax.superClassIri && matchesIri(ax.superClassIri)) {
            resolvedIri = ax.superClassIri;
            break;
          }
        }
      }
    }

    // Filter axioms to the focused 1-hop neighborhood of the drilled-down entity
    const relatedIris = new Set<string>([resolvedIri, rawTarget]);
    const focusedAxioms: TAxiom[] = [];
    for (const ax of axioms) {
      let relevant = false;
      if ("iri" in ax && typeof ax.iri === "string" && matchesIri(ax.iri)) {
        relevant = true;
        relatedIris.add(ax.iri);
      } else if (ax.type === "SubClassOf" && (matchesIri(ax.subClassIri) || matchesIri(ax.superClassIri))) {
        relevant = true;
        if (ax.subClassIri) relatedIris.add(ax.subClassIri);
        if (ax.superClassIri) relatedIris.add(ax.superClassIri);
      } else if (
        (ax.type === "EquivalentClasses" || ax.type === "DisjointClasses") &&
        ax.classIris?.some((c) => matchesIri(c))
      ) {
        relevant = true;
        for (const c of ax.classIris) relatedIris.add(c);
      } else if (
        ax.type === "ObjectPropertyAssertion" &&
        (matchesIri(ax.propertyIri) || matchesIri(ax.subjectIri) || matchesIri(ax.objectIri))
      ) {
        relevant = true;
        if (ax.subjectIri) relatedIris.add(ax.subjectIri);
        if (ax.objectIri) relatedIris.add(ax.objectIri);
      } else if (ax.type === "ClassAssertion" && (matchesIri(ax.classIri) || matchesIri(ax.individualIri))) {
        relevant = true;
        if (ax.classIri) relatedIris.add(ax.classIri);
        if (ax.individualIri) relatedIris.add(ax.individualIri);
      }
      if (relevant) {
        focusedAxioms.push(ax);
      }
    }

    // Include declaration axioms for neighboring entities so their node types render accurately
    for (const ax of axioms) {
      if (
        (ax.type === "ClassDeclaration" ||
          ax.type === "ObjectPropertyDeclaration" ||
          ax.type === "DataPropertyDeclaration" ||
          ax.type === "IndividualDeclaration") &&
        typeof ax.iri === "string" &&
        relatedIris.has(ax.iri) &&
        !focusedAxioms.includes(ax)
      ) {
        focusedAxioms.push(ax);
      }
    }

    const layout = this.deps.getLayout ? this.deps.getLayout(params.uri) : undefined;
    const inferredSubClassOf = this.deps.getInferredSubClassOf
      ? this.deps.getInferredSubClassOf(params.uri, focusedAxioms.length > 0 ? focusedAxioms : axioms)
      : undefined;
    const builder = this.deps.buildDiagramData ?? buildOWL2DiagramData;
    const targetAxioms = focusedAxioms.length > 0 ? focusedAxioms : axioms;
    const childData =
      targetAxioms.length > 0
        ? builder(targetAxioms, layout, undefined, inferredSubClassOf ? { inferredSubClassOf } : undefined)
        : null;

    const shortLabel = resolvedIri.replace(/^.*[#/:]/, "") || resolvedIri;
    return {
      targetUri: params.uri,
      targetClassName: resolvedIri,
      breadcrumbs: [
        { id: "root", label: "Ontology", uri: params.uri },
        { id: params.nodeId || resolvedIri, label: shortLabel, uri: params.uri },
      ],
      data: childData,
    };
  }
}
