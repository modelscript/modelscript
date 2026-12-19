// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 11B: Zero-cost graph algorithms (`WeightedGraph`).
import { arenaInit } from "@modelscript/std/mem/arena";
import { Vector } from "@modelscript/std/coll/vector";
import { WeightedGraph } from "@modelscript/std/coll/graph";

function approxEq(a: f64, b: f64, eps: f64): bool {
  let diff = a - b;
  if (diff < 0.0) diff = -diff;
  return diff <= eps;
}

export function test_bfs_and_dfs_with_unreachable(): i32 {
  arenaInit(32);
  let g = new WeightedGraph(6);
  // Component {0, 1, 2, 3, 4}; vertex 5 is isolated (unreachable from 0).
  g.addEdge(0, 1, 1.0);
  g.addEdge(0, 2, 1.0);
  g.addEdge(1, 3, 1.0);
  g.addEdge(2, 3, 1.0);
  g.addEdge(3, 4, 1.0);
  g.addEdge(4, 1, 1.0); // back-edge cycle inside reachable component

  let dist = g.bfsDistances(0);
  if (dist.len != 6) return 1;
  if (dist.get(0) != 0) return 2;
  if (dist.get(1) != 1) return 3;
  if (dist.get(2) != 1) return 4;
  if (dist.get(3) != 2) return 5;
  if (dist.get(4) != 3) return 6;
  if (dist.get(5) != -1) return 7;

  // Iterative DFS from 0 follows first-neighbor pre-order: 0 -> 1 -> 3 -> 4 -> 2.
  let order = g.dfsOrder(0);
  if (order.len != 5) return 10;
  if (order.get(0) != 0) return 11;
  if (order.get(1) != 1) return 12;
  if (order.get(2) != 3) return 13;
  if (order.get(3) != 4) return 14;
  if (order.get(4) != 2) return 15;

  // Out-of-bounds start safely returns all -1 / empty order.
  let badDist = g.bfsDistances(99);
  if (badDist.len != 6 || badDist.get(0) != -1) return 20;
  let badOrder = g.dfsOrder(-1);
  if (badOrder.len != 0) return 21;
  return 0;
}

export function test_dijkstra_competing_paths(): i32 {
  arenaInit(32);
  let g = new WeightedGraph(6);
  // Competing paths from 0 to 4:
  //   Direct: 0 -> 4 = 20.0
  //   Mid:    0 -> 1 -> 4 = 10.0 + 9.0 = 19.0
  //   Best:   0 -> 2 -> 1 -> 3 -> 4 = 2.0 + 1.0 + 2.0 + 1.0 = 6.0
  // Vertex 5 is unreachable.
  g.addEdge(0, 1, 10.0);
  g.addEdge(0, 2, 2.0);
  g.addEdge(0, 4, 20.0);
  g.addEdge(2, 1, 1.0);
  g.addEdge(1, 3, 2.0);
  g.addEdge(1, 4, 9.0);
  g.addEdge(2, 3, 8.0);
  g.addEdge(3, 4, 1.0);

  let res = g.dijkstra(0);
  let inf: f64 = 1.0 / 0.0;
  if (res.dist.len != 6 || res.parent.len != 6) return 1;
  if (!approxEq(res.dist.get(0), 0.0, 1e-12)) return 2;
  if (!approxEq(res.dist.get(1), 3.0, 1e-12)) return 3;
  if (!approxEq(res.dist.get(2), 2.0, 1e-12)) return 4;
  if (!approxEq(res.dist.get(3), 5.0, 1e-12)) return 5;
  if (!approxEq(res.dist.get(4), 6.0, 1e-12)) return 6;
  if (res.dist.get(5) != inf) return 7;

  // Parent reconstruction for 0 -> 2 -> 1 -> 3 -> 4.
  if (res.parent.get(0) != -1) return 10;
  if (res.parent.get(4) != 3) return 11;
  if (res.parent.get(3) != 1) return 12;
  if (res.parent.get(1) != 2) return 13;
  if (res.parent.get(2) != 0) return 14;
  if (res.parent.get(5) != -1) return 15;
  return 0;
}

export function test_topological_sort_dag_and_cycle(): i32 {
  arenaInit(32);
  let n: isize = 6;
  let dag = new WeightedGraph(n);
  // Edges: 5->2, 5->0, 4->0, 4->1, 2->3, 3->1
  let us = new Vector<isize>(8);
  let vs = new Vector<isize>(8);
  us.push(5); vs.push(2);
  us.push(5); vs.push(0);
  us.push(4); vs.push(0);
  us.push(4); vs.push(1);
  us.push(2); vs.push(3);
  us.push(3); vs.push(1);
  for (let i: isize = 0; i < us.len; i += 1) {
    dag.addEdge(us.get(i), vs.get(i), 1.0);
  }

  let res = dag.topologicalSort();
  if (res.hasCycle) return 1;
  if (res.order.len != n) return 2;

  let pos = new Vector<isize>(n);
  for (let i: isize = 0; i < n; i += 1) {
    pos.push(-1);
  }
  for (let i: isize = 0; i < res.order.len; i += 1) {
    let v = res.order.get(i);
    if (v < 0 || v >= n || pos.get(v) != -1) return 3;
    pos.set(v, i);
  }
  for (let i: isize = 0; i < us.len; i += 1) {
    if (pos.get(us.get(i)) >= pos.get(vs.get(i))) return 4;
  }

  // Cyclic graph: 0 -> 1 -> 2 -> 0, with tail 2 -> 3.
  let cyc = new WeightedGraph(4);
  cyc.addEdge(0, 1, 1.0);
  cyc.addEdge(1, 2, 1.0);
  cyc.addEdge(2, 0, 1.0);
  cyc.addEdge(2, 3, 1.0);
  let cres = cyc.topologicalSort();
  if (!cres.hasCycle) return 10;
  if (cres.order.len >= 4) return 11;
  return 0;
}

export function test_tarjan_scc_three_components(): i32 {
  arenaInit(32);
  let n: isize = 6;
  let g = new WeightedGraph(n);
  // 3 SCCs:
  //   A = {0, 1, 2} (3-cycle: 0->1->2->0)
  //   B = {3, 4}    (2-cycle: 3->4->3)
  //   C = {5}       (singleton)
  // Condensation DAG edges: A -> B (2->3) and B -> C (4->5).
  g.addEdge(0, 1, 1.0);
  g.addEdge(1, 2, 1.0);
  g.addEdge(2, 0, 1.0);
  g.addEdge(2, 3, 1.0);
  g.addEdge(3, 4, 1.0);
  g.addEdge(4, 3, 1.0);
  g.addEdge(4, 5, 1.0);

  let res = g.tarjanScc();
  if (res.compCount != 3) return 1;
  if (res.compId.len != n) return 2;

  let cA = res.compId.get(0);
  let cB = res.compId.get(3);
  let cC = res.compId.get(5);
  // All IDs in [0, compCount).
  for (let v: isize = 0; v < n; v += 1) {
    let cid = res.compId.get(v);
    if (cid < 0 || cid >= res.compCount) return 3;
  }
  // Exact component grouping.
  if (res.compId.get(1) != cA || res.compId.get(2) != cA) return 4;
  if (res.compId.get(4) != cB) return 5;
  if (cA == cB || cA == cC || cB == cC) return 6;

  // Condensation DAG ordering (Tarjan emits sink SCC first: compId[u] >= compId[v]).
  for (let u: isize = 0; u < n; u += 1) {
    let uAdj = g.adj.get(u);
    for (let i: isize = 0; i < uAdj.len; i += 1) {
      let v = uAdj.get(i).to;
      if (res.compId.get(u) < res.compId.get(v)) return 7;
    }
  }
  return 0;
}

export function test_kruskal_mst_connected_and_disconnected(): i32 {
  arenaInit(32);
  // Connected 5-vertex graph; optimal MST edges:
  //   (0,1)=1.0, (1,2)=2.0, (2,4)=3.0, (0,3)=4.0 => totalWeight=10.0, edgeCount=4.
  let g = new WeightedGraph(5);
  g.addUndirectedEdge(0, 1, 1.0);
  g.addUndirectedEdge(1, 2, 2.0);
  g.addUndirectedEdge(0, 2, 5.0);
  g.addUndirectedEdge(0, 3, 4.0);
  g.addUndirectedEdge(1, 3, 6.0);
  g.addUndirectedEdge(2, 4, 3.0);
  g.addUndirectedEdge(3, 4, 7.0);
  g.addUndirectedEdge(0, 0, 0.5); // self-loop ignored

  let mst = g.kruskalMst();
  if (!mst.connected) return 1;
  if (mst.edgeCount != 4) return 2;
  if (!approxEq(mst.totalWeight, 10.0, 1e-12)) return 3;

  // Disconnected 5-vertex graph: two components {0,1,2} and {3,4}.
  let disc = new WeightedGraph(5);
  disc.addUndirectedEdge(0, 1, 1.5);
  disc.addUndirectedEdge(1, 2, 2.5);
  disc.addUndirectedEdge(0, 2, 9.0);
  disc.addUndirectedEdge(3, 4, 3.0);

  let dmst = disc.kruskalMst();
  if (dmst.connected) return 10;
  if (dmst.edgeCount != 3) return 11;
  if (!approxEq(dmst.totalWeight, 7.0, 1e-12)) return 12;
  return 0;
}
