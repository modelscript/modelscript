// SPDX-License-Identifier: AGPL-3.0-or-later
// SysML v2 requirement traceability graph builder, coverage checker,
// and digital-thread / W3C PROV-O emission via @modelscript/std/interop/digital-thread.
// Stage-0 compatible (zero generics, zero closures, strict unsafe).
import { alloc } from "@modelscript/std/mem/arena";
import {
  DigitalThreadHypergraph,
  ProvAgentKind,
  ProvenanceGraph,
  ThreadDomain,
  ThreadRelation,
} from "@modelscript/std/interop/digital-thread";
import {
  SysmlEdgeKind,
  SysmlElemKind,
  SysmlModel,
  SysmlTraceReport,
} from "./ast";

function sysmlBuildEdges(model: SysmlModel): i32 {
  let dangling: i32 = 0;
  unsafe {
    for (let i: i32 = 0; i < model.nodeCount; i += 1) {
      let n = model.nodes[i];
      if (n.typeNameId >= 0) {
        let target: i32 = model.findNodeByName(n.typeNameId);
        if (target >= 0) {
          model.addEdge(SysmlEdgeKind.TypedBy as i32, i, target);
        }
      }
      if (n.kind == (SysmlElemKind.Connection as i32)) {
        let src: i32 = model.findNodeByName(n.srcNameId);
        let dst: i32 = model.findNodeByName(n.dstNameId);
        if (src >= 0 && dst >= 0) {
          model.addEdge(SysmlEdgeKind.Connects as i32, src, dst);
        }
      } else if (n.kind == (SysmlElemKind.Satisfy as i32)) {
        let partId: i32 = model.findNodeByName(n.srcNameId);
        let reqId: i32 = model.findNodeByKindAndName(
          SysmlElemKind.RequirementUsage as i32,
          SysmlElemKind.RequirementDef as i32,
          n.dstNameId
        );
        if (reqId < 0) reqId = model.findNodeByName(n.dstNameId);
        if (partId >= 0 && reqId >= 0) {
          model.addEdge(SysmlEdgeKind.Satisfies as i32, partId, reqId);
        } else {
          dangling += 1;
        }
      } else if (n.kind == (SysmlElemKind.Verify as i32)) {
        let verId: i32 = model.findNodeByName(n.srcNameId);
        let reqId: i32 = model.findNodeByKindAndName(
          SysmlElemKind.RequirementUsage as i32,
          SysmlElemKind.RequirementDef as i32,
          n.dstNameId
        );
        if (reqId < 0) reqId = model.findNodeByName(n.dstNameId);
        if (verId >= 0 && reqId >= 0) {
          model.addEdge(SysmlEdgeKind.Verifies as i32, verId, reqId);
        } else {
          dangling += 1;
        }
      } else if (n.kind == (SysmlElemKind.ConstraintUsage as i32) || n.kind == (SysmlElemKind.ConstraintDef as i32)) {
        if (n.parentId >= 0) {
          model.addEdge(SysmlEdgeKind.Constrains as i32, i, n.parentId);
        }
      }
    }
  }
  return dangling;
}

export function sysmlBuildTraceability(model: SysmlModel): SysmlTraceReport {
  let report = new SysmlTraceReport();
  report.danglingRefCount = sysmlBuildEdges(model);
  unsafe {
    let satFlags = alloc((model.nodeCount as usize + 1) * 4) as i32*;
    let verFlags = alloc((model.nodeCount as usize + 1) * 4) as i32*;
    for (let i: i32 = 0; i < model.nodeCount; i += 1) {
      satFlags[i] = 0;
      verFlags[i] = 0;
    }
    for (let e: i32 = 0; e < model.edgeCount; e += 1) {
      let edge = model.edges[e];
      if (edge.kind == (SysmlEdgeKind.Satisfies as i32) && edge.toNode >= 0) {
        satFlags[edge.toNode] = 1;
      } else if (edge.kind == (SysmlEdgeKind.Verifies as i32) && edge.toNode >= 0) {
        verFlags[edge.toNode] = 1;
      }
    }
    for (let i: i32 = 0; i < model.nodeCount; i += 1) {
      let k: i32 = model.nodes[i].kind;
      if (k == (SysmlElemKind.RequirementUsage as i32) || k == (SysmlElemKind.RequirementDef as i32)) {
        report.totalRequirements += 1;
        if (satFlags[i] != 0) report.satisfiedCount += 1;
        else report.unsatisfiedCount += 1;
        if (verFlags[i] != 0) report.verifiedCount += 1;
        else report.unverifiedCount += 1;
      }
    }
    if (report.totalRequirements > 0) {
      report.satisfactionCoverage = (report.satisfiedCount as f64) / (report.totalRequirements as f64);
      report.verificationCoverage = (report.verifiedCount as f64) / (report.totalRequirements as f64);
    }
  }
  return report;
}

export function sysmlIsRequirementSatisfiedBy(model: SysmlModel, reqLit: u8*, partLit: u8*): bool {
  let reqId: i32 = model.findNodeByLit(reqLit);
  let partId: i32 = model.findNodeByLit(partLit);
  if (reqId < 0 || partId < 0) return false;
  unsafe {
    for (let e: i32 = 0; e < model.edgeCount; e += 1) {
      let edge = model.edges[e];
      if (edge.kind == (SysmlEdgeKind.Satisfies as i32) && edge.fromNode == partId && edge.toNode == reqId) {
        return true;
      }
    }
  }
  return false;
}

export function sysmlIsRequirementVerifiedBy(model: SysmlModel, reqLit: u8*, verLit: u8*): bool {
  let reqId: i32 = model.findNodeByLit(reqLit);
  let verId: i32 = model.findNodeByLit(verLit);
  if (reqId < 0 || verId < 0) return false;
  unsafe {
    for (let e: i32 = 0; e < model.edgeCount; e += 1) {
      let edge = model.edges[e];
      if (edge.kind == (SysmlEdgeKind.Verifies as i32) && edge.fromNode == verId && edge.toNode == reqId) {
        return true;
      }
    }
  }
  return false;
}

// Emits SysML v2 requirement satisfaction & verification links into the Digital Thread
// hypergraph and W3C PROV-O provenance graph. Returns the number of links emitted.
export function sysmlEmitDigitalThread(
  model: SysmlModel,
  hg: DigitalThreadHypergraph,
  prov: ProvenanceGraph
): i32 {
  let emitted: i32 = 0;
  unsafe {
    let agentIdx: i32 = prov.addAgent(
      "sysml2-frontend" as usize, 15,
      ProvAgentKind.SoftwareAgent,
      "ModelScript SysML v2 Trace Emitter" as usize, 34
    );

    let entityMap = alloc((model.nodeCount as usize + 1) * 4) as i32*;
    for (let i: i32 = 0; i < model.nodeCount; i += 1) {
      let n = model.nodes[i];
      if (n.nameId < 0) {
        entityMap[i] = -1;
        continue;
      }
      let nPtr: usize = model.pool.getPtr(n.nameId);
      let nLen: i32 = model.pool.getLen(n.nameId);
      if (n.kind == (SysmlElemKind.RequirementDef as i32) || n.kind == (SysmlElemKind.RequirementUsage as i32)) {
        entityMap[i] = prov.addEntity(nPtr, nLen, "Requirement" as usize, 11, nPtr, nLen);
      } else if (n.kind == (SysmlElemKind.PartDef as i32) || n.kind == (SysmlElemKind.PartUsage as i32)) {
        entityMap[i] = prov.addEntity(nPtr, nLen, "SysmlPart" as usize, 9, nPtr, nLen);
      } else if (n.kind == (SysmlElemKind.VerificationDef as i32) || n.kind == (SysmlElemKind.VerificationUsage as i32)) {
        entityMap[i] = prov.addEntity(nPtr, nLen, "VerificationCase" as usize, 16, nPtr, nLen);
      } else {
        entityMap[i] = -1;
      }
    }

    let nextThreadId: i32 = hg.getThreadCount() + 1;
    let usedBox = alloc(4) as i32*;
    let genBox = alloc(4) as i32*;

    for (let e: i32 = 0; e < model.edgeCount; e += 1) {
      let edge = model.edges[e];
      if (edge.kind == (SysmlEdgeKind.Satisfies as i32)) {
        let partNode = model.nodes[edge.fromNode];
        let reqNode = model.nodes[edge.toNode];
        let slot: i32 = hg.createThread(nextThreadId, 0, ThreadRelation.Satisfies as i32);
        nextThreadId += 1;
        let _b1 = hg.bindDomainNode(slot, ThreadDomain.SysML2 as i32, partNode.id);
        let _b2 = hg.bindDomainNode(slot, ThreadDomain.Requirements as i32, reqNode.id);
        let partEnt: i32 = entityMap[edge.fromNode];
        let reqEnt: i32 = entityMap[edge.toNode];
        if (partEnt >= 0 && reqEnt >= 0) {
          usedBox[0] = reqEnt;
          genBox[0] = partEnt;
          let _a = prov.recordActivity(
            "satisfy-link" as usize, 12,
            "Satisfies" as usize, 9,
            agentIdx,
            usedBox, 1,
            genBox, 1
          );
        }
        emitted += 1;
      } else if (edge.kind == (SysmlEdgeKind.Verifies as i32)) {
        let verNode = model.nodes[edge.fromNode];
        let reqNode = model.nodes[edge.toNode];
        let slot: i32 = hg.createThread(nextThreadId, 0, ThreadRelation.Verifies as i32);
        nextThreadId += 1;
        let _b1 = hg.bindDomainNode(slot, ThreadDomain.Verification as i32, verNode.id);
        let _b2 = hg.bindDomainNode(slot, ThreadDomain.Requirements as i32, reqNode.id);
        let verEnt: i32 = entityMap[edge.fromNode];
        let reqEnt: i32 = entityMap[edge.toNode];
        if (verEnt >= 0 && reqEnt >= 0) {
          usedBox[0] = reqEnt;
          genBox[0] = verEnt;
          let _a = prov.recordActivity(
            "verify-link" as usize, 11,
            "Verifies" as usize, 8,
            agentIdx,
            usedBox, 1,
            genBox, 1
          );
        }
        emitted += 1;
      }
    }
  }
  return emitted;
}
