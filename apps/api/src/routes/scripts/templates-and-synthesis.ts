// SPDX-License-Identifier: AGPL-3.0-or-later

import express, { type Router } from "express";
import type { LibraryDatabase } from "../../database.js";
import { optionalAuth } from "../../middleware/auth-middleware.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import { resolveComputeActor } from "../../services/compute-job-lifecycle.js";
import { BUILTIN_STUDY_DEFINITIONS } from "../../services/studies/study-catalog.js";
import {
  findCompatibleModels,
  getLinkedPackageStudies,
  inspectModelicaSourceParameters,
  listStudyTemplates,
  previewStudyInstance,
  resolveStudyTemplate,
} from "../../services/studies/study-execution-service.js";
import {
  inferStudyStandard,
  parseStandardStudyDocument,
  standardExtension,
} from "../../services/studies/study-standards.js";
import type { StudyCategory, StudyKind, StudyStandardFormat } from "../../services/studies/study-types.js";
import { logger } from "../../util/logger.js";
import { AUTH_SECURITY } from "../openapi/schemas.js";
import {
  buildStudyRequestFromBody,
  formatTemplateResponseItem,
  isMissingNumericTemplateId,
  slugifyStudyName,
} from "./script-helpers.js";

const STUDY_FACETS_SCHEMA = {
  type: "object",
  properties: {
    bySource: { type: "object", required: true, properties: {}, additionalProperties: { type: "number" } },
    byStandard: { type: "object", required: true, properties: {}, additionalProperties: { type: "number" } },
    byKind: { type: "object", required: true, properties: {}, additionalProperties: { type: "number" } },
    byCategory: { type: "object", required: true, properties: {}, additionalProperties: { type: "number" } },
    byDomain: { type: "object", required: true, properties: {}, additionalProperties: { type: "number" } },
    byTarget: { type: "object", required: true, properties: {}, additionalProperties: { type: "number" } },
  },
} as const;

/**
 * Sub-router for study template discovery, authoring, linked package studies,
 * compatible model search, source inspection, and study instance synthesis.
 */
export function createTemplatesAndSynthesisRouter(db: LibraryDatabase): Router {
  const router = express.Router();

  // ── 1. Study & Script Templates Gallery (SharePoint-Style Faceted Search) ──
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/jobs",
      path: "/templates",
      summary: "List study and script templates with faceted filtering",
      tags: ["jobs"],
      query: {
        type: "object",
        properties: {
          q: { type: "string" },
          sourceType: { type: "string" },
          standardFormat: { type: "string" },
          kind: { type: "string" },
          category: { type: "string" },
          domain: { type: "string" },
          target: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Matching study templates and facet counts",
          schema: {
            type: "object",
            properties: {
              templates: {
                type: "array",
                required: true,
                items: { type: "object", properties: {}, additionalProperties: true },
              },
              studyDefinitions: {
                type: "array",
                required: true,
                items: { type: "object", properties: {}, additionalProperties: true },
              },
              facets: { ...STUDY_FACETS_SCHEMA, required: true },
            },
          } as const,
        },
      },
    },
    ({ query, res, send }) => {
      try {
        const filters = {
          q: query.q,
          sourceType: query.sourceType,
          standardFormat: query.standardFormat,
          kind: query.kind,
          category: query.category,
          domain: query.domain,
          target: query.target,
        };

        const { templates: studyDefs, facets } = listStudyTemplates(db, filters);
        const templates = studyDefs.map((sd, idx) => formatTemplateResponseItem(sd, idx + 1));

        send(200, {
          templates: templates as unknown as Array<Record<string, unknown>>,
          studyDefinitions: studyDefs as unknown as Array<Record<string, unknown>>,
          facets,
        });
      } catch (error) {
        logger.error("Error fetching study templates", { error });
        res.status(500).json({ error: "Failed to fetch templates" });
      }
    },
  );

  // ── 2. Author / Publish / Fork a Custom Study Template (.sedml, .ssv, .dakota) ──
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/jobs",
      path: "/templates",
      summary: "Create or publish a custom study template",
      tags: ["jobs"],
      security: AUTH_SECURITY,
      middleware: [optionalAuth, express.json()],
      body: {
        type: "object",
        properties: {
          name: { type: "string" },
          slug: { type: "string" },
          description: { type: "string" },
          kind: { type: "string" },
          category: { type: "string" },
          standardFormat: { type: "string" },
          rawStandardContent: { type: "string" },
          filename: { type: "string" },
          packageName: { type: "string" },
          packageVersion: { type: "string" },
          tags: { type: "array", items: { type: "string" } },
          modelContract: { type: "object", properties: {}, additionalProperties: true },
          inputs: { type: "array", items: { type: "object", properties: {}, additionalProperties: true } },
          presets: { type: "array", items: { type: "object", properties: {}, additionalProperties: true } },
          execution: { type: "object", properties: {}, additionalProperties: true },
          outputs: { type: "object", properties: {}, additionalProperties: true },
        },
        additionalProperties: true,
      } as const,
      responses: {
        201: {
          description: "Created study template",
          schema: {
            type: "object",
            properties: {
              id: { type: "number", required: true },
              slug: { type: "string", required: true },
              template: {
                type: "object",
                required: true,
                properties: {
                  id: { type: "number", required: true },
                  name: { type: "string", required: true },
                  slug: { type: "string", required: true },
                  description: { type: "string", required: true },
                  category: { type: "string", required: true },
                  icon: { type: "string", required: true },
                  config: { type: "string", required: true },
                  studyDefinition: {
                    type: "object",
                    required: true,
                    nullable: true,
                    properties: {},
                    additionalProperties: true,
                  },
                },
              },
              studyDefinition: {
                type: "object",
                required: true,
                nullable: true,
                properties: {},
                additionalProperties: true,
              },
            },
          } as const,
        },
      },
    },
    ({ req, body, res, send }) => {
      try {
        const reqUser = req.user;
        const { isAdmin } = resolveComputeActor(req);
        if (process.env["NODE_ENV"] === "production" && !reqUser) {
          res.status(401).json({ error: "Authentication required to publish study templates." });
          return;
        }
        const rawBody = (body || {}) as Record<string, unknown>;

        // Optional raw standard document (.sedml, .ssv, .dakota) import
        const rawStandardContent =
          typeof rawBody["rawStandardContent"] === "string" ? rawBody["rawStandardContent"].trim() : "";
        const parsedFromStandard: Partial<ReturnType<typeof parseStandardStudyDocument>> = rawStandardContent
          ? parseStandardStudyDocument(
              rawStandardContent,
              String(
                rawBody["filename"] ||
                  `study.${rawBody["standardFormat"] === "ssp-ssv" ? "ssv" : rawBody["standardFormat"] === "dakota" ? "dakota" : "sedml"}`,
              ),
            )
          : {};

        const name = String(rawBody["name"] || parsedFromStandard.name || "").trim();
        if (!name) {
          res.status(400).json({ error: "Study template 'name' is required." });
          return;
        }

        const rawSlug = slugifyStudyName(String(rawBody["slug"] || parsedFromStandard.slug || name));
        const slug = rawSlug || `custom-study-${Date.now()}`;
        if (!isAdmin && BUILTIN_STUDY_DEFINITIONS.some((b) => b.slug === slug)) {
          res.status(403).json({
            error: `Cannot overwrite built-in standard study template '${slug}'. Please choose a distinct slug.`,
          });
          return;
        }
        const description = String(
          rawBody["description"] || parsedFromStandard.description || `Custom engineering study template: ${name}`,
        );
        const kind = String(rawBody["kind"] || parsedFromStandard.kind || "time-course");
        const category = String(rawBody["category"] || parsedFromStandard.category || "simulation");
        const icon = String(rawBody["icon"] || "sliders");
        const packageName = rawBody["packageName"] ? String(rawBody["packageName"]) : null;
        const packageVersion = rawBody["packageVersion"] ? String(rawBody["packageVersion"]) : "1.0.0";
        const sourceType = packageName ? "package" : "community";
        const authorUsername = reqUser?.username || String(rawBody["authorUsername"] || "community-engineer");

        const baseTemplate = BUILTIN_STUDY_DEFINITIONS.find((b) => b.kind === kind) || BUILTIN_STUDY_DEFINITIONS[0]!;

        const stdFormat: StudyStandardFormat =
          (rawBody["standardFormat"] as StudyStandardFormat) ||
          parsedFromStandard.standardFormat ||
          inferStudyStandard({ kind: kind as StudyKind, category: category as StudyCategory });
        const ext = standardExtension(stdFormat);

        const customStudyConfig: Record<string, unknown> = {
          ...baseTemplate,
          ...parsedFromStandard,
          schemaVersion: "1.0.0",
          standardFormat: stdFormat,
          id: `custom.studies.${slug}`,
          slug,
          name,
          version: packageVersion || "1.0.0",
          kind,
          category,
          sourceType,
          packageName,
          packageVersion: packageName ? packageVersion : null,
          targetModel: rawBody["targetModel"] ? String(rawBody["targetModel"]) : null,
          targetArtifact: rawBody["targetArtifact"] ? String(rawBody["targetArtifact"]) : null,
          bundledInRelease: false,
          artifactPath: `studies/${slug}${ext}`,
          authorUsername,
          icon,
          description,
          tags: Array.isArray(rawBody["tags"]) ? rawBody["tags"] : [kind, category, stdFormat, "custom"],
          featured: false,
          starsCount: 1,
          runsCount: 0,
          modelContract: rawBody["modelContract"] || parsedFromStandard.modelContract || baseTemplate.modelContract,
          inputs:
            Array.isArray(rawBody["inputs"]) && rawBody["inputs"].length > 0
              ? rawBody["inputs"]
              : parsedFromStandard.inputs && parsedFromStandard.inputs.length > 0
                ? parsedFromStandard.inputs
                : baseTemplate.inputs,
          presets:
            Array.isArray(rawBody["presets"]) && rawBody["presets"].length > 0
              ? rawBody["presets"]
              : baseTemplate.presets,
          execution: rawBody["execution"] || parsedFromStandard.execution || baseTemplate.execution,
          outputs: rawBody["outputs"] || parsedFromStandard.outputs || baseTemplate.outputs,
        };

        const id = db.createScriptTemplate(name, slug, description, category, icon, customStudyConfig);
        const resolved = resolveStudyTemplate(db, slug);

        send(201, {
          id,
          slug,
          template: {
            id,
            name,
            slug,
            description,
            category,
            icon,
            config: JSON.stringify(customStudyConfig),
            studyDefinition: (resolved ?? null) as unknown as Record<string, unknown> | null,
          },
          studyDefinition: (resolved ?? null) as unknown as Record<string, unknown> | null,
        });
      } catch (error) {
        logger.error("Error creating custom study template", { error });
        res.status(500).json({ error: "Failed to create study template" });
      }
    },
  );

  // ── 2b. Linked Studies, Study Templates, Study Instances & Jobs for a Package or Artifact ──
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/jobs",
      path: "/linked",
      summary: "List studies, templates, and jobs linked to a package or artifact",
      tags: ["jobs"],
      security: AUTH_SECURITY,
      middleware: [optionalAuth],
      query: {
        type: "object",
        properties: {
          package: { type: "string" },
          packageName: { type: "string" },
          version: { type: "string" },
          artifact: { type: "string" },
          model: { type: "string" },
          domain: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Linked study templates and executed jobs",
          schema: {
            type: "object",
            properties: {
              bundledStudies: {
                type: "array",
                required: true,
                items: { type: "object", properties: {}, additionalProperties: true },
              },
              linkedTemplates: {
                type: "array",
                required: true,
                items: { type: "object", properties: {}, additionalProperties: true },
              },
              compatibleTemplates: {
                type: "array",
                required: true,
                items: { type: "object", properties: {}, additionalProperties: true },
              },
              linkedJobs: {
                type: "array",
                required: true,
                items: { type: "object", properties: {}, additionalProperties: true },
              },
            },
          } as const,
        },
      },
    },
    ({ req, query, res, send }) => {
      try {
        const packageName = query.package ?? query.packageName;
        const packageVersion = query.version;
        const targetArtifact = query.artifact;
        const targetModel = query.model;
        const domain = query.domain;

        const actor = resolveComputeActor(req);
        const linked = getLinkedPackageStudies(db, {
          packageName,
          packageVersion,
          targetArtifact,
          targetModel,
          domain,
          userId: actor.userId,
          isAdmin: actor.isAdmin,
        });

        send(
          200,
          linked as unknown as {
            bundledStudies: Array<Record<string, unknown>>;
            linkedTemplates: Array<Record<string, unknown>>;
            compatibleTemplates: Array<Record<string, unknown>>;
            linkedJobs: Array<Record<string, unknown>>;
          },
        );
      } catch (error) {
        logger.error("Error fetching linked package/artifact studies", { error });
        res.status(500).json({ error: "Failed to fetch linked studies" });
      }
    },
  );

  // ── 3. Cross-Package Compatible Model Discovery ──
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/jobs",
      path: "/compatible-models",
      summary: "Discover compatible models for a study template or domain",
      tags: ["jobs"],
      query: {
        type: "object",
        properties: {
          templateSlug: { type: "string" },
          domain: { type: "string" },
          q: { type: "string" },
          limit: { type: "number" },
        },
      } as const,
      responses: {
        200: {
          description: "Compatible models list",
          schema: {
            type: "object",
            properties: {
              models: {
                type: "array",
                required: true,
                items: { type: "object", properties: {}, additionalProperties: true },
              },
            },
          } as const,
        },
      },
    },
    ({ query, res, send }) => {
      try {
        const parsedLimit = query.limit ? Math.min(200, Math.max(1, Math.trunc(query.limit) || 30)) : 30;
        const models = findCompatibleModels(db, {
          templateSlug: query.templateSlug,
          domain: query.domain,
          q: query.q,
          limit: parsedLimit,
        });
        send(200, { models: models as unknown as Array<Record<string, unknown>> });
      } catch (error) {
        logger.error("Error searching compatible models", { error });
        res.status(500).json({ error: "Failed to search compatible models" });
      }
    },
  );

  // ── 4. Live Model Source Parameter & Observable Inspector ──
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/jobs",
      path: "/inspect-model",
      summary: "Inspect Modelica source code for parameters and observables",
      tags: ["jobs"],
      middleware: [express.json()],
      body: {
        type: "object",
        properties: {
          code: { type: "string" },
          modelNameHint: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Extracted model name, parameters, and observables",
          schema: {
            type: "object",
            properties: {
              modelName: { type: "string", required: true },
              parameters: {
                type: "array",
                required: true,
                items: { type: "object", properties: {}, additionalProperties: true },
              },
              observables: {
                type: "array",
                required: true,
                items: { type: "object", properties: {}, additionalProperties: true },
              },
            },
          } as const,
        },
      },
    },
    ({ body, res, send }) => {
      try {
        const code = String(body?.code || "");
        if (!code.trim()) {
          res.status(400).json({ error: "Missing 'code' string to inspect." });
          return;
        }
        const inspected = inspectModelicaSourceParameters(code);
        send(
          200,
          inspected as unknown as {
            modelName: string;
            parameters: Array<Record<string, unknown>>;
            observables: Array<Record<string, unknown>>;
          },
        );
      } catch (error) {
        logger.error("Error inspecting model source", { error });
        res.status(500).json({ error: "Failed to inspect model parameters" });
      }
    },
  );

  // ── 5. Single Study Template Detail (by numeric ID or slug) ──
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/jobs",
      path: "/templates/:id",
      summary: "Get study template details and compatible models",
      tags: ["jobs"],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Study template detail and compatible models",
          schema: {
            type: "object",
            properties: {
              template: { type: "object", required: true, properties: {}, additionalProperties: true },
              studyDefinition: { type: "object", required: true, properties: {}, additionalProperties: true },
              compatibleModels: {
                type: "array",
                required: true,
                items: { type: "object", properties: {}, additionalProperties: true },
              },
            },
          } as const,
        },
      },
    },
    ({ params, res, send }) => {
      try {
        const idOrSlug = params.id;
        if (isMissingNumericTemplateId(db, idOrSlug)) {
          res.status(404).json({ error: "Template not found" });
          return;
        }

        const studyDef = resolveStudyTemplate(db, idOrSlug);
        if (!studyDef) {
          res.status(404).json({ error: "Template not found" });
          return;
        }

        const compatibleModels = findCompatibleModels(db, { templateSlug: studyDef.slug, limit: 25 });
        const template = formatTemplateResponseItem(studyDef, 1);

        send(200, {
          template: template as unknown as Record<string, unknown>,
          studyDefinition: studyDef as unknown as Record<string, unknown>,
          compatibleModels: compatibleModels as unknown as Array<Record<string, unknown>>,
        });
      } catch (error) {
        logger.error("Error fetching template", { error });
        res.status(500).json({ error: "Failed to fetch template" });
      }
    },
  );

  // ── 5b. Live Study Instance Artifact Synthesis (.sedml, .ssv, .dakota) ──
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/jobs",
      path: ["/synthesize", "/templates/:id/synthesize"],
      summary: "Synthesize a concrete standard study instance artifact (.sedml, .ssv, .dakota)",
      tags: ["jobs"],
      security: AUTH_SECURITY,
      middleware: [optionalAuth, express.json()],
      params: {
        type: "object",
        properties: {
          id: { type: "string" },
        },
      } as const,
      body: {
        type: "object",
        properties: {
          templateIdOrSlug: { type: "string" },
          templateSlug: { type: "string" },
          standardFormat: { type: "string" },
          modelId: { type: "string" },
          modelName: { type: "string" },
          modelDomain: { type: "string" },
          dialect: { type: "string" },
          modelCode: { type: "string" },
          packageName: { type: "string", nullable: true },
          packageVersion: { type: "string", nullable: true },
          executionTarget: { type: "string" },
          computeProfile: { type: "string" },
          presetId: { type: "string" },
          inputs: { type: "object", properties: {}, additionalProperties: true },
          studyInputs: { type: "object", properties: {}, additionalProperties: true },
          parameterOverrides: { type: "object", properties: {}, additionalProperties: { type: "number" } },
          observables: { type: "array", items: { type: "string" } },
          saveInstanceToPackage: { type: "string" },
        },
        additionalProperties: true,
      } as const,
      responses: {
        200: {
          description: "Synthesized study instance artifact",
          schema: {
            type: "object",
            properties: {
              studyDefinition: { type: "object", required: true, properties: {}, additionalProperties: true },
              model: { type: "object", required: true, properties: {}, additionalProperties: true },
              studyInstance: { type: "object", required: true, properties: {}, additionalProperties: true },
            },
          } as const,
        },
      },
    },
    ({ params, body, res, send }) => {
      try {
        const rawBody = (body || {}) as Record<string, unknown>;
        const idOrSlug =
          params.id ||
          (rawBody["templateIdOrSlug"] as string | undefined) ||
          (rawBody["templateSlug"] as string | undefined);
        if (!idOrSlug) {
          res.status(400).json({ error: "Missing study template identifier." });
          return;
        }
        const studyDef = resolveStudyTemplate(db, idOrSlug);
        if (!studyDef) {
          res.status(404).json({ error: "Template not found" });
          return;
        }

        const studyReq = buildStudyRequestFromBody(studyDef.slug, rawBody, {
          includeStandardFormat: true,
        });

        const synthesized = previewStudyInstance(db, studyReq);
        send(
          200,
          synthesized as unknown as {
            studyDefinition: Record<string, unknown>;
            model: Record<string, unknown>;
            studyInstance: Record<string, unknown>;
          },
        );
      } catch (error) {
        logger.error("Error synthesizing study instance artifact", { error });
        res.status(500).json({ error: "Failed to synthesize study instance artifact" });
      }
    },
  );

  return router;
}
