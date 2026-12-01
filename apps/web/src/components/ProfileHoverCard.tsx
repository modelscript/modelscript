// SPDX-License-Identifier: AGPL-3.0-or-later

import Box from "@modelscript/editor/internal/Box";
import React, { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link, useNavigate } from "react-router-dom";
import styledImport from "styled-components";
import { useAuth } from "../AuthContext";
import { blockUser, followUser, getUserProfile, unblockUser, unfollowUser } from "../api";
import { getAvatarUrl, getBannerUrl } from "../util/avatar";
import { parseFederatedHandle } from "../util/federation";
import { safeCssImageUrl } from "../util/url";
import FederatedDomainPill from "./FederatedDomainPill";
import VerifiedAccountBadge from "./VerifiedAccountBadge";

const styled: typeof styledImport =
  (styledImport as unknown as { default?: typeof styledImport }).default ?? styledImport;

const PopoverContainer = styled.div`
  position: absolute;
  z-index: 1000;
  margin-top: 8px;
  background-color: var(--color-bg-primary);
  border: 1px solid var(--color-border-default);
  border-radius: 16px;
  overflow: hidden;
  width: 300px;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
  cursor: default;
  font-family: var(--ms-font-sans);
`;

const BannerHeader = styled.div<{ $url?: string | undefined }>`
  width: 100%;
  height: 76px;
  background-color: var(--color-canvas-subtle);
  background-image: ${(props) => safeCssImageUrl(props.$url) || "none"};
  background-size: cover;
  background-position: center;
`;

interface AvatarProps {
  $url?: string | undefined;
  $letter?: string | undefined;
}
const Avatar = styled.div<AvatarProps>`
  width: 64px;
  height: 64px;
  border-radius: 50%;
  border: 3px solid var(--color-bg-primary);
  background-color: var(--color-done-emphasis);
  background-image: ${(props) => safeCssImageUrl(props.$url) || "none"};
  background-size: cover;
  display: flex;
  align-items: center;
  justify-content: center;
  color: white;
  font-weight: bold;
  font-size: 24px;
  flex-shrink: 0;

  &::after {
    content: "${(props) => (!props.$url && props.$letter ? props.$letter : "")}";
  }
`;

const HoverCardAvatarLink = styled(Link)`
  text-decoration: none;
  display: inline-block;
  border-radius: 50%;
  flex-shrink: 0;
  cursor: pointer;

  &:hover {
    filter: brightness(0.85);
    text-decoration: none;
  }

  & * {
    text-decoration: none !important;
  }
`;

const HoverCardNameLink = styled(Link)`
  font-weight: 700;
  font-size: 15px;
  line-height: 20px;
  color: var(--color-fg-default);
  text-decoration: none;
  display: block;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  margin: 0;
  cursor: pointer;

  &:hover {
    text-decoration: underline;
  }

  &:hover .profile-name-text,
  &:hover span {
    text-decoration: underline;
  }
`;

interface FollowButtonProps {
  $following: boolean;
  $blocked?: boolean | undefined;
}
const FollowButton = styled.button<FollowButtonProps>`
  margin-top: 38px;
  border-radius: 9999px;
  font-weight: 700;
  font-size: 14px;
  line-height: 16px;
  padding: 8px 16px;
  border: none;
  cursor: pointer;
  background-color: ${(props) =>
    props.$blocked
      ? "var(--color-danger-emphasis)"
      : props.$following
        ? "var(--color-canvas-subtle)"
        : "var(--color-fg-default)"};
  color: ${(props) =>
    props.$blocked ? "white" : props.$following ? "var(--color-fg-default)" : "var(--color-bg-primary)"};
  border: ${(props) => (props.$following && !props.$blocked ? "1px solid var(--color-border-default)" : "none")};

  &:hover {
    background-color: ${(props) =>
      props.$blocked
        ? "var(--color-danger-emphasis)"
        : props.$following
          ? "var(--color-canvas-subtle)"
          : "var(--color-fg-muted)"};
  }
`;

const BioText = styled.div`
  font-size: 15px;
  line-height: 20px;
  color: var(--color-fg-default);
  margin-top: 12px;
  margin-bottom: 12px;
`;

const StatLink = styled(Link)`
  color: var(--color-fg-muted);
  text-decoration: none;
  font-size: 15px;
  line-height: 20px;
  &:hover {
    text-decoration: underline;
  }
`;

const StatCount = styled.span`
  color: var(--color-fg-default);
  font-weight: 700;
`;

const StatLabel = styled.span`
  color: var(--color-fg-muted);
`;

const ModalOverlay = styled.div`
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  background-color: rgba(0, 0, 0, 0.4);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 10000;
`;

const ModalCard = styled.div`
  background-color: var(--color-bg-primary);
  border-radius: 16px;
  padding: 32px;
  width: 320px;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
  display: flex;
  flex-direction: column;
`;

type HoverProfileData = {
  username: string;
  display_name?: string | null | undefined;
  avatar_url?: string | null | undefined;
  banner_url?: string | null | undefined;
  bio?: string | null | undefined;
  signing_verified?: boolean | number | undefined;
  follower_count?: number | undefined;
  following_count?: number | undefined;
};

export default function ProfileHoverCard({
  username,
  children,
  showProfileSummaryBtn = true,
}: {
  username: string;
  children: React.ReactNode;
  showProfileSummaryBtn?: boolean | undefined;
}) {
  const [show, setShow] = useState(false);
  const [rect, setRect] = useState<DOMRect | null>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const [data, setData] = useState<HoverProfileData | null>(null);
  const [isFollowing, setIsFollowing] = useState(false);
  const [isBlocked, setIsBlocked] = useState(false);
  const [showUnblockModal, setShowUnblockModal] = useState(false);
  const { user } = useAuth();
  const navigate = useNavigate();

  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  React.useEffect(() => {
    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
      }
    };
  }, []);

  React.useEffect(() => {
    setData(null);
    setIsFollowing(false);
    setIsBlocked(false);
  }, [username]);

  const fetchProfile = async () => {
    if (!username) return;
    if (data && data.username === username) return;
    try {
      const json = await getUserProfile(username);
      setData((json.profile as HoverProfileData | undefined) ?? null);
      setIsFollowing(Boolean(user && json.isFollowing));
      setIsBlocked(Boolean(user && json.isBlocked));
    } catch {
      // ignore hover profile fetch errors
    }
  };

  const handleMouseEnter = () => {
    if (timerRef.current) clearTimeout(timerRef.current);
    if (wrapperRef.current) {
      setRect(wrapperRef.current.getBoundingClientRect());
    }
    timerRef.current = setTimeout(() => {
      setShow(true);
      void fetchProfile();
    }, 400);
  };

  const handleMouseLeave = () => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      setShow(false);
    }, 300);
  };

  const handleFollowToggle = async (e: React.MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
    if (!user) {
      navigate("/login");
      return;
    }
    if (isBlocked) return;

    try {
      const json = isFollowing ? await unfollowUser(username) : await followUser(username);
      const nextFollowing = typeof json?.following === "boolean" ? json.following : !isFollowing;
      setIsFollowing(nextFollowing);
      if (data) {
        setData({ ...data, follower_count: Math.max(0, (data.follower_count ?? 0) + (nextFollowing ? 1 : -1)) });
      }
    } catch {
      // ignore follow toggle errors
    }
  };

  const handleBlockClick = async (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (isBlocked) {
      setShowUnblockModal(true);
    } else {
      try {
        await blockUser(username);
        setIsBlocked(true);
        setIsFollowing(false);
      } catch {
        // ignore block errors
      }
    }
  };

  const confirmUnblock = async (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    try {
      await unblockUser(username);
      setIsBlocked(false);
      setShowUnblockModal(false);
    } catch {
      // ignore unblock errors
    }
  };

  let finalTop = rect ? rect.bottom + window.scrollY : 0;
  let finalLeft = rect ? rect.left + rect.width / 2 + window.scrollX : 0;
  let finalTransform = "translateX(-50%)";
  let finalMarginTop = "8px";

  if (rect) {
    const popoverEstimatedHeight = 250;
    if (rect.bottom + popoverEstimatedHeight > window.innerHeight && rect.top > popoverEstimatedHeight) {
      finalTop = rect.top + window.scrollY;
      finalTransform = "translate(-50%, -100%)";
      finalMarginTop = "-8px";
    }

    const center = rect.left + rect.width / 2;
    const popoverWidth = 300;
    const padding = 10;
    if (center - popoverWidth / 2 < padding) {
      finalLeft = window.scrollX + padding;
      finalTransform = finalTransform.replace("-50%", "0");
    } else if (center + popoverWidth / 2 > window.innerWidth - padding) {
      finalLeft = window.scrollX + window.innerWidth - popoverWidth - padding;
      finalTransform = finalTransform.replace("-50%", "0");
    }
  }

  return (
    <div
      ref={wrapperRef}
      style={{ position: "relative", display: "inline-block", maxWidth: "100%", minWidth: 0 }}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
    >
      {children}

      {show &&
        rect &&
        createPortal(
          <PopoverContainer
            onClick={(e) => e.stopPropagation()}
            onMouseEnter={handleMouseEnter}
            onMouseLeave={handleMouseLeave}
            style={{
              top: finalTop,
              left: finalLeft,
              transform: finalTransform,
              marginTop: finalMarginTop,
            }}
          >
            {!data ? (
              <Box display="flex" justifyContent="center" p={3}>
                <div style={{ color: "var(--color-fg-muted)" }}>Loading...</div>
              </Box>
            ) : (
              <>
                <BannerHeader $url={getBannerUrl(data.username, data.banner_url)} />
                <Box style={{ padding: "0 16px 16px 16px", marginTop: "-28px" }}>
                  <Box display="flex" justifyContent="space-between" alignItems="flex-start">
                    <HoverCardAvatarLink
                      to={`/@${data.username}`}
                      onClick={(e) => e.stopPropagation()}
                      aria-label={`${data.display_name || data.username}'s profile`}
                    >
                      <Avatar
                        $url={getAvatarUrl(data.username, data.avatar_url || undefined)}
                        $letter={data.username?.charAt(0).toUpperCase()}
                      />
                    </HoverCardAvatarLink>
                    {user?.username !== data.username && (
                      <FollowButton
                        $following={Boolean(user && isFollowing)}
                        $blocked={isBlocked}
                        onClick={isBlocked ? handleBlockClick : handleFollowToggle}
                      >
                        {isBlocked ? "Blocked" : user && isFollowing ? "Following" : "Follow"}
                      </FollowButton>
                    )}
                  </Box>
                  <Box mt={2}>
                    <Box display="flex" alignItems="center" gap={1}>
                      <HoverCardNameLink to={`/@${data.username}`} onClick={(e) => e.stopPropagation()}>
                        <span className="profile-name-text">{data.display_name || data.username}</span>
                      </HoverCardNameLink>
                      {Boolean(data.signing_verified) && <VerifiedAccountBadge username={data.username} size={15} />}
                    </Box>
                    {(() => {
                      const parsed = parseFederatedHandle(data.username);
                      return (
                        <Box display="flex" alignItems="center" gap={1} flexWrap="wrap">
                          <Link
                            to={`/@${data.username}`}
                            onClick={(e) => e.stopPropagation()}
                            className="handle-text"
                            style={{ fontSize: "15px", lineHeight: "20px", textDecoration: "none" }}
                          >
                            @{parsed.localUsername}
                          </Link>
                          {parsed.isFederated && parsed.remoteDomain && (
                            <FederatedDomainPill domain={parsed.remoteDomain} />
                          )}
                        </Box>
                      );
                    })()}
                  </Box>

                  {data.bio && <BioText>{data.bio}</BioText>}

                  <Box display="flex" gap={3} mt={2}>
                    <StatLink to={`/@${data.username}/following`}>
                      <StatCount>{data.following_count}</StatCount> <StatLabel>Following</StatLabel>
                    </StatLink>
                    <StatLink to={`/@${data.username}/followers`}>
                      <StatCount>{data.follower_count}</StatCount> <StatLabel>Followers</StatLabel>
                    </StatLink>
                  </Box>

                  {showProfileSummaryBtn && (
                    <Box mt={3} pt={3} borderTop="1px solid var(--color-border-default)">
                      <Link to={`/@${data.username}`} style={{ textDecoration: "none" }}>
                        <button
                          style={{
                            width: "100%",
                            padding: "8px",
                            borderRadius: "9999px",
                            backgroundColor: "transparent",
                            border: "1px solid var(--color-border-default)",
                            cursor: "pointer",
                            fontWeight: "bold",
                            color: "var(--color-fg-default)",
                          }}
                        >
                          Profile Summary
                        </button>
                      </Link>
                    </Box>
                  )}
                </Box>
              </>
            )}
          </PopoverContainer>,
          document.getElementById("portal-root") || document.body,
        )}

      {showUnblockModal && (
        <ModalOverlay
          onClick={(e) => {
            e.stopPropagation();
            setShowUnblockModal(false);
          }}
        >
          <ModalCard onClick={(e) => e.stopPropagation()}>
            <div style={{ fontWeight: "bold", fontSize: "20px", marginBottom: "8px" }}>Unblock @{username}?</div>
            <div style={{ color: "var(--color-fg-muted)", fontSize: "15px", marginBottom: "24px", lineHeight: "1.4" }}>
              They will be able to follow you and view your posts.
            </div>
            <button
              onClick={confirmUnblock}
              style={{
                width: "100%",
                padding: "12px",
                borderRadius: "9999px",
                marginBottom: "12px",
                backgroundColor: "var(--color-fg-default)",
                color: "var(--color-bg-primary)",
                fontWeight: "bold",
                border: "none",
                cursor: "pointer",
                fontSize: "16px",
              }}
            >
              Unblock
            </button>
            <button
              onClick={() => setShowUnblockModal(false)}
              style={{
                width: "100%",
                padding: "12px",
                borderRadius: "9999px",
                backgroundColor: "transparent",
                color: "var(--color-fg-default)",
                fontWeight: "bold",
                border: "1px solid var(--color-border-default)",
                cursor: "pointer",
                fontSize: "16px",
              }}
            >
              Cancel
            </button>
          </ModalCard>
        </ModalOverlay>
      )}
    </div>
  );
}
