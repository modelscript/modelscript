// SPDX-License-Identifier: LicenseRef-ModelScript-Enterprise

import jwt from "jsonwebtoken";
import crypto from "node:crypto";

export interface OidcClaims {
  sub: string;
  email: string;
  email_verified?: boolean | undefined;
  name?: string | undefined;
  preferred_username?: string | undefined;
  nonce?: string | undefined;
  groups?: string[] | undefined;
  roles?: string[] | undefined;
}

interface DecodedOidcPayload {
  sub?: string | undefined;
  email?: string | undefined;
  email_verified?: boolean | string | undefined;
  name?: string | undefined;
  preferred_username?: string | undefined;
  nonce?: string | undefined;
  groups?: string | string[] | undefined;
  roles?: string | string[] | undefined;
}

export interface OidcUserRecord {
  id: number;
  username: string;
  email: string;
  password_hash?: string | undefined;
  email_verified?: number | undefined;
  account_type?: string | undefined;
  status?: string | undefined;
  totp_enabled?: number | undefined;
  token_version?: number | undefined;
}

export interface OidcDatabaseAdapter {
  getOAuthAccount(provider: string, providerAccountId: string): { user_id: number } | undefined;
  getOAuthAccountByUserId(userId: number, provider: string): unknown;
  linkOAuthAccount(
    userId: number,
    provider: string,
    providerAccountId: string,
    accessToken: string,
    refreshToken?: string,
    expiresAt?: string | number,
  ): void;
  updateOAuthTokens(
    userId: number,
    provider: string,
    accessToken: string,
    refreshToken?: string,
    expiresAt?: string | number,
  ): void;
  getUserById<T extends OidcUserRecord = OidcUserRecord>(id: number): T | undefined;
  getUserByEmail<T extends OidcUserRecord = OidcUserRecord>(email: string): T | undefined;
  getUserByUsername<T extends OidcUserRecord = OidcUserRecord>(username: string): T | undefined;
  setUserAccountType(userId: number, accountType: "user" | "moderator" | "admin"): void;
  incrementTokenVersion?(userId: number): number;
  updatePassword?(userId: number, passwordHash: string): void;
  createUser(
    username: string,
    email: string,
    passwordHash: string,
    options?: {
      accountType?: "user" | "moderator" | "admin" | undefined;
      emailVerified?: boolean | undefined;
      initialCredits?: number | undefined;
      status?: "active" | "suspended" | "banned" | "deleted" | undefined;
      termsAcceptedAt?: string | undefined;
    },
  ): { id: number };
  logAudit(entry: {
    actorId: number;
    action: string;
    resourceType: string;
    resourceId: string;
    details?: Record<string, unknown> | undefined;
  }): void;
}

function isAccountStatusBlocked(status?: string | null): boolean {
  return (
    status === "suspended" ||
    status === "banned" ||
    status === "deleted" ||
    status === "frozen" ||
    status === "suspended_dispute"
  );
}

function getJwtSecret(): string {
  const envSecret = process.env["JWT_SECRET"];
  const isWeakSecret =
    !envSecret ||
    envSecret.length < 32 ||
    /change[_-]?me|change-this|replace|example|placeholder/i.test(envSecret) ||
    /^(secret|changeme|password|modelscript|modelscript-dev-secret|12345678|default)$/i.test(envSecret);
  const nodeEnv = process.env["NODE_ENV"];
  const isTestEnv = nodeEnv === "test";
  const isExplicitLocalDev =
    nodeEnv === "development" &&
    (process.env["ALLOW_DEV_SEEDING"] === "true" || process.env["ALLOW_INSECURE_DEV_SECRETS"] === "true");
  if (!isTestEnv && !isExplicitLocalDev && isWeakSecret) {
    throw new Error(
      "CRITICAL: JWT_SECRET environment variable must be set to a strong secret (>= 32 chars, non-placeholder).",
    );
  }
  return envSecret || "modelscript-dev-secret";
}

const SESSION_JWT_ISSUER = "modelscript-api";
const SESSION_JWT_AUDIENCE = "modelscript-app";

/**
 * Enterprise OpenID Connect (OIDC) & SAML 2.0 Identity Federation Service.
 * Supports Okta, Microsoft Entra ID (Azure AD), Keycloak, and PingFederate with
 * JWKS RSA/ECDSA signature verification and Just-in-Time (JIT) group-to-role elevation.
 */
export class OidcService {
  private issuerUrl: string;
  private clientId: string;
  private clientSecret: string;
  private redirectUri: string;
  private adminGroup: string;
  private customAuthorizationEndpoint?: string | undefined;
  private customTokenEndpoint?: string | undefined;
  private discoveryCache: {
    authorizationEndpoint?: string | undefined;
    tokenEndpoint?: string | undefined;
    jwksUri?: string | undefined;
    expiresAt: number;
  } | null = null;

  constructor(options?: {
    issuerUrl?: string | undefined;
    clientId?: string | undefined;
    clientSecret?: string | undefined;
    redirectUri?: string | undefined;
    adminGroup?: string | undefined;
    authorizationEndpoint?: string | undefined;
    tokenEndpoint?: string | undefined;
  }) {
    let rawIssuer = (options?.issuerUrl || process.env["OIDC_ISSUER_URL"] || "").trim();
    while (rawIssuer.endsWith("/")) {
      rawIssuer = rawIssuer.slice(0, -1);
    }
    this.issuerUrl = rawIssuer;
    this.clientId = options?.clientId || process.env["OIDC_CLIENT_ID"] || "";
    this.clientSecret = options?.clientSecret || process.env["OIDC_CLIENT_SECRET"] || "";
    this.redirectUri =
      options?.redirectUri ||
      process.env["OIDC_REDIRECT_URI"] ||
      `${process.env["PUBLIC_URL"] || "http://localhost:3000"}/api/v1/auth/oidc/callback`;
    this.adminGroup = options?.adminGroup ?? process.env["OIDC_ADMIN_GROUP"] ?? "";
    this.customAuthorizationEndpoint =
      options?.authorizationEndpoint || process.env["OIDC_AUTHORIZATION_ENDPOINT"] || undefined;
    this.customTokenEndpoint = options?.tokenEndpoint || process.env["OIDC_TOKEN_ENDPOINT"] || undefined;
  }

  public isConfigured(): boolean {
    return Boolean(this.issuerUrl && this.clientId && this.clientSecret);
  }

  /**
   * Resolves OIDC endpoints (`authorization_endpoint`, `token_endpoint`, `jwks_uri`)
   * from `${issuerUrl}/.well-known/openid-configuration`, falling back to standard
   * `/protocol/openid-connect/{auth,token}` paths when offline or unreachable.
   */
  public async discoverEndpoints(): Promise<{
    authorizationEndpoint: string;
    tokenEndpoint: string;
    jwksUri?: string | undefined;
  }> {
    const fallbackAuth = this.customAuthorizationEndpoint || `${this.issuerUrl}/protocol/openid-connect/auth`;
    const fallbackToken = this.customTokenEndpoint || `${this.issuerUrl}/protocol/openid-connect/token`;

    if (!this.issuerUrl) {
      return { authorizationEndpoint: fallbackAuth, tokenEndpoint: fallbackToken };
    }

    const now = Date.now();
    if (this.discoveryCache && now < this.discoveryCache.expiresAt) {
      return {
        authorizationEndpoint:
          this.customAuthorizationEndpoint || this.discoveryCache.authorizationEndpoint || fallbackAuth,
        tokenEndpoint: this.customTokenEndpoint || this.discoveryCache.tokenEndpoint || fallbackToken,
        jwksUri: this.discoveryCache.jwksUri,
      };
    }

    try {
      const configRes = await fetch(`${this.issuerUrl}/.well-known/openid-configuration`);
      if (configRes.ok) {
        const config = (await configRes.json()) as {
          authorization_endpoint?: string | undefined;
          token_endpoint?: string | undefined;
          jwks_uri?: string | undefined;
        };
        this.discoveryCache = {
          authorizationEndpoint: config.authorization_endpoint,
          tokenEndpoint: config.token_endpoint,
          jwksUri: config.jwks_uri,
          expiresAt: now + 3600 * 1000,
        };
        return {
          authorizationEndpoint: this.customAuthorizationEndpoint || config.authorization_endpoint || fallbackAuth,
          tokenEndpoint: this.customTokenEndpoint || config.token_endpoint || fallbackToken,
          jwksUri: config.jwks_uri,
        };
      }
    } catch {
      // Offline or discovery endpoint unreachable; use fallback endpoints
    }

    return { authorizationEndpoint: fallbackAuth, tokenEndpoint: fallbackToken };
  }

  public getAuthorizationUrl(state: string, nonce: string, codeChallenge?: string): string {
    const authEndpoint =
      this.customAuthorizationEndpoint ||
      (this.discoveryCache && Date.now() < this.discoveryCache.expiresAt
        ? this.discoveryCache.authorizationEndpoint
        : undefined) ||
      `${this.issuerUrl}/protocol/openid-connect/auth`;
    const params = new URLSearchParams({
      client_id: this.clientId,
      response_type: "code",
      scope: "openid profile email groups",
      redirect_uri: this.redirectUri,
      state,
      nonce,
      ...(codeChallenge ? { code_challenge: codeChallenge, code_challenge_method: "S256" } : {}),
    });
    return `${authEndpoint}?${params.toString()}`;
  }

  public async resolveAuthorizationUrl(state: string, nonce: string, codeChallenge?: string): Promise<string> {
    await this.discoverEndpoints();
    return this.getAuthorizationUrl(state, nonce, codeChallenge);
  }

  public async exchangeCode(
    code: string,
    codeVerifier?: string,
  ): Promise<{
    idToken: string;
    accessToken: string;
    refreshToken?: string | undefined;
    expiresIn?: number | undefined;
  }> {
    const { tokenEndpoint } = await this.discoverEndpoints();
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      client_id: this.clientId,
      client_secret: this.clientSecret,
      code,
      redirect_uri: this.redirectUri,
      ...(codeVerifier ? { code_verifier: codeVerifier } : {}),
    });

    const response = await fetch(tokenEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`OIDC token exchange failed (${response.status}): ${errText}`);
    }

    const data = (await response.json()) as {
      id_token: string;
      access_token: string;
      refresh_token?: string | undefined;
      expires_in?: number | undefined;
    };
    return {
      idToken: data.id_token,
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresIn: data.expires_in,
    };
  }

  private jwksCache: Map<string, { pem: string; expiresAt: number }> = new Map();

  public async getSigningKey(kid?: string): Promise<string> {
    if (!this.issuerUrl) {
      throw new Error("OIDC issuerUrl is not configured");
    }

    const now = Date.now();
    if (kid && this.jwksCache.has(kid)) {
      const cached = this.jwksCache.get(kid);
      if (cached && now < cached.expiresAt) {
        return cached.pem;
      }
    }

    const configRes = await fetch(`${this.issuerUrl}/.well-known/openid-configuration`);
    if (!configRes.ok) {
      throw new Error(`Failed to fetch OpenID configuration from ${this.issuerUrl}`);
    }
    const config = (await configRes.json()) as {
      authorization_endpoint?: string | undefined;
      token_endpoint?: string | undefined;
      jwks_uri?: string | undefined;
    };
    this.discoveryCache = {
      authorizationEndpoint: config.authorization_endpoint,
      tokenEndpoint: config.token_endpoint,
      jwksUri: config.jwks_uri,
      expiresAt: now + 3600 * 1000,
    };
    if (!config.jwks_uri) {
      throw new Error("OpenID configuration is missing jwks_uri");
    }

    const jwksRes = await fetch(config.jwks_uri);
    if (!jwksRes.ok) {
      throw new Error(`Failed to fetch JWKS from ${config.jwks_uri}`);
    }
    const jwks = (await jwksRes.json()) as {
      keys?: (crypto.JsonWebKeyInput["key"] & { kty?: string | undefined; kid?: string | undefined })[] | undefined;
    };
    if (!Array.isArray(jwks.keys)) {
      throw new Error("Invalid JWKS payload: missing keys array");
    }

    this.jwksCache.clear();
    for (const key of jwks.keys) {
      if (key.kty === "RSA" || key.kty === "EC" || key.kty === "OKP" || key.kty === "AKP") {
        try {
          const keyObj = crypto.createPublicKey({ key, format: "jwk" });
          const pem = keyObj.export({ type: "spki", format: "pem" }) as string;
          const keyId = key.kid || "default";
          this.jwksCache.set(keyId, { pem, expiresAt: now + 3600 * 1000 });
        } catch {
          // Ignore malformed keys in JWKS
        }
      }
    }

    if (kid) {
      const cached = this.jwksCache.get(kid);
      if (cached) {
        return cached.pem;
      }
      throw new Error(`No matching signing key found in JWKS for kid: '${kid}'`);
    }

    const firstKey = this.jwksCache.values().next().value;
    if (firstKey) {
      return firstKey.pem;
    }

    throw new Error("No signing keys available in JWKS");
  }

  /**
   * Registers a pinned PEM public key in the JWKS cache (for air-gapped IdPs or unit tests).
   */
  public registerStaticSigningKey(kid: string, publicKeyPem: string, ttlMs = 3600 * 1000): void {
    this.jwksCache.set(kid, { pem: publicKeyPem, expiresAt: Date.now() + ttlMs });
  }

  public async verifyIdToken(idToken: string): Promise<OidcClaims> {
    if (!idToken || typeof idToken !== "string") {
      throw new Error("Invalid ID token: token must be a non-empty string");
    }

    const header = jwt.decode(idToken, { complete: true })?.header as
      { kid?: string | undefined; alg?: string | undefined } | undefined;
    if (!header || !header.alg || header.alg === "none") {
      throw new Error("Invalid ID token: unsigned tokens (alg=none) are strictly rejected");
    }

    if (!this.clientId || !this.issuerUrl) {
      throw new Error("Invalid OIDC configuration: clientId and issuerUrl are required for token verification");
    }
    const pemKey = await this.getSigningKey(header.kid);
    const rawDecoded = jwt.verify(idToken, pemKey, {
      algorithms: ["RS256", "RS384", "RS512", "ES256", "ES384", "ES512"],
      audience: this.clientId,
      issuer: this.issuerUrl,
    });

    const decoded = typeof rawDecoded === "object" && rawDecoded !== null ? (rawDecoded as DecodedOidcPayload) : null;

    if (!decoded || !decoded.sub || !decoded.email) {
      throw new Error("Invalid OIDC ID token: missing required sub or email claim");
    }

    return this.buildOidcClaims(decoded, decoded.sub, decoded.email);
  }

  public extractClaims(idToken: string): OidcClaims {
    const decoded = jwt.decode(idToken) as DecodedOidcPayload | null;
    if (!decoded || typeof decoded !== "object" || !decoded.sub || !decoded.email) {
      throw new Error("Invalid OIDC ID token: missing required sub or email claim");
    }

    return this.buildOidcClaims(decoded, decoded.sub, decoded.email);
  }

  private buildOidcClaims(decoded: DecodedOidcPayload, sub: string, email: string): OidcClaims {
    return {
      sub,
      email: email.toLowerCase().trim(),
      email_verified:
        decoded.email_verified === undefined
          ? undefined
          : decoded.email_verified === true || decoded.email_verified === "true",
      name: decoded.name || decoded.preferred_username || email.split("@")[0],
      preferred_username: decoded.preferred_username,
      nonce: typeof decoded.nonce === "string" ? decoded.nonce : undefined,
      groups: Array.isArray(decoded.groups)
        ? decoded.groups
        : typeof decoded.groups === "string"
          ? [decoded.groups]
          : [],
      roles: Array.isArray(decoded.roles) ? decoded.roles : typeof decoded.roles === "string" ? [decoded.roles] : [],
    };
  }

  public async handleOidcLogin<TUser extends OidcUserRecord = OidcUserRecord>(
    database: OidcDatabaseAdapter,
    claims: OidcClaims,
    tokens?: { accessToken?: string | undefined; refreshToken?: string | undefined; expiresIn?: number | undefined },
  ): Promise<{
    token: string;
    tempToken?: string | undefined;
    requires2FA?: boolean | undefined;
    user: TUser;
    isNewUser: boolean;
  }> {
    const jwtSecret = getJwtSecret();
    const userGroups = [...(claims.groups || []), ...(claims.roles || [])];
    const isAdmin = Boolean(this.adminGroup) && userGroups.includes(this.adminGroup);

    const targetAccountType = isAdmin ? "admin" : "user";
    const resolvedAccessToken = tokens?.accessToken || "oidc_verified_session";
    const resolvedRefreshToken = tokens?.refreshToken;
    const resolvedExpiresAt =
      typeof tokens?.expiresIn === "number" && tokens.expiresIn > 0
        ? new Date(Date.now() + tokens.expiresIn * 1000).toISOString()
        : undefined;

    // 1. Check if user exists by OAuth provider linkage
    const existingOauth = database.getOAuthAccount("oidc", claims.sub);
    if (existingOauth) {
      const user = database.getUserById<TUser>(existingOauth.user_id);
      if (user) {
        if (isAccountStatusBlocked(user.status)) {
          const err = new Error(`Account is ${user.status}. Please contact support.`) as Error & { status?: number };
          err.status = 403;
          throw err;
        }
        if (isAdmin && user.account_type !== "admin") {
          database.setUserAccountType(user.id, "admin");
          user.account_type = "admin";
        }
        if (tokens?.accessToken) {
          database.updateOAuthTokens(user.id, "oidc", resolvedAccessToken, resolvedRefreshToken, resolvedExpiresAt);
        }
        if (user.totp_enabled === 1) {
          const tempToken = jwt.sign(
            {
              id: user.id,
              username: user.username,
              email: user.email,
              scope: "2fa_challenge",
              purpose: "2fa_challenge",
              tokenVersion: user.token_version ?? 1,
            },
            jwtSecret,
            { expiresIn: "5m", issuer: SESSION_JWT_ISSUER, audience: SESSION_JWT_AUDIENCE },
          );
          return { token: tempToken, tempToken, requires2FA: true, user, isNewUser: false };
        }
        const sessionToken = jwt.sign(
          {
            id: user.id,
            username: user.username,
            email: user.email,
            accountType: user.account_type || targetAccountType,
            purpose: "session",
            tokenVersion: user.token_version ?? 1,
          },
          jwtSecret,
          { expiresIn: "7d", issuer: SESSION_JWT_ISSUER, audience: SESSION_JWT_AUDIENCE },
        );
        return { token: sessionToken, user, isNewUser: false };
      }
    }

    // 2. Check if user exists by email address
    const user = database.getUserByEmail<TUser>(claims.email);
    if (user) {
      if (isAccountStatusBlocked(user.status)) {
        const err = new Error(`Account is ${user.status}. Please contact support.`) as Error & { status?: number };
        err.status = 403;
        throw err;
      }
      if (claims.email_verified !== true) {
        const err = new Error("OIDC email claim is not verified; cannot auto-link to existing account.") as Error & {
          status?: number;
        };
        err.status = 403;
        throw err;
      }
      const existingLink = database.getOAuthAccountByUserId(user.id, "oidc");
      if (!existingLink && user.email_verified === 0) {
        const err = new Error(
          "Existing local account has an unverified email; verify local email before linking OIDC.",
        ) as Error & { status?: number };
        err.status = 403;
        throw err;
      }
      if (!existingLink) {
        // Prevent account pre-hijacking: invalidate any pre-existing sessions and local password
        // before linking the account to OIDC or elevating privileges.
        if (typeof database.incrementTokenVersion === "function") {
          user.token_version = database.incrementTokenVersion(user.id);
        }
        if (
          user.password_hash &&
          user.password_hash !== "!oidc_sso_only" &&
          typeof database.updatePassword === "function"
        ) {
          database.updatePassword(user.id, "!oidc_sso_only");
          user.password_hash = "!oidc_sso_only";
        }
        database.linkOAuthAccount(
          user.id,
          "oidc",
          claims.sub,
          resolvedAccessToken,
          resolvedRefreshToken,
          resolvedExpiresAt,
        );
      }
      if (isAdmin && user.account_type !== "admin") {
        database.setUserAccountType(user.id, "admin");
        user.account_type = "admin";
      }
      database.updateOAuthTokens(user.id, "oidc", resolvedAccessToken, resolvedRefreshToken, resolvedExpiresAt);
      if (user.totp_enabled === 1) {
        const tempToken = jwt.sign(
          {
            id: user.id,
            username: user.username,
            email: user.email,
            scope: "2fa_challenge",
            purpose: "2fa_challenge",
            tokenVersion: user.token_version ?? 1,
          },
          jwtSecret,
          { expiresIn: "5m", issuer: SESSION_JWT_ISSUER, audience: SESSION_JWT_AUDIENCE },
        );
        return { token: tempToken, tempToken, requires2FA: true, user, isNewUser: false };
      }
      const sessionToken = jwt.sign(
        {
          id: user.id,
          username: user.username,
          email: user.email,
          accountType: user.account_type || targetAccountType,
          purpose: "session",
          tokenVersion: user.token_version ?? 1,
        },
        jwtSecret,
        { expiresIn: "7d", issuer: SESSION_JWT_ISSUER, audience: SESSION_JWT_AUDIENCE },
      );
      return { token: sessionToken, user, isNewUser: false };
    }

    // 3. Provision new user from corporate OIDC identity
    const emailPrefix = claims.email.split("@")[0];
    const candidate = claims.preferred_username || emailPrefix;
    if (!candidate) {
      throw new Error(
        `Unable to provision OIDC user: missing preferred_username and email prefix for sub '${claims.sub}'`,
      );
    }
    const baseUsername = candidate.replace(/[^a-zA-Z0-9_]/g, "_").toLowerCase();
    let finalUsername = baseUsername;
    let counter = 1;
    while (database.getUserByUsername(finalUsername)) {
      finalUsername = `${baseUsername}_${counter++}`;
    }

    const dummyPasswordHash = crypto.randomBytes(32).toString("hex");
    const created = database.createUser(finalUsername, claims.email, dummyPasswordHash, {
      accountType: targetAccountType,
      emailVerified: true,
      initialCredits: 200.0,
      status: "active",
      termsAcceptedAt: new Date().toISOString(),
    });

    database.linkOAuthAccount(
      created.id,
      "oidc",
      claims.sub,
      resolvedAccessToken,
      resolvedRefreshToken,
      resolvedExpiresAt,
    );
    database.updateOAuthTokens(created.id, "oidc", resolvedAccessToken, resolvedRefreshToken, resolvedExpiresAt);

    database.logAudit({
      actorId: created.id,
      action: "user_registered_oidc",
      resourceType: "user",
      resourceId: String(created.id),
      details: {
        email: claims.email,
        sub: claims.sub,
        accountType: targetAccountType,
        groups: userGroups,
      },
    });

    const fullUser = database.getUserById<TUser>(created.id);
    if (!fullUser) {
      throw new Error("Failed to load newly created OIDC user record");
    }
    const sessionToken = jwt.sign(
      {
        id: fullUser.id,
        username: fullUser.username,
        email: fullUser.email,
        accountType: targetAccountType,
        purpose: "session",
        tokenVersion: fullUser.token_version ?? 1,
      },
      jwtSecret,
      { expiresIn: "7d", issuer: SESSION_JWT_ISSUER, audience: SESSION_JWT_AUDIENCE },
    );

    return { token: sessionToken, user: fullUser, isNewUser: true };
  }
}

export const defaultOidcService = new OidcService();
