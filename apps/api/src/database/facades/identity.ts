// SPDX-License-Identifier: AGPL-3.0-or-later

import type { PostVisibility, ProfileField, RemoteActorProfile, UserFederationInfo, UserRow } from "../types.js";
import { LibraryDatabaseCore } from "./core.js";

export abstract class LibraryDatabaseIdentityFacade extends LibraryDatabaseCore {
  // ── Delegated to UserLifecycleRepository (database/repositories/user-lifecycle.ts) ──

  getUserTopics(userId: number): { concept: string; is_active: boolean }[] {
    return this.userLifecycle.getUserTopics(userId);
  }

  updateUserTopic(userId: number, concept: string, isActive: boolean): void {
    this.userLifecycle.updateUserTopic(userId, concept, isActive);
  }

  deriveUserTopics(userId: number, force: boolean = false): void {
    this.userLifecycle.deriveUserTopics(userId, force);
  }

  getOrCreateRemoteUser(actorUrl: string, profileData?: RemoteActorProfile): { id: number } {
    return this.userLifecycle.getOrCreateRemoteUser(actorUrl, profileData);
  }

  updateRemoteActorProfile(actorUrl: string, profileData: RemoteActorProfile): boolean {
    return this.userLifecycle.updateRemoteActorProfile(actorUrl, profileData);
  }

  getInstanceKeys(): { publicKey: string; privateKey: string } {
    return this.userLifecycle.getInstanceKeys();
  }

  getInstanceEd25519Keys(): { publicKey: string; privateKey: string } {
    return this.userLifecycle.getInstanceEd25519Keys();
  }

  getInstanceVapidKeys(): { publicKey: string; privateKey: string } {
    return this.userLifecycle.getInstanceVapidKeys();
  }

  createUser(
    username: string,
    email: string,
    passwordHash: string | null,
    options?: {
      emailVerified?: boolean | undefined;
      initialCredits?: number | undefined;
      termsAcceptedAt?: string | undefined;
      registrationIp?: string | undefined;
      status?: string | undefined;
      accountType?: string | undefined;
    },
  ): {
    id: number;
    username: string;
    email: string;
    account_type?: string | undefined;
    email_verified?: number | undefined;
    credit_balance?: number | undefined;
    status?: string | undefined;
    token_version?: number | undefined;
  } {
    return this.userLifecycle.createUser(username, email, passwordHash, options);
  }

  verifyUserEmail(
    userId: number,
    bonusCredits = 50.0,
  ): { success: boolean; creditsGranted: number; user?: UserRow | undefined } {
    return this.userLifecycle.verifyUserEmail(userId, bonusCredits);
  }

  setUserEmailVerified(userId: number, verified: boolean): void {
    this.users.setUserEmailVerified(userId, verified);
  }

  freezeUserForDispute(userId: number, reason: string): { success: boolean; previousBalance: number } {
    return this.billing.freezeUserForDispute(userId, reason);
  }

  /**
   * GDPR Article 17: Right to Erasure / Account Anonymization
   * Redacts personal data, deletes session tokens and social links, and flags account as deleted.
   */
  anonymizeUser(userId: number): { success: boolean; actorUrl?: string | undefined } {
    return this.userLifecycle.anonymizeUser(userId);
  }

  /**
   * GDPR Article 20: Right to Data Portability
   * Returns a complete machine-readable bundle of all user profile, post, library, and billing data.
   */
  exportUserData(userId: number): Record<string, unknown> | null {
    return this.userLifecycle.exportUserData(userId);
  }

  // ── Delegated to BotOAuthRepository (database/repositories/bot-oauth.ts) ──

  createBot(
    ownerId: number,
    username: string,
    displayName: string,
    bio: string,
    avatarUrl: string,
    tokenHash: string,
    scopes: string = "social:read,social:write",
    systemPrompt: string = "",
    model: string = "gemini-1.5-flash",
    apiKey: string = "",
    endpointUrl: string = "",
  ): { id: number; username: string } {
    return this.botOAuth.createBot(
      ownerId,
      username,
      displayName,
      bio,
      avatarUrl,
      tokenHash,
      scopes,
      systemPrompt,
      model,
      apiKey,
      endpointUrl,
    );
  }

  getUserBots(ownerId: number): {
    id: number;
    username: string;
    display_name: string;
    avatar_url: string;
    bio: string;
    bot_scopes?: string | undefined;
    bot_system_prompt?: string | undefined;
    bot_model?: string | undefined;
    bot_api_key?: string | undefined;
    bot_endpoint_url?: string | undefined;
    bot_last_used_at?: string | undefined;
    created_at: string;
  }[] {
    return this.botOAuth.getUserBots(ownerId);
  }

  getBotById(botId: number): {
    id: number;
    owner_id: number;
    username: string;
    display_name: string;
    avatar_url: string;
    bio: string;
    bot_scopes: string;
    bot_system_prompt: string;
    bot_model: string;
    bot_api_key: string | null;
    bot_endpoint_url: string | null;
    bot_last_used_at: string | null;
  } | null {
    return this.botOAuth.getBotById(botId);
  }

  updateBotSettings(
    ownerId: number,
    botId: number,
    updates: {
      displayName?: string | undefined;
      bio?: string | undefined;
      avatarUrl?: string | undefined;
      scopes?: string | undefined;
      systemPrompt?: string | undefined;
      model?: string | undefined;
      apiKey?: string | undefined;
      endpointUrl?: string | undefined;
    },
  ): void {
    this.botOAuth.updateBotSettings(ownerId, botId, updates);
  }

  touchBotLastUsed(botId: number): void {
    this.botOAuth.touchBotLastUsed(botId);
  }

  deleteBot(ownerId: number, botId: number): void {
    this.botOAuth.deleteBot(ownerId, botId);
  }

  rotateBotToken(ownerId: number, botId: number, tokenHash: string): boolean {
    return this.botOAuth.rotateBotToken(ownerId, botId, tokenHash);
  }

  getUserByBotTokenHash(tokenHash: string): {
    id: number;
    owner_id: number;
    username: string;
    email: string;
    account_type: string;
    bot_scopes: string;
    status?: string | undefined;
  } | null {
    return this.botOAuth.getUserByBotTokenHash(tokenHash);
  }

  enqueueBotMention(botId: number, postId: number, authorId: number): number {
    return this.botOAuth.enqueueBotMention(botId, postId, authorId);
  }

  getPendingBotMentions(limit: number = 10): {
    id: number;
    bot_id: number;
    post_id: number;
    author_id: number;
    status: string;
    attempts: number;
    error: string | null;
    created_at: string;
  }[] {
    return this.botOAuth.getPendingBotMentions(limit);
  }

  updateBotMentionStatus(
    queueId: number,
    status: "processing" | "completed" | "failed",
    options?: { error?: string | undefined; responsePostId?: number | undefined },
  ): void {
    this.botOAuth.updateBotMentionStatus(queueId, status, options);
  }

  registerFederatedUser(
    username: string,
    email: string,
    provider: string,
    providerUserId: string,
    options?: {
      accountType?: string | undefined;
      displayName?: string | undefined;
      avatarUrl?: string | undefined;
      bio?: string | undefined;
      remoteDomain?: string | undefined;
      actorUrl?: string | undefined;
    },
  ): { id: number; username: string; email: string } {
    return this.botOAuth.registerFederatedUser(username, email, provider, providerUserId, options);
  }

  createOAuthUser(
    username: string,
    email: string,
    provider: string,
    providerUserId: string,
  ): { id: number; username: string; email: string } {
    return this.botOAuth.createOAuthUser(username, email, provider, providerUserId);
  }

  getOAuthAccount(
    provider: string,
    providerUserId: string,
  ):
    | {
        user_id: number;
        access_token?: string | undefined;
        refresh_token?: string | undefined;
        expires_at?: string | undefined;
      }
    | undefined {
    return this.botOAuth.getOAuthAccount(provider, providerUserId);
  }

  getOAuthAccountByUserId(
    userId: number,
    provider: string,
  ):
    | {
        provider_user_id: string;
        access_token?: string | undefined;
        refresh_token?: string | undefined;
        expires_at?: string | undefined;
      }
    | undefined {
    return this.botOAuth.getOAuthAccountByUserId(userId, provider);
  }

  getPublicOAuthAccounts(userId: number): { provider: string; provider_user_id: string }[] {
    return this.botOAuth.getPublicOAuthAccounts(userId);
  }

  updateOAuthTokens(
    userId: number,
    provider: string,
    accessToken: string,
    refreshToken?: string | null,
    expiresAt?: string | null,
  ): void {
    this.botOAuth.updateOAuthTokens(userId, provider, accessToken, refreshToken, expiresAt);
  }

  linkOAuthAccount(
    userId: number,
    provider: string,
    providerUserId: string,
    accessToken?: string | null,
    refreshToken?: string | null,
    expiresAt?: string | null,
  ): void {
    this.botOAuth.linkOAuthAccount(userId, provider, providerUserId, accessToken, refreshToken, expiresAt);
  }

  unlinkOAuthAccount(userId: number, provider: string): void {
    this.botOAuth.unlinkOAuthAccount(userId, provider);
  }

  getFederatedOAuthClient(
    domain: string,
  ): { domain: string; client_id: string; client_secret: string; registered_at: string } | undefined {
    return this.botOAuth.getFederatedOAuthClient(domain);
  }

  saveFederatedOAuthClient(domain: string, clientId: string, clientSecret: string): void {
    this.botOAuth.saveFederatedOAuthClient(domain, clientId, clientSecret);
  }

  getUserByEmail(email: string): UserRow | undefined {
    return this.users.getUserByEmail(email);
  }

  getUserByUsername(username: string): UserRow | undefined {
    return this.users.getUserByUsername(username);
  }

  getUserById(id: number): UserRow | undefined {
    return this.users.getUserById(id);
  }

  getUserByActorUrl(actorUrl: string): UserRow | undefined {
    return this.users.getUserByActorUrl(actorUrl);
  }

  setUserAccountType(userId: number, accountType: string): void {
    this.users.setUserAccountType(userId, accountType);
  }

  hasAdminUser(): boolean {
    return this.users.hasAdminUser();
  }

  ensureUserRSAKeys(userId: number): { publicKey: string; privateKey: string } {
    return this.userLifecycle.ensureUserRSAKeys(userId);
  }

  getUserFederationInfo(userId: number): UserFederationInfo | undefined {
    return this.userLifecycle.getUserFederationInfo(userId);
  }

  getRemoteFollowersInboxes(authorId: number): {
    inbox_url: string;
    shared_inbox_url?: string | null | undefined;
    remote_domain?: string | null | undefined;
  }[] {
    return this.userLifecycle.getRemoteFollowersInboxes(authorId);
  }

  getTotalUsersCount(): number {
    return this.users.getTotalUsersCount();
  }

  getAllUsers(): {
    id: number;
    username: string;
    email: string;
    display_name?: string | undefined;
    account_type: string;
    status: string;
    created_at: string;
    branch_tip_oid?: string | null | undefined;
  }[] {
    return this.userLifecycle.getAllUsers();
  }

  getTotalPostsCount(): number {
    return this.userLifecycle.getTotalPostsCount();
  }

  setUserCreditBalance(userId: number, balance: number): void {
    this.billing.setUserCreditBalance(userId, balance);
  }

  getFullProfileByUsername(username: string): UserRow | undefined {
    return this.userLifecycle.getFullProfileByUsername(username);
  }

  updateProfile(
    userId: number,
    profile: {
      display_name?: string | undefined;
      bio?: string | undefined;
      location?: string | undefined;
      website?: string | undefined;
      avatar_url?: string | undefined;
      banner_url?: string | undefined;
      discoverable?: boolean | number | undefined;
      indexable?: boolean | number | undefined;
      locked?: boolean | number | undefined;
      also_known_as?: string | string[] | undefined;
      moved_to_actor_url?: string | null | undefined;
      profile_fields?: string | ProfileField[] | undefined;
      default_post_visibility?: PostVisibility | string | undefined;
    },
  ): void {
    this.userLifecycle.updateProfile(userId, profile);
  }

  updateAccount(
    userId: number,
    usernameOrUpdates: string | { username?: string; email?: string },
    maybeEmail?: string,
  ): void {
    this.userLifecycle.updateAccount(userId, usernameOrUpdates, maybeEmail);
  }

  getUsernameChanges(userId: number): {
    count: number;
    lastChangedAt: string | null;
    history: { oldUsername: string; newUsername: string; changedAt: string }[];
  } {
    return this.userLifecycle.getUsernameChanges(userId);
  }

  recordUserLocationRequest(
    userId: number,
    countryCode: string,
    regionCode?: string | null,
    thresholdN: number = 5,
  ): { changed: boolean; confirmedCountry: string | null; confirmedCountryCode: string | null } {
    return this.userLifecycle.recordUserLocationRequest(userId, countryCode, regionCode, thresholdN);
  }

  getUserAccountLocation(userId: number): {
    countryCode: string | null;
    countryName: string | null;
    regionCode: string | null;
    updatedAt: string | null;
  } | null {
    return this.userLifecycle.getUserAccountLocation(userId);
  }

  updatePassword(userId: number, passwordHash: string) {
    this.users.updatePassword(userId, passwordHash);
  }

  incrementTokenVersion(userId: number): number {
    return this.users.incrementTokenVersion(userId);
  }

  getPasswordHash(userId: number): string | undefined {
    return this.users.getPasswordHash(userId);
  }

  setPendingTotpSecret(userId: number, secret: string, expiresAt: number): void {
    this.users.setPendingTotpSecret(userId, secret, expiresAt);
  }

  getPendingTotpSecret(userId: number): string | undefined {
    return this.users.getPendingTotpSecret(userId);
  }

  deletePendingTotpSecret(userId: number): void {
    this.users.deletePendingTotpSecret(userId);
  }

  enableUser2FA(userId: number, secret: string, hashedBackupCodes: string[]): void {
    this.users.enableUser2FA(userId, secret, hashedBackupCodes);
  }

  disableUser2FA(userId: number): void {
    this.users.disableUser2FA(userId);
  }

  setUserBackupCodes(userId: number, hashedBackupCodes: string[]): void {
    this.users.setUserBackupCodes(userId, hashedBackupCodes);
  }

  getRemainingBackupCodeCount(userId: number): number {
    return this.users.getRemainingBackupCodeCount(userId);
  }

  getUser2FAState(userId: number):
    | {
        totp_enabled: number;
        totp_secret: string | null;
        backup_codes: string[];
      }
    | undefined {
    return this.users.getUser2FAState(userId);
  }

  consumeBackupCode(userId: number, codeHash: string): boolean {
    return this.users.consumeBackupCode(userId, codeHash);
  }

  getNotificationSettings(userId: number): string | undefined {
    return this.users.getNotificationSettings(userId);
  }

  updateNotificationSettings(userId: number, settings: string) {
    this.users.updateNotificationSettings(userId, settings);
  }

  followUser(followerId: number, followingId: number, state: "pending" | "accepted" = "accepted"): void {
    this.userLifecycle.followUser(followerId, followingId, state);
  }

  unfollowUser(followerId: number, followingId: number): void {
    this.userLifecycle.unfollowUser(followerId, followingId);
  }

  isFollowing(followerId: number, followingId: number): boolean {
    return this.userLifecycle.isFollowing(followerId, followingId);
  }

  getUserFollowers(userId: number, currentUserId?: number, limit: number = 20, offset: number = 0): UserRow[] {
    return this.userLifecycle.getUserFollowers(userId, currentUserId, limit, offset);
  }

  getUserFollowing(userId: number, currentUserId?: number, limit: number = 20, offset: number = 0): UserRow[] {
    return this.userLifecycle.getUserFollowing(userId, currentUserId, limit, offset);
  }

  getBlockedUsersDetailed(userId: number): {
    id: number;
    username: string;
    display_name: string | null;
    avatar_url: string | null;
    remote_domain: string | null;
    created_at: string;
  }[] {
    return this.userLifecycle.getBlockedUsersDetailed(userId);
  }

  getMutedUsersDetailed(userId: number): {
    id: number;
    username: string;
    display_name: string | null;
    avatar_url: string | null;
    remote_domain: string | null;
    created_at: string;
  }[] {
    return this.userLifecycle.getMutedUsersDetailed(userId);
  }

  getUserSuggestions(
    userId?: number,
    limit: number = 3,
  ): (UserRow & {
    recommendation_reason?: string | null | undefined;
    mutual_followers_count?: number | undefined;
    shared_topics_count?: number | undefined;
  })[] {
    return this.userLifecycle.getUserSuggestions(userId, limit);
  }

  // ── Public Keys ─────────────────────────────────────────────────

  getPublicKeysForUser(userId: number): {
    id: number;
    key_id_string: string;
    public_key_pem: string;
    device_name: string | null;
    created_at: string;
    is_active: number;
  }[] {
    return this.userLifecycle.getPublicKeysForUser(userId);
  }

  addPublicKeyForUser(userId: number, keyIdString: string, publicKeyPem: string, deviceName?: string): { id: number } {
    return this.userLifecycle.addPublicKeyForUser(userId, keyIdString, publicKeyPem, deviceName);
  }

  revokePublicKey(userId: number, keyId: number): void {
    this.userLifecycle.revokePublicKey(userId, keyId);
  }
}
