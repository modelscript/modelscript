// SPDX-License-Identifier: AGPL-3.0-or-later

import { typedApiRequest } from "./typed-client";

export type OrgRole = "owner" | "admin" | "maintainer" | "contributor" | "member";

export interface Organization {
  id: number;
  slug: string;
  name: string;
  display_name?: string | null;
  description: string | null;
  website?: string | null;
  billing_email?: string | null;
  avatar_url?: string | null;
  avatarUrl?: string | null;
  role?: OrgRole;
  created_at: string;
}

export interface OrganizationMember {
  user_id: number;
  userId?: number;
  username: string;
  name?: string | null;
  email?: string | null;
  avatar_url?: string | null;
  role: OrgRole;
  created_at: string;
}

interface UpdateOrganizationPayload {
  name?: string;
  display_name?: string;
  description?: string | null;
  website?: string | null;
  billing_email?: string | null;
  avatar_url?: string | null;
  avatarUrl?: string | null;
}

export const getMyOrganizations = async (): Promise<Organization[]> => {
  const data = await typedApiRequest("get", "/api/v1/organizations/my");
  return data.organizations || [];
};

export const createOrganization = async (payload: {
  slug: string;
  name: string;
  description?: string;
}): Promise<Organization> => {
  const data = await typedApiRequest("post", "/api/v1/organizations", { body: payload });
  return data.organization;
};

export const updateOrganization = async (
  orgName: string,
  payload: UpdateOrganizationPayload,
): Promise<Organization> => {
  const data = await typedApiRequest("patch", "/api/v1/organizations/{slug}", {
    params: { slug: orgName },
    body: payload,
  });
  return (data.organization ?? (data as unknown as Organization)) as Organization;
};

export const getOrganizationMembers = async (slug: string): Promise<OrganizationMember[]> => {
  const data = await typedApiRequest("get", "/api/v1/organizations/{slug}/members", { params: { slug } });
  return (data.members || []) as OrganizationMember[];
};

export const addOrganizationMember = async (
  slug: string,
  username: string,
  role: OrgRole = "contributor",
): Promise<void> => {
  await typedApiRequest("post", "/api/v1/organizations/{slug}/members", {
    params: { slug },
    body: { username, role },
  });
};

export const updateOrgMemberRole = async (orgName: string, username: string, role: OrgRole): Promise<void> => {
  await typedApiRequest("patch", "/api/v1/organizations/{slug}/members/{userOrId}", {
    params: { slug: orgName, userOrId: username },
    body: { role },
  });
};

export const removeOrganizationMember = async (slug: string, userId: number): Promise<void> => {
  await typedApiRequest("delete", "/api/v1/organizations/{slug}/members/{userId}", {
    params: { slug, userId: String(userId) },
  });
};
