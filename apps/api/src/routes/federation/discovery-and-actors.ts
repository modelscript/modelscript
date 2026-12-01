// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Request, Response } from "express";
import { Router } from "express";
import type { LibraryDatabase, PostVisibility } from "../../database.js";
import { createAuthorizedFetchVerifier } from "../../middleware/activitypub.js";
import { attachPostProofToNote, serializeActorAssertionMethods } from "../../services/git-sync/federation-signing.js";
import { computeFollowersSyncDigest } from "../../util/activitypub-crypto.js";
import { ed25519PemToMultibase } from "../../util/multikey.js";
import { isCorporateOrAirgapTier } from "../../util/tier-presets.js";
import {
  buildAddressingForVisibility,
  createRequireFederationEnabled,
  isNodeFederationDisabled,
  serializeArtifactAttachment,
} from "./federation-helpers.js";

export function createDiscoveryAndActorsRouter(db: LibraryDatabase, publicUrl: string): Router {
  const router = Router();
  const authorizedFetchVerifier = createAuthorizedFetchVerifier(db);
  const requireFederationEnabled = createRequireFederationEnabled(db);

  // ── WebFinger (RFC 7033 / ActivityPub Discovery) ──────────────────

  router.get("/.well-known/webfinger", requireFederationEnabled, (req: Request, res: Response) => {
    const resource = req.query["resource"] as string;

    if (!resource || !resource.startsWith("acct:")) {
      res.status(400).json({ error: "Invalid or missing resource parameter. Must be acct:username@domain" });
      return;
    }

    const acct = resource.replace("acct:", "");
    const [username] = acct.split("@");

    const user = db.getUserByUsername(username as string);

    if (!user) {
      res.status(404).json({ error: "User not found" });
      return;
    }

    // Retrieve the full user with federation fields
    const fullUser = db.getUserFederationInfo(user.id);

    if (!fullUser || !fullUser.actor_url) {
      res.status(404).json({ error: "User not federated" });
      return;
    }

    res.json({
      subject: resource,
      aliases: [fullUser.actor_url],
      links: [
        {
          rel: "self",
          type: "application/activity+json",
          href: fullUser.actor_url,
        },
      ],
    });
  });

  // ── NodeInfo 2.0 / 2.1 Discovery ──────────────────────────────────

  router.get("/.well-known/nodeinfo", (_req: Request, res: Response) => {
    res.json({
      links: [
        {
          rel: "http://nodeinfo.diaspora.software/ns/schema/2.0",
          href: `${publicUrl}/nodeinfo/2.0`,
        },
        {
          rel: "http://nodeinfo.diaspora.software/ns/schema/2.1",
          href: `${publicUrl}/nodeinfo/2.1`,
        },
      ],
    });
  });

  const handleNodeInfo = (_req: Request, res: Response) => {
    const settings = db.getInstanceSettings();
    const fedDisabled = isNodeFederationDisabled(db);
    const corporateRestricted = isCorporateOrAirgapTier(settings) || fedDisabled;
    const totalUsers = corporateRestricted ? 0 : db.getTotalUsersCount();
    const totalPosts = corporateRestricted ? 0 : db.getTotalPostsCount();
    const customName =
      settings.instanceName && settings.instanceName !== "ModelScript Engineering Hub"
        ? settings.instanceName
        : "ModelScript Network";
    const customDesc =
      settings.instanceDescription &&
      settings.instanceDescription !==
        "Federated polyglot engineering simulation, Modelica, SysML v2, and digital twin platform."
        ? settings.instanceDescription
        : settings.instanceTagline || "The Federated Scientific & Engineering Network";

    res.type('application/json; profile="http://nodeinfo.diaspora.software/ns/schema/2.1#"').json({
      version: "2.1",
      software: {
        name: "modelscript-hub",
        version: "0.1.0",
        repository: corporateRestricted ? "" : "https://github.com/modelscript/modelscript",
      },
      protocols: fedDisabled ? [] : ["activitypub"],
      services: {
        inbound: [],
        outbound: [],
      },
      openRegistrations: !corporateRestricted && settings.registrationMode === "open",
      usage: {
        users: {
          total: totalUsers,
          activeHalfyear: totalUsers,
          activeMonth: totalUsers,
        },
        localPosts: totalPosts,
      },
      metadata: {
        nodeName: customName,
        nodeBadge: settings.instanceBadge,
        nodeTagline: settings.instanceTagline,
        nodeDescription: customDesc,
        brandLogoUrl: settings.brandLogoUrl,
        showPoweredBy: settings.showPoweredBy,
        contactEmail: corporateRestricted ? "" : settings.contactEmail,
        federationMode: fedDisabled ? "disabled" : settings.federationMode,
        registrationMode: settings.registrationMode,
        authorizedFetch: settings.authorizedFetchEnabled,
        vapidPublicKey: corporateRestricted ? "" : db.getInstanceVapidKeys().publicKey,
      },
    });
  };

  router.get("/nodeinfo/2.0", handleNodeInfo);
  router.get("/nodeinfo/2.1", handleNodeInfo);

  // ── Instance Actor Profile & Outbox ───────────────────────────────

  router.get("/actor", requireFederationEnabled, (req: Request, res: Response) => {
    const acceptsActivity = req.accepts("application/activity+json", "application/ld+json", "application/json");
    if (!acceptsActivity) {
      res.status(404).json({ error: "Not found or invalid content type" });
      return;
    }

    const instanceKeys = db.getInstanceKeys();
    const instanceEdKeys = db.getInstanceEd25519Keys();
    const settings = db.getInstanceSettings();
    const brandName = settings.instanceName || "ModelScript Network";
    const actorUrl = `${publicUrl}/actor`;
    const edMultibase = ed25519PemToMultibase(instanceEdKeys.publicKey);

    res.type("application/activity+json").json({
      "@context": [
        "https://www.w3.org/ns/activitystreams",
        "https://w3id.org/security/v1",
        "https://w3id.org/security/data-integrity/v1",
      ],
      id: actorUrl,
      type: "Application",
      preferredUsername: "hub",
      name: brandName,
      summary: "Instance actor for transport-layer signatures",
      inbox: `${actorUrl}/inbox`,
      outbox: `${actorUrl}/outbox`,
      endpoints: {
        sharedInbox: `${actorUrl}/inbox`,
      },
      publicKey: {
        id: `${actorUrl}#main-key`,
        owner: actorUrl,
        publicKeyPem: instanceKeys.publicKey,
      },
      assertionMethod: [
        {
          id: `${actorUrl}#ed25519-key`,
          type: "Multikey",
          controller: actorUrl,
          publicKeyMultibase: edMultibase,
          publicKeyPem: instanceEdKeys.publicKey,
        },
      ],
    });
  });

  router.get("/actor/outbox", requireFederationEnabled, (_req: Request, res: Response) => {
    const actorUrl = `${publicUrl}/actor`;
    res.type("application/activity+json").json({
      "@context": "https://www.w3.org/ns/activitystreams",
      id: `${actorUrl}/outbox`,
      type: "OrderedCollection",
      totalItems: 0,
      orderedItems: [],
    });
  });

  // ── User Actor Profile ────────────────────────────────────────────

  router.get("/users/:username", requireFederationEnabled, authorizedFetchVerifier, (req: Request, res: Response) => {
    const acceptsActivity = req.accepts("application/activity+json", "application/ld+json", "application/json");
    if (!acceptsActivity) {
      res.status(404).json({ error: "Not found or invalid content type" });
      return;
    }

    const username = req.params["username"];
    if (!username) {
      res.status(400).json({ error: "Missing username" });
      return;
    }

    const user = db.getUserByUsername(username as string);
    if (!user) {
      res.status(404).json({ error: "User not found" });
      return;
    }

    const fullUser = db.federation.getActorProfileByUserId(user.id);

    if (!fullUser || !fullUser["actor_url"]) {
      res.status(404).json({ error: "User not federated" });
      return;
    }

    const keys = db.getPublicKeysForUser(fullUser["id"] as number);

    let publicKeys: { id: string; owner: string; publicKeyPem: string }[] = keys.map((k) => ({
      id: `${fullUser["actor_url"]}#${k.key_id_string}`,
      owner: fullUser["actor_url"] as string,
      publicKeyPem: k.public_key_pem,
    }));

    if (publicKeys.length === 0) {
      const rsaKey = (fullUser["rsa_public_key"] as string) || db.ensureUserRSAKeys(fullUser["id"] as number).publicKey;
      publicKeys = [
        {
          id: `${fullUser["actor_url"]}#main-key`,
          owner: fullUser["actor_url"] as string,
          publicKeyPem: rsaKey,
        },
      ];
    }

    const assertionMethod: Record<string, string>[] = [];
    if (fullUser["ed25519_public_key"]) {
      const edMultibase = ed25519PemToMultibase(fullUser["ed25519_public_key"] as string);
      assertionMethod.push({
        id: `${fullUser["actor_url"]}#ed25519-key`,
        type: "Multikey",
        controller: fullUser["actor_url"] as string,
        publicKeyMultibase: edMultibase,
        publicKeyPem: fullUser["ed25519_public_key"] as string,
      });
    }

    const userSigningKeys = serializeActorAssertionMethods(
      fullUser["id"] as number,
      fullUser["actor_url"] as string,
      db,
    );
    for (const usk of userSigningKeys) {
      assertionMethod.push(usk as unknown as Record<string, string>);
    }

    let alsoKnownAs: string[] = [];
    if (typeof fullUser["also_known_as"] === "string" && fullUser["also_known_as"].trim()) {
      try {
        const parsed = JSON.parse(fullUser["also_known_as"] as string);
        if (Array.isArray(parsed)) {
          alsoKnownAs = parsed.map(String).filter(Boolean);
        }
      } catch {
        // Ignore malformed also_known_as JSON
      }
    }

    let propertyAttachments: Record<string, unknown>[] = [];
    if (typeof fullUser["profile_fields"] === "string" && fullUser["profile_fields"].trim()) {
      try {
        const parsed = JSON.parse(fullUser["profile_fields"] as string);
        if (Array.isArray(parsed)) {
          propertyAttachments = parsed
            .filter((f) => f && typeof f.name === "string" && typeof f.value === "string")
            .map((f) => ({
              type: "PropertyValue",
              name: f.name,
              value: f.value,
              verified_at: f.verified_at ?? null,
            }));
        }
      } catch {
        // Ignore malformed profile_fields JSON
      }
    }

    const brandName = db.getInstanceSettings().instanceName || "ModelScript Network";

    res.type("application/activity+json").json({
      "@context": [
        "https://www.w3.org/ns/activitystreams",
        "https://w3id.org/security/v1",
        "https://w3id.org/security/data-integrity/v1",
        {
          manuallyApprovesFollowers: "as:manuallyApprovesFollowers",
          discoverable: "toot:discoverable",
          indexable: "toot:indexable",
          alsoKnownAs: { "@id": "as:alsoKnownAs", "@type": "@id" },
          movedTo: { "@id": "as:movedTo", "@type": "@id" },
          schema: "http://schema.org#",
          PropertyValue: "schema:PropertyValue",
          value: "schema:value",
        },
      ],
      id: fullUser["actor_url"],
      type: "Person",
      preferredUsername: username,
      name: fullUser["display_name"] || username,
      summary: fullUser["bio"] || `Engineer on ${brandName}`,
      inbox: fullUser["inbox_url"],
      outbox: fullUser["outbox_url"],
      followers: `${fullUser["actor_url"]}/followers`,
      following: `${fullUser["actor_url"]}/following`,
      manuallyApprovesFollowers: Boolean(fullUser["locked"]),
      discoverable: Boolean(fullUser["discoverable"]),
      indexable: Boolean(fullUser["indexable"]),
      alsoKnownAs: alsoKnownAs.length > 0 ? alsoKnownAs : undefined,
      movedTo: (fullUser["moved_to_actor_url"] as string) || undefined,
      attachment: propertyAttachments.length > 0 ? propertyAttachments : undefined,
      endpoints: {
        sharedInbox: `${publicUrl}/actor/inbox`,
      },
      icon: {
        type: "Image",
        mediaType: "image/jpeg",
        url: fullUser["avatar_url"],
      },
      publicKey: publicKeys.length === 1 ? publicKeys[0] : publicKeys,
      assertionMethod: assertionMethod.length > 0 ? assertionMethod : undefined,
      signing_verified: Boolean(fullUser["signing_verified"]),
    });
  });

  // ── User Outbox (W3C ActivityPub §5.3) ─────────────────────────────

  router.get(
    "/users/:username/outbox",
    requireFederationEnabled,
    authorizedFetchVerifier,
    (req: Request, res: Response) => {
      const username = req.params["username"];
      const user = db.getUserByUsername(username as string);
      if (!user) {
        res.status(404).json({ error: "User not found" });
        return;
      }

      const fullUser = db.getUserFederationInfo(user.id);

      if (!fullUser || !fullUser.actor_url) {
        res.status(404).json({ error: "User not federated" });
        return;
      }

      const outboxUrl = (fullUser.outbox_url as string) || `${fullUser.actor_url}/outbox`;
      const totalCount = db.getUserOutboxCount(user.id);
      const isPage = req.query["page"] === "true" || req.query["page"] === "1";

      if (!isPage) {
        res.type("application/activity+json").json({
          "@context": "https://www.w3.org/ns/activitystreams",
          id: outboxUrl,
          type: "OrderedCollection",
          totalItems: totalCount,
          first: `${outboxUrl}?page=true`,
          last: `${outboxUrl}?page=true`,
        });
        return;
      }

      const limit = Math.min(Number(req.query["limit"]) || 20, 100);
      const offset = Math.max(Number(req.query["offset"]) || 0, 0);
      const posts = db.getUserOutboxPosts(user.id, limit, offset);

      const orderedItems = posts.map((post) => {
        const apPostId = post.ap_id || `${fullUser.actor_url}/posts/${post.id}`;
        const visibility = (post.visibility as PostVisibility) || "public";
        const addressing = buildAddressingForVisibility(visibility, fullUser.actor_url as string);
        const poll = db.getPostPoll(post.id);

        const noteObject: Record<string, unknown> = {
          id: apPostId,
          type: poll ? "Question" : "Note",
          attributedTo: fullUser.actor_url,
          content: post.content || "",
          url: post.url || apPostId,
          published: post.created_at,
          to: addressing.to,
          cc: addressing.cc,
        };

        if (poll) {
          const pollField = poll.multiple ? "anyOf" : "oneOf";
          noteObject[pollField] = poll.options.map((opt) => ({
            type: "Note",
            name: opt.title,
            replies: {
              type: "Collection",
              totalItems: opt.votes_count,
            },
          }));
          if (poll.expires_at) {
            noteObject["endTime"] = poll.expires_at;
          }
        }

        if (post.metadata?.contentWarning) {
          noteObject["summary"] = post.metadata.contentWarning;
        }

        if (post.artifact_view_id) {
          const artifact = db.getArtifactView(post.artifact_view_id);
          const attachment = serializeArtifactAttachment(artifact, publicUrl);
          if (attachment) {
            noteObject["attachment"] = [attachment];
          }
        }

        const hasProof = attachPostProofToNote(post.id, noteObject, db);

        return {
          "@context": [
            "https://www.w3.org/ns/activitystreams",
            ...(hasProof ? ["https://w3id.org/security/data-integrity/v1"] : []),
            {
              modelscript: "https://modelscript.net/ns#",
              viewType: "modelscript:viewType",
              viewConfig: "modelscript:viewConfig",
              sourceType: "modelscript:sourceType",
            },
          ],
          id: `${apPostId}/activity`,
          type: "Create",
          actor: fullUser.actor_url,
          published: post.created_at,
          to: addressing.to,
          cc: addressing.cc,
          object: noteObject,
        };
      });

      res.type("application/activity+json").json({
        "@context": "https://www.w3.org/ns/activitystreams",
        id: `${outboxUrl}?page=true`,
        type: "OrderedCollectionPage",
        partOf: outboxUrl,
        totalItems: totalCount,
        orderedItems,
      });
    },
  );

  // ── Followers & Following Collections (W3C §5.4 + FEP-8fcf) ────────

  router.get(
    "/users/:username/followers",
    requireFederationEnabled,
    authorizedFetchVerifier,
    (req: Request, res: Response) => {
      const username = req.params["username"];
      const user = db.getUserByUsername(username as string);
      if (!user) {
        res.status(404).json({ error: "User not found" });
        return;
      }

      const fullUser = db.getUserFederationInfo(user.id);

      if (!fullUser || !fullUser.actor_url) {
        res.status(404).json({ error: "User not federated" });
        return;
      }

      const followersUrl = `${fullUser.actor_url}/followers`;
      const totalCount = db.getUserFollowerActorsCount(user.id);
      const isPage = req.query["page"] === "true" || req.query["page"] === "1";

      if (!isPage) {
        res.type("application/activity+json").json({
          "@context": "https://www.w3.org/ns/activitystreams",
          id: followersUrl,
          type: "OrderedCollection",
          totalItems: totalCount,
          first: `${followersUrl}?page=true`,
        });
        return;
      }

      const limit = Math.min(Number(req.query["limit"]) || 50, 100);
      const offset = Math.max(Number(req.query["offset"]) || 0, 0);
      const followerActors = db.getUserFollowerActors(user.id, limit, offset);

      res.type("application/activity+json").json({
        "@context": "https://www.w3.org/ns/activitystreams",
        id: `${followersUrl}?page=true`,
        type: "OrderedCollectionPage",
        partOf: followersUrl,
        totalItems: totalCount,
        orderedItems: followerActors,
      });
    },
  );

  router.get(
    "/users/:username/followers/synchronization",
    requireFederationEnabled,
    authorizedFetchVerifier,
    (req: Request, res: Response) => {
      const username = req.params["username"];
      const user = db.getUserByUsername(username as string);
      if (!user) {
        res.status(404).json({ error: "User not found" });
        return;
      }
      const fullUser = db.getUserFederationInfo(user.id);
      if (!fullUser || !fullUser.actor_url) {
        res.status(404).json({ error: "User not federated" });
        return;
      }

      const domainParam = (req.query["domain"] as string | undefined)?.trim().toLowerCase();
      let remoteDomain = domainParam || "";
      const signedActor = (req as Request & { actorId?: string | undefined }).actorId;
      if (!remoteDomain && signedActor) {
        try {
          remoteDomain = new URL(signedActor).hostname.toLowerCase();
        } catch {
          // Ignore invalid actor URI when deriving remote domain
        }
      }

      const followerActors = remoteDomain
        ? db.federation.getFollowerActorsByDomain(user.id, remoteDomain)
        : db.getUserFollowerActors(user.id, 500, 0);

      res.type("application/activity+json").json({
        "@context": "https://www.w3.org/ns/activitystreams",
        id: `${fullUser.actor_url}/followers/synchronization`,
        type: "OrderedCollectionPage",
        partOf: `${fullUser.actor_url}/followers`,
        orderedItems: followerActors,
        digest: computeFollowersSyncDigest(followerActors),
      });
    },
  );

  router.get(
    "/users/:username/following",
    requireFederationEnabled,
    authorizedFetchVerifier,
    (req: Request, res: Response) => {
      const username = req.params["username"];
      const user = db.getUserByUsername(username as string);
      if (!user) {
        res.status(404).json({ error: "User not found" });
        return;
      }

      const fullUser = db.getUserFederationInfo(user.id);

      if (!fullUser || !fullUser.actor_url) {
        res.status(404).json({ error: "User not federated" });
        return;
      }

      const followingUrl = `${fullUser.actor_url}/following`;
      const totalCount = db.getUserFollowingActorsCount(user.id);
      const isPage = req.query["page"] === "true" || req.query["page"] === "1";

      if (!isPage) {
        res.type("application/activity+json").json({
          "@context": "https://www.w3.org/ns/activitystreams",
          id: followingUrl,
          type: "OrderedCollection",
          totalItems: totalCount,
          first: `${followingUrl}?page=true`,
        });
        return;
      }

      const limit = Math.min(Number(req.query["limit"]) || 50, 100);
      const offset = Math.max(Number(req.query["offset"]) || 0, 0);
      const followingActors = db.getUserFollowingActors(user.id, limit, offset);

      res.type("application/activity+json").json({
        "@context": "https://www.w3.org/ns/activitystreams",
        id: `${followingUrl}?page=true`,
        type: "OrderedCollectionPage",
        partOf: followingUrl,
        totalItems: totalCount,
        orderedItems: followingActors,
      });
    },
  );

  return router;
}
