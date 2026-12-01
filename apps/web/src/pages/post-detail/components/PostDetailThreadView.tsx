// SPDX-License-Identifier: AGPL-3.0-or-later

import Box from "@modelscript/editor/internal/Box";
import { Text } from "@primer/react";
import React from "react";
import ComposeBox from "../../../components/ComposeBox";
import Post from "../../../components/Post";
import type { PostItem } from "../../../types/api";
import { ReplyInputContainer } from "../styles";
import type { ActiveBotTypingState } from "../types";
import BotTypingBubble from "./BotTypingBubble";

export interface PostDetailThreadViewProps {
  post: PostItem;
  parents: PostItem[];
  replies: PostItem[];
  user: unknown;
  mainPostRef?: React.RefObject<HTMLDivElement | null> | undefined;
  parentsContainerRef?: React.RefObject<HTMLDivElement | null> | undefined;
  activeBotTyping?: ActiveBotTypingState | null | undefined;
  onReplyCreated: (reply: PostItem) => void;
  disableMinHeight?: boolean | undefined;
}

export const PostDetailThreadView: React.FC<PostDetailThreadViewProps> = ({
  post,
  parents,
  replies,
  user,
  mainPostRef,
  parentsContainerRef,
  activeBotTyping = null,
  onReplyCreated,
  disableMinHeight = false,
}) => {
  return (
    <>
      <div ref={parentsContainerRef} data-thread-parents="true">
        {parents.map((parent) => (
          <Post key={parent.id} post={parent} isThread={true} />
        ))}
      </div>

      <div
        data-thread-target-container="true"
        style={{
          minHeight:
            parents.length > 0 && !disableMinHeight ? "calc(100dvh - var(--dev-header-height, 0px) - 54px)" : undefined,
        }}
      >
        <div ref={mainPostRef} data-thread-target-post="true">
          <Post post={post} isDetail={true} />
        </div>

        <div id="article-discussion" style={{ scrollMarginTop: "70px" }}>
          {Boolean(user) && (
            <ReplyInputContainer>
              <ComposeBox replyToPost={post} onPostCreated={onReplyCreated} />
            </ReplyInputContainer>
          )}

          {replies.length > 0 ? (
            <Box>
              {replies.map((reply) => (
                <Post key={reply.id} post={reply} />
              ))}
              {activeBotTyping && (
                <BotTypingBubble botUsername={activeBotTyping.botUsername} status={activeBotTyping.status} />
              )}
            </Box>
          ) : activeBotTyping ? (
            <BotTypingBubble botUsername={activeBotTyping.botUsername} status={activeBotTyping.status} />
          ) : (
            <Box p={4} textAlign="center">
              <Text color="var(--color-fg-muted)">No replies yet.</Text>
            </Box>
          )}
        </div>
      </div>
    </>
  );
};

export default PostDetailThreadView;
