// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Router } from "express";
import { Router as createRouter } from "express";
import type { LibraryDatabase } from "../../database.js";
import { requireAuth } from "../../middleware/auth-middleware.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import type { ScholarlyWorkRecord } from "../../services/openalex.js";
import { publicErrorMessage } from "../../util/http-error.js";
import { AUTH_SECURITY } from "../openapi/schemas.js";
import {
  lookupLocalWork,
  mapDbRowToWork,
  resolveUrnToWork,
  safeJsonParse,
  SCHOLARLY_WORK_SCHEMA,
} from "./reference-helpers.js";

/**
 * Mounts authenticated personal reference library and collection management routes.
 */
export function createLibraryAndCollectionsRouter(database: LibraryDatabase): Router {
  const router = createRouter();

  /**
   * GET /api/v1/references/library
   * Lists the authenticated user's personal reference library items with full work metadata from `openalex.db`.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/references",
      path: "/library",
      summary: "List personal reference library items",
      tags: ["references"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      query: {
        type: "object",
        properties: {
          collection_id: { type: "string", description: "Filter by collection ID." },
          collectionId: { type: "string", description: "Alias for collection_id." },
          status: { type: "string", description: "Filter by reading status." },
          favorite: { type: "string", description: "Filter to favorites ('true' or '1')." },
          q: { type: "string", description: "Text filter across title, URN, authors, notes, and tags." },
        },
      } as const,
      responses: {
        200: {
          description: "Personal reference library items",
          schema: {
            type: "object",
            properties: {
              items: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    id: { type: "number", required: true },
                    workId: { type: "number", required: true },
                    collectionId: { type: "number", required: true, nullable: true },
                    collectionName: { type: "string", required: true, nullable: true },
                    collectionColor: { type: "string", required: true, nullable: true },
                    readingStatus: { type: "string", required: true },
                    rating: { type: "number", required: true, nullable: true },
                    isFavorite: { type: "boolean", required: true },
                    notes: { type: "string", required: true },
                    tags: { type: "array", required: true, items: { type: "string" } },
                    customCitationKey: { type: "string", required: true, nullable: true },
                    localPdfUrl: { type: "string", required: true, nullable: true },
                    addedAt: { type: "string", nullable: true },
                    updatedAt: { type: "string", nullable: true },
                    work: { ...SCHOLARLY_WORK_SCHEMA, required: true },
                  },
                },
              },
              totalCount: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, query, res, send }) => {
      try {
        const userId = req.user!.id;
        const collectionIdRaw = query.collection_id ?? query.collectionId;
        const collectionId = collectionIdRaw ? Number(collectionIdRaw) : null;
        const status = String(query.status || "").trim();
        const favoriteOnly = query.favorite === "true" || query.favorite === "1";
        const q = String(query.q || "")
          .trim()
          .toLowerCase();

        const pairedRows = database.references.listUserLibraryItemsWithWorks({
          userId,
          collectionId,
          status,
          favoriteOnly,
        });

        const items: Array<{
          id: number;
          workId: number;
          collectionId: number | null;
          collectionName: string | null;
          collectionColor: string | null;
          readingStatus: string;
          rating: number | null;
          isFavorite: boolean;
          notes: string;
          tags: string[];
          customCitationKey: string | null;
          localPdfUrl: string | null;
          addedAt: string | null | undefined;
          updatedAt: string | null | undefined;
          work: ReturnType<typeof mapDbRowToWork>;
        }> = [];

        for (const { item: r, work: workRow } of pairedRows) {
          const work = mapDbRowToWork(workRow);
          if (r.user_local_pdf_url && !work.localPdfUrl) {
            work.localPdfUrl = r.user_local_pdf_url;
          }
          if (q) {
            const hay = [
              work.title,
              work.urn,
              work.authors.map((a) => a.name).join(" "),
              r.notes || "",
              r.tags_json || "",
            ]
              .join(" ")
              .toLowerCase();
            if (!hay.includes(q)) continue;
          }
          items.push({
            id: Number(r.lib_id),
            workId: Number(r.work_id),
            collectionId: r.collection_id ? Number(r.collection_id) : null,
            collectionName: r.collection_name || null,
            collectionColor: r.collection_color || null,
            readingStatus: r.reading_status || "to_read",
            rating: r.rating ? Number(r.rating) : null,
            isFavorite: Boolean(r.is_favorite),
            notes: r.notes || "",
            tags: safeJsonParse<string[]>(r.tags_json, []),
            customCitationKey: r.custom_citation_key || null,
            localPdfUrl: r.user_local_pdf_url || work.localPdfUrl || null,
            addedAt: r.added_at,
            updatedAt: r.lib_updated_at,
            work,
          });
        }

        send(200, { items, totalCount: items.length });
      } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to fetch reference library") });
      }
    },
  );

  /**
   * POST /api/v1/references/library
   * Saves a work (by `urn` or `workId`) into the user's personal reference library.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/references",
      path: "/library",
      summary: "Save a scholarly work to personal reference library",
      tags: ["references"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      body: {
        type: "object",
        properties: {
          urn: { type: "string" },
          workId: { type: "number" },
          collectionId: { type: "number", nullable: true },
          readingStatus: { type: "string", enum: ["to_read", "reading", "read", "archived"] as const },
          rating: { type: "number", nullable: true },
          isFavorite: { type: "boolean" },
          notes: { type: "string" },
          tags: { type: "array", items: { type: "string" } },
          customCitationKey: { type: "string", nullable: true },
          localPdfUrl: { type: "string", nullable: true },
        },
      } as const,
      responses: {
        201: {
          description: "Saved reference library item",
          schema: {
            type: "object",
            properties: {
              item: {
                type: "object",
                required: true,
                properties: {
                  id: { type: "number", required: true },
                  workId: { type: "number", required: true },
                  collectionId: { type: "number", required: true, nullable: true },
                  readingStatus: { type: "string", required: true, nullable: true },
                  rating: { type: "number", required: true, nullable: true },
                  isFavorite: { type: "boolean", required: true },
                  notes: { type: "string", required: true },
                  tags: { type: "array", required: true, items: { type: "string" } },
                  customCitationKey: { type: "string", required: true, nullable: true },
                  localPdfUrl: { type: "string", required: true, nullable: true },
                  addedAt: { type: "string", nullable: true },
                  updatedAt: { type: "string", nullable: true },
                  work: { ...SCHOLARLY_WORK_SCHEMA, required: true },
                },
              },
            },
          } as const,
        },
      },
    },
    async ({ req, body, res, send }) => {
      try {
        const userId = req.user!.id;
        const {
          urn,
          workId,
          collectionId = null,
          readingStatus = "to_read",
          rating = null,
          isFavorite = false,
          notes = "",
          tags = [],
          customCitationKey = null,
          localPdfUrl = null,
        } = body || {};

        let resolvedWork: ScholarlyWorkRecord | null = null;
        if (workId) {
          resolvedWork = lookupLocalWork(database, String(workId));
        }
        if (!resolvedWork && urn) {
          resolvedWork = await resolveUrnToWork(database, String(urn));
        }
        if (!resolvedWork || !resolvedWork.id) {
          res.status(404).json({ error: "Could not resolve scholarly work to save" });
          return;
        }

        const itemRow = database.references.upsertLibraryItem({
          userId,
          workId: resolvedWork.id,
          collectionId: collectionId ? Number(collectionId) : null,
          readingStatus: String(readingStatus),
          rating: rating ? Number(rating) : null,
          isFavorite: Boolean(isFavorite),
          notes: String(notes || ""),
          tagsJson: JSON.stringify(Array.isArray(tags) ? tags : []),
          customCitationKey: customCitationKey || null,
          localPdfUrl: localPdfUrl || null,
        });
        if (!itemRow) {
          res.status(500).json({ error: "Failed to retrieve saved library item" });
          return;
        }

        send(201, {
          item: {
            id: Number(itemRow.id),
            workId: resolvedWork.id,
            collectionId: itemRow.collection_id ? Number(itemRow.collection_id) : null,
            readingStatus: itemRow.reading_status ?? null,
            rating: itemRow.rating ? Number(itemRow.rating) : null,
            isFavorite: Boolean(itemRow.is_favorite),
            notes: itemRow.notes || "",
            tags: safeJsonParse<string[]>(itemRow.tags_json, []),
            customCitationKey: itemRow.custom_citation_key || null,
            localPdfUrl: itemRow.local_pdf_url || resolvedWork.localPdfUrl || null,
            addedAt: itemRow.added_at,
            updatedAt: itemRow.updated_at,
            work: resolvedWork,
          },
        });
      } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to save item to reference library") });
      }
    },
  );

  /**
   * PATCH /api/v1/references/library/:id
   * Updates reading status, collection, rating, favorite, notes, tags, or localPdfUrl on a saved library item.
   */
  registerTypedRoute(
    router,
    {
      method: "patch",
      mountPath: "/api/v1/references",
      path: "/library/:id",
      summary: "Update a personal reference library item",
      tags: ["references"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      body: {
        type: "object",
        properties: {
          collectionId: { type: "number", nullable: true },
          readingStatus: { type: "string", enum: ["to_read", "reading", "read", "archived"] as const },
          rating: { type: "number", nullable: true },
          isFavorite: { type: "boolean" },
          notes: { type: "string" },
          tags: { type: "array", items: { type: "string" } },
          customCitationKey: { type: "string", nullable: true },
          localPdfUrl: { type: "string", nullable: true },
        },
      } as const,
      responses: {
        200: {
          description: "Updated reference library item",
          schema: {
            type: "object",
            properties: {
              item: {
                type: "object",
                required: true,
                properties: {
                  id: { type: "number", required: true },
                  workId: { type: "number", required: true },
                  collectionId: { type: "number", required: true, nullable: true },
                  readingStatus: { type: "string", required: true, nullable: true },
                  rating: { type: "number", required: true, nullable: true },
                  isFavorite: { type: "boolean", required: true },
                  notes: { type: "string", required: true },
                  tags: { type: "array", required: true, items: { type: "string" } },
                  customCitationKey: { type: "string", required: true, nullable: true },
                  localPdfUrl: { type: "string", required: true, nullable: true },
                  addedAt: { type: "string", nullable: true },
                  updatedAt: { type: "string", nullable: true },
                  work: SCHOLARLY_WORK_SCHEMA,
                },
              },
            },
          } as const,
        },
      },
    },
    ({ req, params, body, res, send }) => {
      try {
        const userId = req.user!.id;
        const itemId = Number(params.id);
        const existing = database.references.getLibraryItemByIdAndUser(itemId, userId);
        if (!existing) {
          res.status(404).json({ error: "Reference library item not found" });
          return;
        }

        const nextCollectionId =
          body?.collectionId !== undefined
            ? body.collectionId
              ? Number(body.collectionId)
              : null
            : existing.collection_id;
        const nextStatus = body?.readingStatus !== undefined ? String(body.readingStatus) : existing.reading_status;
        const nextRating =
          body?.rating !== undefined ? (body.rating !== null ? Number(body.rating) : null) : existing.rating;
        const nextFavorite = body?.isFavorite !== undefined ? (body.isFavorite ? 1 : 0) : existing.is_favorite;
        const nextNotes = body?.notes !== undefined ? String(body.notes) : existing.notes;
        const nextTags =
          body?.tags !== undefined && Array.isArray(body.tags) ? JSON.stringify(body.tags) : existing.tags_json;
        const nextCiteKey =
          body?.customCitationKey !== undefined ? body.customCitationKey || null : existing.custom_citation_key;
        const nextLocalPdf = body?.localPdfUrl !== undefined ? body.localPdfUrl || null : existing.local_pdf_url;

        const { updated, workRow } = database.references.updateLibraryItem({
          itemId,
          userId,
          workId: existing.work_id,
          collectionId: nextCollectionId,
          readingStatus: nextStatus,
          rating: nextRating,
          isFavorite: nextFavorite,
          notes: nextNotes,
          tagsJson: nextTags,
          customCitationKey: nextCiteKey,
          localPdfUrl: nextLocalPdf,
        });
        if (!updated) {
          res.status(404).json({ error: "Reference library item not found after update" });
          return;
        }

        send(200, {
          item: {
            id: Number(updated.id),
            workId: Number(updated.work_id),
            collectionId: updated.collection_id ? Number(updated.collection_id) : null,
            readingStatus: updated.reading_status ?? null,
            rating: updated.rating ? Number(updated.rating) : null,
            isFavorite: Boolean(updated.is_favorite),
            notes: updated.notes || "",
            tags: safeJsonParse<string[]>(updated.tags_json, []),
            customCitationKey: updated.custom_citation_key || null,
            localPdfUrl: updated.local_pdf_url || null,
            addedAt: updated.added_at,
            updatedAt: updated.updated_at,
            work: workRow ? mapDbRowToWork(workRow) : undefined,
          },
        });
      } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to update reference library item") });
      }
    },
  );

  /**
   * DELETE /api/v1/references/library/:id
   */
  registerTypedRoute(
    router,
    {
      method: "delete",
      mountPath: "/api/v1/references",
      path: "/library/:id",
      summary: "Remove an item from personal reference library",
      tags: ["references"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Deleted reference library item",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              deletedId: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      try {
        const userId = req.user!.id;
        const itemId = Number(params.id);
        if (!database.references.deleteLibraryItem(itemId, userId)) {
          res.status(404).json({ error: "Reference library item not found" });
          return;
        }
        send(200, { success: true, deletedId: itemId });
      } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to remove item from library") });
      }
    },
  );

  /**
   * GET /api/v1/references/collections
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/references",
      path: "/collections",
      summary: "List user reference collections",
      tags: ["references"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      responses: {
        200: {
          description: "User reference collections",
          schema: {
            type: "object",
            properties: {
              collections: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    id: { type: "number", required: true },
                    name: { type: "string", required: true },
                    slug: { type: "string", required: true },
                    description: { type: "string", required: true, nullable: true },
                    color: { type: "string", required: true },
                    icon: { type: "string", required: true },
                    isPublic: { type: "boolean", required: true },
                    parentId: { type: "number", required: true, nullable: true },
                    itemCount: { type: "number", required: true },
                    createdAt: { type: "string", nullable: true },
                    updatedAt: { type: "string", nullable: true },
                  },
                },
              },
            },
          } as const,
        },
      },
    },
    ({ req, res, send }) => {
      try {
        const userId = req.user!.id;
        const rows = database.references.listUserCollections(userId);

        send(200, {
          collections: rows.map((r) => ({
            id: Number(r.id),
            name: r.name,
            slug: r.slug,
            description: r.description || null,
            color: r.color || "#1d9bf0",
            icon: r.icon || "folder",
            isPublic: Boolean(r.is_public),
            parentId: r.parent_id ? Number(r.parent_id) : null,
            itemCount: Number(r.item_count || 0),
            createdAt: r.created_at,
            updatedAt: r.updated_at,
          })),
        });
      } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to list reference collections") });
      }
    },
  );

  /**
   * POST /api/v1/references/collections
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/references",
      path: "/collections",
      summary: "Create a user reference collection",
      tags: ["references"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      body: {
        type: "object",
        properties: {
          name: { type: "string", required: true },
          slug: { type: "string" },
          description: { type: "string", nullable: true },
          color: { type: "string" },
          icon: { type: "string" },
          isPublic: { type: "boolean" },
        },
      } as const,
      responses: {
        201: {
          description: "Created reference collection",
          schema: {
            type: "object",
            properties: {
              collection: {
                type: "object",
                required: true,
                properties: {
                  id: { type: "number", required: true },
                  name: { type: "string", required: true },
                  slug: { type: "string", required: true },
                  description: { type: "string", required: true, nullable: true },
                  color: { type: "string", nullable: true },
                  icon: { type: "string", nullable: true },
                  isPublic: { type: "boolean", required: true },
                  itemCount: { type: "number", required: true },
                  createdAt: { type: "string", nullable: true },
                  updatedAt: { type: "string", nullable: true },
                },
              },
            },
          } as const,
        },
      },
    },
    ({ req, body, res, send }) => {
      try {
        const userId = req.user!.id;
        const name = String(body?.name || "").trim();
        if (!name) {
          res.status(400).json({ error: "Collection name is required" });
          return;
        }
        const slug =
          String(body?.slug || name)
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-+|-+$/g, "") || `col-${Date.now()}`;
        const description = body?.description ? String(body.description) : null;
        const color = body?.color ? String(body.color) : "#1d9bf0";
        const icon = body?.icon ? String(body.icon) : "folder";
        const isPublic = body?.isPublic ? 1 : 0;

        const row = database.references.upsertUserCollection({
          userId,
          name,
          slug,
          description,
          color,
          icon,
          isPublic: Boolean(isPublic),
        });
        if (!row) {
          res.status(500).json({ error: "Failed to retrieve created collection" });
          return;
        }

        send(201, {
          collection: {
            id: Number(row.id),
            name: row.name,
            slug: row.slug,
            description: row.description || null,
            color: row.color,
            icon: row.icon,
            isPublic: Boolean(row.is_public),
            itemCount: 0,
            createdAt: row.created_at,
            updatedAt: row.updated_at,
          },
        });
      } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to create reference collection") });
      }
    },
  );

  /**
   * DELETE /api/v1/references/collections/:id
   */
  registerTypedRoute(
    router,
    {
      method: "delete",
      mountPath: "/api/v1/references",
      path: "/collections/:id",
      summary: "Delete a user reference collection",
      tags: ["references"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Deleted reference collection",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              deletedId: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      try {
        const userId = req.user!.id;
        const colId = Number(params.id);
        if (!database.references.deleteUserCollection(colId, userId)) {
          res.status(404).json({ error: "Collection not found" });
          return;
        }
        send(200, { success: true, deletedId: colId });
      } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to delete collection") });
      }
    },
  );

  return router;
}
