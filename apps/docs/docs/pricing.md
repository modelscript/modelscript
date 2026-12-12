---
title: Pricing & Licensing
description: Open-source Community Edition and air-gapped Enterprise Appliance deployments for ModelScript.
pageClass: pricing-page
---

<script setup lang="ts">
import { useI18n } from "./.vitepress/theme/i18n";

const { isRtl } = useI18n();
</script>

<div v-if="isRtl">

# الأسعار والتراخيص

ابدأ مجاناً مع **النسخة المجتمعية** مفتوحة المصدر (`AGPL-3.0-or-later`)، أو انشر **منظومة المؤسسات المعزولة** للعمل دون إنترنت مع تسجيل الدخول الموحد والحوكمة والحوسبة الفائقة المحلية.

<PricingPlans />

---

## أي نسخة أحتاج؟

| إذا كنت...                                                                                     | اختر                                        |
| :--------------------------------------------------------------------------------------------- | :------------------------------------------ |
| تتعلم أو تدرّس أو تدير مختبر ذكاء اصطناعي جامعي/عام أو تبني نماذج وبيانات مفتوحة المصدر         | **المجتمع والأكاديميا** (`$0` · `AGPL-3.0`) |
| تشغّل بوابات CI معزولة، أو مسح 100 ألف حالة HPC، أو تدريب الذكاء الفيزيائي السيادي على أرشيفاتك | **منظومة المؤسسات المعزولة**                |
| تبحث عن ترخيص إعادة توزيع تجاري / OEM لحزمة SDK                                                | [تواصل معنا](mailto:sales@modelscript.org)  |

### المختبرات العامة والجامعات والأبحاث مفتوحة المصدر

يمكن للباحثين الرئيسيين في الجامعات ومجموعات الذكاء الفيزيائي المفتوح تشغيل المترجم الكامل، و{{metrics.cleanroomStdlibs}} مكتبة قياسية نظيفة، والمُحكّم الرسمي بـ {{metrics.theoryOracles}} محكّماً، ومترجم `msx ml-dataset`، و`@modelscript/webgpu-slm`، و`modelscript-rlvr` (`veRL` / `TRL` / `GRPO`) على محطات العمل الجامعية وعناقيد Slurm بتكلفة **$0** بموجب رخصة `AGPL-3.0-or-later`. لطلب وصول معاينة أكاديمية مبكر إلى مجموعات بيانات **ModelScript Commons** المعتمدة للتدريب المسبق واللاحق وحزم اختبارات `sealed_test` المرجعية، راسل [contact@modelscript.org](mailto:contact@modelscript.org?subject=%5BAcademic%20Preview%5D%20ModelScript%20Commons).

---

## خطط التجارب المؤسسية والمختبرات الحكومية لمدة 30 يوماً

قيّم النسخة المؤسسية على مستودعاتك الهندسية وحدودك التنظيمية وخرائط طريق الذكاء الاصطناعي الداخلية عبر ثلاثة مسارات تجريبية منظمة لمدة 30 يوماً:

### المسار 1: تجربة بوابات CI/CD والامتثال المعزولة (منظومة المؤسسات)

مصممة للمرافق الخاضعة للتنظيم، وفرق الطيران والفضاء، ومصنّعي السيارات، وفرق الأجهزة الطبية العاملة داخل بيئات معزولة (`AIRGAP_ENFORCED=true`):

- **الأسبوع 1 — نشر المنظومة المعزولة عن الشبكة:** انشر حزمة `ghcr.io/modelscript/appliance` المكتفية ذاتياً عبر Docker Compose أو Kubernetes (`ee/deploy/`) مع مفتاح تقييم Ed25519 المحلي ومزود الهوية الداخلي OIDC/SAML.
- **الأسبوع 2 — رموز CI المقيدة بالنطاق:** أصدر رموز خدمة CI مقيدة بالمستودع بتوقيع HMAC-SHA256 (`POST /api/v1/ee/ci-tokens/mint`) بصلاحيات `ci:gate` و`airgap:verify` و`dossier:read` لعمال GitLab CI أو GitHub Enterprise الداخليين.
- **الأسبوع 3 — تفعيل بوابات طلبات الدمج:** اربط `msx ci gate --preset power-grid` (أو `--preset mbse` / `--preset pcb`) بطلبات الدمج النشطة لفرض فحوصات سكونية خالية من الأخطاء وحدود الأمان وتكافؤ الخيط الرقمي عبر المجالات.
- **الأسبوع 4 — ملفات الامتثال الموقّعة:** صدّر تقارير `results.sarif` و`junit.xml` ومخرجات `dossier.json` بـ SHA-256 وملفات الامتثال الموقّعة بـ Ed25519 (NERC RSAWs أو NIST OSCAL 1.1 أو ملفات تاريخ التصميم FDA 21 CFR Part 11) لاعتماد التدقيق الداخلي.

راجع أدلة [منظومة المؤسسات المعزولة](/guide/air-gapped-appliance) و[CI/CD وGitHub Actions](/guide/ci-cd) للحصول على قوالب النشر وخطوط الأنابيب.

### المسار 2: تجربة مسح 10,000 حالة HPC متعددة الصيغ (سحابي أو Slurm/K8s محلي)

مصممة لمخططي أنظمة الطاقة، وفرق التحقق من أشباه الموصلات/لوحات PCB، ومهندسي التحكم الذين يشغّلون حملات Monte Carlo أو Sobol أو Latin Hypercube واسعة النطاق:

- **الأسبوع 1 — تجهيز مساحة العمل وتجزئة الحزم:** احزم مساحة عمل Modelica أو PSS/E أو PSCAD أو SPICE أو KiCad متعددة الملفات في حزمة مضغوطة مفهرسة بـ SHA-256 عبر `msx sweep run`.
- **الأسبوع 2 — اختيار القوالب ومعايرة التوزيع:** قس أداء شرائح تجريبية صغيرة مقابل القوالب المدمجة (`psse-n1`، `pscad-scr-lvrt`، `modelica-uq`، `spice-pvt`، `kicad-tolerance`) واضبط `--shard-size` و`--max-parallel` لعنقود Slurm أو Kubernetes المحلي.
- **الأسبوع 3 — التنفيذ الموزع لـ 10,000 عينة:** أطلق الحملة الكاملة عبر `msx sweep run --target hpc` (أو `--target appliance`) أو تفاعلياً من واجهة `/hpc/sweeps` باستخدام رموز `hpc:sweep:submit`.
- **الأسبوع 4 — مراجعة الحساسية والحدود التشغيلية:** افحص مخططات SVG التفاعلية لنطاقات المعاملات وترتيب أسوأ الحالات وتقرير `report.html` المجمّع مع قادة الهندسة لتثبيت هوامش التصميم.

راجع دليل [مسح الدفعات عبر HPC](/guide/hpc-batch-sweeps) للاطلاع على قوالب المسح وإعدادات التوزيع.

### المسار 3: تجربة مصنع البيانات والذكاء الفيزيائي السيادي RLVR (منظومة المؤسسات + Slurm/GPU)

مصممة للمختبرات الوطنية، وشركات المرافق، ومصانع الرقاقات، وفرق الذكاء الاصطناعي في الشركات لتحويل الأرشيفات الخاصة أو المصنفة إلى نماذج تأسيسية داخلية ونماذج SLM متخصصة (`AIRGAP_ENFORCED=true`):

- **الأسبوع 1 — البيئة المعزولة وحزمة المكتبات النظيفة:** انشر `modelscript-appliance` وعقد `hpc-worker` المعزولة داخل محيط Kubernetes أو Docker الخالي من التسرب مع وحدة تخزين `msx ci airgap-bundle --preset stdlib-core` الموثقة بـ SHA-256.
- **الأسبوع 2 — تجميع المستودعات وتنقيتها عبر 4 بوابات:** شغّل `msx ml-dataset compile` و`msx ml-dataset audit` عبر مستودعات `.mo` و`.sysml` و`.raw` و`.pscx` و`.step` و`.slx` و`.cir` الداخلية — لتصفية أخطاء النحو والوحدات وSMT وعزل تسريبات التقييم وإصدار بيانات نسب MLCommons Croissant مع سياسات `allowPretrain` / `allowPosttrain`.
- **الأسبوع 3 — حلقة RLVR متعددة العمال مقاومة للتحايل:** أطلق مجمعات `msx rlvr-serve` عبر عقد Slurm/GPU المتصلة بخطوط PyTorch `veRL` أو `TRL` أو `GRPO` أو `modelscript-trainer` Dynamic-$m$ Zonotope — لتقييم التعديلات المقترحة عبر {{metrics.theoryOracles}} محكّم نظريات Nelson-Oppen وبوابات أمان Zonotope.
- **الأسبوع 4 — الترقية المرجعية والاعتماد التنظيمي:** قيّم نقاط التحقق مقابل مجموعات اختبار داخلية محمية وصدّر ملفات حوكمة موقّعة بـ Ed25519 (SARIF 2.1 أو NIST OSCAL أو FERC CEII أو ITAR/EAR) تؤكد عدم خروج أي بايت من البيئة المعزولة.

راجع أدلة [RLVR والبيانات ونماذج SLM](/guide/rlvr-and-slm)، و[منظومة المؤسسات المعزولة](/guide/air-gapped-appliance)، و[الأمان والامتثال والمشتريات](/guide/security-and-procurement) لتفاصيل المعمارية.

---

## الأسئلة الشائعة

### كيف يُرخّص مودل سكريبت؟

يعتمد مودل سكريبت نموذج **النواة المفتوحة (Open Core)** برخصتين:

- **النواة المفتوحة (`AGPL-3.0-or-later`):** محللات اللغات، وبيئة التشغيل، والحلالات، وخادم اللغة، وأداة CLI، وخادم MCP، وبيئة IDE مفتوحة المصدر بالكامل.
- **النسخة المؤسسية (`LicenseRef-ModelScript-Enterprise`):** الحوكمة، والنشر المعزول، وتسجيل الدخول الموحد، وSlurm HPC، والتوائم الرقمية، وتوليد كود الأجهزة في الحلقة (HIL)، وجسور PLM تقع في مجلد `ee/` وتتطلب مفتاح ترخيص محلياً صالحاً.

### هل يمكن لفريقي استخدام النسخة المجتمعية داخلياً دون دفع رسوم؟

**نعم عموماً.** تشغيل البرمجيات غير المعدّلة بموجب `AGPL-3.0-or-later` — أو تشغيل نسخ معدّلة للاستخدام الداخلي الحصري لموظفي مؤسستك — لا يفرض عادةً التزامات مشاركة الكود عبر الشبكة بموجب القسم 13 من AGPLv3، بشرط عدم إتاحة النسخة المعدّلة عبر الشبكة لمستخدمين خارجيين (مثل العملاء أو المقاولين الخارجيين أو الجمهور). ونظراً لأن الالتزامات القانونية تعتمد على بنية النشر لديك، يرجى مراجعة مستشارك القانوني لتأكيد حالتك.

### كيف تُسعَّر منظومة المؤسسات؟

يُخصَّص تسعير منظومة المؤسسات بناءً على عدد المواقع والمقاعد وبيئة النشر (معزول عن الشبكة، عناقيد HPC محلية) ومستوى الدعم. استخدم نموذج التقييم أعلاه أو راسل [sales@modelscript.org](mailto:sales@modelscript.org?subject=%5BEnterprise%20Appliance%20Inquiry%5D%20Pricing) للحصول على عرض مخصص بعد مكالمة تحديد نطاق قصيرة.

### كيف تعمل منظومة المؤسسات دون اتصال بالإنترنت؟

إنها حزمة حاويات مكتفية ذاتياً (`ghcr.io/modelscript/appliance`) مع قوالب Docker Compose وKubernetes (`ee/deploy/`). صُممت للعمل منفصلةً تماماً عن الإنترنت باستخدام وحدة تخزين محلية ومفتاح ترخيص Ed25519 غير متصل.

### هل تجعلنا منظومة المؤسسات متوافقين مع NERC CIP أو FERC CEII أو ITAR أو FDA 21 CFR Part 11؟

لا يمكن لأي منتج تحقيق الامتثال بمفرده. توفر المنظومة الضوابط التقنية (التشغيل دون اتصال، وسجلات التدقيق، والتحكم بالوصول، والموافقات) والوثائق الداعمة التي تساعد برنامج الامتثال لديك. أما الامتثال نفسه فيعتمد على كيفية النشر والتشغيل، لذا يرجى مراجعة الوثائق من قبل فريق الامتثال أو الشؤون القانونية.

### ماذا لو أردنا تضمين مودل سكريبت داخل منتج مغلق المصدر؟

تتوفر تراخيص إعادة التوزيع التجاري OEM عند الطلب للموردين الذين يضمّنون مكتبات مودل سكريبت داخل برمجيات SaaS أو تطبيقات سطح المكتب الخاصة. [تواصل معنا](mailto:sales@modelscript.org?subject=%5BOEM%20Licensing%20Inquiry%5D%20ModelScript) لمناقشة معمارية منتجك والشروط.

### هل يمكننا تجربة منظومة المؤسسات أولاً؟

**نعم.** نوفر اتفاقيات تقييم لمدة 30 يوماً مع دعم تقني مباشر. أرسل النموذج أعلاه أو راسل [sales@modelscript.org](mailto:sales@modelscript.org?subject=%5BEvaluation%20Request%5D%20ModelScript%2030-Day%20Evaluation) للبدء.

### ماذا يحدث إذا انتهت صلاحية ترخيص المؤسسات؟

يؤدي انتهاء صلاحية مفتاح الترخيص المحلي إلى إيقاف ميزات النسخة المؤسسية (`ee/`) مع إبقاء بيانات النواة المفتوحة سليمة. تواصل معنا قبل تاريخ التجديد للحصول على مفتاح جديد.

</div>
<div v-else>

# Pricing & Editions

Start free with the open-source **Community Edition** (`AGPL-3.0-or-later`), or deploy the self-contained **Enterprise Appliance** for air-gapped networks, SSO, governance, and on-premise HPC.

<PricingPlans />

---

## Which edition do I need?

| If you are...                                                                                        | Choose                                       |
| :--------------------------------------------------------------------------------------------------- | :------------------------------------------- |
| Learning, teaching, running a public/university AI lab, or building open-source models & datasets    | **Community & Academic** (`$0` · `AGPL-3.0`) |
| Running air-gapped CI gates, 100k HPC sweeps, or sovereign Physical AI training on internal archives | **Enterprise Appliance**                     |
| Looking for commercial / OEM SDK redistribution licensing                                            | [Contact us](mailto:sales@modelscript.org)   |

### Public, University & Open-Source Research Labs

University principal investigators, graduate labs, and open-weights Physical AI groups can run the full compiler, {{metrics.cleanroomStdlibs}} clean-room standard libraries, {{metrics.theoryOracles}}-oracle formal verifier, `msx ml-dataset` compiler, `@modelscript/webgpu-slm`, and `modelscript-rlvr` (`veRL` / `TRL` / `GRPO`) on campus workstations and Slurm clusters at **$0** under `AGPL-3.0-or-later`. To request early academic preview access to **ModelScript Commons** certified pre-train/post-train datasets and `sealed_test` RLVR benchmark suites, email [contact@modelscript.org](mailto:contact@modelscript.org?subject=%5BAcademic%20Preview%5D%20ModelScript%20Commons).

---

## 30-Day Enterprise & Government Lab Pilot Blueprints

Evaluate the Enterprise Edition against your own engineering repositories, regulatory boundaries, and internal AI roadmaps with three structured 30-day pilot tracks:

### Track 1: Air-Gapped CI/CD & Compliance Gatekeeper Pilot (Enterprise Appliance)

Designed for regulated utilities, aerospace teams, automotive OEMs, and medical device teams operating inside isolated enclaves (`AIRGAP_ENFORCED=true`):

- **Week 1 — Zero-Egress Appliance Deployment:** Deploy the self-contained `ghcr.io/modelscript/appliance` bundle via Docker Compose or Kubernetes (`ee/deploy/`) with your offline Ed25519 evaluation license key and internal OIDC/SAML identity provider.
- **Week 2 — Scoped CI Workload Tokens:** Mint repository-restricted HMAC-SHA256 CI service tokens (`POST /api/v1/ee/ci-tokens/mint`) with `ci:gate`, `airgap:verify`, and `dossier:read` scopes for your internal GitLab CI or GitHub Enterprise runners.
- **Week 3 — Turnkey PR & MR Gating:** Wire `msx ci gate --preset power-grid` (or `--preset mbse` / `--preset pcb`) into active pull and merge requests to enforce zero-error static checks, safety bounds, and cross-domain digital thread parity.
- **Week 4 — Signed Compliance Dossiers:** Export `results.sarif`, `junit.xml`, SHA-256 `dossier.json` artifacts, and Ed25519-signed regulatory dossiers (NERC RSAWs, NIST OSCAL 1.1, or FDA 21 CFR Part 11 Design History Files) for internal audit sign-off.

See the [Air-Gapped Enterprise Appliance](/guide/air-gapped-appliance) and [CI/CD & GitHub Actions](/guide/ci-cd) guides for deployment manifests and pipeline templates.

### Track 2: 10,000-Case Polyglot HPC Sweep Pilot (Hosted HPC or On-Prem Slurm/K8s)

Designed for power systems planners, semiconductor/PCB verification teams, and control engineers running large-scale Monte Carlo, Sobol, or Latin Hypercube sweeps:

- **Week 1 — Workspace Staging & Bundle Hashing:** Package your multi-file Modelica, PSS/E, PSCAD, SPICE, or KiCad workspace into a deduplicated, SHA-256-indexed compressed workspace bundle via `msx sweep run`.
- **Week 2 — Template Selection & Sharding Calibration:** Benchmark small pilot shards against built-in sweep templates (`psse-n1`, `pscad-scr-lvrt`, `modelica-uq`, `spice-pvt`, `kicad-tolerance`) and configure `--shard-size` and `--max-parallel` for your Hosted HPC allocation or on-premise Slurm/Kubernetes cluster.
- **Week 3 — 10,000-Sample Sharded Execution:** Dispatch the full 10,000-case sharded campaign via `msx sweep run --target hpc` (or `--target appliance`) or interactively from the `/hpc/sweeps` web workbench using `hpc:sweep:submit` tokens.
- **Week 4 — Sensitivity & Envelope Review:** Inspect interactive SVG parameter-range charts, worst-case corner rankings, and the consolidated `report.html` artifact with engineering leads to lock in design margins.

See the [HPC Batch Sweeps](/guide/hpc-batch-sweeps) guide for sweep templates, sharding configuration, and Slurm/Kubernetes runner setup.

### Track 3: Sovereign Physical AI Dataset & RLVR Factory Pilot (Enterprise Appliance + Slurm/GPU)

Designed for national laboratories, utilities, semiconductor fabs, and OEM AI teams turning proprietary or classified archives into internal foundation models and domain SLMs (`AIRGAP_ENFORCED=true`):

- **Week 1 — Zero-Egress Enclave & Clean-Room Bundle:** Deploy `modelscript-appliance` and isolated `hpc-worker` nodes inside your air-gapped Kubernetes or Docker perimeter alongside a SHA-256 verified `msx ci airgap-bundle --preset stdlib-core` volume.
- **Week 2 — 4-Gate Vault Compilation & Decontamination:** Run `msx ml-dataset compile` and `msx ml-dataset audit` across legacy internal `.mo`, `.sysml`, `.raw`, `.pscx`, `.step`, `.slx`, and `.cir` repositories—filtering syntax/unit/SMT errors, quarantining evaluation leaks, and emitting MLCommons Croissant lineage manifests with tenant `allowPretrain` / `allowPosttrain` policies.
- **Week 3 — Multi-Worker Anti-Hack RLVR Loop:** Launch headless `msx rlvr-serve` pools across internal Slurm/GPU nodes connected to your PyTorch `veRL`, `TRL`, `GRPO`, or `modelscript-trainer` Dynamic-$m$ Zonotope pipeline—scoring candidate edits with {{metrics.theoryOracles}} Nelson-Oppen theory oracles and hidden-corner Zonotope safety gates.
- **Week 4 — Benchmark Promotion & Regulatory Sign-Off:** Evaluate checkpoints against sealed internal holdouts and export Ed25519-signed SARIF 2.1, NIST OSCAL, FERC CEII, or ITAR/EAR governance dossiers confirming zero bytes exited the enclave.

See [RLVR, Datasets & Compact SLMs](/guide/rlvr-and-slm), [Air-Gapped Enterprise Appliance](/guide/air-gapped-appliance), and [InfoSec, Compliance & Procurement](/guide/security-and-procurement) for architecture details.

<!-- <HpcRoiCalculator /> -->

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

</div>
