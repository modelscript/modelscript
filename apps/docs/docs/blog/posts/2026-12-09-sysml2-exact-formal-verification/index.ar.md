---
title: "التحقق الرسمي من نموذج Apollo 11 لـ Airbus بلغة SysML v2: إثبات المعادلات وموازنات الكتلة"
slug: sysml2-exact-formal-verification
date: 2026-12-09
author: omar
tags: [sysml2, formal-verification, systems-engineering, digital-thread, wasm]
featured: false
draft: false
aiDisclosure: [Carbon, Neon]
coverImage: /blog/assets/2026-12-09-sysml2-exact-formal-verification/cover.jpg
ogBgLayout: center
description: "كيف يستورد مودل سكريبت مستودع Apollo 11 SysML v2 من Airbus المكوّن من 28 ملفاً، ويثبت معادلات الصواريخ وموازنات الكتلة بحسابات كسرية دقيقة، ويعمل مباشرة في المتصفح عبر WebAssembly."
ogAlt: "التحقق الرسمي من نموذج Apollo 11 لـ Airbus بلغة SysML v2 عبر WebAssembly"
---

<script setup>
import { computed } from "vue";
import { useWorkbenchUrls } from "../../../.vitepress/theme/util/network";
import apollo11Sysml from "./files/Apollo11MissionSubset.sysml?raw";
import apollo11BurnMo from "./files/Apollo11TliBurn.mo?raw";
import sysml2PipelineSpec from "./files/sysml2-formal-pipeline-diagram.json";

const { studioUrl, workbenchUrl } = useWorkbenchUrls();
const apolloStudioUrl = computed(() => {
  const base = workbenchUrl.value;
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}folder=${encodeURIComponent("github:///airbus/apollo-11-sysml-v2?ref=main")}&open=${encodeURIComponent("Analysis/CalculationsPackage.sysml")}`;
});
</script>

<BlogLiveEditor
  lang="sysml2"
  :files="[
    { filename: 'Apollo11MissionSubset.sysml', code: apollo11Sysml },
    { filename: 'Apollo11TliBurn.mo', lang: 'modelica', code: apollo11BurnMo },
  ]"
  poster-light="/blog/assets/2026-12-09-sysml2-exact-formal-verification/apollo11-light.webp"
  poster-dark="/blog/assets/2026-12-09-sysml2-exact-formal-verification/apollo11-dark.webp"
  title="موازنة الكتلة والطاقة والمسار لنموذج Apollo 11 من Airbus"
  description="مقتطف SysML v2 مكوّن من 306 أسطر مستخلص من airbus/apollo-11-sysml-v2 مع متطلبات متتبعة، وتجميع قائمة مواد بوزن 47,220 كغ، ووحدات SI مختلطة، وإعادة تشغيل حالات الطيران، والتحسين الدقيق، واستخراج نواة التعارض الدنيا، ومحاكاة اشتعال SPS بلغة Modelica."
  domain="ModelScript SysML v2 · دراسة حالة Apollo 11"
  figure="الشكل 1"
  hint="شغّل بيئة العمل لاستعراض المتطلبات والهوامش، والإثبات الرسمي (Nominal SAT، وSaturn V 43.5t MUS، وتحسين OMT، وشهادة SHA-256)، وإعادة تشغيل الحالات، أو انتقل إلى Apollo11TliBurn.mo → المحاكاة."
  caption="بيئة عمل SysML v2 وModelica في مودل سكريبت تتحقق من نموذج Apollo 11 وتحاكيه مباشرة عبر WebAssembly في المتصفح."
/>

بسم الله الرحمن الرحيم. تعتمد فرق هندسة الطيران والفضاء والسيارات لغة **SysML v2** لربط المتطلبات وموازنات العتاد ودراسات المفاضلة في مكان واحد قبل بناء أي نموذج مادي. ومع اتساع النماذج عبر عشرات الملفات، تتسلل أخطاء دقيقة يصعب رصدها بالمراجعة البشرية: استدعاء معادلة ينقصه معامل، أو كتلة صاروخ إطلاق تحتفظ بحد كتلة قديم بينما تتطور الأنظمة الفرعية، أو وحدات مختلطة مثل الغرام والكيلوواط تنحرف داخل جداول الفاصلة العائمة.

تتعامل معظم أدوات النمذجة مع قيود SysML v2 كوثائق سلبية — أو تكتفي بالإبلاغ عن "فشل" نموذج من 200 متطلب دون تحديد السبب الجذري. لقد طورتُ محرك SysML v2 في مودل سكريبت ليمنح المهندسين تغذية راجعة رياضية دقيقة وفورية داخل المتصفح، أو في بيئة CI، أو من سطر الأوامر.

---

## التحقق من مستودع Apollo 11 لـ Airbus بلغة SysML v2

يمثل مستودع [Apollo 11 SysML v2](https://github.com/airbus/apollo-11-sysml-v2) مفتوح المصدر من Airbus (بترخيص MPL-2.0، حقوق النشر 2026 Airbus) مساهمة قيّمة لمجتمع هندسة النظم المعتمدة على النماذج (MBSE) — وهو هيكل بحثي غني يضم 28 ملفاً و7,196 سطراً يجمع بين أرقام مستندة إلى NASA وتقديرات افتراضية عبر مراحل Saturn V، ووحدة القيادة والخدمة (_Columbia_)، والمركبة القمرية (_Eagle_)، وتحليلات فرق السرعة $\Delta v$، ومتطلبات المهمة.

<div class="apollo-cta-wrap">
  <a :href="apolloStudioUrl" class="apollo-studio-cta" target="_blank" rel="noopener noreferrer">
    <span class="apollo-studio-cta-icon" aria-hidden="true">
      <svg viewBox="0 0 100 100" width="42" height="42" fill="none">
        <mask id="apollo-vscode-mask" width="100" height="100" x="0" y="0" mask-type="alpha" maskUnits="userSpaceOnUse">
          <path fill="#fff" fill-rule="evenodd" d="M70.912 99.317a6.223 6.223 0 0 0 4.96-.19l20.589-9.907A6.25 6.25 0 0 0 100 83.587V16.413a6.25 6.25 0 0 0-3.54-5.632L75.874.874a6.226 6.226 0 0 0-7.104 1.21L29.355 38.04 12.187 25.01a4.162 4.162 0 0 0-5.318.236l-5.506 5.009a4.168 4.168 0 0 0-.004 6.162L16.247 50 1.36 63.583a4.168 4.168 0 0 0 .004 6.162l5.506 5.01a4.162 4.162 0 0 0 5.318.236l17.168-13.032L68.77 97.917a6.217 6.217 0 0 0 2.143 1.4ZM75.015 27.3 45.11 50l29.906 22.701V27.3Z" clip-rule="evenodd" />
        </mask>
        <g mask="url(#apollo-vscode-mask)">
          <path fill="#0065A9" d="M96.461 10.796 75.857.876a6.23 6.23 0 0 0-7.107 1.207l-67.451 61.5a4.167 4.167 0 0 0 .004 6.162l5.51 5.009a4.167 4.167 0 0 0 5.32.236l81.228-61.62c2.725-2.067 6.639-.124 6.639 3.297v-.24a6.25 6.25 0 0 0-3.539-5.63Z" />
          <path fill="#007ACC" d="m96.461 89.204-20.604 9.92a6.229 6.229 0 0 1-7.107-1.207l-67.451-61.5a4.167 4.167 0 0 1 .004-6.162l5.51-5.009a4.167 4.167 0 0 1 5.32-.236l81.228 61.62c2.725 2.067 6.639.124 6.639-3.297v.24a6.25 6.25 0 0 1-3.539 5.63Z" />
          <path fill="#1F9CF0" d="M75.858 99.126a6.232 6.232 0 0 1-7.108-1.21c2.306 2.307 6.25.674 6.25-2.588V4.672c0-3.262-3.944-4.895-6.25-2.589a6.232 6.232 0 0 1 7.108-1.21l20.6 9.908A6.25 6.25 0 0 1 100 16.413v67.174a6.25 6.25 0 0 1-3.541 5.633l-20.601 9.906Z" />
        </g>
      </svg>
    </span>
    <span class="apollo-studio-cta-copy">
      <span class="apollo-studio-cta-title">افتح مساحة عمل Apollo 11 الكاملة (28 ملفاً) في VS Code ←</span>
      <span class="apollo-studio-cta-sub">يحمّل airbus/apollo-11-sysml-v2 مباشرة عند Analysis/CalculationsPackage.sysml في WebAssembly</span>
    </span>
  </a>
</div>

فهرس مودل سكريبت جميع الملفات الـ 28 و8,994 رمزاً دون أي أخطاء نحوية. وقد التقط مدقق التوقيعات تلقائياً المشكلة الأولى أدناه ([`S3015`](/reference/linter-rules#sysml2-s3015) في موضعَي استدعاء). أما المشكلتان الأخريان فقد تم رصدهما بمراجعة أرقام النموذج يدوياً، وتم ترميزهما كقيود رسمية في بيئة العمل المدمجة أدناه لإثبات التعارض الداخلي بين عبارات النموذج نفسه:

1. **إسقاط معامل الجاذبية $g_0$ في استدعاء فرق السرعة ([`S3015`](/reference/linter-rules#sysml2-s3015)):** تُكتب معادلة تسيولكوفسكي للصواريخ عادةً إما بثلاثة مدخلات باستخدام سرعة العادم ($\Delta v = v_e \ln(m_0/m_f)$) أو بأربعة مدخلات باستخدام الدفع النوعي بالثواني والجاذبية القياسية ($\Delta v = I_{\text{sp}}\, g_0 \ln(m_0/m_f)$). في ملف `CalculationsPackage.sysml`، تُعرّف `calculateDeltaV` بأربعة معاملات، بينما يستدعيها حسابا اشتعال لاحقان بثلاثة معاملات فقط:

```sysml
// من airbus/apollo-11-sysml-v2 (MPL-2.0) — Analysis/CalculationsPackage.sysml
calc def calculateDeltaV {
    in isp :> specificImpulse;
    in g0 :> ISQ::acceleration;
    in m0 :> ISQ::mass;
    in mf :> ISQ::mass;
    return deltaV :> ISQ::speed = isp * g0 * ln(m0 / mf);
}

// [S3015] المتوقع 4 معاملات 'in' مطلوبة، لكن تم تمرير 3 (إسقاط g0):
return deltaV :> ISQ::speed = calculateDeltaV(isp, initialMass, finalMass);
```

ولأن الصيغة النحوية سليمة، يؤدي إسقاط `g0` إلى ربط `initialMass -> g0` و`finalMass -> m0` وترك `mf` غير مربوط — بينما يفشل تطابق الكميات الفيزيائية لأن `ISQ::mass` لا تتطابق مع `ISQ::acceleration`.

2. **فجوة بمقدار 1,880 كغ بين حمولة Saturn V وكتلتي CSM/LM المنمذجتين:** مجموع كتلتي وحدة القيادة والخدمة (30,440 كغ) والمركبة القمرية (14,940 كغ) يبلغ **45,380 كغ** (+1,880 كغ فوق قيمة **43,500 كغ** المحددة في `payloadToLunarTransferOrbit`) — أو **47,220 كغ** (+3,720 كغ) عند احتساب محوّل SLA بوزن 1,840 كغ.
3. **هدف انقطاع الاتصال 10 دقائق مقابل هندسة المدار القمري:** يحدد أحد المتطلبات العليا حداً أقصى للانقطاع اللاسلكي قدره 10 دقائق خلف الجانب البعيد للقمر، بينما ينتج مدار قمري بارتفاع 110 كم **46.1 دقيقة** من الاحتجاب في كل دورة وفق الهندسة المثالية — مما يستدعي إضافة قمر ترحيل قمري أو تعديل ميل المدار.

---

## جرّبها مباشرة: مساحة عمل مهمة Apollo 11

تشغّل بيئة العمل المدمجة أعلاه مقتطفاً مستخلصاً من 306 أسطر من نموذج Airbus (`Apollo11MissionSubset.sysml`) إلى جانب نموذج دفع زمني مرافق (`Apollo11TliBurn.mo`) مباشرة في WebAssembly بالمتصفح.

---

## كيف يعمل محرك التحقق الرسمي

تعمل كل مرحلة — من التحليل اللغوي في WebAssembly وفحص الوحدات إلى حلول SMT والتحسين وتوقيع التجزئة — محلياً داخل نفس العملية:

<MsArchDiagram
  :spec="sysml2PipelineSpec"
  figure="الشكل 2"
  caption="خط أنابيب التحقق من SysML v2 في مودل سكريبت: محلل WASM GLR، وجبر الوحدات الكسري سباعي الأبعاد، وحلول SMT متعددة المستويات، واستخراج نواة التعارض الدنيا، والتحسين الدقيق، وبصمات التكامل SHA-256."
/>

- **وحدات كسرية دقيقة:** تتحول الكميات بالغرام والكيلوواط والدقائق والساعات إلى وحدات SI الأساسية بكسور دقيقة بدلاً من أعداد الفاصلة العائمة 64-بت، مع كشف عدم توافق الأبعاد السبعية مثل مقارنة الكتلة بالكيلوواط ([`S3003`](/reference/linter-rules#sysml2-s3003)) مسبقاً.
- **تقليص فضاء المفاضلة:** بدلاً من توسيع القواعد المتقطعة إلى $2^N$ فرعاً، يربط محرك Lazy CDCL(T) المنطق البولي والتعدادات والأعداد الصحيحة والقيود الخطية فوق Simplex الكسري — ليحل القواعد الـ 19 ويقلّص **75% (6 من 8)** من التوليفات غير الصالحة قبل التقييم.
- **تحديد المتطلبات المتعارضة بدقة:** عند تفعيل حد **Saturn V 43.5t Limit** (43,500 كغ)، يعزل QuickXplain **نواة التعارض الدنيا المكوّنة من 3 قيود** من أصل 19 قاعدة خلال 18 فحصاً:

$$\underbrace{\text{csmMass} \ge 30{,}440 \;\land\; \text{lmMass} \ge 14{,}940}_{\texttt{spacecraftMassFloors}} \;\land\; \underbrace{\text{tliPayloadMass} \ge \text{csmMass} + \text{lmMass}}_{\texttt{tliPayloadRollup}} \;\land\; \underbrace{\text{tliPayloadMass} \le 43{,}500}_{\texttt{maxTliPayloadMass}} \implies \bot$$

- **التحسين الدقيق وسجلات التدقيق:** عند تقليص `tliPayloadMass` (مع تعطيل الحد الأقصى المتعارض)، يثبت المحرك القيمة الدنيا **45,380 كغ** ويولّد بيان SHA-256 مقاوم للتلاعب يوثق النموذج والقيود الفعّالة ونتيجة الحل.

---

## التشغيل في الطرفية أو بيئة CI

يمكنك تشغيل مستودع Airbus الكامل (28 ملفاً) مباشرة عبر أداة `msx`:

```bash
git clone https://github.com/airbus/apollo-11-sysml-v2.git
find apollo-11-sysml-v2 -name '*.sysml' -exec msx sysml check {} +
find apollo-11-sysml-v2 -name '*.sysml' -exec msx sysml verify --ranges --solve {} +
```

وكذلك تشغيل التحقق والتحسين وإصدار شهادة SHA-256 على المقتطف المدمج (`Apollo11MissionSubset.sysml`):

```bash
msx sysml check Apollo11MissionSubset.sysml
msx sysml verify Apollo11MissionSubset.sysml --ranges --solve --unsat-core
msx sysml verify Apollo11MissionSubset.sysml --optimize=tliPayloadMass --direction=min --certificate=apollo11-proof.json
```
