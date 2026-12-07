// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Request, Response } from "express";
import { Router, json } from "express";
import type { LibraryDatabase } from "../../database.js";
import {
  createActivityPubVerifier,
  defaultInboxLimiter,
  invalidateCachedPublicKey,
} from "../../middleware/activitypub.js";
import { pinRemoteActorSigningKeys, verifyInboundNoteProof } from "../../services/git-sync/federation-signing.js";
import { sendSignedRequest } from "../../util/activitypub-crypto.js";
import { sanitizeRemoteHtml } from "../../util/html-sanitizer.js";
import { logger } from "../../util/logger.js";
import { isPublicDbModeEnabled } from "../../util/public-db-mode.js";
import { assertSafePublicUrl } from "../../util/ssrf.js";
import {
  inferVisibilityFromAddressing,
  parseInboundMlControlPlaneActivity,
  resolveActorHandle,
} from "./federation-helpers.js";

function ingestRemoteNoteOrQuestion(
  db: LibraryDatabase,
  publicUrl: string,
  note: Record<string, unknown>,
  authorUserId: number,
  remoteDomain: string,
  isSilencedFlag: boolean,
  parentActivity?: Record<string, unknown>,
): { id: number | string } | null {
  const noteId = typeof note["id"] === "string" ? note["id"] : "";
  if (!noteId) return null;

  // Drop non-public / direct / followers-only ActivityPub Notes across all editions so remote DMs are never persisted
  const visibility = inferVisibilityFromAddressing(note, parentActivity);
  const explicitNoteVis = typeof note["visibility"] === "string" ? note["visibility"].trim().toLowerCase() : undefined;
  if (
    note["directMessage"] === true ||
    (explicitNoteVis && explicitNoteVis !== "public" && explicitNoteVis !== "unlisted") ||
    (visibility !== "public" && visibility !== "unlisted") ||
    (isPublicDbModeEnabled() && visibility !== "public")
  ) {
    logger.info("[Federation] Dropping non-public/direct/followers-only inbound Note/Question", {
      noteId,
      visibility,
      remoteDomain,
    });
    return null;
  }

  const existing = db.getPostByApId(noteId);
  if (existing) return { id: existing.id };

  const rawContent = typeof note["content"] === "string" ? note["content"] : "";
  const content = sanitizeRemoteHtml(rawContent);
  const domainPolicy = db.getDomainTier(remoteDomain);
  const isSilenced = isSilencedFlag || domainPolicy.tier === "silence" ? 1 : 0;

  let artifactViewId: number | string | undefined;
  if (!domainPolicy.rejectMedia) {
    const rawAttachments = Array.isArray(note["attachment"])
      ? note["attachment"]
      : note["attachment"]
        ? [note["attachment"]]
        : [];

    for (const att of rawAttachments) {
      if (att && typeof att === "object") {
        const attObj = att as Record<string, unknown>;
        const mediaType = String(attObj["mediaType"] || attObj["mimeType"] || "").toLowerCase();
        const rawAttUrl = attObj["url"];
        const attUrl =
          typeof rawAttUrl === "string"
            ? rawAttUrl
            : typeof (rawAttUrl as { href?: string } | undefined)?.href === "string"
              ? (rawAttUrl as { href: string }).href
              : "";
        const lowerUrl = attUrl.toLowerCase();

        let viewType: string | null = typeof attObj["viewType"] === "string" ? attObj["viewType"] : null;
        let sourceType: string = typeof attObj["sourceType"] === "string" ? attObj["sourceType"] : "federated";

        if (!viewType) {
          if (
            mediaType === "model/step" ||
            mediaType === "application/step" ||
            lowerUrl.endsWith(".step") ||
            lowerUrl.endsWith(".stp")
          ) {
            viewType = "cad-step";
            sourceType = "step";
          } else if (
            mediaType.includes("gltf") ||
            lowerUrl.endsWith(".glb") ||
            lowerUrl.endsWith(".gltf") ||
            lowerUrl.endsWith(".usdz")
          ) {
            viewType = "3d-model";
            sourceType = "gltf";
          } else if (mediaType.includes("vegalite") || mediaType.includes("chart")) {
            viewType = "simulation-plot";
            sourceType = "vegalite";
          } else if (mediaType === "text/x-modelica" || lowerUrl.endsWith(".mo")) {
            viewType = "modelica-code";
            sourceType = "modelica";
          } else if (mediaType.includes("fmu") || lowerUrl.endsWith(".fmu")) {
            viewType = "fmu";
            sourceType = "fmu";
          } else if (mediaType === "application/pdf") {
            viewType = "pdf";
            sourceType = "document";
          } else if (mediaType.startsWith("image/")) {
            viewType = "picture";
            sourceType = "image";
          }
        }

        if (viewType && attUrl) {
          try {
            const safeUrl = assertSafePublicUrl(attUrl);
            const config =
              typeof attObj["viewConfig"] === "object" && attObj["viewConfig"] !== null
                ? { ...(attObj["viewConfig"] as Record<string, unknown>) }
                : {};
            config["url"] = safeUrl.href;
            config["proxiedUrl"] = `${publicUrl}/api/v1/federation/media-proxy?url=${encodeURIComponent(safeUrl.href)}`;
            const iconObj = attObj["icon"] as { url?: string } | undefined;
            if (iconObj?.url) {
              config["thumbnailUrl"] = iconObj.url;
            }

            artifactViewId = db.createArtifactView(
              authorUserId,
              viewType,
              sourceType,
              JSON.stringify(config),
              typeof attObj["name"] === "string" ? attObj["name"] : "Federated Engineering Artifact",
              iconObj?.url || null,
              safeUrl.href,
            );
            break;
          } catch {
            // Discard unsafe attachment URLs
          }
        }
      }
    }
  }

  let replyToId: number | string | undefined;
  if (typeof note["inReplyTo"] === "string") {
    const parentPost = db.getPostByApId(note["inReplyTo"]);
    if (parentPost) {
      replyToId = parentPost.id;
    }
  }

  // If this is a poll vote reply (Note with name matching an option on a parent Question)
  if (replyToId && typeof note["name"] === "string" && note["name"].trim()) {
    const parentPoll = db.getPostPoll(replyToId);
    if (parentPoll) {
      const optionIdx = parentPoll.options.findIndex(
        (o) => o.title.toLowerCase() === String(note["name"]).trim().toLowerCase(),
      );
      if (optionIdx !== -1) {
        const voterActor =
          typeof parentActivity?.["actor"] === "string" && parentActivity["actor"].trim()
            ? (parentActivity["actor"] as string).trim()
            : typeof note["attributedTo"] === "string"
              ? (note["attributedTo"] as string).trim()
              : undefined;
        if (voterActor) {
          db.votePostPoll(replyToId, [optionIdx], null, voterActor);
        }
      }
    }
  }

  const rawSummary = typeof note["summary"] === "string" ? note["summary"].trim() : undefined;
  const contentWarning = rawSummary ? sanitizeRemoteHtml(rawSummary) : undefined;
  const postMetadata = contentWarning ? { contentWarning } : undefined;

  const newPost = db.createPost(
    authorUserId,
    content,
    artifactViewId,
    replyToId,
    undefined,
    undefined,
    noteId,
    typeof note["url"] === "string" ? note["url"] : noteId,
    undefined,
    undefined,
    postMetadata,
    undefined,
    isSilenced,
    contentWarning ? 1 : 0,
    contentWarning,
    visibility,
  );

  // If Question (federated poll), persist options
  const oneOf = Array.isArray(note["oneOf"]) ? note["oneOf"] : null;
  const anyOf = Array.isArray(note["anyOf"]) ? note["anyOf"] : null;
  const rawPollOptions = oneOf || anyOf;
  if (rawPollOptions && rawPollOptions.length >= 2) {
    const parsedOptions = rawPollOptions
      .map((opt) => {
        if (!opt || typeof opt !== "object") return null;
        const o = opt as Record<string, unknown>;
        const title = typeof o["name"] === "string" ? o["name"].trim() : "";
        const replies = o["replies"] as { totalItems?: number } | undefined;
        const votesCount = Number(replies?.totalItems || 0);
        return title ? { title, votes_count: votesCount } : null;
      })
      .filter((o): o is { title: string; votes_count: number } => o !== null);
    if (parsedOptions.length >= 2) {
      const expiresAt =
        typeof note["endTime"] === "string"
          ? note["endTime"]
          : typeof note["closed"] === "string"
            ? note["closed"]
            : null;
      try {
        db.createPostPoll(newPost.id, parsedOptions, expiresAt, Boolean(anyOf));
      } catch {
        // Poll creation is best-effort for federated Question objects
      }
    }
  }

  if (replyToId) {
    const parent = db.getPost(replyToId);
    if (parent && parent.author_id) {
      db.createNotification(parent.author_id, authorUserId, "reply", newPost.id);
    }
  }

  // Check for cryptographic DataIntegrityProof on inbound note
  const proof = (note["proof"] || (note["object"] as Record<string, unknown> | undefined)?.["proof"]) as
    Record<string, unknown> | undefined;
  if (proof) {
    try {
      const verifyResult = verifyInboundNoteProof(note, authorUserId, db);
      if (verifyResult.valid) {
        const unsignedNote = { ...note };
        delete unsignedNote["proof"];
        db.recordSignedPostEvidence({
          postId: String(newPost.id),
          rev: 1,
          payloadJson: JSON.stringify(unsignedNote),
          proofJson: JSON.stringify(proof),
          keyId: verifyResult.keyId ?? null,
        });
      }
    } catch (err) {
      logger.warn("[Federation] Inbound note proof verification failed", { error: err });
    }
  }

  return { id: newPost.id };
}

export function createInboxActivityHandler(db: LibraryDatabase, publicUrl: string) {
  return async (req: Request, res: Response) => {
    const username = req.params["username"];
    const activity = req.body;
    const remoteActorUrl = (req as Request & { actorId?: string | undefined }).actorId;
    const verifiedKeyId = (req as Request & { activityPubVerifiedKeyId?: string | undefined }).activityPubVerifiedKeyId;
    const remoteActorProfile = (req as Request & { actorProfile?: Record<string, unknown> | undefined }).actorProfile;

    if (activity?.actor !== undefined && typeof activity.actor !== "string") {
      res.status(400).json({ error: "Activity actor must be a string URI" });
      return;
    }

    if (activity?.actor && remoteActorUrl && typeof activity.actor === "string" && activity.actor !== remoteActorUrl) {
      res.status(403).json({ error: "Actor mismatch between HTTP signature and activity payload" });
      return;
    }

    if (verifiedKeyId && activity?.actor && typeof activity.actor === "string") {
      const keyActorPrefix = verifiedKeyId.split("#")[0];
      if (keyActorPrefix && keyActorPrefix !== activity.actor) {
        res.status(403).json({ error: "Signature keyId does not belong to activity actor" });
        return;
      }
    }

    let fullLocalUser: ReturnType<typeof db.getUserFederationInfo> | null = null;
    if (username) {
      const localUser = db.getUserByUsername(username as string);
      if (!localUser) {
        res.status(404).json({ error: "User not found" });
        return;
      }

      fullLocalUser = db.getUserFederationInfo(localUser.id);
      if (!fullLocalUser || !fullLocalUser.actor_url) {
        res.status(400).json({ error: "User not federated" });
        return;
      }
    }

    if (!remoteActorUrl) {
      res.status(202).send();
      return;
    }

    let remoteDomain = "unknown";
    try {
      remoteDomain = new URL(remoteActorUrl).hostname.toLowerCase();
    } catch {
      // Keep default "unknown" domain if actor URL is invalid
    }

    // Upsert the remote user in our database
    const remoteUser = db.getOrCreateRemoteUser(remoteActorUrl as string, remoteActorProfile);

    try {
      const mlControlPlane =
        activity?.type === "Create"
          ? parseInboundMlControlPlaneActivity(activity as Record<string, unknown>)
          : ({ matched: false, valid: false } as const);

      if (activity.type === "Follow" && fullLocalUser) {
        const isLocked = Boolean(fullLocalUser.locked);
        if (isLocked) {
          // Hold follow in pending state and notify user
          db.followUser(remoteUser.id, fullLocalUser.id as number, "pending");
          db.createNotification(fullLocalUser.id as number, remoteUser.id, "follow_request");
        } else {
          // Record the follow as accepted and auto-reply with Accept
          db.followUser(remoteUser.id, fullLocalUser.id as number, "accepted");

          const acceptActivity = {
            "@context": "https://www.w3.org/ns/activitystreams",
            id: `${fullLocalUser.actor_url}#accept-${Date.now()}`,
            type: "Accept",
            actor: fullLocalUser.actor_url,
            object: activity,
          };

          const targetInbox =
            (remoteActorProfile?.["endpoints"] as { sharedInbox?: string | undefined } | undefined)?.sharedInbox ||
            (remoteActorProfile?.["sharedInbox"] as string) ||
            (remoteActorProfile?.["inbox"] as string) ||
            `${remoteActorUrl}/inbox`;

          const instanceKeys = db.getInstanceKeys();
          const transportKey = instanceKeys.privateKey;
          const transportKeyId = `${publicUrl}/actor#main-key`;

          sendSignedRequest(targetInbox, acceptActivity, transportKeyId, transportKey, db).catch((err) =>
            logger.error("Failed to send Accept activity", { error: err }),
          );
        }
      } else if (activity.type === "Accept") {
        // Check if this Accept is from a federated Relay actor
        const matchedRelay = db.getFederationRelayByActor(remoteActorUrl);
        if (matchedRelay) {
          db.updateFederationRelayState(matchedRelay.id, "accepted", null);
        }
        if (
          fullLocalUser &&
          activity.object &&
          (activity.object.type === "Follow" || typeof activity.object === "string")
        ) {
          db.updateFollowState(fullLocalUser.id as number, remoteUser.id, "accepted");
        }
      } else if (activity.type === "Reject") {
        const matchedRelay = db.getFederationRelayByActor(remoteActorUrl);
        if (matchedRelay) {
          db.updateFederationRelayState(matchedRelay.id, "rejected", "Relay rejected Follow subscription");
        }
        if (
          fullLocalUser &&
          activity.object &&
          (activity.object.type === "Follow" || typeof activity.object === "string")
        ) {
          db.updateFollowState(fullLocalUser.id as number, remoteUser.id, "rejected");
        }
      } else if (activity.type === "Undo") {
        if (activity.object && activity.object.type === "Follow" && fullLocalUser) {
          db.unfollowUser(remoteUser.id, fullLocalUser.id as number);
        } else if (activity.object && activity.object.type === "Like") {
          const targetApId =
            typeof activity.object.object === "string" ? activity.object.object : activity.object.object?.id;
          if (targetApId) {
            const post = db.getPostByApId(targetApId);
            if (post) {
              db.unlikePost(remoteUser.id, post.id);
            }
          }
        } else if (activity.object && activity.object.type === "Announce") {
          const announceApId = typeof activity.object.id === "string" ? activity.object.id : undefined;
          if (announceApId) {
            db.deletePostByApId(announceApId, remoteUser.id);
          }
          const targetApId =
            typeof activity.object.object === "string" ? activity.object.object : activity.object.object?.id;
          if (targetApId) {
            const post = db.getPostByApId(targetApId);
            if (post) {
              const repostId = db.federation.findRepostId(remoteUser.id, post.id);
              if (repostId) {
                db.deletePost(repostId);
              }
            }
          }
        } else if (activity.object && activity.object.type === "Block" && fullLocalUser) {
          if (!isPublicDbModeEnabled()) {
            db.unblockUser(remoteUser.id, fullLocalUser.id as number);
          }
        }
      } else if (activity.type === "Block") {
        if (!isPublicDbModeEnabled()) {
          const targetUri = typeof activity.object === "string" ? activity.object : activity.object?.id;
          const targetUser = fullLocalUser || (targetUri ? db.getUserByActorUrl(targetUri) : undefined);
          if (targetUser) {
            db.blockUser(remoteUser.id, targetUser.id as number);
          }
        }
      } else if (activity.type === "Move") {
        const rawTarget = activity.target || activity.object;
        const targetActorUrl = typeof rawTarget === "string" ? rawTarget : rawTarget?.id;
        if (typeof targetActorUrl === "string" && targetActorUrl.trim()) {
          let targetAlsoKnownAs: string[] = [];
          let targetProfile:
            | {
                username?: string | undefined;
                displayName?: string | undefined;
                inboxUrl?: string | undefined;
                sharedInboxUrl?: string | undefined;
                publicKey?: string | undefined;
              }
            | undefined;

          // Authoritatively verify target actor's identity and alsoKnownAs claim per ActivityPub spec
          const localTarget = db.getUserByActorUrl(targetActorUrl);
          if (localTarget) {
            const info = db.getUserFederationInfo(localTarget.id);
            if (info?.also_known_as) {
              try {
                const parsed = JSON.parse(info.also_known_as);
                if (Array.isArray(parsed)) targetAlsoKnownAs = parsed.map(String);
              } catch {
                // Ignore malformed also_known_as JSON on migration target
              }
            }
          } else {
            try {
              const resolved = await resolveActorHandle(targetActorUrl, db);
              if (resolved && resolved.actor) {
                const rawAliases = resolved.actor["alsoKnownAs"];
                if (Array.isArray(rawAliases)) {
                  targetAlsoKnownAs = rawAliases.map(String);
                }
                const endpoints = resolved.actor["endpoints"] as Record<string, string> | undefined;
                const pk = resolved.actor["publicKey"] as { publicKeyPem?: string } | undefined;
                targetProfile = {
                  username: resolved.actor["preferredUsername"] as string,
                  displayName: resolved.actor["name"] as string,
                  inboxUrl: resolved.actor["inbox"] as string,
                  sharedInboxUrl: endpoints?.["sharedInbox"] || (resolved.actor["sharedInbox"] as string),
                  publicKey: pk?.publicKeyPem,
                };
              }
            } catch {
              // Proceed with actor move even if remote target profile fetch fails
            }
          }

          db.executeInboundActorMove(remoteActorUrl, targetActorUrl, targetAlsoKnownAs, targetProfile);
        }
      } else if (activity.type === "Like") {
        const targetApId = typeof activity.object === "string" ? activity.object : activity.object?.id;
        if (targetApId) {
          const post = db.getPostByApId(targetApId);
          if (post) {
            db.likePost(remoteUser.id, post.id);
          }
        }
      } else if (activity.type === "Announce") {
        const matchedRelay = db.getFederationRelayByActor(remoteActorUrl);
        if (matchedRelay && matchedRelay.state === "accepted") {
          db.incrementRelayStats(matchedRelay.id, "received");
          if (
            activity.object &&
            typeof activity.object === "object" &&
            (activity.object.type === "Note" || activity.object.type === "Question")
          ) {
            const noteObj = activity.object as Record<string, unknown>;
            const attributedTo = typeof noteObj["attributedTo"] === "string" ? noteObj["attributedTo"] : remoteActorUrl;
            let originDomain = remoteDomain;
            try {
              const parsedAuthor = new URL(attributedTo);
              if (parsedAuthor.protocol !== "https:" && parsedAuthor.protocol !== "http:") {
                res.status(400).json({ error: "Invalid attributedTo protocol" });
                return;
              }
              originDomain = parsedAuthor.hostname.toLowerCase();
            } catch {
              res.status(400).json({ error: "Invalid attributedTo URL" });
              return;
            }

            // Block relays from relaying notes attributed to local users on this instance
            const localHost = req.get("host")?.toLowerCase();
            const publicHost = process.env["PUBLIC_URL"]
              ? new URL(process.env["PUBLIC_URL"]).hostname.toLowerCase()
              : undefined;
            if (
              originDomain === localHost ||
              originDomain === publicHost ||
              originDomain === "localhost" ||
              originDomain === "127.0.0.1"
            ) {
              res.status(403).json({ error: "Relaying local-origin activities is not permitted" });
              return;
            }

            if (!db.isDomainSuspended(originDomain)) {
              const noteAuthor = db.getOrCreateRemoteUser(attributedTo);
              const isSilenced = Boolean((req as Request & { isDomainSilenced?: boolean }).isDomainSilenced);
              ingestRemoteNoteOrQuestion(db, publicUrl, noteObj, noteAuthor.id, originDomain, isSilenced, activity);
            }
          }
        } else {
          const targetApId = typeof activity.object === "string" ? activity.object : activity.object?.id;
          if (targetApId) {
            const post = db.getPostByApId(targetApId);
            if (post) {
              db.createPost(
                remoteUser.id,
                null,
                undefined,
                undefined,
                undefined,
                post.id,
                activity.id,
                activity.url || activity.id,
              );
              db.createNotification(post.author_id, remoteUser.id, "repost", post.id);
            }
          }
        }
      } else if (activity.type === "Delete") {
        const targetApId = typeof activity.object === "string" ? activity.object : activity.object?.id;
        if (targetApId) {
          db.deletePostByApId(targetApId, remoteUser.id);
          try {
            const parsed = new URL(targetApId as string, "http://localhost");
            const prefix = "/libraries/";
            const idx = parsed.pathname.indexOf(prefix);
            if (idx !== -1) {
              const rest = parsed.pathname.slice(idx + prefix.length);
              const lastSlash = rest.lastIndexOf("/");
              if (lastSlash > 0 && lastSlash < rest.length - 1) {
                db.deleteRemotePackage(
                  decodeURIComponent(rest.slice(0, lastSlash)),
                  decodeURIComponent(rest.slice(lastSlash + 1)),
                  remoteActorUrl as string,
                );
              }
            }
          } catch {
            // ignore invalid URI
          }
        }
      } else if (
        activity.type === "Update" &&
        activity.object &&
        (activity.object.type === "Person" ||
          activity.object.type === "Application" ||
          activity.object.type === "Service" ||
          activity.object.type === "Organization" ||
          activity.object.type === "Group")
      ) {
        const actorObj = activity.object as Record<string, unknown>;
        if (!actorObj["id"] || actorObj["id"] === remoteActorUrl) {
          invalidateCachedPublicKey(remoteActorUrl);
          db.updateRemoteActorProfile(remoteActorUrl, actorObj);
          pinRemoteActorSigningKeys(remoteActorUrl, actorObj, db);
        }
      } else if (
        activity.type === "Update" &&
        activity.object &&
        (activity.object.type === "Note" || activity.object.type === "Question")
      ) {
        const note = activity.object;
        const noteRecord = note as Record<string, unknown>;
        const hasAddressing =
          noteRecord["to"] !== undefined ||
          noteRecord["cc"] !== undefined ||
          activity.to !== undefined ||
          activity.cc !== undefined;
        const updateVis = hasAddressing
          ? inferVisibilityFromAddressing(noteRecord, activity as Record<string, unknown>)
          : "public";
        const explicitUpdateVis =
          typeof noteRecord["visibility"] === "string" ? noteRecord["visibility"].trim().toLowerCase() : undefined;
        if (
          noteRecord["directMessage"] === true ||
          (explicitUpdateVis && explicitUpdateVis !== "public" && explicitUpdateVis !== "unlisted") ||
          (updateVis !== "public" && updateVis !== "unlisted") ||
          (isPublicDbModeEnabled() && updateVis !== "public")
        ) {
          res.status(202).send();
          return;
        }
        if (note.id && typeof note.content === "string") {
          db.updatePostContentByApId(note.id, sanitizeRemoteHtml(note.content), remoteUser.id);
        }
        if (note.id && (Array.isArray(note.oneOf) || Array.isArray(note.anyOf))) {
          const existingPost = db.getPostByApId(note.id);
          if (existingPost && existingPost.author_id === remoteUser.id) {
            const rawOpts = (note.oneOf || note.anyOf) as Record<string, unknown>[];
            const parsedOpts = rawOpts
              .map((o) => ({
                title: typeof o["name"] === "string" ? o["name"].trim() : "",
                votes_count: Number((o["replies"] as { totalItems?: number } | undefined)?.totalItems || 0),
              }))
              .filter((o) => o.title.length > 0);
            if (parsedOpts.length >= 2) {
              db.createPostPoll(
                existingPost.id,
                parsedOpts,
                note.endTime || note.closed || null,
                Array.isArray(note.anyOf),
              );
            }
          }
        }
      } else if (activity.type === "Flag") {
        if (isPublicDbModeEnabled()) {
          res.status(202).send();
          return;
        }
        // Respect domain-level reject_reports policy
        const domainPolicy = db.getDomainTier(remoteDomain);
        if (domainPolicy.rejectReports) {
          res.status(202).send();
          return;
        }

        const rawObjects = Array.isArray(activity.object) ? activity.object : [activity.object];
        const flagReason =
          typeof activity.content === "string" && activity.content.trim()
            ? activity.content.trim()
            : "Federated ActivityPub Flag report";
        let reportedPostId: number | string | undefined;
        let reportedUserId: number | undefined;

        for (const obj of rawObjects) {
          const objUri = typeof obj === "string" ? obj : obj?.id;
          if (!objUri || typeof objUri !== "string") continue;
          const matchedPost = db.getPostByApId(objUri);
          if (matchedPost) {
            reportedPostId = matchedPost.id;
            reportedUserId = matchedPost.author_id;
          } else if (fullLocalUser && !reportedUserId) {
            reportedUserId = fullLocalUser.id as number;
          }
        }

        const report = db.createContentReport(remoteUser.id, {
          postId: reportedPostId,
          targetUserId: reportedUserId ?? (fullLocalUser?.id as number | undefined),
          reason: flagReason,
          details: `Federated Flag from ${remoteActorUrl}`,
          category: "federated_flag",
        });

        db.logAudit({
          actorId: remoteUser.id,
          action: "federated_flag_received",
          resourceType: reportedPostId ? "post" : "user",
          resourceId: String(reportedPostId ?? reportedUserId ?? "unknown"),
          ipAddress: (req.headers["x-forwarded-for"] as string) || req.ip,
          details: { reportId: report.id, remoteActor: remoteActorUrl, reason: flagReason },
        });
      } else if (mlControlPlane.matched) {
        if (!mlControlPlane.valid) {
          logger.warn(
            `[Federation] Rejected invalid ML control-plane activity from ${remoteActorUrl}: ${mlControlPlane.error}`,
          );
          res.status(400).json({ error: mlControlPlane.error });
          return;
        }

        if (mlControlPlane.kind === "release") {
          const { release } = mlControlPlane;
          logger.info(
            `[Federation] Accepted ${release.type} '${release.packageName}@${release.version}' (cid=${release.manifestCid}) from ${remoteActorUrl}`,
          );
          if (release.type === "msnet:MemoryShardRelease") {
            try {
              const memContract = {
                embedderId: release.embedderId ?? "unknown",
                embedderHash: release.manifestCid,
                vectorDim: 256,
              };
              const governance = {
                allowRag: true,
                allowPretrain: false,
                allowPosttrain: false,
                tenantScope: "public",
              };
              db.memory.upsertFederatedMemoryShardManifest({
                shardId: release.manifestCid,
                recipeName: release.packageName,
                recipeVersion: release.version,
                originNode: release.originNode,
                signerPubkey: release.signerPubkey ?? "",
                memoryContractJson: JSON.stringify(memContract),
                aiGovernanceJson: JSON.stringify(governance),
                provenanceJson: JSON.stringify({
                  releaseId: release.id,
                  mirrorUrl: release.mirrorUrl ?? null,
                  remoteActor: remoteActorUrl,
                  formalCertSummary: release.formalCertSummary ?? null,
                  independentReproductions: 0,
                }),
              });
            } catch (persistErr) {
              logger.warn(`[Federation] Failed to persist memory shard manifest '${release.manifestCid}'`, {
                error: persistErr,
              });
            }
          }
          db.logAudit({
            actorId: remoteUser.id,
            action: "federated_ml_release_received",
            resourceType: "ml_release",
            resourceId: release.id,
            ipAddress: (req.headers["x-forwarded-for"] as string) || req.ip,
            details: {
              type: release.type,
              originNode: release.originNode,
              packageName: release.packageName,
              version: release.version,
              manifestCid: release.manifestCid,
              mirrorUrl: release.mirrorUrl,
              embedderId: release.embedderId,
              formalCertSummary: release.formalCertSummary,
              remoteActor: remoteActorUrl,
            },
          });
        } else {
          const { attestation } = mlControlPlane;
          logger.info(
            `[Federation] Accepted msnet:VerificationAttestation for '${attestation.targetReleaseId}' (cid=${attestation.manifestCid}) from ${remoteActorUrl}`,
          );
          try {
            const allGatesPassed = Boolean(
              attestation.passedGates.gate1 &&
              attestation.passedGates.gate2 &&
              attestation.passedGates.gate3 &&
              attestation.passedGates.gate4,
            );
            db.memory.insertVerificationAttestation({
              targetReleaseId: attestation.targetReleaseId,
              manifestCid: attestation.manifestCid,
              verifierNode: attestation.verifierNode,
              verifierPubkey: attestation.verifierPubkey,
              gate1: Boolean(attestation.passedGates.gate1),
              gate2: Boolean(attestation.passedGates.gate2),
              gate3: Boolean(attestation.passedGates.gate3),
              gate4: Boolean(attestation.passedGates.gate4),
              allGatesPassed,
              verifiedAtIso: attestation.verifiedAtIso,
              proofJson: null,
            });

            if (allGatesPassed) {
              const { independentReproductions } = db.memory.countAttestations(
                attestation.targetReleaseId,
                attestation.manifestCid,
              );
              db.memory.propagateIndependentReproductions(
                attestation.manifestCid,
                attestation.targetReleaseId,
                independentReproductions,
              );
            }
          } catch (attestErr) {
            logger.warn(
              `[Federation] Failed to persist verification attestation for '${attestation.targetReleaseId}'`,
              { error: attestErr },
            );
          }
          db.logAudit({
            actorId: remoteUser.id,
            action: "federated_verification_attestation_received",
            resourceType: "verification_attestation",
            resourceId: attestation.targetReleaseId,
            ipAddress: (req.headers["x-forwarded-for"] as string) || req.ip,
            details: {
              targetReleaseId: attestation.targetReleaseId,
              manifestCid: attestation.manifestCid,
              verifierNode: attestation.verifierNode,
              passedGates: attestation.passedGates,
              verifiedAtIso: attestation.verifiedAtIso,
              remoteActor: remoteActorUrl,
            },
          });
        }
      } else if (
        activity.type === "Create" &&
        activity.object &&
        (activity.object.type === "SoftwareApplication" ||
          (Array.isArray(activity.object.type) && activity.object.type.includes("schema:SoftwareApplication")) ||
          activity.object.packageType === "modelica" ||
          (activity.object.name && activity.object.version && activity.object.checksum))
      ) {
        const pkgObj = activity.object;
        if (pkgObj.name && pkgObj.version) {
          let pkgName = pkgObj.name;
          const mode = process.env["FEDERATION_MODE"];
          let isHubDomain = false;
          try {
            const parsedHost = new URL(publicUrl).hostname;
            isHubDomain = parsedHost === "modelscript.net" || parsedHost.endsWith(".modelscript.net");
          } catch {
            isHubDomain = false;
          }
          if (mode === "curated-hub" || isHubDomain || (process.env["NODE_ENV"] === "production" && mode !== "open")) {
            if (!pkgName.startsWith("@")) {
              try {
                const originHost = new URL(remoteActorUrl as string).hostname;
                pkgName = `@${originHost}/${pkgName}`;
              } catch {
                // Keep original if actorUrl not a full URL
              }
            }
          }

          db.recordRemotePackage({
            name: pkgName,
            version: pkgObj.version,
            actorUrl: remoteActorUrl as string,
            downloadUrl: pkgObj.downloadUrl || pkgObj.url || pkgObj.id || "",
            checksum: pkgObj.checksum || "",
            license: pkgObj.license || null,
            description: pkgObj.description || pkgObj.content || null,
            metadata: JSON.stringify(pkgObj),
          });
        }
      } else if (
        activity.type === "Create" &&
        activity.object &&
        (activity.object.type === "Note" || activity.object.type === "Question")
      ) {
        const note = activity.object as Record<string, unknown>;
        const matchedRelay = db.getFederationRelayByActor(remoteActorUrl);
        if (matchedRelay && matchedRelay.state === "accepted") {
          db.incrementRelayStats(matchedRelay.id, "received");
        } else if (
          typeof note["id"] === "string" &&
          note["id"].startsWith("http") &&
          remoteActorUrl.startsWith("http")
        ) {
          try {
            if (new URL(note["id"]).origin !== new URL(remoteActorUrl).origin) {
              res.status(403).json({ error: "Note origin does not match actor origin" });
              return;
            }
          } catch {
            res.status(400).json({ error: "Invalid Note id URL" });
            return;
          }
        }

        const isSilenced = Boolean((req as Request & { isDomainSilenced?: boolean | undefined }).isDomainSilenced);
        ingestRemoteNoteOrQuestion(db, publicUrl, note, remoteUser.id, remoteDomain, isSilenced, activity);
      }

      // Always return 202 Accepted for ActivityPub inboxes unless malformed
      res.status(202).send();
    } catch (err) {
      logger.error("Error processing Inbox activity", { error: err });
      res.status(500).json({ error: "Internal server error" });
    }
  };
}

export function createInboxRouter(db: LibraryDatabase, publicUrl: string): Router {
  const router = Router();
  const verifier = createActivityPubVerifier(db);
  const inboxLimiter = defaultInboxLimiter.middleware();
  const handleInboxActivity = createInboxActivityHandler(db, publicUrl);

  const activityJsonParser = json({
    type: ["application/activity+json", "application/json", "application/ld+json"],
    verify: (req: Request, _res, buf) => {
      (req as Request & { rawBody?: Buffer }).rawBody = buf;
    },
  });

  // ── Shared Inbox & User Inbox Routes ──────────────────────────────

  router.post("/inbox", inboxLimiter, activityJsonParser, verifier, handleInboxActivity);

  router.post("/actor/inbox", inboxLimiter, activityJsonParser, verifier, handleInboxActivity);

  router.post("/users/:username/inbox", inboxLimiter, activityJsonParser, verifier, handleInboxActivity);

  return router;
}
