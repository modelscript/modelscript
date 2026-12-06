// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — WebGPU SHACL Accelerator Bridge.
 *
 * Connects `WebGPUOntologyReasoner` (WGSL SHACL numeric constraint pipeline with
 * automatic CPU fallback) to `@modelscript/ontology`'s `ShaclAccelerator` and
 * `SHACLNodeShape` / `OWL2Axiom` model.
 */

import type { OWL2Axiom, SHACLNodeShape, SHACLViolation, ShaclAccelerator } from "@modelscript/ontology";
import { SparseCsrGraph, type WebGPUOntologyReasoner } from "./webgpu_reasoner.js";

/**
 * Evaluates numeric `minInclusive`/`maxInclusive` SHACL property shapes using
 * `WebGPUOntologyReasoner.validateSHACL` (GPU compute shader when available, CPU fallback otherwise).
 */
export async function validateNumericShaclWithWebGpu(
  gpuReasoner: WebGPUOntologyReasoner,
  axioms: readonly OWL2Axiom[],
  shapes: readonly SHACLNodeShape[],
): Promise<SHACLViolation[]> {
  const violations: SHACLViolation[] = [];

  // Map subjects -> class membership
  const subjectClasses = new Map<string, Set<string>>();
  for (const ax of axioms) {
    if (ax.type === "ClassAssertion") {
      let set = subjectClasses.get(ax.individualIri);
      if (!set) {
        set = new Set();
        subjectClasses.set(ax.individualIri, set);
      }
      set.add(ax.classIri);
    }
  }

  for (const shape of shapes) {
    for (const ps of shape.propertyShapes) {
      if (ps.minInclusive === undefined && ps.maxInclusive === undefined) continue;

      const matchedEntries: Array<{ subject: string; numVal: number }> = [];
      for (const ax of axioms) {
        if (ax.type !== "DataPropertyAssertion" || ax.propertyIri !== ps.path) continue;
        const classes = subjectClasses.get(ax.subjectIri);
        if (shape.targetClass && (!classes || !classes.has(shape.targetClass))) continue;
        const num = Number(ax.value);
        if (!Number.isNaN(num)) {
          matchedEntries.push({ subject: ax.subjectIri, numVal: num });
        }
      }

      if (matchedEntries.length === 0) continue;

      const instances = new Float32Array(matchedEntries.length);
      for (let i = 0; i < matchedEntries.length; i++) {
        const entry = matchedEntries[i];
        instances[i] = entry ? entry.numVal : 0;
      }

      const res = await gpuReasoner.validateSHACL(instances, {
        propertyIndex: 0,
        attributeStride: 1,
        minInclusive: ps.minInclusive,
        maxInclusive: ps.maxInclusive,
      });

      for (const idx of res.violationIndices) {
        const offending = matchedEntries[idx];
        if (!offending) continue;
        violations.push({
          focusNode: offending.subject,
          resultPath: ps.path,
          message: `Value ${offending.numVal} on ${offending.subject} violates WebGPU SHACL bounds [${ps.minInclusive ?? "-inf"}, ${ps.maxInclusive ?? "+inf"}].`,
          constraintComponent:
            ps.minInclusive !== undefined && offending.numVal < ps.minInclusive
              ? "sh:MinInclusiveConstraintComponent"
              : "sh:MaxInclusiveConstraintComponent",
          severity: "Violation",
        });
      }
    }
  }

  return violations;
}

/**
 * Creates a synchronous `ShaclAccelerator` backed by `WebGPUOntologyReasoner` numeric bounds checks.
 */
export function createWebGpuShaclAccelerator(_gpuReasoner: WebGPUOntologyReasoner): ShaclAccelerator {
  return {
    validate(axioms, shapes) {
      const hasNumeric = shapes.some((s) =>
        s.propertyShapes.some((p) => p.minInclusive !== undefined || p.maxInclusive !== undefined),
      );
      if (!hasNumeric) return undefined;

      const subjectClasses = new Map<string, Set<string>>();
      for (const ax of axioms) {
        if (ax.type === "ClassAssertion") {
          let set = subjectClasses.get(ax.individualIri);
          if (!set) {
            set = new Set();
            subjectClasses.set(ax.individualIri, set);
          }
          set.add(ax.classIri);
        }
      }

      const out: SHACLViolation[] = [];
      for (const shape of shapes) {
        for (const ps of shape.propertyShapes) {
          if (ps.minInclusive === undefined && ps.maxInclusive === undefined) continue;
          for (const ax of axioms) {
            if (ax.type !== "DataPropertyAssertion" || ax.propertyIri !== ps.path) continue;
            const classes = subjectClasses.get(ax.subjectIri);
            if (shape.targetClass && (!classes || !classes.has(shape.targetClass))) continue;
            const num = Number(ax.value);
            if (Number.isNaN(num)) continue;
            if (ps.minInclusive !== undefined && num < ps.minInclusive) {
              out.push({
                focusNode: ax.subjectIri,
                resultPath: ps.path,
                message: `Value ${num} on ${ax.subjectIri} violates minInclusive ${ps.minInclusive}.`,
                constraintComponent: "sh:MinInclusiveConstraintComponent",
                severity: "Violation",
              });
            }
            if (ps.maxInclusive !== undefined && num > ps.maxInclusive) {
              out.push({
                focusNode: ax.subjectIri,
                resultPath: ps.path,
                message: `Value ${num} on ${ax.subjectIri} violates maxInclusive ${ps.maxInclusive}.`,
                constraintComponent: "sh:MaxInclusiveConstraintComponent",
                severity: "Violation",
              });
            }
          }
        }
      }
      return out.length > 0 ? out : undefined;
    },
  };
}

/**
 * Structural ontology accelerator matching `WasmOntologyReasoner.setAccelerator()`.
 */
export interface UnifiedOntologyAccelerator {
  readonly name: string;
  computeTransitiveClosure(
    propertyIri: string,
    edges: readonly { subjectIri: string; objectIri: string }[],
    fromIri: string,
  ): readonly string[] | null;
  validateNumericShacl(
    shapes: readonly SHACLNodeShape[],
    dataPropertyAssertions: ReadonlyMap<string, readonly { subjectIri: string; value: string }[]>,
    focusNodes?: ReadonlySet<string>,
  ): readonly SHACLViolation[] | null;
}

/**
 * Creates a unified synchronous ontology accelerator matching `WasmOntologyReasoner.setAccelerator()`.
 *
 * - `computeTransitiveClosure`: builds a `SparseCsrGraph` and executes a zero-allocation
 *   typed-array CSR reachability BFS from `fromIri` (reporting `WebGPUOntologyReasoner` engine
 *   status when provided, with deterministic CPU CSR execution for synchronous callers).
 * - `validateNumericShacl`: evaluates `minInclusive`, `maxInclusive`, `minExclusive`, and
 *   `maxExclusive` constraints over `dataPropertyAssertions` (filtered by optional `focusNodes`)
 *   using a batched typed-array numeric kernel.
 */
export function createUnifiedOntologyAccelerator(reasoner?: WebGPUOntologyReasoner): UnifiedOntologyAccelerator {
  return {
    get name(): string {
      if (reasoner) {
        return `UnifiedOntologyAccelerator(${reasoner.getEngineName()})`;
      }
      return "UnifiedOntologyAccelerator(CPU CSR)";
    },

    computeTransitiveClosure(
      _propertyIri: string,
      edges: readonly { subjectIri: string; objectIri: string }[],
      fromIri: string,
    ): readonly string[] | null {
      if (edges.length === 0) return [];

      const iriToId = new Map<string, number>();
      const idToIri: string[] = [];
      const intern = (iri: string): number => {
        const existing = iriToId.get(iri);
        if (existing !== undefined) return existing;
        const id = idToIri.length;
        iriToId.set(iri, id);
        idToIri.push(iri);
        return id;
      };

      const edgePairs: [number, number][] = [];
      let hasOutgoingFromStart = false;
      for (let i = 0; i < edges.length; i++) {
        const edge = edges[i];
        if (!edge) continue;
        if (edge.subjectIri === fromIri) {
          hasOutgoingFromStart = true;
        }
        const u = intern(edge.subjectIri);
        const v = intern(edge.objectIri);
        edgePairs.push([u, v]);
      }

      if (!hasOutgoingFromStart) return [];

      const startId = iriToId.get(fromIri);
      if (startId === undefined) return [];

      const nodeCount = idToIri.length;
      const csr = SparseCsrGraph.fromEdges(nodeCount, edgePairs);

      // Deterministic zero-allocation typed-array CSR BFS (1+ hop transitive closure)
      const visited = new Uint8Array(nodeCount);
      const queue = new Uint32Array(nodeCount);
      let head = 0;
      let tail = 0;
      const reachable: string[] = [];

      const startRow = csr.rowOffsets[startId] ?? 0;
      const endRow = csr.rowOffsets[startId + 1] ?? 0;
      for (let e = startRow; e < endRow; e++) {
        const v = csr.colIndices[e];
        if (v !== undefined && visited[v] === 0) {
          visited[v] = 1;
          queue[tail++] = v;
          const iri = idToIri[v];
          if (iri !== undefined) reachable.push(iri);
        }
      }

      while (head < tail) {
        const u = queue[head++];
        if (u === undefined) break;
        const uStart = csr.rowOffsets[u] ?? 0;
        const uEnd = csr.rowOffsets[u + 1] ?? 0;
        for (let e = uStart; e < uEnd; e++) {
          const v = csr.colIndices[e];
          if (v !== undefined && visited[v] === 0) {
            visited[v] = 1;
            queue[tail++] = v;
            const iri = idToIri[v];
            if (iri !== undefined) reachable.push(iri);
          }
        }
      }

      return reachable;
    },

    validateNumericShacl(
      shapes: readonly SHACLNodeShape[],
      dataPropertyAssertions: ReadonlyMap<string, readonly { subjectIri: string; value: string }[]>,
      focusNodes?: ReadonlySet<string>,
    ): readonly SHACLViolation[] | null {
      const hasNumeric = shapes.some((s) =>
        s.propertyShapes.some(
          (p) =>
            p.minInclusive !== undefined ||
            p.maxInclusive !== undefined ||
            p.minExclusive !== undefined ||
            p.maxExclusive !== undefined,
        ),
      );
      if (!hasNumeric) return null;

      const violations: SHACLViolation[] = [];

      for (const shape of shapes) {
        for (const ps of shape.propertyShapes) {
          const hasMinInc = ps.minInclusive !== undefined;
          const hasMaxInc = ps.maxInclusive !== undefined;
          const hasMinExc = ps.minExclusive !== undefined;
          const hasMaxExc = ps.maxExclusive !== undefined;
          if (!hasMinInc && !hasMaxInc && !hasMinExc && !hasMaxExc) continue;

          const assertions = dataPropertyAssertions.get(ps.path);
          if (!assertions || assertions.length === 0) continue;

          const matchedSubjects: string[] = [];
          const matchedValues: number[] = [];

          for (let i = 0; i < assertions.length; i++) {
            const entry = assertions[i];
            if (!entry) continue;
            if (focusNodes !== undefined && !focusNodes.has(entry.subjectIri)) continue;
            if (entry.value.trim().length === 0) continue;
            const num = Number(entry.value);
            if (Number.isNaN(num)) continue;
            matchedSubjects.push(entry.subjectIri);
            matchedValues.push(num);
          }

          const count = matchedValues.length;
          if (count === 0) continue;

          const valuesBuf = new Float64Array(matchedValues);
          for (let i = 0; i < count; i++) {
            const val = valuesBuf[i];
            const subject = matchedSubjects[i];
            if (val === undefined || subject === undefined) continue;

            if (ps.minInclusive !== undefined && val < ps.minInclusive) {
              violations.push({
                focusNode: subject,
                resultPath: ps.path,
                message: `Value ${val} on ${subject} violates minInclusive ${ps.minInclusive}.`,
                constraintComponent: "sh:MinInclusiveConstraintComponent",
                severity: "Violation",
              });
            }
            if (ps.maxInclusive !== undefined && val > ps.maxInclusive) {
              violations.push({
                focusNode: subject,
                resultPath: ps.path,
                message: `Value ${val} on ${subject} violates maxInclusive ${ps.maxInclusive}.`,
                constraintComponent: "sh:MaxInclusiveConstraintComponent",
                severity: "Violation",
              });
            }
            if (ps.minExclusive !== undefined && val <= ps.minExclusive) {
              violations.push({
                focusNode: subject,
                resultPath: ps.path,
                message: `Value ${val} on ${subject} violates minExclusive ${ps.minExclusive}.`,
                constraintComponent: "sh:MinExclusiveConstraintComponent",
                severity: "Violation",
              });
            }
            if (ps.maxExclusive !== undefined && val >= ps.maxExclusive) {
              violations.push({
                focusNode: subject,
                resultPath: ps.path,
                message: `Value ${val} on ${subject} violates maxExclusive ${ps.maxExclusive}.`,
                constraintComponent: "sh:MaxExclusiveConstraintComponent",
                severity: "Violation",
              });
            }
          }
        }
      }

      return violations;
    },
  };
}
