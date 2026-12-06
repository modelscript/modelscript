// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Warm-Start Ontology Snapshot Serialization & Packed Struct-of-Arrays (SoA) Axiom Store.
 *
 * Provides a compact, checksummed binary wire format (`MSOS`) for persisting and
 * restoring classified OWL 2 workspace states, plus a cache-friendly 6-word-per-axiom
 * Struct-of-Arrays store with 1-based entity interning and subject/predicate buckets.
 */

import type { DLQuery, DLQueryResult, OWL2Axiom, TaxonomyNode } from "./owl2-types.js";

/** Magic header bytes (`"MSOS"`) identifying a warm-start ontology snapshot. */
const SNAPSHOT_MAGIC_0 = 0x4d; // 'M'
const SNAPSHOT_MAGIC_1 = 0x53; // 'S'
const SNAPSHOT_MAGIC_2 = 0x4f; // 'O'
const SNAPSHOT_MAGIC_3 = 0x53; // 'S'

/** Current binary wire format version for warm-start snapshots (v2 = compact interned binary). */
const SNAPSHOT_FORMAT_VERSION_V1 = 1;
const SNAPSHOT_FORMAT_VERSION_V2 = 2;

const SIMPLE_TAG_CLASS_DECL = 1;
const SIMPLE_TAG_IND_DECL = 2;
const SIMPLE_TAG_OBJ_PROP_DECL = 3;
const SIMPLE_TAG_DATA_PROP_DECL = 4;
const SIMPLE_TAG_SUBCLASS_OF = 5;
const SIMPLE_TAG_CLASS_ASSERT = 6;
const SIMPLE_TAG_OBJ_PROP_ASSERT = 7;
const SIMPLE_TAG_DATA_PROP_ASSERT = 8;

/** Fixed byte length of the binary snapshot header. */
const SNAPSHOT_HEADER_BYTES = 16;

/** Number of `u32` words stored per axiom row in `PackedSoAAxiomStore` (24 bytes/row). */
const SOA_WORDS_PER_ROW = 6;

/** Metadata header for a deserialized warm-start ontology snapshot. */
export interface WarmStartSnapshotHeader {
  version: number;
  workspaceHash: string;
  entityCount: number;
  axiomCount: number;
  checksum: number;
}

/** Complete warm-start snapshot payload including taxonomy closures and individual types. */
export interface OntologyWarmStartSnapshot {
  header: WarmStartSnapshotHeader;
  entities: string[];
  axioms: OWL2Axiom[];
  classSuperClosure: Record<string, string[]>;
  individualTypes: Record<string, string[]>;
}

/** Structural reasoner contract required by warm-start snapshot creation and restoration. */
export interface WarmStartReasonerLike {
  getTaxonomy(): TaxonomyNode[];
  query(q: DLQuery): DLQueryResult;
  loadOntology(axioms: readonly OWL2Axiom[]): void;
  classify(): void;
  hydrateFromWarmStart?(snapshot: {
    axioms: readonly OWL2Axiom[];
    classSuperClosure: Record<string, string[]>;
    individualTypes: Record<string, string[]>;
  }): void;
}

/** Input payload accepted by `serializeWarmStartSnapshot`. */
export interface WarmStartSnapshotInput {
  workspaceHash: string;
  entities: string[];
  axioms: OWL2Axiom[];
  classSuperClosure: Record<string, string[]>;
  individualTypes: Record<string, string[]>;
}

/** Computes an unsigned 32-bit FNV-1a checksum over raw payload bytes. */
function fnv1a32(bytes: Uint8Array): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.byteLength; i++) {
    hash ^= bytes[i] ?? 0;
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** Type guard verifying that a parsed JSON value is a non-null plain object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validates that a parsed JSON value conforms to `Record<string, string[]>`. */
function isStringArrayRecord(value: unknown): value is Record<string, string[]> {
  if (!isRecord(value)) return false;
  for (const key of Object.keys(value)) {
    const entry = value[key];
    if (!Array.isArray(entry) || !entry.every((item) => typeof item === "string")) {
      return false;
    }
  }
  return true;
}

/**
 * Serializes an ontology warm-start snapshot into the `MSOS` binary v2 wire format:
 * - Bytes `0..3`: ASCII `"MSOS"`
 * - Bytes `4..7`: format version (`2`, `u32` little-endian)
 * - Bytes `8..11`: binary payload byte length (`u32` little-endian)
 * - Bytes `12..15`: FNV-1a 32-bit checksum of the payload (`u32` little-endian)
 * - Bytes `16..`: interned UTF-8 string table + packed `u32` simple axioms + JSON tail for complex axioms + packed closure tables
 */
export function serializeWarmStartSnapshot(input: {
  workspaceHash: string;
  entities: string[];
  axioms: OWL2Axiom[];
  classSuperClosure: Record<string, string[]>;
  individualTypes: Record<string, string[]>;
}): Uint8Array {
  const encoder = new TextEncoder();
  const strToId = new Map<string, number>();
  const strList: string[] = [""]; // 0 = empty/none
  const intern = (s: string | undefined): number => {
    if (!s) return 0;
    const existing = strToId.get(s);
    if (existing !== undefined) return existing;
    const id = strList.length;
    strList.push(s);
    strToId.set(s, id);
    return id;
  };

  // Partition axioms into packed u32 simple tuples vs complex JSON tail
  const simpleTuples: number[] = [];
  const complexAxioms: OWL2Axiom[] = [];

  for (const ax of input.axioms) {
    const srcId = intern(ax.sourceLang);
    if (ax.type === "ClassDeclaration") {
      simpleTuples.push(SIMPLE_TAG_CLASS_DECL, intern(ax.iri), 0, 0, srcId);
    } else if (ax.type === "IndividualDeclaration") {
      simpleTuples.push(SIMPLE_TAG_IND_DECL, intern(ax.iri), 0, 0, srcId);
    } else if (ax.type === "ObjectPropertyDeclaration" && !ax.characteristics?.length) {
      simpleTuples.push(SIMPLE_TAG_OBJ_PROP_DECL, intern(ax.iri), 0, 0, srcId);
    } else if (ax.type === "DataPropertyDeclaration") {
      simpleTuples.push(SIMPLE_TAG_DATA_PROP_DECL, intern(ax.iri), 0, 0, srcId);
    } else if (ax.type === "SubClassOf") {
      simpleTuples.push(SIMPLE_TAG_SUBCLASS_OF, intern(ax.subClassIri), intern(ax.superClassIri), 0, srcId);
    } else if (ax.type === "ClassAssertion") {
      simpleTuples.push(SIMPLE_TAG_CLASS_ASSERT, intern(ax.classIri), intern(ax.individualIri), 0, srcId);
    } else if (ax.type === "ObjectPropertyAssertion") {
      simpleTuples.push(
        SIMPLE_TAG_OBJ_PROP_ASSERT,
        intern(ax.propertyIri),
        intern(ax.subjectIri),
        intern(ax.objectIri),
        srcId,
      );
    } else if (
      ax.type === "DataPropertyAssertion" &&
      ax.datatype === undefined &&
      ax.minVal === undefined &&
      ax.maxVal === undefined &&
      ax.op === undefined
    ) {
      simpleTuples.push(
        SIMPLE_TAG_DATA_PROP_ASSERT,
        intern(ax.propertyIri),
        intern(ax.subjectIri),
        intern(ax.value),
        srcId,
      );
    } else {
      complexAxioms.push(ax);
    }
  }

  const entityIds: number[] = new Array(input.entities.length);
  for (let i = 0; i < input.entities.length; i++) {
    entityIds[i] = intern(input.entities[i]);
  }

  const closureEntries = Object.entries(input.classSuperClosure);
  const closureWords: number[] = [closureEntries.length];
  for (const [cls, supers] of closureEntries) {
    closureWords.push(intern(cls), supers.length);
    for (const sup of supers) closureWords.push(intern(sup));
  }

  const indTypeEntries = Object.entries(input.individualTypes);
  const indTypeWords: number[] = [indTypeEntries.length];
  for (const [ind, types] of indTypeEntries) {
    indTypeWords.push(intern(ind), types.length);
    for (const t of types) indTypeWords.push(intern(t));
  }

  const wsHashBytes = encoder.encode(input.workspaceHash);
  const complexBytes = encoder.encode(JSON.stringify(complexAxioms));

  // Encode string table as NUL-free length-prefixed UTF-8 block (entries 1..strList.length-1)
  const strCount = strList.length - 1;
  const encodedStrings: Uint8Array[] = new Array(strCount);
  let totalStrBytes = 0;
  for (let i = 1; i < strList.length; i++) {
    const b = encoder.encode(strList[i] ?? "");
    encodedStrings[i - 1] = b;
    totalStrBytes += b.byteLength;
  }

  const simpleCount = simpleTuples.length / 5;
  const payloadByteLen =
    4 +
    wsHashBytes.byteLength +
    4 +
    strCount * 4 +
    totalStrBytes +
    4 +
    entityIds.length * 4 +
    4 +
    simpleTuples.length * 4 +
    4 +
    complexBytes.byteLength +
    closureWords.length * 4 +
    indTypeWords.length * 4;

  const out = new Uint8Array(SNAPSHOT_HEADER_BYTES + payloadByteLen);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  let off = SNAPSHOT_HEADER_BYTES;

  // 1. workspaceHash
  view.setUint32(off, wsHashBytes.byteLength, true);
  off += 4;
  out.set(wsHashBytes, off);
  off += wsHashBytes.byteLength;

  // 2. string table
  view.setUint32(off, strCount, true);
  off += 4;
  for (let i = 0; i < strCount; i++) {
    const b = encodedStrings[i];
    const len = b ? b.byteLength : 0;
    view.setUint32(off, len, true);
    off += 4;
    if (b && len > 0) {
      out.set(b, off);
      off += len;
    }
  }

  // 3. entities
  view.setUint32(off, entityIds.length, true);
  off += 4;
  for (let i = 0; i < entityIds.length; i++) {
    view.setUint32(off, entityIds[i] ?? 0, true);
    off += 4;
  }

  // 4. simpleAxioms
  view.setUint32(off, simpleCount, true);
  off += 4;
  for (let i = 0; i < simpleTuples.length; i++) {
    view.setUint32(off, simpleTuples[i] ?? 0, true);
    off += 4;
  }

  // 5. complexAxioms JSON tail
  view.setUint32(off, complexBytes.byteLength, true);
  off += 4;
  out.set(complexBytes, off);
  off += complexBytes.byteLength;

  // 6. classSuperClosure
  for (let i = 0; i < closureWords.length; i++) {
    view.setUint32(off, closureWords[i] ?? 0, true);
    off += 4;
  }

  // 7. individualTypes
  for (let i = 0; i < indTypeWords.length; i++) {
    view.setUint32(off, indTypeWords[i] ?? 0, true);
    off += 4;
  }

  const payloadBytes = out.subarray(SNAPSHOT_HEADER_BYTES, SNAPSHOT_HEADER_BYTES + payloadByteLen);
  const checksum = fnv1a32(payloadBytes);

  out[0] = SNAPSHOT_MAGIC_0;
  out[1] = SNAPSHOT_MAGIC_1;
  out[2] = SNAPSHOT_MAGIC_2;
  out[3] = SNAPSHOT_MAGIC_3;
  view.setUint32(4, SNAPSHOT_FORMAT_VERSION_V2, true);
  view.setUint32(8, payloadByteLen, true);
  view.setUint32(12, checksum, true);

  return out;
}

/**
 * Deserializes and integrity-checks a binary `MSOS` warm-start snapshot (supports v1 JSON and v2 binary).
 * Throws a descriptive `Error` if the header, length, checksum, UTF-8 encoding,
 * or payload structure is invalid or tampered with.
 */
export function deserializeWarmStartSnapshot(bytes: Uint8Array): OntologyWarmStartSnapshot {
  if (bytes.byteLength < SNAPSHOT_HEADER_BYTES) {
    throw new Error(
      `Invalid warm-start snapshot: buffer too short (${bytes.byteLength} bytes, expected at least ${SNAPSHOT_HEADER_BYTES}).`,
    );
  }

  if (
    bytes[0] !== SNAPSHOT_MAGIC_0 ||
    bytes[1] !== SNAPSHOT_MAGIC_1 ||
    bytes[2] !== SNAPSHOT_MAGIC_2 ||
    bytes[3] !== SNAPSHOT_MAGIC_3
  ) {
    throw new Error("Invalid warm-start snapshot: bad magic bytes (expected 'MSOS').");
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint32(4, true);
  if (version !== SNAPSHOT_FORMAT_VERSION_V1 && version !== SNAPSHOT_FORMAT_VERSION_V2) {
    throw new Error(`Unsupported warm-start snapshot version: ${version}.`);
  }

  const payloadLength = view.getUint32(8, true);
  const actualPayloadLength = bytes.byteLength - SNAPSHOT_HEADER_BYTES;
  if (actualPayloadLength !== payloadLength) {
    throw new Error(
      `Invalid warm-start snapshot: payload length mismatch (header declares ${payloadLength} bytes, actual ${actualPayloadLength} bytes).`,
    );
  }

  const expectedChecksum = view.getUint32(12, true);
  const payloadBytes = bytes.subarray(SNAPSHOT_HEADER_BYTES, SNAPSHOT_HEADER_BYTES + payloadLength);
  const actualChecksum = fnv1a32(payloadBytes);
  if (actualChecksum !== expectedChecksum) {
    throw new Error(
      `Warm-start snapshot checksum mismatch: expected 0x${expectedChecksum.toString(16).padStart(8, "0")}, got 0x${actualChecksum.toString(16).padStart(8, "0")}.`,
    );
  }

  const decoder = new TextDecoder("utf-8", { fatal: true });

  if (version === SNAPSHOT_FORMAT_VERSION_V2) {
    const end = SNAPSHOT_HEADER_BYTES + payloadLength;
    let off = SNAPSHOT_HEADER_BYTES;
    const readU32 = (): number => {
      if (off + 4 > end) throw new Error("Invalid warm-start snapshot v2: unexpected EOF.");
      const val = view.getUint32(off, true);
      off += 4;
      return val;
    };

    // 1. workspaceHash
    const wsHashLen = readU32();
    if (off + wsHashLen > end) throw new Error("Invalid warm-start snapshot v2: workspaceHash out of bounds.");
    const workspaceHash = decoder.decode(bytes.subarray(off, off + wsHashLen));
    off += wsHashLen;

    // 2. string table
    const strCount = readU32();
    const strTable: string[] = new Array(strCount + 1);
    strTable[0] = "";
    for (let i = 1; i <= strCount; i++) {
      const len = readU32();
      if (off + len > end) throw new Error("Invalid warm-start snapshot v2: string table out of bounds.");
      strTable[i] = len > 0 ? decoder.decode(bytes.subarray(off, off + len)) : "";
      off += len;
    }
    const resolveStr = (id: number): string => (id > 0 && id < strTable.length ? (strTable[id] ?? "") : "");

    // 3. entities
    const entityCount = readU32();
    const entities: string[] = new Array(entityCount);
    for (let i = 0; i < entityCount; i++) {
      entities[i] = resolveStr(readU32());
    }

    // 4. simpleAxioms
    const simpleCount = readU32();
    const axioms: OWL2Axiom[] = [];
    for (let i = 0; i < simpleCount; i++) {
      const tag = readU32();
      const a = resolveStr(readU32());
      const b = resolveStr(readU32());
      const c = resolveStr(readU32());
      const src = resolveStr(readU32());
      const srcProp = src ? { sourceLang: src } : {};
      switch (tag) {
        case SIMPLE_TAG_CLASS_DECL:
          axioms.push({ type: "ClassDeclaration", iri: a, ...srcProp });
          break;
        case SIMPLE_TAG_IND_DECL:
          axioms.push({ type: "IndividualDeclaration", iri: a, ...srcProp });
          break;
        case SIMPLE_TAG_OBJ_PROP_DECL:
          axioms.push({ type: "ObjectPropertyDeclaration", iri: a, ...srcProp });
          break;
        case SIMPLE_TAG_DATA_PROP_DECL:
          axioms.push({ type: "DataPropertyDeclaration", iri: a, ...srcProp });
          break;
        case SIMPLE_TAG_SUBCLASS_OF:
          axioms.push({ type: "SubClassOf", subClassIri: a, superClassIri: b, ...srcProp });
          break;
        case SIMPLE_TAG_CLASS_ASSERT:
          axioms.push({ type: "ClassAssertion", classIri: a, individualIri: b, ...srcProp });
          break;
        case SIMPLE_TAG_OBJ_PROP_ASSERT:
          axioms.push({ type: "ObjectPropertyAssertion", propertyIri: a, subjectIri: b, objectIri: c, ...srcProp });
          break;
        case SIMPLE_TAG_DATA_PROP_ASSERT:
          axioms.push({ type: "DataPropertyAssertion", propertyIri: a, subjectIri: b, value: c, ...srcProp });
          break;
      }
    }

    // 5. complexAxioms JSON tail
    const complexLen = readU32();
    if (off + complexLen > end) throw new Error("Invalid warm-start snapshot v2: complex axioms out of bounds.");
    if (complexLen > 0) {
      const complexParsed = JSON.parse(decoder.decode(bytes.subarray(off, off + complexLen))) as unknown;
      if (Array.isArray(complexParsed)) {
        for (const item of complexParsed) {
          axioms.push(item as OWL2Axiom);
        }
      }
    }
    off += complexLen;

    // 6. classSuperClosure
    const closureCount = readU32();
    const classSuperClosure: Record<string, string[]> = {};
    for (let i = 0; i < closureCount; i++) {
      const cls = resolveStr(readU32());
      const supCount = readU32();
      const sups: string[] = new Array(supCount);
      for (let j = 0; j < supCount; j++) sups[j] = resolveStr(readU32());
      classSuperClosure[cls] = sups;
    }

    // 7. individualTypes
    const indCount = readU32();
    const individualTypes: Record<string, string[]> = {};
    for (let i = 0; i < indCount; i++) {
      const ind = resolveStr(readU32());
      const tCount = readU32();
      const types: string[] = new Array(tCount);
      for (let j = 0; j < tCount; j++) types[j] = resolveStr(readU32());
      individualTypes[ind] = types;
    }

    return {
      header: {
        version,
        workspaceHash,
        entityCount: entities.length,
        axiomCount: axioms.length,
        checksum: actualChecksum,
      },
      entities,
      axioms,
      classSuperClosure,
      individualTypes,
    };
  }

  let decodedJson: string;
  try {
    decodedJson = decoder.decode(payloadBytes);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid warm-start snapshot: UTF-8 decode failed (${detail}).`, { cause: err });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(decodedJson);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid warm-start snapshot: JSON parse failed (${detail}).`, { cause: err });
  }

  if (!isRecord(parsed)) {
    throw new Error("Invalid warm-start snapshot: payload root must be an object.");
  }

  const workspaceHash = parsed["workspaceHash"];
  const entities = parsed["entities"];
  const axioms = parsed["axioms"];
  const classSuperClosure = parsed["classSuperClosure"];
  const individualTypes = parsed["individualTypes"];

  if (typeof workspaceHash !== "string") {
    throw new Error("Invalid warm-start snapshot: missing or invalid 'workspaceHash'.");
  }
  if (!Array.isArray(entities) || !entities.every((e) => typeof e === "string")) {
    throw new Error("Invalid warm-start snapshot: missing or invalid 'entities' array.");
  }
  if (!Array.isArray(axioms) || !axioms.every((a) => isRecord(a) && typeof a["type"] === "string")) {
    throw new Error("Invalid warm-start snapshot: missing or invalid 'axioms' array.");
  }
  if (!isStringArrayRecord(classSuperClosure)) {
    throw new Error("Invalid warm-start snapshot: missing or invalid 'classSuperClosure'.");
  }
  if (!isStringArrayRecord(individualTypes)) {
    throw new Error("Invalid warm-start snapshot: missing or invalid 'individualTypes'.");
  }

  const typedAxioms = axioms as unknown as OWL2Axiom[];
  const header: WarmStartSnapshotHeader = {
    version,
    workspaceHash,
    entityCount: entities.length,
    axiomCount: typedAxioms.length,
    checksum: actualChecksum,
  };

  return {
    header,
    entities,
    axioms: typedAxioms,
    classSuperClosure,
    individualTypes,
  };
}

/** Collects all entity IRIs referenced by an OWL 2 or SWRL axiom into `out`. */
function collectAxiomEntities(axiom: OWL2Axiom, out: Set<string>): void {
  switch (axiom.type) {
    case "ClassDeclaration":
    case "ObjectPropertyDeclaration":
    case "DataPropertyDeclaration":
    case "IndividualDeclaration":
      out.add(axiom.iri);
      break;
    case "SubClassOf":
      out.add(axiom.subClassIri);
      out.add(axiom.superClassIri);
      break;
    case "EquivalentClasses":
      for (const c of axiom.classIris) out.add(c);
      break;
    case "DisjointClasses":
      for (const c of axiom.classIris) out.add(c);
      if (axiom.subClassIri) out.add(axiom.subClassIri);
      break;
    case "ObjectPropertyAssertion":
    case "NegativeObjectPropertyAssertion":
      out.add(axiom.propertyIri);
      out.add(axiom.subjectIri);
      out.add(axiom.objectIri);
      break;
    case "DataPropertyAssertion":
    case "NegativeDataPropertyAssertion":
      out.add(axiom.propertyIri);
      out.add(axiom.subjectIri);
      break;
    case "TransitiveObjectProperty":
    case "FunctionalObjectProperty":
    case "InverseFunctionalObjectProperty":
    case "ReflexiveObjectProperty":
    case "FunctionalDataProperty":
    case "SymmetricObjectProperty":
    case "AsymmetricObjectProperty":
    case "IrreflexiveObjectProperty":
      out.add(axiom.propertyIri);
      break;
    case "InverseObjectProperty":
      out.add(axiom.propertyIri);
      out.add(axiom.inversePropertyIri);
      break;
    case "DisjointObjectProperties":
      for (const p of axiom.propertyIris) out.add(p);
      break;
    case "ClassAssertion":
      out.add(axiom.classIri);
      out.add(axiom.individualIri);
      break;
    case "ObjectSomeValuesFrom":
      if (axiom.subClassIri) out.add(axiom.subClassIri);
      out.add(axiom.propertyIri);
      out.add(axiom.fillerClassIri);
      break;
    case "DataSomeValuesFrom":
      if (axiom.subClassIri) out.add(axiom.subClassIri);
      out.add(axiom.propertyIri);
      break;
    case "SubObjectPropertyOf":
    case "SubDataPropertyOf":
      out.add(axiom.subPropertyIri);
      out.add(axiom.superPropertyIri);
      break;
    case "ObjectPropertyDomain":
    case "DataPropertyDomain":
      out.add(axiom.propertyIri);
      out.add(axiom.domainIri);
      break;
    case "ObjectPropertyRange":
    case "DataPropertyRange":
      out.add(axiom.propertyIri);
      out.add(axiom.rangeIri);
      break;
    case "SameIndividual":
    case "DifferentIndividuals":
      for (const ind of axiom.individualIris) out.add(ind);
      break;
    case "UniversalRestriction":
      if (axiom.classIri) out.add(axiom.classIri);
      out.add(axiom.propertyIri);
      out.add(axiom.targetClassIri);
      break;
    case "DisjunctiveClass":
      for (const c of axiom.classIris) out.add(c);
      if (axiom.superClassIri) out.add(axiom.superClassIri);
      break;
    case "QualifiedCardinality":
      out.add(axiom.classIri);
      out.add(axiom.propertyIri);
      if (axiom.fillerClassIri) out.add(axiom.fillerClassIri);
      break;
    case "NominalClass":
    case "ObjectOneOf":
      out.add(axiom.classIri);
      for (const ind of axiom.individualIris) out.add(ind);
      break;
    case "SelfRestriction":
      out.add(axiom.classIri);
      out.add(axiom.propertyIri);
      break;
    case "SubPropertyChainOf":
      for (const p of axiom.subPropertyChain) out.add(p);
      out.add(axiom.superPropertyIri);
      break;
    case "LinearConstraint":
      out.add(axiom.subjectIri);
      for (const term of axiom.terms) out.add(term.propertyIri);
      break;
    case "SwrlRule":
      if (axiom.ruleIri) out.add(axiom.ruleIri);
      for (const atom of [...axiom.body, ...axiom.head]) {
        if ("classIri" in atom) out.add(atom.classIri);
        if ("propertyIri" in atom) out.add(atom.propertyIri);
      }
      break;
    default: {
      const _exhaustive: never = axiom;
      void _exhaustive;
      break;
    }
  }
}

/** Computes transitive superclass closures (including equivalent classes) from a taxonomy list. */
function buildClassSuperClosure(taxonomy: readonly TaxonomyNode[], entitySet: Set<string>): Record<string, string[]> {
  const byIri = new Map<string, TaxonomyNode>();
  for (const node of taxonomy) {
    byIri.set(node.iri, node);
    entitySet.add(node.iri);
  }

  const closure: Record<string, string[]> = {};
  for (const node of taxonomy) {
    const visited = new Set<string>();
    const queue: string[] = [...node.directSuperClasses, ...node.equivalentClasses];
    while (queue.length > 0) {
      const sup = queue.shift();
      if (sup === undefined || sup === node.iri || visited.has(sup)) continue;
      visited.add(sup);
      entitySet.add(sup);
      const supNode = byIri.get(sup);
      if (supNode) {
        for (const nextSup of supNode.directSuperClasses) {
          if (!visited.has(nextSup) && nextSup !== node.iri) queue.push(nextSup);
        }
        for (const nextEq of supNode.equivalentClasses) {
          if (!visited.has(nextEq) && nextEq !== node.iri) queue.push(nextEq);
        }
      }
    }
    closure[node.iri] = Array.from(visited).sort();
  }
  return closure;
}

/**
 * Extracts the classified taxonomy, entity signature, and individual type mappings from
 * `reasoner`, then serializes them alongside `axioms` into a checksummed `MSOS` binary snapshot.
 */
export function createWarmStartSnapshot(
  reasoner: WarmStartReasonerLike,
  axioms: readonly OWL2Axiom[],
  workspaceHash: string,
): Uint8Array {
  const taxonomy = reasoner.getTaxonomy();
  const entitySet = new Set<string>();
  const classSuperClosure = buildClassSuperClosure(taxonomy, entitySet);
  for (const node of taxonomy) {
    const superRes = reasoner.query({ type: "superclasses", iri: node.iri });
    if (superRes.bindings.length > 0) {
      const merged = new Set<string>(classSuperClosure[node.iri] ?? []);
      for (const sup of superRes.bindings) {
        if (sup !== node.iri) {
          merged.add(sup);
          entitySet.add(sup);
        }
      }
      classSuperClosure[node.iri] = Array.from(merged).sort();
    }
  }
  const individualTypeSets = new Map<string, Set<string>>();

  const addIndType = (indIri: string, clsIri: string): void => {
    entitySet.add(indIri);
    entitySet.add(clsIri);
    let types = individualTypeSets.get(indIri);
    if (!types) {
      types = new Set<string>();
      individualTypeSets.set(indIri, types);
    }
    types.add(clsIri);
  };

  const queriedClasses = new Set<string>();
  const queryClassInstances = (clsIri: string): void => {
    if (queriedClasses.has(clsIri)) return;
    queriedClasses.add(clsIri);
    const instances = reasoner.query({ type: "instances", iri: clsIri });
    const supers = classSuperClosure[clsIri];
    for (const indIri of instances.bindings) {
      addIndType(indIri, clsIri);
      if (supers) {
        for (const sup of supers) {
          addIndType(indIri, sup);
        }
      }
    }
  };

  for (const node of taxonomy) {
    queryClassInstances(node.iri);
  }

  for (const axiom of axioms) {
    collectAxiomEntities(axiom, entitySet);
    if (axiom.type === "ClassAssertion") {
      addIndType(axiom.individualIri, axiom.classIri);
      const supers = classSuperClosure[axiom.classIri];
      if (supers) {
        for (const sup of supers) {
          addIndType(axiom.individualIri, sup);
        }
      }
      queryClassInstances(axiom.classIri);
    } else if (axiom.type === "UniversalRestriction") {
      queryClassInstances(axiom.targetClassIri);
    } else if (axiom.type === "ObjectPropertyDomain" || axiom.type === "DataPropertyDomain") {
      queryClassInstances(axiom.domainIri);
    } else if (axiom.type === "ObjectPropertyRange") {
      queryClassInstances(axiom.rangeIri);
    } else if (axiom.type === "SwrlRule") {
      for (const atom of axiom.head) {
        if (atom.type === "ClassAtom") {
          queryClassInstances(atom.classIri);
        }
      }
    }
  }

  const individualTypes: Record<string, string[]> = {};
  for (const [indIri, typeSet] of individualTypeSets) {
    individualTypes[indIri] = Array.from(typeSet).sort();
  }

  return serializeWarmStartSnapshot({
    workspaceHash,
    entities: Array.from(entitySet).sort(),
    axioms: [...axioms],
    classSuperClosure,
    individualTypes,
  });
}

/**
 * Verifies and deserializes `bytes` and restores the snapshot into `reasoner`.
 * Uses zero-classify `hydrateFromWarmStart` when supported by `reasoner`, falling
 * back to `loadOntology` + `classify` otherwise.
 */
export function restoreFromWarmStartSnapshot(
  reasoner: WarmStartReasonerLike,
  bytes: Uint8Array,
): { restored: boolean; hydratedWithoutClassify: boolean; workspaceHash: string; axiomCount: number } {
  const snap = deserializeWarmStartSnapshot(bytes);
  if (typeof reasoner.hydrateFromWarmStart === "function") {
    reasoner.hydrateFromWarmStart(snap);
    return {
      restored: true,
      hydratedWithoutClassify: true,
      workspaceHash: snap.header.workspaceHash,
      axiomCount: snap.axioms.length,
    };
  }
  reasoner.loadOntology(snap.axioms);
  reasoner.classify();
  return {
    restored: true,
    hydratedWithoutClassify: false,
    workspaceHash: snap.header.workspaceHash,
    axiomCount: snap.axioms.length,
  };
}

/** Unpacked row view returned by `PackedSoAAxiomStore.getRow()`. */
export interface PackedSoAAxiomRow {
  typeCode: number;
  sId: number;
  pId: number;
  oId: number;
  flags: number;
  extra: number;
}

/**
 * Cache-friendly Struct-of-Arrays (SoA) axiom store packing 6 `u32` words per row
 * `(typeCode, sId, pId, oId, flags, extra)` (= 24 bytes per row) with 1-based entity
 * interning, dynamic capacity doubling, and subject/predicate adjacency buckets.
 */
export class PackedSoAAxiomStore {
  private readonly _initialCapacity: number;
  private _capacity: number;
  private _count = 0;

  private typeCodes: Uint32Array;
  private subjectIds: Uint32Array;
  private predicateIds: Uint32Array;
  private objectIds: Uint32Array;
  private flagsArr: Uint32Array;
  private extraArr: Uint32Array;

  private entityToId: Map<string, number> = new Map<string, number>();
  private idToEntity: string[] = [""];
  private subjBuckets: Map<number, number[]> = new Map<number, number[]>();
  private predBuckets: Map<number, number[]> = new Map<number, number[]>();
  private partitionRows: Map<string, number[]> = new Map<string, number[]>();
  private deletedRows: Set<number> = new Set<number>();

  /** Creates a new `PackedSoAAxiomStore` with the given initial row capacity. */
  constructor(initialCapacity = 64) {
    const cap = Number.isFinite(initialCapacity) && initialCapacity >= 1 ? Math.floor(initialCapacity) : 64;
    this._initialCapacity = cap;
    this._capacity = cap;
    this.typeCodes = new Uint32Array(cap);
    this.subjectIds = new Uint32Array(cap);
    this.predicateIds = new Uint32Array(cap);
    this.objectIds = new Uint32Array(cap);
    this.flagsArr = new Uint32Array(cap);
    this.extraArr = new Uint32Array(cap);
  }

  /** Interns an entity IRI and returns its 1-based integer ID (`0` for empty strings). */
  intern(iri: string): number {
    if (iri.length === 0) return 0;
    const existing = this.entityToId.get(iri);
    if (existing !== undefined) return existing;
    const id = this.idToEntity.length;
    this.idToEntity.push(iri);
    this.entityToId.set(iri, id);
    return id;
  }

  /** Resolves a 1-based entity ID back to its IRI, or `undefined` if out of range / unset. */
  resolve(id: number): string | undefined {
    if (!Number.isInteger(id) || id <= 0 || id >= this.idToEntity.length) {
      return undefined;
    }
    return this.idToEntity[id];
  }

  /** Doubles the backing SoA typed-array capacity and preserves existing rows. */
  private _grow(): void {
    const nextCap = this._capacity * 2;

    const nextTypeCodes = new Uint32Array(nextCap);
    nextTypeCodes.set(this.typeCodes);
    this.typeCodes = nextTypeCodes;

    const nextSubjectIds = new Uint32Array(nextCap);
    nextSubjectIds.set(this.subjectIds);
    this.subjectIds = nextSubjectIds;

    const nextPredicateIds = new Uint32Array(nextCap);
    nextPredicateIds.set(this.predicateIds);
    this.predicateIds = nextPredicateIds;

    const nextObjectIds = new Uint32Array(nextCap);
    nextObjectIds.set(this.objectIds);
    this.objectIds = nextObjectIds;

    const nextFlags = new Uint32Array(nextCap);
    nextFlags.set(this.flagsArr);
    this.flagsArr = nextFlags;

    const nextExtra = new Uint32Array(nextCap);
    nextExtra.set(this.extraArr);
    this.extraArr = nextExtra;

    this._capacity = nextCap;
  }

  /** Interns the provided IRIs and inserts a packed axiom row, returning its row index. */
  insertPacked(
    typeCode: number,
    sIri: string,
    pIri?: string,
    oIri?: string,
    flags = 0,
    extra = 0,
    partitionKey?: string,
  ): number {
    const sId = this.intern(sIri);
    const pId = pIri !== undefined ? this.intern(pIri) : 0;
    const oId = oIri !== undefined ? this.intern(oIri) : 0;
    return this.insertRowIds(typeCode, sId, pId, oId, flags, extra, partitionKey);
  }

  /** Inserts an axiom row from pre-interned `u32` entity IDs, returning its row index. */
  insertRowIds(
    typeCode: number,
    sId: number,
    pId: number,
    oId: number,
    flags = 0,
    extra = 0,
    partitionKey?: string,
  ): number {
    if (this._count >= this._capacity) {
      this._grow();
    }
    const rowIdx = this._count;
    this.typeCodes[rowIdx] = typeCode >>> 0;
    this.subjectIds[rowIdx] = sId >>> 0;
    this.predicateIds[rowIdx] = pId >>> 0;
    this.objectIds[rowIdx] = oId >>> 0;
    this.flagsArr[rowIdx] = flags >>> 0;
    this.extraArr[rowIdx] = extra >>> 0;
    this._count = rowIdx + 1;

    if (partitionKey !== undefined) {
      let rows = this.partitionRows.get(partitionKey);
      if (!rows) {
        rows = [];
        this.partitionRows.set(partitionKey, rows);
      }
      rows.push(rowIdx);
    }

    const normSubj = sId >>> 0;
    if (normSubj !== 0) {
      let bucket = this.subjBuckets.get(normSubj);
      if (!bucket) {
        bucket = [];
        this.subjBuckets.set(normSubj, bucket);
      }
      bucket.push(rowIdx);
    }

    const normPred = pId >>> 0;
    if (normPred !== 0) {
      let bucket = this.predBuckets.get(normPred);
      if (!bucket) {
        bucket = [];
        this.predBuckets.set(normPred, bucket);
      }
      bucket.push(rowIdx);
    }

    return rowIdx;
  }

  /** Tombstones all rows previously inserted under `partitionKey` and returns the number of retracted rows. */
  retractPartition(partitionKey: string): number {
    const rows = this.partitionRows.get(partitionKey);
    if (!rows || rows.length === 0) return 0;
    let retracted = 0;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (r !== undefined && !this.deletedRows.has(r)) {
        this.deletedRows.add(r);
        retracted++;
      }
    }
    this.partitionRows.delete(partitionKey);
    if (this.deletedRows.size > 1024 && this.deletedRows.size * 4 > this._count) {
      this.compact();
    }
    return retracted;
  }

  /**
   * Re-packs all live (non-tombstoned) rows into freshly sized SoA typed arrays,
   * rebuilds subject/predicate adjacency buckets and partition row maps with the
   * compacted row indices, clears tombstones, and returns the number of reclaimed rows.
   */
  public compact(): number {
    if (this.deletedRows.size === 0) return 0;

    const reclaimed = this.deletedRows.size;
    const liveCount = Math.max(0, this._count - reclaimed);
    const minCap = Math.max(this._initialCapacity, liveCount);
    let nextCap = 1;
    while (nextCap < minCap) {
      nextCap *= 2;
    }

    const nextTypeCodes = new Uint32Array(nextCap);
    const nextSubjectIds = new Uint32Array(nextCap);
    const nextPredicateIds = new Uint32Array(nextCap);
    const nextObjectIds = new Uint32Array(nextCap);
    const nextFlags = new Uint32Array(nextCap);
    const nextExtra = new Uint32Array(nextCap);

    const oldToNew = new Int32Array(this._count).fill(-1);
    const nextSubjBuckets = new Map<number, number[]>();
    const nextPredBuckets = new Map<number, number[]>();

    let writeIdx = 0;
    for (let i = 0; i < this._count; i++) {
      if (this.deletedRows.has(i)) continue;

      const typeCode = this.typeCodes[i] ?? 0;
      const sId = this.subjectIds[i] ?? 0;
      const pId = this.predicateIds[i] ?? 0;
      const oId = this.objectIds[i] ?? 0;
      const flags = this.flagsArr[i] ?? 0;
      const extra = this.extraArr[i] ?? 0;

      nextTypeCodes[writeIdx] = typeCode;
      nextSubjectIds[writeIdx] = sId;
      nextPredicateIds[writeIdx] = pId;
      nextObjectIds[writeIdx] = oId;
      nextFlags[writeIdx] = flags;
      nextExtra[writeIdx] = extra;

      oldToNew[i] = writeIdx;

      if (sId !== 0) {
        let bucket = nextSubjBuckets.get(sId);
        if (!bucket) {
          bucket = [];
          nextSubjBuckets.set(sId, bucket);
        }
        bucket.push(writeIdx);
      }

      if (pId !== 0) {
        let bucket = nextPredBuckets.get(pId);
        if (!bucket) {
          bucket = [];
          nextPredBuckets.set(pId, bucket);
        }
        bucket.push(writeIdx);
      }

      writeIdx++;
    }

    const nextPartitionRows = new Map<string, number[]>();
    for (const [key, oldRows] of this.partitionRows) {
      const remapped: number[] = [];
      for (let i = 0; i < oldRows.length; i++) {
        const oldIdx = oldRows[i];
        if (oldIdx !== undefined && oldIdx >= 0 && oldIdx < oldToNew.length) {
          const newIdx = oldToNew[oldIdx];
          if (newIdx !== undefined && newIdx >= 0) {
            remapped.push(newIdx);
          }
        }
      }
      if (remapped.length > 0) {
        nextPartitionRows.set(key, remapped);
      }
    }

    this.typeCodes = nextTypeCodes;
    this.subjectIds = nextSubjectIds;
    this.predicateIds = nextPredicateIds;
    this.objectIds = nextObjectIds;
    this.flagsArr = nextFlags;
    this.extraArr = nextExtra;
    this.subjBuckets = nextSubjBuckets;
    this.predBuckets = nextPredBuckets;
    this.partitionRows = nextPartitionRows;
    this._count = writeIdx;
    this._capacity = nextCap;
    this.deletedRows.clear();

    return reclaimed;
  }

  /** Returns the 6 unpacked `u32` fields for `rowIdx`, or `undefined` if out of bounds or tombstoned. */
  getRow(
    rowIdx: number,
  ): { typeCode: number; sId: number; pId: number; oId: number; flags: number; extra: number } | undefined {
    if (!Number.isInteger(rowIdx) || rowIdx < 0 || rowIdx >= this._count || this.deletedRows.has(rowIdx)) {
      return undefined;
    }
    return {
      typeCode: this.typeCodes[rowIdx] ?? 0,
      sId: this.subjectIds[rowIdx] ?? 0,
      pId: this.predicateIds[rowIdx] ?? 0,
      oId: this.objectIds[rowIdx] ?? 0,
      flags: this.flagsArr[rowIdx] ?? 0,
      extra: this.extraArr[rowIdx] ?? 0,
    };
  }

  /** Returns the list of live (non-tombstoned) row indices whose subject ID equals `sId`. */
  queryBySubject(sId: number): readonly number[] {
    const raw = this.subjBuckets.get(sId >>> 0);
    if (!raw || raw.length === 0) return [];
    if (this.deletedRows.size === 0) return raw;
    return raw.filter((r) => !this.deletedRows.has(r));
  }

  /** Returns the list of live (non-tombstoned) row indices whose predicate ID equals `pId`. */
  queryByPredicate(pId: number): readonly number[] {
    const raw = this.predBuckets.get(pId >>> 0);
    if (!raw || raw.length === 0) return [];
    if (this.deletedRows.size === 0) return raw;
    return raw.filter((r) => !this.deletedRows.has(r));
  }

  /** Total number of live (non-tombstoned) axiom rows currently stored. */
  get count(): number {
    return this._count - this.deletedRows.size;
  }

  /** Number of tombstoned (retracted, not yet compacted) rows currently in the store. */
  public get tombstoneCount(): number {
    return this.deletedRows.size;
  }

  /** Total allocated typed-array memory in bytes (`capacity * 24`). */
  get memoryBytes(): number {
    return this._capacity * SOA_WORDS_PER_ROW * Uint32Array.BYTES_PER_ELEMENT;
  }

  /** Resets the store, entity dictionary, partition tombstones, and adjacency buckets to empty state. */
  clear(): void {
    this._count = 0;
    this._capacity = this._initialCapacity;
    this.typeCodes = new Uint32Array(this._initialCapacity);
    this.subjectIds = new Uint32Array(this._initialCapacity);
    this.predicateIds = new Uint32Array(this._initialCapacity);
    this.objectIds = new Uint32Array(this._initialCapacity);
    this.flagsArr = new Uint32Array(this._initialCapacity);
    this.extraArr = new Uint32Array(this._initialCapacity);
    this.entityToId.clear();
    this.idToEntity = [""];
    this.subjBuckets.clear();
    this.predBuckets.clear();
    this.partitionRows.clear();
    this.deletedRows.clear();
  }
}
