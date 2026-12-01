---
title: Security Policy
description: Security disclosure policy, triage SLAs, and secret rotation runbook for ModelScript.
---

# Security Policy

## Supported Versions

Only the latest release of ModelScript is supported with security updates. Older releases do not receive backported patches.

| Version | Supported   |
| :------ | :---------- |
| 0.1.x   | Supported   |
| < 0.1.0 | Unsupported |

## Reporting a Vulnerability

Please do **not** report security vulnerabilities in public GitHub issues, pull requests, or discussions.

Report vulnerabilities privately using either of the following channels:

1. **GitHub Private Vulnerability Reporting (Preferred):**
   [Open a private security advisory](https://github.com/modelscript/modelscript/security/advisories/new)
2. **Email:** `security@modelscript.org` with a detailed description, affected component(s), impact assessment, and reproduction steps.

## Triage & Disclosure SLA

We aim to respond to all valid security reports on the following target schedule:

| Stage / Severity                     | Target Timeline        |
| :----------------------------------- | :--------------------- |
| Initial acknowledgement              | Within 2 business days |
| Triage & severity classification     | Within 5 business days |
| Critical (CVSS 9.0–10.0) remediation | Within 7 days          |
| High (CVSS 7.0–8.9) remediation      | Within 30 days         |
| Medium / Low remediation             | Next scheduled release |

Coordinated public disclosure occurs after a fix and release advisory are available.

## Secret Rotation & Incident Response

If any production secret or signing key is suspected of compromise, rotate it immediately and re-verify deployment hardening with `npx tsx scripts/ops/preflight-audit.ts --strict`:

- **`JWT_SECRET`**: Generate a new 256-bit secret (`openssl rand -hex 32`) and restart the API service (invalidates active sessions).
- **`TOTP_ENCRYPTION_KEY`**: Re-encrypt stored MFA secrets before swapping keys, or require affected users to re-enroll TOTP.
- **`AUDIT_HMAC_SECRET`**: Rotate in `.env.production` / Kubernetes Secrets (`modelscript-enterprise-secrets`); note prior audit log entries remain verifiable against the previous key.
- **`MSX_ATTESTATION_PRIVATE_KEY` & `MSX_LICENSE_KEY`**: Generate a new offline Ed25519 keypair, revoke compromised license tokens, and re-mint customer licenses.
- **`TIMESCALE_PASSWORD` & Mosquitto `passwd`**: Rotate database credentials (`ALTER USER modelscript WITH PASSWORD '...'`) and regenerate `/mosquitto/config/passwd` via `mosquitto_passwd`.
- **`STRIPE_WEBHOOK_SECRET` & `CLOUDFLARE_TUNNEL_TOKEN`**: Rotate in the Stripe / Cloudflare dashboard and update `.env.production`.
