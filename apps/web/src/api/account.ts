// SPDX-License-Identifier: AGPL-3.0-or-later

import { api } from "./client";
import { typedApiRequest } from "./typed-client";

export const updateAccount = async (data: {
  password?: string | undefined;
  totpCode?: string | undefined;
  username?: string | undefined;
  email?: string | undefined;
  display_name?: string | undefined;
  avatar_url?: string | undefined;
  banner_url?: string | undefined;
}) => {
  return typedApiRequest("put", "/api/v1/auth/account", { body: data });
};

export const changeAccountCredentials = async (data: {
  oldPassword?: string | undefined;
  newPassword?: string | undefined;
}) => {
  return typedApiRequest("put", "/api/v1/auth/password", { body: data });
};
export const updatePassword = changeAccountCredentials;

export interface ArchiveJobInfo {
  id: string;
  status: "queued" | "processing" | "completed" | "failed";
  format: "zip" | "json";
  queuePosition?: number | undefined;
  createdAt: string;
  startedAt?: string | undefined;
  completedAt?: string | undefined;
  expiresAt?: string | undefined;
  fileSizeBytes?: number | undefined;
  error?: string | undefined;
  downloadUrl?: string | undefined;
  concurrency?: number | undefined;
}

export const requestUserDataArchiveJob = async (format: "zip" | "json" = "zip"): Promise<ArchiveJobInfo> => {
  const data = await typedApiRequest("post", "/api/v1/users/me/export", { body: { format } });
  return data.job;
};

export const getUserDataArchiveStatus = async (jobId?: string): Promise<ArchiveJobInfo | null> => {
  const data = await typedApiRequest("get", "/api/v1/users/me/export/status", jobId ? { query: { jobId } } : undefined);
  return data.job;
};

export const downloadUserDataArchiveJob = async (jobId?: string): Promise<Blob> => {
  const query = jobId ? `?jobId=${encodeURIComponent(jobId)}` : "";
  const response = await api.get(`/users/me/export/download${query}`, {
    responseType: "blob",
  });
  return response.data;
};

export const exportUserDataArchive = async (format: "zip" | "json" = "zip"): Promise<Blob> => {
  const response = await api.get(`/users/me/export?format=${format}`, {
    responseType: "blob",
  });
  return response.data;
};

export const deleteAccount = async (payload?: {
  password?: string | undefined;
  totpCode?: string | undefined;
  confirmUsername?: string | undefined;
}) => {
  return typedApiRequest("delete", "/api/v1/users/me", payload ? { body: payload } : undefined);
};

export interface NotificationPreferences {
  qualityFilter?: boolean | undefined;
  inAppSounds?: boolean | undefined;
  emailDigestFrequency?: "instant" | "daily" | "weekly" | "never" | undefined;
  channels?:
    | {
        email: boolean;
        browserPush: boolean;
        inApp: boolean;
      }
    | undefined;
  deliveryChannels?:
    | {
        inApp: boolean;
        emailNotifications: boolean;
      }
    | undefined;
  events?:
    | {
        social: {
          mentions: boolean;
          replies: boolean;
          follows: boolean;
          reposts: boolean;
        };
        engineering: {
          packageUpdates: boolean;
          starredRepoCommits: boolean;
          federatedMentions: boolean;
        };
        computeHpc: {
          jobCompleted: boolean;
          jobFailed: boolean;
          quotaThresholdAlert: boolean;
        };
      }
    | undefined;
}

export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  qualityFilter: true,
  inAppSounds: true,
  emailDigestFrequency: "daily",
  channels: {
    email: true,
    browserPush: false,
    inApp: true,
  },
  deliveryChannels: {
    inApp: true,
    emailNotifications: true,
  },
  events: {
    social: {
      mentions: true,
      replies: true,
      follows: true,
      reposts: false,
    },
    engineering: {
      packageUpdates: true,
      starredRepoCommits: true,
      federatedMentions: true,
    },
    computeHpc: {
      jobCompleted: true,
      jobFailed: true,
      quotaThresholdAlert: true,
    },
  },
};

const NOTIFICATION_PREFS_STORAGE_KEY = "modelscript_notification_prefs";

export function getCachedNotificationPreferences(): NotificationPreferences {
  if (typeof localStorage === "undefined") return DEFAULT_NOTIFICATION_PREFERENCES;
  try {
    const raw = localStorage.getItem(NOTIFICATION_PREFS_STORAGE_KEY);
    if (!raw) return DEFAULT_NOTIFICATION_PREFERENCES;
    const parsed = JSON.parse(raw) as Partial<NotificationPreferences>;
    return {
      ...DEFAULT_NOTIFICATION_PREFERENCES,
      ...parsed,
      channels: {
        ...DEFAULT_NOTIFICATION_PREFERENCES.channels!,
        ...(parsed.channels || {}),
      },
      deliveryChannels: {
        ...DEFAULT_NOTIFICATION_PREFERENCES.deliveryChannels!,
        ...(parsed.deliveryChannels || {}),
      },
    };
  } catch {
    return DEFAULT_NOTIFICATION_PREFERENCES;
  }
}

export const getNotificationSettings = async (): Promise<NotificationPreferences> => {
  const data = (await typedApiRequest("get", "/api/v1/auth/notifications")) as NotificationPreferences;
  if (typeof localStorage !== "undefined" && data) {
    try {
      localStorage.setItem(NOTIFICATION_PREFS_STORAGE_KEY, JSON.stringify(data));
    } catch {
      // ignore storage quota errors
    }
  }
  return data;
};

export const updateNotificationSettings = async (
  settings: Partial<NotificationPreferences>,
): Promise<{ success: boolean }> => {
  const payload: Partial<NotificationPreferences> = { ...settings };
  if (settings.channels && !settings.deliveryChannels) {
    payload.deliveryChannels = {
      inApp: settings.channels.inApp ?? true,
      emailNotifications: settings.channels.email ?? true,
    };
  }
  const data = await typedApiRequest("put", "/api/v1/auth/notifications", {
    body: payload as Record<string, unknown>,
  });
  if (typeof localStorage !== "undefined") {
    try {
      const merged = { ...getCachedNotificationPreferences(), ...payload };
      localStorage.setItem(NOTIFICATION_PREFS_STORAGE_KEY, JSON.stringify(merged));
    } catch {
      // ignore storage quota errors
    }
  }
  return data;
};

interface UserUiPreferences {
  theme?: string | undefined;
  display?: Record<string, unknown> | undefined;
  modeling?: Record<string, unknown> | undefined;
}

export const getUserPreferences = async (): Promise<UserUiPreferences> => {
  const data = await typedApiRequest("get", "/api/v1/auth/preferences");
  return data?.preferences ?? {};
};

export const updateUserPreferences = async (patch: {
  theme?: string | undefined;
  display?: Record<string, unknown> | undefined;
  modeling?: Record<string, unknown> | undefined;
}): Promise<{ success: boolean; preferences: UserUiPreferences }> => {
  return typedApiRequest("put", "/api/v1/auth/preferences", { body: patch });
};

export interface ConnectedAccount {
  provider: string;
  name: string;
  connected: boolean;
  identifier?: string | undefined;
}

export const getConnectedAccounts = async (): Promise<{ providers: ConnectedAccount[] }> => {
  return typedApiRequest("get", "/api/v1/auth/connected-accounts");
};

export const unlinkConnectedAccount = async (provider: string): Promise<{ success: boolean }> => {
  return typedApiRequest("delete", "/api/v1/auth/connected-accounts/{provider}", {
    params: { provider },
  });
};

export const initiateOAuthLink = async (provider: string): Promise<string> => {
  const data = await typedApiRequest("post", "/api/v1/auth/link/{provider}", {
    params: { provider },
  });
  return data.redirectUrl;
};

export const getUserTopics = async () => {
  const data = await typedApiRequest("get", "/api/v1/users/me/topics");
  return data.topics;
};

export const updateUserTopic = async (concept: string, is_active: boolean) => {
  return typedApiRequest("put", "/api/v1/users/me/topics", { body: { concept, is_active } });
};

// ── Key Management API ──────────────────────────────────────────

export interface PublicKeyInfo {
  id: number;
  key_id_string: string;
  public_key_pem: string;
  device_name: string | null;
  created_at: string;
  is_active: number;
}

export const getPublicKeys = async (): Promise<PublicKeyInfo[]> => {
  const data = await typedApiRequest("get", "/api/v1/auth/keys");
  return data.keys;
};

export const addPublicKey = async (key_id_string: string, public_key_pem: string, device_name?: string) => {
  return typedApiRequest("post", "/api/v1/auth/keys", {
    body: { key_id_string, public_key_pem, device_name },
  });
};

export const revokePublicKey = async (id: number) => {
  return typedApiRequest("delete", "/api/v1/auth/keys/{id}", {
    params: { id: String(id) },
  });
};

// ── Auth & Session Management API ───────────────────────────────

export const verifyEmail = async (
  token: string,
): Promise<{ success: boolean; message: string; creditsGranted: number; user: Record<string, unknown> }> => {
  return typedApiRequest("post", "/api/v1/auth/verify-email", { body: { token } });
};

export const resendVerificationEmail = async (
  email: string,
): Promise<{ success?: boolean | undefined; message: string }> => {
  return typedApiRequest("post", "/api/v1/auth/resend-verification", { body: { email } });
};

export const requestPasswordReset = async (
  email: string,
): Promise<{ success: boolean; message: string; resetToken?: string | undefined }> => {
  return typedApiRequest("post", "/api/v1/auth/forgot-password", { body: { email } });
};

export const resetPassword = async (
  token: string,
  newPassword: string,
): Promise<{ success: boolean; message: string }> => {
  return typedApiRequest("post", "/api/v1/auth/reset-password", { body: { token, newPassword } });
};

export const revokeAllSessions = async (): Promise<{ success: boolean; message: string; token: string }> => {
  return typedApiRequest("post", "/api/v1/auth/revoke-sessions");
};

interface Setup2FAResponse {
  secret: string;
  otpauthUri?: string | undefined;
  otpAuthUri?: string | undefined;
  message?: string | undefined;
}

interface Verify2FAResponse {
  success: boolean;
  message: string;
  backupCodes: string[];
}

export const setup2FA = async (): Promise<Setup2FAResponse> => {
  return typedApiRequest("post", "/api/v1/auth/2fa/setup");
};

export const verify2FA = async (code: string, secret?: string): Promise<Verify2FAResponse> => {
  return typedApiRequest("post", "/api/v1/auth/2fa/verify", {
    body: { code, ...(secret ? { secret } : {}) },
  });
};

export const disable2FA = async (password?: string, code?: string): Promise<{ success: boolean; message: string }> => {
  return typedApiRequest("post", "/api/v1/auth/2fa/disable", {
    body: { password, code },
  });
};

export const regenerateBackupCodes2FA = async (
  password?: string,
  code?: string,
): Promise<{ success: boolean; message: string; backupCodes: string[] }> => {
  return typedApiRequest("post", "/api/v1/auth/2fa/backup-codes/regenerate", {
    body: { password, code },
  });
};

// ── Granular Scoped Personal Access Tokens (PAT) ─────────────────────────

export interface ApiTokenDto {
  id: number;
  user_id: number;
  name: string;
  token_prefix: string;
  scopes: string[];
  package_pattern: string;
  expires_at: string | null;
  last_used_at: string | null;
  last_used_ip: string | null;
  created_at: string;
}

interface CreatedApiTokenResponse extends ApiTokenDto {
  token: string; // The plaintext secret, shown only once
  message: string;
}

export const getApiTokens = async (): Promise<ApiTokenDto[]> => {
  const data = await typedApiRequest("get", "/api/v1/auth/tokens");
  return data.tokens || [];
};

export const createApiToken = async (payload: {
  name: string;
  scopes: string[];
  packagePattern?: string | undefined;
  expiresInDays?: number | undefined;
}): Promise<CreatedApiTokenResponse> => {
  const data = await typedApiRequest("post", "/api/v1/auth/tokens", { body: payload });
  return data as unknown as CreatedApiTokenResponse;
};

export const revokeApiToken = async (tokenId: number): Promise<{ success: boolean }> => {
  return typedApiRequest("delete", "/api/v1/auth/tokens/{id}", {
    params: { id: String(tokenId) },
  });
};

// ── Privacy, Federation, Social Graph & Web Push API ────────────────────

export interface ProfileFieldItem {
  name: string;
  value: string;
  verified_at?: string | null | undefined;
}

export interface PrivacyFederationSettings {
  discoverable: boolean;
  indexable: boolean;
  locked: boolean;
  default_post_visibility: "public" | "unlisted" | "followers" | "direct";
  profile_fields: ProfileFieldItem[];
  also_known_as: string[];
  moved_to_actor_url: string | null;
  actor_url: string | null;
}

export interface FollowRequestUser {
  id: number;
  username: string;
  display_name?: string | null | undefined;
  avatar_url?: string | null | undefined;
  actor_url?: string | null | undefined;
  remote_domain?: string | null | undefined;
  created_at?: string | undefined;
}

export interface BlockedOrMutedUser {
  id: number;
  username: string;
  display_name: string | null;
  avatar_url: string | null;
  remote_domain: string | null;
  created_at: string;
}

export interface PushSubscriptionRecord {
  id: number;
  endpoint: string;
  alerts?: Record<string, boolean> | undefined;
  created_at: string;
}

export const getPrivacySettings = async (): Promise<PrivacyFederationSettings> => {
  const data = await typedApiRequest("get", "/api/v1/users/me/privacy");
  return data as PrivacyFederationSettings;
};

export const updatePrivacySettings = async (payload: {
  discoverable?: boolean | undefined;
  indexable?: boolean | undefined;
  locked?: boolean | undefined;
  default_post_visibility?: "public" | "unlisted" | "followers" | "direct" | undefined;
  profile_fields?: ProfileFieldItem[] | undefined;
  also_known_as?: string[] | undefined;
}): Promise<{ success: boolean }> => {
  return typedApiRequest("put", "/api/v1/users/me", { body: payload });
};

export const verifyProfileFields = async (
  profile_fields?: ProfileFieldItem[],
): Promise<{ success: boolean; profile_fields: ProfileFieldItem[] }> => {
  return typedApiRequest("post", "/api/v1/users/me/verify-fields", {
    body: { ...(profile_fields ? { profile_fields } : {}) },
  });
};

export const getFollowRequests = async (): Promise<FollowRequestUser[]> => {
  const data = await typedApiRequest("get", "/api/v1/users/me/follow-requests");
  return data.requests || [];
};

export const acceptFollowRequest = async (followerId: number): Promise<{ success: boolean }> => {
  return typedApiRequest("post", "/api/v1/users/me/follow-requests/{followerId}/accept", {
    params: { followerId: String(followerId) },
  });
};

export const rejectFollowRequest = async (followerId: number): Promise<{ success: boolean }> => {
  return typedApiRequest("post", "/api/v1/users/me/follow-requests/{followerId}/reject", {
    params: { followerId: String(followerId) },
  });
};

export const getBlockedUsers = async (): Promise<BlockedOrMutedUser[]> => {
  const data = await typedApiRequest("get", "/api/v1/users/me/blocked");
  return data.blocked || [];
};

export const getMutedUsers = async (): Promise<BlockedOrMutedUser[]> => {
  const data = await typedApiRequest("get", "/api/v1/users/me/muted");
  return data.muted || [];
};

export const updateAccountAliases = async (
  alsoKnownAs: string[],
): Promise<{ success: boolean; alsoKnownAs: string[] }> => {
  return typedApiRequest("post", "/api/v1/users/me/aliases", {
    body: { alsoKnownAs },
  });
};

export const exportSocialGraph = async (
  format: "json" | "csv" = "json",
  type: "following" | "blocks" | "mutes" = "following",
): Promise<Blob | { type?: string; following?: string[]; blocks?: string[]; mutes?: string[] }> => {
  if (format === "csv") {
    const response = await api.get(`/users/me/social-graph/export?format=csv&type=${encodeURIComponent(type)}`, {
      responseType: "blob",
    });
    return response.data;
  }
  return typedApiRequest("get", "/api/v1/users/me/social-graph/export", {
    query: { format: "json", type },
  });
};

export const importSocialGraph = async (payload: {
  following?: string[] | undefined;
  blocks?: string[] | undefined;
  mutes?: string[] | undefined;
  csv?: string | undefined;
  type?: "following" | "blocks" | "mutes" | undefined;
  mode?: "merge" | "overwrite" | undefined;
}): Promise<{
  success: boolean;
  importedFollowing: number;
  importedBlocks: number;
  importedMutes: number;
}> => {
  return typedApiRequest("post", "/api/v1/users/me/social-graph/import", { body: payload });
};

export const getPushSubscriptions = async (): Promise<PushSubscriptionRecord[]> => {
  const data = await typedApiRequest("get", "/api/v1/users/me/push-subscriptions");
  return data.subscriptions || [];
};

export const registerPushSubscription = async (payload: {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  alerts?: Record<string, boolean> | undefined;
}): Promise<{ subscription: PushSubscriptionRecord }> => {
  return typedApiRequest("post", "/api/v1/users/me/push-subscriptions", { body: payload });
};

export const deletePushSubscription = async (id: number): Promise<{ success: boolean }> => {
  return typedApiRequest("delete", "/api/v1/users/me/push-subscriptions/{id}", {
    params: { id: String(id) },
  });
};

import type { AccountSigningKeyInfo, SigningKeyLogItem, UserSigningKeysResponse } from "../types/api";

export const getUserSigningKeys = async (): Promise<UserSigningKeysResponse> => {
  return typedApiRequest("get", "/api/v1/users/me/signing-keys");
};

export const getSigningKeyChallenge = async (_publicKeyOpenssh?: string): Promise<{ challenge: string }> => {
  return typedApiRequest("get", "/api/v1/users/me/signing-challenge");
};

export const registerAccountSigningKey = async (payload: {
  publicKeyOpenssh: string;
  label?: string;
  trustLevel?: string;
  challenge?: string;
  signature?: string;
  delegation?: {
    masterKeyId: number;
    signature: string;
  };
}): Promise<AccountSigningKeyInfo> => {
  return typedApiRequest("post", "/api/v1/users/me/signing-keys", { body: payload });
};

export const getDelegationStatement = async (
  deviceKeyId: number,
  masterKeyId: number,
): Promise<{ statement: string }> => {
  return typedApiRequest("get", "/api/v1/users/me/signing-keys/{id}/delegation-statement", {
    params: { id: String(deviceKeyId) },
    query: { masterKeyId },
  });
};

export const delegateAccountSigningKey = async (
  deviceKeyId: number,
  masterKeyId: number,
  signature: string,
): Promise<{ success: boolean; key: AccountSigningKeyInfo }> => {
  const data = await typedApiRequest("post", "/api/v1/users/me/signing-keys/{id}/delegate", {
    params: { id: String(deviceKeyId) },
    body: { masterKeyId, signature },
  });
  return data as { success: boolean; key: AccountSigningKeyInfo };
};

export const revokeAccountSigningKey = async (keyId: number, reason?: string): Promise<{ success: boolean }> => {
  return typedApiRequest("post", "/api/v1/users/me/signing-keys/{id}/revoke", {
    params: { id: String(keyId) },
    body: { reason },
  });
};

export const updateSigningPolicy = async (
  strict: boolean,
): Promise<{ success: boolean; signing_policy_strict: boolean }> => {
  return typedApiRequest("put", "/api/v1/users/me/signing-policy", {
    body: { strict },
  });
};

export const getSigningKeyLog = async (usernameOrId: string | number): Promise<SigningKeyLogItem[]> => {
  const data = await typedApiRequest("get", "/api/v1/users/{username}/signing-keys/log", {
    params: { username: String(usernameOrId) },
  });
  return data.log || [];
};
