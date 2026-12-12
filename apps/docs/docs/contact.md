---
title: Contact
description: Get in touch with the ModelScript team for enterprise licensing, air-gapped deployments, security disclosures, and community support.
---

<script setup lang="ts">
import { useI18n } from "./.vitepress/theme/i18n";

const { isRtl } = useI18n();
</script>

<div v-if="isRtl">

# تواصل مع مودل سكريبت

سواء كنت تنشر مودل سكريبت في بيئة هندسية معزولة عن الشبكة، أو تقيّم ترخيصاً تجارياً، أو تبلغ عن مسألة أمنية، استخدم القنوات أدناه للوصول إلى الفريق المختص.

---

## طلب الوصول المبكر أو التقييم التجريبي أو إرسال ملاحظات

استخدم النموذج أدناه لطلب دعوة إلى [modelscript.net](https://modelscript.net)، أو بدء تقييم حزمة SDK التجارية أو المنظومة المؤسسية المعزولة، أو إخبارنا بالصيغ الهندسية التي تحتاجها:

<WaitlistCapture
  mode="card"
  source="contact"
  default-plan="design-partner"
  heading="تواصل مع فريق مودل سكريبت"
  description="سواء كنت ترغب في الوصول المبكر أو تجربة مجانية لنماذجك أو تفاصيل الترخيص المؤسسي، اترك بريدك الإلكتروني وملخصاً غير سري أدناه."
  submit-label="إرسال الطلب"
/>

---

## التراخيص المؤسسية وOEM والبيئات المعزولة

لمفاتيح تقييم النسخة المؤسسية (`ee/`)، أو شروط SDK التجارية، أو النشر في بيئات NERC CIP / FDA 21 CFR Part 11 / ITAR:

- **البريد الإلكتروني:** [sales@modelscript.org](mailto:sales@modelscript.org)
- **التوثيق:** [دليل إدارة المؤسسات](/guide/administration) · [دليل الاستضافة الذاتية](/network/self-hosting)

---

## الإفصاحات الأمنية

للإبلاغ المسؤول عن ثغرة أمنية في المترجم أو محللات WebAssembly أو إضافة VS Code أو أداة سطر الأوامر، يرجى مراسلتنا مباشرة بدلاً من فتح بلاغ عام:

- **التواصل الأمني:** [security@modelscript.org](mailto:security@modelscript.org)
- **الخصوصية ومعالجة البيانات:** [سياسة الخصوصية](/privacy)

---

## المجتمع والأعطال وطلبات الميزات

لتقارير الأعطال وحالات التحليل النحوي وطلبات دعم اللغات والمساهمات مفتوحة المصدر:

- **بلاغات GitHub:** [github.com/modelscript/modelscript/issues](https://github.com/modelscript/modelscript/issues)
- **نقاشات GitHub:** [github.com/modelscript/modelscript/discussions](https://github.com/modelscript/modelscript/discussions)
- **طلبات الدمج وأدلة المعمارية:** [معمارية المترجم](/architecture/overview) · [مقدمة](/guide/introduction)

</div>
<div v-else>

# Contact ModelScript

Whether you are deploying ModelScript in an air-gapped engineering enclave, evaluating a commercial OEM license, or reporting a security issue, use the channels below to reach the right team.

---

## Request Early Access, Pilot Evaluation, or Share Feedback

Use the form below to request an invite to [modelscript.net](https://modelscript.net), start a Commercial SDK or Enterprise Appliance evaluation, or tell us which engineering formats and workflows you need next:

<WaitlistCapture
  mode="card"
  source="contact"
  default-plan="design-partner"
  heading="Get in touch with the ModelScript team"
  description="Whether you want early access, a free design-partner pilot for your models, or enterprise licensing details, leave your email and a non-confidential summary below. Submissions carry no expectation of privacy to the fullest extent permitted by applicable law."
  submit-label="Send Request"
/>

---

## Enterprise, OEM & Air-Gapped Licensing

For Enterprise Edition (`ee/`) evaluation keys, commercial OEM SDK terms, NERC CIP / FDA 21 CFR Part 11 / ITAR enclave deployments, or dedicated language integrations:

- **Email:** [sales@modelscript.org](mailto:sales@modelscript.org)
- **Documentation:** [Enterprise Administration Guide](/guide/administration) · [Self-Hosting Guide](/network/self-hosting)

---

## Security Disclosures

To report a vulnerability in the compiler, WebAssembly parsers, VS Code extension, CLI, or hosted services responsibly, please email us directly rather than opening a public issue:

- **Security Contact:** [security@modelscript.org](mailto:security@modelscript.org)
- **Privacy & Data Handling:** [Privacy Policy](/privacy)

---

## Community, Bugs & Feature Requests

For bug reports, parser edge cases, language support requests, and open-source contributions:

- **GitHub Issues:** [github.com/modelscript/modelscript/issues](https://github.com/modelscript/modelscript/issues)
- **GitHub Discussions:** [github.com/modelscript/modelscript/discussions](https://github.com/modelscript/modelscript/discussions)
- **Pull Requests & Architecture Guides:** [Compiler Architecture](/architecture/overview) · [Introduction](/guide/introduction)

</div>
