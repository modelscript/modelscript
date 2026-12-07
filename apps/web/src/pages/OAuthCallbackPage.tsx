// SPDX-License-Identifier: AGPL-3.0-or-later

import Box from "@modelscript/editor/internal/Box";
import Spinner from "@modelscript/editor/internal/Spinner";
import { Text } from "@primer/react";
import React, { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import api from "../api/client";

const OAuthCallbackPage: React.FC = () => {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const [authError, setAuthError] = useState<string | null>(null);
  const exchangedCodeRef = useRef<string | null>(null);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    let redirectTimer: ReturnType<typeof setTimeout> | undefined;
    const scheduleErrorRedirect = (message: string) => {
      if (!isMountedRef.current) return;
      setAuthError(message);
      redirectTimer = setTimeout(() => navigate("/login"), 4000);
    };

    const code = searchParams.get("code");
    if (code) {
      if (exchangedCodeRef.current === code) {
        return undefined;
      }
      exchangedCodeRef.current = code;
      // Immediately scrub one-time code from address bar and history
      window.history.replaceState({}, document.title, window.location.pathname);

      api
        .post<{ token?: string; user?: unknown }>("/auth/oauth/exchange", { code }, { withCredentials: true })
        .then((res) => {
          if (!isMountedRef.current) return;
          const { token, user } = res.data || {};
          if (user || token) {
            window.location.href = "/"; // Hard reload to re-init auth context from HttpOnly cookie
            return;
          }
          scheduleErrorRedirect("Authentication failed: invalid exchange response. Redirecting to login...");
        })
        .catch((err: unknown) => {
          const msg =
            (err as { response?: { data?: { error?: string } } })?.response?.data?.error ||
            "Authentication code expired or invalid";
          scheduleErrorRedirect(`Authentication failed: ${msg}. Redirecting to login...`);
        });

      return () => {
        if (redirectTimer) clearTimeout(redirectTimer);
      };
    }

    // Legacy URL/hash ?token= flow is disabled; scrub any token from history and redirect to /login
    if (searchParams.get("token") || window.location.hash.includes("token=")) {
      window.history.replaceState({}, document.title, window.location.pathname);
      navigate("/login", { replace: true });
      return undefined;
    }

    const errorParam =
      searchParams.get("message") || searchParams.get("error_description") || searchParams.get("error");
    scheduleErrorRedirect(
      errorParam
        ? `Authentication failed: ${errorParam}. Redirecting to login...`
        : "Authentication failed or was cancelled. Redirecting to login...",
    );
    return () => {
      if (redirectTimer) clearTimeout(redirectTimer);
    };
  }, [searchParams, navigate]);

  return (
    <Box display="flex" flexDirection="column" alignItems="center" justifyContent="center" height="100vh" px={3}>
      {authError ? (
        <Box
          p={3}
          style={{
            background: "rgba(248, 81, 73, 0.1)",
            border: "1px solid rgba(248, 81, 73, 0.4)",
            borderRadius: "8px",
            color: "var(--color-danger-fg)",
            maxWidth: "420px",
            textAlign: "center",
          }}
          role="alert"
        >
          <Text fontWeight="bold" display="block" mb={1}>
            OAuth Sign-In Failed
          </Text>
          <Text fontSize={1} display="block" mb={2}>
            {authError}
          </Text>
          <Link
            to="/login"
            style={{
              color: "var(--color-accent-cyan)",
              fontSize: "13px",
              fontWeight: 600,
              textDecoration: "underline",
            }}
          >
            Return to Sign In
          </Link>
        </Box>
      ) : (
        <>
          <Spinner size="large" />
          <Text mt={3} color="var(--color-fg-muted)">
            Authenticating with provider...
          </Text>
        </>
      )}
    </Box>
  );
};

export default OAuthCallbackPage;
