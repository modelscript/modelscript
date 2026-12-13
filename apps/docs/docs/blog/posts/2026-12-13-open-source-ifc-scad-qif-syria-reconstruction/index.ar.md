---
title: "تدقيق الجامع الأموي الكبير في حلب داخل المتصفح: IFC4 واقعي الإضاءة، مرابط المئذنة الزلزالية بـ OpenSCAD، وقياس الجودة QIF 3.0"
slug: open-source-ifc-scad-qif-syria-reconstruction
date: 2026-12-13
author: omar
tags: [ifc, openscad, step, qif, digital-thread, reconstruction, syria, wasm]
featured: true
draft: false
aiDisclosure: [Carbon, Neon]
coverImage: /blog/assets/2026-12-13-open-source-ifc-scad-qif-syria-reconstruction/cover.jpg
description: "نموذج IFC4 سداسي التخصصات للجامع الأموي الكبير في حلب ومئذنته 45 م مع وضع MEP X-Ray وتجول WASD وإثباتات Z3 ومرابط OpenSCAD وQIF 3.0."
social:
  twitter: >-
    بسم الله. تدقيق الجامع الأموي الكبير في حلب ومئذنته 45 م بصيغة IFC4 عبر 6 تخصصات (معماري، زلزالي، تكييف، صهريج مياه، شبكة شمسية، وإطفاء ضبابي) مع MEP X-Ray وWASD وZ3 وOpenSCAD وQIF في المتصفح.
  linkedin: |
    بسم الله الرحمن الرحيم. استعرضتُ في المقالين السابقين ركيزتين من البنية التحتية الحيوية في سوريا: شبكة النقل الكهربائية 400 kV في PSS/E وتوزيع المياه الحضرية في المزة تحت انقطاع الكهرباء في EPANET. واليوم نُكمل الثلاثية: إعادة الإعمار التراثي متعدد التخصصات القابل للتدقيق.

    لا تُرمّم المعالم الحجرية الكبرى كالجامع الأموي الكبير في حلب كقشرة معمارية فارغة—بل يتطلب ترميمها تنسيق الأساسات العميقة وأوتار الشد الزلزالية داخل المئذنة، مع صهاريج حصاد مياه الأمطار، وتكييف حفظ المخطوطات، والشبكة الشمسية والبطاريات المخفية على السطح، وشبكة الإطفاء بالرذاذ الدقيق دون الإضرار بالخشب والمخطوطات أو التصادم مع الجوائز الفولاذية.

    في هذا المقال أستعرض خيطاً رقمياً مفتوح المصدر من 3 ملفات يعمل محلياً في المتصفح عبر WebAssembly:
    1. نموذج BIM اصطناعي LOD 350 سداسي التخصصات للجامع الأموي الكبير في حلب (`aleppo_great_mosque.ifc` — 5,515 كياناً و385 شبكة عبر 4 طوابق تشمل صهريج الأمطار الجوفي بسعة 180 م³، وبيت الصلاة مع المحراب والمنبر والثريات النحاسية، والشبكة الشمسية مع بطارية 120 kWh، والمئذنة السلجوقية جوفاء القلب بارتفاع 45 م مع الدرج الحلزوني وأوتار الشد الزلزالية الأربعة) بإضاءة PBR واقعية وفلاتر التخصصات الستة ووضع `MEP X-Ray` وتجول `Walk (WASD)` وإثباتات Z3.
    2. المربط الفولاذي الزلزالي البارامتري 350 مم (`minaret_seismic_anchor.scad`) المترجم إلى STEP AP242 B-Rep.
    3. دفعة فحص QIF 3.0 لـ 30 صفيحة (`anchor_lot_inspection.qif`) متطابقة بنسبة 100% مع كيانات STEP AP242—وتلتقط أداة قياس غير كافية (`M8107`) وقراءة خارج التسامح مُعلّمة خطأً كـ `PASS` (`M8108`).
  hashtags: [ModelScript, IFC, OpenSCAD, STEP, QIF, DigitalEngineering, Syria, WebAssembly, OpenSource]
---

<script setup>
import aleppoMosqueIfc from "./files/aleppo_great_mosque.ifc?raw";
import minaretAnchorScad from "./files/minaret_seismic_anchor.scad?raw";
import anchorLotQif from "./files/anchor_lot_inspection.qif?raw";
import bench from "../../../.vitepress/theme/data/ifc-cad-qif-blog-benchmarks.generated.json";
</script>

<BlogLiveEditor
  lang="ifc"
  :files="[
    { filename: 'aleppo_great_mosque.ifc', code: aleppoMosqueIfc, lang: 'ifc' },
    { filename: 'minaret_seismic_anchor.scad', code: minaretAnchorScad, lang: 'scad' },
    { filename: 'anchor_lot_inspection.qif', code: anchorLotQif, lang: 'qif' },
  ]"
  title="الجامع الأموي الكبير في حلب — IFC4 سداسي التخصصات + OpenSCAD/STEP AP242 + QIF 3.0 (SYNTHETIC DEMO)"
  description="خيط رقمي متكامل لإعادة الإعمار عبر 4 طوابق و6 تخصصات هندسية (Arch · Struct · HVAC · Plumb · Elec · Fire) مع وضع MEP X-Ray وتجول WASD وإثباتات Z3 ومربط شد زلزالي 350 مم في OpenSCAD ودفعة فحص QIF 3.0."
  domain="ModelScript Multi-Domain BIM · CAD · القياس الرقمي"
  figure="الشكل 1"
  hint="انقر لتشغيل WebAssembly. 1) في aleppo_great_mosque.ifc (تبويب 3D)، استعرض الصحن الحجري بإضاءة Photoreal PBR، فعل MEP X-Ray أو بدّل طبقات Domains (Arch · Struct · HVAC · Plumb · Elec · Fire) لكشف الصهريج الجوفي والثريات والشبكة الشمسية وأوتار المئذنة والدرج الحلزوني، واختر Walk (WASD) للتجول في الصحن، أو انقر Auto-Repair Model. 2) افتح minaret_seismic_anchor.scad لتعديل المربط 350 مم. 3) افتح anchor_lot_inspection.qif لتدقيق M8107 وM8108."
  caption="بيئة ModelScript تعرض نموذج IFC4 سداسي التخصصات للجامع الأموي الكبير في حلب مع فلاتر الأنظمة ووضع الأشعة السينية MEP X-Ray ومرابط OpenSCAD وقياس QIF 3.0."
/>

بسم الله الرحمن الرحيم. استعرضنا في مقالين سابقين ركيزتين من البنية التحتية الحيوية في سوريا عبر WebAssembly مفتوح المصدر: [شبكة النقل الكهربائية 400 kV في PSS/E](/blog/2026-12-08-open-source-psse-syria-grid) و[توزيع المياه الحضرية في المزة تحت الانقطاعات المتكررة للتيار في EPANET](/blog/2026-12-11-open-source-epanet-mezzeh-water). ويُكمل هذا المقال الثلاثية بالركيزة الثالثة: **التصميم الإنشائي والتراثي القابل للتدقيق، وتصنيع المرابط الزلزالية، وضمان الجودة الميداني**.

في مشاريع ترميم المعالم الحجرية التاريخية والمباني العامة، نادراً ما تقع الأخطاء داخل برنامج واحد—بل تحدث في الفجوات غير المدققة بين ثلاثة مسارات منفصلة:

1. **مستوى المبنى (BIM):** يتسلم مهندسو الترميم والجهات المراجعة ملفات `.rvt` مغلقة أو لوحات PDF جامدة، دون قدرة مستقلة على فحص عروض مخارج الإتاحة، أو جدران الحماية الحريقية للأرشيف، أو تصادم دكتات الحفظ البيئي مع الجوائز الفولاذية المخفية، أو ارتفاع حرارة قاعات المخطوطات عند انقطاع الكهرباء صيفاً.
2. **مستوى التصنيع (CAD):** يُعاد رسم صفائح الشد الزلزالية يدوياً من رسومات ثنائية الأبعاد، مما يقطع الارتباط البارامتري بعمق الجائز الإنشائي في المبنى.
3. **مستوى الفحص (Metrology):** توقّع تقارير الفحص الورقية علامة `PASS` على ثقوب براغٍ خارج التسامح أو تعتمد على أدوات قياس ذات ارتياب يتجاوز الحدود المعيارية—مما يضعف أداء حلقة الربط الزلزالي قبل تثبيتها في المداميك الحجرية.

بجمع حزم **`@modelscript/ifc`** و**`@modelscript/scad`** و**`@modelscript/step`** و**`@modelscript/qif`** في مساحة عمل واحدة قابلة للإدارة عبر Git ومترجمة إلى WebAssembly، يصبح كل رابط من القوس الحجري في الصحن حتى ثقب البرغي بقطر 22 مم **قابلاً للتحقق الآلي داخل المتصفح**.

> [!NOTE]
> **توضيح النموذج الاصطناعي:** تمثل ملفات `aleppo_great_mosque.ifc` و`minaret_seismic_anchor.scad` و`anchor_lot_inspection.qif` **دراسة حالة اصطناعية بمستوى تفصيل LOD 300–350** مبنية على الأبعاد والنسب المعمارية المنشورة للجامع الأموي الكبير في حلب (مجمع بمساحة `105 × 77.7 م` والمئذنة السلجوقية الشمالية الغربية بارتفاع `45.0 م`) وفق مراجع اليونسكو وأركنت، وليست ملفات مسح ليزري رسمية صادرة عن المديرية العامة للآثار والمتاحف.

---

## الخيط الرقمي ثلاثي المستويات لإعادة الإعمار

تتشارك الملفات الثلاثة المعرّفات الهندسية الدقيقة وتنخفض مباشرة إلى مسارات التحقق ومصفوفة `DAEBuilder` ذات الذاكرة الخطية:

```text
  aleppo_great_mosque.ifc (IFC4 · 5,515 كياناً · 385 شبكة · 4 طوابق · 6 تخصصات)
    ├─► Photoreal PBR + فلاتر Domains الستة + وضع MEP X-Ray + جولة Walk (WASD) + مساقط 2D
    ├─► 6 شبكات IFCDISTRIBUTIONSYSTEM (التكييف، الصهريج، المطر، الشبكة الشمسية، الإنارة، الإطفاء)
    ├─► كشف التصادم BVH المثلثي (ConservationDuct_D101 مقابل SteelTieBeam_B102)
    ├─► إثباتات Z3 / SMT QF_LRA لأكواد البناء (IBC-2024، ADA-2010، ASHRAE-90.1، NFPA-101)
    └─► lowerIfcToThermalDae() ──► شبكة حرارية RC من 6 مناطق (اختبار انقطاع 12 ساعة)
          │
          │  عمق وتر جائز الربط الزلزالي = 0.35 م (350 مم)
          ▼
  minaret_seismic_anchor.scad (OpenSCAD + tag_port + .fillet)
    └─► compileScadStepFromSources() ──► ملف ISO 10303-21 STEP AP242 B-Rep (83,116 سطراً)
          │
          │  معرّفات ADVANCED_FACE الدقيقة (#8375، #3347، #32682، #23423، #33489، #35236، #35609)
          ▼
  anchor_lot_inspection.qif (QIF 3.0 XML · دفعة من 30 صفيحة)
    ├─► reconcileStepWithQif() ──► مطابقة 7/7 معالم (تغطية 100%)
    ├─► lintQifDocument() ──► تسامح MMC الإضافي + تحذير M8107 + خطأ M8108
    └─► lowerQifToDae() + الإسقاط إلى SysML v2 وModelica 3.x
```

---

## المستوى الأول: المعاينة سداسية التخصصات وتدقيق `aleppo_great_mosque.ifc`

عند فتح `aleppo_great_mosque.ifc` (`{{ bench.ifc.entityCount.toLocaleString() }}` كياناً بصيغة IFC4، `{{ bench.ifc.meshCount }}` شبكة ثلاثية الأبعاد، `{{ bench.ifc.triangleCount.toLocaleString() }}` مثلثاً عبر `{{ bench.ifc.storeyCount }}` طوابق، و`{{ bench.ifc.distributionSystemCount }}` أنظمة توزيع `IFCDISTRIBUTIONSYSTEM`، و`{{ bench.ifc.spaceCount }}` فراغات حرارية)، ينسق المتصفح التخصصات الهندسية الستة محلياً:

- **المعماري (`Arch`، `145` عنصراً):** الحجر الكلسي الحلبي وتطعيمات **البازلت الأبلق**، و**أروقة العقود المدببة** (`IFCARBITRARYPROFILEDEFWITHVOIDS`)، وبيت الصلاة ذو المحراب الحجري المجوف والمنبر الخشبي ومقام النبي زكريا وصفوف السجاد، وقبتا الميضأة والقبة الشرقية (`IFCREVOLVEDAREASOLID`)، و**المئذنة السلجوقية جوفاء القلب بارتفاع 45 م** مع الدرج الحجري الحلزوني الداخلي (20 درجة) ومقرنصات الشرفة (`IFCEXTRUDEDAREASOLIDTAPERED`).
- **الإنشائي والزلزالي (`Struct`، `91` عنصراً):** أساسات شريطية عميقة وحصيرة زلزالية للمئذنة بمساحة `8.4 × 8.4 م` في الطابق الجوفي (`-3.8 م`)، و`85` عموداً حجرياً، وجوائز ربط زلزالية مخفية من الفولاذ المقاوم للصدأ، و`4` أوتار شد زلزالية عمودية ممتدة داخل تجويف المئذنة (`IFCMEMBER`)، وصفائح تثبيت 316L (`IFCPLATE`).
- **التكييف وحفظ المخطوطات (`HVAC`، `21` عنصراً):** مبرد مغناطيسي جوفي متغير السرعة (`IFCCHILLER`)، ووحدة معالجة هواء خارجية على السطح (`IFCAIRTERMINALBOX`)، ومجاري هواء مجلفنة مع مخمدات موازنة (`IFCDAMPER`) وناشرات إزاحة نحاسية (`IFCAIRTERMINAL`) لضبط حرارة ورطوبة الأرشيف.
- **المياه وصهريج الأمطار (`Plumb`، `28` عنصراً):** **صهريج جوفي تاريخي بسعة `180 م³` لحصاد مياه الأمطار** (`IFCTANK`)، ومضختا تعزيز (`IFCPUMP`) ومرشحات رملية (`IFCFILTER`)، وأنابيب توزيع نحاسية تحت بلاط الصحن (`IFCPIPESEGMENT`) تغذي `8` صنابير وضوء نحاسية حول الميضأة (`IFCSANITARYTERMINAL`) ومزاريب تصريف السطح المرتبطة عبر `IFCRELCONNECTSPORTS`.
- **الكهرباء والشبكة الشمسية والإنارة التراثية (`Elec`، `72` عنصراً):** `18` لوحاً شمسياً منخفض الارتفاع على السطح (`IFCSOLARDEVICE`) تشحن **بنك بطاريات LiFePO4 بسعة `120 kWh`** ولوحة توزيع هجينة، وحوامل كابلات محيطية، وكابل صاعد مدرع داخل المئذنة، و**`18` ثريا نحاسية معلقة في بيت الصلاة**، و`22` فانوساً في الأروقة (`IFCLIGHTFIXTURE`).
- **مكافحة الحريق والاستشعار البيئي (`Fire`، `28` عنصراً):** وحدة ضخ ضباب مائي عالي الضغط، وشبكة أنابيب حمراء تغذي **`20` فوهة رذاذ مائي دقيق** (`IFCFIRESUPPRESSIONTERMINAL`) لحماية المخطوطات والسقوف الخشبية دون أضرار مائية، و`6` حساسات دخان ومناخ مصغر (`IFCSENSOR`).

ويُنفّذ العارض أربعة تدقيقات وأنماط فحص تفاعلية:

1. **إضاءة Photoreal PBR + فلاتر `Domains` + وضع `MEP X-Ray` + تجول `Walk (WASD)`:** يمكنك إظهار أو إخفاء أي تخصص عبر أزرار **`Domains`**، أو تفعيل **`MEP X-Ray`** لتحويل الجدران الحجرية إلى قشرة زجاجية شفافة تكشف الصهريج الجوفي وأوتار المئذنة والثريات ومجاري التكييف وأنابيب الإطفاء، أو نقر **`Walk (WASD)`** للتجول بارتفاع العين (`1.65 م`) في صحن الجامع.
2. **كشف التصادمات الهندسية (`detectIfcClashes`):** يفحص المحرك جميع الشبكات الـ `{{ bench.ifc.meshCount }}` خلال **`{{ bench.ifc.timingsMs.clashDetect }} ms`**، ويضبط **تصادماً هندسياً واحداً**: اختراق دكت الحفظ البيئي `ConservationDuct_D101` للحافة العليا لجائز الشد `SteelTieBeam_B102` بمقدار `80 mm`—دون أي تصادم زائف بين بقية العناصر الـ `383` شاملةً تجويف المئذنة والأوتار والأنابيب.
3. **التحقق الصوري من أكواد البناء (`IBC-2024` و`ADA-2010` و`ASHRAE-90.1-2022` و`NFPA-101`):** تصدر قيود `QF_LRA` إلى SMT-LIB 2 خلال **`{{ bench.ifc.timingsMs.z3Verify }} ms`** لتؤكد مطابقة الغلاف لـ **ASHRAE 90.1-2022** (`U_wall = 0.34 W/m²K`) وارتفاع الخلوص العلوي `>= 2.1 م` للأنابيب والدكتات، وتكشف **مخالفتين دقيقتين**:
   - **الإخلاء والإتاحة (`ADA-2010` / `IBC-2024`):** الباب الجانبي الشرقي `Haram_SideDoor` (`#882`) بعرض صافي `0.760 m < 0.813 m`.
   - **العزل الحريقي (`IBC-2024` / `NFPA-101`):** الجدار الفاصل `Archive_FirePartition` (`#4702`) بين بيت الصلاة (`ZoneA`) ومتحف الأرشيف `Room_Archive_Museum` (`ZoneB`) يفتقر لصفة `FireRating` (`0.00 hr < 1.00 hr`)، ما يطلق أيضاً تنبيه **`IFC5004`**.
   - كما يثبت مسار ديكسترا وصول جميع الفراغات **`{{ bench.ifc.egress.verifiedSpaces }}/{{ bench.ifc.spaceCount }}`** إلى البوابات الخارجية بمسافة لا تتجاوز **`{{ bench.ifc.egress.maxDistanceM }} m`** (`{{ bench.ifc.egress.haramDistanceM }} m` من بيت الصلاة).
4. **المحاكاة الحرارية للانقطاع الكهربائي (`lowerIfcToThermalDae`):** خلال **`{{ bench.ifc.timingsMs.thermalLower }} ms`** تُخفض الفراغات الـ 6 إلى شبكة RC من `{{ bench.ifc.thermalDae.equationCount }}` معادلات (`{{ bench.ifc.thermalDae.totalDesignHeatFluxW.toLocaleString() }} W`). ومحاكاة **انقطاع كهرباء صيفي لمدة 12 ساعة** عند حرارة خارجية `{{ bench.ifc.thermalDae.outdoorTempC }} °C` (`{{ bench.ifc.thermalDae.thermalSim }} ms`) تُظهر ارتفاع حرارة `Room_Archive_Museum` من **`{{ bench.ifc.thermalDae.archiveStartTempC }} °C`** إلى **`{{ bench.ifc.thermalDae.archive12hOutageTempC }} °C`** فقط (`+{{ bench.ifc.thermalDae.archiveRiseC }} °C`) مع إسناد الشبكة الشمسية وبطاريات `120 kWh`.

وبنقر **Auto-Repair Model** في شريط أدوات 3D، يتسع الباب الجانبي إلى `0.95 m`، ويُضاف تصنيف `'2 hr'` لجدار `Archive_FirePartition`، ويُرفع الدكت `ConservationDuct_D101` فوق `SteelTieBeam_B102`—فتجتاز **الأكواد الأربعة** دون أي تصادم أو خطأ.

---

## المستوى الثاني: تصنيع المربط الزلزالي للمئذنة (`minaret_seismic_anchor.scad` → STEP AP242)

يرتبط ملف `minaret_seismic_anchor.scad` مباشرة بعمق وتر `SteelTieBeam_B102` و`Minaret_Seismic_Anchor_Plate` في نموذج IFC عبر `tie_beam_web_depth = 350` مم، مع نمط ثقوب `2×2` لشدادات الفولاذ المقاوم للصدأ 316L بقطر `22.0 mm`، وأعصاب تقوية بحواف `.fillet(4.0)`، ومنافذ حدود فيزيائية (`tag_port("ring_tension_load", ...)` و`tag_port("masonry_bearing", ...)`).

يتحقق `lintScad` من خلو النموذج من الأخطاء خلال **`{{ bench.scad.lintMs }} ms`**, ويترجمه `compileScadStepFromSources` إلى ملف **ISO 10303-21 STEP AP242** بحجم **`{{ bench.scad.stepKb }} KB`** (`{{ bench.scad.stepLines.toLocaleString() }}` سطراً) خلال **`{{ bench.scad.stepCompileMs }} ms`**.

---

## المستوى الثالث: القياس الرقمي ومنع أخطاء التسليم (`anchor_lot_inspection.qif`)

يوثّق `anchor_lot_inspection.qif` فحص **دفعة من 30 صفيحة ربط زلزالي** (`{{ bench.qif.actualCount }}` قياساً فعلياً عبر `{{ bench.qif.characteristicCount }}` خصائص GD&T)، مع ربط كل معلم بمعرّفات `ADVANCED_FACE` الدقيقة الصادرة عن `minaret_seismic_anchor.scad` (`#8375`، `#3347`، `#32682`، `#23423`، `#33489`، `#35236`، `#35609`):

- **مطابقة STEP AP242 بنسبة 100%:** يفحص `reconcileStepWithQif` جميع كيانات STEP البالغة `{{ bench.qif.stepReconciliation.totalStepEntitiesScanned.toLocaleString() }}` كياناً ويطابق **`{{ bench.qif.stepReconciliation.matchedCount }}/{{ bench.qif.featureCount }}` (`{{ bench.qif.stepReconciliation.coveragePct }}%`)** دون أي معلم يتيم (`M8109`).
- **التسامح الإضافي `MMC` وفق ASME Y14.5:** في الصفيحة `ALP-ANC-009` (`ACT_09`)، بلغ خطأ الموضع `0.48 mm` متجاوزاً الحد الأساسي `0.40 mm`، لكن القطر الفعلي `22.18 mm` يمنح تسامحاً إضافياً **`+{{ bench.qif.mmcVerification.plate009.bonusTolMm }} mm`** (إجمالي **`{{ bench.qif.mmcVerification.plate009.effectiveTolMm }} mm`**)، فتنجح الصفيحة نظامياً.
- **ضبط اعتماد خاطئ (`M8108`):** في الصفيحة `ALP-ANC-014` (`ACT_14`)، القطر `22.05 mm` (تسامح فعلي `{{ bench.qif.mmcVerification.plate014.effectiveTolMm }} mm`) لكن الانحراف المقاس **`{{ bench.qif.mmcVerification.plate014.measuredPosMm }} mm`** مع تعليم الحالة `PASS`—فيلتقط المحرك خطأ **`M8108`** فوراً.
- **تحذير نسبة عدم اليقين `TUR` ومؤشرات القدرة `SPC`:** يُظهر قياس `C_POS_H2` بكاليبر ورشة (`U = 0.080 mm`) نسبة **`TUR = 2.50:1 < 4.0:1`** (`M8107`), بينما يحسب `evaluateQifSpc` القدرة خلال **`{{ bench.qif.timingsMs.spc }} ms`** ($C_{pk} = 0.602$ لـ `C_POS_H1` مقابل $C_{pk} = 2.333$ لاستواء القاعدة `C_FLAT_A`).

---

## نتائج القياس القابلة لإعادة الإنتاج

| مرحلة التدقيق                               | المحرك                                        | النتيجة / المخرجات                                                                                                                                                                                                          | الزمن الوسيط                                                                                                               |
| :------------------------------------------ | :-------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------- |
| **فهرسة IFC4 + الشبكات 3D + المساقط 2D**    | `@modelscript/ifc`                            | `{{ bench.ifc.entityCount }}` كياناً · `{{ bench.ifc.meshCount }}` شبكة (`{{ bench.ifc.triangleCount.toLocaleString() }}` مثلثاً) · `{{ bench.ifc.storeyCount }}` مستويات                                                     | `{{ bench.ifc.timingsMs.index }}` / `{{ bench.ifc.timingsMs.tessellate }}` / `{{ bench.ifc.timingsMs.floorplanSlice }} ms` |
| **كشف التصادم 3D + إثباتات Z3**             | `detectIfcClashes` + `verifyIfcBuildingCodes` | قبل الإصلاح: `1` تصادم و`3/4` أكواد فاشلة · بعد الإصلاح: `0` تصادم و`4/4` ناجحة                                                                                                                                             | `{{ bench.ifc.timingsMs.clashDetect }}` / `{{ bench.ifc.timingsMs.z3Verify }} ms`                                          |
| **التحويل الحراري DAE + انقطاع 12 ساعة**    | `lowerIfcToThermalDae` + `simulateArena`      | `{{ bench.ifc.thermalDae.zoneCount }}` مناطق، `{{ bench.ifc.thermalDae.equationCount }}` معادلات · الأرشيف يصل إلى `{{ bench.ifc.thermalDae.archive12hOutageTempC }} °C`                                                    | `{{ bench.ifc.timingsMs.thermalLower }}` / `{{ bench.ifc.timingsMs.thermalSim }} ms`                                       |
| **تدقيق OpenSCAD + التصدير إلى STEP AP242** | `@modelscript/scad`                           | `{{ bench.scad.lintCount }}` أخطاء · `{{ bench.scad.stepKb }} KB` (`{{ bench.scad.stepLines.toLocaleString() }}` سطر STEP)                                                                                                  | `{{ bench.scad.lintMs }}` / `{{ bench.scad.stepCompileMs }} ms`                                                            |
| **تحليل QIF + التدقيق + SPC**               | `@modelscript/qif`                            | ضبط `M8107` + `M8108` · نسبة نجاح `97.0%` · `22` متغيراً ومعادلة DAE                                                                                                                                                         | `{{ bench.qif.timingsMs.parse }}` / `{{ bench.qif.timingsMs.lint }}` / `{{ bench.qif.timingsMs.spc }} ms`                  |
| **مطابقة STEP AP242 ↔ QIF 3.0**             | `reconcileStepWithQif`                        | `{{ bench.qif.stepReconciliation.matchedCount }}/{{ bench.qif.featureCount }}` (`{{ bench.qif.stepReconciliation.coveragePct }}%`) عبر `{{ bench.qif.stepReconciliation.totalStepEntitiesScanned.toLocaleString() }}` كياناً | `{{ bench.qif.timingsMs.stepReconcile }} ms`                                                                               |

---

## Git CI لإعادة الإعمار العام والتراثي

يعمل كل فحص في هذا المقال أيضاً من سطر الأوامر (`msx ifc` و`msx scad` و`msx qif`)، لتتحول مراجعة مشاريع الترميم والبنية التحتية إلى **بوابة تحقق آلية عبر طلبات السحب في Git**:

- فحص تصادمات **IFC4 وإثباتات Z3** عند كل تعديل معماري أو إنشائي،
- إعادة توليد حزمة **STEP AP242** للمرابط الفولاذية تلقائياً من `.scad`، و
- تدقيق دفعات **QIF 3.0** مقابل معرّفات أوجه CAD الدقيقة دون الحاجة إلى أي تراخيص مغلقة.
