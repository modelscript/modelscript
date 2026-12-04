// SPDX-License-Identifier: AGPL-3.0-or-later

import { AlertIcon, HomeIcon, SyncIcon } from "@primer/octicons-react";
import { Button, Heading, Text } from "@primer/react";
import { Component, type ErrorInfo, type ReactNode } from "react";
import styledImport from "styled-components";
import { getCsrfHeaders } from "../api/client";

const styled: typeof styledImport = (styledImport as { default?: typeof styledImport }).default ?? styledImport;

/**
 * Strips query strings and hash payloads from URLs before sending client-error telemetry
 * so embed tokens, OAuth codes/states, and compressed model payloads (`m=`) are never leaked.
 */
// eslint-disable-next-line react-refresh/only-export-components
export function scrubTelemetryUrl(rawUrl: string): string {
  if (!rawUrl) return "";
  const locSuffixMatch = rawUrl.match(/:\d+:\d+$/);
  const locSuffix = locSuffixMatch ? locSuffixMatch[0] : "";
  const withoutLoc = locSuffix ? rawUrl.slice(0, -locSuffix.length) : rawUrl;
  const stripped = withoutLoc.replace(/[?#].*$/, "");
  return `${stripped}${locSuffix}`;
}

/**
 * Scrubs URLs (query strings & hash fragments) and sensitive parameter payloads
 * (`embed_token`, `token`, `code`, `state`, `m=`) from telemetry text and stack traces.
 */
// eslint-disable-next-line react-refresh/only-export-components
export function scrubTelemetryText(rawText: string): string {
  if (!rawText) return "";
  return rawText
    .replace(
      /(?:(?:blob:)?(?:https?|wss?):\/\/[^\s)"'<>]+|(?:^|(?<=[\s("']))\/[A-Za-z0-9._~:/@-]*[?#][^\s)"'<>]+)/g,
      (matchedUrl) => scrubTelemetryUrl(matchedUrl),
    )
    .replace(/\b(embed_token|token|code|state)=([^\s&"'<>#]+)/gi, "$1=[REDACTED]")
    .replace(/([?&#])m=([^\s&"'<>#]+)/gi, "$1m=[REDACTED]");
}

interface Props {
  children: ReactNode;
  fallback?: ReactNode | undefined;
  name?: string | undefined;
}

interface State {
  hasError: boolean;
  error: Error | null;
  errorInfo: ErrorInfo | null;
}

const ErrorContainer = styled.div`
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 48px 24px;
  min-height: 320px;
  text-align: center;
  background-color: var(--color-canvas-default);
  color: var(--color-fg-default);
`;

const ErrorCard = styled.div`
  max-width: 580px;
  width: 100%;
  padding: 32px;
  border-radius: 12px;
  border: 1px solid var(--color-border-default);
  background-color: var(--color-canvas-subtle);
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.1);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 16px;
`;

const IconCircle = styled.div`
  width: 56px;
  height: 56px;
  border-radius: 50%;
  background-color: rgba(248, 81, 73, 0.12);
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--color-danger-fg, #f85149);
`;

const ErrorDetails = styled.details`
  margin-top: 12px;
  width: 100%;
  text-align: left;
  background-color: var(--color-canvas-default);
  border: 1px solid var(--color-border-subtle);
  border-radius: 6px;
  padding: 12px;
  font-family: monospace;
  font-size: 12px;
  color: var(--color-danger-fg, #f85149);
  overflow-x: auto;
  white-space: pre-wrap;

  summary {
    cursor: pointer;
    font-weight: 600;
    color: var(--color-fg-muted);
    outline: none;
    margin-bottom: 8px;
  }
`;

export class ErrorBoundary extends Component<Props, State> {
  public override state: State = {
    hasError: false,
    error: null,
    errorInfo: null,
  };

  public static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error, errorInfo: null };
  }

  public override componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error("ErrorBoundary caught an error:", error, errorInfo);
    this.setState({ errorInfo });
    try {
      if (
        typeof window !== "undefined" &&
        (window as { __MS_ANALYTICS_ENABLED__?: boolean }).__MS_ANALYTICS_ENABLED__
      ) {
        const payload = JSON.stringify({
          name: error?.name || "Error",
          message: scrubTelemetryText(String(error?.message || "Unknown error")).slice(0, 500),
          stack: scrubTelemetryText(String(error?.stack || "")).slice(0, 1500),
          componentStack: scrubTelemetryText(String(errorInfo?.componentStack || "")).slice(0, 1000),
          path: window.location.pathname.slice(0, 256),
        });
        if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
          navigator.sendBeacon("/api/v1/analytics/client-error", new Blob([payload], { type: "application/json" }));
        } else {
          void fetch("/api/v1/analytics/client-error", {
            method: "POST",
            credentials: "include",
            headers: getCsrfHeaders({ "Content-Type": "application/json" }),
            body: payload,
            keepalive: true,
          }).catch(() => {});
        }
      }
    } catch {
      // Never let telemetry throw inside an ErrorBoundary
    }
  }

  private handleReset = () => {
    this.setState({ hasError: false, error: null, errorInfo: null });
  };

  private handleReload = () => {
    window.location.reload();
  };

  public override render() {
    if (this.state.hasError) {
      if (this.props.fallback) {
        return this.props.fallback;
      }

      return (
        <ErrorContainer>
          <ErrorCard>
            <IconCircle>
              <AlertIcon size={28} />
            </IconCircle>

            <Heading as="h2" style={{ fontSize: "20px", margin: 0 }}>
              Something unexpected occurred
            </Heading>

            <Text style={{ color: "var(--color-fg-muted)", fontSize: "14px" }}>
              An error occurred while rendering this section. You can try refreshing or returning to the home page.
            </Text>

            <div style={{ display: "flex", gap: "12px", marginTop: "8px", flexWrap: "wrap", justifyContent: "center" }}>
              <Button leadingVisual={SyncIcon} onClick={this.handleReset} variant="primary">
                Try Again
              </Button>
              <Button onClick={this.handleReload}>Refresh Page</Button>
              <Button
                leadingVisual={HomeIcon}
                onClick={() => {
                  this.handleReset();
                  window.location.href = "/";
                }}
              >
                Go Home
              </Button>
            </div>

            {import.meta.env.DEV && this.state.error && (
              <ErrorDetails>
                <summary>Technical Details (Dev Mode)</summary>
                <div>
                  <strong>{this.state.error.name}: </strong>
                  {this.state.error.message}
                </div>
                {this.state.error.stack && (
                  <div style={{ marginTop: "8px", opacity: 0.85 }}>{this.state.error.stack}</div>
                )}
              </ErrorDetails>
            )}
          </ErrorCard>
        </ErrorContainer>
      );
    }

    return this.props.children;
  }
}

export default ErrorBoundary;
