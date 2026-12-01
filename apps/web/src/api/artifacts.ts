// SPDX-License-Identifier: AGPL-3.0-or-later

import { api } from "./client";
import { typedApiRequest, type TypedApiOptions } from "./typed-client";

function splitPackageName(name: string): { scope: string; name: string } | null {
  if (name.startsWith("@") && name.includes("/")) {
    const slashIdx = name.indexOf("/");
    return {
      scope: name.slice(0, slashIdx),
      name: name.slice(slashIdx + 1),
    };
  }
  return null;
}

export interface ArtifactViewDescriptor {
  viewer: string; // 'fmu-simulator' | 'dataset-table' | ...
  label: string;
  icon: string;
  config: Record<string, unknown>;
}

export interface ArtifactViewerInfo {
  id: number;
  type: string;
  path: string;
  displayName: string;
  metadata: Record<string, unknown>;
  viewer: ArtifactViewDescriptor | null;
}

/**
 * Fetch enriched artifact metadata for a package version.
 * Returns artifacts with viewer configurations (if a handler is registered).
 */
export const getArtifactViewers = async (name: string, version: string): Promise<ArtifactViewerInfo[]> => {
  try {
    const scoped = splitPackageName(name);
    const data = scoped
      ? await typedApiRequest("get", "/api/v1/packages/{scope}/{name}/{version}/artifacts", {
          params: { scope: scoped.scope, name: scoped.name, version },
        })
      : await typedApiRequest("get", "/api/v1/packages/{name}/{version}/artifacts", {
          params: { scope: "", name, version },
        });
    return data?.artifacts || [];
  } catch {
    return [];
  }
};

export interface ArtifactViewRecord {
  id: number | string;
  view_type: string;
  artifact_type?: string | undefined;
  view_config?: Record<string, unknown> | string | undefined;
  config?: Record<string, unknown> | string | undefined;
  title?: string | null | undefined;
  description?: string | null | undefined;
  thumbnail_url?: string | null | undefined;
  author_id?: number | undefined;
  user_id?: number | undefined;
  parent_artifact_id?: number | string | null | undefined;
  created_at?: string | undefined;
  updated_at?: string | undefined;
  artifact?: ArtifactViewRecord | undefined;
  [key: string]: unknown;
}

interface StorageUploadResponse {
  url: string;
  path?: string | undefined;
  key?: string | undefined;
  filename?: string | undefined;
  mimeType?: string | undefined;
  size?: number | undefined;
  hash?: string | undefined;
  [key: string]: unknown;
}

export const createArtifactView = async (artifactData: Record<string, unknown>): Promise<ArtifactViewRecord> => {
  const data = await typedApiRequest("post", "/api/v1/social/artifact-views", {
    body: artifactData as TypedApiOptions<"/api/v1/social/artifact-views", "post">["body"],
  });
  return data as unknown as ArtifactViewRecord;
};

/** Update an artifact view you own (e.g. after customizing it in the attach wizard). */
export const updateArtifactView = async (
  id: string | number,
  patch: { view_config: Record<string, unknown> | string; artifact_type?: string; title?: string },
): Promise<ArtifactViewRecord> => {
  const data = await typedApiRequest("put", "/api/v1/social/artifact-views/{id}", {
    params: { id: String(id) },
    body: {
      ...patch,
      view_config: typeof patch.view_config === "string" ? patch.view_config : JSON.stringify(patch.view_config),
    } as unknown as TypedApiOptions<"/api/v1/social/artifact-views/{id}", "put">["body"],
  });
  return data as unknown as ArtifactViewRecord;
};

interface ArtifactViewSummary {
  id: number | string;
  view_type: string;
  title?: string | null;
  thumbnail_url?: string | null;
  created_at?: string;
}

/** The caller's own artifact views (metadata only), optionally filtered by view type. */
export const listMyArtifactViews = async (options?: {
  types?: string[];
  limit?: number;
}): Promise<ArtifactViewSummary[]> => {
  const data = await typedApiRequest("get", "/api/v1/social/artifact-views", {
    query: {
      types: options?.types?.join(","),
      limit: options?.limit,
    },
  });
  return (data?.items ?? []) as ArtifactViewSummary[];
};

export const getArtifactView = async (id: string | number, embedToken?: string | null): Promise<ArtifactViewRecord> => {
  const data = await typedApiRequest("get", "/api/v1/social/artifact-views/{id}", {
    params: { id: String(id) },
    ...(embedToken ? { query: { embed_token: embedToken } } : {}),
  });
  return data as unknown as ArtifactViewRecord;
};

export const createModelScriptShortLink = async (payload: {
  code: string;
  dialect?: string;
  title?: string;
  view?: string;
}): Promise<{ id: string; embedUrl: string; dialect: string; title: string | null; view: string }> => {
  return typedApiRequest("post", "/api/v1/editor-snippets", {
    body: payload,
  });
};

export const uploadArtifactThumbnail = async (
  id: string | number,
  dataUrl: string,
): Promise<{ success: boolean; thumbnailUrl: string }> => {
  return typedApiRequest("put", "/api/v1/social/artifact-views/{id}/thumbnail", {
    params: { id: String(id) },
    body: { dataUrl },
  });
};

export const uploadStorageFile = async (formData: FormData): Promise<StorageUploadResponse> => {
  const { data } = await api.post("/storage/upload", formData);
  return data;
};

// ── Solutions & Engineering Apps API ───────────────────────────────

export interface Solution {
  id: number;
  user_id: number;
  repo_id?: number | null;
  slug: string;
  name: string;
  description?: string | null;
  category?: string;
  icon?: string;
  supported_formats: string[];
  is_public: number;
  created_at: string;
  updated_at: string;
  author_username: string;
  author_display_name?: string | null;
  author_avatar_url?: string | null;
  latest_version?: string | null;
  bundle_url?: string | null;
  tauri_windows_url?: string | null;
  tauri_linux_url?: string | null;
  tauri_darwin_url?: string | null;
}

export interface SolutionRelease {
  id: number;
  solution_id: number;
  version: string;
  changelog?: string | null;
  bundle_url: string;
  tauri_windows_url?: string | null;
  tauri_linux_url?: string | null;
  tauri_darwin_url?: string | null;
  manifest?: Record<string, unknown> | null;
  created_at: string;
}

export const getUserSolutions = async (username: string): Promise<{ solutions: Solution[] }> => {
  const data = await typedApiRequest("get", "/api/v1/users/{username}/solutions", {
    params: { username },
  });
  return {
    solutions: (data.solutions ?? []).map((s) => ({
      ...s,
      author_username: s.author_username ?? username,
    })),
  };
};

export const getSolution = async (
  author: string,
  slug: string,
): Promise<{ solution: Solution; release: SolutionRelease | null }> => {
  const data = await typedApiRequest("get", "/api/v1/solutions/{author}/{slug}", {
    params: { author, slug },
  });
  return data as unknown as { solution: Solution; release: SolutionRelease | null };
};

export const getPublicSolutions = async (): Promise<{ solutions: Solution[] }> => {
  const data = await typedApiRequest("get", "/api/v1/solutions");
  return data as unknown as { solutions: Solution[] };
};
