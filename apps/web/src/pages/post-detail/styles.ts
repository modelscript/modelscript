// SPDX-License-Identifier: AGPL-3.0-or-later

import styled from "styled-components";

export const ReplyInputContainer = styled.div`
  display: flex;
  flex-direction: column;
  padding: 4px 16px 12px 16px;
  border-bottom: 1px solid var(--color-border);
`;

export const BotTypingContainer = styled.div`
  margin: 12px 16px;
  padding: 14px 18px;
  border-radius: 12px;
  background: var(--color-bg-card, var(--ms-bg-elv));
  backdrop-filter: blur(16px);
  -webkit-backdrop-filter: blur(16px);
  border: 1px solid color-mix(in srgb, var(--ms-brand) 35%, transparent);
  box-shadow:
    0 0 20px color-mix(in srgb, var(--ms-brand) 15%, transparent),
    var(--glow-card);
  display: flex;
  flex-direction: column;
  gap: 10px;
  position: relative;
  overflow: hidden;
  animation: botFadeIn 0.25s ease-out;

  @keyframes botFadeIn {
    from {
      opacity: 0;
      transform: translateY(6px);
    }
    to {
      opacity: 1;
      transform: translateY(0);
    }
  }

  .shimmer-bar {
    position: absolute;
    bottom: 0;
    left: 0;
    right: 0;
    height: 3px;
    background: linear-gradient(90deg, transparent, var(--ms-brand), var(--hue-cyan), transparent);
    background-size: 200% 100%;
    animation: botShimmer 1.8s infinite linear;
  }

  @keyframes botShimmer {
    0% {
      background-position: -200% 0;
    }
    100% {
      background-position: 200% 0;
    }
  }
`;

export const BotHeaderRow = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
`;

export const BotIdentity = styled.div`
  display: flex;
  align-items: center;
  gap: 10px;

  .bot-avatar {
    width: 32px;
    height: 32px;
    border-radius: 50%;
    background: var(--ms-brand-soft);
    border: 1px solid color-mix(in srgb, var(--ms-brand) 40%, transparent);
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--ms-brand);
    box-shadow: 0 0 8px color-mix(in srgb, var(--ms-brand) 25%, transparent);
  }

  .bot-name {
    font-weight: 600;
    font-size: 14px;
    color: var(--color-text-heading);
  }
`;

export const BotAgentBadge = styled.span`
  font-family: var(--font-mono);
  font-size: 11px;
  font-weight: 600;
  padding: 1px 7px;
  border-radius: 4px;
  background: var(--ms-brand-soft);
  border: 1px solid color-mix(in srgb, var(--ms-brand) 30%, transparent);
  color: var(--ms-brand);
  display: inline-flex;
  align-items: center;
  gap: 4px;
`;

export const BotStatusText = styled.div`
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: var(--color-text-secondary);
  font-family: var(--font-sans);

  .status-highlight {
    color: var(--color-accent-cyan, #38bdf8);
    font-weight: 500;
  }
`;
