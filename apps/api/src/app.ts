// SPDX-License-Identifier: AGPL-3.0-or-later

import type { CosimMqttClient, HistorianRecorder } from "@modelscript/exchange/cosim";
import { FmuStorage } from "@modelscript/exchange/fmu";
import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";

const API_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

import { initializeArtifactSystem } from "./artifacts/index.js";
import { registerMaintenanceMiddleware } from "./bootstrap/maintenance-middleware.js";
import {
  getHttpRequestMetrics,
  registerObservabilityMiddleware,
  registerObservabilityRoutes,
  sanitizeUrlForLog,
  type HttpMetricsSnapshot,
} from "./bootstrap/observability.js";
import { registerSecurityMiddleware } from "./bootstrap/security-middleware.js";
import {
  registerEmbedAndBundleRoutes,
  registerPublicAssetAndComplianceRoutes,
  registerStaticWebAndDocsServing,
} from "./bootstrap/static-serving.js";
import { bootstrapWorkersAndSeeding } from "./bootstrap/workers.js";
import { brokerGetInstancePublicKey, isBrokerEnabled } from "./broker/client.js";
import { LibraryDatabase } from "./database.js";
import { mountEditionRoutes, type EnterprisePlugin } from "./ee-loader.js";
import { JobQueue } from "./jobs.js";
import { optionalAuth, setAuthDatabase } from "./middleware/auth-middleware.js";
import { requireFeatureFlag } from "./middleware/feature-flag-middleware.js";
import { adminRouter } from "./routes/admin.js";
import { aiRouter } from "./routes/ai.js";
import { almRouter } from "./routes/alm.js";
import { artifactViewerRouter } from "./routes/artifact-viewer.js";
import { authRouter } from "./routes/auth.js";
import { billingRouter } from "./routes/billing.js";
import { btxRouter } from "./routes/btx.js";
import { caeRouter } from "./routes/cae.js";
import { canvasRouter } from "./routes/canvas.js";
import { cloudRouter } from "./routes/cloud.js";
import { corpusRouter } from "./routes/corpus.js";
import { cosimRouter, mqttParticipantsRouter } from "./routes/cosim.js";
import { curationRouter } from "./routes/curation.js";
import { diagramRouter } from "./routes/diagram.js";
import { federationRouter } from "./routes/federation.js";
import { fmuRouter } from "./routes/fmu.js";
import { gitServerRouter } from "./routes/git-server.js";
import { gitRouter } from "./routes/git.js";
import { graphqlRouter } from "./routes/graphql.js";
import { historianRouter } from "./routes/historian.js";
import { ideWorkbenchRouter } from "./routes/ide-workbench.js";
import { instancesRouter } from "./routes/instances.js";
import { markdownMirrorRouter } from "./routes/markdown-mirror.js";
import { mcpRouter } from "./routes/mcp.js";
import { memoryRouter } from "./routes/memory.js";
import { modelsRouter, runsRouter } from "./routes/models-and-runs.js";
import { npmCompatRouter } from "./routes/npm-compat.js";
import { oembedRouter } from "./routes/oembed.js";
import { ofacComplianceRouter } from "./routes/ofac.js";
import { ogRouter } from "./routes/og.js";
import { openapiRouter } from "./routes/openapi.js";
import { organizationsRouter } from "./routes/organizations.js";
import { packagesRouter } from "./routes/packages.js";
import { registerPcbCollabRoutes } from "./routes/pcb-collab-ws.js";
import { provisioningRouter } from "./routes/provisioning.js";
import { publicDbRouter } from "./routes/public-db.js";
import { publishRouter } from "./routes/publish.js";
import { pushRouter } from "./routes/push.js";
import { qaRouter } from "./routes/qa.js";
import { rdfRouter } from "./routes/rdf.js";
import { recipeDebugRouter } from "./routes/recipe-debug.js";
import { referencesRouter } from "./routes/references.js";
import { registryCatalogRouter } from "./routes/registry-catalog.js";
import { reposRouter } from "./routes/repos.js";
import { rfqRouter } from "./routes/rfq.js";
import { rlhfArenaRouter } from "./routes/rlhf-arena.js";
import { rlvrRouter } from "./routes/rlvr.js";
import { scadaRouter } from "./routes/scada.js";
import { scriptsRouter } from "./routes/scripts.js";
import { searchRouter } from "./routes/search.js";
import { createPostEvidenceRouter, createSigningKeysRouter } from "./routes/signing-keys.js";
import { sitemapsRouter } from "./routes/sitemaps.js";
import { socialRouter } from "./routes/social.js";
import { solutionsRouter } from "./routes/solutions.js";
import { spacesRouter } from "./routes/spaces.js";
import { sparqlRouter } from "./routes/sparql.js";
import { storageRouter } from "./routes/storage.js";
import { supplyChainRouter } from "./routes/supply-chain.js";
import { sysml2OmgRouter } from "./routes/sysml2-omg.js";
import { threadRouter } from "./routes/thread.js";
import { twinsRouter } from "./routes/twins.js";
import { usersRouter } from "./routes/users.js";
import { waitlistRouter } from "./routes/waitlist.js";
import { webhooksRouter } from "./routes/webhooks.js";
import { wikiRouter } from "./routes/wiki.js";
import { FeatureFlagService } from "./services/feature-flag-service.js";
import { createLivePowerGridEvaluator } from "./services/gatekeeper-live-evaluator.js";
import { locationService } from "./services/location.js";
import { defaultMailer } from "./services/mailer.js";
import { SysML2OmgService } from "./services/sysml2-omg-service.js";
import { LibraryStorage } from "./storage.js";
import { getInstanceJwksDocument } from "./util/commons-identity.js";
import { SANCTIONED_COUNTRIES, SANCTIONED_REGIONS } from "./util/compliance.js";
import { isHttpError } from "./util/http-error.js";
import { logger } from "./util/logger.js";

export { getHttpRequestMetrics, type HttpMetricsSnapshot };

/** Options for creating the Express application. */
export interface AppOptions {
  /** Optional library storage override. */
  storage?: LibraryStorage | undefined;
  /** Optional database override. */
  database?: LibraryDatabase | undefined;
  /** MQTT client for co-simulation (null = no MQTT). */
  mqttClient?: CosimMqttClient | null | undefined;
  /** Optional job queue override. */
  jobQueue?: JobQueue | undefined;
  /** PostgreSQL pool for historian queries (null = stubs). */
  dbPool?: Pool | null | undefined;
  /** Optional TimescaleDB historian recorder for co-simulation sessions. */
  historianRecorder?: HistorianRecorder | null | undefined;
  /** Optional Enterprise Edition plugin override. */
  enterprisePlugin?: EnterprisePlugin | undefined;
  /** Explicit override to control standard library background seeding on boot. */
  seedStdlibOnBoot?: boolean | undefined;
  /** Explicit override to control OpenAlex S3 first slice background preloading on boot. */
  preloadOpenAlex?: boolean | undefined;
  /** Explicit override to control background periodic workers (decay, RSS, purge, auto-backup, bot mention). */
  enableWorkers?: boolean | undefined;
}

/**
 * Creates and configures the ModelScript Cloud Express application, mounting all REST, GraphQL,
 * SPARQL, SysML v2 OMG, npm registry, ActivityPub federation, and simulation routers, along with
 * security/CORS headers, rate limiting, and background maintenance workers.
 */
export function createApp(options?: AppOptions): express.Express {
  const app = express();
  app.disable("x-powered-by");

  const httpMetrics = registerObservabilityMiddleware(app);

  const opts: AppOptions = options ?? {};

  const libraryStorage = opts.storage ?? LibraryStorage.fromEnv();
  const jobQueue = opts.jobQueue ?? new JobQueue();
  app.locals["jobQueue"] = jobQueue;

  const database = opts.database ?? new LibraryDatabase();
  app.locals["database"] = database;
  const mqttClient = opts.mqttClient ?? null;
  const dbPool = opts.dbPool ?? null;
  const historianRecorder = opts.historianRecorder ?? null;

  const featureFlagService = new FeatureFlagService(database);
  app.locals["featureFlagService"] = featureFlagService;
  app.locals["analyticsBuffer"] = database.analyticsBuffer;

  setAuthDatabase(database);

  // Initialize the extensible artifact system (FMU, Dataset, etc.)
  initializeArtifactSystem();

  // Initialize LocationService
  void locationService.init().catch((err) => {
    logger.error("Error during LocationService init", { component: "LocationService", error: err });
  });

  const { federationWorker, isProductionEnv, isExplicitDevOverride } = bootstrapWorkersAndSeeding({
    app,
    database,
    libraryStorage,
    jobQueue,
    featureFlagService,
    seedStdlibOnBoot: opts.seedStdlibOnBoot,
    preloadOpenAlex: opts.preloadOpenAlex,
    enableWorkers: opts.enableWorkers,
  });

  registerSecurityMiddleware(app, database);
  registerMaintenanceMiddleware(app, database);

  // Feature flags endpoint (evaluated for requesting user)
  app.get("/api/v1/flags", optionalAuth, (req, res) => {
    const reqWithUser = req as typeof req & {
      user?: Parameters<typeof featureFlagService.getAllFlagsForUser>[0];
    };
    res.json(featureFlagService.getAllFlagsForUser(reqWithUser.user));
  });

  // FMU storage & open-standard FMU registry routes
  const fmuStorageDir = path.resolve(database.dbDir, "fmus");
  const fmuStorage = new FmuStorage(fmuStorageDir);
  app.locals["fmuStorage"] = fmuStorage;
  app.locals["fmuStorageDir"] = fmuStorageDir;

  const sharedGitRouter = gitRouter(database);

  const caeFeatureGuard = requireFeatureFlag(() => featureFlagService, "cae_cloud_solver", {
    exemptPaths: ["/cluster/status", "/cae/cluster/status", "/hpc/cluster/status"],
  });
  const modelicaSimFeatureGuard = requireFeatureFlag(() => featureFlagService, "modelica_simulation");
  const modelScriptEditorFeatureGuard = requireFeatureFlag(() => featureFlagService, "modelscript_editor");
  const communitySocialFeatureGuard = requireFeatureFlag(() => featureFlagService, "community_social");
  const spacesHubFeatureGuard = requireFeatureFlag(() => featureFlagService, "spaces_hub");
  const encyclopediaFeatureGuard = requireFeatureFlag(() => featureFlagService, "encyclopedia");
  const qaPortalFeatureGuard = requireFeatureFlag(() => featureFlagService, "qa_portal");
  const referencesFeatureGuard = requireFeatureFlag(() => featureFlagService, "references");
  const gitRepositoriesFeatureGuard = requireFeatureFlag(() => featureFlagService, "git_repositories");
  const organizationsFeatureGuard = requireFeatureFlag(() => featureFlagService, "organizations");
  const invitesFeatureGuard = requireFeatureFlag(() => featureFlagService, "invites", {
    exemptPaths: ["/config", "/inquiry"],
  });
  const digitalTwinsFeatureGuard = requireFeatureFlag(() => featureFlagService, "digital_twins");
  const digitalThreadFeatureGuard = requireFeatureFlag(() => featureFlagService, "digital_thread_explorer");
  const publicOpenDataFeatureGuard = requireFeatureFlag(() => featureFlagService, "public_open_data");
  const heavyVscodeIdeFeatureGuard = requireFeatureFlag(() => featureFlagService, "heavy_vscode_ide");
  const userSignupFeatureGuard = requireFeatureFlag(() => featureFlagService, "user_signup");

  // ── Enterprise Edition (ee/) Subsystems (Batches A–I) ──
  // Mounted before authRouter so EE/CE guards on /api/v1/auth/oidc execute prior to auth routes.
  const omgRouter = sysml2OmgRouter(new SysML2OmgService(database));
  mountEditionRoutes(
    {
      app,
      isFeatureFlagEnabled: (flagKey) => featureFlagService.isEnabled(flagKey),
      hasAdminUser: () => database.hasAdminUser(),
      isDatabaseOpen: () => Boolean(database && database.isOpen()),
      isGeoIpReady: () => locationService.isReady(),
      getMailerDriver: () => defaultMailer.getDriver(),
      sanctionedCountriesCount: SANCTIONED_COUNTRIES.size,
      sanctionedRegionsCount: SANCTIONED_REGIONS.size,
      auth: {
        organizationsRouter: organizationsRouter(database),
        optionalAuthMiddleware: optionalAuth,
        organizationsFeatureGuard,
      },
      hpcBilling: {
        optionalAuthMiddleware: optionalAuth,
        caeFeatureGuard,
        billingFeatureGuard: requireFeatureFlag(() => featureFlagService, "billing_stripe_live"),
        caeRouter: caeRouter(jobQueue, database),
        cloudRouter: cloudRouter(libraryStorage, jobQueue, database),
        billingRouter: billingRouter(database),
        scriptsRouter: scriptsRouter(database),
        scriptsFeatureGuard: caeFeatureGuard,
      },
      twins: {
        optionalAuthMiddleware: optionalAuth,
        cosimFeatureGuard: requireFeatureFlag(() => featureFlagService, "cosim_mqtt"),
        historianFeatureGuard: requireFeatureFlag(() => featureFlagService, "timescaledb_historian"),
        twinsFeatureGuard: digitalTwinsFeatureGuard,
        historianRouter: historianRouter(dbPool, mqttClient),
        instancesRouter: instancesRouter(database, dbPool),
        twinsRouter: twinsRouter(database),
        cosimRouter: cosimRouter(mqttClient, fmuStorage, historianRecorder),
        mqttParticipantsRouter: mqttParticipantsRouter(mqttClient),
      },
      interop: {
        optionalAuthMiddleware: optionalAuth,
        mcpFeatureGuard: requireFeatureFlag(() => featureFlagService, "mcp_gateway_sse"),
        sysml2FeatureGuard: requireFeatureFlag(() => featureFlagService, "sysml2_omg_api"),
        mcpRouter: mcpRouter(database),
        sysml2OmgRouter: omgRouter,
      },
      thread: {
        optionalAuthMiddleware: optionalAuth,
        threadFeatureGuard: digitalThreadFeatureGuard,
        threadRouter: threadRouter(undefined, database),
      },
      adminDevops: {
        optionalAuthMiddleware: optionalAuth,
        adminRouter: adminRouter(database, federationWorker, featureFlagService),
        webhooksRouter: webhooksRouter(database, jobQueue, libraryStorage),
        gitRouter: sharedGitRouter,
        gitFeatureGuard: gitRepositoriesFeatureGuard,
        sparqlFeatureGuard: requireFeatureFlag(() => featureFlagService, "sparql_rdf_endpoints"),
        sparqlRouter: sparqlRouter(database),
      },
      gatekeeperLiveEvaluator: createLivePowerGridEvaluator(),
    },
    opts.enterprisePlugin,
  );

  // Auth & Community routes
  app.use("/api/v1/auth/register", userSignupFeatureGuard);
  app.use("/api/v1/auth", authRouter(database));
  app.use("/api/v1/waitlist", invitesFeatureGuard, waitlistRouter(database));
  const mountedUsersRouter = usersRouter(database, federationWorker);
  app.use("/api/v1/users", mountedUsersRouter);
  app.use("/api/v1/users", createSigningKeysRouter(database));
  app.use("/api/v1/posts", communitySocialFeatureGuard, createPostEvidenceRouter(database));
  app.use("/api/v1/solutions", communitySocialFeatureGuard, solutionsRouter(database));
  app.use("/api/v1/canvas", modelScriptEditorFeatureGuard, canvasRouter());
  app.use("/api/v1/diagram", modelScriptEditorFeatureGuard, diagramRouter());
  registerPcbCollabRoutes(app);
  app.use("/api/v1/spaces", spacesHubFeatureGuard, spacesRouter(database));
  app.use("/api/v1/spaces", spacesHubFeatureGuard, rfqRouter(database));
  app.use("/api/v1/supply-chain", supplyChainRouter());
  app.use("/api/v1/provisioning", digitalTwinsFeatureGuard, provisioningRouter());
  app.use("/api/v1/scada", digitalTwinsFeatureGuard, scadaRouter());
  const mlArenaFeatureGuard = requireFeatureFlag(() => featureFlagService, "ml_arena");
  const modelScriptAiFeatureGuard = requireFeatureFlag(() => featureFlagService, "modelscript_ai");

  app.use("/api/v1/social", communitySocialFeatureGuard, socialRouter(database, federationWorker, featureFlagService));
  app.use("/api/v1/wiki", encyclopediaFeatureGuard, wikiRouter(database));
  app.use("/api/v1/qa", qaPortalFeatureGuard, qaRouter(database));
  app.use("/api/v1/curation", mlArenaFeatureGuard, curationRouter(database));
  app.use("/api/v1/corpus", mlArenaFeatureGuard, corpusRouter(database));
  app.use("/api/v1/rlhf", mlArenaFeatureGuard, rlhfArenaRouter(database));
  app.use("/api/v1/memory", mlArenaFeatureGuard, memoryRouter(database, libraryStorage.dataDir));
  app.use("/api/v1/recipes", mlArenaFeatureGuard, recipeDebugRouter(database, libraryStorage.dataDir));
  app.use("/api/v1/models", mlArenaFeatureGuard, modelsRouter(database, libraryStorage.dataDir));
  app.use("/api/v1/runs", mlArenaFeatureGuard, runsRouter(database));
  app.use("/api/v1/btx", mlArenaFeatureGuard, btxRouter(database));
  const mountedReferencesRouter = referencesRouter(database);
  app.use("/api/v1/references", referencesFeatureGuard, mountedReferencesRouter);
  app.use("/api/v1/push", communitySocialFeatureGuard);
  app.use("/api/v1", pushRouter(database));
  app.use("/api/v1", ofacComplianceRouter(database));

  app.use("/api/v1/repos", gitRepositoriesFeatureGuard, reposRouter(database));
  app.use("/api/v1/search", searchRouter(database, featureFlagService));
  app.use("/api/v1/storage", storageRouter());
  app.use("/", federationRouter(database, federationWorker));

  // Mount the library & cross-registry streaming catalog routers
  const mountedRegistryCatalogRouter = registryCatalogRouter(libraryStorage, database);
  app.use("/api/v1", mountedRegistryCatalogRouter);
  const mountedRdfRouter = rdfRouter(database);
  const mountedGraphqlRouter = graphqlRouter(database);
  const mountedPackagesRouter = packagesRouter(libraryStorage, jobQueue, database);
  const mountedPublishRouter = publishRouter(libraryStorage, jobQueue, database, federationWorker);
  app.use("/api/v1/packages", mountedRdfRouter);
  app.use("/api/v1/packages", mountedGraphqlRouter);
  app.use("/api/v1/packages", mountedPackagesRouter);
  app.use("/api/v1/packages", mountedPublishRouter);
  app.use("/api/v1/libraries", (_req, res, next) => {
    res.setHeader("Deprecation", "true");
    res.setHeader("Link", '</api/v1/packages>; rel="successor-version"');
    next();
  });
  app.use("/api/v1/libraries", mountedRdfRouter);
  app.use("/api/v1/libraries", mountedGraphqlRouter);
  app.use("/api/v1/libraries", mountedPackagesRouter);
  app.use("/api/v1/libraries", mountedPublishRouter);
  app.use("/api/v1/ai", modelScriptAiFeatureGuard);
  app.use("/api/v1", aiRouter(database, libraryStorage.dataDir));

  // Artifact viewer routes (query artifact metadata, viewer configs)
  app.use("/api/v1", artifactViewerRouter(database));

  // Universal oEmbed provider route (/api/v1/oembed) & standalone intranet SDK bundle (/static/embed.js)
  app.use("/api/v1/oembed", communitySocialFeatureGuard);
  app.use("/api/v1/editor-snippets", modelScriptEditorFeatureGuard);
  app.use("/api/v1", oembedRouter(database));

  // Public-Database Mode verified daily SQLite snapshot downloads (/api/v1/public-db/*)
  app.use("/api/v1/public-db", publicOpenDataFeatureGuard, publicDbRouter(database));

  // Instance Ed25519 JWKS endpoint for OIDC workload identity, signed snapshots, and signed webhooks
  app.get("/.well-known/jwks.json", async (_req, res) => {
    res.setHeader("Cache-Control", "public, max-age=300");
    if (isBrokerEnabled()) {
      const { jwk } = await brokerGetInstancePublicKey();
      res.json({ keys: [jwk] });
      return;
    }
    res.json(getInstanceJwksDocument());
  });

  // Dynamic OpenGraph image preview generation (/api/v1/og/post/:id, /api/v1/og/package/:name, /api/v1/og/class/:name/:version/:className)
  app.use("/api/v1/og", ogRouter(database));

  // Dynamic XML Sitemaps & robots.txt (/sitemap.xml, /sitemaps/packages.xml, /sitemaps/classes.xml, /sitemaps/posts.xml, /robots.txt)
  app.use("/", sitemapsRouter(database));

  // AI Bot Markdown Mirrors & llms.txt (/posts/:id.md, /package/:name.md, /package/:name/classes/:className.md, /packages/llms.txt)
  app.use("/", markdownMirrorRouter(database, featureFlagService));

  registerEmbedAndBundleRoutes(app, {
    apiRoot: API_ROOT,
    communitySocialFeatureGuard,
  });

  app.use("/api/v1/fmus", modelicaSimFeatureGuard, fmuRouter(fmuStorage));
  app.use(
    "/api/v1/rlvr",
    mlArenaFeatureGuard,
    rlvrRouter({ storageDataDir: libraryStorage.dataDir, database: database.db }),
  );
  app.use("/api/v1/alm", digitalThreadFeatureGuard, almRouter());
  app.use("/git", gitRepositoriesFeatureGuard, gitServerRouter(database));

  registerPublicAssetAndComplianceRoutes(app, {
    apiRoot: API_ROOT,
    database,
    isProductionEnv,
    isExplicitDevOverride,
  });

  // OpenAPI 3.1.0 specification endpoint (/api/v1/openapi.json)
  app.use("/api/v1", openapiRouter(app));

  registerObservabilityRoutes(app, {
    database,
    featureFlagService,
    mqttClient,
    dbPool,
    httpMetrics,
  });

  // ── npm-compatible registry (mounted at /api/v1/npm and root fallback) ──
  const mountedNpmCompatRouter = npmCompatRouter(database, libraryStorage);
  app.use("/api/v1/npm", mountedNpmCompatRouter);

  // ── Integrated VS Code Web IDE Workbench, Extensions, Models & User Languages ──
  app.use(ideWorkbenchRouter(database, heavyVscodeIdeFeatureGuard));

  registerStaticWebAndDocsServing(app, {
    apiRoot: API_ROOT,
    database,
  });

  // ── Root npm registry fallback (for legacy npm clients using registry root) ──
  app.use("/", mountedNpmCompatRouter);

  // ── JSON 404 fallback for unmatched /api/* routes ──
  app.use("/api", (req, res) => {
    res.status(404).json({ error: `API route not found: ${req.method} ${req.originalUrl}` });
  });

  // ── Global Express 5 JSON Error Handler ──
  app.use((err: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    const httpErr = isHttpError(err) ? err : null;
    const errObj = err as { status?: number; statusCode?: number; type?: string; message?: string } | null;
    const status = httpErr
      ? httpErr.status
      : typeof errObj?.status === "number"
        ? errObj.status
        : typeof errObj?.statusCode === "number"
          ? errObj.statusCode
          : errObj?.type === "entity.too.large"
            ? 413
            : errObj?.type === "entity.parse.failed"
              ? 400
              : 500;
    const isClientError = status >= 400 && status < 500;
    const rawMsg = httpErr ? httpErr.message : errObj?.message;
    const message =
      isClientError && rawMsg
        ? rawMsg
        : process.env["NODE_ENV"] === "production"
          ? "Internal server error"
          : rawMsg || "Internal server error";

    const requestId = req.requestId || (res.locals["requestId"] as string | undefined);
    if (status >= 500) {
      if (process.env["NODE_ENV"] === "production") {
        logger.error("Unhandled API error", {
          type: "http_error",
          requestId,
          method: req.method,
          path: sanitizeUrlForLog(req.originalUrl || req.url || req.path),
          statusCode: status,
          error: err instanceof Error ? err.message : String(err),
        });
      } else {
        logger.error(`[API Error] [${requestId ?? "-"}] ${req.method} ${req.originalUrl}`, {
          type: "http_error",
          requestId,
          method: req.method,
          path: sanitizeUrlForLog(req.originalUrl || req.url || req.path),
          statusCode: status,
          error: err,
        });
      }
    }
    res.status(status).json({
      error: message,
      ...(httpErr?.code ? { code: httpErr.code } : {}),
      ...(httpErr?.details !== undefined ? { details: httpErr.details } : {}),
      ...(requestId ? { requestId } : {}),
    });
  });

  return app;
}
