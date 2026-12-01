// SPDX-License-Identifier: AGPL-3.0-or-later

import React, { useEffect, useMemo, useState } from "react";
import {
  getSearchCompletions,
  getTrending,
  getUserFollowers,
  getUserFollowing,
  resolveFederatedActor,
  type SearchCompletionItem,
  type SocialTopicRecord,
} from "../../api";
import type { NotebookCell } from "../../util/notebook";
import type { HashtagSuggestionItem, MentionSuggestionItem } from "./ComposeMentionHashtagPopups";

export interface UseComposeAutocompleteParams {
  user: { username?: string | undefined } | null | undefined;
  token: string | null;
  content: string;
  setContent: (val: string) => void;
  replyToPost?: ReplyRecipientSource | null | undefined;
  isNotebookMode: boolean;
  activeCellId: string | null;
  notebookCells: NotebookCell[];
  updateMarkdownCell: (cellId: string, newText: string) => void;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
}

export interface ReplyRecipientSource {
  author?: { username?: string | null | undefined } | null | undefined;
  username?: string | null | undefined;
  author_username?: string | null | undefined;
  user?: { username?: string | null | undefined } | null | undefined;
  content?: string | null | undefined;
}

export function resolveReplyRecipients(
  replyToPost: ReplyRecipientSource | null | undefined,
  currentUsername?: string,
): string[] {
  if (!replyToPost) return [];
  const rawAuthor =
    replyToPost.author?.username || replyToPost.username || replyToPost.author_username || replyToPost.user?.username;
  const authorUsername = rawAuthor ? String(rawAuthor).replace(/^@+/, "").trim() : "";
  const cleanCurrentUser = currentUsername ? String(currentUsername).replace(/^@+/, "").trim() : undefined;

  const matches = (replyToPost.content?.match(/@([a-zA-Z0-9_.-]+(?:@[a-zA-Z0-9_.-]+)?)/g) || [])
    .map((m: string) => m.replace(/^@+/, "").trim())
    .filter((u: string) => Boolean(u) && u !== cleanCurrentUser && u !== authorUsername);

  const result: string[] = [];
  if (authorUsername) {
    result.push(authorUsername);
  }
  for (const m of matches) {
    if (!result.includes(m)) {
      result.push(m);
    }
  }
  return result;
}

export function useComposeAutocomplete({
  user,
  token,
  content,
  setContent,
  replyToPost,
  isNotebookMode,
  activeCellId,
  notebookCells,
  updateMarkdownCell,
  textareaRef,
}: UseComposeAutocompleteParams) {
  const [followers, setFollowers] = useState<MentionSuggestionItem[]>([]);
  const [following, setFollowing] = useState<MentionSuggestionItem[]>([]);
  const [mentionQuery, setMentionQuery] = useState<{ query: string; index: number } | null>(null);
  const [hashtagQuery, setHashtagQuery] = useState<{ query: string; index: number } | null>(null);
  const [trendingTopics, setTrendingTopics] = useState<(SocialTopicRecord & HashtagSuggestionItem)[]>([]);
  const [remoteActorSuggestions, setRemoteActorSuggestions] = useState<Map<string, MentionSuggestionItem>>(new Map());

  const allMentionedUsers = useMemo(() => {
    return resolveReplyRecipients(replyToPost, user?.username);
  }, [replyToPost, user?.username]);

  useEffect(() => {
    let cancelled = false;
    if (user?.username && token) {
      getUserFollowers(user.username)
        .then((d) => {
          if (!cancelled && d.followers) setFollowers(d.followers);
        })
        .catch(console.error);
      getUserFollowing(user.username)
        .then((d) => {
          if (!cancelled && d.following) setFollowing(d.following);
        })
        .catch(console.error);
    }
    getTrending(20)
      .then((d) => {
        if (!cancelled && d.topics) setTrendingTopics(d.topics);
      })
      .catch(console.error);
    return () => {
      cancelled = true;
    };
  }, [user, token]);

  useEffect(() => {
    if (!mentionQuery) return;
    const handle = mentionQuery.query;
    if (handle.includes("@")) {
      const parts = handle.split("@");
      if (parts.length < 2 || !parts[0] || parts[1]!.length < 2) return;

      const timer = setTimeout(() => {
        resolveFederatedActor(handle)
          .then((res) => {
            const rawUser = res?.user;
            if (
              rawUser &&
              typeof rawUser === "object" &&
              "username" in rawUser &&
              typeof (rawUser as { username?: unknown }).username === "string"
            ) {
              const actor = rawUser as MentionSuggestionItem;
              setRemoteActorSuggestions((prev) => new Map(prev).set(actor.username.toLowerCase(), actor));
            }
          })
          .catch(() => {});
      }, 350);

      return () => clearTimeout(timer);
    }

    if (handle.length >= 2) {
      const timer = setTimeout(() => {
        getSearchCompletions(handle, 8)
          .then((res) => {
            const resRecord = res as { users?: SearchCompletionItem[]; suggestions?: SearchCompletionItem[] };
            const users = resRecord?.users || resRecord?.suggestions || [];
            if (Array.isArray(users) && users.length > 0) {
              setRemoteActorSuggestions((prev) => {
                const next = new Map(prev);
                for (const u of users) {
                  if (u?.username) {
                    next.set(u.username.toLowerCase(), {
                      ...u,
                      username: u.username,
                    });
                  }
                }
                return next;
              });
            }
          })
          .catch(() => {});
      }, 200);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [mentionQuery]);

  const mentionSuggestions = useMemo(() => {
    if (!mentionQuery) return [];
    const matches = (content.match(/@([a-zA-Z0-9_.-]+(?:@[a-zA-Z0-9_.-]+)?)/g) || []).map((m: string) => m.slice(1));
    const allUsers = new Map<string, MentionSuggestionItem>();

    following.forEach((f) => allUsers.set(f.username.toLowerCase(), f));
    followers.forEach((f) => {
      if (!allUsers.has(f.username.toLowerCase())) allUsers.set(f.username.toLowerCase(), f);
    });
    allMentionedUsers.forEach((u: string) => {
      if (!allUsers.has(u.toLowerCase())) allUsers.set(u.toLowerCase(), { username: u });
    });
    matches.forEach((u: string) => {
      if (!allUsers.has(u.toLowerCase())) allUsers.set(u.toLowerCase(), { username: u });
    });
    remoteActorSuggestions.forEach((u, k) => {
      allUsers.set(k, u);
    });

    const q = mentionQuery.query.toLowerCase();
    return Array.from(allUsers.values())
      .filter((u) => u.username.toLowerCase().includes(q) || u.display_name?.toLowerCase().includes(q))
      .slice(0, 15);
  }, [mentionQuery, following, followers, allMentionedUsers, content, remoteActorSuggestions]);

  const hashtagSuggestions = useMemo(() => {
    if (!hashtagQuery) return [];
    const q = hashtagQuery.query.toLowerCase();
    return trendingTopics
      .filter((t) => (t.display_name || t.displayName || t.concept || "").toLowerCase().includes(q))
      .slice(0, 10);
  }, [hashtagQuery, trendingTopics]);

  const updateTokenState = (val: string, cursor: number) => {
    const textBeforeCursor = val.slice(0, cursor);
    const mentionMatch = textBeforeCursor.match(/(?:^|\s)@([a-zA-Z0-9_.-]+(?:@[a-zA-Z0-9_.-]*)?)$/);
    if (mentionMatch) {
      const atIndex = textBeforeCursor.lastIndexOf("@");
      setMentionQuery({ query: mentionMatch[1]!, index: atIndex });
      setHashtagQuery(null);
      return;
    } else {
      setMentionQuery(null);
    }

    const hashMatch = textBeforeCursor.match(/(?:^|\s)#([a-zA-Z0-9_-]*)$/);
    if (hashMatch) {
      const hashIndex = textBeforeCursor.lastIndexOf("#");
      setHashtagQuery({ query: hashMatch[1]!, index: hashIndex });
    } else {
      setHashtagQuery(null);
    }
  };

  const insertMention = (username: string) => {
    if (!mentionQuery) return;
    if (isNotebookMode && activeCellId) {
      const targetCell = notebookCells.find((c) => c.id === activeCellId);
      if (targetCell && targetCell.type === "markdown") {
        const before = targetCell.content.slice(0, mentionQuery.index);
        const after = targetCell.content.slice(mentionQuery.index + mentionQuery.query.length + 1);
        updateMarkdownCell(activeCellId, `${before}@${username} ${after}`);
        setMentionQuery(null);
        return;
      }
    }
    const before = content.slice(0, mentionQuery.index);
    const after = content.slice(textareaRef.current?.selectionStart || content.length);
    const newContent = `${before}@${username} ${after}`;
    setContent(newContent);
    setMentionQuery(null);
    setTimeout(() => {
      if (textareaRef.current) {
        textareaRef.current.focus();
        const newCursor = before.length + username.length + 2;
        textareaRef.current.setSelectionRange(newCursor, newCursor);
      }
    }, 0);
  };

  const insertHashtag = (tag: string) => {
    if (!hashtagQuery) return;
    if (isNotebookMode && activeCellId) {
      const targetCell = notebookCells.find((c) => c.id === activeCellId);
      if (targetCell && targetCell.type === "markdown") {
        const before = targetCell.content.slice(0, hashtagQuery.index);
        const after = targetCell.content.slice(hashtagQuery.index + hashtagQuery.query.length + 1);
        updateMarkdownCell(activeCellId, `${before}#${tag} ${after}`);
        setHashtagQuery(null);
        return;
      }
    }
    const before = content.slice(0, hashtagQuery.index);
    const after = content.slice(textareaRef.current?.selectionStart || content.length);
    const newContent = `${before}#${tag} ${after}`;
    setContent(newContent);
    setHashtagQuery(null);
    setTimeout(() => {
      if (textareaRef.current) {
        textareaRef.current.focus();
        const newCursor = before.length + tag.length + 2;
        textareaRef.current.setSelectionRange(newCursor, newCursor);
      }
    }, 0);
  };

  return {
    mentionQuery,
    setMentionQuery,
    hashtagQuery,
    setHashtagQuery,
    allMentionedUsers,
    mentionSuggestions,
    hashtagSuggestions,
    updateTokenState,
    insertMention,
    insertHashtag,
  };
}
