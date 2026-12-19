// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-cost graph algorithms over adjacency lists (`WeightedGraph`), dogfooding
// `BinaryHeap`, `BitSet`, `Deque`, and `Vector`.
import { BinaryHeap } from "@modelscript/std/coll/binary-heap";
import { BitSet } from "@modelscript/std/coll/bit-set";
import { Deque } from "@modelscript/std/coll/deque";
import { Vector } from "@modelscript/std/coll/vector";

export struct GraphEdge {
  to: isize;
  weight: f64;
}

export struct ShortestPathResult {
  dist: Vector<f64>;
  parent: Vector<isize>;
}

export struct TopoSortResult {
  order: Vector<isize>;
  hasCycle: bool;
}

export struct SccResult {
  compId: Vector<isize>;
  compCount: isize;
}

export struct MstResult {
  totalWeight: f64;
  edgeCount: isize;
  connected: bool;
}

struct DistItem {
  dist: f64;
  vertex: isize;
}

function cmpDistItem(a: DistItem, b: DistItem): i32 {
  if (a.dist < b.dist) return -1;
  if (a.dist > b.dist) return 1;
  if (a.vertex < b.vertex) return -1;
  if (a.vertex > b.vertex) return 1;
  return 0;
}

struct WeightedUndirectedEdge {
  u: isize;
  v: isize;
  weight: f64;
}

function cmpWeightedEdge(a: WeightedUndirectedEdge, b: WeightedUndirectedEdge): i32 {
  if (a.weight < b.weight) return -1;
  if (a.weight > b.weight) return 1;
  if (a.u < b.u) return -1;
  if (a.u > b.u) return 1;
  if (a.v < b.v) return -1;
  if (a.v > b.v) return 1;
  return 0;
}

function dsuFind(parent: Vector<isize>, x: isize): isize {
  let root = x;
  while (parent.getUnchecked(root) != root) {
    root = parent.getUnchecked(root);
  }
  let cur = x;
  while (cur != root) {
    let next = parent.getUnchecked(cur);
    parent.setUnchecked(cur, root);
    cur = next;
  }
  return root;
}

function dsuUnion(parent: Vector<isize>, rank: Vector<isize>, a: isize, b: isize): bool {
  let ra = dsuFind(parent, a);
  let rb = dsuFind(parent, b);
  if (ra == rb) return false;
  let rka = rank.getUnchecked(ra);
  let rkb = rank.getUnchecked(rb);
  if (rka < rkb) {
    parent.setUnchecked(ra, rb);
  } else if (rka > rkb) {
    parent.setUnchecked(rb, ra);
  } else {
    parent.setUnchecked(rb, ra);
    rank.setUnchecked(ra, rka + 1);
  }
  return true;
}

export class WeightedGraph {
  vertexCount: isize;
  adj: Vector<Vector<GraphEdge>>;

  constructor(vertexCount: isize) {
    let n: isize = vertexCount if vertexCount > 0 else 0;
    this.vertexCount = n;
    this.adj = new Vector<Vector<GraphEdge>>(n);
    for (let i: isize = 0; i < n; i += 1) {
      this.adj.push(new Vector<GraphEdge>(4));
    }
  }

  addEdge(u: isize, v: isize, weight: f64): void {
    if (u < 0 || u >= this.vertexCount || v < 0 || v >= this.vertexCount) return;
    let uAdj = this.adj.getUnchecked(u);
    uAdj.push(GraphEdge { to: v, weight: weight });
  }

  addUndirectedEdge(u: isize, v: isize, weight: f64): void {
    if (u < 0 || u >= this.vertexCount || v < 0 || v >= this.vertexCount) return;
    this.adj.getUnchecked(u).push(GraphEdge { to: v, weight: weight });
    if (u != v) {
      this.adj.getUnchecked(v).push(GraphEdge { to: u, weight: weight });
    }
  }

  // Unweighted shortest-path hop counts from `start`; unreachable vertices have `-1`.
  bfsDistances(start: isize): Vector<isize> {
    let n = this.vertexCount;
    let dist = new Vector<isize>(n);
    for (let i: isize = 0; i < n; i += 1) {
      dist.push(-1);
    }
    if (start < 0 || start >= n) return dist;

    let queue = new Deque<isize>(n);
    dist.setUnchecked(start, 0);
    queue.pushBack(start);

    while (!queue.isEmpty()) {
      let uOpt = queue.popFront();
      if (uOpt == null) break;
      let u = uOpt;
      let nextDist = dist.getUnchecked(u) + 1;
      let uAdj = this.adj.getUnchecked(u);
      for (let i: isize = 0; i < uAdj.len; i += 1) {
        let v = uAdj.getUnchecked(i).to;
        if (v >= 0 && v < n && dist.getUnchecked(v) == -1) {
          dist.setUnchecked(v, nextDist);
          queue.pushBack(v);
        }
      }
    }
    return dist;
  }

  // Iterative pre-order DFS traversal from `start` using `BitSet` + `Vector<isize>` stack.
  dfsOrder(start: isize): Vector<isize> {
    let n = this.vertexCount;
    let order = new Vector<isize>(n);
    if (start < 0 || start >= n) return order;

    let visited = new BitSet(n);
    let stack = new Vector<isize>(n);
    stack.push(start);

    while (!stack.isEmpty()) {
      let uOpt = stack.pop();
      if (uOpt == null) break;
      let u = uOpt;
      if (visited.test(u)) continue;
      visited.set(u);
      order.push(u);

      let uAdj = this.adj.getUnchecked(u);
      let i: isize = uAdj.len - 1;
      while (i >= 0) {
        let v = uAdj.getUnchecked(i).to;
        if (v >= 0 && v < n && !visited.test(v)) {
          stack.push(v);
        }
        i -= 1;
      }
    }
    return order;
  }

  // Dijkstra's single-source shortest paths for non-negative edge weights.
  // Unreachable vertices have distance `1.0 / 0.0` (+Inf) and parent `-1`.
  dijkstra(start: isize): ShortestPathResult {
    let n = this.vertexCount;
    let inf: f64 = 1.0 / 0.0;
    let dist = new Vector<f64>(n);
    let parent = new Vector<isize>(n);
    for (let i: isize = 0; i < n; i += 1) {
      dist.push(inf);
      parent.push(-1);
    }
    if (start < 0 || start >= n) {
      return ShortestPathResult { dist: dist, parent: parent };
    }

    let pq = new BinaryHeap<DistItem>(n, cmpDistItem);
    dist.setUnchecked(start, 0.0);
    pq.push(DistItem { dist: 0.0, vertex: start });

    while (!pq.isEmpty()) {
      let itemOpt = pq.pop();
      if (itemOpt == null) break;
      let item = itemOpt;
      let d = item.dist;
      let u = item.vertex;
      if (d > dist.getUnchecked(u)) continue;

      let uAdj = this.adj.getUnchecked(u);
      for (let i: isize = 0; i < uAdj.len; i += 1) {
        let edge = uAdj.getUnchecked(i);
        let v = edge.to;
        if (v < 0 || v >= n) continue;
        let nd = d + edge.weight;
        if (nd < dist.getUnchecked(v)) {
          dist.setUnchecked(v, nd);
          parent.setUnchecked(v, u);
          pq.push(DistItem { dist: nd, vertex: v });
        }
      }
    }
    return ShortestPathResult { dist: dist, parent: parent };
  }

  // Kahn's topological sort; sets `hasCycle = true` when `order.len < vertexCount`.
  topologicalSort(): TopoSortResult {
    let n = this.vertexCount;
    let indegree = new Vector<isize>(n);
    for (let i: isize = 0; i < n; i += 1) {
      indegree.push(0);
    }
    for (let u: isize = 0; u < n; u += 1) {
      let uAdj = this.adj.getUnchecked(u);
      for (let i: isize = 0; i < uAdj.len; i += 1) {
        let v = uAdj.getUnchecked(i).to;
        if (v >= 0 && v < n) {
          indegree.setUnchecked(v, indegree.getUnchecked(v) + 1);
        }
      }
    }

    let queue = new Deque<isize>(n);
    for (let u: isize = 0; u < n; u += 1) {
      if (indegree.getUnchecked(u) == 0) {
        queue.pushBack(u);
      }
    }

    let order = new Vector<isize>(n);
    while (!queue.isEmpty()) {
      let uOpt = queue.popFront();
      if (uOpt == null) break;
      let u = uOpt;
      order.push(u);

      let uAdj = this.adj.getUnchecked(u);
      for (let i: isize = 0; i < uAdj.len; i += 1) {
        let v = uAdj.getUnchecked(i).to;
        if (v < 0 || v >= n) continue;
        let nextDeg = indegree.getUnchecked(v) - 1;
        indegree.setUnchecked(v, nextDeg);
        if (nextDeg == 0) {
          queue.pushBack(v);
        }
      }
    }
    return TopoSortResult { order: order, hasCycle: order.len < n };
  }

  // Iterative Tarjan strongly connected components (zero recursion).
  // Component IDs lie in `0..compCount-1` in reverse topological order of the condensation DAG
  // (for every directed edge `u -> v`, `compId[u] >= compId[v]`).
  tarjanScc(): SccResult {
    let n = this.vertexCount;
    let disc = new Vector<isize>(n);
    let low = new Vector<isize>(n);
    let compId = new Vector<isize>(n);
    for (let i: isize = 0; i < n; i += 1) {
      disc.push(-1);
      low.push(0);
      compId.push(-1);
    }

    let onStack = new BitSet(n);
    let tarjanStack = new Vector<isize>(n);
    let callNode = new Vector<isize>(n);
    let callEdgeIdx = new Vector<isize>(n);

    let timer: isize = 0;
    let compCount: isize = 0;

    for (let root: isize = 0; root < n; root += 1) {
      if (disc.getUnchecked(root) != -1) continue;

      disc.setUnchecked(root, timer);
      low.setUnchecked(root, timer);
      timer += 1;
      tarjanStack.push(root);
      onStack.set(root);
      callNode.push(root);
      callEdgeIdx.push(0);

      while (!callNode.isEmpty()) {
        let top = callNode.len - 1;
        let u = callNode.getUnchecked(top);
        let ei = callEdgeIdx.getUnchecked(top);
        let uAdj = this.adj.getUnchecked(u);

        if (ei < uAdj.len) {
          callEdgeIdx.setUnchecked(top, ei + 1);
          let v = uAdj.getUnchecked(ei).to;
          if (v < 0 || v >= n) continue;

          if (disc.getUnchecked(v) == -1) {
            disc.setUnchecked(v, timer);
            low.setUnchecked(v, timer);
            timer += 1;
            tarjanStack.push(v);
            onStack.set(v);
            callNode.push(v);
            callEdgeIdx.push(0);
          } else if (onStack.test(v)) {
            let dv = disc.getUnchecked(v);
            if (dv < low.getUnchecked(u)) {
              low.setUnchecked(u, dv);
            }
          }
        } else {
          callNode.pop();
          callEdgeIdx.pop();

          if (low.getUnchecked(u) == disc.getUnchecked(u)) {
            while (true) {
              let wOpt = tarjanStack.pop();
              if (wOpt == null) break;
              let w = wOpt;
              onStack.clear(w);
              compId.setUnchecked(w, compCount);
              if (w == u) break;
            }
            compCount += 1;
          }

          if (!callNode.isEmpty()) {
            let p = callNode.getUnchecked(callNode.len - 1);
            let lu = low.getUnchecked(u);
            if (lu < low.getUnchecked(p)) {
              low.setUnchecked(p, lu);
            }
          }
        }
      }
    }

    return SccResult { compId: compId, compCount: compCount };
  }

  // Kruskal's minimum spanning tree using DSU with iterative path compression + union by rank.
  // Treats all non-self edges in `adj` as undirected; parallel/bidirectional duplicates are
  // naturally skipped by DSU once their endpoints share a component.
  kruskalMst(): MstResult {
    let n = this.vertexCount;
    if (n <= 0) {
      return MstResult { totalWeight: 0.0, edgeCount: 0, connected: true };
    }

    let edges = new Vector<WeightedUndirectedEdge>(n);
    for (let u: isize = 0; u < n; u += 1) {
      let uAdj = this.adj.getUnchecked(u);
      for (let i: isize = 0; i < uAdj.len; i += 1) {
        let e = uAdj.getUnchecked(i);
        let v = e.to;
        if (v < 0 || v >= n || v == u) continue;
        edges.push(WeightedUndirectedEdge { u: u, v: v, weight: e.weight });
      }
    }

    edges.sortBy(cmpWeightedEdge);

    let parent = new Vector<isize>(n);
    let rank = new Vector<isize>(n);
    for (let i: isize = 0; i < n; i += 1) {
      parent.push(i);
      rank.push(0);
    }

    let totalWeight: f64 = 0.0;
    let edgeCount: isize = 0;
    let targetEdges = n - 1;

    for (let i: isize = 0; i < edges.len; i += 1) {
      if (edgeCount == targetEdges) break;
      let e = edges.getUnchecked(i);
      if (dsuUnion(parent, rank, e.u, e.v)) {
        totalWeight += e.weight;
        edgeCount += 1;
      }
    }

    return MstResult {
      totalWeight: totalWeight,
      edgeCount: edgeCount,
      connected: edgeCount == targetEdges,
    };
  }
}
