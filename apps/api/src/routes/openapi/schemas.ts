// SPDX-License-Identifier: AGPL-3.0-or-later

export type HttpMethod = "get" | "put" | "post" | "delete" | "options" | "head" | "patch" | "trace";

export const VALID_HTTP_METHODS = new Set<string>([
  "get",
  "put",
  "post",
  "delete",
  "options",
  "head",
  "patch",
  "trace",
]);

export interface OpenApiParameter {
  name: string;
  in: "path" | "query" | "header" | "cookie";
  required: boolean;
  schema: Record<string, unknown>;
  description?: string;
}

export interface OpenApiOperation {
  operationId: string;
  summary: string;
  description?: string;
  tags: string[];
  parameters?: Array<OpenApiParameter | Record<string, unknown>>;
  requestBody?: Record<string, unknown>;
  responses: Record<string, unknown>;
  security?: Array<Record<string, string[]>>;
}

export type OpenApiPathItem = Partial<Record<HttpMethod, OpenApiOperation>>;

export interface OpenApiDocument {
  openapi: "3.1.0";
  info: {
    title: string;
    version: string;
    description: string;
    license: {
      name: string;
      identifier: string;
    };
  };
  servers: Array<{
    url: string;
    description: string;
  }>;
  components: {
    securitySchemes: Record<string, Record<string, unknown>>;
    schemas: Record<string, Record<string, unknown>>;
  };
  paths: Record<string, OpenApiPathItem>;
}

export function jsonContentRef(schemaName: string): Record<string, unknown> {
  return {
    "application/json": {
      schema: { $ref: `#/components/schemas/${schemaName}` },
    },
  };
}

export function jsonRequestBodyRef(schemaName: string, description?: string): Record<string, unknown> {
  return {
    required: true,
    ...(description ? { description } : {}),
    content: jsonContentRef(schemaName),
  };
}

export const AUTH_SECURITY: Array<Record<string, string[]>> = [{ bearerAuth: [] }, { cookieAuth: [] }, { patAuth: [] }];

export const PAGINATION_QUERY_PARAMS: Array<Record<string, unknown>> = [
  {
    name: "limit",
    in: "query",
    required: false,
    description: "Maximum number of items to return per page (1-100).",
    schema: { type: "integer", minimum: 1, maximum: 100, default: 20 },
  },
  {
    name: "offset",
    in: "query",
    required: false,
    description: "Number of items to skip before collecting results.",
    schema: { type: "integer", minimum: 0, default: 0 },
  },
];

export const OPENAPI_SECURITY_SCHEMES: Record<string, Record<string, unknown>> = {
  bearerAuth: {
    type: "http",
    scheme: "bearer",
    bearerFormat: "JWT",
    description: "JWT access token supplied via the Authorization: Bearer <token> header.",
  },
  cookieAuth: {
    type: "apiKey",
    in: "cookie",
    name: "access_token",
    description: "HTTP-only session cookie issued by /api/v1/auth/login.",
  },
  patAuth: {
    type: "http",
    scheme: "bearer",
    description: "Personal Access Token (msx_...) supplied via the Authorization: Bearer <token> header.",
  },
};

export const BUILTIN_COMPONENT_SCHEMAS: Record<string, Record<string, unknown>> = {
  ApiError: {
    type: "object",
    required: ["error"],
    properties: {
      error: {
        type: "string",
        description: "Human-readable error message.",
      },
      code: {
        type: "string",
        description: "Optional machine-readable error code.",
      },
      details: {
        type: ["array", "object"],
        description: "Optional structured validation or diagnostic details.",
      },
    },
  },
  PaginationParams: {
    type: "object",
    properties: {
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 100,
        default: 20,
        description: "Maximum number of items to return per page.",
      },
      offset: {
        type: "integer",
        minimum: 0,
        default: 0,
        description: "Number of items to skip before collecting results.",
      },
      cursor: {
        type: "string",
        description: "Opaque pagination cursor for keyset navigation.",
      },
    },
  },
  LoginRequest: {
    type: "object",
    required: ["email", "password"],
    properties: {
      email: {
        type: "string",
        format: "email",
        description: "Registered account email address.",
      },
      password: {
        type: "string",
        format: "password",
        minLength: 1,
        maxLength: 72,
        description: "Account password (up to 72 UTF-8 bytes).",
      },
    },
  },
  AuthResponse: {
    type: "object",
    required: ["token"],
    properties: {
      token: {
        type: "string",
        description: "Signed JWT access token.",
      },
      requires2FA: {
        type: "boolean",
        description: "True when a second-factor challenge must be completed before full session issuance.",
      },
      challengeToken: {
        type: "string",
        description: "Short-lived 2FA challenge token returned when requires2FA is true.",
      },
      user: {
        type: "object",
        description: "Authenticated user profile summary.",
        properties: {
          id: { type: ["integer", "string"] },
          username: { type: "string" },
          email: { type: "string", format: "email" },
          displayName: { type: "string" },
          role: { type: "string" },
        },
      },
    },
  },
  OAuthExchangeRequest: {
    type: "object",
    required: ["code"],
    properties: {
      code: {
        type: "string",
        minLength: 1,
        description: "Single-use OAuth exchange code returned by the provider callback.",
      },
    },
  },
  WalletResponse: {
    type: "object",
    required: ["userId", "creditBalance"],
    properties: {
      userId: {
        type: ["integer", "string"],
        description: "Owner user or organization identifier.",
      },
      creditBalance: {
        type: "number",
        description: "Current available compute credit balance.",
      },
      totalSpent: {
        type: "number",
        description: "Cumulative compute credits spent.",
      },
      totalJobs: {
        type: "integer",
        minimum: 0,
        description: "Total number of compute jobs dispatched.",
      },
      totalCpuSeconds: {
        type: "number",
        minimum: 0,
        description: "Cumulative CPU execution time in seconds.",
      },
      totalGpuSeconds: {
        type: "number",
        minimum: 0,
        description: "Cumulative GPU execution time in seconds.",
      },
      wallet: {
        type: "object",
        description: "Detailed wallet ledger metadata.",
      },
    },
  },
  TopupRequest: {
    type: "object",
    required: ["amount"],
    properties: {
      amount: {
        type: "number",
        minimum: 1,
        description: "Positive credit amount to add to the wallet.",
      },
      paymentIntentId: {
        type: "string",
        description: "Optional verified Stripe PaymentIntent ID.",
      },
    },
  },
  SimulateRequest: {
    type: "object",
    required: ["modelName"],
    properties: {
      modelName: {
        type: "string",
        minLength: 1,
        description: "Fully qualified Modelica/ModelScript model name to simulate.",
      },
      modelSource: {
        type: "string",
        description: "Inline model source code (required if libraryName/libraryVersion are not supplied).",
      },
      libraryName: {
        type: "string",
        description: "Published library package name containing the target model.",
      },
      libraryVersion: {
        type: "string",
        description: "SemVer version of the target library package.",
      },
      dependencies: {
        type: "array",
        description: "Additional library dependencies to load prior to compilation.",
        items: {
          type: "object",
          required: ["name", "version"],
          properties: {
            name: { type: "string" },
            version: { type: "string" },
          },
        },
      },
      profile: {
        type: "string",
        description: "Optional compute resource profile identifier.",
      },
    },
  },
  JobStatusResponse: {
    type: "object",
    required: ["jobId", "status"],
    properties: {
      jobId: {
        type: "string",
        description: "Unique simulation or compute job identifier.",
      },
      status: {
        type: "string",
        enum: ["queued", "running", "completed", "failed", "cancelled"],
        description: "Current lifecycle state of the job.",
      },
      progress: {
        type: "number",
        minimum: 0,
        maximum: 100,
        description: "Completion percentage (0-100) when available.",
      },
      createdAt: {
        type: "string",
        format: "date-time",
        description: "ISO-8601 timestamp when the job was queued.",
      },
      startedAt: {
        type: "string",
        format: "date-time",
        description: "ISO-8601 timestamp when execution started.",
      },
      completedAt: {
        type: "string",
        format: "date-time",
        description: "ISO-8601 timestamp when execution finished.",
      },
      error: {
        type: "string",
        description: "Error message if the job failed.",
      },
      resultUrl: {
        type: "string",
        description: "Endpoint URL for downloading simulation trajectories or artifacts.",
      },
    },
  },
  CreateSpaceRequest: {
    type: "object",
    required: ["slug", "name"],
    properties: {
      slug: {
        type: "string",
        minLength: 2,
        maxLength: 64,
        description: "URL-safe space slug (2-64 alphanumeric, dash, or underscore characters).",
      },
      name: {
        type: "string",
        minLength: 1,
        description: "Human-readable display name of the engineering space.",
      },
      tagline: {
        type: "string",
        description: "Short one-line summary of the space.",
      },
      description: {
        type: "string",
        description: "Detailed markdown description of the space.",
      },
      ownerType: {
        type: "string",
        enum: ["user", "organization"],
        description: "Owner namespace kind (defaults to user).",
      },
      organizationId: {
        type: "integer",
        description: "Organization ID when ownerType is organization.",
      },
      organizationSlug: {
        type: "string",
        description: "Organization slug when ownerType is organization.",
      },
      domainPreset: {
        type: "string",
        description: "Engineering domain preset identifier (defaults to systems_general).",
      },
      visibility: {
        type: "string",
        enum: ["public", "private", "unlisted"],
        description: "Visibility level for the space.",
      },
      defaultBranch: {
        type: "string",
        description: "Default Git branch name (defaults to main).",
      },
    },
  },
  CreatePostRequest: {
    type: "object",
    properties: {
      content: {
        type: "string",
        description: "Markdown post content body.",
      },
      artifact_view_id: {
        type: "string",
        description: "Optional attached engineering artifact view identifier.",
      },
      artifactId: {
        type: "string",
        description: "Alias for artifact_view_id.",
      },
      reply_to_id: {
        type: "string",
        description: "Parent post ID when creating a threaded reply.",
      },
      quote_post_id: {
        type: "string",
        description: "Quoted post ID.",
      },
      repost_of_id: {
        type: "string",
        description: "Original post ID when creating a repost.",
      },
      visibility: {
        type: "string",
        enum: ["public", "unlisted", "followers", "direct"],
        description: "Post visibility scope.",
      },
      reply_visibility: {
        type: "string",
        description: "Who is allowed to reply to the post.",
      },
      content_warning: {
        type: "string",
        description: "Optional content warning / spoiler summary.",
      },
      metadata: {
        type: "object",
        description: "Optional structured metadata attached to the post.",
      },
      poll: {
        type: "object",
        description: "Optional interactive poll configuration.",
      },
      notebook: {
        type: "object",
        description: "Optional interactive notebook payload.",
      },
      cells: {
        type: "array",
        description: "Optional top-level notebook cells array.",
      },
    },
  },
};
