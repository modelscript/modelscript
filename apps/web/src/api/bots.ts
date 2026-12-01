// SPDX-License-Identifier: AGPL-3.0-or-later

import { typedApiRequest } from "./typed-client";

export const createBot = async (payload: {
  username: string;
  display_name: string;
  bio?: string | undefined;
  avatar_url?: string | undefined;
  scopes?: string | undefined;
  system_prompt?: string | undefined;
  model?: string | undefined;
  api_key?: string | undefined;
  endpoint_url?: string | undefined;
}) => {
  const data = await typedApiRequest("post", "/api/v1/users/me/bots", { body: payload });
  return {
    ...data,
    bot: {
      ...data.bot,
      display_name: data.bot.display_name ?? payload.display_name,
    },
  };
};

export const updateBot = async (
  botId: number,
  payload: {
    display_name?: string | undefined;
    bio?: string | undefined;
    avatar_url?: string | undefined;
    scopes?: string | undefined;
    system_prompt?: string | undefined;
    model?: string | undefined;
    api_key?: string | undefined;
    endpoint_url?: string | undefined;
  },
) => {
  return typedApiRequest("patch", "/api/v1/users/me/bots/{botId}", {
    params: { botId: String(botId) },
    body: payload,
  });
};

export const getBots = async () => {
  const data = await typedApiRequest("get", "/api/v1/users/me/bots");
  return data.bots;
};

export const deleteBot = async (botId: number) => {
  return typedApiRequest("delete", "/api/v1/users/me/bots/{botId}", {
    params: { botId: String(botId) },
  });
};

export const rotateBotToken = async (botId: number): Promise<{ success: boolean; token: string }> => {
  return typedApiRequest("post", "/api/v1/users/me/bots/{botId}/rotate-token", {
    params: { botId: String(botId) },
  });
};
