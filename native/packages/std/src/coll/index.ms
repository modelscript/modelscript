// SPDX-License-Identifier: AGPL-3.0-or-later
// Collections namespace barrel (`@modelscript/std/coll`).
export { Vector, VectorIter, binarySearchVector, foldVector, mapVector, sortVector } from "./vector";
export { Deque, DequeIter } from "./deque";
export { ElemOwner, HashMap, HashMapEntry, HashMapIter, HashMapKeyIter, HashMapValueIter } from "./hash-map";
export { OrderedHashMap } from "./ordered-map";
export { HashSet, HashSetIter } from "./hash-set";
export { SmallVec, SMALL_VEC_INLINE_CAP } from "./small-vec";
export { BTreeMap } from "./btree-map";
export { BTreeSet } from "./btree-set";
export { LruCache } from "./lru-cache";
export { Column, SoA2, SoA3, SoA4 } from "./soa";
export {
  EnumerateItem,
  EnumerateIter,
  FilterIter,
  Iter,
  MapIter,
  SkipIter,
  TakeIter,
  ZipItem,
  ZipIter,
  allIter,
  anyIter,
  collectVector,
  countIter,
  enumerateIter,
  filterIter,
  findIter,
  foldIter,
  iterOf,
  mapIter,
  skipIter,
  takeIter,
} from "./iter-ops";
export {
  binarySearch,
  binarySearchSlice,
  dedupVector,
  partitionSlice,
  reverse,
  reverseSlice,
  sort,
  sortBy,
  sortSlice,
  sortSliceBy,
  stableSortSlice,
  stableSortSliceBy,
} from "./sort";
export { LinkedList } from "./linked-list";
export { MultiMap } from "./multi-map";
export { BinaryHeap } from "./binary-heap";
export { BitSet } from "./bit-set";
export {
  GraphEdge,
  ShortestPathResult,
  TopoSortResult,
  SccResult,
  MstResult,
  WeightedGraph,
} from "./graph";
