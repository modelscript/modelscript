// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Request, Router } from "express";
import { Router as createRouter } from "express";
import {
  GraphQLBoolean,
  GraphQLError,
  GraphQLID,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLSchema,
  GraphQLString,
  Kind,
  parse,
  type FragmentDefinitionNode,
  type SelectionSetNode,
  type ValidationRule,
} from "graphql";
import { createHandler } from "graphql-http/lib/use/express";
import type { LibraryDatabase } from "../database.js";
import type { AuthUser } from "../middleware/auth-middleware.js";
import { expensiveReadLimiter } from "../middleware/rate-limiter.js";
import type { SysML2OmgService } from "../services/sysml2-omg-service.js";

const MAX_PAGE_LIMIT = 5000;

export interface Sysml2GraphQLContext extends Record<PropertyKey, unknown> {
  user?: AuthUser | undefined;
  isAdmin: boolean;
  scopedSpaceProjectId?: string | undefined;
  database?: LibraryDatabase | undefined;
  requireAuthForMutations: boolean;
}

const NoIntrospectionRule: ValidationRule = (context) => ({
  Field(node) {
    if (node.name.value === "__schema" || node.name.value === "__type") {
      context.reportError(
        new GraphQLError(`GraphQL introspection is disabled in production (${node.name.value})`, { nodes: node }),
      );
    }
  },
});

function sliceBounded<T>(items: readonly T[], offset?: number | null, limit?: number | null): T[] {
  const safeOffset = typeof offset === "number" && Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0;
  const safeLimit =
    typeof limit === "number" && Number.isFinite(limit)
      ? Math.max(0, Math.min(MAX_PAGE_LIMIT, Math.floor(limit)))
      : MAX_PAGE_LIMIT;
  return items.slice(safeOffset, safeOffset + safeLimit);
}

function getContextOrDefault(context: Sysml2GraphQLContext | undefined): Sysml2GraphQLContext {
  return (
    context ?? {
      user: undefined,
      isAdmin: false,
      requireAuthForMutations: process.env["NODE_ENV"] === "production",
    }
  );
}

function resolveSpaceForProjectId(projectId: string, database?: LibraryDatabase) {
  if (!database || !database.isOpen() || !projectId.startsWith("urn:modelscript:space:")) {
    return undefined;
  }
  const rest = projectId.slice("urn:modelscript:space:".length);
  const colonIdx = rest.indexOf(":");
  if (colonIdx <= 0) return undefined;
  const ns = rest.slice(0, colonIdx);
  const slug = rest.slice(colonIdx + 1);
  if (!ns || !slug) return undefined;
  return database.getSpaceByNamespaceAndSlug(ns, slug) ?? database.getSpaceByNamespaceAndSlug(`@${ns}`, slug);
}

function canReadProject(ctx: Sysml2GraphQLContext, omgService: SysML2OmgService, projectId: string): boolean {
  if (ctx.scopedSpaceProjectId && projectId !== ctx.scopedSpaceProjectId) {
    return false;
  }
  if (ctx.isAdmin) {
    return true;
  }
  const space = resolveSpaceForProjectId(projectId, ctx.database);
  if (space && ctx.database && !ctx.database.canUserViewSpace(space, ctx.user?.id, ctx.isAdmin)) {
    return false;
  }
  if (process.env["NODE_ENV"] === "production") {
    const ownerId = omgService.getProjectOwner(projectId);
    if (ownerId !== undefined && (!ctx.user?.id || ctx.user.id !== ownerId)) {
      return false;
    }
  }
  return true;
}

function assertProjectReadAuthorized(ctx: Sysml2GraphQLContext, omgService: SysML2OmgService, projectId: string): void {
  if (!canReadProject(ctx, omgService, projectId)) {
    throw new GraphQLError("Forbidden: access to project denied", {
      extensions: { code: "FORBIDDEN" },
    });
  }
}

function assertProjectMutationAuthorized(
  ctx: Sysml2GraphQLContext,
  omgService: SysML2OmgService,
  projectId?: string,
): void {
  if (ctx.requireAuthForMutations && !ctx.user) {
    throw new GraphQLError("Authentication required for GraphQL mutations", {
      extensions: { code: "UNAUTHENTICATED" },
    });
  }
  if (!projectId) return;

  if (ctx.scopedSpaceProjectId && projectId !== ctx.scopedSpaceProjectId) {
    throw new GraphQLError("Forbidden: projectId does not match the scoped space", {
      extensions: { code: "FORBIDDEN" },
    });
  }
  if (ctx.isAdmin) return;

  const space = resolveSpaceForProjectId(projectId, ctx.database);
  if (space && ctx.database) {
    if (!ctx.user?.id) {
      throw new GraphQLError("Authentication required for GraphQL mutations", {
        extensions: { code: "UNAUTHENTICATED" },
      });
    }
    if (!ctx.database.canUserWriteSpace(space, ctx.user.id, ctx.isAdmin)) {
      throw new GraphQLError("Forbidden: write access to space required", {
        extensions: { code: "FORBIDDEN" },
      });
    }
  }

  const ownerId = omgService.getProjectOwner(projectId);
  if (ownerId !== undefined && (!ctx.user?.id || ctx.user.id !== ownerId)) {
    throw new GraphQLError("Forbidden: only the project owner or an administrator can modify this project", {
      extensions: { code: "FORBIDDEN" },
    });
  }
}

export function createSysml2GraphQLSchema(omgService: SysML2OmgService): GraphQLSchema {
  const BranchType: GraphQLObjectType = new GraphQLObjectType({
    name: "OmgBranch",
    fields: () => ({
      id: { type: new GraphQLNonNull(GraphQLID), resolve: (b) => b["@id"] },
      type: { type: new GraphQLNonNull(GraphQLString), resolve: (b) => b["@type"] },
      name: { type: new GraphQLNonNull(GraphQLString) },
      headCommitId: { type: GraphQLString },
      created: { type: new GraphQLNonNull(GraphQLString) },
    }),
  });

  const ProjectType: GraphQLObjectType = new GraphQLObjectType({
    name: "OmgProject",
    fields: () => ({
      id: { type: new GraphQLNonNull(GraphQLID), resolve: (p) => p["@id"] },
      type: { type: new GraphQLNonNull(GraphQLString), resolve: (p) => p["@type"] },
      name: { type: new GraphQLNonNull(GraphQLString) },
      description: { type: GraphQLString },
      created: { type: new GraphQLNonNull(GraphQLString) },
      defaultBranch: {
        type: new GraphQLNonNull(BranchType),
        resolve: (p) => ({
          "@id": p.defaultBranch["@id"],
          "@type": "Branch",
          name: p.defaultBranch.name,
          headCommitId: p.defaultBranch.headCommitId,
          created: p.created,
        }),
      },
      branches: {
        type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(BranchType))),
        resolve: (p) => omgService.listBranches(p["@id"]),
      },
      commits: {
        type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(CommitType))),
        args: {
          limit: { type: GraphQLInt },
          offset: { type: GraphQLInt },
        },
        resolve: (p, args: { limit?: number; offset?: number }) => {
          return sliceBounded(omgService.listCommits(p["@id"]), args.offset, args.limit);
        },
      },
    }),
  });

  const ElementType: GraphQLObjectType = new GraphQLObjectType({
    name: "OmgElement",
    fields: () => ({
      id: { type: new GraphQLNonNull(GraphQLID), resolve: (e) => e["@id"] },
      type: { type: new GraphQLNonNull(GraphQLString), resolve: (e) => e["@type"] },
      name: { type: GraphQLString },
      qualifiedName: { type: GraphQLString },
      isAbstract: { type: GraphQLBoolean, resolve: (e) => Boolean(e.isAbstract) },
      sourceUri: { type: GraphQLString },
      documentation: {
        type: new GraphQLList(new GraphQLNonNull(GraphQLString)),
        resolve: (e) => e.documentation || [],
      },
    }),
  });

  const RelationshipType: GraphQLObjectType = new GraphQLObjectType({
    name: "OmgRelationship",
    fields: () => ({
      id: { type: new GraphQLNonNull(GraphQLID), resolve: (r) => r["@id"] },
      type: { type: new GraphQLNonNull(GraphQLString), resolve: (r) => r["@type"] },
      relationshipType: { type: new GraphQLNonNull(GraphQLString) },
      sourceId: { type: GraphQLString, resolve: (r) => r.source?.[0]?.["@id"] },
      targetId: { type: GraphQLString, resolve: (r) => r.target?.[0]?.["@id"] },
    }),
  });

  const CommitDiffType: GraphQLObjectType = new GraphQLObjectType({
    name: "OmgCommitDiff",
    fields: () => ({
      baseCommitId: { type: new GraphQLNonNull(GraphQLString) },
      targetCommitId: { type: new GraphQLNonNull(GraphQLString) },
      addedElements: {
        type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(ElementType))),
        resolve: (d) => d.addedElements || [],
      },
      modifiedElementsCount: {
        type: new GraphQLNonNull(GraphQLInt),
        resolve: (d) => (d.modifiedElements ? d.modifiedElements.length : 0),
      },
      deletedElementsCount: {
        type: new GraphQLNonNull(GraphQLInt),
        resolve: (d) => (d.deletedElements ? d.deletedElements.length : 0),
      },
    }),
  });

  const CommitType: GraphQLObjectType = new GraphQLObjectType({
    name: "OmgCommit",
    fields: () => ({
      id: { type: new GraphQLNonNull(GraphQLID), resolve: (c) => c["@id"] },
      type: { type: new GraphQLNonNull(GraphQLString), resolve: (c) => c["@type"] },
      projectId: { type: new GraphQLNonNull(GraphQLString) },
      description: { type: new GraphQLNonNull(GraphQLString) },
      created: { type: new GraphQLNonNull(GraphQLString) },
      elements: {
        type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(ElementType))),
        args: {
          type: { type: GraphQLString },
          search: { type: GraphQLString },
          limit: { type: GraphQLInt },
          offset: { type: GraphQLInt },
        },
        resolve: (c, args: { type?: string; search?: string; limit?: number; offset?: number }) => {
          const res = omgService.getElements(c.projectId, c["@id"], { type: args.type, name: args.search });
          return sliceBounded(res.elements, args.offset, args.limit);
        },
      },
      relationships: {
        type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(RelationshipType))),
        resolve: (c) =>
          (omgService as unknown as { relationships?: Map<string, unknown[]> }).relationships?.get(c["@id"]) || [],
      },
    }),
  });

  const MergeResultType: GraphQLObjectType = new GraphQLObjectType({
    name: "OmgMergeResult",
    fields: () => ({
      status: { type: new GraphQLNonNull(GraphQLString) },
      hasConflicts: { type: new GraphQLNonNull(GraphQLBoolean) },
      lcaCommitId: { type: GraphQLString },
      sourceBranchId: { type: new GraphQLNonNull(GraphQLString) },
      targetBranchId: { type: new GraphQLNonNull(GraphQLString) },
      mergeCommit: { type: CommitType },
    }),
  });

  const QueryType = new GraphQLObjectType({
    name: "Query",
    fields: {
      projects: {
        type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(ProjectType))),
        resolve: (_root, _args, context: Sysml2GraphQLContext | undefined) => {
          const ctx = getContextOrDefault(context);
          if (ctx.scopedSpaceProjectId) {
            assertProjectReadAuthorized(ctx, omgService, ctx.scopedSpaceProjectId);
            const scoped = omgService.getProject(ctx.scopedSpaceProjectId);
            return scoped ? [scoped] : [];
          }
          return omgService.listProjects().filter((p) => canReadProject(ctx, omgService, p["@id"]));
        },
      },
      project: {
        type: ProjectType,
        args: {
          id: { type: new GraphQLNonNull(GraphQLID) },
        },
        resolve: (_root, args: { id: string }, context: Sysml2GraphQLContext | undefined) => {
          const ctx = getContextOrDefault(context);
          assertProjectReadAuthorized(ctx, omgService, args.id);
          return omgService.getProject(args.id);
        },
      },
      commits: {
        type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(CommitType))),
        args: {
          projectId: { type: new GraphQLNonNull(GraphQLID) },
        },
        resolve: (_root, args: { projectId: string }, context: Sysml2GraphQLContext | undefined) => {
          const ctx = getContextOrDefault(context);
          assertProjectReadAuthorized(ctx, omgService, args.projectId);
          return omgService.listCommits(args.projectId);
        },
      },
      commit: {
        type: CommitType,
        args: {
          projectId: { type: new GraphQLNonNull(GraphQLID) },
          commitId: { type: new GraphQLNonNull(GraphQLID) },
        },
        resolve: (_root, args: { projectId: string; commitId: string }, context: Sysml2GraphQLContext | undefined) => {
          const ctx = getContextOrDefault(context);
          assertProjectReadAuthorized(ctx, omgService, args.projectId);
          return omgService.getCommit(args.projectId, args.commitId);
        },
      },
      element: {
        type: ElementType,
        args: {
          projectId: { type: new GraphQLNonNull(GraphQLID) },
          commitId: { type: new GraphQLNonNull(GraphQLID) },
          elementId: { type: new GraphQLNonNull(GraphQLID) },
        },
        resolve: (
          _root,
          args: { projectId: string; commitId: string; elementId: string },
          context: Sysml2GraphQLContext | undefined,
        ) => {
          const ctx = getContextOrDefault(context);
          assertProjectReadAuthorized(ctx, omgService, args.projectId);
          return omgService.getElementById(args.projectId, args.commitId, args.elementId);
        },
      },
      diff: {
        type: CommitDiffType,
        args: {
          projectId: { type: new GraphQLNonNull(GraphQLID) },
          baseCommitId: { type: new GraphQLNonNull(GraphQLID) },
          targetCommitId: { type: new GraphQLNonNull(GraphQLID) },
        },
        resolve: (
          _root,
          args: { projectId: string; baseCommitId: string; targetCommitId: string },
          context: Sysml2GraphQLContext | undefined,
        ) => {
          const ctx = getContextOrDefault(context);
          assertProjectReadAuthorized(ctx, omgService, args.projectId);
          return omgService.diffCommits(args.projectId, args.baseCommitId, args.targetCommitId);
        },
      },
    },
  });

  const MutationType = new GraphQLObjectType({
    name: "Mutation",
    fields: {
      createProject: {
        type: new GraphQLNonNull(ProjectType),
        args: {
          name: { type: new GraphQLNonNull(GraphQLString) },
          description: { type: GraphQLString },
        },
        resolve: (_root, args: { name: string; description?: string }, context: Sysml2GraphQLContext | undefined) => {
          const ctx = getContextOrDefault(context);
          if (ctx.scopedSpaceProjectId) {
            throw new GraphQLError("Forbidden: cannot create projects from a space-scoped GraphQL endpoint", {
              extensions: { code: "FORBIDDEN" },
            });
          }
          assertProjectMutationAuthorized(ctx, omgService);
          const created = omgService.createProject(args.name, args.description);
          if (ctx.user?.id) {
            omgService.setProjectOwner(created["@id"], ctx.user.id);
          }
          return created;
        },
      },
      ingestModel: {
        type: new GraphQLNonNull(CommitType),
        args: {
          projectId: { type: new GraphQLNonNull(GraphQLID) },
          sourceText: { type: new GraphQLNonNull(GraphQLString) },
          message: { type: GraphQLString },
          branch: { type: GraphQLString },
        },
        resolve: async (
          _root,
          args: { projectId: string; sourceText: string; message?: string; branch?: string },
          context: Sysml2GraphQLContext | undefined,
        ) => {
          const ctx = getContextOrDefault(context);
          assertProjectMutationAuthorized(ctx, omgService, args.projectId);
          return omgService.ingestSysML2(
            args.projectId,
            args.message || "GraphQL Model Ingest",
            args.sourceText,
            undefined,
            args.branch,
          );
        },
      },
      mergeBranches: {
        type: new GraphQLNonNull(MergeResultType),
        args: {
          projectId: { type: new GraphQLNonNull(GraphQLID) },
          sourceBranchId: { type: new GraphQLNonNull(GraphQLID) },
          targetBranchId: { type: new GraphQLNonNull(GraphQLID) },
        },
        resolve: (
          _root,
          args: { projectId: string; sourceBranchId: string; targetBranchId: string },
          context: Sysml2GraphQLContext | undefined,
        ) => {
          const ctx = getContextOrDefault(context);
          assertProjectMutationAuthorized(ctx, omgService, args.projectId);
          return omgService.mergeBranches(args.projectId, args.sourceBranchId, args.targetBranchId);
        },
      },
    },
  });

  return new GraphQLSchema({
    query: QueryType,
    mutation: MutationType,
  });
}

function validateAstLimits(
  rawQuery: string,
  maxDepth: number,
  maxAliases: number,
  maxSelections: number,
): string | null {
  try {
    const doc = parse(rawQuery);
    const fragments = new Map<string, FragmentDefinitionNode>();
    for (const def of doc.definitions) {
      if (def.kind === Kind.FRAGMENT_DEFINITION) {
        fragments.set(def.name.value, def);
      }
    }

    let aliasCount = 0;
    let totalSelections = 0;
    let hasCycle = false;

    const measureSelectionDepth = (
      selSet: SelectionSetNode | undefined,
      currentDepth: number,
      visitedFragments: Set<string>,
    ): number => {
      if (!selSet) return currentDepth;
      let deepest = currentDepth;
      for (const sel of selSet.selections) {
        totalSelections++;
        if (sel.kind === Kind.FIELD) {
          if (sel.alias) aliasCount++;
          const d = measureSelectionDepth(sel.selectionSet, currentDepth + 1, visitedFragments);
          if (d > deepest) deepest = d;
        } else if (sel.kind === Kind.INLINE_FRAGMENT) {
          const d = measureSelectionDepth(sel.selectionSet, currentDepth + 1, visitedFragments);
          if (d > deepest) deepest = d;
        } else if (sel.kind === Kind.FRAGMENT_SPREAD) {
          const fragName = sel.name.value;
          if (visitedFragments.has(fragName)) {
            hasCycle = true;
            return maxDepth + 1;
          }
          const fragDef = fragments.get(fragName);
          if (fragDef) {
            const nextVisited = new Set(visitedFragments);
            nextVisited.add(fragName);
            const d = measureSelectionDepth(fragDef.selectionSet, currentDepth + 1, nextVisited);
            if (d > deepest) deepest = d;
          }
        }
      }
      return deepest;
    };

    for (const def of doc.definitions) {
      if (def.kind === Kind.OPERATION_DEFINITION) {
        const astDepth = measureSelectionDepth(def.selectionSet, 0, new Set());
        if (hasCycle) {
          return "GraphQL query contains cyclic fragment spreads";
        }
        if (astDepth > maxDepth) {
          return `GraphQL query exceeds maximum nesting depth of ${maxDepth}`;
        }
      }
    }

    if (aliasCount > maxAliases || totalSelections > maxSelections) {
      return "GraphQL query exceeds maximum allowed field alias or selection complexity";
    }
  } catch {
    // Syntax errors are handled by graphql-http
  }
  return null;
}

export function sysml2GraphQLRouter(
  omgService: SysML2OmgService,
  options?: { requireAuthForMutations?: boolean | undefined },
): Router {
  const router = createRouter();
  const schema = createSysml2GraphQLSchema(omgService);
  const handler = createHandler<Sysml2GraphQLContext>({
    schema,
    validationRules: (_req, _args, specifiedRules) =>
      process.env["NODE_ENV"] === "production" ? [...specifiedRules, NoIntrospectionRule] : specifiedRules,
    context: (req) => {
      const rawReq = ((req as unknown as { raw?: Request }).raw ?? (req as unknown as Request)) as Request & {
        spaceProjectId?: string | undefined;
      };
      const user = rawReq.user;
      const isAdmin = Boolean(
        user && (user.role === "admin" || user.accountType === "admin" || user.account_type === "admin"),
      );
      const database = rawReq.database ?? (rawReq.app?.locals?.["database"] as LibraryDatabase | undefined);
      const requireAuthForMutations = options?.requireAuthForMutations ?? process.env["NODE_ENV"] === "production";
      return {
        user,
        isAdmin,
        scopedSpaceProjectId: rawReq.spaceProjectId,
        database,
        requireAuthForMutations,
      };
    },
  });
  const MAX_QUERY_BYTES = 32 * 1024;
  const MAX_DEPTH = 12;
  const MAX_ALIASES = 30;
  const MAX_SELECTIONS = 250;

  router.use("/", expensiveReadLimiter);

  router.use("/", (req, res, next) => {
    const rawQuery =
      typeof req.body?.query === "string"
        ? req.body.query
        : typeof req.query["query"] === "string"
          ? req.query["query"]
          : typeof req.body === "string"
            ? req.body
            : "";

    if (Buffer.byteLength(rawQuery, "utf8") > MAX_QUERY_BYTES) {
      res.status(413).json({ errors: [{ message: `GraphQL query exceeds maximum size of ${MAX_QUERY_BYTES} bytes` }] });
      return;
    }

    if (rawQuery) {
      const limitErr = validateAstLimits(rawQuery, MAX_DEPTH, MAX_ALIASES, MAX_SELECTIONS);
      if (limitErr) {
        res.status(400).json({ errors: [{ message: limitErr }] });
        return;
      }
    }

    next();
  });

  router.use("/", handler);
  return router;
}
