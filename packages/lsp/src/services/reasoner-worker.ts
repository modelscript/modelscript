// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  AXIOM_CLASS_ASSERT,
  AXIOM_CLASS_DECL,
  AXIOM_DATA_PROP_ASSERT,
  AXIOM_DATA_PROP_DECL,
  AXIOM_INDIVIDUAL_DECL,
  AXIOM_OBJ_PROP_ASSERT,
  AXIOM_OBJ_PROP_DECL,
  AXIOM_SUBCLASS_OF,
  getBfoIofCoreAxioms,
  getDefaultEngineeringSwrlRules,
  type OWL2Axiom,
  type OWL2AxiomDelta,
  WasmOntologyReasoner,
} from "@modelscript/ontology";
import type { ReasonerWorkerLike } from "./reasoner-worker-client.js";

const HEADER_WORDS = 2;
const FIELDS_PER_AXIOM = 6;

export interface ReasonerWorkerRequest {
  id?: number | undefined;
  type: "applyDelta" | "init" | "reset";
  uri?: string | undefined;
  rev?: number | undefined;
  packed?: Uint32Array | undefined;
  stringTable?: readonly string[] | undefined;
}

export interface ReasonerWorkerResponse {
  id?: number | undefined;
  ok: boolean;
  result?:
    | {
        isConsistent: boolean;
        explanation?: string | undefined;
        isClassified: boolean;
        axiomCount: number;
      }
    | undefined;
  error?: string | undefined;
}

export interface WebWorkerReasonerHostScope {
  postMessage(msg: unknown): void;
  onmessage: ((ev: { data: unknown }) => void) | null;
}

function decodeAxiomRecord(axiomType: number, sIri: string, pIri: string, oIri: string): OWL2Axiom | null {
  switch (axiomType) {
    case AXIOM_CLASS_DECL:
      return { type: "ClassDeclaration", iri: sIri };
    case AXIOM_SUBCLASS_OF:
      return { type: "SubClassOf", subClassIri: sIri, superClassIri: oIri };
    case AXIOM_CLASS_ASSERT:
      return { type: "ClassAssertion", classIri: oIri, individualIri: sIri };
    case AXIOM_INDIVIDUAL_DECL:
      return { type: "IndividualDeclaration", iri: sIri };
    case AXIOM_OBJ_PROP_DECL:
      return { type: "ObjectPropertyDeclaration", iri: sIri };
    case AXIOM_DATA_PROP_DECL:
      return { type: "DataPropertyDeclaration", iri: sIri };
    case AXIOM_OBJ_PROP_ASSERT:
      return { type: "ObjectPropertyAssertion", propertyIri: pIri, subjectIri: sIri, objectIri: oIri };
    case AXIOM_DATA_PROP_ASSERT:
      return { type: "DataPropertyAssertion", propertyIri: pIri, subjectIri: sIri, value: oIri };
    default:
      return null;
  }
}

/**
 * Decodes a packed `Uint32Array` produced by `AsyncReasonerWorkerBridge.encodeDeltaToPackedBuffer`
 * back into an `OWL2AxiomDelta`.
 */
export function decodePackedDeltaBuffer(packed: Uint32Array, stringTable: readonly string[]): OWL2AxiomDelta {
  const assertionCount = packed[0] ?? 0;
  const retractionCount = packed[1] ?? 0;

  const resolveString = (id: number): string => stringTable[id] ?? "";

  const decodeSection = (startIndex: number, count: number): { axioms: OWL2Axiom[]; nextIndex: number } => {
    const axioms: OWL2Axiom[] = [];
    let offset = startIndex;
    for (let i = 0; i < count; i++) {
      if (offset + FIELDS_PER_AXIOM > packed.length) {
        break;
      }
      const axiomType = packed[offset] ?? 0;
      const sId = packed[offset + 1] ?? 0;
      const pId = packed[offset + 2] ?? 0;
      const oId = packed[offset + 3] ?? 0;
      offset += FIELDS_PER_AXIOM;

      const axiom = decodeAxiomRecord(axiomType, resolveString(sId), resolveString(pId), resolveString(oId));
      if (axiom) {
        axioms.push(axiom);
      }
    }
    return { axioms, nextIndex: offset };
  };

  const assertionsResult = decodeSection(HEADER_WORDS, assertionCount);
  const retractionsResult = decodeSection(assertionsResult.nextIndex, retractionCount);

  return {
    assertions: assertionsResult.axioms,
    retractions: retractionsResult.axioms,
  };
}

/**
 * Creates a stateless message handler around a lazily initialized `WasmOntologyReasoner`
 * supporting `"init"`, `"reset"`, and `"applyDelta"` worker requests.
 */
export function createReasonerWorkerHandler(
  reasoner?: WasmOntologyReasoner,
  options?: { seedBfo?: boolean },
): (msg: unknown) => ReasonerWorkerResponse {
  let activeReasoner: WasmOntologyReasoner | undefined = reasoner;
  const seedBfo = options?.seedBfo !== false;

  const ensureInitialized = (): WasmOntologyReasoner => {
    if (!activeReasoner) {
      activeReasoner = new WasmOntologyReasoner();
    }
    if (activeReasoner.status === "idle") {
      void activeReasoner.init();
    }
    if (seedBfo && activeReasoner.axiomCount === 0) {
      activeReasoner.loadOntology([...getBfoIofCoreAxioms(), ...getDefaultEngineeringSwrlRules()]);
      activeReasoner.classify();
    }
    return activeReasoner;
  };

  const buildSuccess = (instance: WasmOntologyReasoner, id: number | undefined): ReasonerWorkerResponse => {
    if (!instance.isClassified) {
      instance.classify();
    }
    const consistency = instance.checkConsistency();
    return {
      ...(id !== undefined ? { id } : {}),
      ok: true,
      result: {
        isConsistent: consistency.isConsistent,
        ...(consistency.explanation ? { explanation: consistency.explanation } : {}),
        isClassified: instance.isClassified,
        axiomCount: instance.axiomCount,
      },
    };
  };

  return (msg: unknown): ReasonerWorkerResponse => {
    const raw = msg && typeof msg === "object" ? (msg as Partial<ReasonerWorkerRequest>) : null;
    const id = raw && typeof raw.id === "number" ? raw.id : undefined;

    if (!raw || typeof raw.type !== "string") {
      return {
        ...(id !== undefined ? { id } : {}),
        ok: false,
        error: "Invalid reasoner worker request.",
      };
    }

    try {
      switch (raw.type) {
        case "init": {
          const instance = ensureInitialized();
          return buildSuccess(instance, id);
        }
        case "reset": {
          if (activeReasoner) {
            activeReasoner.dispose();
          }
          const instance = ensureInitialized();
          return buildSuccess(instance, id);
        }
        case "applyDelta": {
          if (!(raw.packed instanceof Uint32Array) || !Array.isArray(raw.stringTable)) {
            return {
              ...(id !== undefined ? { id } : {}),
              ok: false,
              error: "Missing packed buffer or stringTable for applyDelta.",
            };
          }
          const instance = ensureInitialized();
          const delta = decodePackedDeltaBuffer(raw.packed, raw.stringTable);
          instance.applyDelta(delta);
          return buildSuccess(instance, id);
        }
        default: {
          return {
            ...(id !== undefined ? { id } : {}),
            ok: false,
            error: `Unsupported reasoner worker request type: ${String(raw.type)}`,
          };
        }
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        ...(id !== undefined ? { id } : {}),
        ok: false,
        error: message,
      };
    }
  };
}

/**
 * Wraps `createReasonerWorkerHandler` in an in-memory `ReasonerWorkerLike` whose
 * `postMessage` dispatches responses asynchronously via `queueMicrotask`.
 */
export function createInMemoryReasonerWorker(
  reasoner?: WasmOntologyReasoner,
  options?: { seedBfo?: boolean },
): ReasonerWorkerLike {
  const handleMessage = createReasonerWorkerHandler(reasoner, options);
  let terminated = false;

  const worker: ReasonerWorkerLike = {
    onmessage: null,
    postMessage(msg: unknown): void {
      if (terminated) {
        return;
      }
      queueMicrotask(() => {
        if (terminated) {
          return;
        }
        const response = handleMessage(msg);
        if (terminated) {
          return;
        }
        worker.onmessage?.({ data: response });
      });
    },
    terminate(): void {
      terminated = true;
      worker.onmessage = null;
    },
  };

  return worker;
}

/**
 * Attaches the reasoner worker message handler to a Web Worker global scope (or provided scope).
 */
export function installWebWorkerReasonerHost(
  workerScope?: WebWorkerReasonerHostScope,
  reasoner?: WasmOntologyReasoner,
  options?: { seedBfo?: boolean },
): void {
  const scope = workerScope ?? (globalThis as unknown as Partial<WebWorkerReasonerHostScope>);
  if (typeof scope.postMessage !== "function") {
    return;
  }
  const postMessage = scope.postMessage.bind(scope);
  const handleMessage = createReasonerWorkerHandler(reasoner, options);
  scope.onmessage = (ev: { data: unknown }): void => {
    postMessage(handleMessage(ev.data));
  };
}
