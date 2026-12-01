// SPDX-License-Identifier: AGPL-3.0-or-later

import { api } from "./client";
import { typedApiRequest, type TypedApiOptions } from "./typed-client";

export interface UserAboutData {
  username: string;
  displayName: string;
  avatarUrl?: string | null;
  accountType: string;
  createdAt: string;
  joinedAt: string;
  basedIn: {
    countryCode: string | null;
    countryName: string | null;
    regionCode?: string | null;
    lastUpdated?: string | null;
  } | null;
  usernameChanges: {
    count: number;
    lastChangedAt: string | null;
    history: {
      oldUsername: string;
      newUsername: string;
      changedAt: string;
    }[];
  };
  isVerified?: boolean;
  signing_verified?: boolean;
  isBlocked?: boolean;
  isBlockedBy?: boolean;
}

export const getUserAbout = async (username: string): Promise<UserAboutData> => {
  const data = await typedApiRequest("get", "/api/v1/users/{username}/about", {
    params: { username },
  });
  return data as unknown as UserAboutData;
};

export interface SocialMutationResponse {
  success?: boolean | undefined;
  message?: string | undefined;
  following?: boolean | undefined;
  blocked?: boolean | undefined;
  muted?: boolean | undefined;
  follower_count?: number | undefined;
  following_count?: number | undefined;
  [key: string]: unknown;
}

export interface SocialUserRecord {
  id: number | string;
  username: string;
  display_name?: string | null | undefined;
  bio?: string | null | undefined;
  email?: string | null | undefined;
  avatar_url?: string | null | undefined;
  banner_url?: string | null | undefined;
  account_type?: string | undefined;
  location?: string | null | undefined;
  website?: string | null | undefined;
  affiliation?: string | null | undefined;
  orcid?: string | null | undefined;
  is_verified?: boolean | number | undefined;
  signing_verified?: boolean | number | undefined;
  is_following?: boolean | undefined;
  is_followed_by?: boolean | undefined;
  is_blocked?: boolean | undefined;
  is_muted?: boolean | undefined;
  follower_count?: number | undefined;
  followers_count?: number | undefined;
  following_count?: number | undefined;
  post_count?: number | undefined;
  posts_count?: number | undefined;
  created_at?: string | undefined;
  [key: string]: unknown;
}

export interface SocialPostRecord {
  id: number | string;
  id_str?: string | undefined;
  author_id?: number | undefined;
  user_id?: number | undefined;
  username: string;
  display_name?: string | null | undefined;
  avatar_url?: string | null | undefined;
  account_type?: string | undefined;
  signing_verified?: boolean | number | undefined;
  content: string;
  title?: string | null | undefined;
  artifact_id?: number | string | null | undefined;
  artifact_view_id?: number | string | null | undefined;
  reply_to_id?: number | string | null | undefined;
  repost_of_id?: number | string | null | undefined;
  quote_of_id?: number | string | null | undefined;
  created_at: string;
  updated_at?: string | undefined;
  like_count?: number | undefined;
  likes_count?: number | undefined;
  reply_count?: number | undefined;
  replies_count?: number | undefined;
  repost_count?: number | undefined;
  reposts_count?: number | undefined;
  quote_count?: number | undefined;
  view_count?: number | undefined;
  liked?: boolean | undefined;
  is_liked?: boolean | undefined;
  reposted?: boolean | undefined;
  is_reposted?: boolean | undefined;
  bookmarked?: boolean | undefined;
  is_bookmarked?: boolean | undefined;
  metadata?: Record<string, unknown> | null | undefined;
  [key: string]: unknown;
}

export interface SocialPostRevisionRecord {
  id?: number | string | undefined;
  rev?: number | undefined;
  revision?: number | undefined;
  content: string;
  title?: string | null | undefined;
  edit_reason?: string | null | undefined;
  created_at: string;
  [key: string]: unknown;
}

export interface SocialNotificationRecord {
  id: number | string;
  type: string;
  category?: string | undefined;
  read?: boolean | number | undefined;
  is_read?: boolean | number | undefined;
  archived?: boolean | number | undefined;
  starred?: boolean | number | undefined;
  actor_username?: string | undefined;
  actor_display_name?: string | undefined;
  actor_avatar_url?: string | null | undefined;
  post_id?: number | string | null | undefined;
  message?: string | undefined;
  created_at: string;
  metadata?: Record<string, unknown> | string | null | undefined;
  [key: string]: unknown;
}

export interface SocialFeedRecord {
  id: number | string;
  name?: string | undefined;
  title?: string | undefined;
  url: string;
  description?: string | null | undefined;
  subscribed?: boolean | undefined;
  subscriber_count?: number | undefined;
  [key: string]: unknown;
}

export interface SocialTopicRecord {
  tag?: string | undefined;
  topic?: string | undefined;
  name?: string | undefined;
  count?: number | undefined;
  post_count?: number | undefined;
  posts_count?: number | undefined;
  [key: string]: unknown;
}

export interface SocialRepoRecord {
  id: number | string;
  name: string;
  namespace?: string | undefined;
  project?: string | undefined;
  provider?: string | undefined;
  description?: string | null | undefined;
  avatar_url?: string | null | undefined;
  default_branch?: string | undefined;
  is_private?: boolean | number | undefined;
  star_count?: number | undefined;
  stars_count?: number | undefined;
  stargazers_count?: number | undefined;
  fork_count?: number | undefined;
  created_at?: string | undefined;
  updated_at?: string | undefined;
  [key: string]: unknown;
}

export interface RepoWebhookRecord {
  id: number;
  url: string;
  events?: string[] | string | undefined;
  active?: boolean | number | undefined;
  secret?: string | undefined;
  created_at?: string | undefined;
  [key: string]: unknown;
}

export interface SearchCompletionItem {
  id?: string | number | undefined;
  type?: string | undefined;
  label?: string | undefined;
  value?: string | undefined;
  username?: string | undefined;
  display_name?: string | undefined;
  name?: string | undefined;
  tag?: string | undefined;
  [key: string]: unknown;
}

export const getUserProfile = async (
  username: string,
): Promise<SocialUserRecord & { user?: SocialUserRecord | undefined }> => {
  const data = await typedApiRequest("get", "/api/v1/users/{username}", {
    params: { username },
  });
  return data as unknown as SocialUserRecord & { user?: SocialUserRecord | undefined };
};

export const followUser = async (username: string): Promise<SocialMutationResponse> => {
  return typedApiRequest("post", "/api/v1/users/{username}/follow", {
    params: { username },
  });
};

export const unfollowUser = async (username: string): Promise<SocialMutationResponse> => {
  return typedApiRequest("delete", "/api/v1/users/{username}/follow", {
    params: { username },
  });
};

export const blockUser = async (username: string): Promise<SocialMutationResponse> => {
  return typedApiRequest("post", "/api/v1/users/{username}/block", {
    params: { username },
  });
};

export const unblockUser = async (username: string, userId?: number): Promise<SocialMutationResponse> => {
  return typedApiRequest("delete", "/api/v1/users/{username}/block", {
    params: { username },
    ...(userId !== undefined ? { query: { userId: String(userId) } } : {}),
  });
};

export const muteUser = async (username: string): Promise<SocialMutationResponse> => {
  return typedApiRequest("post", "/api/v1/users/{username}/mute", {
    params: { username },
  });
};

export const unmuteUser = async (username: string, userId?: number): Promise<SocialMutationResponse> => {
  return typedApiRequest("delete", "/api/v1/users/{username}/mute", {
    params: { username },
    ...(userId !== undefined ? { query: { userId: String(userId) } } : {}),
  });
};

const notifyAdminReportCreated = () => {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("modelscript:admin-overview-update"));
  }
};

export const reportUser = async (
  username: string,
  reason?: string,
  details?: string,
): Promise<SocialMutationResponse> => {
  const data = await typedApiRequest("post", "/api/v1/users/{username}/report", {
    params: { username },
    body: {
      reason,
      ...(details !== undefined ? { details } : {}),
    } as TypedApiOptions<"/api/v1/users/{username}/report", "post">["body"],
  });
  notifyAdminReportCreated();
  return data;
};

export const reportPost = async (
  postId: string | number,
  reason: string,
  details?: string,
  forwardFederatedFlag?: boolean,
): Promise<{
  success: boolean;
  reportId: number;
  status: string;
  federatedFlagQueued?: boolean | undefined;
  message?: string | undefined;
}> => {
  const data = await typedApiRequest("post", "/api/v1/social/posts/{id}/report", {
    params: { id: String(postId) },
    body: {
      reason,
      ...(details !== undefined ? { details } : {}),
      ...(forwardFederatedFlag !== undefined ? { forwardFederatedFlag } : {}),
    },
  });
  notifyAdminReportCreated();
  return data;
};

export const reportResource = async (
  targetType: "package" | "repo" | "post" | "user",
  targetResourceId: string,
  reason: string,
  details?: string,
): Promise<{ success: boolean; reportId: number; status: string; targetType: string }> => {
  const data = await typedApiRequest("post", "/api/v1/social/reports", {
    body: {
      targetType,
      targetResourceId,
      reason,
      ...(details !== undefined ? { details } : {}),
    },
  });
  notifyAdminReportCreated();
  return data;
};

export const submitModerationAppeal = async (
  reason: string,
  details?: string,
  postId?: number,
): Promise<{ success: boolean; appealId: number; reportId: number; status: string; message?: string | undefined }> => {
  const data = await typedApiRequest("post", "/api/v1/users/me/appeals", {
    body: {
      reason,
      ...(details !== undefined ? { details } : {}),
      ...(postId !== undefined ? { postId } : {}),
    },
  });
  notifyAdminReportCreated();
  return data;
};

export const updateUserProfile = async (
  profileData: Record<string, unknown>,
): Promise<{ user?: SocialUserRecord | undefined; [key: string]: unknown }> => {
  return typedApiRequest("put", "/api/v1/users/me", {
    body: profileData as TypedApiOptions<"/api/v1/users/me", "put">["body"],
  });
};

export const getUserFollowers = async (username: string): Promise<{ followers: SocialUserRecord[] }> => {
  return typedApiRequest("get", "/api/v1/users/{username}/followers", {
    params: { username },
  });
};

export const getUserFollowing = async (username: string): Promise<{ following: SocialUserRecord[] }> => {
  return typedApiRequest("get", "/api/v1/users/{username}/following", {
    params: { username },
  });
};

export const getUserSuggestions = async (limit = 4): Promise<{ suggestions: SocialUserRecord[] }> => {
  return typedApiRequest("get", "/api/v1/users/suggestions", {
    query: { limit: String(limit) },
  });
};

export const getUserPosts = async (
  username: string,
  type?: "posts" | "replies" | "reposts" | "artifacts" | "articles",
  limit?: number,
): Promise<{ posts: SocialPostRecord[] }> => {
  const query: TypedApiOptions<"/api/v1/social/users/{username}/posts", "get">["query"] = {};
  if (type) query.type = type;
  if (limit !== undefined) query.limit = limit;
  const data = await typedApiRequest("get", "/api/v1/social/users/{username}/posts", {
    params: { username },
    ...(Object.keys(query).length > 0 ? { query } : {}),
  });
  return data as unknown as { posts: SocialPostRecord[] };
};

export const getTimeline = async (options?: {
  following?: boolean | undefined;
  federated?: boolean | undefined;
  sort?: string | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
  artifactType?: string | undefined;
  tag?: string | undefined;
}): Promise<{ posts: SocialPostRecord[] }> => {
  const query: {
    sort?: string;
    limit?: string | number;
    offset?: string | number;
    artifactType?: string;
    tag?: string;
  } = {};
  if (options?.sort) query.sort = options.sort;
  if (options?.limit !== undefined) query.limit = options.limit;
  if (options?.offset !== undefined) query.offset = options.offset;
  if (options?.artifactType) query.artifactType = options.artifactType;
  if (options?.tag) query.tag = options.tag;
  if (options?.federated) {
    const data = await typedApiRequest("get", "/api/v1/social/timeline/federated", {
      ...(Object.keys(query).length > 0 ? { query } : {}),
    });
    return data as unknown as { posts: SocialPostRecord[] };
  }
  if (options?.following) {
    const data = await typedApiRequest("get", "/api/v1/social/timeline/following", {
      ...(Object.keys(query).length > 0 ? { query } : {}),
    });
    return data as unknown as { posts: SocialPostRecord[] };
  }
  const data = await typedApiRequest("get", "/api/v1/social/timeline", {
    ...(Object.keys(query).length > 0 ? { query } : {}),
  });
  return data as unknown as { posts: SocialPostRecord[] };
};

export const getPost = async (id: string | number): Promise<{ post: SocialPostRecord }> => {
  const data = await typedApiRequest("get", "/api/v1/social/posts/{id}", {
    params: { id: String(id) },
  });
  return data as unknown as { post: SocialPostRecord };
};

export const getPostReplies = async (id: string | number): Promise<{ posts: SocialPostRecord[] }> => {
  const data = await typedApiRequest("get", "/api/v1/social/posts/{id}/replies", {
    params: { id: String(id) },
  });
  return data as unknown as { posts: SocialPostRecord[] };
};

export const getPostParents = async (id: string | number): Promise<{ posts: SocialPostRecord[] }> => {
  const data = await typedApiRequest("get", "/api/v1/social/posts/{id}/parents", {
    params: { id: String(id) },
  });
  return data as unknown as { posts: SocialPostRecord[] };
};

export const getPostQuotes = async (
  id: string | number,
): Promise<{ quotes?: SocialPostRecord[] | undefined; posts?: SocialPostRecord[] | undefined }> => {
  const data = await typedApiRequest("get", "/api/v1/social/posts/{id}/quotes", {
    params: { id: String(id) },
  });
  return data as unknown as { quotes?: SocialPostRecord[] | undefined; posts?: SocialPostRecord[] | undefined };
};

export const getPostReposts = async (
  id: string | number,
): Promise<{ reposts?: SocialUserRecord[] | undefined; posts?: SocialPostRecord[] | undefined }> => {
  const data = await typedApiRequest("get", "/api/v1/social/posts/{id}/reposts", {
    params: { id: String(id) },
  });
  return data as unknown as { reposts?: SocialUserRecord[] | undefined; posts?: SocialPostRecord[] | undefined };
};

export const recordPostView = async (
  id: string | number,
): Promise<{ success?: boolean; counted?: boolean } | undefined> => {
  const data = await typedApiRequest("post", "/api/v1/social/posts/{id}/view", {
    params: { id: String(id) },
  }).catch(() => undefined);
  return data;
};

export const getPostAnalytics = async (id: string | number): Promise<Record<string, unknown>> => {
  const data = await typedApiRequest("get", "/api/v1/social/posts/{id}/analytics", {
    params: { id: String(id) },
  });
  return data as unknown as Record<string, unknown>;
};

export const likePost = async (id: string | number): Promise<{ liked: boolean }> => {
  return typedApiRequest("post", "/api/v1/social/posts/{id}/like", {
    params: { id: String(id) },
  });
};

export const repostPost = async (id: string | number): Promise<{ reposted: boolean }> => {
  return typedApiRequest("post", "/api/v1/social/posts/{id}/repost", {
    params: { id: String(id) },
  });
};

export const bookmarkPost = async (id: string | number): Promise<{ bookmarked: boolean }> => {
  return typedApiRequest("post", "/api/v1/social/posts/{id}/bookmark", {
    params: { id: String(id) },
  });
};

export const createPost = async (payload: Record<string, unknown>): Promise<{ post: SocialPostRecord }> => {
  const data = await typedApiRequest("post", "/api/v1/social/posts", {
    body: payload as TypedApiOptions<"/api/v1/social/posts", "post">["body"],
  });
  return data as unknown as { post: SocialPostRecord };
};

export const updatePost = async (
  id: string | number,
  payload: Record<string, unknown>,
): Promise<{ post: SocialPostRecord }> => {
  const data = await typedApiRequest("put", "/api/v1/social/posts/{id}", {
    params: { id: String(id) },
    body: payload as TypedApiOptions<"/api/v1/social/posts/{id}", "put">["body"],
  });
  return data as unknown as { post: SocialPostRecord };
};

export const getPostRevisions = async (
  postId: string | number,
): Promise<{ postId: string; currentRev: number; revisions: SocialPostRevisionRecord[] }> => {
  const data = await typedApiRequest("get", "/api/v1/social/posts/{id}/revisions", {
    params: { id: String(postId) },
  });
  return data as unknown as { postId: string; currentRev: number; revisions: SocialPostRevisionRecord[] };
};

export const getBookmarks = async (): Promise<{ posts: SocialPostRecord[] }> => {
  const data = await typedApiRequest("get", "/api/v1/social/bookmarks");
  return data as unknown as { posts: SocialPostRecord[] };
};

export const getNotifications = async (
  category?: string,
): Promise<{ notifications: SocialNotificationRecord[]; unreadCount?: number | undefined }> => {
  const data = await typedApiRequest("get", "/api/v1/social/notifications", {
    ...(category && category !== "all" ? { query: { category } } : {}),
  });
  return data as unknown as { notifications: SocialNotificationRecord[]; unreadCount?: number | undefined };
};

const NOTIFICATION_CATEGORIES = new Set(["all", "engineering", "packages", "mentions", "system"]);

export const markNotificationsRead = async (
  idOrCategoryOrIds?: string | number | Array<string | number>,
): Promise<void> => {
  let body: Record<string, unknown> | undefined;
  if (Array.isArray(idOrCategoryOrIds)) {
    const cleanIds = Array.from(new Set(idOrCategoryOrIds.filter((v) => v !== undefined && v !== null && v !== "")));
    if (cleanIds.length === 0) return;
    body = {
      ids: cleanIds,
      notification_ids: cleanIds,
    };
  } else if (idOrCategoryOrIds !== undefined && idOrCategoryOrIds !== null && idOrCategoryOrIds !== "") {
    if (typeof idOrCategoryOrIds === "string" && NOTIFICATION_CATEGORIES.has(idOrCategoryOrIds)) {
      body = idOrCategoryOrIds !== "all" ? { category: idOrCategoryOrIds } : undefined;
    } else {
      body = {
        id: idOrCategoryOrIds,
        notification_id: idOrCategoryOrIds,
        notification_ids: [idOrCategoryOrIds],
        ids: [idOrCategoryOrIds],
      };
    }
  }
  await typedApiRequest("post", "/api/v1/social/notifications/read", {
    body: body as TypedApiOptions<"/api/v1/social/notifications/read", "post">["body"],
  });
};

export const triageNotifications = async (options: {
  ids?: Array<string | number> | undefined;
  category?: string | undefined;
  archived?: boolean | undefined;
  starred?: boolean | undefined;
  read?: boolean | undefined;
}): Promise<void> => {
  const cleanIds = options.ids
    ? Array.from(new Set(options.ids.filter((v) => v !== undefined && v !== null && v !== "")))
    : undefined;
  const body = {
    ...(cleanIds && cleanIds.length > 0 ? { ids: cleanIds, notification_ids: cleanIds } : {}),
    ...(options.category && options.category !== "all" ? { category: options.category } : {}),
    ...(typeof options.archived === "boolean" ? { archived: options.archived } : {}),
    ...(typeof options.starred === "boolean" ? { starred: options.starred } : {}),
    ...(typeof options.read === "boolean" ? { read: options.read } : {}),
  };
  await typedApiRequest("post", "/api/v1/social/notifications/triage", {
    body: body as TypedApiOptions<"/api/v1/social/notifications/triage", "post">["body"],
  });
};

export const getFeeds = async (): Promise<{ feeds: SocialFeedRecord[] }> => {
  const data = await typedApiRequest("get", "/api/v1/social/feeds");
  return data as unknown as { feeds: SocialFeedRecord[] };
};

export const subscribeFeed = async (url: string): Promise<SocialMutationResponse> => {
  return typedApiRequest("post", "/api/v1/social/feeds/subscribe", {
    body: { url },
  });
};

export const unsubscribeFeed = async (id: string | number): Promise<SocialMutationResponse> => {
  return typedApiRequest("delete", "/api/v1/social/feeds/{id}/unsubscribe", {
    params: { id: String(id) },
  });
};

export const getTrending = async (limit = 4): Promise<{ topics: SocialTopicRecord[] }> => {
  return typedApiRequest("get", "/api/v1/social/trending", {
    query: { limit: String(limit) },
  });
};

export const getExplore = async (options?: {
  limit?: number | undefined;
  offset?: number | undefined;
  artifactType?: string | undefined;
  tag?: string | undefined;
}): Promise<{ posts: SocialPostRecord[] }> => {
  const query: TypedApiOptions<"/api/v1/social/explore", "get">["query"] = {};
  if (options?.limit !== undefined) query.limit = String(options.limit);
  if (options?.offset !== undefined) query.offset = String(options.offset);
  if (options?.artifactType) query.artifactType = options.artifactType;
  if (options?.tag) query.tag = options.tag;
  const data = await typedApiRequest("get", "/api/v1/social/explore", {
    ...(Object.keys(query).length > 0 ? { query } : {}),
  });
  return data as unknown as { posts: SocialPostRecord[] };
};

export const getTopicPosts = async (
  topic: string,
  options?: {
    limit?: number | undefined;
    offset?: number | undefined;
    artifactType?: string | undefined;
    sort?: "recent" | "top" | undefined;
  },
): Promise<{ posts: SocialPostRecord[] }> => {
  const query: TypedApiOptions<"/api/v1/social/topics/{concept}/posts", "get">["query"] = {};
  if (options?.limit !== undefined) query.limit = options.limit;
  if (options?.offset !== undefined) query.offset = options.offset;
  if (options?.artifactType) query.artifactType = options.artifactType;
  if (options?.sort) query.sort = options.sort;
  const data = await typedApiRequest("get", "/api/v1/social/topics/{concept}/posts", {
    params: { concept: topic },
    ...(Object.keys(query).length > 0 ? { query } : {}),
  });
  return data as unknown as { posts: SocialPostRecord[] };
};

export const getRelatedTopics = async (topic: string, limit = 8): Promise<{ topics: SocialTopicRecord[] }> => {
  const data = await typedApiRequest("get", "/api/v1/social/topics/{concept}/related", {
    params: { concept: topic },
    query: { limit },
  });
  return data as unknown as { topics: SocialTopicRecord[] };
};

export const getRepos = async (username?: string): Promise<{ repos: SocialRepoRecord[] }> => {
  if (username) {
    try {
      const data = await typedApiRequest("get", "/api/v1/users/{username}/repos", {
        params: { username },
      });
      return data as unknown as { repos: SocialRepoRecord[] };
    } catch {
      const data = await typedApiRequest("get", "/api/v1/repos", {
        query: { username },
      });
      return data as unknown as { repos: SocialRepoRecord[] };
    }
  }
  const data = await typedApiRequest("get", "/api/v1/repos");
  return data as unknown as { repos: SocialRepoRecord[] };
};

export const getPopularRepos = async (limit?: number): Promise<{ repos: SocialRepoRecord[] }> => {
  const data = await typedApiRequest("get", "/api/v1/repos/popular", {
    ...(limit ? { query: { limit: String(limit) } } : {}),
  });
  return data as unknown as { repos: SocialRepoRecord[] };
};

export const createRepo = async (
  repoData: Record<string, unknown>,
): Promise<{ repo?: SocialRepoRecord | undefined; [key: string]: unknown }> => {
  const data = await typedApiRequest("post", "/api/v1/repos", {
    body: repoData as TypedApiOptions<"/api/v1/repos", "post">["body"],
  });
  return data as unknown as { repo?: SocialRepoRecord | undefined; [key: string]: unknown };
};

export const updateRepo = async (
  id: string | number,
  updates: Record<string, unknown>,
): Promise<{ repo?: SocialRepoRecord | undefined; [key: string]: unknown }> => {
  const { data } = await api.put(`/repos/${encodeURIComponent(String(id))}`, updates);
  return data;
};

export const deleteRepo = async (id: string | number): Promise<SocialMutationResponse> => {
  return typedApiRequest("delete", "/api/v1/repos/{id}", {
    params: { id: String(id) },
  });
};

export const getRepoWebhooks = async (id: string | number): Promise<{ webhooks: RepoWebhookRecord[] }> => {
  const data = await typedApiRequest("get", "/api/v1/repos/{id}/webhooks", {
    params: { id: String(id) },
  });
  return data as unknown as { webhooks: RepoWebhookRecord[] };
};

export const createRepoWebhook = async (
  id: string | number,
  payload: Record<string, unknown>,
): Promise<{ webhook?: RepoWebhookRecord | undefined; [key: string]: unknown }> => {
  const data = await typedApiRequest("post", "/api/v1/repos/{id}/webhooks", {
    params: { id: String(id) },
    body: payload as TypedApiOptions<"/api/v1/repos/{id}/webhooks", "post">["body"],
  });
  return data as unknown as { webhook?: RepoWebhookRecord | undefined; [key: string]: unknown };
};

export const deleteRepoWebhook = async (
  repoId: string | number,
  webhookId: number,
): Promise<SocialMutationResponse> => {
  return typedApiRequest("delete", "/api/v1/repos/{id}/webhooks/{webhookId}", {
    params: { id: String(repoId), webhookId: String(webhookId) },
  });
};

export const getSearchCompletions = async (
  query: string,
  limit = 6,
): Promise<{
  suggestions?: SearchCompletionItem[] | undefined;
  completions?: SearchCompletionItem[] | undefined;
  posts?: SocialPostRecord[] | undefined;
}> => {
  const data = await typedApiRequest("get", "/api/v1/search/completions", {
    query: { q: query, limit },
  });
  return data as unknown as {
    suggestions?: SearchCompletionItem[] | undefined;
    completions?: SearchCompletionItem[] | undefined;
    posts?: SocialPostRecord[] | undefined;
  };
};

export const searchPosts = async (query: string, limit = 30): Promise<{ posts: SocialPostRecord[] }> => {
  try {
    const data = await typedApiRequest("get", "/api/v1/social/explore", {
      query: { q: query, limit: String(limit) },
    });
    if (Array.isArray(data?.posts)) {
      return { posts: data.posts as unknown as SocialPostRecord[] };
    }
  } catch {
    // Fall through to completions fallback
  }
  try {
    const data = await typedApiRequest("get", "/api/v1/search/completions", {
      query: { q: query, limit },
    });
    const completions = data as unknown as { posts?: SocialPostRecord[] | undefined };
    if (Array.isArray(completions?.posts)) {
      return { posts: completions.posts };
    }
  } catch {
    // Ignore search failure
  }
  return { posts: [] };
};

export const resolveFederatedActor = async (handle: string): Promise<Record<string, unknown>> => {
  const { data } = await api.post("/federation/resolve", { handle });
  return data;
};

export const deletePost = async (id: number | string): Promise<SocialMutationResponse> => {
  return typedApiRequest("delete", "/api/v1/social/posts/{id}", {
    params: { id: String(id) },
  });
};

export type AiDraftTone = "technical" | "concise" | "expand" | "hashtags";
export type AiPolishMode = "polish" | "concise" | "expand" | "hashtags";

export interface AiDraftRequest {
  artifactId?: number | null | undefined;
  artifactIds?: number[] | undefined;
  artifactMeta?:
    | {
        viewType?: string | undefined;
        title?: string | undefined;
        viewConfig?: Record<string, unknown> | string | undefined;
      }
    | undefined;
  existingText?: string | undefined;
  tone?: AiDraftTone | undefined;
  isNotebook?: boolean | undefined;
}

export interface AiDraftResponse {
  draft: string;
  notebookTitle: string;
  notebookSummary: string;
  domain: string;
  highlights?: string[] | undefined;
  suggestedHashtags: string[];
  provider: string;
  model: string;
}

export interface AiPolishRequest {
  content: string;
  mode?: AiPolishMode | undefined;
  artifactId?: number | undefined;
}

export interface AiPolishResponse {
  polished: string;
  mode: AiPolishMode;
  domain: string;
  suggestedHashtags: string[];
  provider: string;
  model: string;
}

export const draftPostWithAi = async (payload: AiDraftRequest): Promise<AiDraftResponse> => {
  return typedApiRequest("post", "/api/v1/social/ai/draft", {
    body: payload as TypedApiOptions<"/api/v1/social/ai/draft", "post">["body"],
  });
};

export const polishPostWithAi = async (payload: AiPolishRequest): Promise<AiPolishResponse> => {
  return typedApiRequest("post", "/api/v1/social/ai/polish", {
    body: payload as TypedApiOptions<"/api/v1/social/ai/polish", "post">["body"],
  });
};
