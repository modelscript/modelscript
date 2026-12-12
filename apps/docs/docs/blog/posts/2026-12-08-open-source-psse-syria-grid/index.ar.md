---
title: "محاكاة إعادة إعمار شبكة الكهرباء السورية في المتصفح: ModelScript PSS/E-Compat و OpenIPSL"
slug: open-source-psse-syria-grid
date: 2026-12-08
author: omar
tags: [psse-compat, openipsl, power-systems, modelica, wasm]
featured: false
draft: false
aiDisclosure: [Carbon, Neon]
coverImage: /blog/assets/2026-12-08-open-source-psse-syria-grid/cover.jpg
description: "محاكاة متوافقة مع PSS/E v35، وتهيئة توازن OpenIPSL 3.1.0، وتنفيذ منظومة DAE متناثرة عبر WebAssembly على شبكة 400/230 كيلوفولت اصطناعية لسوريا."
---

<script setup>
import syriaRaw from "./files/SyriaGrid400kV.raw?raw";
import syriaDyr from "./files/SyriaGrid400kV.dyr?raw";
</script>

<BlogLiveEditor
  lang="psse"
  :files="[
    { filename: 'SyriaGrid400kV.raw', code: syriaRaw },
    { filename: 'SyriaGrid400kV.dyr', code: syriaDyr },
  ]"
  title="نموذج شبكة النقل السورية 400/230 كيلوفولت (نموذج اصطناعي)"
  description="شبكة نقل اصطناعية من 28 عقدة بتردد 50 هرتز مع ديناميكيات ما تحت العابر وتحويل إلى OpenIPSL 3.1.0 في WebAssembly."
  domain="ModelScript PSS/E-Compat · تدفق الطاقة والديناميكيات"
  figure="الشكل 1"
  hint="شغّل بيئة العمل لفحص الخريطة الجغرافية للشبكة السورية، أو تشغيل محاكاة الأعطال العابرة، أو الضغط على Cross-Verify (OpenIPSL) لمقارنة المسارات الزمنية."
  caption="محرك ModelScript المتوافق مع PSS/E يشغّل نموذج سوريا 400/230 كيلوفولت محلياً عبر WebAssembly."
/>

بسم الله الرحمن الرحيم، والحمد لله رب العالمين. يصادف اليوم الثامن من ديسمبر الذكرى الثانية لتحرير دمشق. لا ينبغي أن تعتمد دراسة إعادة إعمار شبكة النقل الكهربائي في سوريا على تراخيص مكتبية باهظة الثمن ومحصورة في نظام Windows. عندما يتعاون مهندسو المرافق والطلاب والخبراء في الداخل والمهجر على إعادة تأهيل الشبكة، يحتاج الجميع إلى بيئة مفتوحة المصدر لفحص الطوبولوجيا، واختبار أعطال $N-1$، والتحقق من الاستقرار العابر مباشرة في المتصفح.

### أبرز القدرات التقنية

- **التحليل والتدقيق الكهربائي (`v30–v35`):** قراءة ملفات `.raw` و `.dyr`، وحل تدفق الطاقة بمصفوفة $Y_{\text{bus}}$ المتناثرة بطريقة نيوتن-رافسون و HELM، وحساب تيارات القصر وفق معيار IEC 60909 ($c_{\max} = 1.10$).
- **الربط ثنائي الاتجاه مع `OpenIPSL 3.1.0`:** ترجمة الشبكات إلى نماذج Modelica مع تهيئة دقيقة لنقطة التوازن عند $t = 0$ بحيث تبدأ الشبكات غير السببية بشكل مستقر دون اضطرابات ابتدائية.
- **التسريع في WebAssembly:** تخزين تحليل LU المتناثر عبر مراحل العطل وتجاوز الحاجة لمترجم `gcc`، مما يحقق تطابقاً بدقة `0.00073 pu RMSE` وأداءً أسرع بـ **2–3×** من OpenModelica في التنفيذ الكامل داخل المتصفح.
