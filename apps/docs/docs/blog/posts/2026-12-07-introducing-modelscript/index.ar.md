---
title: "إطلاق ModelScript: إتاحة الهندسة الرقمية والذكاء الاصطناعي الفيزيائي الموثوق للجميع"
slug: introducing-modelscript
date: 2026-12-07
author: omar
tags: [launch, modelica, digital-engineering, physical-ai, wasm]
featured: true
draft: false
aiDisclosure: [Carbon, Neon]
description: "تحرير ومحاكاة وتحقق رسمي مفتوح المصدر عبر الويب للهندسة الرقمية والذكاء الاصطناعي الفيزيائي الموثوق عبر {{metrics.languages}} لغة وصيغة."
---

<script setup>
import { useWorkbenchUrls } from "../../../.vitepress/theme/util/network";

const { studioUrl } = useWorkbenchUrls();
</script>

<BlogLiveEditor
  lang="modelica"
  title="ذراع روبوتية ثلاثية الدرجات في Modelica"
  description="نموذج حركي وديناميكي في Modelica يعمل محلياً عبر WebAssembly دون تثبيت."
  domain="ModelScript Modelica · المحاكاة والتحقق"
  figure="الشكل 1"
  hint="افتح المحرر التفاعلي لتعديل المعاملات، ومشاهدة المخطط ثلاثي الأبعاد، وتشغيل المحاكاة مباشرة في المتصفح."
  caption="بيئة ModelScript تشغّل نموذج Modelica محلياً في المتصفح."
/>

بسم الله الرحمن الرحيم. قدّمتُ في أكتوبر ورقة بحثية عن **ModelScript** في مؤتمر Modelica & FMI الأمريكي 2026 في معهد جورجيا للتقنية (Georgia Tech)، طرحتُ فيها فكرة بسيطة: تعاني الهندسة الرقمية من التشتت لأن النماذج تُعامل كملفات مغلقة تابعة لمورّدين منفصلين بدلاً من التعامل معها كشيفرة نصية حية يمكن لمترجم مفتوح المصدر تحليلها والتحقق منها.

اليوم يدخل **ModelScript** مرحلة المعاينة العامة — منصة ويب موحّدة متعددة اللغات تجمع بين التحرير، والمحاكاة متعددة المجالات، والتحقق الرياضي الرسمي عبر **{{metrics.engineeringLanguages}}** صيغة هندسية، بما في ذلك **Modelica** و **SysML v2** و **EPANET** و **PSS/E** و **PSCAD** و **SPICE** و **OWL 2**.

### لماذا ModelScript؟

- **تشغيل فوري في المتصفح وبدون احتكار:** يعمل المترجم اللغوي (`WASM GLR`) والمحاكي (`SUNDIALS CVODE / Sparse LDL^T`) ومحركات التحقق الرسمي بالكامل داخل WebAssembly، كما تتوفر نسخة قابلة للتشغيل في بيئات CI المعزولة عن الشبكة.
- **الذكاء الاصطناعي الفيزيائي الموثوق (Trustworthy Physical AI):** بدلاً من قبول مخرجات النماذج اللغوية دون ضمانات، يربط ModelScript بين قواعد التدقيق السكوني (`{{metrics.lintRules}}` قاعدة) ومُحكّمات التحقق الرسمي (`{{metrics.theoryOracles}}` محكماً) لضمان السلامة الفيزيائية والأبعاد والاتساق الهندسي.

<p>
  <a :href="studioUrl" target="_blank" rel="noopener noreferrer">افتح بيئة ModelScript الكاملة ←</a>
</p>
