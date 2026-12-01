---
title: Pricing & Licensing
description: Open-source Community Edition and air-gapped Enterprise Appliance deployments for ModelScript.
pageClass: pricing-page
---

# Pricing & Editions

Start free with the open-source **Community Edition** (`AGPL-3.0-or-later`), or deploy the self-contained **Enterprise Appliance** for air-gapped networks, SSO, governance, and on-premise HPC.

<PricingPlans />

---

## Which edition do I need?

| If you are...                                                          | Choose                                     |
| :--------------------------------------------------------------------- | :----------------------------------------- |
| Learning, doing research, building open-source models, or evaluating   | **Community**                              |
| Running ModelScript internally with SSO, air-gapped or regulated needs | **Enterprise Appliance**                   |
| Looking for commercial / OEM redistribution licensing                  | [Contact us](mailto:sales@modelscript.org) |

---

## Frequently Asked Questions

### How is ModelScript licensed?

ModelScript is **open core** with a dual license:

- **Open core (`AGPL-3.0-or-later`).** The language parsers, runtime, solvers, language server, CLI, MCP server, and IDE are open source.
- **Enterprise Edition (`LicenseRef-ModelScript-Enterprise`).** Governance, air-gapped deployment, single sign-on, on-premise HPC, digital twins, hardware-in-the-loop code generation, and PLM connectors live in `ee/` and require a valid offline license key.

### Can my team use the Community edition internally without paying?

**Generally yes.** Running unmodified `AGPL-3.0-or-later` software—or running modified versions strictly for internal employee use inside your organization—typically does not trigger AGPLv3 Section 13 network source-sharing obligations, provided you do not make a modified version available over a network to external users (such as customers, third-party contractors, or the public). Because licensing obligations depend on your specific deployment topology, please have your legal counsel confirm your use case.

### How is the Enterprise Appliance priced?

Enterprise Appliance pricing is customized based on the number of sites and seats, deployment environment (air-gapped, on-premise HPC clusters), and support level. Use the evaluation form above or email [sales@modelscript.org](mailto:sales@modelscript.org?subject=%5BEnterprise%20Appliance%20Inquiry%5D%20Pricing) for a custom quote after a short scoping call.

### How does the Enterprise Appliance work without internet access?

It is a self-contained container bundle (`ghcr.io/modelscript/appliance`) with Docker Compose and Kubernetes manifests (`ee/deploy/`). It is designed to run disconnected from the internet using a local storage volume and an offline Ed25519 license key.

### Does the Enterprise Appliance make us compliant with NERC CIP, FERC CEII, ITAR, or FDA 21 CFR Part 11?

No product can do that on its own. The appliance provides the technical controls (offline operation, audit logs, access control, approvals) and supporting documentation that help your compliance program. Compliance itself depends on how you deploy and operate it. Please have your compliance or legal team review the documentation.

### What if we want to embed ModelScript inside a closed-source product?

Commercial OEM redistribution licenses are available on request for vendors shipping ModelScript libraries inside proprietary SaaS or desktop software. [Contact us](mailto:sales@modelscript.org?subject=%5BOEM%20Licensing%20Inquiry%5D%20ModelScript) to discuss your product architecture and terms.

### Can we try the Enterprise Appliance first?

**Yes.** We offer 30-day evaluation agreements with direct technical support. Submit the form above or email [sales@modelscript.org](mailto:sales@modelscript.org?subject=%5BEvaluation%20Request%5D%20ModelScript%2030-Day%20Evaluation) to start.

### What happens if an Enterprise license lapses?

An expired offline license key switches Enterprise Edition (`ee/`) features off while leaving open-core data intact. Contact us before the renewal date to receive a new offline key.
