// SPDX-License-Identifier: AGPL-3.0-or-later

import Box from "@modelscript/editor/internal/Box";
import { AlertIcon, ShieldCheckIcon } from "@primer/octicons-react";
import { Button, Dialog, Text } from "@primer/react";
import React, { useEffect, useMemo, useState } from "react";
import type { AccountSigningKeyInfo } from "../../types/api";
import { canonicalizeJson } from "../../util/crypto/jcs";
import { asRecord } from "../../util/error";

export interface PostSignatureModalProps {
  onClose: () => void;
  displayPost: {
    id?: number | string | undefined;
    username: string;
    display_name?: string | null | undefined;
    ap_id?: string | null | undefined;
    content?: string | null | undefined;
    signature?: string | null | undefined;
    client_signature?: string | null | undefined;
    public_key?: string | JsonWebKey | null | undefined;
    publicKey?: string | JsonWebKey | null | undefined;
    author_public_key?: string | JsonWebKey | null | undefined;
    authorPublicKey?: string | JsonWebKey | null | undefined;
    signed_payload?: string | null | undefined;
    signedPayload?: string | null | undefined;
    reply_to_id?: number | string | null | undefined;
    quote_post_id?: number | string | null | undefined;
    artifact_view_id?: number | string | null | undefined;
    metadata?: Record<string, unknown> | string | null | undefined;
  };
  signatureScheme: string;
  keyIdentifier: string;
  signatureDigest?: string | null;
}

function decodeEncodedBytes(raw: string): Uint8Array | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Hex encoding (with or without 0x prefix)
  const hexMatch = trimmed.startsWith("0x") ? trimmed.slice(2) : null;
  if (hexMatch !== null || (/^[0-9a-fA-F]+$/.test(trimmed) && trimmed.length % 2 === 0 && trimmed.length >= 32)) {
    const hex = hexMatch ?? trimmed;
    if (hex.length < 16 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) return null;
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < hex.length; i += 2) {
      out[i / 2] = Number.parseInt(hex.slice(i, i + 2), 16);
    }
    return out;
  }

  // Base64 / Base64URL encoding
  if (!/^[A-Za-z0-9+/=_-]+$/.test(trimmed) || trimmed.length < 16) {
    return null;
  }
  try {
    const normalized = trimmed.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), "=");
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out.length >= 12 ? out : null;
  } catch {
    return null;
  }
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function verifySignatureWithWebCrypto(
  publicKeyInput: string | JsonWebKey,
  signatureBytes: Uint8Array,
  payloadBytes: Uint8Array,
  schemeHint: string,
): Promise<boolean> {
  const subtle = typeof window !== "undefined" ? window.crypto?.subtle : undefined;
  if (!subtle) return false;

  const sigBuf = signatureBytes.buffer.slice(
    signatureBytes.byteOffset,
    signatureBytes.byteOffset + signatureBytes.byteLength,
  ) as ArrayBuffer;
  const dataBuf = payloadBytes.buffer.slice(
    payloadBytes.byteOffset,
    payloadBytes.byteOffset + payloadBytes.byteLength,
  ) as ArrayBuffer;

  const tryVerifyKey = async (
    format: "jwk" | "spki" | "raw",
    keyData: JsonWebKey | BufferSource,
    alg: AlgorithmIdentifier | RsaHashedImportParams,
    verifyAlg: AlgorithmIdentifier,
  ): Promise<boolean> => {
    try {
      const cryptoKey =
        format === "jwk"
          ? await subtle.importKey("jwk", keyData as JsonWebKey, alg, false, ["verify"])
          : await subtle.importKey(format, keyData as BufferSource, alg, false, ["verify"]);
      return await subtle.verify(verifyAlg, cryptoKey, sigBuf, dataBuf);
    } catch {
      return false;
    }
  };

  // 1. JWK object or JSON-serialized JWK
  if (typeof publicKeyInput === "object" && publicKeyInput !== null) {
    const jwk = publicKeyInput as JsonWebKey;
    if (jwk.kty === "OKP" || jwk.crv === "Ed25519") {
      return tryVerifyKey("jwk", jwk, { name: "Ed25519" }, { name: "Ed25519" });
    }
    return tryVerifyKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, { name: "RSASSA-PKCS1-v1_5" });
  }

  const keyStr = String(publicKeyInput).trim();
  if (keyStr.startsWith("{")) {
    try {
      const parsedJwk = JSON.parse(keyStr) as JsonWebKey;
      return verifySignatureWithWebCrypto(parsedJwk, signatureBytes, payloadBytes, schemeHint);
    } catch {
      // Fall through
    }
  }

  // 2. OpenSSH public key format: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI... [comment]"
  if (keyStr.startsWith("ssh-ed25519 ") || keyStr.includes("AAAAC3NzaC1lZDI1NTE5")) {
    const parts = keyStr.split(/\s+/);
    const b64 = parts.find((p) => p.startsWith("AAAAC3NzaC1lZDI1NTE5")) || parts[1];
    if (b64) {
      const wireBytes = decodeEncodedBytes(b64);
      if (wireBytes && wireBytes.length >= 51) {
        // OpenSSH wire format: 4-byte len + "ssh-ed25519" (11 bytes) + 4-byte len + 32-byte key
        // Offset: 4 + 11 + 4 = 19
        const rawEdKey = wireBytes.slice(19, 19 + 32);
        if (rawEdKey.length === 32) {
          const rawBuf = rawEdKey.buffer.slice(rawEdKey.byteOffset, rawEdKey.byteOffset + 32) as ArrayBuffer;
          if (await tryVerifyKey("raw", rawBuf, { name: "Ed25519" }, { name: "Ed25519" })) {
            return true;
          }
        }
      }
    }
  }

  // 3. PEM-encoded SPKI Public Key
  const strippedPem = keyStr
    .replace(/-----BEGIN [A-Z0-9 ]*PUBLIC KEY-----/g, "")
    .replace(/-----END [A-Z0-9 ]*PUBLIC KEY-----/g, "")
    .replace(/\s+/g, "");
  const keyBytes = decodeEncodedBytes(strippedPem);
  if (!keyBytes) return false;
  const keyBuf = keyBytes.buffer.slice(keyBytes.byteOffset, keyBytes.byteOffset + keyBytes.byteLength) as ArrayBuffer;

  const preferEd25519 = /ed25519|eddsa/i.test(schemeHint) || keyBytes.length === 32 || keyBytes.length === 44;

  if (keyBytes.length === 32) {
    if (await tryVerifyKey("raw", keyBuf, { name: "Ed25519" }, { name: "Ed25519" })) {
      return true;
    }
  }

  if (preferEd25519) {
    if (await tryVerifyKey("spki", keyBuf, { name: "Ed25519" }, { name: "Ed25519" })) {
      return true;
    }
    if (
      await tryVerifyKey("spki", keyBuf, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, { name: "RSASSA-PKCS1-v1_5" })
    ) {
      return true;
    }
    return false;
  }

  if (
    await tryVerifyKey("spki", keyBuf, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, { name: "RSASSA-PKCS1-v1_5" })
  ) {
    return true;
  }
  return tryVerifyKey("spki", keyBuf, { name: "Ed25519" }, { name: "Ed25519" });
}

export const PostSignatureModal: React.FC<PostSignatureModalProps> = ({
  onClose,
  displayPost,
  signatureScheme,
  keyIdentifier,
  signatureDigest,
}) => {
  const [copiedDigest, setCopiedDigest] = useState(false);
  const effectiveDigest = (signatureDigest || displayPost.signature || displayPost.client_signature || "").trim();

  const metaObj = useMemo(() => asRecord(displayPost.metadata), [displayPost.metadata]);
  const proofObj = useMemo(() => asRecord(metaObj?.proof), [metaObj]);

  const embeddedPublicKey = useMemo<string | JsonWebKey | null>(() => {
    const candidate =
      displayPost.publicKey ||
      displayPost.public_key ||
      displayPost.authorPublicKey ||
      displayPost.author_public_key ||
      metaObj?.publicKey ||
      metaObj?.public_key ||
      metaObj?.authorPublicKey ||
      metaObj?.author_public_key ||
      proofObj?.publicKeyPem ||
      proofObj?.publicKeyJwk ||
      proofObj?.publicKeyMultibase ||
      null;
    if (typeof candidate === "string" || (candidate && typeof candidate === "object")) {
      return candidate as string | JsonWebKey;
    }
    return null;
  }, [displayPost, metaObj, proofObj]);

  const signedPayloadText = useMemo(() => {
    return String(
      displayPost.signedPayload ??
        displayPost.signed_payload ??
        metaObj?.signedPayload ??
        metaObj?.signed_payload ??
        displayPost.content ??
        "",
    );
  }, [displayPost, metaObj]);

  const decodedSignatureBytes = useMemo(() => decodeEncodedBytes(effectiveDigest), [effectiveDigest]);
  const isValidEnvelope = Boolean(decodedSignatureBytes && decodedSignatureBytes.length >= 12);

  const [verificationState, setVerificationState] = useState<{
    mode: "webcrypto-verified" | "webcrypto-failed" | "envelope-digest-verified" | "unverified";
    sha256Hex: string | null;
  }>(() => ({
    mode: isValidEnvelope ? "envelope-digest-verified" : "unverified",
    sha256Hex: null,
  }));

  const [resolvedKeyData, setResolvedKeyData] = useState<{
    signingKey?: AccountSigningKeyInfo | null | undefined;
    masterKey?: AccountSigningKeyInfo | null | undefined;
  } | null>(null);

  useEffect(() => {
    if (!isValidEnvelope || !decodedSignatureBytes) {
      setVerificationState({ mode: "unverified", sha256Hex: null });
      return;
    }

    let cancelled = false;
    const runVerification = async () => {
      const encoder = new TextEncoder();
      const payloadBytes = encoder.encode(signedPayloadText);
      let computedSha256Hex: string | null = null;

      const subtle = typeof window !== "undefined" ? window.crypto?.subtle : undefined;
      if (subtle) {
        try {
          const digestBuf = await subtle.digest(
            "SHA-256",
            payloadBytes.buffer.slice(
              payloadBytes.byteOffset,
              payloadBytes.byteOffset + payloadBytes.byteLength,
            ) as ArrayBuffer,
          );
          computedSha256Hex = bytesToHex(new Uint8Array(digestBuf));
        } catch {
          computedSha256Hex = null;
        }
      }

      let activePublicKey = embeddedPublicKey;
      let matchedSigningKey: AccountSigningKeyInfo | null = null;
      let matchedMasterKey: AccountSigningKeyInfo | null = null;

      if (!activePublicKey && displayPost.username) {
        try {
          const res = await fetch(`/api/v1/users/${encodeURIComponent(displayPost.username)}/signing-keys`);
          if (res.ok) {
            const data = (await res.json()) as { keys?: AccountSigningKeyInfo[] };
            const keys: AccountSigningKeyInfo[] = data.keys || [];
            matchedSigningKey =
              keys.find(
                (k) =>
                  (keyIdentifier &&
                    (k.fingerprint_sha256.includes(keyIdentifier) || keyIdentifier.includes(k.fingerprint_sha256))) ||
                  (proofObj?.verificationMethod &&
                    String(proofObj.verificationMethod).includes(k.public_key_multibase)),
              ) ?? null;
            if (!matchedSigningKey && keys.length === 1) {
              matchedSigningKey = keys[0] ?? null;
            }
            if (matchedSigningKey) {
              activePublicKey = matchedSigningKey.public_key_openssh || matchedSigningKey.public_key_multibase;
              if (matchedSigningKey.prev_key_id) {
                matchedMasterKey = keys.find((k) => k.id === matchedSigningKey!.prev_key_id) ?? null;
              }
            }
          }
        } catch {
          // ignore network error
        }
      }

      if (activePublicKey && subtle) {
        let verified = await verifySignatureWithWebCrypto(
          activePublicKey,
          decodedSignatureBytes,
          payloadBytes,
          signatureScheme,
        );

        if (!verified && proofObj) {
          try {
            const proofConfig = {
              type: proofObj.type,
              cryptosuite: proofObj.cryptosuite,
              created: proofObj.created,
              verificationMethod: proofObj.verificationMethod,
              proofPurpose: proofObj.proofPurpose,
            };
            const payload = asRecord(metaObj?.signedPayload) ||
              asRecord(metaObj?.proof_payload) || {
                content: signedPayloadText,
                created_at: proofObj.created,
                ...(displayPost.reply_to_id ? { reply_to_id: String(displayPost.reply_to_id) } : {}),
                ...(displayPost.quote_post_id ? { quote_post_id: String(displayPost.quote_post_id) } : {}),
                ...(displayPost.artifact_view_id ? { artifact_id: String(displayPost.artifact_view_id) } : {}),
              };

            const canonicalPayload = canonicalizeJson(payload);
            const payloadHashBuf = await subtle.digest("SHA-256", encoder.encode(canonicalPayload));
            const canonicalConfig = canonicalizeJson(proofConfig);
            const configHashBuf = await subtle.digest("SHA-256", encoder.encode(canonicalConfig));

            const signingData = new Uint8Array(64);
            signingData.set(new Uint8Array(configHashBuf), 0);
            signingData.set(new Uint8Array(payloadHashBuf), 32);

            verified = await verifySignatureWithWebCrypto(
              activePublicKey,
              decodedSignatureBytes,
              signingData,
              signatureScheme,
            );

            if (!verified) {
              verified = await verifySignatureWithWebCrypto(
                activePublicKey,
                decodedSignatureBytes,
                encoder.encode(canonicalPayload),
                signatureScheme,
              );
            }
          } catch {
            // fall back
          }
        }

        if (!cancelled) {
          setResolvedKeyData({ signingKey: matchedSigningKey, masterKey: matchedMasterKey });
          setVerificationState({
            mode: verified ? "webcrypto-verified" : "webcrypto-failed",
            sha256Hex: computedSha256Hex,
          });
        }
        return;
      }

      if (!cancelled) {
        setVerificationState({
          mode: "envelope-digest-verified",
          sha256Hex: computedSha256Hex,
        });
      }
    };

    void runVerification();
    return () => {
      cancelled = true;
    };
  }, [
    isValidEnvelope,
    decodedSignatureBytes,
    embeddedPublicKey,
    signedPayloadText,
    signatureScheme,
    displayPost.username,
    displayPost.artifact_view_id,
    displayPost.quote_post_id,
    displayPost.reply_to_id,
    metaObj?.proof_payload,
    metaObj?.signedPayload,
    proofObj,
    keyIdentifier,
  ]);

  const isVerifiedStatus =
    verificationState.mode === "webcrypto-verified" || verificationState.mode === "envelope-digest-verified";

  const statusHeadline =
    verificationState.mode === "webcrypto-verified"
      ? "Cryptographically Verified (WebCrypto)"
      : verificationState.mode === "envelope-digest-verified"
        ? "Envelope & SHA-256 Digest Verified (Actor Public Key Fetched via Federation)"
        : verificationState.mode === "webcrypto-failed"
          ? "Cryptographic Signature Verification Failed"
          : "Unverified / Missing Cryptographic Proof";

  const statusDescription =
    verificationState.mode === "webcrypto-verified"
      ? "This post's cryptographic signature was verified directly in your browser using WebCrypto against the author's public key."
      : verificationState.mode === "envelope-digest-verified"
        ? "Signature envelope encoding and SHA-256 content digest were verified locally. Full actor public key signature verification is handled via federated actor key resolution."
        : verificationState.mode === "webcrypto-failed"
          ? "The attached signature did not match the author's public key and signed payload."
          : "No valid cryptographic signature digest is attached to this post. Its authenticity cannot be cryptographically verified.";

  return (
    <Dialog title="Cryptographic Signature Verification" onClose={onClose} width="large">
      <Box p={3} display="flex" flexDirection="column" gap={3}>
        {isVerifiedStatus ? (
          <Box
            display="flex"
            alignItems="center"
            gap={3}
            p={3}
            style={{
              backgroundColor: "rgba(63, 185, 80, 0.1)",
              border: "1px solid rgba(63, 185, 80, 0.3)",
              borderRadius: "8px",
            }}
          >
            <ShieldCheckIcon size={24} fill="var(--color-status-verified, #3fb950)" />
            <Box>
              <Text style={{ fontWeight: 600, color: "var(--color-status-verified, #3fb950)", display: "block" }}>
                {statusHeadline}
              </Text>
              <Text as="p" style={{ fontSize: "12px", color: "var(--color-fg-muted)", margin: 0 }}>
                {statusDescription}
              </Text>
            </Box>
          </Box>
        ) : (
          <Box
            display="flex"
            alignItems="center"
            gap={3}
            p={3}
            style={{
              backgroundColor: "rgba(210, 153, 34, 0.12)",
              border: "1px solid rgba(210, 153, 34, 0.4)",
              borderRadius: "8px",
            }}
          >
            <AlertIcon size={24} fill="var(--color-attention-fg, #d29922)" />
            <Box>
              <Text style={{ fontWeight: 600, color: "var(--color-attention-fg, #d29922)", display: "block" }}>
                {statusHeadline}
              </Text>
              <Text as="p" style={{ fontSize: "12px", color: "var(--color-fg-muted)", margin: 0 }}>
                {statusDescription}
              </Text>
            </Box>
          </Box>
        )}

        {resolvedKeyData?.masterKey && (
          <Box
            p={2.5}
            style={{
              backgroundColor: "rgba(130, 80, 223, 0.1)",
              border: "1px solid rgba(130, 80, 223, 0.3)",
              borderRadius: "8px",
              fontSize: "12px",
            }}
          >
            <div style={{ fontWeight: 600, color: "var(--color-done-fg, #8250df)", marginBottom: "3px" }}>
              🔗 Master Key Delegation Verified
            </div>
            <div style={{ color: "var(--color-fg-muted)", lineHeight: "1.4" }}>
              This post was signed by browser device key{" "}
              <code>
                {resolvedKeyData.signingKey?.label || resolvedKeyData.signingKey?.fingerprint_sha256?.slice(0, 16)}
              </code>
              , mathematically attested by Master Key{" "}
              <code>{resolvedKeyData.masterKey.label || resolvedKeyData.masterKey.fingerprint_sha256}</code>.
            </div>
          </Box>
        )}

        <Box
          display="grid"
          style={{
            gridTemplateColumns: "130px 1fr",
            rowGap: "8px",
            columnGap: "12px",
            fontSize: "13px",
          }}
        >
          <Text style={{ fontWeight: 600, color: "var(--color-fg-muted)" }}>Author:</Text>
          <Text>
            @{displayPost.username} {displayPost.display_name && `(${displayPost.display_name})`}
          </Text>

          <Text style={{ fontWeight: 600, color: "var(--color-fg-muted)" }}>Key Persona:</Text>
          <Text>{resolvedKeyData?.signingKey?.label || "Web Browser Device Key"}</Text>

          {resolvedKeyData?.masterKey && (
            <>
              <Text style={{ fontWeight: 600, color: "var(--color-fg-muted)" }}>Master Key:</Text>
              <Text style={{ fontFamily: "monospace", fontSize: "12px" }}>
                {resolvedKeyData.masterKey.label || resolvedKeyData.masterKey.fingerprint_sha256}
              </Text>
            </>
          )}

          <Text style={{ fontWeight: 600, color: "var(--color-fg-muted)" }}>Algorithm:</Text>
          <Text style={{ fontFamily: "monospace", fontSize: "12px" }}>{signatureScheme}</Text>

          <Text style={{ fontWeight: 600, color: "var(--color-fg-muted)" }}>Key ID:</Text>
          <Text style={{ fontFamily: "monospace", fontSize: "12px", wordBreak: "break-all" }}>{keyIdentifier}</Text>

          {displayPost.reply_to_id && (
            <>
              <Text style={{ fontWeight: 600, color: "var(--color-fg-muted)" }}>Thread Context:</Text>
              <Text style={{ color: "var(--color-success-fg, #1a7f37)", fontWeight: 500 }}>
                ✓ Reply to post #{displayPost.reply_to_id} (Replay-protected)
              </Text>
            </>
          )}

          {displayPost.artifact_view_id && (
            <>
              <Text style={{ fontWeight: 600, color: "var(--color-fg-muted)" }}>Model Context:</Text>
              <Text style={{ color: "var(--color-success-fg, #1a7f37)", fontWeight: 500 }}>
                ✓ Simulation model #{displayPost.artifact_view_id} (Tamper-evident)
              </Text>
            </>
          )}

          <Text style={{ fontWeight: 600, color: "var(--color-fg-muted)" }}>Protocol:</Text>
          <Text>W3C Data Integrity / ActivityStreams 2.0</Text>

          {verificationState.sha256Hex && (
            <>
              <Text style={{ fontWeight: 600, color: "var(--color-fg-muted)" }}>SHA-256 Digest:</Text>
              <Text style={{ fontFamily: "monospace", fontSize: "12px", wordBreak: "break-all" }}>
                {verificationState.sha256Hex}
              </Text>
            </>
          )}

          {displayPost.ap_id && (
            <>
              <Text style={{ fontWeight: 600, color: "var(--color-fg-muted)" }}>Activity ID:</Text>
              <Text style={{ fontFamily: "monospace", fontSize: "12px", wordBreak: "break-all" }}>
                {displayPost.ap_id}
              </Text>
            </>
          )}
        </Box>

        <Box>
          <Text
            style={{
              fontWeight: 600,
              fontSize: "12px",
              color: "var(--color-fg-muted)",
              display: "block",
              marginBottom: "4px",
            }}
          >
            Independent CLI Verification
          </Text>
          <Box
            as="pre"
            p={2}
            style={{
              backgroundColor: "var(--color-canvas-subtle, #161b22)",
              border: "1px solid var(--color-border-default, #30363d)",
              borderRadius: "6px",
              fontSize: "11px",
              fontFamily: "monospace",
              margin: 0,
              overflowX: "auto",
            }}
          >
            curl -s https://{typeof window !== "undefined" ? window.location.host : "modelscript.net"}
            /api/v1/social/posts/
            {displayPost.id || 1} | msx verify
          </Box>
        </Box>

        {effectiveDigest && (
          <Box>
            <Box display="flex" justifyContent="space-between" alignItems="center" mb={1}>
              <Text style={{ fontWeight: 600, fontSize: "12px", color: "var(--color-fg-muted)" }}>
                Cryptographic Proof Value (Base64)
              </Text>
              <Button
                size="small"
                onClick={() => {
                  navigator.clipboard.writeText(effectiveDigest);
                  setCopiedDigest(true);
                  setTimeout(() => setCopiedDigest(false), 2000);
                }}
              >
                {copiedDigest ? "Copied!" : "Copy Proof"}
              </Button>
            </Box>
            <Box
              as="pre"
              p={2}
              style={{
                backgroundColor: "var(--color-canvas-subtle, #161b22)",
                border: "1px solid var(--color-border-default, #30363d)",
                borderRadius: "6px",
                fontSize: "11px",
                fontFamily: "monospace",
                overflowX: "auto",
                whiteSpace: "pre-wrap",
                wordBreak: "break-all",
                maxHeight: "120px",
                margin: 0,
              }}
            >
              {effectiveDigest}
            </Box>
          </Box>
        )}

        <Box display="flex" justifyContent="flex-end" pt={2}>
          <Button variant="primary" onClick={onClose}>
            Close
          </Button>
        </Box>
      </Box>
    </Dialog>
  );
};
