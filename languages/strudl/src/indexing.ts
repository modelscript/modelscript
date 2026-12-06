// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/strudl — Declarative UnifiedWorkspace Indexing.
 *
 * Indexes MIT ICES STRUDL / GT STRUDL structural analysis decks (.strudl, .gti)
 * and content containing both `STRUDL` and `JOINT COORDINATES` into UnifiedWorkspace.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parseStrudl } from "./parser/index.js";

export const strudlIndexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const lower = uri.toLowerCase();
    if (lower.endsWith(".strudl") || lower.endsWith(".gti")) {
      return true;
    }
    if (!text) return false;
    return /\bSTRUDL\b/i.test(text) && /\bJOINT\s+COORDINATES\b/i.test(text);
  },

  indexFile(ctx: DslIndexFileContext): void {
    const program = parseStrudl(ctx.text, ctx.uri);
    ctx.setParsedModel(program);

    const rootName = program.projectId || program.title;
    const rootId = ctx.addSymbol(
      rootName,
      "Package",
      null,
      0,
      ctx.text.length,
      {
        title: program.title,
        structureType: program.structureType?.geometry ?? "UNSPECIFIED",
        jointCount: program.joints.length,
        memberCount: program.members.length,
      },
      {
        ruleName: "Program",
        namePath: rootName,
      },
    );

    for (const joint of program.joints) {
      ctx.addSymbol(
        `Joint ${joint.id}`,
        "Class",
        rootId,
        joint.span.startOffset,
        joint.span.endOffset,
        {
          id: joint.id,
          x: joint.x,
          y: joint.y,
          z: joint.z,
          isSupport: joint.isSupport,
        },
        {
          ruleName: "JointSectionHeader",
          namePath: `${rootName}.Joint_${joint.id}`,
        },
      );
    }

    for (const member of program.members) {
      ctx.addSymbol(
        `Member ${member.id}`,
        "Property",
        rootId,
        member.span.startOffset,
        member.span.endOffset,
        {
          id: member.id,
          startJoint: member.startJoint,
          endJoint: member.endJoint,
        },
        {
          ruleName: "MemberSectionHeader",
          namePath: `${rootName}.Member_${member.id}`,
        },
      );
    }

    for (const constant of program.constants) {
      ctx.addSymbol(
        constant.name,
        "Constant",
        rootId,
        constant.span.startOffset,
        constant.span.endOffset,
        {
          value: constant.value,
          target: constant.target,
        },
        {
          ruleName: "ConstantsHeader",
          namePath: `${rootName}.${constant.name}`,
        },
      );
    }

    for (const loading of program.loadings) {
      ctx.addSymbol(
        `Loading ${loading.id}`,
        "Function",
        rootId,
        loading.span.startOffset,
        loading.span.endOffset,
        {
          id: loading.id,
          title: loading.title ?? "",
          jointLoadCount: loading.jointLoads.length,
          memberLoadCount: loading.memberLoads.length,
        },
        {
          ruleName: "LoadingStmt",
          namePath: `${rootName}.Loading_${loading.id}`,
        },
      );
    }
  },
};
